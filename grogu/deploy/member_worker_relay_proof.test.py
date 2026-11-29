"""Trusted operator diagnostics with unavailable kernel boundaries, not VM acceptance."""

from pathlib import Path
import base64
import hashlib
import json
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).parent))
import member_worker_relay_engine as engine_module
import member_worker_relay_network as network_module
import member_worker_relay_proof as proof


IDENTITY = "11111111-1111-4111-8111-111111111111"


class OperatorDiagnosticsTest(unittest.TestCase):
    def test_wait_refuses_pump_failure_during_final_settled_status(self):
        client = proof.Client(None, {})
        status_requested = threading.Event()
        bound = False

        def call(op, **fields):
            nonlocal bound
            if op == "workspace.execute":
                return {"accepted": True}
            if not bound:
                bound = True
                return {"messages": []}
            if not status_requested.wait(timeout=1):
                raise AssertionError("Status never released the pump.")
            raise proof.Refused("not-ready")

        def status(workspace, job):
            status_requested.set()
            thread = client.pumps[job][1]
            thread.join(timeout=1)
            self.assertFalse(thread.is_alive())
            return {"settled": True}

        with patch.object(client, "write"), patch.object(client, "call", side_effect=call), \
                patch.object(client, "status", side_effect=status):
            job = client.execute(IDENTITY, "python", "print('unused')")
            try:
                with self.assertRaisesRegex(AssertionError, "Admission fixture failed: not-ready"):
                    client.wait(IDENTITY, job)
            finally:
                status_requested.set()
                client.stop_all()

    def test_failed_run_leaves_partial_stage_and_real_rpc_refusal_in_owned_evidence(self):
        evidence = {}
        owner_report = {"relay": evidence}
        engine = SimpleNamespace(image="synthetic-admitted-image", available=True)
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=proof.Refused("not-ready")):
            with self.assertRaisesRegex(AssertionError, "Idle parent blocked"):
                proof.run(engine, evidence)
        self.assertIs(owner_report["relay"], evidence)
        self.assertFalse(evidence["completed"])
        self.assertEqual(evidence["stage"], {"name": "proof-shutdown"})
        self.assertEqual(evidence["control"], {"operation": "workspace.open", "error": "not-ready"})
        self.assertEqual(evidence["refusal"]["type"], "AssertionError")
        self.assertEqual(evidence["refusal"]["stage"], "workspace-admission")
        self.assertNotIn("controlRefusal", evidence)
        failed_cleanup = {}
        engine = SimpleNamespace(image="synthetic-admitted-image", available=True)
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=proof.Refused("not-ready")), \
                patch.object(proof.Relay, "shutdown", return_value=False):
            with self.assertRaisesRegex(AssertionError, "Proof retained unsettled custody"):
                proof.run(engine, failed_cleanup)
        self.assertFalse(failed_cleanup["completed"])
        self.assertEqual(failed_cleanup["refusal"]["stage"], "workspace-admission")
        self.assertEqual(failed_cleanup["cleanupRefusal"]["stage"], "proof-shutdown")

    def test_actual_command_deadline_preserves_private_code_and_bounded_operator_facts(self):
        process = MagicMock()
        process.poll.return_value = 0
        selector = MagicMock()
        selector.__enter__.return_value = selector
        selector.get_map.return_value = True
        clock = iter((100, 105, 105))
        with patch.object(engine_module.subprocess, "Popen", return_value=process), \
                patch.object(engine_module.selectors, "DefaultSelector", return_value=selector), \
                patch.object(engine_module.os, "killpg"), \
                patch.object(engine_module, "time", SimpleNamespace(monotonic=lambda: next(clock))):
            with self.assertRaises(proof.Refused) as refused:
                engine_module.command(["/trusted/bin/docker", "ps"])
        self.assertEqual(str(refused.exception), "not-ready")
        self.assertEqual(refused.exception.code, "not-ready")
        self.assertEqual(refused.exception.diagnostic,
                         {"program": "docker", "reason": "deadline",
                          "budgetSeconds": 4, "elapsedSeconds": 5})
        evidence = {}
        client = proof.Client(None, evidence)
        client.stage("replacement-admission")
        client.failure(refused.exception)
        self.assertEqual(evidence["refusal"]["command"], refused.exception.diagnostic)
        first = dict(evidence["refusal"])
        client.failure(AssertionError("cleanup must not replace the first failure"))
        self.assertEqual(evidence["refusal"], first)

    def test_direct_delayed_absence_refusal_keeps_phase_and_operation_without_reply_success(self):
        evidence = {}
        relay = proof.Relay(SimpleNamespace(available=True))
        client = proof.Client(proof.Service(relay), evidence)
        client.stage("interpreter-bash")
        threads = []
        create_thread = threading.Thread

        def thread(*args, **kwargs):
            result = create_thread(*args, **kwargs)
            threads.append(result)
            return result

        try:
            with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                    patch.object(proof.threading, "Thread", side_effect=thread), \
                    patch.object(proof.time, "sleep"), \
                    patch.object(proof, "command", side_effect=proof.Refused("not-ready")):
                with self.assertRaisesRegex(proof.Refused, "not-ready"):
                    client.call("workspace.execute", delay_execute_reply=True,
                                workspaceId=IDENTITY, jobId=IDENTITY, language="bash", path="script.sh")
        finally:
            for thread in threads:
                thread.join(timeout=1)
                self.assertFalse(thread.is_alive())
        self.assertEqual(evidence["controlRefusal"]["stage"], "interpreter-bash")
        self.assertEqual(evidence["controlRefusal"]["operation"], "workspace.execute")
        self.assertEqual(evidence["controlRefusal"]["phase"], "delayed-container-absence")
        self.assertEqual(evidence["controlRefusal"]["code"], "not-ready")
        self.assertNotIn("control", evidence)


