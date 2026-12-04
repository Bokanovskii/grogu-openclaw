#!/usr/bin/python3 -I
"""Root-side control for the fixed Grogu personal reader. Not installed by this tree."""

from contextlib import closing, contextmanager
import fcntl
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
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 501 or stat.S_IMODE(info.st_mode) != 0o700:
            return False
        try:
            (admission / "active").lstat()
        except FileNotFoundError:
            pass
        else:
            return False
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind(PORT)
            except OSError:
                return False
        return True

    def launch(self):
        plist = self.directory / "launch.plist"
        if plistlib.loads(trusted_file(plist, 0o644)) != {
            "Label": LABEL, "ProgramArguments": [LAUNCHER],
        }:
            return False
        return self.launchctl("bootstrap", DOMAIN, str(plist)) == 0 and (
            self.launchctl("kickstart", TARGET) == 0
        )

    def stop(self):
        return (self.absent() or self.launchctl("bootout", TARGET) == 0) and self.clear()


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


def observe(directory, manifest, binding, registration, reader, now):
    unavailable = {"status": "unavailable"}
    if not registration or not registration["enabled"] or not reader.current_login():
        return unavailable
    ledger = directory / "settlement.sqlite"
    if not ledger.exists():
        return unavailable if manifest.exists() else {"status": "connected"}
    with closing(sqlite3.connect(f"{ledger.as_uri()}?mode=ro", uri=True)) as db:
        row = db.execute("SELECT binding, phase FROM slot WHERE id=1").fetchone()
    if row is None:
        return unavailable
    bound, phase = row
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
    if len(sys.argv) != 1 or sys.platform != "darwin" or os.geteuid() != 0:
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
