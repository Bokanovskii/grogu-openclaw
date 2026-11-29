#!/bin/bash
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

# Adoption is separate from ordinary releases. Neither the tunnel nor personal Gateway changes.
[ "$(uname -s):$(uname -m)" = Darwin:arm64 ] && [ "$(id -u)" -eq 0 ] || exit 77
[ "$#" -eq 3 ] || {
  echo "Usage: sudo /bin/bash $0 OPERATOR /absolute/private/entry.tar SHA256" >&2
  exit 64
}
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
[ "$(stat -f '%u:%Lp' "$home")" = "$service_uid:700" ] &&
  [ ! -L "$home" ] && [ ! -L "$archive" ] &&
  [ "$(stat -f '%u:%Lp:%l' "$archive")" = "$operator_uid:600:1" ] || exit 77
printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c - >/dev/null
for file in "$helpers/$label-release" "$helpers/$label-entry" \
  "/Library/LaunchDaemons/$label.entry.plist" "/private/etc/sudoers.d/ai-grogu-protected-release" \
  "$home/entry" "$home/client" "$home/releases"; do
  [ ! -e "$file" ] && [ ! -L "$file" ] || {
    echo "An existing prepared-release installation requires its owner. Nothing was replaced." >&2
    exit 73
  }
done
printf '%s  %s\n' \
  3fd1221c1f7fc79877e8edb602ad15866fe3bbd997093a13c72b8668d7815c4c "$helpers/$label-runtime" \
  e7fb8b2488a24103b534852cca40ae36e9cec70349cc48e6f734bc8bc1491410 "$helpers/$label-maintain" |
  shasum -a 256 -c - >/dev/null
control_digest="$(shasum -a 256 "$helpers/$label-control" | cut -d ' ' -f 1)"
case "$control_digest" in
  d548f30ff825394a3beb467c5dbb22b9efbca9e0a4d542bfe71318fbaf069f9b|59ef7e38f8f27cef3d639a5fd0b40d22b84cac878148cedfc675532f49bb78c9) ;;
  *) echo "Installed control differs from the reviewed predecessors." >&2; exit 65 ;;
esac
lock="/var/run/$label.release"
mkdir "$lock" || { echo "Another release owns the deployment lock." >&2; exit 75; }
stage="$(mktemp -d "$helpers/.grogu-release-adoption.XXXXXX")"
cleanup() {
  /bin/rm -f "$stage/entry.tar" "$stage/release" "$stage/entry" "$stage/runtime" "$stage/maintain" "$stage/entry.plist" "$stage/sudoers"
  /bin/rmdir "$stage"
  /bin/rmdir "$lock"
}
trap cleanup EXIT
install -o root -g wheel -m 600 "$archive" "$stage/entry.tar"
printf '%s  %s\n' "$sha256" "$stage/entry.tar" | shasum -a 256 -c - >/dev/null
/usr/bin/python3 -I -S - "$stage/entry.tar" <<'PY'
import sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    entries = archive.getmembers()
    if {entry.name for entry in entries} != {"entry.mjs", "release.mjs"} or len(entries) != 2:
        raise SystemExit("Entry artifact must contain exactly entry.mjs and release.mjs.")
    if any(not entry.isfile() or entry.size > 64 * 1024 * 1024 for entry in entries):
        raise SystemExit("Entry artifact requires bounded regular files, without links.")
PY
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
lock="/var/run/$LABEL.release"
mkdir "$lock" || { echo "Another release owns deployment. Inspect its owner before recovery." >&2; exit 75; }
retain_lock=0
trap '[ "$retain_lock" -eq 1 ] || rmdir "$lock"' EXIT
trap 'retain_lock=1; echo "Release interrupted. Inspect active preparation before recovering its lock." >&2; exit 130' INT
trap 'retain_lock=1; echo "Release interrupted. Inspect active preparation before recovering its lock." >&2; exit 143' TERM
case "${1-}" in
  frontend|backend)
    [ "$#" -eq 3 ] || exit 64
    kind="$1"
    prepared prepare "$kind" "$2" "$3"
    [ "$kind" = backend ] || exit 0
    prepared begin
    "$HELPERS/$LABEL-control" stop runtime
    if ! prepared activate; then
      echo "Candidate activation failed. Checking the unchanged installed runtime." >&2
      "$HELPERS/$LABEL-control" start runtime
      prepared ready
      exit 1
    fi
    if ! "$HELPERS/$LABEL-control" start runtime || ! prepared ready; then
      echo "Candidate readiness failed. Recovering only a certified compatible predecessor." >&2
      if "$HELPERS/$LABEL-control" status runtime >/dev/null 2>&1; then
        "$HELPERS/$LABEL-control" stop runtime
      fi
      prepared recover
      "$HELPERS/$LABEL-control" start runtime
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
    "$HELPERS/$LABEL-control" start runtime
    prepared ready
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
<key>ProcessType</key><string>Background</string>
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
