import importlib.util
from pathlib import Path
import signal
import sys
import tempfile
import unittest
from unittest.mock import patch


path = Path(__file__).resolve().parents[1] / "member-runtime/browser-window-manager.py"
spec = importlib.util.spec_from_file_location("window_manager", path)
manager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manager)


class WindowManagerTest(unittest.TestCase):
    def test_starts_mcp_after_readiness_and_reaps_the_manager_on_exit(self):
        with tempfile.TemporaryDirectory() as root:
            fake = Path(root) / "fake-manager.py"
            marker = Path(root) / "manager-stopped"
            fake.write_text(
                "import pathlib, signal, sys\n"
                f"def stop(*_): pathlib.Path({str(marker)!r}).touch(); sys.exit(0)\n"
                "signal.signal(signal.SIGTERM, stop)\n"
                "print('ready', flush=True)\n"
                "signal.pause()\n"
            )
            old_signals = {name: signal.getsignal(name) for name in (signal.SIGTERM, signal.SIGINT)}
            try:
                with patch.object(manager, "__file__", str(fake)):
                    self.assertEqual(manager.launch([sys.executable, "-c", "raise SystemExit(7)"]), 7)
            finally:
                for name, handler in old_signals.items():
                    signal.signal(name, handler)
            self.assertTrue(marker.is_file())

    def test_unready_manager_does_not_start_mcp(self):
        with tempfile.TemporaryDirectory() as root:
            fake = Path(root) / "fake-manager.py"
            marker = Path(root) / "mcp-started"
            fake.write_text("raise SystemExit(1)\n")
            old_signals = {name: signal.getsignal(name) for name in (signal.SIGTERM, signal.SIGINT)}
            try:
                with (patch.object(manager, "__file__", str(fake)),
                      self.assertRaisesRegex(RuntimeError, "did not start")):
                    manager.launch([sys.executable, "-c", f"open({str(marker)!r}, 'w').close()"])
            finally:
                for name, handler in old_signals.items():
                    signal.signal(name, handler)
            self.assertFalse(marker.exists())

    def test_only_the_pinned_server_may_launch(self):
        node = "/opt/node/bin/node"
        cli = str(path.parent / "node_modules/@playwright/mcp/cli.js")
        preload = str(path.parent / "browser-script-telemetry.mjs")
        self.assertTrue(manager.pinned_server([node, "--import", preload, cli, "--isolated"]))
        self.assertFalse(manager.pinned_server([node, "--import", "/tmp/other.mjs", cli]))
        self.assertFalse(manager.pinned_server([node, "--import", preload, "/tmp/other.js"]))
        self.assertFalse(manager.pinned_server(["node", "--import", preload, cli]))


if __name__ == "__main__":
    unittest.main()
