#!/usr/bin/python3 -I
"""Root-side control for the fixed Grogu personal reader. Not installed by this tree."""

from contextlib import closing, contextmanager
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time


ROOT = Path("/private/var/db/ai.grogu.personal-reader")
LABEL = "ai.grogu.personal-reader"
DOMAIN = "gui/501"
TARGET = f"{DOMAIN}/{LABEL}"
LAUNCHER = f"/Library/PrivilegedHelperTools/{LABEL}"
CALENDAR_APP = "/Library/PrivilegedHelperTools/Grogu Calendar Reader.app"
CALENDAR_BINARY = f"{CALENDAR_APP}/Contents/MacOS/ai.grogu.calendar-reader"
SEAGLASS_BINARY = "/Library/PrivilegedHelperTools/ai.grogu.seaglass-reader/payload/bin/ai.grogu.seaglass-reader"
SERVICE_UID = 501
CALENDAR_STATUS_LABEL = "ai.grogu.calendar-status"
CALENDAR_STATUS_ROOT = Path(f"/private/var/db/{CALENDAR_STATUS_LABEL}")
CALENDAR_STATUS_TARGET = f"{DOMAIN}/{CALENDAR_STATUS_LABEL}"
CALENDAR_STATUS = {
    b"\x00": "notDetermined", b"\x01": "denied", b"\x02": "fullAccess",
    b"\x03": "restricted", b"\x04": "writeOnly",
}
PORT = ("127.0.0.1", 18792)
LEASE_MS = 60_000
INTERVAL_MS = 1_000
LIMIT = 4096
MAX_RECORDED_RUNS = 100_000
ID = re.compile(r"[A-Za-z0-9_-]{1,256}")
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
REGISTRATION = ("profileId", "sessionId", "connectionId", "registrationGeneration")
SCHEDULED = (
    "kind", "profileId", "automationId", "definitionRevision", "connectionId",
    "connectionGeneration", "policyId", "epoch",
)
RUN = ("generation", "runId")
MODES = ("apple-calendar", "seaglass-messages-only")
SEAGLASS_NATIVE_MODE = "seaglass-native-one-shot-v1"
SCHEDULED_CALENDAR_MODE = "apple-calendar-scheduled-v1"


class Refused(ValueError):
    pass


def exact(value, *keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise Refused
    return value


def unique_fields(pairs):
    value = {}
    for key, entry in pairs:
        if key in value:
            raise Refused
        value[key] = entry
    return value


def decode(data, limit):
    if not 0 < len(data) <= limit:
        raise Refused
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique_fields)


def registration_keys(binding):
    return SCHEDULED if binding.get("kind") == "scheduled-calendar" else REGISTRATION


def request(data):
    item = exact(decode(data, LIMIT), "action", "binding")
    action = item["action"]
    if action not in ("status", "admit", "retire"):
        raise Refused
    binding = item["binding"]
    if not isinstance(binding, dict):
        raise Refused
    registration = registration_keys(binding)
    occurrence = (*RUN, "scheduledAtMs") if registration == SCHEDULED else RUN
    exact(binding, *registration, *(occurrence if action != "status" else ()))
    for key, value in binding.items():
        if key in ("definitionRevision", "scheduledAtMs"):
            minimum = 1 if key == "definitionRevision" else 0
            if type(value) is not int or not minimum <= value <= 2**53 - 1:
                raise Refused
        elif not isinstance(value, str) or not (UUID if key in RUN else ID).fullmatch(value):
            raise Refused
    if registration == REGISTRATION and not re.fullmatch(r"[a-f0-9]{64}", binding["sessionId"]):
        raise Refused
    return action, binding


