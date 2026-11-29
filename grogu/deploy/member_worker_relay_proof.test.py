"""Trusted operator diagnostics with unavailable kernel boundaries, not VM acceptance."""

from pathlib import Path
import sys
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).parent))
import member_worker_relay_engine as engine_module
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


if __name__ == "__main__":
    unittest.main()
