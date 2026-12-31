'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

if (!global.CustomEvent) {
    global.CustomEvent = class extends Event {
        constructor(type, options) {
            super(type);
            this.detail = options?.detail;
        }
    };
}
if (!global.WebSocket) {
    global.WebSocket = { OPEN: 1, CONNECTING: 0, CLOSING: 2, CLOSED: 3 };
}

const TARGETS = [
    ['source', require('../vdoninja-sdk.js')],
    ['minified', require('../vdoninja-sdk.min.js')],
];

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeTimers(t) {
    const timers = new Map();
    const intervals = new Map();
    t.mock.method(global, 'setTimeout', (callback, delay) => {
        const id = { delay, unref() {} };
        timers.set(id, callback);
        return id;
    });
    t.mock.method(global, 'clearTimeout', (id) => timers.delete(id));
    t.mock.method(global, 'setInterval', (callback, delay) => {
        const id = { delay, unref() {} };
        intervals.set(id, callback);
        return id;
    });
    t.mock.method(global, 'clearInterval', (id) => intervals.delete(id));
    return {
        timers,
        intervals,
        runAllTimers() {
            const entries = [...timers.entries()];
            timers.clear();
            for (const [, cb] of entries) cb();
        },
        runNextTimer() {
            const first = timers.entries().next();
            if (first.done) return false;
            const [id, cb] = first.value;
            timers.delete(id);
            cb();
            return true;
        },
        runAllIntervals() {
            for (const [, cb] of [...intervals.entries()]) cb();
        },
    };
}

function makeConnectedSdk(SDK, opts = {}) {
    const sdk = new SDK({ password: false, turnServers: false, ...opts });
    const sent = [];
    sdk.state.connected = true;
    sdk.signaling = {
        readyState: global.WebSocket.OPEN,
        send(raw) {
            sent.push(JSON.parse(raw));
        },
        close() {},
    };
    return { sdk, sent };
}

function makeFakeChannel(label) {
    return {
        label,
        readyState: 'open',
        bufferedAmount: 0,
        closed: false,
        sent: [],
        onmessage: null,
        onerror: null,
        onclose: null,
        send(msg) {
            this.sent.push(msg);
        },
        close() {
            if (this.closed) return;
            this.closed = true;
            this.readyState = 'closed';
            if (typeof this.onclose === 'function') this.onclose();
        },
        deliver(data) {
            if (typeof this.onmessage === 'function') this.onmessage({ data });
        },
    };
}

