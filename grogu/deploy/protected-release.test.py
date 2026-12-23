import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import sys
import tarfile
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

    def run_release(self, kind="backend", failure="", unsettled=False, *, runtime_status=0,
                    arguments=None, entry_unsettled=False, locked=False, observe_lock=False):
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
                'case "$action" in prepare|prepare-checked|legacy-forward) cat > "$ROOT/input";; esac\n'
                f'if [ "$action" = ready ] && [ "{failure}" != "" ] && [ ! -f "$ROOT/readiness-failed" ]; then\n'
                '  touch "$ROOT/readiness-failed"; exit 1\nfi\n'
                f'if [ "$action" = recover ] && [ "{failure}" = incompatible ]; then exit 1; fi\n'
                'case "$action" in\n'
                ' resume*) [ "$#" -eq 4 ] && [ "$3" = "' + ("a" * 40) +
                '" ] && [ "$4" = "' + ("b" * 64) + '" ] || exit 99 ;;\nesac\n'
                f'if [ "$action" = resume-check ] && [ "{failure}" = resume-check ]; then exit 1; fi\n'
            )
            node.chmod(0o700)
            control = helpers / "ai.grogu.protected-control"
            control.write_text(
                "#!/bin/sh\n"
                f'ROOT="{root}"\n'
                'printf "control:%s\\n" "$1" >> "$ROOT/events"\n'
                'case "$1" in\n'
                ' stop) rm -f "$ROOT/running" ;;\n'
                ' start) echo "fixture: native start" >&2; '
                f'[ "{failure}" != start ] || exit 74; touch "$ROOT/running" ;;\n'
                f' status) [ -f "$ROOT/running" ] || exit {runtime_status or 113} ;;\n'
                'esac\n'
            )
            control.chmod(0o700)
            sudo = root / "sudo"
            sudo.write_text('#!/bin/sh\nshift 3\nexec "$@"\n')
            sudo.chmod(0o700)
            dry = helpers / "ai.grogu.seaglass-dry.py"
            dry.write_text(
                "import sys\nfrom pathlib import Path\n"
                "assert len(sys.argv) == 1 and not sys.stdin.buffer.read()\n"
                f"assert Path({str(root / 'release-lock')!r}).is_dir()\n"
                f"Path({str(log)!r}).write_text('dry\\n')\n"
            )
            reader_control = helpers / "ai.grogu.personal-reader-control"
            reader_control.write_text(
                "import sys\nfrom pathlib import Path\n"
                "assert sys.argv[1:] == ['--release-calendar-authorization-status']\n"
                "assert not sys.stdin.buffer.read()\n"
                f"assert Path({str(root / 'release-lock')!r}).is_dir()\n"
                f"Path({str(log)!r}).write_text('calendar-status\\n')\n"
                f"if {failure!r} == 'calendar-unsettled':\n"
                f"    Path({str(root / 'calendar-status')!r}).mkdir()\n"
                "    sys.exit(74)\n"
            )
            reader_control.chmod(0o755)
            script = root / "release"
            stat = "stat -c '%u:%g:%a:%h'" if sys.platform.startswith("linux") else "stat -f '%u:%g:%Lp:%l'"
            directory_stat = "stat -c '%u:%a'" if sys.platform.startswith("linux") else "stat -f '%u:%Lp'"
            script.write_text(
                release.replace("HOME=/Users/groguProtected", f'HOME="{home}"')
                .replace("HELPERS=/Library/PrivilegedHelperTools", f'HELPERS="{helpers}"')
                .replace('lock="/var/run/$LABEL.release"', f'lock="{root}/release-lock"')
                .replace('probe=/private/var/db/ai.grogu.calendar-status', f'probe="{root}/calendar-status"')
                .replace("/usr/bin/sudo", str(sudo))
                .replace("/usr/bin/python3", sys.executable)
                .replace("stat -f '%u:%g:%Lp:%l'", stat)
                .replace("stat -f '%u:%Lp'", directory_stat)
                .replace("= 0:0:644:1", f"= {os.getuid()}:{os.getgid()}:644:1")
                .replace("= 0:0:755:1", f"= {os.getuid()}:{os.getgid()}:755:1")
                .replace('in / /Library "$HELPERS"', 'in "$HELPERS"')
                .replace("= 0:755", f"= {os.getuid()}:755")
                .replace("/bin/ls -lde", "/bin/ls -ld" if sys.platform.startswith("linux") else "/bin/ls -lde")
                .replace('[ "$(id -u)" -eq 0 ] || exit 77', 'id() { echo 0; }')
            )
            dry.chmod(0o644)
            if runtime_status == 0:
                (root / "running").touch()
            if unsettled:
                (home / "releases/candidate").mkdir(parents=True)
            if entry_unsettled:
                (helpers / ".ai.grogu.protected.entry-upgrade").mkdir()
            if locked:
                (root / "release-lock").mkdir()
            if arguments is None:
                arguments = [] if kind in (
                    "ready", "recover", "seaglass-dry", "calendar-authorization-status",
                ) else ["a" * 40, "b" * 64]
            result = subprocess.run(
                ["/bin/sh", str(script), kind, *arguments],
                input="synthetic archive",
                capture_output=True, text=True, check=False,
                env={**os.environ},
            )
            events = log.read_text().splitlines() if log.exists() else []
            if observe_lock and (root / "release-lock").exists():
                events.append("lock:retained")
            return (
                result.returncode,
                result.stderr,
                events,
                (root / "running").exists(),
            )

    def test_seaglass_dry_runs_under_release_lock_with_no_operands_or_stdin(self):
        status, stderr, events, running = self.run_release("seaglass-dry")
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["dry"])
        self.assertTrue(running)
        for kwargs, expected in (({"arguments": ["extra"]}, 64), ({"locked": True}, 75)):
            status, stderr, events, _ = self.run_release("seaglass-dry", **kwargs)
            self.assertEqual(status, expected, stderr)
            self.assertEqual(events, [])

    def test_calendar_status_uses_only_release_authority_and_retains_uncertain_lock(self):
        for kwargs, expected, events in (
            ({}, 0, ["calendar-status"]),
            ({"arguments": ["extra"]}, 64, []),
            ({"locked": True}, 75, ["lock:retained"]),
            ({"failure": "calendar-unsettled"}, 74, ["calendar-status", "lock:retained"]),
        ):
            with self.subTest(kwargs=kwargs):
                status, stderr, actual, running = self.run_release(
                    "calendar-authorization-status", observe_lock=True, **kwargs,
                )
                self.assertEqual(status, expected, stderr)
                self.assertEqual(actual, events)
                self.assertTrue(running)

    def test_legacy_forward_requires_absent_runtime_and_does_not_drain_or_stop(self):
        status, stderr, events, running = self.run_release("legacy1668-forward", runtime_status=113)
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["control:status", "legacy-check", "legacy-forward", "control:start", "ready"])
        self.assertTrue(running)
        for runtime_status in (0, 1, 77):
            status, stderr, events, _ = self.run_release("legacy1668-forward", runtime_status=runtime_status)
            self.assertEqual(status, 75, stderr)
            self.assertEqual(events, ["control:status"])

    def test_legacy_forward_failure_keeps_exclusive_custody_and_never_tries_rollback(self):
        status, stderr, events, _ = self.run_release(
            "legacy1668-forward", runtime_status=113, failure="readiness", observe_lock=True,
        )
        self.assertEqual(status, 1)
        self.assertIn("Keep maintenance and inspect", stderr)
        self.assertEqual(events, ["control:status", "legacy-check", "legacy-forward",
                                  "control:start", "ready", "lock:retained"])

    def test_frontend_does_not_drain_stop_or_restart_runtime(self):
        status, stderr, events, running = self.run_release("frontend")
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["prepare"])
        self.assertTrue(running)

    def test_backend_prepares_online_before_drain_and_native_stop(self):
        status, stderr, events, running = self.run_release()
        self.assertEqual(status, 0, stderr)
        self.assertEqual(events, ["prepare-checked", "begin", "control:stop", "activate", "control:start", "ready"])
        self.assert_runtime_start_timing(stderr)
        self.assertTrue(running)

    def assert_runtime_start_timing(self, stderr):
        start, call, end = stderr.splitlines()
        self.assertRegex(start, r"^protected\.release-timing runtime-start start [0-9]+$")
        self.assertEqual(call, "fixture: native start")
        self.assertRegex(end, r"^protected\.release-timing runtime-start end [0-9]+$")
        self.assertLess(int(start.split()[-1]), int(end.split()[-1]))

    def test_stopped_resume_preserves_native_start_failure(self):
        status, stderr, events, running = self.run_release("resume", failure="start", runtime_status=113)
        self.assertEqual(status, 74)
        self.assertEqual(events, ["control:status", "resume-check", "control:start"])
        self.assert_runtime_start_timing(stderr)
        self.assertFalse(running)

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

    def test_resume_routes_stopped_and_running_releases_without_stopping_either(self):
        for runtime_status, expected in (
            (113, ["control:status", "resume-check", "control:start", "resume"]),
            (0, ["control:status", "resume-settle"]),
        ):
            with self.subTest(runtime_status=runtime_status):
                status, stderr, events, running = self.run_release("resume", runtime_status=runtime_status)
                self.assertEqual(status, 0, stderr)
                self.assertEqual(events, expected)
                self.assertTrue(running)

    def test_resume_refuses_before_native_start_when_custody_or_runtime_is_unconfirmed(self):
        for options, expected_status, expected_events in (
            ({"arguments": ["a" * 40]}, 64, []),
            ({"arguments": ["a" * 40, "b" * 64, "extra"]}, 64, []),
            ({"locked": True}, 75, []),
            ({"entry_unsettled": True}, 73, []),
            ({"runtime_status": 1}, 75, ["control:status"]),
            ({"runtime_status": 77}, 75, ["control:status"]),
            ({"runtime_status": 113, "failure": "resume-check"}, 1, ["control:status", "resume-check"]),
        ):
            with self.subTest(options=options):
                status, stderr, events, _ = self.run_release("resume", **options)
                self.assertEqual(status, expected_status, stderr)
                self.assertEqual(events, expected_events)
                self.assertNotIn("protected.release-timing runtime-start", stderr)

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

    def test_retirement_refuses_unknown_dispatch_before_writing_helper(self):
        source = Path(__file__).with_name("protected-release-bootstrap-macos.sh").read_text()
        generation = source.split("<<'RETIRED_MAINTAIN'\n", 1)[1].split("\nRETIRED_MAINTAIN\n", 1)[0]
        dispatch = 'case "${1-}" in\n  *) exit 0 ;;\nesac\n'
        for name, body in (
            ("missing", "#!/bin/sh\nexit 0\n"),
            ("ambiguous", "#!/bin/sh\n" + dispatch + dispatch),
        ):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                original, retired = root / "original", root / "retired"
                original.write_text(body)
                result = subprocess.run(
                    [sys.executable, "-I", "-S", "-", str(original), str(retired)],
                    input=generation, text=True, capture_output=True, check=False,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(
                    "Installed maintenance dispatch differs from the reviewed predecessor.",
                    result.stderr,
                )
                self.assertEqual(original.read_text(), body)
                self.assertFalse(retired.exists())


class EntryUpgradeFixture:
    def __init__(self, root, fault="", source=None, *, resume_predecessor=False, legacy_recovery=False):
        self.root = root
        self.home, self.helpers = root / "home", root / "helpers"
        self.plists = root / "plists"
        self.home.mkdir(mode=0o700)
        self.helpers.mkdir()
        self.plists.mkdir()
        (root / "sudoers").mkdir()
        (self.home / "entry").mkdir(mode=0o700)
        (self.home / "runtime/node/bin").mkdir(parents=True)
        self.events = root / "events"
        self.loaded = root / "loaded"
        self.loaded.touch()
        self.old = {"entry.mjs": b"export const version = 'old';\n",
                    "release.mjs": b"export const version = 'old';\n"}
        header = f"// grogu-entry-source: {'a' * 40}\n".encode()
        self.new = {"entry.mjs": header + b"export const version = 'new';\n",
                    "release.mjs": header + b"export const version = 'new';\n"}
        self.legacy_recovery = legacy_recovery
        if legacy_recovery:
            self.new["entry.mjs"] = self.old["entry.mjs"]
        for name, data in self.old.items():
            (self.home / "entry" / name).write_bytes(data)
        self.node = self.home / "runtime/node/bin/node"
        self.node.write_text(
            "#!/bin/sh\n"
            f'echo "node:$2" >> "{self.events}"\n'
            f'if [ "$2" = entry-pin-check ] && [ "{fault}" = pre-pin-caller ]; then exit 1; fi\n'
            f'if [ "$2" = ready ] && [ "{fault}" = ready ] && [ ! -f "{root}/failed" ]; then\n'
            f' touch "{root}/failed"; exit 1\nfi\n'
            f'if [ "$2" = ready ] && [ "{fault}" = owner-interrupt ]; then\n'
            f' echo PAUSED; read resumed < "{root}/pause"\nfi\n'
        )
        self.node.chmod(0o700)
        if fault == "owner-interrupt":
            os.mkfifo(root / "pause", 0o600)
        sudo = root / "sudo"
        sudo.write_text('#!/bin/sh\nshift 3\nexec "$@"\n')
        sudo.chmod(0o700)
        control = self.helpers / "ai.grogu.protected-control"
        control.write_text(
            "#!/bin/sh\n"
            f'echo "control:$*" >> "{self.events}"\n'
            '[ "$1:$2" = status:runtime ] || exit 99\n'
            f'exit {113 if legacy_recovery and fault != "runtime-loaded" else 0}\n'
        )
        control.chmod(0o755)
        for name in ("runtime", "maintain"):
            file = self.helpers / f"ai.grogu.protected-{name}"
            file.write_text("#!/bin/sh\nexit 99\n")
            file.chmod(0o755)
        launchctl = root / "launchctl"
        launchctl.write_text(
            "#!/bin/sh\n"
            f'echo "entry:$1" >> "{self.events}"\n'
            'case "$1" in\n'
            f' print) [ -f "{self.loaded}" ] ;;\n'
            f' bootout) [ "{fault}" != stop ] || exit 1; rm "{self.loaded}" ;;\n'
            f' bootstrap) touch "{self.loaded}"; '
            f'if [ "{fault}" = interrupt ]; then kill -TERM "$PPID"; fi ;;\n'
            ' *) exit 99 ;;\nesac\n'
        )
        launchctl.chmod(0o700)
        source = source or Path(__file__).with_name("protected-release-bootstrap-macos.sh").read_text()
        source = (
            source.replace("home=/Users/groguProtected", f'home="{self.home}"')
            .replace("HOME=/Users/groguProtected", f'HOME="{self.home}"')
            .replace("helpers=/Library/PrivilegedHelperTools", f'helpers="{self.helpers}"')
            .replace("HELPERS=/Library/PrivilegedHelperTools", f'HELPERS="{self.helpers}"')
            .replace("/Library/LaunchDaemons", str(self.plists))
            .replace("/private/etc/sudoers.d", str(root / "sudoers"))
            .replace('lock="/var/run/$label.release"', f'lock="{root}/lock"')
            .replace('lock="/var/run/$LABEL.release"', f'lock="{root}/lock"')
            .replace("/usr/bin/sudo", str(sudo))
            .replace("/usr/bin/python3", sys.executable)
            .replace('\n[ "$(id -u)" -eq 0 ] || exit 77', '\nid() { echo 0; }')
            .replace("/bin/launchctl", str(launchctl))
            .replace('home = Path("/Users/groguProtected")', f'home = Path("{self.home}")')
            .replace('helpers = Path("/Library/PrivilegedHelperTools")', f'helpers = Path("{self.helpers}")')
            .replace('(0, 0, 0o755)', '(os.getuid(), os.getgid(), 0o755)')
            .replace('(0, 0, 0o644)', '(os.getuid(), os.getgid(), 0o644)')
            .replace("os.chown(wrapper, 0, 0)", "os.chown(wrapper, os.getuid(), os.getgid())")
            .replace("d548f30ff825394a3beb467c5dbb22b9efbca9e0a4d542bfe71318fbaf069f9b",
                     self.sha(control.read_bytes()))
        )
        # Linux exercises its matching atomic exchange primitive; production is Darwin-only.
        if sys.platform.startswith("linux"):
            source = source.replace('"/usr/lib/libSystem.B.dylib"', '"libc.so.6"')
            source = source.replace(".renameatx_np", ".renameat2").replace("swap(-2,", "swap(-100,")
            source = source.replace("os.fsencode(installed), -2,", "os.fsencode(installed), -100,")
        if fault == "exchange":
            source = source.replace(
                "swap = ctypes.CDLL",
                'raise OSError("synthetic exchange I/O failure")\n    swap = ctypes.CDLL',
            )
        entry = source.split('cat > "$stage/entry" <<\'SCRIPT\'\n', 1)[1].split("\nSCRIPT\n", 1)[0]
        release = source.split('cat > "$stage/release" <<\'SCRIPT\'\n', 1)[1].split("\nSCRIPT\n", 1)[0]
        prefix, calendar_case, rest = release.partition("\n  calendar-authorization-status)\n")
        previous = prefix + "\n  seaglass-dry)\n" + rest.split("\n  seaglass-dry)\n", 1)[1] if calendar_case else release
        prefix, dry_case, rest = previous.partition("\n  seaglass-dry)\n")
        if dry_case:
            previous = prefix + "\n  legacy1668-forward)\n" + rest.split("\n  legacy1668-forward)\n", 1)[1]
        if "\n  legacy1668-forward)\n" in previous:
            prefix, rest = previous.split("\n  legacy1668-forward)\n", 1)
            _, suffix = rest.split("\n  frontend|backend)\n", 1)
            previous = prefix + "\n  frontend|backend)\n" + suffix
        before_resume, resume_case, after_resume = previous.partition("\n  resume)\n")
        if resume_case:
            preceding_case, next_case, suffix = after_resume.partition("\n  ready)\n")
            if not preceding_case or not next_case:
                raise ValueError("Missing ready action after resume.")
            previous = before_resume + next_case + suffix
        guard = (
            '[ ! -e "$HELPERS/.$LABEL.entry-upgrade" ] && [ ! -L "$HELPERS/.$LABEL.entry-upgrade" ] || {\n'
            '  echo "An unsettled entry upgrade requires its native deployment owner." >&2\n'
            '  exit 73\n}\n'
        )
        legacy = previous.replace(guard, "")
        source = source.replace(
            "bbed3ff1e38662a7f6200b544f8c85ef3b494df179acce5cffcbef7d061cdc1c",
            self.sha((legacy + "\n").encode()),
        )
        source = source.replace(
            "101e8c8dc3bb1b5cba16d38cc597637859ef6f8f247952168e0f5225b693e902",
            self.sha((previous + "\n").encode()),
        )
        for name, data in (("entry", entry), ("release", previous if resume_predecessor or legacy_recovery else legacy)):
            helper = self.helpers / f"ai.grogu.protected-{name}"
            helper.write_text(data + "\n")
            helper.chmod(0o755)
        (self.plists / "ai.grogu.protected.entry.plist").write_bytes(plistlib.dumps({
            "Label": "ai.grogu.protected.entry", "UserName": "groguProtected", "GroupName": "groguProtected",
            "WorkingDirectory": str(self.home / "entry"),
            "ProgramArguments": ["/usr/bin/env", "-i", f"HOME={self.home}",
                                 str(self.helpers / "ai.grogu.protected-entry")],
            "RunAtLoad": True, "KeepAlive": True, "ProcessType": "Background",
            "ThrottleInterval": 30, "ExitTimeOut": 120,
        }))
        self.script = root / "bootstrap"
        native_adapters = (
            'uname() { [ "$1" = -s ] && echo Darwin || echo arm64; }\n'
            f'id() {{ [ "$#" -eq 1 ] && echo 0 || echo {os.getuid()}; }}\n'
            'stat() { case "$2" in\n'
            f' "%u:%g:%Lp") [ "$3" = "{self.home}" ] && echo {os.getuid()}:{os.getgid()}:700 || echo 0:0:755 ;;\n'
            ' "%u:%g:%Lp:%l") echo 0:0:755:1 ;;\n'
            f' "%u:%Lp") echo {os.getuid()}:700 ;;\n'
            f' "%u:%Lp:%l") echo {os.getuid()}:600:1 ;;\n'
            ' esac; }\n'
            'install() { shift 6; cp "$1" "$2"; chmod 600 "$2"; }\n'
        )
        self.script.write_text(source.replace(
            "# Native entry changes", native_adapters + "# Native entry changes", 1,
        ).replace(
            "# Adoption is separate", native_adapters + "# Adoption is separate", 1,
        ))
        self.arguments = ["operator", str(root / "entry.tar"), "", "a" * 40,
                          *[self.sha(self.old[name]) for name in self.old],
                          *[self.sha(self.new[name]) for name in self.new]]
        self.package()
        self.stage = self.helpers / ".ai.grogu.protected.entry-upgrade"

    @staticmethod
    def sha(data):
        return hashlib.sha256(data).hexdigest()

    def package(self, extra=False):
        contents = {**self.new}
        if extra:
            contents["unexpected"] = b"must not be installed"
        with tarfile.open(self.arguments[1], "w") as archive:
            for name, data in contents.items():
                item = tarfile.TarInfo(name)
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))
        Path(self.arguments[1]).chmod(0o600)
        self.arguments[2] = self.sha(Path(self.arguments[1]).read_bytes())

    def run(self):
        return subprocess.run(
            ["/bin/bash", str(self.script),
             "--install-legacy-recovery" if self.legacy_recovery else "--upgrade-entry", *self.arguments],
            capture_output=True, text=True, check=False,
        )

    def assert_pair(self, test, expected):
        for name, data in expected.items():
            test.assertEqual((self.home / "entry" / name).read_bytes(), data, name)


