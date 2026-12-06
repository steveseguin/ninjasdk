const { test } = require('node:test');
const assert = require('node:assert/strict');
const WHEPClient = require('@vdoninja/sdk/whep');

class Peer extends EventTarget {
    static instances = [];
    constructor() {
        super();
        Peer.instances.push(this);
        this.iceGatheringState = 'complete';
        this.signalingState = 'stable';
        this.transceivers = [];
    }
    addTransceiver(kind, options) {
        this.transceivers.push({
            direction: options.direction,
            receiver: { track: { kind } },
            stop() { this.direction = 'stopped'; }
        });
    }
    getTransceivers() { return this.transceivers; }
    createOffer() { return { type: 'offer', sdp: 'viewer-offer' }; }
    createAnswer() { return { type: 'answer', sdp: 'viewer-answer' }; }
    async setLocalDescription(description) {
        this.localDescription = description;
        if (description.type === 'answer') {
            for (const transceiver of this.transceivers) {
                transceiver.currentDirection = transceiver.direction === 'stopped' ? null : transceiver.direction;
            }
        }
        this.onicecandidate?.({ candidate: { candidate: 'candidate:fixture' } });
    }
    async setRemoteDescription(description) {
        assert.notEqual(description.sdp, 'invalid-sdp', 'SDP parse error');
        this.remoteDescription = description;
        if (description.type === 'offer') {
            if (description.sdp !== 'audio-only-offer') {
                this.addTransceiver('video', { direction: 'sendrecv' });
            }
            this.addTransceiver('audio', { direction: 'sendrecv' });
        }
    }
    close() { this.signalingState = 'closed'; }
}

async function fixture(t, status, headers, body, patchStatus = 204) {
    const original = {
        fetch: global.fetch,
        RTCPeerConnection: global.RTCPeerConnection,
        MediaStream: global.MediaStream
    };
    t.after(() => Object.assign(global, original));
    Peer.instances = [];
    global.RTCPeerConnection = Peer;
    global.MediaStream = class { getTracks() { return []; } };
    const requests = [];
    global.fetch = async (url, request) => {
        requests.push({ url, ...request });
        if (request.method === 'POST') return new Response(body, { status, headers });
        if (request.method === 'PATCH') return new Response(null, { status: patchStatus, headers: { ETag: '"new"' } });
        return new Response(null, { status: 200 });
    };
    const viewer = new WHEPClient('http://127.0.0.1/whep/endpoint', {
        authToken: 'fixture', audio: false, iceServers: []
    });
    viewer._waitForStream = async () => {};
    return { viewer, requests };
}

const session = 'http://127.0.0.1/session/123';
const offerHeaders = { Location: '../session/123', 'Content-Type': 'application/sdp' };

test('successful viewer offer still installs the server answer and deletes its session', async t => {
    const { viewer, requests } = await fixture(t, 201, offerHeaders, 'server-answer');
    await viewer.view();
    assert.deepEqual(viewer.pc.remoteDescription, { type: 'answer', sdp: 'server-answer' });
    await viewer.stop();
    assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
        ['POST', 'http://127.0.0.1/whep/endpoint'], ['DELETE', session]
    ]);
});

test('counter-offer answers on the session URL without leaking stale ICE candidates', async t => {
    const { viewer, requests } = await fixture(t, 406, offerHeaders, 'server-offer');
    await viewer.view();
    assert.equal(Peer.instances.length, 2);
    assert.equal(Peer.instances[0].signalingState, 'closed');
    assert.deepEqual(viewer.pc.remoteDescription, { type: 'offer', sdp: 'server-offer' });
    assert.deepEqual(viewer.pc.getTransceivers().map(({ direction }) => direction), ['recvonly', 'stopped']);
    assert.equal(viewer.etag, '"new"');
    await new Promise(resolve => setTimeout(resolve, 80));
    await viewer.stop();
    assert.deepEqual(requests.map(({ method }) => method), ['POST', 'PATCH', 'DELETE']);
    assert.deepEqual(requests[1], {
        url: session,
        method: 'PATCH',
        headers: { 'Content-Type': 'application/sdp', Authorization: 'Bearer fixture' },
        body: 'viewer-answer'
    });
});

for (const [name, headers, body, error] of [
    ['generic 406', { 'Content-Type': 'text/plain' }, 'not acceptable', /request failed: 406/],
    ['missing Location', { 'Content-Type': 'application/sdp' }, 'server-offer', /missing Location/],
    ['expired offer', {
        ...offerHeaders, 'Content-Type': 'application/sdp; valid-until="Wed, 09 Oct 2024 10:00:00 GMT"'
    }, 'server-offer', /expired/],
    ['invalid SDP', offerHeaders, 'invalid-sdp', /SDP parse error/],
    ['no requested media', offerHeaders, 'audio-only-offer', /no compatible requested media/]
]) {
    test(name + ' sends no answer PATCH', async t => {
        const { viewer, requests } = await fixture(t, 406, headers, body);
        await assert.rejects(viewer.view(), error);
        assert.equal(viewer.state, 'idle');
        assert.deepEqual(requests.map(({ method }) => method), ['POST']);
    });
}

test('rejected answer cleans up the session and peer', async t => {
    const { viewer, requests } = await fixture(t, 406, offerHeaders, 'server-offer', 422);
    await assert.rejects(viewer.view(), /answer failed: 422/);
    assert.deepEqual(requests.map(({ method }) => method), ['POST', 'PATCH', 'DELETE']);
    assert.equal(viewer.state, 'idle');
    assert.ok(Peer.instances.every(pc => pc.signalingState === 'closed'));
});
