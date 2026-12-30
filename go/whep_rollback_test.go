// Copyright (c) 2025-2026 Steve Seguin
// SPDX-License-Identifier: MPL-2.0

package vdoninja

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

type fakeWhepPeer struct {
	offerErr     error
	setRemoteErr error
	closeCalls   int
	remoteSDP    string
	gathered     chan struct{}
	local        *webrtc.SessionDescription
}

func newFakeWhepPeer(setRemoteErr error) *fakeWhepPeer {
	ch := make(chan struct{})
	close(ch)
	return &fakeWhepPeer{
		setRemoteErr: setRemoteErr,
		gathered:     ch,
		local:        &webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"},
	}
}

func (f *fakeWhepPeer) AddTransceiverFromKind(webrtc.RTPCodecType, ...webrtc.RTPTransceiverInit) (*webrtc.RTPTransceiver, error) {
	return nil, nil
}

func (f *fakeWhepPeer) CreateOffer(*webrtc.OfferOptions) (webrtc.SessionDescription, error) {
	if f.offerErr != nil {
		return webrtc.SessionDescription{}, f.offerErr
	}
	return *f.local, nil
}

func (f *fakeWhepPeer) SetLocalDescription(desc webrtc.SessionDescription) error {
	f.local = &desc
	return nil
}

func (f *fakeWhepPeer) GatheringComplete() <-chan struct{} { return f.gathered }

func (f *fakeWhepPeer) LocalDescription() *webrtc.SessionDescription { return f.local }

func (f *fakeWhepPeer) SetRemoteDescription(desc webrtc.SessionDescription) error {
	f.remoteSDP = desc.SDP
	return f.setRemoteErr
}

func (f *fakeWhepPeer) Close() error {
	f.closeCalls++
	return nil
}

func (f *fakeWhepPeer) raw() *webrtc.PeerConnection { return nil }

