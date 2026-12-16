"""Watch the serving worker without adopting, verifying, or stopping it."""

from contextlib import contextmanager
import grp
import http.client
import os
import pwd
import signal
import threading
import time
from pathlib import Path


INTERVAL_SECONDS = 1
QUALIFICATION_USER = "groguQualification"


def require_isolated_operator():
    uid = os.getuid()
    if uid == 0 or uid != os.geteuid() or pwd.getpwuid(uid).pw_name != QUALIFICATION_USER:
        raise ValueError(f"Run qualification only as the dedicated {QUALIFICATION_USER} account.")
    privileged = {grp.getgrnam(group).gr_gid for group in ("admin", "wheel")}
    groups = {*os.getgroups(), *os.getgrouplist(QUALIFICATION_USER, os.getegid()), os.getegid()}
    if privileged.intersection(groups):
        raise ValueError("The qualification account must not have admin or wheel membership.")


def require_live_health():
    connection = http.client.HTTPConnection("127.0.0.1", 19789, timeout=INTERVAL_SECONDS)
    try:
        connection.request("GET", "/healthz")
        status = connection.getresponse().status
    except (OSError, http.client.HTTPException) as error:
        raise ValueError(f"Live /healthz unavailable ({type(error).__name__}).") from error
    finally:
        connection.close()
    if status != 200:
        raise ValueError(f"Live /healthz returned HTTP {status}.")


def inherited_lease(stage):
    """Keep the native child's scratch protected even if its Python driver exits first."""
    outer = os.environ.get("GROGU_STAGE")
    if not outer:
        return ()
    outer = Path(outer)
    if outer not in stage.parents:
        raise ValueError("The disposable stage must be inside its active scratch lease.")
    lease = (outer / ".grogu-scratch-lease").lstat()
    for entry in os.listdir("/dev/fd"):
        if not entry.isdecimal():
            continue
        fd = int(entry)
        try:
            info = os.fstat(fd)
        except OSError:
            continue
        if os.path.samestat(info, lease):
            return (fd,)
    raise ValueError("The qualification driver did not inherit its active scratch lease.")


@contextmanager
def watch_candidate(candidate):
    """Signal only the subprocess this invocation started; keep the first refusal."""
    stopped = threading.Event()
    failures = []

    def watch():
        next_check = time.monotonic() + INTERVAL_SECONDS
        while not stopped.wait(max(0, next_check - time.monotonic())):
            try:
                require_live_health()
            except ValueError as error:
                failures.append(str(error))
                try:
                    candidate.send_signal(signal.SIGTERM)
                except OSError as signal_error:
                    failures[0] += f" Candidate stop signal failed ({type(signal_error).__name__})."
                return
            next_check += INTERVAL_SECONDS

    monitor = threading.Thread(target=watch, name="qualification-health")
    monitor.start()
    try:
        yield failures
    finally:
        stopped.set()
        monitor.join()