class FiniteMcpProofTest(unittest.TestCase):
    def test_actual_job_network_retirement_does_not_replace_failed_execution_status(self):
        poll_started, cleanup_started, finish_cleanup = (
            threading.Event(), threading.Event(), threading.Event())
        original_exchange = network_module.JobNetwork.exchange

        def exchange(network, *args):
            if network.channel_id is not None:
                poll_started.set()
            return original_exchange(network, *args)

        def socket_boundary(network):
            network.endpoint = SimpleNamespace(
                path=proof.ROOT / "channels" / network.job.identity / "network.sock",
                close=lambda: None, settle=lambda: None)

        def command_boundary(args, **kwargs):
            if "create" in args:
                if not poll_started.wait(timeout=2):
                    raise AssertionError("The actual framed pump never polled.")
                raise proof.Refused("not-ready")
            if "rm" in args:
                cleanup_started.set()
                if not finish_cleanup.wait(timeout=2):
                    raise AssertionError("The actual Job cleanup was not released.")
            return b""

        with tempfile.TemporaryDirectory() as directory, \
                network_module.create_fixed_network_fixture() as fixture:
            group = Path(directory) / ("grogu-relay-" + IDENTITY)
            staging = group / "staging"
            staging.mkdir(parents=True)
            workspace = SimpleNamespace(
                identity=IDENTITY, member_key=IDENTITY, name=group.name,
                group=group, staging_group=staging, mount=proof.ROOT / "mounts" / IDENTITY,
                used_jobs=set(), file_busy=False, closing=False, settled=False,
                last_used=proof.time.monotonic(), job=None,
                worker=SimpleNamespace(call=lambda request: {"complete": True}),
            )
            engine = SimpleNamespace(available=True, image="synthetic-image", seccomp=Path("/synthetic"))
            relay = proof.Relay(engine)
            relay.workspaces[IDENTITY] = workspace
            client = proof.Client(proof.Service(relay), {})
            with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                    patch.object(network_module.JobNetwork, "exchange", new=exchange), \
                    patch.object(network_module.JobNetwork, "start", new=socket_boundary), \
                    patch.object(engine_module, "command", side_effect=command_boundary), \
                    patch.object(engine_module.subprocess, "Popen",
                                 side_effect=AssertionError("Docker must not execute locally.")):
                try:
                    identity = client.execute(IDENTITY, "node", "synthetic kernel boundary", network=fixture)
                    self.assertTrue(cleanup_started.wait(timeout=2))
                    self.assertTrue(workspace.job.network.closed)
                    self.assertFalse(client.status(IDENTITY, identity)["settled"])
                    pump = client.pumps[identity][1]
                    pump.join(timeout=2)
                    self.assertFalse(pump.is_alive())
                    self.assertEqual(client.errors, [])
                    finish_cleanup.set()
                    workspace.job.thread.join(timeout=2)
                    status = client.wait(IDENTITY, identity)
                    self.assertEqual(status["state"], "failed")
                    self.assertIsNone(status["exitCode"])
                    self.assertTrue(status["executionSettled"])
                finally:
                    finish_cleanup.set()
                    if workspace.job is not None:
                        workspace.job.thread.join(timeout=2)
                        self.assertFalse(workspace.job.thread.is_alive())
                    client.stop_all()
            self.assertTrue(fixture.close()["closed"])
            self.assertEqual(fixture.snapshot()["openSockets"], 0)

    def test_wrapper_refuses_before_any_guest_work(self):
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof, "Relay", side_effect=AssertionError("Guest work must not start.")):
            for wrapper in (b"", b"x" * proof.MCP_WRAPPER_BYTES, bytearray(proof.MCP_WRAPPER_BYTES)):
                with self.subTest(kind=type(wrapper).__name__, size=len(wrapper)):
                    with self.assertRaisesRegex(AssertionError, "exact byte/digest"):
                        proof.run_mcp(SimpleNamespace(image="not-admitted"), wrapper)

    def test_complete_text_reads_actual_relay_chunks_and_requires_settled_eof(self):
        engine = SimpleNamespace(available=True)
        relay = proof.Relay(engine)
        workspace = SimpleNamespace(closing=False, job=None)
        job = engine_module.Job(engine, workspace, {"jobId": IDENTITY})
        job.text = bytearray(b"x" * (proof.CHUNK_BYTES + 137))
        job.settled = True
        workspace.job = job
        relay.workspaces[IDENTITY] = workspace
        client = proof.Client(proof.Service(relay), {})
        with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True):
            self.assertEqual(client.text(IDENTITY, IDENTITY, complete=True), bytes(job.text))
            job.settled = False
            with self.assertRaisesRegex(AssertionError, "settled EOF"):
                client.text(IDENTITY, IDENTITY, complete=True)
            job.text = bytearray(b"x" * (proof.TEXT_BYTES + 1))
            with self.assertRaisesRegex(AssertionError, "returned-text size"):
                client.text(IDENTITY, IDENTITY, complete=True)

    def test_fixture_is_bound_to_actual_job_and_retired_after_transport_failure(self):
        for fault in (None, proof.Refused("invalid-request"), RuntimeError("synthetic fixture I/O failure")):
            with self.subTest(fault=str(fault)):
                engine = SimpleNamespace(available=True)
                relay = proof.Relay(engine)
                workspace = SimpleNamespace(
                    identity=IDENTITY, member_key=IDENTITY, closing=False, settled=False, job=None,
                    used_jobs=set(), file_busy=False,
                    worker=SimpleNamespace(call=lambda request: {"complete": True}),
                )
                relay.workspaces[IDENTITY] = workspace
                client = proof.Client(proof.Service(relay), {})
                accepted = threading.Event()
                finished = threading.Event()
                calls, retired = [], []

                class Channel:
                    def grant_browser(self):
                        self.assert_current()
                        calls.append("grant")

                    def assert_current(self):
                        if not self.current():
                            raise AssertionError("The actual accepted Job is not current.")

                    def prepare(self, max_messages):
                        calls.append("prepare")
                        return []

                    def accept(self, packets):
                        calls.append(packets)
                        if packets:
                            accepted.set()
                            if fault is not None:
                                raise fault

                    def revoke(self, reason):
                        retired.append(reason)

                channel = Channel()

                def open_channel(current, deadline):
                    self.assertIsNotNone(workspace.job)
                    self.assertEqual(deadline, workspace.job.started + proof.EXECUTION_SECONDS)
                    channel.current = current
                    return channel

                def run(job):
                    try:
                        job.network.wait_for_binding(job.started + proof.EXECUTION_SECONDS, proof.Refused)
                        job.network.local([{"type": "open.browser", "streamId": IDENTITY,
                                            "hostname": "member-network-fixture.test", "port": 80}],
                                          8, proof.Refused)
                        if not accepted.wait(timeout=1):
                            raise AssertionError("The fixture never received the actual guest packet.")
                        job.exit_code = 0
                        job.state = "exited"
                    finally:
                        job.network.close()
                        job.settled = True
                        finished.set()

                fixture = SimpleNamespace(open_channel=open_channel)
                with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                        patch.object(engine_module.Job, "run", run):
                    identity = client.execute(IDENTITY, "node", "synthetic kernel boundary", network=fixture)
                    try:
                        self.assertTrue(finished.wait(timeout=2))
                        if fault is None:
                            self.assertEqual(client.wait(IDENTITY, identity)["exitCode"], 0)
                        else:
                            with self.assertRaisesRegex(AssertionError, "Admission fixture failed"):
                                client.wait(IDENTITY, identity)
                    finally:
                        accepted.set()
                        workspace.job.thread.join(timeout=1)
                        client.stop_all()
                self.assertEqual(calls[0], "grant")
                self.assertIn([{"type": "open.browser", "streamId": IDENTITY,
                                "hostname": "member-network-fixture.test", "port": 80}], calls)
                self.assertFalse(channel.current())
                self.assertEqual(retired, ["job_complete"])
                self.assertFalse(workspace.job.thread.is_alive())

    def test_failed_guest_entrypoint_retains_evidence_and_attempts_every_cleanup(self):
        wrapper = b"x" * proof.MCP_WRAPPER_BYTES
        fixture = MagicMock()
        fixture.__enter__.return_value = fixture
        fixture.__exit__.return_value = False
        fixture.close.side_effect = RuntimeError("Synthetic fixture cleanup refused.")
        evidence = {}
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof, "MCP_WRAPPER_SHA256", hashlib.sha256(wrapper).hexdigest()), \
                patch.object(network_module, "create_fixed_network_fixture", return_value=fixture, create=True), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=proof.Refused("not-ready")), \
                patch.object(proof.Relay, "shutdown", return_value=True) as shutdown:
            with self.assertRaisesRegex(AssertionError, "finite MCP workspace was not admitted"):
                proof.run_mcp(SimpleNamespace(image="synthetic-admitted-image", available=True), wrapper, evidence)
        self.assertFalse(evidence["completed"])
        self.assertFalse(evidence["fixtureBrowserAccepted"])
        self.assertEqual(evidence["refusal"]["stage"], "mcp-workspace")
        self.assertEqual(evidence["cleanupRefusal"]["stage"], "mcp-shutdown")
        self.assertEqual(evidence["cleanupRefusal"]["type"], "RuntimeError")
        self.assertEqual(evidence["refusal"]["message"], "The finite MCP workspace was not admitted.")
        self.assertEqual(evidence["cleanupRefusal"]["message"], "Synthetic fixture cleanup refused.")
        shutdown.assert_called_once()

    def test_zero_exit_with_wrapper_failure_is_not_browser_acceptance(self):
        wrapper = b"x" * proof.MCP_WRAPPER_BYTES
        fixture = MagicMock()
        fixture.__enter__.return_value = fixture
        fixture.__exit__.return_value = False
        fixture.open_channel.return_value.prepare.return_value = []
        finished = threading.Event()
        failed_text = json.dumps({
            "status": "unavailable", "reason": "destination_blocked", "network": [],
            "detail": "x" * 8192,
        }).encode()

        def workspace(identity, key):
            return SimpleNamespace(
                identity=identity, member_key=key, closing=False, settled=False, job=None,
                used_jobs=set(), file_busy=False, last_used=proof.time.monotonic(),
                worker=SimpleNamespace(call=lambda request: {"complete": True}),
            )

        def run(job):
            try:
                job.network.wait_for_binding(job.started + proof.EXECUTION_SECONDS, proof.Refused)
                job.text = bytearray(failed_text)
                job.state, job.exit_code = "exited", 0
            finally:
                job.network.close()
                job.settled = True
                finished.set()

        evidence = {}
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof, "MCP_WRAPPER_SHA256", hashlib.sha256(wrapper).hexdigest()), \
                patch.object(network_module, "create_fixed_network_fixture", return_value=fixture, create=True), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=workspace), \
                patch.object(engine_module.Job, "run", run), \
                patch.object(proof.time, "sleep", side_effect=lambda seconds: finished.wait(timeout=1)), \
                patch.object(proof.Relay, "shutdown", return_value=True):
            with self.assertRaisesRegex(AssertionError, "no successful structured result"):
                proof.run_mcp(SimpleNamespace(image="synthetic-admitted-image", available=True), wrapper, evidence)
        self.assertFalse(evidence["completed"])
        self.assertFalse(evidence["fixtureBrowserAccepted"])
        self.assertEqual(evidence["refusal"]["stage"], "mcp-result")
        self.assertEqual(evidence["refusal"]["message"],
                         "The maintained MCP returned no successful structured result.")
        self.assertEqual(evidence["jobStatus"]["exitCode"], 0)
        self.assertTrue(evidence["jobStatus"]["executionSettled"])
        self.assertEqual(base64.b64decode(evidence["jobOutput"]["base64"]), failed_text[:8192])
        self.assertEqual(evidence["jobOutput"]["totalBytes"], len(failed_text))
        self.assertEqual(evidence["jobOutput"]["prefixBytes"], 8192)
        self.assertTrue(evidence["jobOutput"]["prefixTruncated"])
        self.assertFalse(evidence["jobOutput"]["eof"])
        self.assertNotIn("diagnosticRefusal", evidence)
        fixture.snapshot.assert_not_called()


if __name__ == "__main__":
    unittest.main()
