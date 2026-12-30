"""Offline regression tests for #37: Python SDK canceled RPC pending-entry cleanup."""
import asyncio
import sys

import pytest

from vdoninja import VDONinja
from vdoninja.sdk import VDONinjaError


def _make_offline_sdk() -> VDONinja:
    return VDONinja(turn=False, stun_servers=[])


async def test_canceled_request_cleans_up_pending_entry_repeated_100_times():
    sdk = _make_offline_sdk()
    inserted = asyncio.Event()
    sent_ids = []

    def fake_send_data(msg, target=None):
        sent_ids.append((msg["requestId"], target))
        inserted.set()
        return True

    sdk.send_data = fake_send_data

    for i in range(100):
        inserted.clear()
        task = asyncio.create_task(sdk.request("ping", {"seq": i}, "peer-a", timeout=10.0))
        await inserted.wait()
        assert len(sdk._pending_requests) == 1
        if sys.version_info >= (3, 9):
            task.cancel(f"caller-cancel-{i}")
        else:
            task.cancel()
        with pytest.raises(asyncio.CancelledError) as exc_info:
            await task
        if sys.version_info >= (3, 11):
            assert exc_info.value.args == (f"caller-cancel-{i}",)
        assert len(sdk._pending_requests) == 0

    assert len(sent_ids) == 100
    assert sdk._pending_requests == {}


async def test_send_data_refusal_and_exception_remove_only_own_entry():
    sdk = _make_offline_sdk()
    loop = asyncio.get_running_loop()
    unrelated_fut = loop.create_future()
    sdk._pending_requests["keep-me"] = {"future": unrelated_fut, "target": "peer-other"}

    # 1) Synchronous send_data refusal (False)
    sdk.send_data = lambda _msg, _target=None: False
    with pytest.raises(VDONinjaError, match="no open data channel to peer"):
        await sdk.request("op-refused", {"x": 1}, "peer-a", timeout=5.0)
    assert list(sdk._pending_requests.keys()) == ["keep-me"]
    assert not unrelated_fut.done()

    # 2) Synchronous send_data exception
    class _SendBoom(RuntimeError):
        pass

    def boom(_msg, _target=None):
        raise _SendBoom("transport exploded")

    sdk.send_data = boom
    with pytest.raises(_SendBoom, match="transport exploded"):
        await sdk.request("op-boom", {"x": 2}, "peer-a", timeout=5.0)
    assert list(sdk._pending_requests.keys()) == ["keep-me"]
    assert not unrelated_fut.done()


async def test_cancellation_initiated_during_sync_send_data_cleans_up_at_await():
    sdk = _make_offline_sdk()
    loop = asyncio.get_running_loop()
    unrelated_fut = loop.create_future()
    sdk._pending_requests["sibling"] = {"future": unrelated_fut, "target": "peer-b"}

    task_holder = {}

    def cancel_during_send(msg, _target=None):
        # Entry is inserted before send_data; caller cancels synchronously mid-send.
        assert msg["requestId"] in sdk._pending_requests
        task_holder["task"].cancel()
        return True

    sdk.send_data = cancel_during_send
    task = asyncio.create_task(sdk.request("sync-cancel", None, "peer-a", timeout=5.0))
    task_holder["task"] = task

    with pytest.raises(asyncio.CancelledError):
        await task

    assert list(sdk._pending_requests.keys()) == ["sibling"]
    assert not unrelated_fut.done()


async def test_internal_timeout_raises_vdoninja_error_and_cleans_up():
    sdk = _make_offline_sdk()
    loop = asyncio.get_running_loop()
    unrelated_fut = loop.create_future()
    sdk._pending_requests["sibling"] = {"future": unrelated_fut, "target": "peer-b"}

    sdk.send_data = lambda _msg, _target=None: True
    with pytest.raises(VDONinjaError, match="request timeout: slow-op"):
        await sdk.request("slow-op", {}, "peer-a", timeout=0.01)

    assert list(sdk._pending_requests.keys()) == ["sibling"]
    assert not unrelated_fut.done()


async def test_concurrent_request_survives_sibling_cancel_and_late_reply_is_ignored():
    sdk = _make_offline_sdk()
    sent = {}
    events = {"cancel-me": asyncio.Event(), "keep-alive": asyncio.Event()}
    stray_data = []
    sdk.on("dataReceived", lambda ev: stray_data.append(ev))

    def fake_send_data(msg, target=None):
        rtype = msg["requestType"]
        sent[rtype] = (msg["requestId"], target)
        events[rtype].set()
        return True

    sdk.send_data = fake_send_data

    t_cancel = asyncio.create_task(sdk.request("cancel-me", {"id": 1}, "peer-a", timeout=10.0))
    t_keep = asyncio.create_task(sdk.request("keep-alive", {"id": 2}, "peer-b", timeout=10.0))

    await events["cancel-me"].wait()
    await events["keep-alive"].wait()
    assert len(sdk._pending_requests) == 2

    canceled_id, _ = sent["cancel-me"]
    kept_id, _ = sent["keep-alive"]

    t_cancel.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t_cancel

    # Only the canceled entry was removed; the independent request stays pending.
    assert list(sdk._pending_requests.keys()) == [kept_id]

    # Late reply for the canceled request ID is cleanly ignored (no error, no dataReceived).
    sdk._handle_data_message({"type": "response", "requestId": canceled_id, "data": {"late": True}}, "peer-a")
    assert list(sdk._pending_requests.keys()) == [kept_id]
    assert stray_data == []

    # Valid reply for the concurrent request resolves normally.
    sdk._handle_data_message({"type": "response", "requestId": kept_id, "data": {"sum": 42}}, "peer-b")
    assert await t_keep == {"sum": 42}
    assert sdk._pending_requests == {}


async def test_reply_target_matching_remote_error_and_disconnect_preserved():
    sdk = _make_offline_sdk()
    sent_id = None
    inserted = asyncio.Event()

    def fake_send_data(msg, _target=None):
        nonlocal sent_id
        sent_id = msg["requestId"]
        inserted.set()
        return True

    sdk.send_data = fake_send_data

    # 1) Wrong-sender reply is ignored; matching-target reply succeeds.
    inserted.clear()
    task = asyncio.create_task(sdk.request("echo", "hi", "peer-target", timeout=5.0))
    await inserted.wait()
    sdk._handle_data_message({"type": "response", "requestId": sent_id, "data": "spoofed"}, "peer-imposter")
    assert sent_id in sdk._pending_requests
    assert not task.done()
    sdk._handle_data_message({"type": "response", "requestId": sent_id, "data": "legit"}, "peer-target")
    assert await task == "legit"
    assert sdk._pending_requests == {}

    # 2) Remote error payload raises VDONinjaError and cleans up.
    inserted.clear()
    err_task = asyncio.create_task(sdk.request("fail-op", None, "peer-target", timeout=5.0))
    await inserted.wait()
    sdk._handle_data_message({"type": "response", "requestId": sent_id, "data": {"error": "remote failure"}}, "peer-target")
    with pytest.raises(VDONinjaError, match="remote failure"):
        await err_task
    assert sdk._pending_requests == {}

    # 3) Disconnect cancels pending request with VDONinjaError and empties pending map.
    inserted.clear()
    disc_task = asyncio.create_task(sdk.request("disc-op", None, "peer-target", timeout=5.0))
    await inserted.wait()
    await sdk.disconnect()
    with pytest.raises(VDONinjaError, match="operation cancelled by disconnect"):
        await disc_task
    assert sdk._pending_requests == {}
