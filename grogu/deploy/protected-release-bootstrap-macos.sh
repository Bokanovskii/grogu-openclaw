#!/bin/bash
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

# Native entry changes use this owner even when called from backend preflight.
[ "$(uname -s):$(uname -m)" = Darwin:arm64 ] && [ "$(id -u)" -eq 0 ] || exit 77
upgrade=0
legacy=0
sync=0
if [ "${1-}" = --upgrade-entry ] || [ "${1-}" = --sync-entry ]; then
  if [ "$1" = --sync-entry ]; then sync=1; fi
  upgrade=1
  shift
elif [ "${1-}" = --install-legacy-recovery ]; then
  upgrade=1
  legacy=1
  shift
fi
if { [ "$upgrade" -eq 0 ] && [ "$#" -ne 3 ]; } ||
  { [ "$upgrade" -eq 1 ] && [ "$#" -ne 8 ]; }; then
  echo "Usage: sudo /bin/bash $0 OPERATOR /absolute/private/entry.tar SHA256" >&2
  echo "Upgrade: sudo /bin/bash $0 --upgrade-entry OPERATOR ARCHIVE SHA256 SOURCE_COMMIT OLD_ENTRY_SHA256 OLD_RELEASE_SHA256 ENTRY_SHA256 RELEASE_SHA256" >&2
  echo "Legacy recovery installation uses --install-legacy-recovery with the same pins and unchanged entry.mjs." >&2
  exit 64
