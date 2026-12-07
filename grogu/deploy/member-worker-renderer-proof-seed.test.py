import importlib.util
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).with_name("member-worker-renderer-proof-seed.py")
SPEC = importlib.util.spec_from_file_location("renderer", SOURCE)
renderer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(renderer)


class RendererProofTest(unittest.TestCase):
    def test_host_seal_cannot_be_used_as_the_guest_control_manifest(self):
        host_seal = "344b23777670bf5686ceca62f228f767b69955d970d6601dffe156609d6c57f8"
        with self.assertRaisesRegex(ValueError, "inside control.iso"):
            renderer.compose_renderer_seed(Path("/unused"), host_seal)

    def test_only_the_fixed_unopened_native_job_can_run_the_pinned_matrix(self):
        calls = []
        messages = []
        workspace = SimpleNamespace(identity=renderer.RENDERER_WORKSPACE)

        class Job:
            native_session = True
            identity = renderer.RENDERER_JOB
            name = "grogu-relay-" + identity
            engine = SimpleNamespace(image="docker.io/library/grogu-runtime@" + renderer.RENDERER_IMAGE)
            request = {"op": "native.start"}
            lock = threading.Lock()

            def _container_args(self):
                return ["native-arguments"]

            def _require_current(self, expected, job_id):
                self.assert_current(expected, job_id)

        job = Job()
        job.workspace = workspace
        job.assert_current = lambda actual, job_id: self.assertEqual(
            (actual, job_id), (workspace, renderer.RENDERER_JOB))
        workspace.job = job

        class Relay:
            lock = threading.Lock()
            workspaces = {workspace.identity: workspace}

            def dispatch(self, request):
                return {"admitted": True}

        def command(args, **_bounds):
            calls.append(args)
            flags = dict.fromkeys(renderer.RENDERER_FLAGS, False)
            if args[-1] == "headed-clock":
                flags.update({"--disable-gpu-vsync": True, "--disable-frame-rate-limit": True})
            return json.dumps({
                "arm": args[-1], "nativeCgroup": True,
                "launched": flags, "window": "not-applicable" if args[-1] == "headless" else "2:1050:780",
                "sample": "0:visible:1:1280:800:1050:780:1050:693",
                "selectorPassed": False, "actionabilityWait": True,
            })

        def immediate(target, args, **_flags):
            return SimpleNamespace(start=lambda: target(*args))

        payloads = {name: SOURCE.with_name(name).read_bytes() for name in renderer.RENDERER_FILES}
        log = SimpleNamespace(warning=lambda *row: messages.append(row))
        without_payload = {**payloads, next(iter(payloads)): b"untrusted"}
        with tempfile.TemporaryDirectory() as root, patch.object(renderer.threading, "Thread", immediate):
            install = lambda values: renderer.install_renderer_proof(
                Relay, Job, values, Path(root), lambda *args: list(args), command,
                RuntimeError, lambda _: None, lambda _, **fields: fields, log)
            with self.assertRaisesRegex(ValueError, "pin mismatch"):
                install(without_payload)
            install(payloads)
            ordinary = Job()
            ordinary.identity = "ordinary"
            self.assertEqual(ordinary._container_args(), ["native-arguments"])
            mount = Path(root) / "renderer-proof"
            self.assertEqual(job._container_args(), [
                "native-arguments", "--mount",
                f"type=bind,source={mount},target=/run/grogu-renderer-proof,readonly",
            ])
            self.assertEqual({path.name: path.read_bytes() for path in mount.iterdir()}, payloads)
            request = {"op": "native.exchange", "workspaceId": workspace.identity,
                       "jobId": job.identity, "frame": None}
            relay = Relay()
            relay.dispatch({**request, "jobId": "different"})
            self.assertEqual(relay.dispatch({**request, "frame": {"type": "open"}}),
                             {"error": "invalid-request"})
            self.assertEqual(calls, [])
            relay.dispatch(request)
            relay.dispatch(request)
            self.assertEqual([row[-1] for row in calls],
                             ["headless", "headed", "headed-clock", "headed-wm"])
            self.assertTrue(all(row[:3] == ["exec", "--user=10001:10001", job.name] for row in calls))
            self.assertEqual(messages[-1], ("GROGU_DISPOSABLE_RENDERER_COMPLETE",))


if __name__ == "__main__":
    unittest.main()
