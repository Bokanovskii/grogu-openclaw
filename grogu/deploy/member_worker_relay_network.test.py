"""Actual bounded loopback HTTP; no browser, engine, VM, or host-policy claim."""

import base64
from pathlib import Path
import sys
import time
import unittest


HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
from member_worker_relay_network import create_fixed_network_fixture
from member_worker_relay_protocol import Refused


STREAM = "11111111-1111-4111-8111-111111111111"
USER_AGENT = "Synthetic Chromium fixture agent"


def browser_open(hostname="member-network-fixture.test", port=80):
    return {"type": "open.browser", "streamId": STREAM, "hostname": hostname, "port": port}


class FixtureTest(unittest.TestCase):
    def channel(self, fixture, current=lambda: True):
        channel = fixture.open_channel(current, time.monotonic() + 60)
        channel.grant_browser()
        return channel

    def exchange(self, channel, guest):
        outgoing = channel.prepare()
        channel.accept(guest)
        return outgoing

    def test_real_http_response_and_independently_observed_user_agent(self):
        with create_fixed_network_fixture() as fixture:
            channel = self.channel(fixture)
            self.assertEqual(self.exchange(channel, [browser_open()]), [])
            opened = channel.prepare()
            self.assertEqual([packet["type"] for packet in opened], ["opened", "credit"])
            request = (f"GET /finite HTTP/1.1\r\nHost: {fixture.hostname}\r\n"
                       f"User-Agent: {USER_AGENT}\r\n\r\n").encode()
            channel.accept([
                {"type": "credit", "streamId": STREAM, "bytes": 4096},
                {"type": "data", "streamId": STREAM,
                 "base64": base64.b64encode(request).decode()},
            ])
            response, terminal = bytearray(), None
            # Drive the real nonblocking TCP/packet boundary, not a mocked receipt.
            for _ in range(1000):
                for packet in self.exchange(channel, []):
                    if packet["type"] == "data":
                        response.extend(base64.b64decode(packet["base64"]))
                    if packet["type"] == "outcome":
                        terminal = packet
                if terminal is not None:
                    break
            self.assertIsNotNone(terminal)
            self.assertEqual(terminal["status"], "complete")
            self.assertTrue(response.startswith(b"HTTP/1.1 200 "))
            self.assertIn(f"<title>{fixture.title}</title>".encode(), response)
            self.assertIn(f'id="value">{fixture.value}</div>'.encode(), response)
            snapshot = fixture.snapshot()
            self.assertEqual(snapshot["origin"], [
                {"path": "/finite", "status": 200, "userAgent": USER_AGENT},
            ])
            self.assertEqual(snapshot["uploadBytes"], len(request))
            self.assertEqual(snapshot["downloadBytes"], len(response))
            self.assertEqual(snapshot["openSockets"], 0)
        self.assertTrue(fixture.snapshot()["closed"])

    def test_ungranted_wrong_destination_and_unapproved_fetch_never_open_tcp(self):
        for packet, grant, reason in (
            (browser_open(), False, "grant_inactive"),
            (browser_open("127.0.0.1"), True, "destination_blocked"),
            (browser_open(port=443), True, "destination_blocked"),
            ({"type": "open.fetch", "streamId": STREAM, "recipeId": "none",
              "method": "GET"}, True, "recipe_unknown"),
        ):
            with self.subTest(packet=packet, grant=grant), create_fixed_network_fixture() as fixture:
                channel = fixture.open_channel(lambda: True, time.monotonic() + 60)
                if grant:
                    channel.grant_browser()
                self.exchange(channel, [packet])
                outgoing = self.exchange(channel, [])
                self.assertEqual(outgoing, [
                    {"type": "outcome", "streamId": STREAM, "status": "policy_denied",
                     "reason": reason},
                ])
                self.assertEqual(fixture.snapshot()["openSockets"], 0)
                self.assertEqual(fixture.snapshot()["origin"], [])

    def test_uncredited_upload_refuses_and_settles_actual_open_connection(self):
        with create_fixed_network_fixture() as fixture:
            channel = self.channel(fixture)
            self.exchange(channel, [browser_open()])
            self.assertGreater(fixture.snapshot()["openSockets"], 0)
            channel.prepare()
            with self.assertRaises(Refused):
                channel.accept([{"type": "data", "streamId": STREAM,
                                 "base64": base64.b64encode(b"x" * 2049).decode()}])
            self.assertTrue(channel.snapshot()["closed"])
            self.assertEqual(fixture.snapshot()["openSockets"], 0)
            self.assertEqual(fixture.snapshot()["origin"], [])

    def test_pending_delivery_cannot_replay_and_current_job_loss_revokes(self):
        current = [True]
        with create_fixed_network_fixture() as fixture:
            channel = self.channel(fixture, lambda: current[0])
            self.exchange(channel, [browser_open()])
            channel.prepare()
            with self.assertRaisesRegex(Refused, "conflict"):
                channel.prepare()
            current[0] = False
            with self.assertRaisesRegex(Refused, "not-ready"):
                channel.accept([])
            self.assertTrue(channel.snapshot()["closed"])
            self.assertEqual(fixture.snapshot()["openSockets"], 0)
            self.assertEqual(fixture.snapshot()["origin"], [])
            with self.assertRaisesRegex(Refused, "not-ready"):
                channel.prepare()

    def test_later_invalid_stream_in_batch_prevents_any_actual_tcp_connect(self):
        for identity, size in ((STREAM, 2049), ("22222222-2222-4222-8222-222222222222", 1)):
            with self.subTest(identity=identity), create_fixed_network_fixture() as fixture:
                channel = self.channel(fixture)
                channel.prepare()
                with self.assertRaises(Refused):
                    channel.accept([
                        browser_open(),
                        {"type": "data", "streamId": identity,
                         "base64": base64.b64encode(b"x" * size).decode()},
                    ])
                try:
                    connection, _ = fixture.listener.accept()
                except BlockingIOError:
                    pass
                else:
                    connection.close()
                    self.fail("Invalid batch already connected to the actual loopback origin")
                self.assertEqual(fixture.snapshot()["attempts"], 0)
                self.assertEqual(fixture.snapshot()["openSockets"], 0)

    def test_valid_cancel_followed_by_credit_preserves_terminal_packet_order(self):
        with create_fixed_network_fixture() as fixture:
            channel = self.channel(fixture)
            self.exchange(channel, [
                browser_open(),
                {"type": "cancel", "streamId": STREAM},
                {"type": "credit", "streamId": STREAM, "bytes": 4096},
            ])
            outgoing = self.exchange(channel, [])
            self.assertEqual([packet["type"] for packet in outgoing], ["opened", "credit", "outcome"])
            self.assertEqual(outgoing[-1]["status"], "cancelled")
            self.assertEqual(fixture.snapshot()["openSockets"], 0)
            self.assertEqual(fixture.snapshot()["origin"], [])


if __name__ == "__main__":
    unittest.main()
