// Copyright (c) 2025-2026 Steve Seguin
// SPDX-License-Identifier: MIT
// WHEP Client v1.0.0
// WebRTC-HTTP Egress Protocol client for consuming media streams
// Part of the VDO.Ninja SDK project - https://github.com/steveseguin/ninjasdk
// See LICENSE-MIT for details.

// CustomEvent polyfill for Node.js (native in Node 19+, browsers have it)
if (typeof CustomEvent === 'undefined') {
    global.CustomEvent = class CustomEvent extends Event {
        constructor(type, options = {}) {
            super(type, options);
            this.detail = options.detail || null;
        }
    };
}

/**
 * WHEPClient - Consume media streams from WHEP-compatible endpoints
 *
 * WHEP (WebRTC-HTTP Egress Protocol) is an IETF Internet-Draft for consuming
 * media from WebRTC-based platforms using simple HTTP signaling.
 *
 * Compatible endpoints include:
 * - Cloudflare Stream
 * - Meshcast.io
 * - Dolby.io
 * - Other WHEP-compatible media servers
 *
 * @example
 * const client = new WHEPClient('https://example.com/whep/stream123');
 * client.addEventListener('track', (e) => {
 *     video.srcObject = e.detail.streams[0];
 * });
 * await client.view();
 * // Later...
 * await client.stop();
 */
class WHEPClient extends EventTarget {
    /**
     * Create a new WHEP client
     * @param {string} endpoint - The WHEP endpoint URL
     * @param {Object} [options] - Configuration options
     * @param {string} [options.authToken] - Bearer token for authentication
     * @param {Object} [options.headers] - Additional HTTP headers
     * @param {RTCConfiguration} [options.iceServers] - Custom ICE servers
     * @param {boolean} [options.audio=true] - Request audio track
     * @param {boolean} [options.video=true] - Request video track
     * @param {boolean} [options.trickleIce=true] - Enable trickle ICE
     * @param {boolean} [options.debug=false] - Enable debug logging
     */
    constructor(endpoint, options = {}) {
        super();

        if (!endpoint) {
            throw new Error('WHEP endpoint URL is required');
        }

        this.endpoint = endpoint;
        this.options = {
            authToken: null,
            headers: {},
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun.cloudflare.com:3478' }
            ],
            audio: true,
            video: true,
            trickleIce: true,
            debug: false,
            ...options
        };