fi
operator="$1"
archive="$2"
sha256="$3"
[[ "$operator" =~ ^[A-Za-z][A-Za-z0-9_]{0,30}$ ]] &&
  [[ "$archive" = /* ]] && [[ "$sha256" =~ ^[a-f0-9]{64}$ ]] || exit 64
home=/Users/groguProtected
helpers=/Library/PrivilegedHelperTools
label=ai.grogu.protected
service_uid="$(id -u groguProtected)"
operator_uid="$(id -u "$operator")"
for directory in "$helpers" /Library/LaunchDaemons /private/etc/sudoers.d; do
  [ -d "$directory" ] && [ ! -L "$directory" ] &&
    [ "$(stat -f '%u:%g:%Lp' "$directory")" = 0:0:755 ] || exit 77
done
for target in runtime control maintain; do
  installed="$helpers/$label-$target"
  [ -f "$installed" ] && [ ! -L "$installed" ] &&
    [ "$(stat -f '%u:%g:%Lp:%l' "$installed")" = 0:0:755:1 ] || exit 77
done
[ -d "$home" ] && [ ! -L "$home" ] || exit 77
home_custody="$(stat -f '%u:%g:%Lp' "$home")"
if [[ ! "$home_custody" =~ ^$service_uid:[0-9]+:700$ ]]; then
  # Entry upgrades also run after the worker installer grants search-only access.
  [ "$upgrade" -eq 1 ] && [[ "$home_custody" =~ ^$service_uid:(4[0-9][0-9]):710$ ]] || exit 77
  member_files_gid="${BASH_REMATCH[1]}"
  [ "$(dscl . -read /Groups/groguMemberFiles PrimaryGroupID)" = "PrimaryGroupID: $member_files_gid" ] || exit 77
fi
[ ! -L "$archive" ] &&
  [ "$(stat -f '%u:%Lp:%l' "$archive")" = "$operator_uid:600:1" ] || exit 77
printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c - >/dev/null
if [ "$upgrade" -eq 0 ]; then
for file in "$helpers/$label-release" "$helpers/$label-entry" \
  "/Library/LaunchDaemons/$label.entry.plist" "/private/etc/sudoers.d/ai-grogu-protected-release" \
  "$home/entry" "$home/client" "$home/releases" "$helpers/.$label.entry-upgrade"; do
  [ ! -e "$file" ] && [ ! -L "$file" ] || {
    echo "An existing prepared-release installation requires its owner. Nothing was replaced." >&2
    exit 73
  }
done
printf '%s  %s\n' \
  3fd1221c1f7fc79877e8edb602ad15866fe3bbd997093a13c72b8668d7815c4c "$helpers/$label-runtime" \
  e7fb8b2488a24103b534852cca40ae36e9cec70349cc48e6f734bc8bc1491410 "$helpers/$label-maintain" |
  shasum -a 256 -c - >/dev/null
fi
control_digest="$(shasum -a 256 "$helpers/$label-control" | cut -d ' ' -f 1)"
case "$control_digest" in
  d548f30ff825394a3beb467c5dbb22b9efbca9e0a4d542bfe71318fbaf069f9b|59ef7e38f8f27cef3d639a5fd0b40d22b84cac878148cedfc675532f49bb78c9) ;;
  *) echo "Installed control differs from the reviewed predecessors." >&2; exit 65 ;;
esac
lock="/var/run/$label.release"
mkdir "$lock" || { echo "Another release owns the deployment lock." >&2; exit 75; }
if [ "$upgrade" -eq 1 ]; then
  stage="$helpers/.$label.entry-upgrade"
  mkdir -m 755 "$stage" || {
    rmdir "$lock"
    echo "An unsettled entry upgrade requires its owner. Nothing was replaced." >&2
    exit 73
  }
else
  stage="$(mktemp -d "$helpers/.grogu-release-adoption.XXXXXX")"
fi
entry_pid=
entry_interrupted=0
cleanup() {
  if [ "$upgrade" -eq 1 ]; then
    if [ "$entry_interrupted" -eq 1 ] || [ -d "$stage" ]; then
      echo "Entry upgrade is unsettled. Retaining its deployment lock and complete bundles for the native owner." >&2
    else
      /bin/rmdir "$lock"
    fi
    return
  fi
  /bin/rm -f "$stage/entry.tar" "$stage/release" "$stage/entry" "$stage/runtime" "$stage/maintain" "$stage/entry.plist" "$stage/sudoers"
  /bin/rmdir "$stage"
  /bin/rmdir "$lock"
}
interrupt_entry() {
  entry_interrupted=1
  trap '' INT TERM
  # Waiting on a background transaction admits the owner's trap immediately.
  # Capture the sole job too if interruption preceded the $! assignment.
  if [ -z "$entry_pid" ]; then entry_pid="$(jobs -pr)"; fi
  if [ -n "$entry_pid" ]; then
    if ! /bin/kill -TERM "$entry_pid" 2>/dev/null; then
      echo "Entry transaction signal failed or it already ended; native ownership remains retained." >&2
    fi
    wait "$entry_pid" || :
  fi
  echo "Native entry change interrupted; inspect its owner before settling staging or locks." >&2
  exit "$1"
}
trap cleanup EXIT
if [ "$upgrade" -eq 1 ]; then
  trap 'interrupt_entry 130' INT
  trap 'interrupt_entry 143' TERM
fi
install -o root -g wheel -m 600 "$archive" "$stage/entry.tar"
printf '%s  %s\n' "$sha256" "$stage/entry.tar" | shasum -a 256 -c - >/dev/null
if [ "$upgrade" -eq 0 ]; then
/usr/bin/python3 -I -S - "$stage/entry.tar" <<'PY'
import sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    entries = archive.getmembers()
    if {entry.name for entry in entries} != {"entry.mjs", "release.mjs"} or len(entries) != 2:
        raise SystemExit("Entry artifact must contain exactly entry.mjs and release.mjs.")
    if any(not entry.isfile() or entry.size > 64 * 1024 * 1024 for entry in entries):
        raise SystemExit("Entry artifact requires bounded regular files, without links.")
PY
fi
cat > "$stage/entry" <<'SCRIPT'
#!/bin/sh
set -eu
umask 077
[ "$(id -un)" = groguProtected ] || exit 77
HOME=/Users/groguProtected
exec >> "$HOME/state/logs/entry.stdout.log" 2>> "$HOME/state/logs/entry.stderr.log"
exec /usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin \
  "$HOME/runtime/node/bin/node" "$HOME/entry/entry.mjs" "$HOME/config/protected.json" "$HOME/client"
SCRIPT
cat > "$stage/release" <<'SCRIPT'
#!/bin/sh
set -eu
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
[ "$(id -u)" -eq 0 ] || exit 77
HOME=/Users/groguProtected
HELPERS=/Library/PrivilegedHelperTools
LABEL=ai.grogu.protected
prepared() {
  /usr/bin/sudo -n -u groguProtected /usr/bin/env -i HOME="$HOME" PATH="$PATH" \
    "$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" "$@"
}
start_runtime_stamp() {
  /usr/bin/env -i /usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC_RAW \
    -e 'printf STDERR "protected.release-timing runtime-start %s %.0f\n", $ARGV[0], clock_gettime(CLOCK_MONOTONIC_RAW) * 1e9' "$1" || :
}
start_runtime() {
  start_runtime_stamp start
  start_status=0
  "$HELPERS/$LABEL-control" start runtime || start_status=$?
  start_runtime_stamp end
  return "$start_status"
}
lock="/var/run/$LABEL.release"
mkdir "$lock" || { echo "Another release owns deployment. Inspect its owner before recovery." >&2; exit 75; }
retain_lock=0
trap 'if [ "$retain_lock" -eq 1 ]; then echo "Release ownership retained at $lock. Keep maintenance and inspect the deployment before another action." >&2; else rmdir "$lock"; fi' EXIT
trap 'retain_lock=1; echo "Release interrupted. Inspect active preparation before recovering its lock." >&2; exit 130' INT
trap 'retain_lock=1; echo "Release interrupted. Inspect active preparation before recovering its lock." >&2; exit 143' TERM
[ ! -e "$HELPERS/.$LABEL.entry-upgrade" ] && [ ! -L "$HELPERS/.$LABEL.entry-upgrade" ] || {
  echo "An unsettled entry upgrade requires its native deployment owner." >&2
  exit 73
}
case "${1-}" in
  calendar-authorization-status)
    [ "$#" -eq 1 ] || exit 64
    controller="$HELPERS/ai.grogu.personal-reader-control"
    [ -f "$controller" ] && [ ! -L "$controller" ] &&
      [ "$(stat -f '%u:%g:%Lp:%l' "$controller")" = 0:0:755:1 ] || exit 77
    for path in / /Library "$HELPERS"; do
      [ -d "$path" ] && [ ! -L "$path" ] &&
        [ "$(stat -f '%u:%Lp' "$path")" = 0:755 ] || exit 77
    done
    for path in / /Library "$HELPERS" "$controller"; do
      metadata="$(/bin/ls -lde "$path")" || exit 77
      case "$metadata" in *'
'*) exit 77 ;; esac
    done
    retain_lock=1
    status=0
    /usr/bin/env -i PATH="$PATH" /usr/bin/python3 -I -S -B "$controller" \
      --release-calendar-authorization-status </dev/null || status=$?
    probe=/private/var/db/ai.grogu.calendar-status
    if [ ! -e "$probe" ] && [ ! -L "$probe" ]; then retain_lock=0; fi
    exit "$status"
    ;;
  seaglass-dry)
    [ "$#" -eq 1 ] || exit 64
    dry="$HELPERS/ai.grogu.seaglass-dry.py"
    [ -f "$dry" ] && [ ! -L "$dry" ] &&
      [ "$(stat -f '%u:%g:%Lp:%l' "$dry")" = 0:0:644:1 ] || exit 77
    /usr/bin/env -i PATH="$PATH" /usr/bin/python3 -I -S -B "$dry" </dev/null
    ;;
  legacy1668-forward)
    [ "$#" -eq 3 ] || exit 64
    legacy_source=d6b90d448c914861125d3600006fbe70e2fbd7be
    legacy_archive=ab49f8d9584fc2ccc122ee30cada90a20a9f05f2a844b6bfb65b9e19327509ac
    legacy_previous=8c46fa454c7003ff60a83457e7604b5ec843f0bf
    runtime=0
    "$HELPERS/$LABEL-control" status runtime >/dev/null 2>&1 || runtime=$?
    [ "$runtime" -eq 113 ] || {
      echo "Legacy forward recovery requires confirmed absent runtime (113)." >&2; exit 75;
    }
    prepared legacy-check "$legacy_source" "$legacy_archive" "$legacy_previous"
    # From the first quarantine move onward, failure retains exclusive custody, not a retry grant.
    retain_lock=1
    prepared legacy-forward "$legacy_source" "$legacy_archive" "$legacy_previous" "$2" "$3"
    start_runtime
    prepared ready
    retain_lock=0
    ;;
  frontend|backend)
    [ "$#" -eq 3 ] || exit 64
    kind="$1"
    if [ "$kind" = frontend ]; then
      prepared prepare frontend "$2" "$3"
      exit 0
    fi
    prepared prepare-checked backend "$2" "$3"
    prepared begin
    "$HELPERS/$LABEL-control" stop runtime
    if ! prepared activate; then
      echo "Candidate activation failed. Checking the unchanged installed runtime." >&2
      start_runtime
      prepared ready
      exit 1
    fi
    if ! start_runtime || ! prepared ready; then
      echo "Candidate readiness failed. Recovering only a certified compatible predecessor." >&2
      if "$HELPERS/$LABEL-control" status runtime >/dev/null 2>&1; then
        "$HELPERS/$LABEL-control" stop runtime
      fi
      prepared recover
      start_runtime
      prepared ready
      echo "Deployment failed. The compatible previous release recovered." >&2
      exit 1
    fi
    ;;
  recover)
    [ "$#" -eq 1 ] || exit 64
    if "$HELPERS/$LABEL-control" status runtime >/dev/null 2>&1; then
      "$HELPERS/$LABEL-control" stop runtime
    fi
    prepared recover
    start_runtime
    prepared ready
    ;;
  resume)
    [ "$#" -eq 3 ] || exit 64
    runtime=0
    "$HELPERS/$LABEL-control" status runtime >/dev/null 2>&1 || runtime=$?
    case "$runtime" in
      0) prepared resume-settle "$2" "$3" ;;
      113)
        prepared resume-check "$2" "$3"
        start_runtime
        prepared resume "$2" "$3"
        ;;
      *)
        echo "Runtime control status is unknown. Maintenance and the record remain." >&2
        exit 75
        ;;
    esac
    ;;
  ready)
    [ "$#" -eq 1 ] || exit 64
    for artifact in "$HOME/releases/candidate" "$HOME/releases/candidate.tar" "$HOME/releases/preflight-home"; do
      [ ! -e "$artifact" ] && [ ! -L "$artifact" ] || {
        echo "An unsettled candidate requires its deployment owner. Maintenance remains active." >&2
        exit 73
      }
    done
    "$HELPERS/$LABEL-control" status runtime >/dev/null
    prepared ready
    ;;
  *) exit 64 ;;
esac
SCRIPT
if [ "$upgrade" -eq 1 ]; then
  /bin/sh -n "$stage/release"
  /usr/bin/python3 -I -S - "$@" "$legacy" "$sync" <<'ENTRY_UPGRADE' &
import ctypes
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import time

home = Path("/Users/groguProtected")
helpers = Path("/Library/PrivilegedHelperTools")
label = "ai.grogu.protected"
stage = helpers / f".{label}.entry-upgrade"
installed = home / "entry"
candidate = stage / "candidate"
operator, archive, transport, source, old_entry, old_release, new_entry, new_release, legacy, sync = sys.argv[1:]
legacy = legacy == "1"
old = {"entry.mjs": old_entry, "release.mjs": old_release}
new = {"entry.mjs": new_entry, "release.mjs": new_release}
changed = False
native_started = False
stopped = False

def digest(file):
    metadata = file.lstat()
    if (
        not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1
        or metadata.st_mode & 0o022 or metadata.st_size > 129 * 1024 * 1024
    ):
        raise ValueError("Entry upgrade requires regular, single-link, non-writable artifacts.")
    return hashlib.sha256(file.read_bytes()).hexdigest()

def pair(directory, expected):
    if not stat.S_ISDIR(directory.lstat().st_mode):
        raise ValueError("Entry bundle must be a real directory.")
    names = {item.name for item in directory.iterdir()}
    if names != set(expected):
        raise ValueError("Entry bundle is incomplete or contains unexpected artifacts.")
    for name, sha in expected.items():
        if digest(directory / name) != sha:
            raise ValueError("Entry module differs from the reviewed digest.")

def run(arguments, check=True):
    return subprocess.run(arguments, check=check, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"})

def prepared(action):
    run([
        "/usr/bin/sudo", "-n", "-u", "groguProtected", "/usr/bin/env", "-i",
        f"HOME={home}", "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
        str(home / "runtime/node/bin/node"), str(installed / "release.mjs"), action,
    ])

def legacy_check(module):
    status = run([str(helpers / f"{label}-control"), "status", "runtime"], check=False).returncode
    if status != 113:
        raise ValueError("Legacy recovery requires confirmed absent runtime (113).")
    run([
        "/usr/bin/sudo", "-n", "-u", "groguProtected", "/usr/bin/env", "-i",
        f"HOME={home}", "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
        str(home / "runtime/node/bin/node"), str(module), "legacy-check",
        "d6b90d448c914861125d3600006fbe70e2fbd7be",
        "ab49f8d9584fc2ccc122ee30cada90a20a9f05f2a844b6bfb65b9e19327509ac",
        "8c46fa454c7003ff60a83457e7604b5ec843f0bf",
    ])

def entry_loaded():
    return run(["/bin/launchctl", "print", f"system/{label}.entry"], check=False).returncode == 0

def stop_entry():
    run(["/bin/launchctl", "bootout", f"system/{label}.entry"])
    deadline = time.monotonic() + 30
    while entry_loaded():
        if time.monotonic() >= deadline:
            raise RuntimeError("Entry did not unload within 30 seconds. Keep its deployment lock.")
        time.sleep(1)

def start_entry():
    run(["/bin/launchctl", "bootstrap", "system", f"/Library/LaunchDaemons/{label}.entry.plist"])

def exchange():
    # Darwin exchanges whole directories atomically: the installed path is never a mixed pair.
    swap = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).renameatx_np
    swap.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    swap.restype = ctypes.c_int
    if swap(-2, os.fsencode(installed), -2, os.fsencode(candidate), 2) != 0:
        raise OSError(ctypes.get_errno(), "Atomic entry bundle exchange failed.")

def publish_release_wrapper():
    wrapper = stage / "release"
    wrapper.chmod(0o755)
    os.chown(wrapper, 0, 0)
    os.replace(wrapper, helpers / f"{label}-release")

try:
    if not re.fullmatch("[a-f0-9]{40}", source) or any(
        not re.fullmatch("[a-f0-9]{64}", sha) for sha in [transport, *old.values(), *new.values()]
    ):
        raise ValueError("Select the full reviewed source and exact SHA256 digests.")
    if digest(stage / "entry.tar") != transport:
        raise ValueError("Entry transport digest differs.")
    pair(installed, old)
    if legacy and old_entry != new_entry:
        raise ValueError("Legacy recovery must preserve the exact installed entry module.")
    for name in ("entry", "release"):
        helper = helpers / f"{label}-{name}"
        metadata = helper.lstat()
        if (metadata.st_uid, metadata.st_gid, stat.S_IMODE(metadata.st_mode)) != (0, 0, 0o755):
            raise ValueError("Installed entry helpers differ from native ownership.")
        actual = digest(helper)
        expected = digest(stage / name)
        if legacy and name == "release" and actual != "101e8c8dc3bb1b5cba16d38cc597637859ef6f8f247952168e0f5225b693e902":
            raise ValueError("Legacy recovery requires the exact installed 1668 release helper.")
        if actual != expected and not (
            name == "release"
            and actual in {
                "e8607386dbc7baeeb16bd569d12fce1a88bafaed9092fef71bdf77e3b0410696",
                "bbed3ff1e38662a7f6200b544f8c85ef3b494df179acce5cffcbef7d061cdc1c",
                "101e8c8dc3bb1b5cba16d38cc597637859ef6f8f247952168e0f5225b693e902",
                "88a9b6562a37799a5a158d7dc66a5a6439c3f8e29945def3f01e3c617864560d",
                "dddec3a0c4e39f7fc359bc7ef6f639eccc35fa9c0a63c37a3ffd77d96597016e",  # Pre-timing publisher.
                "785fd783990dd0970d05383ea02cf027eaddb60b43fa12c5970b762381492be5",  # Pre-entry-pin publisher.
            }
        ):
            raise ValueError("Installed entry helpers differ from reviewed predecessors.")
    plist = Path(f"/Library/LaunchDaemons/{label}.entry.plist")
    metadata = plist.lstat()
    digest(plist)
    if (metadata.st_uid, metadata.st_gid, stat.S_IMODE(metadata.st_mode)) != (0, 0, 0o644):
        raise ValueError("Entry launch definition differs from native ownership.")
    entry_definition = {
        "Label": f"{label}.entry", "UserName": "groguProtected", "GroupName": "groguProtected",
        "WorkingDirectory": str(installed),
        "ProgramArguments": ["/usr/bin/env", "-i", f"HOME={home}", str(helpers / f"{label}-entry")],
        "RunAtLoad": True, "KeepAlive": True, "ProcessType": "Interactive",
        "ThrottleInterval": 30, "ExitTimeOut": 120,
    }
    if plistlib.loads(plist.read_bytes()) not in (
        entry_definition, {**entry_definition, "ProcessType": "Background"}
    ):
        raise ValueError("Entry launch definition differs from the reviewed entry boundary.")
    if not legacy:
        for name in ("candidate", "candidate.tar", "preflight-home"):
            file = home / "releases" / name
            if file.exists() or file.is_symlink():
                raise ValueError("A backend candidate requires its deployment owner before entry upgrade.")
    generation = home / "releases/generation.json"
    if generation.exists() or generation.is_symlink():
        raise ValueError("A recorded backend generation requires its deployment owner before entry upgrade.")
    with tarfile.open(stage / "entry.tar", "r:") as bundle:
        entries = []
        for item in bundle:
            entries.append(item)
            if len(entries) > 2:
                raise ValueError("Entry artifact must contain exactly entry.mjs and release.mjs.")
        if len(entries) != 2 or {item.name for item in entries} != set(new):
            raise ValueError("Entry artifact must contain exactly entry.mjs and release.mjs.")
        contents = {}
        for item in entries:
            if not item.isfile() or not 0 < item.size <= 64 * 1024 * 1024:
                raise ValueError("Entry artifact requires bounded regular files, without links.")
            contents[item.name] = bundle.extractfile(item).read()
        for name, sha in new.items():
            if hashlib.sha256(contents[name]).hexdigest() != sha:
                raise ValueError("Packaged entry module differs from its reviewed digest.")
            if not (legacy and name == "entry.mjs") and not contents[name].startswith(f"// grogu-entry-source: {source}\n".encode("ascii")):
                raise ValueError("Packaged entry module differs from the reviewed source commit.")
    candidate.mkdir(mode=0o755)
    candidate.chmod(0o755)
    for name, data in contents.items():
        (candidate / name).write_bytes(data)
        (candidate / name).chmod(0o644)
    for name in new:
        run([
            "/usr/bin/sudo", "-n", "-u", "groguProtected", "/usr/bin/env", "-i",
            f"HOME={home}", "PATH=/usr/bin:/bin",
            str(home / "runtime/node/bin/node"), "--check", str(candidate / name),
        ])
    pair(candidate, new)
    if legacy:
        if not entry_loaded():
            raise ValueError("Legacy recovery requires the installed entry to remain loaded.")
        legacy_check(candidate / "release.mjs")
        # No entry restart, state admission, data copy, or sudoers change. The persistent stage
        # blocks ordinary releases if either atomic file replacement is interrupted.
        pair(installed, old)
        if installed.stat().st_dev != candidate.stat().st_dev:
            raise ValueError("Legacy recovery requires atomic replacement on the same volume.")
        native_started = True
        os.replace(candidate / "release.mjs", installed / "release.mjs")
        pair(installed, new)
        publish_release_wrapper()
        shutil.rmtree(stage)
        print(json.dumps({"status": "legacy-recovery-installed", "sourceCommit": source,
                          "transportSha256": transport, "entrySha256": new_entry,
                          "releaseSha256": new_release}))
        sys.exit(0)
    # Do not let an entry-only release replace the verifier used by a waiting backend release.
    run([
        "/usr/bin/sudo", "-n", "-u", "groguProtected", "/usr/bin/env", "-i",
        f"HOME={home}", "PATH=/usr/bin:/bin",
        str(home / "runtime/node/bin/node"), str(candidate / "release.mjs"), "entry-pin-check",
    ])
    run([str(helpers / f"{label}-control"), "status", "runtime"])
    if not entry_loaded():
        raise ValueError("The installed entry is not loaded. Its native owner must settle it first.")
    if sync == "1":
        banner = rb"\A// grogu-entry-source: [a-f0-9]{40}\n"
        pair(installed, old)
        if all(
            re.sub(banner, b"", (installed / name).read_bytes()) == re.sub(banner, b"", contents[name])
            for name in new
        ):
            if digest(stage / "release") != digest(helpers / f"{label}-release"):
                native_started = True
                publish_release_wrapper()
            shutil.rmtree(stage)
            print(json.dumps({"status": "unchanged", "entrySha256": old_entry,
                              "releaseSha256": old_release}))
            sys.exit(0)
    # Publish the refusal guard before any entry replacement; it survives a reboot's /var/run cleanup.
    if installed.parent.stat().st_dev != stage.stat().st_dev:
        raise ValueError("Entry upgrade requires an atomic bundle exchange on the same volume.")
    native_started = True
    publish_release_wrapper()
    stop_entry()
    stopped = True
    pair(installed, old)
    pair(candidate, new)
    exchange()
    changed = True
    pair(installed, new)
    start_entry()
    prepared("ready")
    pair(installed, new)
    changed = False
    stopped = False
    shutil.rmtree(stage)
    print(json.dumps({"status": "installed", "sourceCommit": source, "transportSha256": transport,
                      "entrySha256": new_entry, "releaseSha256": new_release}))
except Exception as error:
    print(f"Entry upgrade failed: {error}", file=sys.stderr)
    if changed or stopped:
        try:
            if entry_loaded():
                stop_entry()
            if changed:
                pair(installed, new)
                pair(candidate, old)
                exchange()
            pair(installed, old)
            start_entry()
            prepared("ready")
            shutil.rmtree(stage)
            print("The complete previous entry bundle recovered; the upgrade still failed.", file=sys.stderr)
        except Exception as recovery_error:
            print(f"Entry recovery is unsettled: {recovery_error}. Keep staging and the lock.", file=sys.stderr)
    elif not native_started:
        shutil.rmtree(stage)
    sys.exit(1)
ENTRY_UPGRADE
  entry_pid=$!
  wait "$entry_pid"
  exit 0
fi
# Preserve the installed credential launcher, adding only the private listener selection.
sed '/^export SPARKY_API_KEY$/a\
export OPENCLAW_PROTECTED_RELEASE_ENTRY=1
' "$helpers/$label-runtime" > "$stage/runtime"
/usr/bin/python3 -I -S - "$helpers/$label-maintain" "$stage/maintain" <<'RETIRED_MAINTAIN'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
marker = 'case "${1-}" in\n'
if source.count(marker) != 1:
    raise SystemExit("Installed maintenance dispatch differs from the reviewed predecessor.")
guard = '''case "${1-}" in
  provision-node|receive|install|update|dependencies)
    echo "Legacy source replacement is retired. Use ai.grogu.protected-release." >&2
    exit 73
    ;;
esac
'''
Path(sys.argv[2]).write_text(source.replace(marker, guard + marker, 1))
RETIRED_MAINTAIN
for file in entry release runtime maintain; do /bin/sh -n "$stage/$file"; done
cat > "$stage/entry.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label.entry</string>
<key>UserName</key><string>groguProtected</string>
<key>GroupName</key><string>groguProtected</string>
<key>WorkingDirectory</key><string>$home/entry</string>
<key>ProgramArguments</key><array><string>/usr/bin/env</string><string>-i</string><string>HOME=$home</string><string>$helpers/$label-entry</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>ThrottleInterval</key><integer>30</integer>
<key>ExitTimeOut</key><integer>120</integer>
</dict></plist>
PLIST
plutil -lint "$stage/entry.plist" >/dev/null
printf '%s ALL=(root) NOPASSWD: %s/%s-release\n' "$operator" "$helpers" "$label" > "$stage/sudoers"
visudo -cf "$stage/sudoers" >/dev/null
service() {
  /usr/bin/sudo -n -u groguProtected /usr/bin/env -i HOME="$home" PATH="$PATH" "$@"
}
# Preparation remains online. The installed runtime must already support runtime-control.sock.
service /bin/mkdir -m 700 "$home/entry" "$home/client"
cat "$stage/entry.tar" | service /usr/bin/tar -xf - -C "$home/entry"
service "$home/runtime/node/bin/node" --check "$home/entry/entry.mjs"
service "$home/runtime/node/bin/node" --check "$home/entry/release.mjs"
service /usr/bin/ditto "$home/service/protected-client" "$home/client"
# The adopted runtime still owns state during the drain; entry takes its existing port only after stop.
service "$home/runtime/node/bin/node" "$home/entry/release.mjs" drain
"$helpers/$label-control" stop runtime
# Legacy control reports bootout admission before native unload finishes.
attempts=0
while "$helpers/$label-control" status runtime >/dev/null 2>&1; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 30 ]; then
    echo "Runtime did not unload after 30 seconds; adoption stopped." >&2
    exit 75
  fi
  sleep 1
done
install -o root -g wheel -m 755 "$stage/runtime" "$helpers/$label-runtime"
install -o root -g wheel -m 755 "$stage/maintain" "$helpers/$label-maintain"
install -o root -g wheel -m 755 "$stage/entry" "$helpers/$label-entry"
install -o root -g wheel -m 755 "$stage/release" "$helpers/$label-release"
install -o root -g wheel -m 644 "$stage/entry.plist" "/Library/LaunchDaemons/$label.entry.plist"
install -o root -g wheel -m 440 "$stage/sudoers" "/private/etc/sudoers.d/ai-grogu-protected-release"
"$helpers/$label-control" start runtime
/bin/launchctl bootstrap system "/Library/LaunchDaemons/$label.entry.plist"
service "$home/runtime/node/bin/node" "$home/entry/release.mjs" ready
echo "Prepared-release entry installed. Inspect readiness before releasing the deployment owner."
