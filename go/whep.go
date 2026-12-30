// Copyright (c) 2025-2026 Steve Seguin
// SPDX-License-Identifier: MPL-2.0

package vdoninja

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

type whepPeer interface {
	AddTransceiverFromKind(webrtc.RTPCodecType, ...webrtc.RTPTransceiverInit) (*webrtc.RTPTransceiver, error)
	CreateOffer(*webrtc.OfferOptions) (webrtc.SessionDescription, error)
	SetLocalDescription(webrtc.SessionDescription) error
	GatheringComplete() <-chan struct{}
	LocalDescription() *webrtc.SessionDescription
	SetRemoteDescription(webrtc.SessionDescription) error
	Close() error
	raw() *webrtc.PeerConnection
}

type pionWhepPeer struct {
	pc *webrtc.PeerConnection
}

func (p *pionWhepPeer) AddTransceiverFromKind(kind webrtc.RTPCodecType, init ...webrtc.RTPTransceiverInit) (*webrtc.RTPTransceiver, error) {
	return p.pc.AddTransceiverFromKind(kind, init...)
}

func (p *pionWhepPeer) CreateOffer(opts *webrtc.OfferOptions) (webrtc.SessionDescription, error) {
	return p.pc.CreateOffer(opts)
}

func (p *pionWhepPeer) SetLocalDescription(desc webrtc.SessionDescription) error {
	return p.pc.SetLocalDescription(desc)
}

func (p *pionWhepPeer) GatheringComplete() <-chan struct{} {
	return webrtc.GatheringCompletePromise(p.pc)
}

func (p *pionWhepPeer) LocalDescription() *webrtc.SessionDescription {
	return p.pc.LocalDescription()
}

func (p *pionWhepPeer) SetRemoteDescription(desc webrtc.SessionDescription) error {
	return p.pc.SetRemoteDescription(desc)
}

func (p *pionWhepPeer) Close() error {
	return p.pc.Close()
}

func (p *pionWhepPeer) raw() *webrtc.PeerConnection { return p.pc }

// WHEPOptions configures a WHEPClient.
type WHEPOptions struct {
	AuthToken  string
	Headers    map[string]string
	ICEServers []webrtc.ICEServer
	API        *webrtc.API
	HTTPClient *http.Client
	// Audio and Video select which media to request (default both).
	Audio *bool
	Video *bool
	// GatherTimeout bounds ICE gathering before the offer is posted (default 3s).
	GatherTimeout time.Duration
}

// WHEPClient consumes media from a WHEP (WebRTC-HTTP egress) endpoint.
type WHEPClient struct {
	Endpoint        string
	opts            WHEPOptions
	mu              sync.Mutex
	pc              *webrtc.PeerConnection
	closer          io.Closer
	resource        string
	onTrack         func(*webrtc.TrackRemote, *webrtc.RTPReceiver)
	newPeer         func() (whepPeer, error)
	rollbackTimeout time.Duration
}

// NewWHEPClient creates a client for an endpoint URL.
func NewWHEPClient(endpoint string, opts WHEPOptions) *WHEPClient {
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 15 * time.Second}
	}
	if opts.API == nil {
		opts.API = webrtc.NewAPI()
	}
	if opts.ICEServers == nil {
		opts.ICEServers = []webrtc.ICEServer{{URLs: []string{"stun:stun.l.google.com:19302"}}, {URLs: []string{"stun:stun.cloudflare.com:3478"}}}
	}
	if opts.GatherTimeout <= 0 {
		opts.GatherTimeout = 3 * time.Second
	}
	return &WHEPClient{Endpoint: endpoint, opts: opts}
}

// OnTrack registers the callback invoked for each incoming track. Call it before View.
func (w *WHEPClient) OnTrack(f func(*webrtc.TrackRemote, *webrtc.RTPReceiver)) {
	w.mu.Lock()
	w.onTrack = f
	w.mu.Unlock()
}

// PeerConnection returns the underlying peer connection after View.
func (w *WHEPClient) PeerConnection() *webrtc.PeerConnection {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.pc
}

func (w *WHEPClient) createPeer() (whepPeer, error) {
	if w.newPeer != nil {
		return w.newPeer()
	}
	api := w.opts.API
	if api == nil {
		api = webrtc.NewAPI()
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: w.opts.ICEServers})
	if err != nil {
		return nil, err
	}
	w.mu.Lock()
	onTrack := w.onTrack
	w.mu.Unlock()
	if onTrack != nil {
		pc.OnTrack(onTrack)
	}
	return &pionWhepPeer{pc: pc}, nil
}

// View negotiates with the endpoint and starts receiving.
//
// If the WHEP endpoint allocates a session resource (HTTP 2xx with a Location
// header) but applying the answer fails locally, View closes that attempt's
// peer connection and sends one bounded best-effort DELETE to the validated
// same-origin session URL without masking the negotiation error or clobbering
// any other attempt's handle.
func (w *WHEPClient) View(ctx context.Context) error {
	peer, err := w.createPeer()
	if err != nil {
		return err
	}
	recv := webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}
	if w.opts.Audio == nil || *w.opts.Audio {
		if _, err := peer.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, recv); err != nil {
			_ = peer.Close()
			return err
		}
	}
	if w.opts.Video == nil || *w.opts.Video {
		if _, err := peer.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, recv); err != nil {
			_ = peer.Close()
			return err
		}
	}
	offer, err := peer.CreateOffer(nil)
	if err != nil {
		_ = peer.Close()
		return err
	}
	gathered := peer.GatheringComplete()
	if err := peer.SetLocalDescription(offer); err != nil {
		_ = peer.Close()
		return err
	}
	gatherTimeout := w.opts.GatherTimeout
	if gatherTimeout <= 0 {
		gatherTimeout = 3 * time.Second
	}
	select {
	case <-gathered:
	case <-time.After(gatherTimeout):
	case <-ctx.Done():
		_ = peer.Close()
		return ctx.Err()
	}
	local := peer.LocalDescription()
	if local == nil {
		_ = peer.Close()
		return errors.New("vdoninja: no local description")
	}
	httpClient := w.opts.HTTPClient
	if httpClient == nil {
		httpClient = http.DefaultClient
	}
	resource, _, resp, err := postSDP(ctx, httpClient, w.Endpoint, w.opts.AuthToken, w.opts.Headers, local.SDP)
	if err != nil {
		_ = peer.Close()
		return err
	}
	if err := peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: resp.answer}); err != nil {
		_ = peer.Close()
		rollbackWHEPResource(ctx, httpClient, w.Endpoint, resource, w.opts.AuthToken, w.opts.Headers, w.rollbackTimeout)
		return err
	}
	w.mu.Lock()
	w.pc = peer.raw()
	w.closer = peer
	w.resource = resource
	w.mu.Unlock()
	return nil
}

// Stop deletes the WHEP resource and closes the peer connection.
//
// HTTP 2xx responses and idempotent 404 Not Found / 410 Gone responses
// (resource already deleted or expired) are treated as success. Any other HTTP
// status or transport error is returned while still closing the local peer
// connection (preserving the DELETE error if both fail).
func (w *WHEPClient) Stop(ctx context.Context) error {
	w.mu.Lock()
	resource := w.resource
	pc := w.pc
	closer := w.closer
	w.resource = ""
	w.pc = nil
	w.closer = nil
	w.mu.Unlock()
	if closer == nil && pc != nil {
		closer = pc
	}
	return stopResourceWithCloser(ctx, w.opts.HTTPClient, resource, w.opts.AuthToken, w.opts.Headers, closer)
}