func TestWHEPViewRollbackOnAnswerFailure(t *testing.T) {
	const (
		authToken  = "whep-rollback-token"
		customHdr  = "custom-whep-hdr"
		answerBody = "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=answer\r\nt=0 0\r\n"
	)

	var (
		mu          sync.Mutex
		deletePaths []string
		deleteAuths []string
		deleteHdrs  []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			w.Header().Set("Location", "/whep/sessions/attempt-1")
			w.Header().Set("Content-Type", "application/sdp")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(answerBody))
		case http.MethodDelete:
			mu.Lock()
			deletePaths = append(deletePaths, r.URL.Path)
			deleteAuths = append(deleteAuths, r.Header.Get("Authorization"))
			deleteHdrs = append(deleteHdrs, r.Header.Get("X-Test-Header"))
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	answerErr := errors.New("rejected remote answer SDP")
	peer := newFakeWhepPeer(answerErr)

	c := NewWHEPClient(srv.URL+"/whep/stream", WHEPOptions{
		AuthToken:  authToken,
		Headers:    map[string]string{"X-Test-Header": customHdr},
		HTTPClient: srv.Client(),
	})
	c.newPeer = func() (whepPeer, error) { return peer, nil }

	err := c.View(context.Background())
	if !errors.Is(err, answerErr) {
		t.Fatalf("expected original answer error %v, got %v", answerErr, err)
	}
	if peer.closeCalls != 1 {
		t.Fatalf("expected failed attempt peer to close once, got %d", peer.closeCalls)
	}

	// Repeated Stop calls after failed View must not send any extra DELETEs or double-close peer.
	for i := 0; i < 2; i++ {
		if serr := c.Stop(context.Background()); serr != nil {
			t.Fatalf("Stop #%d after failed View returned error: %v", i+1, serr)
		}
	}
	if peer.closeCalls != 1 {
		t.Fatalf("expected peer close count to stay 1 after repeated Stop, got %d", peer.closeCalls)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(deletePaths) != 1 || deletePaths[0] != "/whep/sessions/attempt-1" {
		t.Fatalf("expected exactly one DELETE to /whep/sessions/attempt-1, got %v", deletePaths)
	}
	if deleteAuths[0] != "Bearer "+authToken {
		t.Fatalf("expected Bearer auth on same-origin rollback DELETE, got %q", deleteAuths[0])
	}
	if deleteHdrs[0] != customHdr {
		t.Fatalf("expected custom header on same-origin rollback DELETE, got %q", deleteHdrs[0])
	}
}

func TestWHEPViewSuccessRetainsSessionUntilStopAndRetryWorks(t *testing.T) {
	var (
		mu          sync.Mutex
		nextID      int
		deletePaths []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			mu.Lock()
			nextID++
			id := nextID
			mu.Unlock()
			w.Header().Set("Location", fmt.Sprintf("sessions/s-%d", id))
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte("v=0\r\n"))
		case http.MethodDelete:
			mu.Lock()
			deletePaths = append(deletePaths, r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	// Attempt 1 fails applying answer -> rolled back; attempt 2 on same client succeeds -> retained until Stop.
	answerErr := errors.New("attempt-1 answer failure")
	peer1 := newFakeWhepPeer(answerErr)
	peer2 := newFakeWhepPeer(nil)
	attempt := 0

	c := NewWHEPClient(srv.URL+"/whep/stream", WHEPOptions{HTTPClient: srv.Client()})
	c.newPeer = func() (whepPeer, error) {
		attempt++
		if attempt == 1 {
			return peer1, nil
		}
		return peer2, nil
	}

	if err := c.View(context.Background()); !errors.Is(err, answerErr) {
		t.Fatalf("attempt 1 expected %v, got %v", answerErr, err)
	}
	if peer1.closeCalls != 1 {
		t.Fatalf("expected peer1 closed once, got %d", peer1.closeCalls)
	}

	if err := c.View(context.Background()); err != nil {
		t.Fatalf("attempt 2 retry failed: %v", err)
	}
	if peer2.closeCalls != 0 {
		t.Fatalf("expected live peer2 to remain open before Stop, got %d closes", peer2.closeCalls)
	}
	mu.Lock()
	if len(deletePaths) != 1 || deletePaths[0] != "/whep/sessions/s-1" {
		mu.Unlock()
		t.Fatalf("expected only attempt 1 rolled back before Stop, got %v", deletePaths)
	}
	mu.Unlock()

	// A third failing View on the same client must NOT clear or delete peer2's active handle.
	peer3 := newFakeWhepPeer(errors.New("attempt-3 answer failure"))
	c.newPeer = func() (whepPeer, error) { return peer3, nil }
	if err := c.View(context.Background()); err == nil {
		t.Fatal("expected attempt 3 to fail")
	}
	if peer3.closeCalls != 1 || peer2.closeCalls != 0 {
		t.Fatalf("expected peer3 closed (got %d) and active peer2 untouched (got %d)", peer3.closeCalls, peer2.closeCalls)
	}

	// Stopping now deletes peer2's session (s-2) and closes peer2 once; second Stop is a no-op.
	if err := c.Stop(context.Background()); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	if err := c.Stop(context.Background()); err != nil {
		t.Fatalf("second Stop failed: %v", err)
	}
	if peer2.closeCalls != 1 {
		t.Fatalf("expected peer2 closed once on Stop, got %d", peer2.closeCalls)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"/whep/sessions/s-1", "/whep/sessions/s-3", "/whep/sessions/s-2"}
	if len(deletePaths) != len(want) {
		t.Fatalf("expected DELETE order %v, got %v", want, deletePaths)
	}
	for i := range want {
		if deletePaths[i] != want[i] {
			t.Fatalf("DELETE[%d] expected %q, got %q (all=%v)", i, want[i], deletePaths[i], deletePaths)
		}
	}
}

func TestWHEPViewFailureBeforeAllocationSendsNoDelete(t *testing.T) {
	var deleteCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			deleteCount.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("unavailable"))
	}))
	defer srv.Close()

	// Case 1: local CreateOffer failure before POST.
	offerErr := errors.New("offer creation failed")
	peer1 := newFakeWhepPeer(nil)
	peer1.offerErr = offerErr
	c1 := NewWHEPClient(srv.URL+"/whep", WHEPOptions{HTTPClient: srv.Client()})
	c1.newPeer = func() (whepPeer, error) { return peer1, nil }
	if err := c1.View(context.Background()); !errors.Is(err, offerErr) {
		t.Fatalf("expected offer error %v, got %v", offerErr, err)
	}
	if peer1.closeCalls != 1 {
		t.Fatalf("expected peer1 closed on pre-POST error, got %d", peer1.closeCalls)
	}

	// Case 2: POST returns HTTP 503 (no session allocated).
	peer2 := newFakeWhepPeer(nil)
	c2 := NewWHEPClient(srv.URL+"/whep", WHEPOptions{HTTPClient: srv.Client()})
	c2.newPeer = func() (whepPeer, error) { return peer2, nil }
	if err := c2.View(context.Background()); err == nil {
		t.Fatal("expected HTTP 503 error from View")
	}
	if peer2.closeCalls != 1 {
		t.Fatalf("expected peer2 closed on HTTP 503, got %d", peer2.closeCalls)
	}
	if deleteCount.Load() != 0 {
		t.Fatalf("expected 0 DELETEs on pre-allocation failures, got %d", deleteCount.Load())
	}
}