for (const [bundleName, SDK] of TARGETS) {
    // =========================================================================
    // Issue #33: on() / off() / once() event alias semantics
    // =========================================================================
    test(`[${bundleName}] #33: once() fires once, off() cancels once(), wrong event does not cancel`, () => {
        const sdk = new SDK({ password: false, turnServers: false });
        const emit = (type, detail) => sdk.dispatchEvent(new CustomEvent(type, { detail }));

        // Ordinary once() fires exactly once.
        let count = 0;
        const h1 = () => { count++; };
        sdk.once('ready', h1);
        emit('ready');
        emit('ready');
        assert.equal(count, 1);

        // once() then off() with same event/handler -> 0 callbacks.
        let cancelledCount = 0;
        const h2 = () => { cancelledCount++; };
        sdk.once('ready', h2);
        sdk.off('ready', h2);
        emit('ready');
        emit('ready');
        assert.equal(cancelledCount, 0);

        // Repeat off() is a safe no-op.
        assert.doesNotThrow(() => sdk.off('ready', h2));

        // once() then off() on a different event leaves original intact.
        let wrongEvtCount = 0;
        const h3 = () => { wrongEvtCount++; };
        sdk.once('ready', h3);
        sdk.off('other', h3);
        emit('ready');
        emit('ready');
        assert.equal(wrongEvtCount, 1);

        // Direct EventTarget addEventListener still works and can be removed by off().
        let directCount = 0;
        const hDirect = () => { directCount++; };
        sdk.addEventListener('direct', hDirect);
        emit('direct');
        sdk.off('direct', hDirect);
        emit('direct');
        assert.equal(directCount, 1);
    });

    test(`[${bundleName}] #33: repeated once(), mixed on()/once(), and re-registration inside callback`, () => {
        const sdk = new SDK({ password: false, turnServers: false });
        const emit = (type, detail) => sdk.dispatchEvent(new CustomEvent(type, { detail }));

        // Two once registrations then off() once (Node-style LIFO) leaves 1.
        let twoOnce = 0;
        const hTwo = () => { twoOnce++; };
        sdk.once('tick', hTwo);
        sdk.once('tick', hTwo);
        sdk.off('tick', hTwo);
        emit('tick');
        emit('tick');
        assert.equal(twoOnce, 1);

        // Mixed on() then once() then off() removes most-recent once(), keeping on().
        let mixedA = 0;
        const hMixedA = () => { mixedA++; };
        sdk.on('mixA', hMixedA);
        sdk.once('mixA', hMixedA);
        sdk.off('mixA', hMixedA);
        emit('mixA');
        emit('mixA');
        assert.equal(mixedA, 2);
        sdk.off('mixA', hMixedA);
        emit('mixA');
        assert.equal(mixedA, 2);

        // Mixed once() then on() then off() removes most-recent on(), keeping once().
        let mixedB = 0;
        const hMixedB = () => { mixedB++; };
        sdk.once('mixB', hMixedB);
        sdk.on('mixB', hMixedB);
        sdk.off('mixB', hMixedB);
        emit('mixB');
        emit('mixB');
        assert.equal(mixedB, 1);

        // Re-registration inside once() callback works cleanly and can subsequently be cancelled.
        let reRegCalls = 0;
        const hReReg = () => {
            reRegCalls++;
            if (reRegCalls === 1) {
                sdk.once('chain', hReReg);
            }
        };
        sdk.once('chain', hReReg);
        emit('chain');
        assert.equal(reRegCalls, 1);
        sdk.off('chain', hReReg);
        emit('chain');
        assert.equal(reRegCalls, 1, 're-registered once() inside callback must be cancellable via off()');

        // Re-registered once() fires if not cancelled.
        let reReg2 = 0;
        const hReReg2 = () => {
            reReg2++;
            if (reReg2 === 1) sdk.once('chain2', hReReg2);
        };
        sdk.once('chain2', hReReg2);
        emit('chain2');
        emit('chain2');
        emit('chain2');
        assert.equal(reReg2, 2);
    });

    // =========================================================================
    // Issue #35: stopViewing per-stream operation fencing & deferred cleanup
    // =========================================================================
    test(`[${bundleName}] #35: stopViewing during pending hash cancels attempt without sending play`, async (t) => {
        fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK, { password: 'secret' });
        const hashA = deferred();
        sdk._hashStreamID = () => hashA.promise;

        const stopped = [];
        sdk.on('viewingStopped', (e) => stopped.push(e.detail.streamID));

        const pA = sdk.view('sample');
        await flush();
        sdk.stopViewing('sample');
        await flush();

        hashA.resolve('hash_A');
        await assert.rejects(pA, /cancelled/i);
        await flush();

        assert.equal(sent.length, 0, 'stopped attempt must never send play');
        assert.equal(sdk._pendingViews.has('sample'), false);
        assert.equal(sdk._connectionIntent.views.has('sample'), false);
        assert.equal(sdk._stoppedViews.has('sample'), true);
        assert.deepEqual(stopped, ['sample']);
    });

    test(`[${bundleName}] #35: stop + restart out-of-order hash preserves replacement and rejects stale`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK, { password: 'secret' });
        const hashA = deferred();
        const hashB = deferred();
        let n = 0;
        sdk._hashStreamID = () => (++n === 1 ? hashA.promise : hashB.promise);

        const pA = sdk.view('sample', { audio: false });
        const pAErr = pA.then(() => null, (err) => err);
        await flush();
        sdk.stopViewing('sample');
        const pB = sdk.view('sample', { audio: true });
        await flush();

        // Resolve replacement B first, then stale A.
        hashB.resolve('hash_B');
        await flush();
        hashA.resolve('hash_A');
        assert.match((await pAErr)?.message || '', /cancelled|superseded/i);
        await flush();

        assert.deepEqual(sent, [{ request: 'play', streamID: 'hash_B' }]);
        assert.equal(sdk._pendingViews.get('sample')?.hashedStreamID, 'hash_B');
        assert.equal(sdk._pendingViews.get('sample')?.options?.audio, true);
        assert.equal(sdk._stoppedViews.has('sample'), false);

        // Attach connection for B so pB resolves cleanly.
        const pcB = { id: 'pcB', close() {} };
        sdk.connections.set('u1', { viewer: { streamID: 'sample', pc: pcB } });
        clock.runAllIntervals();
        assert.equal(await pB, pcB);
    });

    test(`[${bundleName}] #35: stopViewing during pending wait rejects caller and does not schedule retry; unrelated stream proceeds`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK, { password: false });

        const pA = sdk.view('streamA');
        const pOther = sdk.view('streamB');
        await flush();
        assert.equal(sent.length, 2);

        sdk.stopViewing('streamA');
        await assert.rejects(pA, /stopped|cancelled/i);
        assert.equal(sdk._viewRetryTimers.has('streamA'), false);

        // Unrelated streamB still resolves normally.
        const pcOther = { id: 'pcOther', close() {} };
        sdk.connections.set('uB', { viewer: { streamID: 'streamB', pc: pcOther } });
        clock.runAllIntervals();
        assert.equal(await pOther, pcOther);
    });

    test(`[${bundleName}] #35: ordinary timeout sets up retry and stopViewing cancels retry; disconnect cancels wait`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK, { password: false });

        // Timeout -> schedules retry.
        const p1 = sdk.view('retryStream');
        await flush();
        assert.equal(sent.length, 1);
        clock.runNextTimer(); // 15s view wait timeout
        assert.equal(await p1, null);
        assert.equal(sdk._viewRetryTimers.has('retryStream'), true);

        // Stop cancels the pending retry timer.
        sdk.stopViewing('retryStream');
        assert.equal(sdk._viewRetryTimers.has('retryStream'), false);
        clock.runAllTimers();
        await flush();
        assert.equal(sent.length, 1, 'stopped retry must not send another play');

        // Intentional disconnect cancels an active wait.
        const p2 = sdk.view('discStream');
        const p2Err = p2.then(() => null, (err) => err);
        await flush();
        const discPromise = sdk.disconnect();
        assert.match((await p2Err)?.message || '', /disconnect/i);
        clock.runAllTimers();
        await discPromise;
    });

    test(`[${bundleName}] #35: deferred stopViewing bye flush never closes a newer replacement viewer or emits stale viewingStopped`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk } = makeConnectedSdk(SDK, { password: false });

        let oldClosed = false;
        let newClosed = false;
        const oldDc = {
            readyState: 'open',
            bufferedAmount: 64, // delays bye flush until timer tick
            sent: [],
            send(m) { this.sent.push(JSON.parse(m)); },
        };
        const oldViewer = {
            uuid: 'peer-1',
            streamID: 'live1',
            pc: { close() { oldClosed = true; } },
            dataChannel: oldDc,
        };
        sdk.connections.set('peer-1', { viewer: oldViewer });

        const stoppedEvents = [];
        sdk.on('viewingStopped', (e) => stoppedEvents.push(e.detail.streamID));

        // Start stopViewing while oldDc still has buffered bytes (deferred cleanup).
        sdk.stopViewing('live1');
        assert.deepEqual(oldDc.sent, [{ bye: true }]);
        assert.equal(oldClosed, false);

        // Restart viewing on the same streamID + peer UUID BEFORE old bye flush finishes.
        const newViewer = {
            uuid: 'peer-1',
            streamID: 'live1',
            pc: { close() { newClosed = true; } },
            dataChannel: { readyState: 'open', bufferedAmount: 0, send() {} },
        };
        const pNew = sdk.view('live1');
        await flush();
        sdk.connections.set('peer-1', { viewer: newViewer });
        clock.runAllIntervals();
        assert.equal(await pNew, newViewer.pc);

        // Now finish flushing the old bye buffer and run deferred cleanup.
        oldDc.bufferedAmount = 0;
        clock.runAllTimers();
        await flush();

        assert.equal(oldClosed, true, 'captured old viewer must be closed');
        assert.equal(newClosed, false, 'replacement viewer must NOT be closed by stale deferred cleanup');
        assert.equal(sdk.connections.get('peer-1')?.viewer, newViewer, 'replacement viewer must remain registered');
        assert.deepEqual(stoppedEvents, [], 'must not emit stale viewingStopped over active replacement viewer');
    });

    // =========================================================================
    // Issue #32: stale file channel retirement & transfer ownership fencing
    // =========================================================================
    test(`[${bundleName}] #32: stale channel close / delayed header / EOF1 / EOF2 never corrupt retry B`, async (t) => {
        for (const staleAction of ['close_before_header', 'delayed_eof1', 'delayed_eof2']) {
            const clock = fakeTimers(t);
            const { sdk } = makeConnectedSdk(SDK, { password: false });
            sdk._sendDataInternal = () => {};
            const conn = { uuid: 'peerA', streamID: 's1' };

            const events = [];
            for (const ev of ['fileTransferStart', 'fileTransferProgress', 'fileTransferComplete', 'fileTransferError', 'fileTransferCancelled']) {
                sdk.on(ev, (e) => events.push({ ev, detail: e.detail }));
            }

            // 1. Request A + attach channel A before A's header arrives.
            const reqA = sdk.requestFile('peerA', 'file1', { timeout: 100 });
            const chA = makeFakeChannel('file1');
            sdk._setupFileReceiveChannel(conn, chA, 'file1');

            // 2. Fire A's start timeout -> A rejects and map entry is removed.
            clock.runNextTimer();
            await assert.rejects(reqA, /did not start transfer/i);

            // 3. Retry same file as request B.
            const reqB = sdk.requestFile('peerA', 'file1', { timeout: 100 });
            assert.equal(sdk._inboundTransfers.has('peerA:file1'), true);

            // 4. Old channel A fires stale event before B's real channel arrives.
            if (staleAction === 'close_before_header') {
                chA.close();
            } else if (staleAction === 'delayed_eof1') {
                chA.deliver(JSON.stringify({ type: 'filetransfer', id: 'file1', filename: 'a.bin', size: 1 }));
                chA.deliver(new Uint8Array([0xaa]));
                chA.deliver('EOF1');
            } else if (staleAction === 'delayed_eof2') {
                chA.deliver(JSON.stringify({ type: 'filetransfer', id: 'file1', filename: 'a.bin', size: 1 }));
                chA.deliver('EOF2');
            }

            // B must STILL be registered and no stale error/complete/start events emitted for A.
            assert.equal(sdk._inboundTransfers.has('peerA:file1'), true, `${staleAction}: B must stay registered`);
            assert.equal(events.length, 0, `${staleAction}: stale channel A must not emit misleading events`);

            // 5. Real channel B delivers header + 1 byte + EOF1 -> B resolves cleanly!
            const chB = makeFakeChannel('file1');
            sdk._setupFileReceiveChannel(conn, chB, 'file1');
            chB.deliver(JSON.stringify({ type: 'filetransfer', id: 'file1', filename: 'b.bin', size: 1 }));
            chB.deliver(new Uint8Array([0x42]));
            chB.deliver('EOF1');

            const resB = await reqB;
            assert.equal(resB.id, 'file1');
            assert.equal(resB.name, 'b.bin');
            assert.deepEqual(Array.from(resB.bytes), [0x42]);
            assert.equal(sdk._inboundTransfers.has('peerA:file1'), false);
        }
    });

    test(`[${bundleName}] #32: closed unbound channel stays permanently retired; normal, unsolicited, renamed, duplicate, premature close, size mismatch, and reentrant handlers`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk } = makeConnectedSdk(SDK, { password: false });
        sdk._sendDataInternal = () => {};
        const conn = { uuid: 'peerA', streamID: 's1' };

        // A) Closed channel is permanently retired so queued post-close frames cannot bind a later requestFile.
        const chStale = makeFakeChannel('renamed_old');
        sdk._setupFileReceiveChannel(conn, chStale, 'renamed_old');
        chStale.close();
        const reqAfterClose = sdk.requestFile('peerA', 'f_after', { timeout: 100 });
        chStale.deliver(JSON.stringify({ type: 'filetransfer', id: 'f_after', filename: 'stale.bin', size: 1 }));
        chStale.deliver(new Uint8Array([0xff]));
        chStale.deliver('EOF1');
        assert.equal(sdk._inboundTransfers.get('peerA:f_after')?.started, false, 'retired closed channel must not bind replacement');
        const chReal = makeFakeChannel('f_after');
        sdk._setupFileReceiveChannel(conn, chReal, 'f_after');
        chReal.deliver(JSON.stringify({ type: 'filetransfer', id: 'f_after', filename: 'real.bin', size: 1 }));
        chReal.deliver(new Uint8Array([0x77]));
        chReal.deliver('EOF1');
        assert.deepEqual(Array.from((await reqAfterClose).bytes), [0x77]);

        // B) Renamed channel uses authoritative header id.
        const reqRen = sdk.requestFile('peerA', 'sendChannel', { timeout: 100 });
        const chRen = makeFakeChannel('file_sendChannel');
        sdk._setupFileReceiveChannel(conn, chRen, 'file_sendChannel');
        chRen.deliver(JSON.stringify({ type: 'filetransfer', id: 'sendChannel', filename: 'ren.txt', size: 2 }));
        chRen.deliver(new Uint8Array([1, 2]));
        chRen.deliver('EOF1');
        assert.deepEqual(Array.from((await reqRen).bytes), [1, 2]);

        // C) Unsolicited transfer still emits fileTransferStart + fileTransferComplete cleanly.
        const unsolicited = [];
        sdk.on('fileTransferComplete', (e) => unsolicited.push(e.detail));
        const chUnsol = makeFakeChannel('unsol_id');
        sdk._setupFileReceiveChannel(conn, chUnsol, 'unsol_id');
        chUnsol.deliver(JSON.stringify({ type: 'filetransfer', id: 'unsol_id', filename: 'hi.txt', size: 1 }));
        chUnsol.deliver(new Uint8Array([9]));
        chUnsol.deliver('EOF1');
        assert.equal(unsolicited.length, 1);
        assert.equal(unsolicited[0].id, 'unsol_id');

        // D) Duplicate channel opening while transfer already claimed does NOT break the active transfer.
        const reqDup = sdk.requestFile('peerA', 'dup1', { timeout: 100 });
        const chPrimary = makeFakeChannel('dup1');
        sdk._setupFileReceiveChannel(conn, chPrimary, 'dup1');
        const chDup = makeFakeChannel('dup1');
        sdk._setupFileReceiveChannel(conn, chDup, 'dup1');
        chDup.deliver(JSON.stringify({ type: 'filetransfer', id: 'dup1', filename: 'dup.bin', size: 1 }));
        chDup.close();
        chPrimary.deliver(JSON.stringify({ type: 'filetransfer', id: 'dup1', filename: 'ok.bin', size: 1 }));
        chPrimary.deliver(new Uint8Array([0x55]));
        chPrimary.deliver('EOF1');
        assert.deepEqual(Array.from((await reqDup).bytes), [0x55]);

        // E) Premature close of active channel rejects as intended.
        const reqClose = sdk.requestFile('peerA', 'premature1', { timeout: 100 });
        const chPrem = makeFakeChannel('premature1');
        sdk._setupFileReceiveChannel(conn, chPrem, 'premature1');
        chPrem.deliver(JSON.stringify({ type: 'filetransfer', id: 'premature1', filename: 'cut.bin', size: 10 }));
        chPrem.close();
        await assert.rejects(reqClose, /closed before completion/i);

        // F) Partial-byte mismatch rejects loudly.
        const reqShort = sdk.requestFile('peerA', 'short1', { timeout: 100 });
        const chShort = makeFakeChannel('short1');
        sdk._setupFileReceiveChannel(conn, chShort, 'short1');
        chShort.deliver(JSON.stringify({ type: 'filetransfer', id: 'short1', filename: 'short.bin', size: 4 }));
        chShort.deliver(new Uint8Array([1, 2]));
        chShort.deliver('EOF1');
        await assert.rejects(reqShort, /Incomplete transfer/i);

        // G) Reentrant requestFile inside fileTransferComplete listener registers fresh transfer cleanly.
        let reentrantReq = null;
        sdk.once('fileTransferComplete', (e) => {
            if (e.detail.id === 'reent1') {
                reentrantReq = sdk.requestFile('peerA', 'reent1', { timeout: 100 });
            }
        });
        const reqRe1 = sdk.requestFile('peerA', 'reent1', { timeout: 100 });
        const chRe1 = makeFakeChannel('reent1');
        sdk._setupFileReceiveChannel(conn, chRe1, 'reent1');
        chRe1.deliver(JSON.stringify({ type: 'filetransfer', id: 'reent1', filename: 'r1.bin', size: 1 }));
        chRe1.deliver(new Uint8Array([0x11]));
        chRe1.deliver('EOF1');
        assert.deepEqual(Array.from((await reqRe1).bytes), [0x11]);
        assert.ok(reentrantReq, 'reentrant handler should have queued second request');
        assert.equal(sdk._inboundTransfers.has('peerA:reent1'), true, 'completion of first must not delete reentrant second');

        const chRe2 = makeFakeChannel('reent1');
        sdk._setupFileReceiveChannel(conn, chRe2, 'reent1');
        chRe2.deliver(JSON.stringify({ type: 'filetransfer', id: 'reent1', filename: 'r2.bin', size: 1 }));
        chRe2.deliver(new Uint8Array([0x22]));
        chRe2.deliver('EOF1');
        assert.deepEqual(Array.from((await reentrantReq).bytes), [0x22]);

        clock.runAllTimers();
    });

    // =========================================================================
    // Wave DS: joinRoom/leaveRoom fencing, publish/announce/stopPublishing
    //          fencing + stale teardown isolation, and RPC request cleanup/abort
    // =========================================================================
    test(`[${bundleName}] joinRoom/leaveRoom: leaveRoom during pending room hash or wait cancels join without sending joinroom`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK, { password: 'secret' });
        const hashA = deferred();
        const hashB = deferred();
        const hashes = [hashA, hashB];
        sdk._ensurePasswordHash = async () => 'pw-hash';
        sdk._hashRoom = () => hashes.shift().promise;

        const joinedEvents = [];
        sdk.on('roomJoined', (e) => joinedEvents.push(e.detail));

        // 1. leaveRoom() while hash A is still unresolved -> must NOT send joinroom or set roomJoined
        const joinA = sdk.joinRoom({ room: 'roomA', password: 'secret' });
        await flush();
        sdk.leaveRoom();
        hashA.resolve('hashed-room-A');
        await assert.rejects(joinA, /cancelled/i);

        assert.equal(sent.filter((m) => m.request === 'joinroom').length, 0);
        assert.equal(sdk.state.roomJoined, false);
        assert.equal(sdk.state.room, null);
        assert.equal(sdk._connectionIntent.room, null);
        assert.equal(joinedEvents.length, 0);

        // 2. Superseded joinRoom: start roomA2, leave, start roomB, resolve B then A2 -> only B joins
        const hashA2 = deferred();
        const hashB2 = deferred();
        const hashes2 = [hashA2, hashB2];
        sdk._hashRoom = () => hashes2.shift().promise;

        const pA2 = sdk.joinRoom({ room: 'roomA2', password: 'secret' });
        await flush();
        sdk.leaveRoom();
        const pB2 = sdk.joinRoom({ room: 'roomB2', password: 'secret' });
        await flush();
        hashB2.resolve('hashed-room-B2');
        await flush();
        sdk.dispatchEvent(new CustomEvent('_roomJoined', { detail: {} }));
        await pB2;

        hashA2.resolve('hashed-room-A2');
        await assert.rejects(pA2, /cancelled/i);

        const joinMsgs = sent.filter((m) => m.request === 'joinroom');
        assert.equal(joinMsgs.length, 1);
        assert.equal(joinMsgs[0].roomid, 'hashed-room-B2');
        assert.equal(sdk.state.room, 'roomB2');
        assert.equal(sdk.state.roomJoined, true);

        // 3. leaveRoom() while waiting on _roomJoined confirmation cancels wait and sends { leave: true }
        sdk.leaveRoom();
        const hashC = deferred();
        sdk._hashRoom = () => hashC.promise;
        const pC = sdk.joinRoom({ room: 'roomC', password: 'secret' });
        await flush();
        hashC.resolve('hashed-room-C');
        await flush();
        sdk.leaveRoom();
        await assert.rejects(pC, /cancelled/i);
        assert.equal(sdk.state.roomJoined, false);
        assert.equal(sent.filter((m) => m.leave === true).length, 2);

        clock.runAllTimers();
    });

    test(`[${bundleName}] publish/announce/stopPublishing: stopPublishing fences pending hash and stale bye flush never wipes replacement`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK, { password: 'secret' });
        const hashA = deferred();
        sdk._hashStreamID = () => hashA.promise;

        const pubEvents = [];
        const stopEvents = [];
        sdk.on('publishing', (e) => pubEvents.push(e.detail));
        sdk.on('publishingStopped', () => stopEvents.push(true));

        // 1. stopPublishing() while announce() is awaiting _hashStreamID -> must NOT send seed or mark publishing
        const annA = sdk.announce({ streamID: 'streamA' });
        await flush();
        sdk.stopPublishing();
        hashA.resolve('hashed-A');
        await assert.rejects(annA, /cancelled/i);

        assert.equal(sent.filter((m) => m.request === 'seed').length, 0);
        assert.equal(sdk.state.publishing, false);
        assert.equal(sdk.state.streamID, null);
        assert.equal(sdk._connectionIntent.publishing, null);
        assert.equal(pubEvents.length, 0);

        // 2. Out-of-order supersede: announce A2, stop, announce B, resolve B then A2 -> only B seeds
        const hashA2 = deferred();
        const hashB = deferred();
        const hashes = [hashA2, hashB];
        sdk._hashStreamID = () => hashes.shift().promise;

        const pA2 = sdk.announce({ streamID: 'streamA2' });
        await flush();
        sdk.stopPublishing();
        const pB = sdk.announce({ streamID: 'streamB' });
        await flush();
        hashB.resolve('hashed-B');
        const idB = await pB;
        assert.equal(idB, 'streamB');
        hashA2.resolve('hashed-A2');
        await assert.rejects(pA2, /cancelled/i);

        const seeds = sent.filter((m) => m.request === 'seed');
        assert.equal(seeds.length, 1);
        assert.equal(seeds[0].streamID, 'hashed-B');
        assert.equal(sdk.state.publishing, true);
        assert.equal(sdk.state.streamID, 'streamB');

        // 3. Deferred stopPublishing() bye flush must NOT close a replacement publisher or wipe new state!
        let oldClosed = false;
        let newClosed = false;
        const oldPub = {
            type: 'publisher',
            dataChannel: { readyState: 'open', bufferedAmount: 64, send() {} },
            pc: { close() { oldClosed = true; } },
        };
        sdk.connections.set('viewer1', { publisher: oldPub });

        sdk.stopPublishing();
        // Synchronously cleared before bye flush finishes so immediate replacement works cleanly
        assert.equal(sdk.state.publishing, false);
        assert.equal(sdk.state.streamID, null);

        // Immediately start a replacement publisher on the same peer UUID before bye flush completes
        const hashC = deferred();
        sdk._hashStreamID = () => hashC.promise;
        const pC = sdk.announce({ streamID: 'streamC' });
        await flush();
        hashC.resolve('hashed-C');
        await pC;
        const newPub = {
            type: 'publisher',
            dataChannel: { readyState: 'open', bufferedAmount: 0, send() {} },
            pc: { close() { newClosed = true; } },
        };
        sdk.connections.set('viewer1', { publisher: newPub });

        // Drain the old stopPublishing()'s 100ms bye-flush timer
        clock.runAllTimers();
        await flush();

        assert.equal(oldClosed, true, 'old publisher pc must be closed');
        assert.equal(newClosed, false, 'replacement publisher pc must NEVER be closed by stale stopPublishing');
        assert.equal(sdk.connections.get('viewer1')?.publisher, newPub);
        assert.equal(sdk.state.publishing, true);
        assert.equal(sdk.state.streamID, 'streamC');
        assert.equal(stopEvents.length, 0, 'stale bye flush must not emit publishingStopped after replacement started');
    });

    test(`[${bundleName}] request(): sendData throw cleanup, AbortSignal cancellation, and re-entrant deletion`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk } = makeConnectedSdk(SDK);

        // 1. Synchronous throw inside sendData() must clear timer and remove _pendingRequests entry!
        sdk.sendData = () => {
            throw new TypeError('Converting circular structure to JSON');
        };
        await assert.rejects(
            sdk.request('ping', { a: 1 }, 'peer1', 5000),
            /circular/i
        );
        assert.equal(Object.keys(sdk._pendingRequests || {}).length, 0, 'no leaked pending request after sendData throw');
        assert.equal(clock.timers.size, 0, 'no leaked timeout timer after sendData throw');

        // 2. AbortSignal cancellation cleans up immediately and ignores late responses
        const sentPayloads = [];
        sdk.sendData = (payload, targetUUID) => {
            sentPayloads.push({ payload, targetUUID });
            return true;
        };

        // 2a. Pre-aborted signal rejects without sending or inserting pending entry
        const preAc = new AbortController();
        preAc.abort();
        await assert.rejects(
            sdk.request('ping', {}, 'peer1', { timeout: 5000, signal: preAc.signal }),
            (err) => err && err.name === 'AbortError'
        );
        assert.equal(sentPayloads.length, 0);
        assert.equal(Object.keys(sdk._pendingRequests || {}).length, 0);
        assert.equal(clock.timers.size, 0);

        // 2b. Abort while awaiting response cleans up timer + pending map and ignores late reply
        const ac = new AbortController();
        const reqP = sdk.request('slowOp', { n: 1 }, 'peer1', { timeout: 5000, signal: ac.signal });
        assert.equal(Object.keys(sdk._pendingRequests).length, 1);
        assert.equal(clock.timers.size, 1);
        const abortedId = sentPayloads[0].payload.requestId;

        ac.abort();
        await assert.rejects(reqP, (err) => err && err.name === 'AbortError');
        assert.equal(Object.keys(sdk._pendingRequests).length, 0);
        assert.equal(clock.timers.size, 0);

        // Late response for aborted request is cleanly ignored
        sdk._handleDataChannelMessage({ type: 'response', requestId: abortedId, data: { ok: true } }, 'peer1');
        assert.equal(Object.keys(sdk._pendingRequests).length, 0);

        // 3. Normal response deletes pending entry cleanly (zero leaked timers or entries)
        const okP = sdk.request('fastOp', { x: 2 }, 'peer1', 5000);
        const okId = sentPayloads[1].payload.requestId;
        sdk._handleDataChannelMessage({ type: 'response', requestId: okId, data: { sum: 42 } }, 'peer1');
        assert.deepEqual(await okP, { sum: 42 });
        assert.equal(Object.keys(sdk._pendingRequests).length, 0);
        assert.equal(clock.timers.size, 0);
    });

    // =========================================================================
    // Wave EG: view/offer fencing, stopViewing ping cleanup, bye/retry timers,
    //          and disconnect/peer-drop transfer buffer cleanup
    // =========================================================================

    test(`[${bundleName}] Wave EG: disconnect() and peer bye/hangup abort in-flight inbound/outbound file transfers and release buffers`, async (t) => {
        const clock = fakeTimers(t);

        // 1. disconnect() aborts both started (mid-stream with chunks) and unstarted inbound transfers + outbound transfers.
        {
            const { sdk } = makeConnectedSdk(SDK);
            const ctrlCh = makeFakeChannel('sendChannel');
            const conn = {
                uuid: 'peerA',
                type: 'viewer',
                streamID: 'camA',
                dataChannel: ctrlCh,
                pc: { close() {} },
                channels: new Map(),
            };
            sdk.connections.set('peerA', { viewer: conn });

            const p1 = sdk.requestFile('peerA', 'fileStarted', { timeout: 30000 });
            const p2 = sdk.requestFile('peerA', 'filePending', { timeout: 30000 });
            const p1Check = assert.rejects(p1, /disconnect/i);
            const p2Check = assert.rejects(p2, /disconnect/i);
            const recvCh = makeFakeChannel('fileStarted');
            sdk._setupFileReceiveChannel(conn, recvCh, 'fileStarted');
            recvCh.deliver(JSON.stringify({ type: 'filetransfer', id: 'fileStarted', filename: 'big.bin', size: 65536 }));
            recvCh.deliver(new Uint8Array(16384));

            const transfer1 = sdk._inboundTransfers.get('peerA:fileStarted');
            assert.equal(transfer1.started, true);
            assert.equal(transfer1.chunks.length, 1);

            const outCh = makeFakeChannel('out1');
            sdk._outboundTransfers = new Map([['peerA:out1', { fileId: 'out1', uuid: 'peerA', cancelled: false, channel: outCh }]]);

            const discP = sdk.disconnect();
            clock.runAllTimers();
            await discP;

            await p1Check;
            await p2Check;
            assert.equal(sdk._inboundTransfers.size, 0, 'all inbound transfers removed on disconnect');
            assert.equal(transfer1.chunks.length, 0, 'accumulated inbound chunk buffers freed on disconnect');
            assert.equal(sdk._outboundTransfers.size, 0, 'all outbound transfers removed on disconnect');
            assert.equal(outCh.closed, true, 'outbound transfer channel closed on disconnect');
            assert.equal(clock.timers.size, 0, 'no leaked startTimer after disconnect');
        }

        // 2. Peer bye & hangup abort in-flight transfers for that peer only (leaving other peers untouched).
        for (const signalType of ['bye', 'hangup']) {
            const { sdk } = makeConnectedSdk(SDK);
            const connA = { uuid: 'peerA', type: 'viewer', streamID: 'camA', dataChannel: makeFakeChannel('sendChannel'), pc: { close() {} }, channels: new Map() };
            const connB = { uuid: 'peerB', type: 'viewer', streamID: 'camB', dataChannel: makeFakeChannel('sendChannel'), pc: { close() {} }, channels: new Map() };
            sdk.connections.set('peerA', { viewer: connA });
            sdk.connections.set('peerB', { viewer: connB });

            const pA = sdk.requestFile('peerA', 'fA', { timeout: 30000 });
            const pB = sdk.requestFile('peerB', 'fB', { timeout: 30000 });
            const pACheck = assert.rejects(pA, /bye|hangup|disconnect|closed/i);
            const pBCheck = assert.rejects(pB, /disconnect/i);
            const recvA = makeFakeChannel('fA');
            sdk._setupFileReceiveChannel(connA, recvA, 'fA');
            recvA.deliver(JSON.stringify({ type: 'filetransfer', id: 'fA', filename: 'a.bin', size: 32768 }));
            recvA.deliver(new Uint8Array(8192));
            const tA = sdk._inboundTransfers.get('peerA:fA');

            const outA = { fileId: 'oa', uuid: 'peerA', cancelled: false, channel: makeFakeChannel('oa') };
            const outB = { fileId: 'ob', uuid: 'peerB', cancelled: false, channel: makeFakeChannel('ob') };
            sdk._outboundTransfers = new Map([['peerA:oa', outA], ['peerB:ob', outB]]);

            if (signalType === 'bye') sdk._handleBye({ UUID: 'peerA' });
            else sdk._handleHangup({ UUID: 'peerA' });

            await pACheck;
            assert.equal(sdk._inboundTransfers.has('peerA:fA'), false, `${signalType}: peerA inbound transfer cleared`);
            assert.equal(tA.chunks.length, 0, `${signalType}: peerA chunks freed`);
            assert.equal(outA.cancelled, true, `${signalType}: peerA outbound transfer cancelled`);
            assert.equal(sdk._outboundTransfers.has('peerA:oa'), false, `${signalType}: peerA outbound transfer deleted`);
            assert.equal(sdk._inboundTransfers.has('peerB:fB'), true, `${signalType}: peerB transfer untouched`);
            assert.equal(sdk._outboundTransfers.has('peerB:ob'), true, `${signalType}: peerB outbound untouched`);

            // Clean up peerB
            const dp = sdk.disconnect();
            clock.runAllTimers();
            await dp;
            await pBCheck;
        }
    });

    test(`[${bundleName}] Wave EG: stopViewing() clears viewer pingTimer and prevents leaked intervals`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk } = makeConnectedSdk(SDK);

        const pingId = setInterval(() => {}, 5000);
        const viewerConn = {
            uuid: 'pub1',
            type: 'viewer',
            streamID: 'camPing',
            pc: { close() {} },
            dataChannel: makeFakeChannel('sendChannel'),
            pingTimer: pingId,
        };
        sdk.connections.set('pub1', { viewer: viewerConn });
        assert.equal(clock.intervals.has(pingId), true);

        sdk.stopViewing('camPing');
        clock.runAllTimers();
        await flush();

        assert.equal(clock.intervals.has(pingId), false, 'stopViewing must stop pingTimer on closed viewer');
        assert.equal(viewerConn.pingTimer, null);
    });

    test(`[${bundleName}] Wave EG: _handleBye() tracks retry timer and never resurrects a stopped or disconnected viewer`, async (t) => {
        const clock = fakeTimers(t);
        const { sdk, sent } = makeConnectedSdk(SDK);

        // Case 1: active viewed stream receives bye -> timer is tracked on _failedViewerConnections and cancelled by stopViewing()
        sdk._connectionIntent.views.set('camBye', { audio: true, video: true });
        sdk.connections.set('pub1', {
            viewer: { uuid: 'pub1', type: 'viewer', streamID: 'camBye', pc: { close() {} }, viewOptions: { audio: true, video: true } }
        });

        sdk._handleBye({ UUID: 'pub1' });
        const failed = sdk._failedViewerConnections.get('camBye');
        assert.ok(failed, 'failed record created for active viewed stream');
        assert.ok(failed.timer, 'bye retry timer must be tracked on failed.timer');
        assert.equal(clock.timers.size, 1);

        // Calling stopViewing() must cancel the tracked bye retry timer cleanly!
        sdk.stopViewing('camBye');
        assert.equal(clock.timers.size, 0, 'stopViewing must cancel tracked bye retry timer');
        assert.equal(sdk._failedViewerConnections.has('camBye'), false);

        // Case 2: already-stopped stream receiving late bye must NOT schedule any retry timer at all.
        sdk.connections.set('pub2', {
            viewer: { uuid: 'pub2', type: 'viewer', streamID: 'camBye', pc: { close() {} }, viewOptions: { audio: true, video: true } }
        });
        sdk._handleBye({ UUID: 'pub2' });
        assert.equal(clock.timers.size, 0, 'late bye for stopped stream must not schedule any retry timer');
        assert.equal(sent.length, 0);
    });

    test(`[${bundleName}] Wave EG: _retryFailedViewerConnection() never schedules zombie retry timer when stopped or disconnected mid-retry`, async (t) => {
        const clock = fakeTimers(t);

        for (const action of ['stopViewing', 'disconnect']) {
            const { sdk } = makeConnectedSdk(SDK);
            const hashGate = deferred();
            sdk._getEffectivePassword = () => 'pw';
            sdk._hashStreamID = () => hashGate.promise;

            sdk._connectionIntent.views.set('camRetry', { audio: true, video: true });
            sdk._failedViewerConnections.set('camRetry', {
                uuid: 'pub1',
                viewOptions: { audio: true, video: true },
                retryCount: 0,
                lastRetry: Date.now(),
                timer: null,
            });

            const retryP = sdk._retryFailedViewerConnection('camRetry');
            await flush();

            if (action === 'stopViewing') {
                sdk.stopViewing('camRetry');
            } else {
                const dp = sdk.disconnect();
                clock.runAllTimers();
                await dp;
            }
            hashGate.resolve('hashed_camRetry');
            await retryP;
            await flush();

            assert.equal(clock.timers.size, 0, `${action}: catch block must not schedule zombie retry timer`);
            assert.equal(sdk._failedViewerConnections.has('camRetry'), false);
        }
    });

    test(`[${bundleName}] Wave EG: _handleOfferSDP() fences stopViewing() and disconnect() across async awaits without creating zombie viewer or sending answer`, async (t) => {
        const clock = fakeTimers(t);
        const origDesc = global.RTCSessionDescription;
        global.RTCSessionDescription = class { constructor(init) { Object.assign(this, init); } };
        t.after(() => { global.RTCSessionDescription = origDesc; });

        // Case 1: stopViewing() runs while _handleOfferSDP awaits _ensurePasswordHash -> zero PC created, zero answer sent.
        {
            const { sdk, sent } = makeConnectedSdk(SDK);
            const hashGate = deferred();
            let createCount = 0;
            sdk._ensurePasswordHash = () => hashGate.promise;
            sdk._createConnection = async () => { createCount++; return {}; };

            const offerP = sdk._handleOfferSDP({
                UUID: 'pub1',
                streamID: 'camOffer',
                session: 's1',
                description: { type: 'offer', sdp: 'v=0' },
            });
            await flush();

            sdk.stopViewing('camOffer');
            hashGate.resolve();
            await offerP;

            assert.equal(createCount, 0, 'stale offer after stopViewing must not create a viewer connection');
            assert.equal(sdk.connections.size, 0);
            assert.equal(sent.length, 0, 'stale offer must not send an SDP answer');
        }

        // Case 2: stopViewing() or disconnect() runs while _handleOfferSDP awaits setRemoteDescription -> PC closed, zero answer sent.
        for (const action of ['stopViewing', 'disconnect']) {
            const { sdk, sent } = makeConnectedSdk(SDK);
            const srdGate = deferred();
            let pcClosed = false;
            const fakeConn = {
                uuid: 'pub2',
                type: 'viewer',
                streamID: 'camOffer2',
                session: 's2',
                pc: {
                    setRemoteDescription: () => srdGate.promise,
                    close() { pcClosed = true; },
                },
                dataChannel: null,
            };
            sdk._ensurePasswordHash = async () => {};
            sdk._createConnection = async () => {
                sdk.connections.set('pub2', { viewer: fakeConn });
                return fakeConn;
            };
            sdk._drainPendingICE = async () => {};
            sdk._createAnswer = async () => ({ type: 'answer', sdp: 'v=0' });

            const offerP = sdk._handleOfferSDP({
                UUID: 'pub2',
                streamID: 'camOffer2',
                session: 's2',
                description: { type: 'offer', sdp: 'v=0' },
            });
            await flush();

            if (action === 'stopViewing') {
                sdk.stopViewing('camOffer2');
            } else {
                const dp = sdk.disconnect();
                clock.runAllTimers();
                await dp;
            }
            clock.runAllTimers();
            await flush();

            srdGate.resolve();
            await offerP;

            assert.equal(pcClosed, true, `${action}: viewer pc must be closed`);
            assert.equal(sdk.connections.size, 0, `${action}: no zombie viewer left in connections`);
            assert.equal(sent.length, 0, `${action}: stale _handleOfferSDP must not send answer after ${action}`);
        }
    });
}
