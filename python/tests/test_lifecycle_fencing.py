"""Wave EH regression tests: Python SDK async lifecycle fencing & teardown cleanup."""

import asyncio
from types import SimpleNamespace

import pytest
from aiortc import RTCSessionDescription

from vdoninja import VDONinja
from vdoninja.sdk import Connection, VDONinjaError, _PeerPair, _ViewOptions


class _FakeChannel:
    def __init__(self, label: str = "sendChannel", ready_state: str = "open") -> None:
        self.label = label
        self.readyState = ready_state
        self.bufferedAmount = 0
        self.sent: list = []
        self.closed = False
        self._listeners: dict[str, list] = {}

    def on(self, event: str, handler=None):
        def _register(fn):
            self._listeners.setdefault(event, []).append(fn)
            return fn

        if handler is not None:
            return _register(handler)
        return _register

    def emit(self, event: str, *args) -> None:
        for fn in list(self._listeners.get(event, [])):
            fn(*args)

    def send(self, payload) -> None:
        self.sent.append(payload)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.readyState = "closed"
        self.emit("close")


class _FakePC:
    def __init__(self, *, srd_gate: asyncio.Event | None = None, srd_entered: asyncio.Event | None = None) -> None:
        self.connectionState = "new"
        self.iceConnectionState = "new"
        self.signalingState = "stable"
        self.remoteDescription = None
        self.localDescription = None
        self.closed = False
        self._srd_gate = srd_gate
        self._srd_entered = srd_entered

    async def setRemoteDescription(self, desc) -> None:
        if self._srd_entered is not None:
            self._srd_entered.set()
        if self._srd_gate is not None:
            await self._srd_gate.wait()
        self.remoteDescription = desc

    async def createAnswer(self):
        return RTCSessionDescription(sdp="v=0\r\n", type="answer")

    async def setLocalDescription(self, desc) -> None:
        self.localDescription = desc

    async def createOffer(self):
        return RTCSessionDescription(sdp="v=0\r\n", type="offer")

    async def close(self) -> None:
        self.closed = True
        self.connectionState = "closed"


def _make_connected_sdk() -> tuple[VDONinja, list[dict]]:
    sdk = VDONinja(password=False, turn=False, stun_servers=[])
    sent: list[dict] = []
    sdk._connected = True
    sdk._send_ws = lambda msg: sent.append(msg) or True  # type: ignore[method-assign]
    return sdk, sent


async def test_stop_viewing_cancels_inflight_view_waiter_immediately_and_cancel_cleans_waiter():
    sdk, _sent = _make_connected_sdk()

    # 1. Calling stop_viewing() while view() is awaiting an offer must reject view() immediately
    #    (not hang until the 15s timeout) and clear _view_waiters.
    view_task = asyncio.create_task(sdk.view("cam1", timeout=15.0))
    await asyncio.sleep(0)
    assert "cam1" in sdk._view_waiters and len(sdk._view_waiters["cam1"]) == 1

    await sdk.stop_viewing("cam1")
    with pytest.raises(VDONinjaError, match="stopped"):
        await asyncio.wait_for(view_task, timeout=1.0)
    assert not sdk._view_waiters.get("cam1")

    # 2. Cancelling a view() task directly must remove its future from _view_waiters.
    view_task2 = asyncio.create_task(sdk.view("cam2", timeout=15.0))
    await asyncio.sleep(0)
    assert len(sdk._view_waiters.get("cam2", [])) == 1
    view_task2.cancel()
    with pytest.raises(asyncio.CancelledError):
        await view_task2
    assert not sdk._view_waiters.get("cam2")