def sync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(file, manifest):
    data = json.dumps(manifest, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(data) > 64 * 1024:
        raise Refused
    fd, temporary = tempfile.mkstemp(prefix=".manifest-", dir=file.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            os.fchmod(stream.fileno(), 0o644)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, file)
        sync_dir(file.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def locked(directory):
    with (directory / "control.lock").open("a+b") as lock:
        deadline = time.monotonic() + 25
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
        yield


class MacReader:
    def __init__(self, directory):
        self.directory = directory

    def current_login(self):
        return pwd.getpwnam("charlieward").pw_uid == 501 and os.stat("/dev/console").st_uid == 501

    def launchctl(self, *args):
        return subprocess.run(
            ("/bin/launchctl", *args), timeout=10, check=False,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            cwd="/", env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
        ).returncode

    def absent(self):
        return self.launchctl("print", TARGET) == 113

    def clear(self):
        if not self.absent():
            return False
        admission = self.directory / "admission"
        info = admission.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != SERVICE_UID or stat.S_IMODE(info.st_mode) != 0o700:
            return False
        try:
            (admission / "active").lstat()
        except FileNotFoundError:
            pass
        else:
            return False
        return self.port_free()

    def port_free(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind(PORT)
            except OSError:
                return False
        return True

    def processes_absent(self):
        result = subprocess.run(
            ("/bin/ps", "-axww", "-o", "command="), timeout=5, check=False,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd="/", env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
        )
        # The launcher execs Node; the calendar and Seaglass providers are separate children.
        readers = (
            LAUNCHER, "/grogu/protected/personal-mcp-service-main.ts", CALENDAR_BINARY, SEAGLASS_BINARY,
        )
        return result.returncode == 0 and not result.stderr and bool(result.stdout.strip()) and not any(
            re.search(re.escape(os.fsencode(command)) + rb"(?=\s|$)", result.stdout)
            for command in readers
        )

    def clear_stale(self, binding):
        if not self.absent() or not self.processes_absent() or not self.port_free():
            return False
        fd = os.open(self.directory / "admission", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if info.st_uid != SERVICE_UID or stat.S_IMODE(info.st_mode) != 0o700:
                return False
            digest = hashlib.sha256(json.dumps(
                [binding[key] for key in ("profileId", "connectionId", "generation")],
                separators=(",", ":"),
            ).encode()).hexdigest()

            def marker(name):
                return os.stat(name, dir_fd=fd, follow_symlinks=False)

            try:
                active = marker("active")
            except FileNotFoundError:
                active = None
            if active is not None:
                try:
                    used = marker(f"used-{digest}")
                except FileNotFoundError:
                    return False
                if not all(
                    stat.S_ISREG(entry.st_mode) and entry.st_uid == SERVICE_UID
                    and stat.S_IMODE(entry.st_mode) == 0o600 and entry.st_nlink == 1 and entry.st_size == 0
                    for entry in (active, used)
                ):
                    return False
                os.unlink("active", dir_fd=fd)
            os.fsync(fd)
            return True
        finally:
            os.close(fd)

    def launch(self):
        plist = self.directory / "launch.plist"
        if plistlib.loads(trusted_file(plist, 0o644)) != {
            "Label": LABEL, "ProgramArguments": [LAUNCHER],
        }:
            return False
        return self.launchctl("bootstrap", DOMAIN, str(plist)) == 0 and (
            self.launchctl("kickstart", TARGET) == 0
        )

    def stop(self, settle_s=5.0):
        if not (self.absent() or self.launchctl("bootout", TARGET) == 0):
            return False
        # bootout returns before the service releases its admission marker and port.
        deadline = time.monotonic() + settle_s
        while not self.clear():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.1)
        return True


def status_launchctl(*args):
    return subprocess.run(
        ("/bin/launchctl", *args), timeout=5, check=False,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        cwd="/", env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
    )


def verify_status_peer(connection, pid):
    if connection.getsockopt(0, 2) != pid:  # Darwin SOL_LOCAL, LOCAL_PEERPID
        raise Refused
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    uid, gid = ctypes.c_uint(), ctypes.c_uint()
    if libc.getpeereid(connection.fileno(), ctypes.byref(uid), ctypes.byref(gid)) != 0 or uid.value != 501:
        raise Refused
    libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
    path = ctypes.create_string_buffer(4096)
    if libproc.proc_pidpath(pid, path, len(path)) <= 0 or path.value != os.fsencode(CALENDAR_BINARY):
        raise Refused


def status_job(plist):
    job = status_launchctl("print", CALENDAR_STATUS_TARGET)
    if job.returncode == 113:
        return None
    if job.returncode != 0 or re.findall(rb"^\s*path = ([^\n]+)$", job.stdout, re.MULTILINE) != [
        os.fsencode(plist),
    ]:
        raise Refused
    return job.stdout


def status_job_pids(job):
    return re.findall(rb"^\s*pid = ([1-9][0-9]*)\s*$", job, re.MULTILINE)


def retire_calendar_status(plist, pid):
    job = status_job(plist)
    if job is not None:
        if status_job_pids(job) not in ([], [str(pid).encode("ascii")]):
            raise Refused
        if status_launchctl("bootout", CALENDAR_STATUS_TARGET).returncode:
            raise Refused
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if status_job(plist) is None:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
        time.sleep(0.05)
    raise Refused


def check_status_ancestry(directory):
    for parent in directory.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise Refused


def calendar_authorization_status(directory, current_login):
    if not current_login() or status_launchctl("print", CALENDAR_STATUS_TARGET).returncode != 113:
        raise Refused
    # A lost launch receipt or unconfirmed retirement leaves the namespace fenced.
    directory.mkdir(mode=0o700)
    plist = directory / "launch.plist"
    result = directory / "result"
    receipt = directory / "pid"
    settled = True
    try:
        plist.write_bytes(plistlib.dumps({
            "Label": CALENDAR_STATUS_LABEL,
            "ProgramArguments": [LAUNCHER, "--calendar-authorization-status"],
        }))
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(result))
            result.chmod(0o622)
            listener.listen(1)
            listener.settimeout(10)
            directory.chmod(0o711)
            if not current_login():
                raise Refused
            settled = False
            if status_launchctl("bootstrap", DOMAIN, str(plist)).returncode != 0:
                raise Refused
            started = status_launchctl("kickstart", "-p", CALENDAR_STATUS_TARGET)
            if started.returncode != 0 or not re.fullmatch(rb"[1-9][0-9]{0,8}", started.stdout.strip()):
                raise Refused
            pid = int(started.stdout)
            if pid <= 1:
                raise Refused
            connection = None
            try:
                receipt.write_text(f"{pid}\n", encoding="ascii")
                connection, _ = listener.accept()
                connection.settimeout(5)
                output = connection.recv(2)
                verify_status_peer(connection, pid)
                job = status_job(plist)
                if not job or status_job_pids(job) != [str(pid).encode("ascii")] or (
                    output not in CALENDAR_STATUS or not current_login()
                ):
                    raise Refused
            finally:
                try:
                    retire_calendar_status(plist, pid)
                    settled = True
                finally:
                    if connection is not None:
                        connection.close()
    finally:
        if settled:
            for path in (result, plist, receipt):
                path.unlink(missing_ok=True)
            directory.rmdir()
    return CALENDAR_STATUS[output]


def registered(config, binding):
    if registration_keys(binding) == SCHEDULED:
        registration = config.get("scheduledCalendar")
        if registration and all(binding[key] == registration[key] for key in SCHEDULED):
            return registration
        return None
    for registration in config["connectors"]:
        expected = {
            "profileId": config["profileId"], "sessionId": config["sessionId"],
            "connectionId": registration["connectionId"],
            "registrationGeneration": registration["registrationGeneration"],
        }
        if all(binding[key] == expected[key] for key in REGISTRATION):
            return registration
    return None


def remember_run(db, run, generation):
    if db.execute(
        "SELECT 1 FROM used WHERE run=? OR generation=?", (run, generation)
    ).fetchone():
        return False
    if db.execute("SELECT count(*) FROM used").fetchone()[0] >= MAX_RECORDED_RUNS:
        raise Refused
    db.execute("INSERT INTO used VALUES (?, ?)", (run, generation))
    return True


def recorded_scheduled(db, binding):
    return db.execute(
        "SELECT scheduled.binding FROM used JOIN scheduled USING (run) "
        "WHERE used.run=? OR used.generation=?", (binding["runId"], binding["generation"]),
    ).fetchall()


def reserve_run(db, binding, encoded):
    if not remember_run(db, binding["runId"], binding["generation"]):
        return False
    if registration_keys(binding) == SCHEDULED:
        db.execute("INSERT INTO scheduled VALUES (?, ?)", (binding["runId"], encoded))
    return True


def recover_uncertain(db, directory, manifest, bound, reader, now):
    if bound is None:
        return False
    binding = json.loads(bound)
    if not db.execute(
        "SELECT 1 FROM used WHERE run=? AND generation=?", (binding["runId"], binding["generation"])
    ).fetchone():
        return False
    try:
        published = decode(trusted_file(manifest, 0o644), 64 * 1024)
    except FileNotFoundError:
        return False
    if (
        published["binding"] != {
            key: binding[key] for key in ("profileId", "connectionId", "generation", "runId")
        }
        or published["admissionDir"] != str(directory / "admission")
        or type(published["expiresAtMs"]) is not int
        or not 0 < published["expiresAtMs"] <= now()
        or not reader.clear_stale(binding)
    ):
        return False
    manifest.unlink()
    sync_dir(directory)
    db.execute("UPDATE slot SET binding=NULL, phase='idle' WHERE id=1")
    db.commit()
    return True


def observe(directory, manifest, binding, registration, reader, now):
    unavailable = {"status": "unavailable"}
    if not registration or not registration["enabled"] or not reader.current_login():
        return unavailable
    ledger = directory / "settlement.sqlite"
    if not ledger.exists():
        return unavailable if manifest.exists() else {"status": "connected"}
    with closing(sqlite3.connect(f"{ledger.as_uri()}?mode=rw", uri=True)) as db:
        row = db.execute("SELECT binding, phase FROM slot WHERE id=1").fetchone()
        if row is None:
            return unavailable
        bound, phase = row
        if phase == "uncertain":
            db.execute("PRAGMA synchronous=FULL")
            return {"status": "connected"} if recover_uncertain(
                db, directory, manifest, bound, reader, now,
            ) else unavailable
    if phase == "idle" and not manifest.exists():
        return {"status": "connected"}
    if phase == "settle" and bound is not None:
        launch = json.loads(bound)
        if all(launch.get(key) == value for key, value in binding.items()):
            published = decode(trusted_file(manifest, 0o644), 64 * 1024)
            if published["expiresAtMs"] > now():
                return {"status": "connected"}
    return unavailable


def control(data, directory, caller, reader, now=lambda: int(time.time() * 1000)):
    action, binding = request(data)
    manifest = directory / "manifest.json"
    with locked(directory):
        config = load_config(directory)
        if not caller(config):
            return {"status": "unavailable"}
        registration = registered(config, binding)
        # A fixed Messages registration cannot fall back to the legacy MCP provider.
        if action != "retire" and registration and registration["provider"]["mode"] == MODES[1]:
            return {"status": "unavailable"}
        if action == "status":
            return observe(directory, manifest, binding, registration, reader, now)
        with closing(sqlite3.connect(directory / "settlement.sqlite", isolation_level="IMMEDIATE")) as db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute(
                "CREATE TABLE IF NOT EXISTS used (run TEXT PRIMARY KEY, generation TEXT UNIQUE NOT NULL)"
            )
            # Keep the legacy fence and add exact identities without rewriting old records.
            db.execute(
                "CREATE TABLE IF NOT EXISTS scheduled (run TEXT PRIMARY KEY, binding TEXT NOT NULL)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS slot (id INTEGER PRIMARY KEY CHECK(id=1), "
                "binding TEXT, phase TEXT NOT NULL, next_admit INTEGER NOT NULL)"
            )
            db.execute("INSERT OR IGNORE INTO slot VALUES (1, NULL, 'idle', 0)")
            db.commit()
            bound, phase, next_admit = db.execute(
                "SELECT binding, phase, next_admit FROM slot WHERE id=1"
            ).fetchone()
            encoded = json.dumps(binding, sort_keys=True, separators=(",", ":"))
            if phase == "uncertain" and recover_uncertain(db, directory, manifest, bound, reader, now):
                if action == "retire" and encoded == bound:
                    return {"status": "retired", "binding": binding}
                bound, phase = None, "idle"
            if action == "retire":
                if encoded != bound:
                    # Retirement can arrive before admit, or after a prior successful retirement.
                    scheduled = recorded_scheduled(db, binding)
                    if scheduled:
                        if scheduled != [(encoded,)]:
                            return {"status": "unavailable"}
                        return {"status": "retired", "binding": binding}
                    if not registration:
                        return {"status": "unavailable"}
                    if not reserve_run(db, binding, encoded) and registration_keys(binding) == SCHEDULED:
                        return {"status": "unavailable"}
                    db.commit()
                    return {"status": "retired", "binding": binding}
                if phase not in ("reserved", "settle"):
                    return {"status": "unavailable"}
                db.execute("UPDATE slot SET phase='uncertain' WHERE id=1")
                db.commit()
                if phase == "settle" and not reader.stop():
                    return {"status": "unavailable"}
                manifest.unlink(missing_ok=True)
                sync_dir(directory)
                db.execute("UPDATE slot SET binding=NULL, phase='idle' WHERE id=1")
                db.commit()
                return {"status": "retired", "binding": binding}
            if (
                not registration or not registration["enabled"]
                or phase != "idle" or manifest.exists() or now() < next_admit
                or not reader.current_login() or not reader.clear()
                or not reserve_run(db, binding, encoded)
            ):
                return {"status": "unavailable"}
            db.execute(
                "UPDATE slot SET binding=?, phase='reserved', next_admit=? WHERE id=1",
                (encoded, now() + INTERVAL_MS),
            )
            db.commit()
            publish(manifest, {
                "serviceUid": 501, "runtimeUid": config["runtimeUid"],
                "binding": {key: binding[key] for key in ("profileId", "connectionId", "generation", "runId")},
                "expiresAtMs": now() + LEASE_MS, "admissionDir": str(directory / "admission"),
                "port": PORT[1], "tls": config["readerTls"], "provider": registration["provider"],
            })
            if not reader.current_login():
                return {"status": "unavailable"}
            # A crash or hung native call here must not let retirement race a queued launch.
            db.execute("UPDATE slot SET phase='uncertain' WHERE id=1")
            db.commit()
            if not reader.launch():
                return {"status": "unavailable"}
            db.execute("UPDATE slot SET phase='settle' WHERE id=1")
            db.commit()
            if not reader.current_login():
                return {"status": "unavailable"}
            return {"status": "launched", "binding": binding}


def trusted_file(path, mode):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != mode
        ):
            raise Refused
        data = stream.read(64 * 1024 + 1)
        if len(data) > 64 * 1024:
            raise Refused
        return data


def load_config(directory):
    raw = decode(trusted_file(directory / "host.json", 0o600), 64 * 1024)
    config = exact(
        raw,
        "profileId", "sessionId", "runtimeUid", "readerTls", "connectors",
        *(("scheduledCalendar",) if isinstance(raw, dict) and "scheduledCalendar" in raw else ()),
    )
    if type(config["runtimeUid"]) is not int or not 1 <= config["runtimeUid"] <= 0xFFFFFFFF or (
        config["runtimeUid"] == 501
    ):
        raise Refused
    tls = exact(config["readerTls"], "ca", "cert", "key")
    if not all(isinstance(value, str) and Path(value).is_absolute() for value in tls.values()):
        raise Refused
    connectors = config["connectors"]
    if not isinstance(connectors, list) or len(connectors) not in (1, 2):
        raise Refused
    for connector in connectors:
        exact(connector, "connectionId", "registrationGeneration", "enabled", "provider")
        if type(connector["enabled"]) is not bool:
            raise Refused
        request(json.dumps({"action": "status", "binding": {
            "profileId": config["profileId"], "sessionId": config["sessionId"],
            "connectionId": connector["connectionId"],
            "registrationGeneration": connector["registrationGeneration"],
        }}).encode("utf-8"))
    if len(connectors) == 2 and connectors[0]["connectionId"] == connectors[1]["connectionId"]:
        raise Refused
    for connector, mode in zip(connectors, MODES):
        if mode == MODES[1] and isinstance(connector["provider"], dict) and (
            connector["provider"].get("mode") == SEAGLASS_NATIVE_MODE
        ):
            provider = exact(connector["provider"], "mode", "stateDir")
            if not isinstance(provider["stateDir"], str) or not Path(provider["stateDir"]).is_absolute():
                raise Refused
            continue
        scope = "selectedCalendarIds" if mode == MODES[0] else "chatDbSource"
        provider = exact(connector["provider"], "mode", "command", "stateDir", "env", scope)
        if provider["mode"] != mode:
            raise Refused
    if "scheduledCalendar" in config:
        scheduled = exact(config["scheduledCalendar"], *SCHEDULED, "enabled", "provider")
        if (
            scheduled["kind"] != "scheduled-calendar" or scheduled["profileId"] != config["profileId"]
            or type(scheduled["enabled"]) is not bool
        ):
            raise Refused
        request(json.dumps({
            "action": "status", "binding": {key: scheduled[key] for key in SCHEDULED},
        }).encode("utf-8"))
        provider = exact(
            scheduled["provider"], "mode", "command", "stateDir", "env", "selectedCalendarIds",
        )
        if provider["mode"] not in (MODES[0], SCHEDULED_CALENDAR_MODE) or provider["env"] != {}:
            raise Refused
    return config


def main():
    if sys.platform != "darwin" or os.getuid() != 0 or os.geteuid() != 0:
        return 64
    if sys.argv[1:] == ["--release-calendar-authorization-status"]:
        # The release helper authenticates the operator and holds this directory.
        # The ordinary no-arguments sudo rule cannot reach this branch.
        lock = Path("/private/var/run/ai.grogu.protected.release")
        try:
            lock_info = lock.lstat()
            if not stat.S_ISDIR(lock_info.st_mode) or lock_info.st_uid != 0 or stat.S_IMODE(lock_info.st_mode) != 0o700:
                raise Refused
            check_status_ancestry(CALENDAR_STATUS_ROOT)
            os.umask(0o077)
            status = calendar_authorization_status(CALENDAR_STATUS_ROOT, MacReader(ROOT).current_login)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            print("Calendar authorization status refused.", file=sys.stderr)
            return 74
        print(status)
        return 0
    if len(sys.argv) != 1:
        return 64
    try:
        for directory in (ROOT, *ROOT.parents):
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise Refused
            if directory == ROOT and stat.S_IMODE(info.st_mode) != 0o700:
                raise Refused
        uid = pwd.getpwnam("groguProtected").pw_uid
        if uid == 0 or os.environ.get("SUDO_UID") != str(uid):
            raise Refused
        os.umask(0o077)
        signal.alarm(5)
        data = sys.stdin.buffer.read(LIMIT + 1)
        signal.alarm(0)
        result = control(
            data, ROOT, lambda config: config["runtimeUid"] == uid, MacReader(ROOT),
        )
    except (OSError, ValueError, KeyError, RecursionError, sqlite3.Error, subprocess.SubprocessError):
        result = {"status": "unavailable"}
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
