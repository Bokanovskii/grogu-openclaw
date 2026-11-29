import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class PreparedReleaseCommandTest(unittest.TestCase):
    def test_legacy_adoption_waits_until_control_reports_unloaded(self):
        source = Path(__file__).with_name("protected-release-bootstrap-macos.sh").read_text()
        stop = source.split("# The adopted runtime still owns state", 1)[1].split(
            'install -o root -g wheel -m 755 "$stage/runtime"', 1
        )[0]
        stop = "# The adopted runtime still owns state" + stop
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            count = root / "pending"
            control = root / "ai.grogu.protected-control"
            control.write_text(
                "#!/bin/sh\n"
                f'count="{count}"\n'
                'case "$1" in\n'
                ' stop) echo 2 > "$count" ;;\n'
                ' status) n="$(cat "$count")"; [ "$n" -gt 0 ] || exit 1; '
                'echo $((n - 1)) > "$count" ;;\n'
                ' *) exit 99 ;;\nesac\n'
            )
            control.chmod(0o700)
            result = subprocess.run(
                ["/bin/sh", "-c",
                 f'helpers="{root}"\nhome="{root}"\nlabel=ai.grogu.protected\n'
                 'service() { :; }\nsleep() { :; }\n' + stop],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(count.read_text().strip(), "0")

    def test_adoption_isolates_service_home_from_the_operator_environment(self):
        source = Path(__file__).with_name("protected-release-bootstrap-macos.sh").read_text()
        service = source.split("service() {", 1)[1].split("\n# Preparation", 1)[0]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home = root / "service-home"
            home.mkdir()
            sudo = root / "sudo"
            sudo.write_text('#!/bin/sh\nshift 3\nexec "$@"\n')
            sudo.chmod(0o700)
            wrapper = service.replace("/usr/bin/sudo", str(sudo))
            result = subprocess.run(
                [
                    "/bin/sh", "-c",
                    f'home="{home}"\nservice() {{{wrapper}\nservice /usr/bin/env',
                ],
                env={
                    "PATH": "/usr/bin:/bin", "HOME": str(root / "operator-home"),
                    "SPARKY_API_KEY": "synthetic",
                },
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            environment = dict(line.split("=", 1) for line in result.stdout.splitlines())
            self.assertEqual(environment["HOME"], str(home))
            self.assertNotIn("SPARKY_API_KEY", environment)

    def run_release(self, kind="backend", failure="", unsettled=False):
        source = Path(__file__).with_name("protected-release-bootstrap-macos.sh").read_text()
        release = source.split('cat > "$stage/release" <<\'SCRIPT\'\n', 1)[1].split("\nSCRIPT\n", 1)[0]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            home, helpers = root / "home", root / "helpers"
            (home / "runtime/node/bin").mkdir(parents=True)
            helpers.mkdir()
            log = root / "events"
            node = home / "runtime/node/bin/node"
            node.write_text(
                "#!/bin/sh\n"
                f'ROOT="{root}"\n'
                'action="$2"\n'
                'printf "%s\\n" "$action" >> "$ROOT/events"\n'
                'if [ "$action" = prepare ]; then cat > "$ROOT/input"; fi\n'
                f'if [ "$action" = ready ] && [ "{failure}" != "" ] && [ ! -f "$ROOT/readiness-failed" ]; then\n'
                '  touch "$ROOT/readiness-failed"; exit 1\nfi\n'
                f'if [ "$action" = recover ] && [ "{failure}" = incompatible ]; then exit 1; fi\n'
            )
            node.chmod(0o700)
            control = helpers / "ai.grogu.protected-control"
            control.write_text(
                "#!/bin/sh\n"
                f'ROOT="{root}"\n'
                'printf "control:%s\\n" "$1" >> "$ROOT/events"\n'
                'case "$1" in\n'
                ' stop) rm -f "$ROOT/running" ;;\n'
                ' start) touch "$ROOT/running" ;;\n'
                ' status) [ -f "$ROOT/running" ] ;;\n'
                'esac\n'
            )
            control.chmod(0o700)
            sudo = root / "sudo"
            sudo.write_text('#!/bin/sh\nshift 3\nexec "$@"\n')
            sudo.chmod(0o700)
            script = root / "release"
            script.write_text(
                release.replace("HOME=/Users/groguProtected", f'HOME="{home}"')
                .replace("HELPERS=/Library/PrivilegedHelperTools", f'HELPERS="{helpers}"')
                .replace('lock="/var/run/$LABEL.release"', f'lock="{root}/release-lock"')
                .replace("/usr/bin/sudo", str(sudo))
                .replace('[ "$(id -u)" -eq 0 ] || exit 77', 'id() { echo 0; }')
            )
            (root / "running").touch()
            if unsettled:
                (home / "releases/candidate").mkdir(parents=True)
            arguments = [kind] if kind in ("ready", "recover") else [kind, "a" * 40, "b" * 64]
            result = subprocess.run(
                ["/bin/sh", str(script), *arguments],
                input="synthetic archive",
                capture_output=True, text=True, check=False,
                env={**os.environ},
            )
            return (
                result.returncode,
                result.stderr,
                log.read_text().splitlines() if log.exists() else [],
                (root / "running").exists(),
            )

    def test_frontend_does_not_drain_stop_or_restart_runtime(self):
        status, stderr, events, running = self.run_release("frontend")
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["prepare"])
        self.assertTrue(running)

    def test_backend_prepares_online_before_drain_and_native_stop(self):
        status, stderr, events, running = self.run_release()
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["prepare", "begin", "control:stop", "activate", "control:start", "ready"])
        self.assertTrue(running)

    def test_failed_candidate_recovers_but_command_still_reports_failure(self):
        status, stderr, events, running = self.run_release(failure="readiness")
        self.assertEqual(status, 1)
        self.assertIn("Deployment failed.", stderr)
        self.assertEqual(events[-5:], ["control:status", "control:stop", "recover", "control:start", "ready"])
        self.assertTrue(running)

    def test_unknown_compatibility_never_restarts_or_reports_ready(self):
        status, stderr, events, running = self.run_release(failure="incompatible")
        self.assertEqual(status, 1)
        self.assertEqual(events[-3:], ["control:status", "control:stop", "recover"])
        self.assertFalse(running)

    def test_entry_restart_can_verify_current_runtime_without_deploying(self):
        status, stderr, events, running = self.run_release("ready")
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["control:status", "ready"])
        self.assertTrue(running)

    def test_entry_restart_does_not_clear_an_unsettled_deployment(self):
        status, stderr, events, running = self.run_release("ready", unsettled=True)
        self.assertEqual(status, 73)
        self.assertIn("unsettled candidate", stderr)
        self.assertEqual(events, [])
        self.assertTrue(running)

    def test_adoption_retires_legacy_source_writers_but_keeps_native_maintenance(self):
        source = Path(__file__).with_name("protected-release-bootstrap-macos.sh").read_text()
        generation = source.split("<<'RETIRED_MAINTAIN'\n", 1)[1].split("\nRETIRED_MAINTAIN\n", 1)[0]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original, retired = root / "original", root / "retired"
            original.write_text('#!/bin/sh\ncase "${1-}" in\n  *) echo "original action:$1" ;;\nesac\n')
            subprocess.run(
                [sys.executable, "-I", "-S", "-", str(original), str(retired)],
                input=generation, text=True, check=True,
            )
            for action in ("provision-node", "receive", "install", "update", "dependencies"):
                result = subprocess.run(
                    ["/bin/sh", str(retired), action], capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 73, action)
                self.assertEqual(result.stdout, "")
                self.assertIn("Use ai.grogu.protected-release", result.stderr)
            result = subprocess.run(
                ["/bin/sh", str(retired), "run"], capture_output=True, text=True, check=True,
            )
            self.assertEqual(result.stdout, "original action:run\n")


if __name__ == "__main__":
    unittest.main()