async def test_handle_offer_fences_stop_viewing_and_disconnect_without_zombie_viewer_or_answer():
    # Case 1: stream already stopped before _handle_offer arrives -> zero PC created, zero answer sent.
    sdk, sent = _make_connected_sdk()
    created = 0

    async def fail_if_called(uuid: str, kind: str):
        nonlocal created
        created += 1
        raise AssertionError("_create_connection must not be called for stopped stream")

    sdk._create_connection = fail_if_called  # type: ignore[method-assign]
    await sdk.stop_viewing("camStopped")

    await sdk._handle_offer(
        "pub1",
        "sess1",
        {"UUID": "pub1", "streamID": "camStopped", "session": "sess1"},
        RTCSessionDescription(sdp="v=0\r\n", type="offer"),
        None,
    )
    assert created == 0
    assert not sdk.connections
    assert not sent

    # Case 2: stop_viewing() or disconnect() fires while _handle_offer awaits setRemoteDescription.
    for action in ("stop_viewing", "disconnect"):
        sdk2, sent2 = _make_connected_sdk()
        errors: list = []
        sdk2.on("error", lambda ev: errors.append(ev))
        entered = asyncio.Event()
        gate = asyncio.Event()
        fake_pc = _FakePC(srd_gate=gate, srd_entered=entered)
        fake_conn = Connection(sdk2, "pub2", "viewer", fake_pc)  # type: ignore[arg-type]

        async def make_conn(uuid: str, kind: str):
            pair = sdk2.connections.setdefault(uuid, _PeerPair())
            pair.set(kind, fake_conn)
            return fake_conn

        sdk2._create_connection = make_conn  # type: ignore[method-assign]
        offer_task = asyncio.create_task(
            sdk2._handle_offer(
                "pub2",
                "sess2",
                {"UUID": "pub2", "streamID": "camRace", "session": "sess2"},
                RTCSessionDescription(sdp="v=0\r\n", type="offer"),
                None,
            )
        )
        await entered.wait()
        if action == "stop_viewing":
            await sdk2.stop_viewing("camRace")
        else:
            await sdk2.disconnect()
        gate.set()
        await offer_task

        assert fake_pc.closed is True, f"{action}: viewer pc must be closed"
        assert not sdk2.connections, f"{action}: no zombie viewer left in connections"
        assert not sent2, f"{action}: stale offer must never emit SDP answer"
        assert not errors, f"{action}: fenced stale offer must not emit spurious error event"


async def test_leave_room_cancels_inflight_join_room_and_task_cancel_cleans_waiter():
    # 1. leave_room() called while join_room() is awaiting listing rejects join_room and leaves cleanly.
    sdk, _sent = _make_connected_sdk()
    join_task = asyncio.create_task(sdk.join_room("roomA", timeout=15.0))
    await asyncio.sleep(0)
    assert len(sdk._room_waiters) == 1
    assert sdk.room == ""

    await sdk.leave_room()
    with pytest.raises(VDONinjaError, match="cancelled|disconnect|leave"):
        await asyncio.wait_for(join_task, timeout=1.0)
    assert sdk.room_joined is False
    assert sdk.room == ""
    assert not sdk._room_waiters

    # 2. Cancelling join_room() task removes its future from _room_waiters.
    sdk2, _sent2 = _make_connected_sdk()
    join_task2 = asyncio.create_task(sdk2.join_room("roomB", timeout=15.0))
    await asyncio.sleep(0)
    assert len(sdk2._room_waiters) == 1
    join_task2.cancel()
    with pytest.raises(asyncio.CancelledError):
        await join_task2
    assert not sdk2._room_waiters


async def test_stop_publishing_fences_inflight_seed_and_offer_request():
    # 1. stop_publishing() while announce(..., room=...) awaits join_room prevents stale seed.
    sdk, sent = _make_connected_sdk()
    entered = asyncio.Event()
    gate = asyncio.Event()

    async def slow_join(room, password=None, claim=False, timeout=10.0):
        entered.set()
        await gate.wait()
        sdk.room = room
        sdk.room_joined = True

    sdk.join_room = slow_join  # type: ignore[method-assign]
    pub_task = asyncio.create_task(sdk.announce("streamA", room="roomPub"))
    await entered.wait()

    await sdk.stop_publishing()
    gate.set()
    with pytest.raises(VDONinjaError, match="cancelled|stopped"):
        await pub_task

    assert sdk.publishing is False
    assert sdk.stream_id is None
    assert not any(m.get("request") == "seed" for m in sent)

    # 2. stop_publishing() while _handle_offer_request awaits _create_connection closes zombie publisher & sends no offer.
    sdk2, sent2 = _make_connected_sdk()
    sdk2.publishing = True
    sdk2.stream_id = "streamB"
    entered2 = asyncio.Event()
    gate2 = asyncio.Event()
    fake_pc = _FakePC()
    fake_pub = Connection(sdk2, "viewer1", "publisher", fake_pc)  # type: ignore[arg-type]

    async def slow_create(uuid: str, kind: str):
        entered2.set()
        await gate2.wait()
        pair = sdk2.connections.setdefault(uuid, _PeerPair())
        pair.set(kind, fake_pub)
        return fake_pub

    sdk2._create_connection = slow_create  # type: ignore[method-assign]
    req_task = asyncio.create_task(sdk2._handle_offer_request("viewer1", "s1"))
    await entered2.wait()

    await sdk2.stop_publishing()
    gate2.set()
    await req_task

    assert fake_pc.closed is True
    assert not sdk2.connections
    assert not sent2