        this.pc = null;
        this.resourceUrl = null;
        this.etag = null;
        this.state = 'idle'; // idle, connecting, connected, disconnected, error
        this._pendingCandidates = [];
        this._candidateTimer = null;
        this._stream = null;
        this._generation = 0;
        this._stopPromise = null;
        this._cancelStreamWait = null;
    }

    /**
     * Log debug messages
     * @private
     */
    _log(...args) {
        if (this.options.debug) {
            console.log('[WHEPClient]', ...args);
        }
    }

    /**
     * Emit an event
     * @private
     */
    _emit(type, detail = {}) {
        this.dispatchEvent(new CustomEvent(type, { detail }));
    }

    /**
     * Start viewing the stream from the WHEP endpoint
     * @returns {Promise<MediaStream>} The received media stream
     */
    _assertActive(generation) {
        if (generation !== this._generation) throw new Error('WHEP view cancelled by stop');
    }

    async view() {
        if (this.state !== 'idle') {
            throw new Error(`Cannot view in state: ${this.state}`);
        }

        const generation = ++this._generation;
        this.state = 'connecting';
        this._emit('connecting');
        this._log('Connecting to WHEP endpoint:', this.endpoint);

        try {
            this._assertActive(generation);
            // Create peer connection
            const pc = this.pc = this._createPeerConnection();

            // Initialize stream upfront so callers always get a valid MediaStream
            // even if tracks arrive after view() returns (common with slow WHEP endpoints)
            const stream = this._stream = new MediaStream();

            // Set up event handlers
            this._setupPeerConnectionHandlers();

            // Add transceivers for receiving media
            if (this.options.audio) {
                this.pc.addTransceiver('audio', { direction: 'recvonly' });
                this._log('Added audio transceiver');
            }
            if (this.options.video) {
                this.pc.addTransceiver('video', { direction: 'recvonly' });
                this._log('Added video transceiver');
            }

            // Create offer
            const offer = await pc.createOffer();
            this._assertActive(generation);
            this._log('Created offer');

            await pc.setLocalDescription(offer);
            this._assertActive(generation);

            // Wait for ICE gathering if not using trickle ICE
            let sdp = offer.sdp;
            if (!this.options.trickleIce) {
                await this._waitForIceGathering(pc);
                this._assertActive(generation);
                sdp = pc.localDescription.sdp;
            }

            // Send offer to WHEP endpoint
            const response = await this._sendOffer(sdp, generation);
            this._assertActive(generation);

            if (response.counterOffer) {
                await this._answerCounterOffer(response, generation);
            } else {
                await pc.setRemoteDescription({ type: 'answer', sdp: response.sdp });
            }
            this._assertActive(generation);

            this._log('Remote description set');

            // Wait for stream to be ready
            await this._waitForStream(stream);
            this._assertActive(generation);

            this.state = 'connected';
            this._emit('connected', { resourceUrl: this.resourceUrl, stream: this._stream });
            this._log('Connected successfully');

            return stream;

        } catch (error) {
            // A stopped operation must not emit errors or close a replacement.
            if (generation !== this._generation) throw new Error('WHEP view cancelled by stop');
            this.state = 'error';
            this._emit('error', { error });
            this._log('View failed:', error);
            if (generation === this._generation) await this.stop();
            throw error;
        }
    }

    _createPeerConnection() {
        return new RTCPeerConnection({
            iceServers: this.options.iceServers,
            bundlePolicy: 'max-bundle',
            rtcpMuxPolicy: 'require'
        });
    }

    // draft-ietf-wish-whep-05 §4.3.2: answer the server's initial offer on
    // its session URL. Use a fresh peer so rejected-offer ICE is never sent.
    async _answerCounterOffer({ sdp, resourceUrl, expiresAt }, generation) {
        this._assertActive(generation);
        const rejectedPeer = this.pc;
        const pc = this._createPeerConnection();
        this.pc = pc;
        rejectedPeer.close();
        this._pendingCandidates = [];
        this._setupPeerConnectionHandlers(false);

        await pc.setRemoteDescription({ type: 'offer', sdp });
        this._assertActive(generation);
        for (const transceiver of pc.getTransceivers()) {
            if (this.options[transceiver.receiver.track.kind]) {
                transceiver.direction = 'recvonly';
            } else {
                transceiver.stop();
            }
        }
        const answer = await pc.createAnswer();
        this._assertActive(generation);
        await pc.setLocalDescription(answer);
        this._assertActive(generation);
        if (!pc.getTransceivers().some(transceiver => transceiver.currentDirection === 'recvonly')) {
            throw new Error('WHEP counter-offer has no compatible requested media');
        }
        await this._waitForIceGathering(pc);
        this._assertActive(generation);
        if (this.pc !== pc || pc.signalingState === 'closed') {
            throw new Error('WHEP connection stopped before answering counter-offer');
        }
        if (Date.now() >= expiresAt) {
            throw new Error('WHEP counter-offer expired');
        }

        this.resourceUrl = resourceUrl;
        const response = await fetch(resourceUrl, {
            method: 'PATCH',
            headers: { ...this._getAuthHeaders(), 'Content-Type': 'application/sdp' },
            body: pc.localDescription.sdp
        });
        this._assertActive(generation);
        if (response.status !== 204) {
            throw new Error(`WHEP counter-offer answer failed: ${response.status}`);
        }
        this.etag = response.headers.get('ETag');
    }

    /**
     * Set up peer connection event handlers
     * @private
     */
    _setupPeerConnectionHandlers(trickleIce = this.options.trickleIce) {
        const pc = this.pc;
        const generation = this._generation;
        const stream = this._stream;
        const active = () => this.pc === pc && this._generation === generation;
        // Handle incoming tracks
        pc.ontrack = (event) => {
            if (!active() || !this.options[event.track.kind]) return;
            this._log('Received track:', event.track.kind, event.track.id);

            stream.addTrack(event.track);

            this._emit('track', {
                track: event.track,
                streams: event.streams,
                transceiver: event.transceiver
            });
        };

        pc.onicecandidate = (event) => {
            // Always buffer candidates when trickle ICE is enabled
            // They will be sent once resourceUrl is available
            if (active() && event.candidate && trickleIce) {
                this._queueCandidate(event.candidate);
            }
        };

        pc.oniceconnectionstatechange = () => {
            if (!active()) return;
            this._log('ICE state:', pc.iceConnectionState);
            this._emit('icestate', { state: pc.iceConnectionState });
            if (!active()) return;

            if (pc.iceConnectionState === 'failed') {
                this._emit('error', { error: new Error('ICE connection failed') });
            }
            if (pc.iceConnectionState === 'disconnected') {
                this._emit('disconnected');
            }
        };

        pc.onconnectionstatechange = () => {
            if (!active()) return;
            this._log('Connection state:', pc.connectionState);
            this._emit('connectionstate', { state: pc.connectionState });
        };
    }

    /**
     * Wait for stream to have at least one track
     * Resolves immediately when the first track arrives (don't wait for all requested tracks
     * since many endpoints only provide video or audio, not both)
     * @private
     */
    _waitForStream(stream = this._stream) {
        return new Promise((resolve) => {
            // Resolve immediately if we already have any track
            if (stream && stream.getTracks().length > 0) {
                resolve();
                return;
            }

            let resolved = false;
            const done = () => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timeout);
                this.removeEventListener('track', onTrack);
                if (this._cancelStreamWait === done) this._cancelStreamWait = null;
                resolve();
            };

            // Short timeout - if no tracks arrive quickly, proceed anyway
            // (the connection may still be establishing or the endpoint may not have media yet)
            const timeout = setTimeout(() => {
                this._log('Stream wait timed out, proceeding');
                done();
            }, 3000);

            // Resolve as soon as we get ANY track
            const onTrack = () => {
                this._log('First track received, stream ready');
                done();
            };

            this._cancelStreamWait = done;
            this.addEventListener('track', onTrack);
        });
    }

    /**
     * Queue ICE candidate for batch sending
     * @private
     */
    _queueCandidate(candidate) {
        this._pendingCandidates.push(candidate);

        // Only start the send timer if we have a resource URL
        // Otherwise candidates will be flushed when resourceUrl becomes available
        if (this.resourceUrl) {
            if (this._candidateTimer) {
                clearTimeout(this._candidateTimer);
            }
            this._candidateTimer = setTimeout(() => {
                this._sendCandidates();
            }, 50);
        }
    }

    /**
     * Flush any buffered ICE candidates
     * Called after resourceUrl becomes available
     * @private
     */
    _flushCandidates() {
        if (this._pendingCandidates.length > 0 && this.resourceUrl) {
            this._log('Flushing', this._pendingCandidates.length, 'buffered ICE candidates');
            // Small delay to batch any candidates that arrive right after
            if (this._candidateTimer) {
                clearTimeout(this._candidateTimer);
            }
            this._candidateTimer = setTimeout(() => {
                this._sendCandidates();
            }, 50);
        }
    }

    /**
     * Send queued ICE candidates via PATCH
     * @private
     */
    async _sendCandidates() {
        if (!this._pendingCandidates.length || !this.resourceUrl) {
            return;
        }

        const candidates = this._pendingCandidates.splice(0);
        this._log('Sending', candidates.length, 'ICE candidates');

        // Format candidates as SDP fragment
        let fragment = 'a=ice-ufrag:' + this._extractIceCredentials().ufrag + '\r\n';
        fragment += 'a=ice-pwd:' + this._extractIceCredentials().pwd + '\r\n';

        for (const candidate of candidates) {
            fragment += 'a=' + candidate.candidate + '\r\n';
        }

        try {
            const headers = {
                'Content-Type': 'application/trickle-ice-sdpfrag',
                ...this._getAuthHeaders()
            };

            if (this.etag) {
                headers['If-Match'] = this.etag;
            }

            const response = await fetch(this.resourceUrl, {
                method: 'PATCH',
                headers,
                body: fragment
            });

            if (!response.ok && response.status !== 204) {
                this._log('PATCH failed:', response.status);
            }
        } catch (error) {
            this._log('Failed to send candidates:', error);
        }
    }

    /**
     * Extract ICE credentials from local description
     * @private
     */
    _extractIceCredentials() {
        const sdp = this.pc.localDescription?.sdp || '';
        const ufragMatch = sdp.match(/a=ice-ufrag:(.+)/);
        const pwdMatch = sdp.match(/a=ice-pwd:(.+)/);
        return {
            ufrag: ufragMatch ? ufragMatch[1].trim() : '',
            pwd: pwdMatch ? pwdMatch[1].trim() : ''
        };
    }

    /**
     * Wait for ICE gathering to complete
     * @private
     */
    _waitForIceGathering(pc = this.pc) {
        return new Promise((resolve) => {
            if (pc.iceGatheringState === 'complete') {
                resolve();
                return;
            }

            const done = () => {
                clearTimeout(timer);
                pc.removeEventListener('icegatheringstatechange', checkState);
                resolve();
            };
            const checkState = () => {
                if (pc.iceGatheringState === 'complete') done();
            };
            const timer = setTimeout(done, 5000);
            pc.addEventListener('icegatheringstatechange', checkState);
        });
    }

    /**
     * Get authentication headers
     * @private
     */
    _getAuthHeaders() {
        const headers = { ...this.options.headers };
        if (this.options.authToken) {
            headers['Authorization'] = `Bearer ${this.options.authToken}`;
        }
        return headers;
    }

    /**
     * Send SDP offer to WHEP endpoint
     * @private
     */
    async _sendOffer(sdp, generation) {
        const endpoint = this.endpoint;
        const authHeaders = this._getAuthHeaders();
        this._log('Sending offer to', endpoint);

        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/sdp',
                ...authHeaders
            },
            body: sdp
        });

        const contentType = response.headers.get('Content-Type') || '';
        if (response.status === 406 && /^application\/sdp(?:\s*;|$)/i.test(contentType.trim())) {
            // A counter-offer is not yet an accepted session. Keep the
            // existing expiry behavior for cancelled/unanswered offers.
            this._assertActive(generation);
            const location = response.headers.get('Location');
            if (!location) throw new Error('WHEP counter-offer missing Location');

            const validity = contentType.match(/;\s*valid-until\s*=\s*"([^"]+)"/i);
            const receivedAt = Date.now();
            const serverDate = Date.parse(response.headers.get('Date'));
            const reference = Number.isFinite(serverDate) ? serverDate : receivedAt;
            const lifetimeMs = validity ? Date.parse(validity[1]) - reference : 30000;
            if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0) {
                throw new Error('WHEP counter-offer expired or has an invalid expiry');
            }

            const sdp = await response.text();
            this._assertActive(generation);
            return {
                counterOffer: true,
                resourceUrl: new URL(location, response.url || endpoint).href,
                sdp,
                expiresAt: receivedAt + lifetimeMs
            };
        }

        if (!response.ok) {
            const errorText = await response.text().catch(() => '');
            throw new Error(`WHEP request failed: ${response.status} ${response.statusText} ${errorText}`);
        }

        // Get resource URL from Location header
        const location = response.headers.get('Location');
        const resourceUrl = location ? new URL(location, endpoint).href : null;
        if (generation !== this._generation) {
            // A successful delayed POST may allocate a session after Stop.
            if (resourceUrl && resourceUrl !== this.resourceUrl) {
                try {
                    await fetch(resourceUrl, { method: 'DELETE', headers: authHeaders });
                } catch (error) {
                    this._log('Late resource DELETE failed:', error);
                }
            }
            this._assertActive(generation);
        }
        if (resourceUrl) {
            this.resourceUrl = resourceUrl;
            this._log('Resource URL:', this.resourceUrl);

            // Flush any ICE candidates that were buffered before resourceUrl was available
            this._flushCandidates();
        }

        // Get ETag for subsequent requests
        this.etag = response.headers.get('ETag');

        // Parse Link header for ICE servers
        const linkHeader = response.headers.get('Link');
        if (linkHeader) {
            this._parseIceServersFromLink(linkHeader);
        }

        const answerSdp = await response.text();
        return { sdp: answerSdp };
    }

    /**
     * Parse ICE servers from Link header
     * @private
     */
    _parseIceServersFromLink(linkHeader) {
        const links = linkHeader.split(',');
        const iceServers = [];

        for (const link of links) {
            const match = link.match(/<([^>]+)>.*rel="ice-server"/);
            if (match) {
                iceServers.push({ urls: match[1] });
            }
        }

        if (iceServers.length > 0) {
            this._log('Received ICE servers from Link header:', iceServers);
        }
    }

    /**
     * Get the received media stream
     * @returns {MediaStream|null}
     */
    getStream() {
        return this._stream;
    }

    /**
     * Get connection statistics
     * @returns {Promise<RTCStatsReport>}
     */
    async getStats() {
        if (!this.pc) {
            throw new Error('Not connected');
        }
        return this.pc.getStats();
    }

    /**
     * Mute/unmute received audio locally
     * @param {boolean} muted - Whether to mute
     */
    muteAudio(muted) {
        if (this._stream) {
            for (const track of this._stream.getAudioTracks()) {
                track.enabled = !muted;
            }
        }
    }

    /**
     * Mute/unmute received video locally
     * @param {boolean} muted - Whether to mute
     */
    muteVideo(muted) {
        if (this._stream) {
            for (const track of this._stream.getVideoTracks()) {
                track.enabled = !muted;
            }
        }
    }

    /**
     * Stop viewing and clean up
     * @returns {Promise<void>}
     */
    async stop() {
        if (this._stopPromise) return this._stopPromise;
        this._log('Stopping');
        ++this._generation;
        this.state = 'stopping';
        this._cancelStreamWait?.();

        if (this._candidateTimer) {
            clearTimeout(this._candidateTimer);
            this._candidateTimer = null;
        }

        const pc = this.pc;
        const stream = this._stream;
        const resourceUrl = this.resourceUrl;
        const headers = this._getAuthHeaders();
        this.pc = null;
        this.resourceUrl = null;
        this.etag = null;
        this._pendingCandidates = [];
        this._stream = null;
        this._stopPromise = Promise.resolve().then(async () => {
            try {
                if (resourceUrl) {
                    try {
                        await fetch(resourceUrl, { method: 'DELETE', headers });
                        this._log('Sent DELETE to resource URL');
                    } catch (error) {
                        this._log('DELETE failed:', error);
                    }
                }
                for (const track of stream?.getTracks() || []) track.stop();
                pc?.close();
            } finally {
                this.state = 'idle';
                this._stopPromise = null;
                this._emit('stopped');
            }
        });
        return this._stopPromise;
    }

    /**
     * Restart ICE (if supported by the server)
     * @returns {Promise<void>}
     */
    async restartIce() {
        if (!this.pc || !this.resourceUrl) {
            throw new Error('Not connected');
        }

        this._log('Restarting ICE');

        const offer = await this.pc.createOffer({ iceRestart: true });
        await this.pc.setLocalDescription(offer);

        if (!this.options.trickleIce) {
            await this._waitForIceGathering();
        }

        const headers = {
            'Content-Type': 'application/sdp',
            ...this._getAuthHeaders()
        };

        if (this.etag) {
            headers['If-Match'] = this.etag;
        }

        const response = await fetch(this.resourceUrl, {
            method: 'PATCH',
            headers,
            body: this.pc.localDescription.sdp
        });

        if (!response.ok) {
            throw new Error(`ICE restart failed: ${response.status}`);
        }

        const answerSdp = await response.text();
        await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

        this.etag = response.headers.get('ETag') || this.etag;
        this._log('ICE restarted');
    }
}

// Export for different module systems
if (typeof module !== 'undefined' && module.exports) {
    module.exports = WHEPClient;
}
if (typeof window !== 'undefined') {
    window.WHEPClient = WHEPClient;
}