func TestWHEPViewFailedCleanupAndCrossOriginGuardsPreserveOriginalError(t *testing.T) {
	// Secondary origin that must NEVER receive any rollback DELETE or Authorization header.
	var foreignHits atomic.Int32
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		foreignHits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer foreign.Close()

	t.Run("failed_delete_503_still_closes_peer_and_returns_original_error", func(t *testing.T) {
		var deletes atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				w.Header().Set("Location", "/sessions/fail-del")
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte("v=0\r\n"))
				return
			}
			deletes.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer srv.Close()

		answerErr := errors.New("bad answer sdp")
		peer := newFakeWhepPeer(answerErr)
		c := NewWHEPClient(srv.URL+"/whep", WHEPOptions{HTTPClient: srv.Client()})
		c.newPeer = func() (whepPeer, error) { return peer, nil }

		err := c.View(context.Background())
		if !errors.Is(err, answerErr) {
			t.Fatalf("expected original error %v, got %v", answerErr, err)
		}
		if peer.closeCalls != 1 || deletes.Load() != 1 {
			t.Fatalf("expected peer closed once (%d) and 1 DELETE attempt (%d)", peer.closeCalls, deletes.Load())
		}
	})

	t.Run("cross_origin_location_is_not_deleted", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", foreign.URL+"/stolen-session")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte("v=0\r\n"))
		}))
		defer srv.Close()

		answerErr := errors.New("answer rejected")
		peer := newFakeWhepPeer(answerErr)
		c := NewWHEPClient(srv.URL+"/whep", WHEPOptions{
			AuthToken:  "secret-token",
			HTTPClient: srv.Client(),
		})
		c.newPeer = func() (whepPeer, error) { return peer, nil }

		err := c.View(context.Background())
		if !errors.Is(err, answerErr) {
			t.Fatalf("expected original error %v, got %v", answerErr, err)
		}
		if peer.closeCalls != 1 {
			t.Fatalf("expected peer closed once, got %d", peer.closeCalls)
		}
		if foreignHits.Load() != 0 {
			t.Fatalf("cross-origin Location must not receive DELETE, got %d hits", foreignHits.Load())
		}
	})

	t.Run("cross_origin_redirect_on_delete_is_not_followed", func(t *testing.T) {
		var deletes atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				w.Header().Set("Location", "/sessions/redir")
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte("v=0\r\n"))
				return
			}
			deletes.Add(1)
			http.Redirect(w, r, foreign.URL+"/redirected", http.StatusTemporaryRedirect)
		}))
		defer srv.Close()

		answerErr := errors.New("answer rejected")
		peer := newFakeWhepPeer(answerErr)
		c := NewWHEPClient(srv.URL+"/whep", WHEPOptions{
			AuthToken:  "secret-token",
			HTTPClient: srv.Client(),
		})
		c.newPeer = func() (whepPeer, error) { return peer, nil }

		err := c.View(context.Background())
		if !errors.Is(err, answerErr) {
			t.Fatalf("expected original error %v, got %v", answerErr, err)
		}
		if peer.closeCalls != 1 || deletes.Load() != 1 {
			t.Fatalf("expected peer closed once (%d) and 1 same-origin DELETE (%d)", peer.closeCalls, deletes.Load())
		}
		if foreignHits.Load() != 0 {
			t.Fatalf("cross-origin redirect must not be followed, got %d hits", foreignHits.Load())
		}
	})

	t.Run("slow_cleanup_delete_is_bounded_and_returns_original_error", func(t *testing.T) {
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				w.Header().Set("Location", "/sessions/slow")
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte("v=0\r\n"))
				return
			}
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}))
		defer func() {
			close(release)
			srv.Close()
		}()

		answerErr := errors.New("answer rejected")
		peer := newFakeWhepPeer(answerErr)
		c := NewWHEPClient(srv.URL+"/whep", WHEPOptions{HTTPClient: srv.Client()})
		c.newPeer = func() (whepPeer, error) { return peer, nil }
		c.rollbackTimeout = 100 * time.Millisecond

		start := time.Now()
		err := c.View(context.Background())
		elapsed := time.Since(start)
		if !errors.Is(err, answerErr) {
			t.Fatalf("expected original error %v, got %v", answerErr, err)
		}
		if peer.closeCalls != 1 {
			t.Fatalf("expected peer closed once, got %d", peer.closeCalls)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("rollback cleanup was not bounded (took %v)", elapsed)
		}
	})
}

func TestWHEPViewRealPionPeerRollbackOnMalformedAnswer(t *testing.T) {
	var deletes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			w.Header().Set("Location", "/whep/sessions/real-pion")
			w.Header().Set("Content-Type", "application/sdp")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte("not-a-valid-sdp"))
			return
		}
		if r.Method == http.MethodDelete && r.URL.Path == "/whep/sessions/real-pion" {
			deletes.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	c := NewWHEPClient(srv.URL+"/whep", WHEPOptions{
		API:           testAPI(),
		ICEServers:    []webrtc.ICEServer{},
		HTTPClient:    srv.Client(),
		GatherTimeout: 200 * time.Millisecond,
	})
	if err := c.View(context.Background()); err == nil {
		t.Fatal("expected error applying malformed SDP answer")
	}
	if c.PeerConnection() != nil {
		t.Fatal("expected failed View not to store a live PeerConnection")
	}
	if deletes.Load() != 1 {
		t.Fatalf("expected 1 rollback DELETE, got %d", deletes.Load())
	}
	if err := c.Stop(context.Background()); err != nil {
		t.Fatalf("Stop after rollback returned error: %v", err)
	}
	if deletes.Load() != 1 {
		t.Fatalf("expected no extra DELETE on Stop after rollback, got %d", deletes.Load())
	}
}