async def test_bye_hangup_fail_disconnect_and_cancel_abort_inbound_transfers_and_peer_requests():
    # 1. Peer bye / hangup aborts that peer's inbound file transfers (freeing chunks) and pending RPC requests,
    #    leaving other peers untouched.
    for kind in ("bye", "hangup"):
        sdk, _sent = _make_connected_sdk()
        ch_a = _FakeChannel("sendChannel")
        ch_b = _FakeChannel("sendChannel")
        conn_a = Connection(sdk, "peerA", "viewer", _FakePC())  # type: ignore[arg-type]
        conn_a.control = ch_a
        conn_b = Connection(sdk, "peerB", "viewer", _FakePC())  # type: ignore[arg-type]
        conn_b.control = ch_b
        sdk.connections["peerA"] = _PeerPair()
        sdk.connections["peerA"].viewer = conn_a
        sdk.connections["peerB"] = _PeerPair()
        sdk.connections["peerB"].viewer = conn_b

        file_a_task = asyncio.create_task(sdk.request_file("peerA", "fA", timeout=30.0))
        file_b_task = asyncio.create_task(sdk.request_file("peerB", "fB", timeout=30.0))
        req_a_task = asyncio.create_task(sdk.request("opA", {}, "peerA", timeout=30.0))
        req_b_task = asyncio.create_task(sdk.request("opB", {}, "peerB", timeout=30.0))
        await asyncio.sleep(0)

        # Simulate started transfer with buffered chunks for peerA (channel does NOT emit close on fake PC close).
        transfer_a = sdk._inbound["peerA:fA"]
        transfer_a["started"] = True
        transfer_a["chunks"].append(b"x" * 16384)

        await sdk._handle_bye("peerA", kind, {kind: True, "UUID": "peerA"})

        with pytest.raises(VDONinjaError, match="bye|hangup|disconnect|closed"):
            await asyncio.wait_for(file_a_task, timeout=1.0)
        with pytest.raises(VDONinjaError, match="bye|hangup|disconnect|closed"):
            await asyncio.wait_for(req_a_task, timeout=1.0)

        assert "peerA:fA" not in sdk._inbound
        assert transfer_a["chunks"] == []
        assert "peerB:fB" in sdk._inbound
        assert not file_b_task.done()
        assert not req_b_task.done()

        await sdk.disconnect()
        with pytest.raises(VDONinjaError, match="disconnect"):
            await file_b_task
        with pytest.raises(VDONinjaError, match="disconnect"):
            await req_b_task

    # 2. Cancelling request_file() cleans up _inbound entry & frees chunks immediately.
    sdk3, _sent3 = _make_connected_sdk()
    conn3 = Connection(sdk3, "peerC", "viewer", _FakePC())  # type: ignore[arg-type]
    conn3.control = _FakeChannel("sendChannel")
    sdk3.connections["peerC"] = _PeerPair()
    sdk3.connections["peerC"].viewer = conn3

    f_task = asyncio.create_task(sdk3.request_file("peerC", "fC", timeout=30.0))
    await asyncio.sleep(0)
    t_c = sdk3._inbound["peerC:fC"]
    t_c["chunks"].append(b"y" * 8192)
    f_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await f_task
    assert "peerC:fC" not in sdk3._inbound
    assert t_c["chunks"] == []

    # 3. Resource receive channel frees partial buffer on close without emitting resourceReceived.
    received_res: list = []
    sdk3.on("resourceReceived", lambda ev: received_res.append(ev))
    conn3.view_options = _ViewOptions(allowresources=True)
    res_dc = _FakeChannel("resources")
    sdk3._setup_resource_channel(conn3, res_dc)
    res_dc.emit("message", '{"templateName":"banner","size":1000}')
    res_dc.emit("message", b"partial")
    res_dc.close()
    res_dc.emit("message", b"z" * 2000)
    assert received_res == []


async def test_bye_and_fail_connection_do_not_retry_without_active_view_intent_and_disconnect_cancels_ws_task():
    sdk, _sent = _make_connected_sdk()
    conn = Connection(sdk, "pub1", "viewer", _FakePC())  # type: ignore[arg-type]
    conn.stream_id = "camNoIntent"
    sdk.connections["pub1"] = _PeerPair()
    sdk.connections["pub1"].viewer = conn
    # Deliberately NO _view_intent for camNoIntent (e.g. unsolicited / already cleared).
    await sdk._handle_bye("pub1", "bye", {"bye": True, "UUID": "pub1"})
    assert "camNoIntent" not in sdk._view_retry_tasks

    conn2 = Connection(sdk, "pub2", "viewer", _FakePC())  # type: ignore[arg-type]
    conn2.stream_id = "camNoIntent2"
    sdk.connections["pub2"] = _PeerPair()
    sdk.connections["pub2"].viewer = conn2
    await sdk._fail_connection(conn2, "failed")
    assert "camNoIntent2" not in sdk._view_retry_tasks

    # disconnect() cancels lingering _ws_task cleanly.
    never = asyncio.Event()
    ws_task = asyncio.create_task(never.wait())
    sdk._ws_task = ws_task
    await sdk.disconnect()
    await asyncio.sleep(0)
    assert ws_task.cancelled()
    assert sdk._ws_task is None
