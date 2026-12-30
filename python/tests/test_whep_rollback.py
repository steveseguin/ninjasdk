# Copyright (c) 2026 Steve Seguin
# SPDX-License-Identifier: MIT
"""WHEP rollback against a disposable HTTP endpoint and a local peer double."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

from vdoninja import whip


@contextmanager
def endpoint(answers, delete_status=204):
    requests = []
    responses = iter(answers)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            requests.append(("POST", self.path))
            code, location = next(responses)
            self.send_response(code)
            if location:
                self.send_header("Location", location)
            self.end_headers()
            self.wfile.write(b"fixture answer")

        def do_DELETE(self):
            requests.append(("DELETE", self.path))
            self.send_response(delete_status)
            if delete_status == 307:
                self.send_header("Location", "/not-the-session")
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/live/whep", requests
        finally:
            server.shutdown()
            worker.join()


class Peer:
    def __init__(self, answer_error=None, close_error=None):
        self.answer_error = answer_error
        self.close_error = close_error
        self.closes = 0

    def addTransceiver(self, *_args, **_kwargs):
        pass

    def addTrack(self, _track):
        pass

    async def createOffer(self):
        return SimpleNamespace(sdp="fixture offer")

    async def setLocalDescription(self, offer):
        self.localDescription = offer

    async def setRemoteDescription(self, _answer):
        if self.answer_error:
            raise self.answer_error

    async def close(self):
        self.closes += 1
        if self.close_error:
            raise self.close_error


class WHEPRollbackTest(IsolatedAsyncioTestCase):
    async def _assert_rejected_answer(self, delete_status):
        original = ValueError("local peer rejected answer")
        peer = Peer(original, close_error=RuntimeError("close fixture error") if delete_status == 500 else None)
        with endpoint([(201, "../session/first")], delete_status) as (url, requests):
            client = whip.WHEPClient(url)
            with patch.object(whip, "RTCPeerConnection", return_value=peer):
                with self.assertRaises(ValueError) as exc:
                    await client.view()
            assert exc.exception is original
            assert peer.closes == 1
            assert client.pc is None and client.resource is None
            assert requests == [("POST", "/live/whep"), ("DELETE", "/session/first")]
            await client.stop()
            await client.stop()
            assert len(requests) == 2

    async def test_failed_attempt_can_be_retried_and_success_keeps_resource_until_stop(self):
        first = Peer(ValueError("local peer rejected answer"))
        second = Peer()
        with endpoint([(201, "/session/first"), (201, "/session/retry")]) as (url, requests):
            client = whip.WHEPClient(url)
            with patch.object(whip, "RTCPeerConnection", side_effect=[first, second]):
                with self.assertRaises(ValueError):
                    await client.view()
                await client.view()
            assert client.pc is second and client.resource.endswith("/session/retry")
            assert first.closes == 1 and second.closes == 0
            assert requests == [("POST", "/live/whep"), ("DELETE", "/session/first"), ("POST", "/live/whep")]
            await client.stop()
            await client.stop()
            assert requests[-1] == ("DELETE", "/session/retry")
            assert len(requests) == 4 and second.closes == 1

    async def test_no_rollback_after_http_refuses_to_allocate(self):
        peer = Peer()
        with endpoint([(503, "/not-a-session")]) as (url, requests):
            client = whip.WHEPClient(url)
            with patch.object(whip, "RTCPeerConnection", return_value=peer):
                with self.assertRaisesRegex(RuntimeError, "endpoint returned 503"):
                    await client.view()
            assert requests == [("POST", "/live/whep")]
            assert peer.closes == 1

    async def test_rejected_new_attempt_preserves_previous_active_session(self):
        active = Peer()
        failed = Peer(ValueError("local peer rejected answer"))
        with endpoint([(201, "/session/active"), (201, "/session/failed")]) as (url, requests):
            client = whip.WHEPClient(url)
            with patch.object(whip, "RTCPeerConnection", side_effect=[active, failed]):
                await client.view()
                with self.assertRaises(ValueError):
                    await client.view()
            assert client.pc is active and client.resource.endswith("/session/active")
            assert active.closes == 0 and failed.closes == 1
            await client.stop()
            assert requests == [
                ("POST", "/live/whep"), ("POST", "/live/whep"),
                ("DELETE", "/session/failed"), ("DELETE", "/session/active"),
            ]

    async def test_rollback_with_successful_delete(self):
        await self._assert_rejected_answer(204)

    async def test_rollback_keeps_original_error_if_delete_and_close_fail(self):
        await self._assert_rejected_answer(500)

    async def test_rollback_does_not_follow_a_delete_redirect(self):
        await self._assert_rejected_answer(307)

    async def test_whip_publish_retains_resource_until_stop(self):
        peer = Peer()
        with endpoint([(201, "/session/publish")]) as (url, requests):
            client = whip.WHIPClient(url)
            with patch.object(whip, "RTCPeerConnection", return_value=peer):
                await client.publish([object()])
            assert client.pc is peer and client.resource.endswith("/session/publish")
            assert requests == [("POST", "/live/whep")]
            assert peer.closes == 0
            await client.stop()
            assert requests[-1] == ("DELETE", "/session/publish")
            assert peer.closes == 1

    async def test_no_rollback_to_a_different_origin(self):
        peer = Peer(ValueError("local peer rejected answer"))
        with endpoint([]) as (other_url, other_requests):
            with endpoint([(201, other_url)]) as (url, requests):
                client = whip.WHEPClient(url)
                with patch.object(whip, "RTCPeerConnection", return_value=peer):
                    with self.assertRaisesRegex(ValueError, "local peer rejected answer"):
                        await client.view()
                assert peer.closes == 1
                assert requests == [("POST", "/live/whep")]
                assert other_requests == []
