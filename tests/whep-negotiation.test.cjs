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


// Actual exported client with browser peer and HTTP mocks. No network.
function cancellationFixture({waitForTrack = false, delayPatch = false} = {}) {
    const vm = require('node:vm');
    const fs = require('node:fs');
    const path = require('node:path');
    const requests = [], peers = [], timers = new Map();
    let timerId = 0;
    class RacePeer extends Peer {
        constructor() { super(); peers.push(this); }
        async setLocalDescription(desc) {
            await super.setLocalDescription(desc);
        }
    }
    class Stream {
        constructor() { this.tracks = []; }
        getTracks() { return this.tracks; }
        addTrack(track) { this.tracks.push(track); }
    }
    const context = vm.createContext({module:{exports:{}}, EventTarget, CustomEvent,
        RTCPeerConnection: RacePeer, MediaStream: Stream, URL,
        setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); },
        fetch(url, options) {
            let resolve, reject;
            const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
            requests.push({url, ...options, resolve, reject});
            if (options.method === 'DELETE') resolve({ok:true});
            if (options.method === 'PATCH' && !delayPatch) resolve({status:204, headers:{get:()=> '"answer"'}});
            return promise;
        }
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../whep-client.js'),'utf8'),context);
    const viewer = new context.module.exports('https://example.invalid/whep', {audio:false, iceServers:[], authToken:'fake-token'});
    if (!waitForTrack) viewer._waitForStream = async () => {};
    function reply(request, id, status = 201, bodyPromise = null) {
        request.resolve({ok:status===201, status, headers:{get:name =>
            name === 'Location' ? '/session/'+id : name === 'Content-Type' ? 'application/sdp' :
                name === 'ETag' ? '"'+id+'"' : null}, text:()=>bodyPromise || Promise.resolve('sdp-'+id)});
    }
    function track(peer, id) {
        const mediaTrack = {kind:'video', id, stop() { this.stopped = true; }};
        peer.ontrack({track:mediaTrack, streams:[]});
        return mediaTrack;
    }
    function runTimers() {
        for (const [id, fn] of [...timers]) { timers.delete(id); fn(); }
    }
    return {viewer, peers, requests, timers, reply, track, runTimers};
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const rejected = promise => promise.then(() => null, err => err);
const deletionUrls = h => h.requests.filter(r=>r.method==='DELETE').map(r=>r.url);

for (const outcome of ['201','406','error']) {
    test('WHEP replacement is fenced from a late ' + outcome + ' POST', async () => {
        const h = cancellationFixture(), v = h.viewer;
        const events = [];
        for (const e of ['connected','error','stopped']) v.addEventListener(e,()=>events.push(e));
        const first = rejected(v.view());
        await tick();
        const old = h.peers[0];
        await v.stop();
        assert.equal(old.signalingState, 'closed');
        const second = v.view(); await tick();
        const replacement = h.peers[1];
        if (outcome === 'error') h.requests[0].reject(new Error('late HTTP failure'));
        else h.reply(h.requests[0], 'A', Number(outcome));
        const error = await first;
        assert.match(error?.message || '', /cancelled by stop/);
        assert.equal(v.pc, replacement); assert.equal(v.state,'connecting');
        assert.equal(replacement.remoteDescription,undefined);
        assert.deepEqual(events,['stopped']);
        assert.deepEqual(deletionUrls(h), outcome==='201' ? ['https://example.invalid/session/A'] : []);
        assert.equal(h.requests.filter(r=>r.method==='PATCH').length,0);
        if (outcome==='201') assert.equal(h.requests.find(r=>r.method==='DELETE').headers.Authorization,'Bearer fake-token');
        h.reply(h.requests[1], 'B'); await second;
        assert.equal(replacement.remoteDescription.sdp,'sdp-B');
        assert.equal(v.resourceUrl,'https://example.invalid/session/B');
        await v.stop();
        assert.deepEqual(deletionUrls(h), outcome==='201' ?
            ['https://example.invalid/session/A','https://example.invalid/session/B'] :
            ['https://example.invalid/session/B']);
        assert.deepEqual(events,['stopped','connected','stopped']);
    });
}
test('WHEP Stop after 201 headers but before SDP body retires the resource once', async () => {
    const h = cancellationFixture(), v = h.viewer;
    let finishBody; const body = new Promise(resolve=>{finishBody=resolve;});
    const first = rejected(v.view()); await tick();
    h.reply(h.requests[0],'A',201,body); await tick();
    await v.stop(); assert.deepEqual(deletionUrls(h),['https://example.invalid/session/A']);
    const second = v.view(); await tick();
    const postB = h.requests.find(r=>r.method==='POST' && r!==h.requests[0]);
    const replacement = v.pc;
    finishBody('old-answer'); assert.match((await first)?.message || '', /cancelled by stop/);
    assert.equal(v.pc,replacement); assert.equal(replacement.remoteDescription,undefined);
    assert.deepEqual(deletionUrls(h),['https://example.invalid/session/A']);
    h.reply(postB,'B'); await second; await v.stop();
});
test('WHEP late counter-offer answer PATCH cannot replace new ETag or emit connected', async () => {
    const h = cancellationFixture({delayPatch:true}), v = h.viewer;
    const events=[]; v.addEventListener('connected',()=>events.push(v.resourceUrl));
    const first=rejected(v.view()); await tick();
    h.reply(h.requests[0],'A',406); await tick();
    const patch=h.requests.find(r=>r.method==='PATCH');
    assert.ok(patch); assert.equal(patch.url,'https://example.invalid/session/A');
    await v.stop(); assert.deepEqual(deletionUrls(h),['https://example.invalid/session/A']);
    const second=v.view(); await tick();
    const postB=h.requests.find(r=>r.method==='POST' && r!==h.requests[0]);
    h.reply(postB,'B'); await second;
    patch.resolve({status:204,headers:{get:()=>'"A-late"'}});
    assert.match((await first)?.message || '', /cancelled by stop/);
    assert.equal(v.etag,'"B"'); assert.equal(v.resourceUrl,'https://example.invalid/session/B');
    assert.deepEqual(events,['https://example.invalid/session/B']);
    await v.stop();
});
test('WHEP Stop wakes a pending track wait without affecting the new stream', async () => {
    const h=cancellationFixture({waitForTrack:true}), v=h.viewer;
    const first=rejected(v.view()); await tick();
    h.reply(h.requests[0],'A'); await tick();
    const oldStream=v.getStream(), oldPeer=v.pc;
    await v.stop();
    const second=v.view(); await tick();
    const postB=h.requests.find(r=>r.method==='POST' && r!==h.requests[0]);
    h.reply(postB,'B'); await tick();
    const newTrack=h.track(v.pc,'new'); h.runTimers();
    assert.match((await first)?.message || '', /cancelled by stop/);
    assert.equal(await second,v.getStream()); assert.notEqual(v.getStream(),oldStream);
    assert.deepEqual(oldStream.getTracks(),[]);
    assert.equal(oldPeer.signalingState,'closed');
    assert.equal(newTrack.stopped,undefined); await v.stop(); assert.equal(newTrack.stopped,true);
});
test('WHEP stopped peer callbacks are ignored and concurrent Stop sends one DELETE', async () => {
    const h=cancellationFixture(), v=h.viewer;
    let stopped=0; v.addEventListener('stopped',()=>stopped++);
    let states=0; v.addEventListener('icestate',()=>states++);
    const first=v.view(); await tick(); h.reply(h.requests[0],'A'); await first;
    const old=v.pc;
    await Promise.all([v.stop(),v.stop()]);
    assert.deepEqual(deletionUrls(h),['https://example.invalid/session/A']);
    assert.equal(stopped,1);
    const second=v.view(); await tick(); const replacement=v.pc;
    old.oniceconnectionstatechange();
    old.onicecandidate({candidate:{candidate:'old'}});
    h.track(old,'old-track');
    assert.equal(states,0); assert.equal(v.getStream().getTracks().length,0);
    assert.equal(v.pc,replacement);
    // The replacement's own offer may have queued a candidate.
    assert.ok(v._pendingCandidates.every(c=>c.candidate!=='old'));
    h.reply(h.requests.find(r=>r.method==='POST'&&r!==h.requests[0]),'B');
    await second; await v.stop();
});