class EntryUpgradeTest(unittest.TestCase):
    def test_refuses_a_pre_pin_entry_while_runtime_is_still_available(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary), fault="pre-pin-caller")
            result = fixture.run()
            self.assertNotEqual(result.returncode, 0)
            fixture.assert_pair(self, fixture.old)
            self.assertTrue(fixture.loaded.exists())
            self.assertNotIn("entry:bootout", fixture.events.read_text())
            self.assertFalse(fixture.stage.exists())

    def test_release_sync_does_not_restart_entry_for_source_banner_only_changes(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary))
            for name in fixture.new:
                fixture.old[name] = (
                    f"// grogu-entry-source: {'b' * 40}\n".encode() + fixture.old[name]
                )
                (fixture.home / "entry" / name).write_bytes(fixture.old[name])
                fixture.new[name] = fixture.new[name].split(b"\n", 1)[0] + b"\n" + (
                    fixture.old[name].split(b"\n", 1)[1]
                )
            fixture.arguments[4:8] = [
                fixture.sha(data) for pair in (fixture.old, fixture.new) for data in pair.values()
            ]
            fixture.package()
            result = subprocess.run(
                ["/bin/bash", str(fixture.script), "--sync-entry", *fixture.arguments],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout.splitlines()[-1])["status"], "unchanged")
            fixture.assert_pair(self, fixture.old)
            self.assertNotIn("entry:bootout", fixture.events.read_text())
            self.assertFalse(fixture.stage.exists())
            self.assertFalse((fixture.root / "lock").exists())

    def test_legacy_installer_preserves_loaded_entry_and_installs_only_recovery_caller(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary), legacy_recovery=True)
            releases = fixture.home / "releases"
            (releases / "previous").mkdir(parents=True)
            retained = releases / "candidate.tar"
            retained.write_bytes(b"synthetic failed archive")
            original_entry = (fixture.home / "entry/entry.mjs").stat()
            result = fixture.run()
            self.assertEqual(result.returncode, 0, result.stderr)
            fixture.assert_pair(self, fixture.new)
            self.assertEqual((fixture.home / "entry/entry.mjs").stat().st_ino, original_entry.st_ino)
            self.assertEqual(retained.read_bytes(), b"synthetic failed archive")
            self.assertTrue(fixture.loaded.exists())
            events = fixture.events.read_text().splitlines()
            self.assertNotIn("entry:bootout", events)
            self.assertNotIn("entry:bootstrap", events)
            self.assertIn("node:legacy-check", events)
            self.assertFalse(any("ready" in event for event in events))
            self.assertEqual(json.loads(result.stdout.splitlines()[-1])["status"], "legacy-recovery-installed")

    def test_legacy_installer_refuses_wrong_helper_entry_or_running_runtime(self):
        for fault in ("helper", "entry", "runtime-loaded", "generation"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as temporary:
                fixture = EntryUpgradeFixture(Path(temporary), fault=fault, legacy_recovery=True)
                wrapper = fixture.helpers / "ai.grogu.protected-release"
                if fault == "helper":
                    wrapper.write_text("#!/bin/sh\nexit 0\n")
                elif fault == "entry":
                    fixture.new["entry.mjs"] = b"changed entry"
                    fixture.arguments[6] = fixture.sha(fixture.new["entry.mjs"])
                    fixture.package()
                elif fault == "generation":
                    (fixture.home / "releases").mkdir()
                    (fixture.home / "releases/generation.json").write_text("{}")
                before = wrapper.read_bytes()
                result = fixture.run()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(wrapper.read_bytes(), before)
                fixture.assert_pair(self, fixture.old)
                self.assertTrue(fixture.loaded.exists())

    def test_complete_upgrade_preserves_runtime_and_removes_its_previous_code(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary))
            untouched = fixture.home / "member-state"
            untouched.write_bytes(b"synthetic private state")
            result = subprocess.run(
                ["/bin/bash", str(fixture.script), "--sync-entry", *fixture.arguments],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            fixture.assert_pair(self, fixture.new)
            self.assertEqual((fixture.home / "entry").stat().st_mode & 0o777, 0o755)
            self.assertEqual(untouched.read_bytes(), b"synthetic private state")
            self.assertFalse(fixture.stage.exists())
            self.assertFalse((fixture.root / "lock").exists())
            self.assertTrue(fixture.loaded.exists())
            receipt = json.loads(result.stdout.splitlines()[-1])
            self.assertEqual(receipt["sourceCommit"], fixture.arguments[3])
            self.assertEqual(receipt["entrySha256"], fixture.arguments[6])
            events = fixture.events.read_text().splitlines()
            self.assertEqual(events.count("entry:bootout"), 1)
            self.assertEqual(events.count("entry:bootstrap"), 1)
            self.assertEqual([event for event in events if event.startswith("control:")],
                             ["control:status runtime"])

    def test_resume_entry_upgrade_requires_settled_backend_generation(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary), resume_predecessor=True)
            generation = fixture.home / "releases/generation.json"
            generation.parent.mkdir()
            generation.symlink_to(generation.parent / "missing")
            wrapper = fixture.helpers / "ai.grogu.protected-release"
            previous = wrapper.read_bytes()
            result = fixture.run()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("A recorded backend generation", result.stderr)
            self.assertTrue(generation.is_symlink())
            self.assertEqual(wrapper.read_bytes(), previous)
            fixture.assert_pair(self, fixture.old)
            self.assertFalse(fixture.events.exists())

            generation.unlink()
            result = fixture.run()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotEqual(wrapper.read_bytes(), previous)
            fixture.assert_pair(self, fixture.new)

    def test_all_input_mismatches_refuse_before_helper_or_listener_replacement(self):
        for mismatch in ("transport", "source", "old-entry", "old-release", "entry", "release", "extra"):
            with self.subTest(mismatch=mismatch), tempfile.TemporaryDirectory() as temporary:
                fixture = EntryUpgradeFixture(Path(temporary))
                before = (fixture.helpers / "ai.grogu.protected-release").read_bytes()
                if mismatch == "source":
                    fixture.arguments[3] = "c" * 40
                elif mismatch == "extra":
                    fixture.package(extra=True)
                else:
                    index = {"transport": 2, "old-entry": 4, "old-release": 5,
                             "entry": 6, "release": 7}[mismatch]
                    fixture.arguments[index] = "b" * 64
                result = fixture.run()
                self.assertNotEqual(result.returncode, 0)
                expected = {
                    "transport": "computed checksum did NOT match",
                    "source": "reviewed source commit",
                    "old-entry": "Entry module differs",
                    "old-release": "Entry module differs",
                    "entry": "Packaged entry module differs",
                    "release": "Packaged entry module differs",
                    "extra": "exactly entry.mjs and release.mjs",
                }[mismatch]
                self.assertIn(expected, result.stderr)
                fixture.assert_pair(self, fixture.old)
                self.assertEqual((fixture.helpers / "ai.grogu.protected-release").read_bytes(), before)
                self.assertTrue(fixture.loaded.exists())
                self.assertFalse(fixture.events.exists())

    def test_existing_deployment_lock_is_never_recovered_by_upgrade(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary))
            (fixture.root / "lock").mkdir()
            result = fixture.run()
            self.assertEqual(result.returncode, 75, result.stderr)
            fixture.assert_pair(self, fixture.old)
            self.assertFalse(fixture.stage.exists())
            self.assertFalse(fixture.events.exists())

    def test_failed_exchange_or_readiness_restores_the_complete_previous_pair_and_reports_failure(self):
        for fault in ("exchange", "ready"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as temporary:
                fixture = EntryUpgradeFixture(Path(temporary), fault=fault)
                result = fixture.run()
                self.assertEqual(result.returncode, 1, result.stderr)
                fixture.assert_pair(self, fixture.old)
                self.assertTrue(fixture.loaded.exists())
                self.assertFalse(fixture.stage.exists())
                self.assertFalse((fixture.root / "lock").exists())
                self.assertIn("previous entry bundle recovered", result.stderr)

    def test_native_failure_or_interruption_keeps_complete_pairs_and_blocks_other_actions(self):
        for fault in ("stop", "interrupt"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as temporary:
                fixture = EntryUpgradeFixture(Path(temporary), fault=fault)
                result = fixture.run()
                self.assertNotEqual(result.returncode, 0)
                fixture.assert_pair(self, fixture.new if fault == "interrupt" else fixture.old)
                self.assertTrue((fixture.root / "lock").is_dir())
                self.assertTrue((fixture.stage / "candidate").is_dir())
                # The fixture process has exited. Simulate reboot losing only /var/run's lock.
                (fixture.root / "lock").rmdir()
                events = fixture.events.read_text()
                result = subprocess.run(
                    ["/bin/sh", str(fixture.helpers / "ai.grogu.protected-release"), "ready"],
                    capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 73, result.stderr)
                self.assertEqual(fixture.events.read_text(), events)

    def test_signaling_the_outer_owner_stops_its_transaction_before_settlement(self):
        with tempfile.TemporaryDirectory() as temporary:
            fixture = EntryUpgradeFixture(Path(temporary), fault="owner-interrupt")
            process = subprocess.Popen(
                ["/bin/bash", str(fixture.script), "--upgrade-entry", *fixture.arguments],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                self.assertEqual(process.stdout.readline(), "PAUSED\n")
                process.send_signal(signal.SIGTERM)
                status = process.wait(timeout=10)
            finally:
                descriptor = os.open(fixture.root / "pause", os.O_RDWR | os.O_NONBLOCK)
                os.write(descriptor, b"resume\n")
                os.close(descriptor)
                stdout, stderr = process.communicate(timeout=10)
            self.assertEqual(status, 143, stderr)
            self.assertNotIn('"status": "installed"', stdout)
            fixture.assert_pair(self, fixture.new)
            self.assertTrue(fixture.stage.is_dir())
            self.assertTrue((fixture.root / "lock").is_dir())


class BackendPreflightTest(unittest.TestCase):
    def test_activation_requires_exact_candidate_and_both_test_selections(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            repo = root / "checkout"
            repo.mkdir()
            guard = repo / "grogu/deploy/protected-backend-preflight.sh"
            guard.parent.mkdir(parents=True)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            sudo = bin_dir / "sudo"
            sudo.write_text(
                "#!/bin/sh\n"
                '[ "$1" = /bin/bash ] && [ "$3" = --sync-entry ] && '
                '[ "$7" = "$CANDIDATE" ] && [ "$#" -eq 11 ] || exit 99\n'
                '[ "$GUARD_OUTCOME" != entry-failure ] || exit 74\n'
                'printf "entry synced\\n" > "$ENTRY_EVENT"\n'
            )
            sudo.chmod(0o700)
            guard.write_text(
                Path(__file__).with_name(guard.name).read_text().replace("/usr/bin/sudo", str(sudo))
            )
            node = bin_dir / "node"
            # Each guard passes every selector it names; member-scripts exercises failures.
            node.write_text(
                "#!/bin/bash\n"
                'for arg in "$@"; do\n'
                '  case "$arg" in --test-name-pattern=*) pattern=${arg#*=} ;; esac\n'
                '  file=$arg\n'
                'done\n'
                'case "$file" in\n'
                '  *member-scripts.test.ts)\n'
                '    case "$GUARD_OUTCOME" in\n'
                '      failure) exit 1 ;;\n'
                '      empty) printf "ok 1 - %s\\n# pass 1\\n" "$file"; exit 0 ;;\n'
                '    esac\n'
                '    ;;\n'
                '  *copilot-native-auth.test.mjs|*send-path-invariants.test.mjs) ;;\n'
                '  *copilot-native-prompt-parity.test.mjs|*warm-path-guards.test.ts) ;;\n'
                '  *) exit 99 ;;\n'
                'esac\n'
                'IFS="|" read -r -a selectors <<< "$pattern"\n'
                'for index in "${!selectors[@]}"; do\n'
                '  echo "ok $((index + 1)) - ${selectors[$index]}"\n'
                'done\n'
            )
            node.chmod(0o700)
            env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"}
            for args in (
                ["init", "-q"],
                ["add", "."],
                ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"],
            ):
                subprocess.run(["git", *args], cwd=repo, env=env, check=True)
            candidate = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo,
                                                env=env, text=True).strip()
            activation = root / "activated"
            entry_event = root / "entry-synced"
            for outcome in ("failure", "empty", "wrong-sha", "missing-entry", "entry-failure", "pass"):
                with self.subTest(outcome=outcome):
                    entry_args = [] if outcome == "missing-entry" else [
                        "--sync-entry", "operator", "/private/stage/entry.tar", *["b" * 64] * 5,
                    ]
                    result = subprocess.run(
                        ["/bin/bash", str(guard), "0" * 40 if outcome == "wrong-sha" else candidate,
                         *entry_args, "--", "/bin/sh", "-c",
                         'cat "$ENTRY_EVENT" && cat > "$1"', "sh", str(activation)],
                        env={**env, "GUARD_OUTCOME": outcome, "CANDIDATE": candidate,
                             "ENTRY_EVENT": str(entry_event)}, input="archive\n",
                        capture_output=True, text=True, check=False,
                    )
                    if outcome == "pass":
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(activation.read_text(), "archive\n")
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertFalse(activation.exists())
                        self.assertFalse(entry_event.exists())


if __name__ == "__main__":
    unittest.main()
