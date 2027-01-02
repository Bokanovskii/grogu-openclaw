#!/bin/bash
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

usage() {
  echo "Usage: sudo /bin/bash $0 --operator USER [--staging-dir DIR] [--service-user groguProtected]"
  echo "       /bin/bash $0 --operator USER --verify"
  echo "       /bin/bash $0 --operator USER [--staging-dir DIR] --check-setup"
  echo "       /bin/bash $0 --operator USER [--service-user USER] --render-definitions NEW_DIRECTORY"
  echo "       /bin/bash $0 --operator USER --add-subject UUID"
  echo "       sudo /bin/bash $0 --operator USER [--staging-dir DIR] --install-policy-helper"
  echo "       sudo /bin/bash $0 --operator USER [--staging-dir DIR] --update-policy-helper"
  echo "       sudo /bin/bash $0 --operator USER [--staging-dir DIR] --adopt-release-check --archive-sha256 SHA256"
  echo "Creates isolated service ownership. It does not activate either service."
}

operator=""
service_user="groguProtected"
staging_dir=""
mode="install"
check_setup=0
subject=""
archive_sha256=""
render_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --operator|--service-user|--staging-dir|--add-subject|--archive-sha256|--render-definitions)
      [ "$#" -ge 2 ] || { usage >&2; exit 64; }
      case "$1" in
        --operator) operator="$2" ;;
        --service-user) service_user="$2" ;;
        --staging-dir) staging_dir="$2" ;;
        --add-subject) mode="add-subject"; subject="$2" ;;
        --archive-sha256) archive_sha256="$2" ;;
        --render-definitions) mode="render"; render_dir="$2" ;;
      esac
      shift 2
      ;;
    --help) usage; exit 0 ;;
    --check-setup) check_setup=1; shift ;;
    --verify) mode="verify"; shift ;;
    --install-policy-helper) mode="install-policy-helper"; shift ;;
    --update-policy-helper) mode="update-policy-helper"; shift ;;
    --adopt-release-check) mode="adopt-release-check"; shift ;;
    *) usage >&2; exit 64 ;;
  esac
done
if [ "$check_setup" -eq 1 ]; then
  [ "$mode" = install ] && [ -z "$archive_sha256" ] &&
    [ "$service_user" = groguProtected ] || { usage >&2; exit 64; }
  mode="check-setup"
fi

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || {
  echo "This bootstrap requires an arm64 Mac." >&2; exit 69;
}
[[ "$operator" =~ ^[A-Za-z][A-Za-z0-9_]{0,30}$ ]] || { usage >&2; exit 64; }
[[ "$service_user" =~ ^[A-Za-z][A-Za-z0-9_]{0,30}$ ]] || { usage >&2; exit 64; }
[ "$operator" != "$service_user" ] || { echo "The operator and service must differ." >&2; exit 64; }
if [ "$mode" != render ]; then
  [ -z "$render_dir" ] || { usage >&2; exit 64; }
  id "$operator" >/dev/null
fi
service_home="/Users/$service_user"
label="ai.grogu.protected"
helpers="/Library/PrivilegedHelperTools"
sudoers="/private/etc/sudoers.d/ai-grogu-protected"
if [ "$mode" = verify ]; then
  failed=0
  for target in runtime tunnel; do
    echo "$target daemon:"
    if ! /usr/bin/sudo -n "$helpers/$label-control" status "$target"; then failed=1; fi
  done
  if ! /usr/bin/sudo -n -u "$service_user" "$helpers/$label-maintain" verify; then failed=1; fi
  exit "$failed"
fi
if [ "$mode" = add-subject ]; then
  [[ "$subject" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] || {
    echo "Supply the verified Access subject UUID, not an email address." >&2; exit 64;
  }
  was_running=0
  if /usr/bin/sudo -n "$helpers/$label-control" status runtime >/dev/null 2>&1; then
    was_running=1
    /usr/bin/sudo -n "$helpers/$label-control" stop runtime
  fi
  if ! /usr/bin/sudo -n -u "$service_user" "$helpers/$label-maintain" run add-subject "$subject"; then
    if [ "$was_running" -eq 1 ]; then
      /usr/bin/sudo -n "$helpers/$label-control" start runtime || {
        echo "Maintenance failed and the listener could not be restarted." >&2; exit 1;
      }
    fi
    exit 1
  fi
  exec /usr/bin/sudo -n "$helpers/$label-control" restart runtime
fi
staging_location() {
  operator_uid="$(id -u "$operator")"
  staging_dir="${staging_dir:-/Users/$operator/.config/grogu-protected/staging}"
}
private_stage() {
  [ -d "$1" ] && [ ! -L "$1" ] &&
    [ "$(stat -f '%u:%Lp' "$1")" = "$operator_uid:700" ] && no_extended_acl "$1"
}
no_extended_acl() {
  local listing
  listing="$(LC_ALL=C /bin/ls -blde -- "$1")" && [[ "$listing" != *$'\n'* ]]
}
require_private_staging() {
  [ "$(id -u)" -eq 0 ] || { echo "Run the install step through sudo." >&2; exit 77; }
  staging_location
  private_stage "$staging_dir" || {
    echo "The staging directory must be operator-owned, private, and not a link." >&2; exit 77;
  }
}
require_input() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    printf 'Missing %s. Stage it as described in %s.\n' "${1##*/}" "$2" >&2
    return 66
  fi
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ] &&
    [ "$(stat -f '%u:%Lp:%l' "$1")" = "$operator_uid:600:1" ] && no_extended_acl "$1" || {
      printf 'Unsafe %s. Use an operator-owned nonempty file, mode 0600, without links or extended ACLs.\n' "${1##*/}" >&2
      return 77
    }
}
check_deploy_inputs() {
  local deploy="$staging_dir/cloudflare-deploy.json" field value
  for field in cloudflare-deploy.json cloudflared-tunnel-token sparky-api-key; do
    require_input "$staging_dir/$field" "Set up an Alcove host" || return "$?"
  done
  /usr/bin/plutil -convert xml1 -o /dev/null "$deploy" >/dev/null 2>&1 || {
    echo "Invalid cloudflare-deploy.json. Use the setup example." >&2; return 65;
  }
  for field in origin accessIssuer accessAudience tunnelId accountId accessAppId; do
    value="$(/usr/bin/plutil -extract "$field" raw -expect string -o - "$deploy" 2>/dev/null)" &&
      [ -n "$value" ] && [[ "$value" != *'<'* ]] && [[ "$value" != *'>'* ]] || {
        printf 'Set %s in cloudflare-deploy.json before installation.\n' "$field" >&2; return 65;
      }
  done
  [ "$(/usr/bin/plutil -extract port raw -expect integer -o - "$deploy" 2>/dev/null)" = 19789 ] || {
    echo "Set port to 19789 in cloudflare-deploy.json." >&2; return 65;
  }
}
install_policy_helper() {
  id "$service_user" >/dev/null
  helper_input="$staging_dir/protected-policy-helper.py"
  policy_input="$staging_dir/protected-policy-config.json"
  inputs=("$helper_input")
  if [ "$mode" = install-policy-helper ]; then inputs+=("$policy_input"); fi
  for input in "${inputs[@]}"; do
    [ -f "$input" ] && [ ! -L "$input" ] && [ -s "$input" ] &&
      [ "$(stat -f '%u' "$input")" = "$operator_uid" ] &&
      [ "$(stat -f '%Lp' "$input")" = 600 ] &&
      [ "$(stat -f '%l' "$input")" = 1 ] || {
        echo "Policy staging inputs must be operator-owned regular files, mode 0600, without links." >&2
        exit 77
      }
  done
  echo "da71aa352c2a74e3e19ec97ec64e75f476c20e507f8ada77802fa6dedc2fe6d7  $helper_input" |
    /usr/bin/shasum -a 256 -c - >/dev/null || {
      echo "Policy helper source does not match the reviewed installer." >&2; exit 65;
    }
  policy_dir="/private/var/db/ai.grogu.protected"
  policy_sudoers="/private/etc/sudoers.d/ai-grogu-protected-policy"
  for directory in "$helpers" /private/etc/sudoers.d /private/var/db; do
    [ -d "$directory" ] && [ ! -L "$directory" ] &&
      [ "$(stat -f '%u' "$directory")" = 0 ] &&
      [ "$(stat -f '%Lp' "$directory")" = 755 ] || {
        echo "The policy helper requires root-owned system directories." >&2; exit 77;
      }
  done
  if [ "$mode" = update-policy-helper ]; then
    installed="$helpers/$label-policy.py"
    [ -f "$installed" ] && [ ! -L "$installed" ] &&
      [ "$(stat -f '%u' "$installed")" = 0 ] &&
      [ "$(stat -f '%Lp' "$installed")" = 644 ] &&
      [ "$(stat -f '%l' "$installed")" = 1 ] || {
        echo "The installed policy helper is not the expected root-owned file." >&2; exit 77;
      }
    installed_digest="$(/usr/bin/shasum -a 256 "$installed")"
    case "${installed_digest%% *}" in
      da71aa352c2a74e3e19ec97ec64e75f476c20e507f8ada77802fa6dedc2fe6d7)
        echo "The reviewed policy helper is already installed."
        exit 0 ;;
      76a94aa66caea08759a535a2e9c4e594dc4574c30d703e49016108fd5ab04b4b|\
      8b1876aaa8bd11e5a18592bc6369b95f1d55184c29bcb9960a8acbe692a3d4d8) ;;
      *)
        echo "The installed policy helper does not match the previous release." >&2; exit 65;
        ;;
    esac
    staged_helper="$(mktemp "$helpers/.grogu-policy-update.XXXXXX")"
    trap '/bin/rm -f "$staged_helper"' EXIT
    /usr/bin/install -o root -g wheel -m 644 "$helper_input" "$staged_helper"
    echo "da71aa352c2a74e3e19ec97ec64e75f476c20e507f8ada77802fa6dedc2fe6d7  $staged_helper" |
      /usr/bin/shasum -a 256 -c - >/dev/null || {
        echo "Policy helper source changed during staging." >&2; exit 65;
      }
    /bin/mv -f "$staged_helper" "$installed"
    echo "Updated the root-owned policy helper. No Cloudflare request was made."
    exit 0
  fi
  /usr/bin/plutil -convert xml1 -o /dev/null "$policy_input"
  for field in accountId appId policyId policyName ownerEmail token; do
    /usr/bin/plutil -extract "$field" raw -expect string -o - "$policy_input" |
      /usr/bin/grep -q . || { echo "Policy configuration is incomplete." >&2; exit 65; }
  done
  for output in "$helpers/$label-policy" "$helpers/$label-policy.py" "$policy_sudoers" "$policy_dir"; do
    [ ! -e "$output" ] && [ ! -L "$output" ] || {
      echo "An existing policy helper requires inspection before installation." >&2; exit 73;
    }
  done
  stage="$(mktemp -d /private/tmp/grogu-protected-policy.XXXXXX)"
  trap '/bin/rm -f "$stage/wrapper" "$stage/sudoers"; /bin/rmdir "$stage"' EXIT
  cat > "$stage/wrapper" <<'SCRIPT'
#!/bin/sh
set -eu
[ "$(id -u)" -eq 0 ] && [ "$#" -eq 0 ] || exit 64
exec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.protected-policy.py
SCRIPT
  printf '%s\n' \
    "$service_user ALL=(root) NOPASSWD: $helpers/$label-policy \"\"" > "$stage/sudoers"
  /bin/sh -n "$stage/wrapper"
  /usr/sbin/visudo -cf "$stage/sudoers" >/dev/null
  /bin/mkdir -m 700 "$policy_dir"
  /usr/bin/install -o root -g wheel -m 600 "$policy_input" "$policy_dir/policy.json"
  /usr/bin/install -o root -g wheel -m 644 "$helper_input" "$helpers/$label-policy.py"
  /usr/bin/install -o root -g wheel -m 755 "$stage/wrapper" "$helpers/$label-policy"
  /usr/bin/install -o root -g wheel -m 440 "$stage/sudoers" "$policy_sudoers"
  /usr/bin/cmp -s "$policy_input" "$policy_dir/policy.json"
  /usr/bin/sudo -u "$operator" /bin/rm "$policy_input"
  echo "Installed the root-owned fixed policy helper. No Cloudflare request was made."
}
as_service() {
  /usr/bin/sudo -u "$service_user" /usr/bin/env -i \
    HOME="$service_home" PATH="$service_home/runtime/node/bin:$service_home/runtime/pnpm/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@"
}
provision_install() {
tunnel_input="$staging_dir/cloudflared-tunnel-token"
sparky_input="$staging_dir/sparky-api-key"
deploy_input="$staging_dir/cloudflare-deploy.json"
check_deploy_inputs || exit "$?"
for directory in "$helpers" /Library/LaunchDaemons /private/etc/sudoers.d; do
  if [ ! -e "$directory" ] && [ ! -L "$directory" ]; then
    mkdir "$directory"
    chown root:wheel "$directory"
    chmod 755 "$directory"
  fi
  [ -d "$directory" ] && [ ! -L "$directory" ] &&
    [ "$(stat -f '%u' "$directory")" = 0 ] &&
    [ "$(stat -f '%Lp' "$directory")" = 755 ] || {
      echo "The system helper directories require root ownership and mode 0755." >&2; exit 77;
    }
done
lock="/var/run/$label.bootstrap"
mkdir "$lock" || { echo "Another bootstrap owns $lock. Do not remove an active lock." >&2; exit 75; }
stage="$(mktemp -d /private/tmp/grogu-protected-bootstrap.XXXXXX)"
cleanup() {
  rm -f "$stage/cloudflared.tgz" "$stage/cloudflared" "$stage/runtime" "$stage/tunnel" \
    "$stage/control" "$stage/maintain" "$stage/sudoers" "$stage/runtime.plist" "$stage/tunnel.plist"
  rmdir "$stage"
  rmdir "$lock"
}
trap cleanup EXIT

# These are the only root-owned output paths. Existing installations are not
# overwritten by a bootstrap that cannot prove their ownership.
for output in "$helpers/$label-runtime" "$helpers/$label-tunnel" "$helpers/$label-control" \
  "$helpers/$label-maintain" "$sudoers" \
  "/Library/LaunchDaemons/$label.runtime.plist" "/Library/LaunchDaemons/$label.tunnel.plist"; do
  [ ! -e "$output" ] && [ ! -L "$output" ] || {
    echo "Existing protected installation found at $output. Use its maintenance owner." >&2; exit 73;
  }
done
if id "$service_user" >/dev/null 2>&1 ||
  dscl . -read "/Groups/$service_user" >/dev/null 2>&1 ||
  [ -e "$service_home" ] || [ -L "$service_home" ]; then
  echo "The selected service account, group, or home already exists. Inspect it before provisioning." >&2
  exit 73
fi

curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 \
  "https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/cloudflared-darwin-arm64.tgz" \
  --output "$stage/cloudflared.tgz"
echo "02fe4bcf08f2c09699cff30658228a739a0c47fb75f3653d1b8772a27ade4462  $stage/cloudflared.tgz" | shasum -a 256 -c -
tar -xOf "$stage/cloudflared.tgz" cloudflared > "$stage/cloudflared"

uid=550
while dscl . -search /Users UniqueID "$uid" | grep -q .; do uid=$((uid + 1)); done
gid=550
while dscl . -search /Groups PrimaryGroupID "$gid" | grep -q .; do gid=$((gid + 1)); done
dscl . -create "/Groups/$service_user"
dscl . -create "/Groups/$service_user" PrimaryGroupID "$gid"
dscl . -create "/Groups/$service_user" RealName "Grogu Protected service"
dscl . -create "/Groups/$service_user" Password '*'
dscl . -create "/Users/$service_user"
dscl . -create "/Users/$service_user" UniqueID "$uid"
dscl . -create "/Users/$service_user" PrimaryGroupID "$gid"
dscl . -create "/Users/$service_user" RealName "Grogu Protected service"
dscl . -create "/Users/$service_user" UserShell /usr/bin/false
dscl . -create "/Users/$service_user" NFSHomeDirectory "$service_home"
dscl . -create "/Users/$service_user" Password '*'
dscl . -create "/Users/$service_user" IsHidden 1
mkdir "$service_home"
chown "$service_user:$service_user" "$service_home"
chmod 700 "$service_home"

as_service /bin/mkdir -p "$service_home/runtime/bin" "$service_home/service" \
  "$service_home/config" "$service_home/secrets" "$service_home/state/logs" "$service_home/inbox"
as_service /bin/chmod 700 "$service_home/secrets" "$service_home/inbox"
as_service /usr/bin/openssl rand -out "$service_home/secrets/storage-key" 32
as_service /bin/chmod 600 "$service_home/secrets/storage-key"
cat "$stage/cloudflared" | as_service /usr/bin/tee "$service_home/runtime/bin/cloudflared" >/dev/null
as_service /bin/chmod 700 "$service_home/runtime/bin/cloudflared"
cat "$tunnel_input" | as_service /usr/bin/tee "$service_home/secrets/tunnel-token" >/dev/null
cat "$sparky_input" | as_service /usr/bin/tee "$service_home/secrets/sparky-key" >/dev/null
cat "$deploy_input" | as_service /usr/bin/tee "$service_home/config/cloudflare-deploy.json" >/dev/null
as_service /bin/chmod 600 "$service_home/secrets/tunnel-token" "$service_home/secrets/sparky-key"
}

context() {
  printf '%s\n' '#!/bin/sh' 'set -eu' 'umask 077' \
    "SERVICE_USER='$service_user'" "SERVICE_HOME='$service_home'" "LABEL='$label'"
}
write_launchers() {
{
  context
  cat <<'SCRIPT'
[ "$(id -un)" = "$SERVICE_USER" ] || exit 77
exec >> "$SERVICE_HOME/state/logs/runtime.stdout.log" 2>> "$SERVICE_HOME/state/logs/runtime.stderr.log"
export HOME="$SERVICE_HOME" OPENCLAW_STATE_DIR="$SERVICE_HOME/state"
export OPENCLAW_CONFIG_PATH="$SERVICE_HOME/config/openclaw.json"
export OPENCLAW_PROTECTED_STORAGE_KEY_FILE="$SERVICE_HOME/secrets/storage-key"
export PATH="$SERVICE_HOME/runtime/node/bin:$SERVICE_HOME/runtime/pnpm/bin:/usr/bin:/bin:/usr/sbin:/sbin"
SPARKY_API_KEY="$(cat "$SERVICE_HOME/secrets/sparky-key")"
[ -n "$SPARKY_API_KEY" ] || { echo "The isolated Sparky credential is empty." >&2; exit 78; }
export SPARKY_API_KEY
exec "$SERVICE_HOME/runtime/node/bin/node" --import "$SERVICE_HOME/service/scripts/tsx.mjs" \
  "$SERVICE_HOME/service/grogu/protected/main.ts" "$SERVICE_HOME/config/protected.json"
SCRIPT
} > "$stage/runtime"
{
  context
  cat <<'SCRIPT'
[ "$(id -un)" = "$SERVICE_USER" ] || exit 77
exec >> "$SERVICE_HOME/state/logs/tunnel.stdout.log" 2>> "$SERVICE_HOME/state/logs/tunnel.stderr.log"
exec "$SERVICE_HOME/runtime/bin/cloudflared" --no-autoupdate \
  --config /dev/null tunnel --metrics 127.0.0.1:19790 run \
  --token-file "$SERVICE_HOME/secrets/tunnel-token"
SCRIPT
} > "$stage/tunnel"
}
write_helpers() {
{
  context
  cat <<'SCRIPT'
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
[ "$(id -u)" -eq 0 ] && [ "$#" -eq 2 ] || exit 64
case "$2" in runtime|tunnel) target="$LABEL.$2" ;; *) exit 64 ;; esac
plist="/Library/LaunchDaemons/$target.plist"
release_check() {
  if [ "$target" = "$LABEL.runtime" ]; then
    /usr/bin/sudo -n -u "$SERVICE_USER" \
      "/Library/PrivilegedHelperTools/$LABEL-maintain" run release-check
  fi
}
stop_service() {
  /bin/launchctl bootout "system/$target"
  attempts=0
  while /bin/launchctl print "system/$target" >/dev/null 2>&1; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 30 ]; then
      echo "The service did not unload after 30 seconds; control action stopped." >&2
      exit 75
    fi
    sleep 1
  done
}
case "$1" in
  start)
    if /bin/launchctl print "system/$target" >/dev/null 2>&1; then
      echo "The service is already loaded. Use restart for a new build." >&2; exit 73
    fi
    release_check
    /bin/launchctl bootstrap system "$plist"
    ;;
  restart)
    if /bin/launchctl print "system/$target" >/dev/null 2>&1; then
      stop_service
    fi
    release_check
    /bin/launchctl bootstrap system "$plist"
    ;;
  stop) stop_service ;;
  status)
    state="$(/bin/launchctl print "system/$target")"
    printf '%s\n' "$state" | /usr/bin/awk '/state =|pid =|last exit code =/ {print}'
    ;;
  *) exit 64 ;;
esac
SCRIPT
} > "$stage/control"
{
  context
  cat <<'SCRIPT'
[ "$(id -un)" = "$SERVICE_USER" ] || exit 77
export HOME="$SERVICE_HOME" OPENCLAW_STATE_DIR="$SERVICE_HOME/state"
export OPENCLAW_CONFIG_PATH="$SERVICE_HOME/config/openclaw.json"
export OPENCLAW_PROTECTED_STORAGE_KEY_FILE="$SERVICE_HOME/secrets/storage-key"
export PATH="$SERVICE_HOME/runtime/node/bin:$SERVICE_HOME/runtime/pnpm/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cd "$SERVICE_HOME"
run_maintenance() {
  cd "$SERVICE_HOME/service"
  exec /usr/bin/env -i HOME="$HOME" PATH="$PATH" \
    OPENCLAW_STATE_DIR="$OPENCLAW_STATE_DIR" OPENCLAW_CONFIG_PATH="$OPENCLAW_CONFIG_PATH" \
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE="$OPENCLAW_PROTECTED_STORAGE_KEY_FILE" \
    "$SERVICE_HOME/runtime/node/bin/node" --import "$SERVICE_HOME/service/scripts/tsx.mjs" \
    "$SERVICE_HOME/service/grogu/protected/maintain.ts" "$@"
}
case "${1-}" in
  provision-node)
    [ "$#" -eq 1 ] || exit 64
    [ ! -L "$SERVICE_HOME/runtime/node" ] && [ ! -L "$SERVICE_HOME/runtime/pnpm" ] || exit 77
    if [ -e "$SERVICE_HOME/runtime/pnpm" ]; then
      echo "An existing pnpm runtime requires inspection before provisioning." >&2
      exit 73
    fi
    download="$(mktemp -d "$SERVICE_HOME/inbox/node.XXXXXX")"
    artifact=node-v26.12.1-darwin-arm64.tar.gz
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      "https://nodejs.org/dist/v26.12.1/$artifact" -o "$download/$artifact"
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      https://nodejs.org/dist/v26.12.1/SHASUMS256.txt -o "$download/SHASUMS256.txt"
    checksum="$(awk -v name="$artifact" '$2 == name {print $1}' "$download/SHASUMS256.txt")"
    [ "${#checksum}" -eq 64 ] || exit 65
    printf '%s  %s\n' "$checksum" "$download/$artifact" | shasum -a 256 -c --status
    /usr/bin/tar -xzf "$download/$artifact" -C "$download"
    candidate="$download/node-v26.12.1-darwin-arm64"
    if [ -e "$SERVICE_HOME/runtime/node" ]; then
      [ -d "$SERVICE_HOME/runtime/node" ] || exit 77
      /usr/bin/diff -qr "$candidate" "$SERVICE_HOME/runtime/node" >/dev/null || {
        echo "The existing Node distribution differs from the verified release." >&2
        exit 77
      }
      /bin/rm -rf "$candidate"
    else
      /bin/mv "$candidate" "$SERVICE_HOME/runtime/node"
    fi
    "$SERVICE_HOME/runtime/node/bin/node" \
      "$SERVICE_HOME/runtime/node/lib/node_modules/npm/bin/npm-cli.js" \
      install --global --ignore-scripts --prefix "$SERVICE_HOME/runtime/pnpm" pnpm@12.15.0
    rm "$download/$artifact" "$download/SHASUMS256.txt"
    rmdir "$download"
    ;;
  receive)
    [ "$#" -eq 1 ] || exit 64
    cat > "$SERVICE_HOME/inbox/runtime.tar"
    ;;
  install)
    [ "$#" -eq 1 ] || exit 64
    [ -z "$(ls -A "$SERVICE_HOME/service")" ] || {
      echo "Initial installation requires an empty service directory. Use the runtime update owner." >&2
      exit 73
    }
    /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin \
      /usr/bin/tar -xf "$SERVICE_HOME/inbox/runtime.tar" -C "$SERVICE_HOME/service"
    rm "$SERVICE_HOME/inbox/runtime.tar"
    ;;
  update)
    [ "$#" -eq 1 ] || exit 64
    archive="$SERVICE_HOME/inbox/runtime.tar"
    [ -f "$archive" ] && [ ! -L "$archive" ] || exit 66
    [ -d "$SERVICE_HOME/service" ] && [ ! -L "$SERVICE_HOME/service" ] || exit 77
    if ls -d "$SERVICE_HOME"/service-update.* >/dev/null 2>&1; then
      echo "An earlier update left staging state that requires inspection." >&2
      exit 73
    fi
    (run_maintenance release-check)
    staged="$(mktemp -d "$SERVICE_HOME/service-update.XXXXXX")"
    trap '/bin/rm -rf "$staged"' EXIT
    /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin \
      /usr/bin/tar -xf "$archive" -C "$staged/"
    for required in grogu/protected/main.ts scripts/tsx.mjs pnpm-lock.yaml protected-client/index.html; do
      [ -f "$staged/$required" ] && [ ! -L "$staged/$required" ] || exit 65
    done
    /bin/chmod "$(/usr/bin/stat -f %Lp "$SERVICE_HOME/service")" "$staged"
    previous="$staged.previous"
    /bin/mv "$SERVICE_HOME/service" "$previous"
    /bin/mv "$staged" "$SERVICE_HOME/service" || { /bin/mv "$previous" "$SERVICE_HOME/service"; exit 74; }
    trap - EXIT
    /bin/rm -rf "$previous"
    rm "$archive"
    ;;
  dependencies)
    [ "$#" -eq 1 ] || exit 64
    cd "$SERVICE_HOME/service"
    exec /usr/bin/env -i HOME="$HOME" PATH="$PATH" \
      "$SERVICE_HOME/runtime/node/bin/node" "$SERVICE_HOME/runtime/pnpm/lib/node_modules/pnpm/bin/pnpm.mjs" \
      install --frozen-lockfile --ignore-scripts
    ;;
  verify)
    [ "$#" -eq 1 ] || exit 64
    failed=0
    id
    if ! stat -f '%N owner=%Su mode=%Lp' "$SERVICE_HOME" \
      "$SERVICE_HOME/secrets/tunnel-token" "$SERVICE_HOME/secrets/sparky-key" \
      "$SERVICE_HOME/secrets/storage-key" \
      /Library/PrivilegedHelperTools/ai.grogu.protected-runtime \
      /Library/PrivilegedHelperTools/ai.grogu.protected-tunnel \
      /Library/PrivilegedHelperTools/ai.grogu.protected-control \
      /Library/PrivilegedHelperTools/ai.grogu.protected-maintain \
      /Library/LaunchDaemons/ai.grogu.protected.runtime.plist \
      /Library/LaunchDaemons/ai.grogu.protected.tunnel.plist; then failed=1; fi
  if [ ! -f "$SERVICE_HOME/secrets/storage-key" ] ||
    [ -L "$SERVICE_HOME/secrets/storage-key" ] ||
    [ "$(stat -f '%Lp' "$SERVICE_HOME/secrets/storage-key")" != 600 ] ||
    [ "$(stat -f '%z' "$SERVICE_HOME/secrets/storage-key")" != 32 ] ||
    [ "$(stat -f '%u' "$SERVICE_HOME/secrets/storage-key")" != "$(id -u)" ]; then
    echo "The protected storage key is missing or has unsafe ownership or permissions." >&2
    failed=1
  fi
    for endpoint in "protected http://127.0.0.1:19789/healthz" \
      "tunnel http://127.0.0.1:19790/ready" "personal http://127.0.0.1:18789/"; do
      name="${endpoint%% *}"
      url="${endpoint#* }"
      code="$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url")" || {
        echo "$name health unavailable" >&2; failed=1; continue;
      }
      echo "$name HTTP $code"
      if [ "$code" != 200 ]; then failed=1; fi
    done
    exit "$failed"
    ;;
  run)
    shift
    run_maintenance "$@"
    ;;
  *) exit 64 ;;
esac
SCRIPT
} > "$stage/maintain"
}

adopt_release_check() {
  [ "$service_user" = groguProtected ] && [[ "$archive_sha256" =~ ^[0-9a-f]{64}$ ]] || {
    echo "First adoption requires the reviewed groguProtected identity and archive SHA256." >&2; exit 64;
  }
  service_uid="$(id -u "$service_user")"
  [ -d "$helpers" ] && [ ! -L "$helpers" ] &&
    [ "$(stat -f '%u:%g:%Lp' "$helpers")" = 0:0:755 ] &&
    [ -d "$service_home" ] && [ ! -L "$service_home" ] &&
    [ "$(stat -f '%u:%Lp' "$service_home")" = "$service_uid:700" ] || {
      echo "First adoption requires the existing isolated home and root-owned helper directory." >&2; exit 77;
    }
  old_control=77ad55d13d05eaea08fb454ae34a19f22425c54e25789ed32d5c3ca566c2a290
  old_maintain=0b20d9bd2dce52b9714b6a198508ff778efbab300eb563dd5ad413c2c15e5926
  new_control=59ef7e38f8f27cef3d639a5fd0b40d22b84cac878148cedfc675532f49bb78c9
  new_maintain=e7fb8b2488a24103b534852cca40ae36e9cec70349cc48e6f734bc8bc1491410
  check_digest() {
    printf '%s  %s\n' "$2" "$1" | /usr/bin/shasum -a 256 -c - >/dev/null
  }
  check_helper() {
    [ -f "$1" ] && [ ! -L "$1" ] &&
      [ "$(stat -f '%u:%g:%Lp:%l' "$1")" = 0:0:755:1 ] && check_digest "$1" "$2"
  }
  check_installed_helpers() {
    check_helper "$helpers/$label-control" "$old_control" &&
      check_helper "$helpers/$label-maintain" "$old_maintain"
  }
  require_stopped() {
    /bin/launchctl print system >/dev/null
    if /bin/launchctl print "system/$label.runtime" >/dev/null 2>&1; then
      echo "Stop the runtime through its fixed control helper before first adoption." >&2; return 73;
    fi
  }
  check_installed_helpers || {
    echo "Installed helper bytes or ownership differ from the reviewed predecessor; nothing was replaced." >&2; exit 65;
  }
  require_stopped
  archive_input="$staging_dir/runtime.tar"
  [ -f "$archive_input" ] && [ ! -L "$archive_input" ] &&
    [ "$(stat -f '%u:%Lp:%l' "$archive_input")" = "$operator_uid:600:1" ] || {
      echo "Stage the reviewed runtime.tar as an operator-owned, mode 0600 regular file without links." >&2; exit 77;
    }
  check_digest "$archive_input" "$archive_sha256" || {
    echo "The staged runtime archive does not match the reviewed SHA256." >&2; exit 65;
  }
  lock="/var/run/$label.bootstrap"
  mkdir "$lock" || {
    echo "Another bootstrap or unfinished adoption owns $lock. Inspect its owner before recovery." >&2; exit 75;
  }
  stage="$(mktemp -d "$helpers/.grogu-adoption.XXXXXX")" || { rmdir "$lock"; exit 1; }
  candidate=""
  helpers_changed=0
  retain_custody=0
  finish_adoption() {
    status=$?
    trap - EXIT INT TERM
    if [ "$status" -ne 0 ] && [ "$helpers_changed" -eq 1 ]; then
      for target in control maintain; do
        if ! /usr/bin/install -o root -g wheel -m 755 "$stage/old-$target" "$stage/restore-$target" ||
          ! /bin/mv -f "$stage/restore-$target" "$helpers/$label-$target"; then
          retain_custody=1
        fi
      done
      if ! check_installed_helpers; then retain_custody=1; fi
    fi
    if [ "$retain_custody" -eq 1 ]; then
      echo "Adoption did not settle. Keep runtime stopped. The authenticated operator must inspect $stage and $lock before recovery; do not remove active custody." >&2
      exit 1
    fi
    if [ -n "$candidate" ] && ! as_service /bin/rm -rf "$candidate"; then
      echo "Candidate cleanup failed at $candidate. Keep runtime stopped; adoption custody remains at $stage and $lock." >&2
      exit 1
    fi
    /bin/rm -f "$stage/control" "$stage/maintain" "$stage/old-control" "$stage/old-maintain" \
      "$stage/restore-control" "$stage/restore-maintain" "$stage/runtime.tar"
    /bin/rmdir "$stage"
    /bin/rmdir "$lock"
    if [ "$status" -ne 0 ]; then
      echo "Adoption failed with the previous helper pair retained. Keep runtime stopped and inspect the reported failure before retrying." >&2
    fi
    exit "$status"
  }
  trap finish_adoption EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  /usr/bin/install -o root -g wheel -m 600 "$archive_input" "$stage/runtime.tar"
  check_digest "$stage/runtime.tar" "$archive_sha256"
  write_helpers
  check_digest "$stage/control" "$new_control"
  check_digest "$stage/maintain" "$new_maintain"
  for target in control maintain; do
    /bin/sh -n "$stage/$target"
    /usr/bin/install -o root -g wheel -m 755 "$helpers/$label-$target" "$stage/old-$target"
    /bin/chmod 755 "$stage/$target"
  done
  check_helper "$stage/old-control" "$old_control"
  check_helper "$stage/old-maintain" "$old_maintain"
  candidate="$(as_service /usr/bin/mktemp -d "$service_home/adoption-candidate.XXXXXX")"
  as_service /usr/bin/tar -xf - -C "$candidate" < "$stage/runtime.tar"
  for required in grogu/protected/maintain.ts grogu/protected/main.ts scripts/tsx.mjs pnpm-lock.yaml protected-client/index.html; do
    [ -f "$candidate/$required" ] && [ ! -L "$candidate/$required" ] || {
      echo "The candidate archive is incomplete. Keep runtime stopped." >&2; exit 65;
    }
  done
  (
    cd "$candidate"
    as_service "$service_home/runtime/node/bin/node" \
      "$service_home/runtime/pnpm/lib/node_modules/pnpm/bin/pnpm.mjs" install --frozen-lockfile --ignore-scripts
  )
  candidate_check() {
    (
      cd "$1"
      as_service /usr/bin/env \
        OPENCLAW_STATE_DIR="$service_home/state" OPENCLAW_CONFIG_PATH="$service_home/config/openclaw.json" \
        OPENCLAW_PROTECTED_STORAGE_KEY_FILE="$service_home/secrets/storage-key" \
        "$service_home/runtime/node/bin/node" --import "$1/scripts/tsx.mjs" \
        "$1/grogu/protected/maintain.ts" release-check
    )
  }
  candidate_check "$candidate"
  require_stopped
  check_installed_helpers
  /usr/bin/sudo -u "$service_user" "$helpers/$label-maintain" receive < "$stage/runtime.tar"
  check_digest "$service_home/inbox/runtime.tar" "$archive_sha256"
  # A failed old updater may still own its rename/rollback files. Never clean those here.
  retain_custody=1
  /usr/bin/sudo -u "$service_user" "$helpers/$label-maintain" update
  retain_custody=0
  /usr/bin/sudo -u "$service_user" "$helpers/$label-maintain" dependencies
  # The predecessor's run launcher drops the storage-key environment.
  candidate_check "$service_home/service"
  require_stopped
  check_installed_helpers
  helpers_changed=1
  /bin/mv -f "$stage/control" "$helpers/$label-control"
  /bin/mv -f "$stage/maintain" "$helpers/$label-maintain"
  check_helper "$helpers/$label-control" "$new_control"
  check_helper "$helpers/$label-maintain" "$new_maintain"
  echo "Adopted the checked runtime and the two fixed helpers. Runtime remains stopped; sudo policy and other service files were not changed."
}

write_definitions() {
  write_launchers
  write_helpers
  for target in runtime tunnel; do
    process_type=Background
    if [ "$target" = runtime ]; then
      process_type=Interactive
    fi
    cat > "$stage/$target.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label.$target</string>
<key>UserName</key><string>$service_user</string>
<key>GroupName</key><string>$service_user</string>
<key>WorkingDirectory</key><string>$service_home/service</string>
<key>ProgramArguments</key><array><string>/usr/bin/env</string><string>-i</string><string>HOME=$service_home</string><string>PATH=/usr/bin:/bin:/usr/sbin:/sbin</string><string>$helpers/$label-$target</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ProcessType</key><string>$process_type</string>
<key>ThrottleInterval</key><integer>30</integer>
<key>ExitTimeOut</key><integer>120</integer>
</dict></plist>
PLIST
    plutil -lint "$stage/$target.plist" >/dev/null
  done
  printf '%s\n' \
    "$operator ALL=(root) NOPASSWD: $helpers/$label-control" \
    "$operator ALL=($service_user) NOPASSWD: $helpers/$label-maintain" > "$stage/sudoers"
  for target in runtime tunnel control maintain; do
    /bin/sh -n "$stage/$target"
  done
}

check_archive() {
  local directory="$1" name="$2" expected actual
  require_input "$directory/payload.sha256" "Build the release files" || return "$?"
  require_input "$directory/$name" "Build the release files" || return "$?"
  expected="$(awk -v name="$name" '$2 == name { print $1 }' "$directory/payload.sha256")"
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]] &&
    actual="$(shasum -a 256 < "$directory/$name")" && [ "${actual%% *}" = "$expected" ] || {
      printf 'Wrong SHA-256 for %s. Use the files and checksum list from the same reviewed build.\n' "$name" >&2
      return 65
    }
}
check_worker_inputs() {
  local directory="$staging_dir/worker" pins file expected limit actual source_dir size
  if ! private_stage "$directory"; then
    echo "Build the six guest files in the operator-owned worker directory, mode 0700." >&2
    return 66
  fi
  source_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
  require_input "$staging_dir/guest-build.json" "Complete the qualified guest build" || return "$?"
  pins="$(/usr/bin/python3 -B -I -S - "$source_dir/member-worker-install.py" "$staging_dir" <<'PY'
import os
import runpy
import sys

installer = runpy.run_path(sys.argv[1])
fd = os.open(sys.argv[2], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    _, record = installer["read_guest_build"](fd, os.getuid())
finally:
    os.close(fd)
for file, digest in record["pins"].items():
    print(file, digest, installer["LIMITS"][file])
PY
  )" || { echo "Cannot read the private guest build record." >&2; return 65; }
  while read -r file expected limit; do
    require_input "$directory/$file" "Build the guest files" || return "$?"
    if ! size="$(stat -f '%z' "$directory/$file")" || [ "$size" -gt "$limit" ] ||
      ! actual="$(shasum -a 256 < "$directory/$file")" || [ "${actual%% *}" != "$expected" ]; then
      printf 'Wrong size or SHA-256 for %s. Compare it with the reviewed guest build record.\n' "$file" >&2
      return 65
    fi
  done <<< "$pins"
}
check_release_pair() {
  local revision source_dir
  source_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
  revision="$(/usr/bin/git -C "$source_dir" rev-parse HEAD 2>/dev/null)" || {
    echo "Run the setup check from the reviewed backend checkout." >&2; return 65;
  }
  /usr/bin/python3 -B -I -S - "$staging_dir" "$source_dir/member-worker-install.py" "$revision" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import tarfile

stage = Path(sys.argv[1])
root = stage / "release"
installer = runpy.run_path(sys.argv[2])
try:
    fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        record_bytes, record = installer["read_guest_build"](fd, os.getuid())
    finally:
        os.close(fd)
    if record["sourceCommit"] != sys.argv[3]:
        raise ValueError
    with (root / "backend.tgz").open("rb") as archive:
        sealed_bytes, _, manifest = installer["sealed_guest"](archive, sys.argv[3])
    if sealed_bytes != record_bytes:
        raise ValueError
    with tarfile.open(root / "entry.tar", "r:") as archive:
        members = archive.getmembers()
        if len(members) != 2 or {m.name for m in members} != {"entry.mjs", "release.mjs"}:
            raise ValueError
        digests = {}
        for member in members:
            if not member.isfile() or not 0 < member.size <= 16 * 1024**2:
                raise ValueError
            banner, separator, body = archive.extractfile(member).read().partition(b"\n")
            if not separator or f"// grogu-entry-source: {sys.argv[3]}".encode() not in banner:
                raise ValueError
            digests[member.name.removesuffix(".mjs") + "Sha256"] = hashlib.sha256(body).hexdigest()
    if manifest != {
        "kind": "backend",
        "sourceCommit": sys.argv[3],
        "entry": digests,
        "guestPins": record["pins"],
        "guestBuildSha256": hashlib.sha256(record_bytes).hexdigest(),
    }:
        raise ValueError
except (OSError, ValueError, EOFError, installer["Refused"], tarfile.TarError):
    sys.exit("Release archives do not match this checkout and its guest build. Seal the reviewed backend and entry together.")
PY
}
setup_http_ready() {
  local status
  status="$(/usr/bin/curl -q --noproxy '*' --silent --max-time 5 \
    --output /dev/null --write-out '%{http_code}' "$1")" && [ "$status" = 200 ]
}
check_setup_steps() {
  staging_location
  [ "$(id -u)" -ne 0 ] && [ "$(id -u)" = "$operator_uid" ] || {
    echo "Run the setup check as the named operator, without sudo." >&2; return 77;
  }
  if ! /usr/bin/xcode-select -p >/dev/null 2>&1; then
    echo "Install the Xcode Command Line Tools before setup." >&2
    return 69
  fi
  if ! id "$service_user" >/dev/null 2>&1; then
    if [[ "$staging_dir" != /* ]] || ! private_stage "$staging_dir"; then
      echo "Create the operator-owned staging directory, mode 0700, without links. Use its absolute path." >&2
      return 77
    fi
    check_deploy_inputs || return "$?"
    /usr/bin/python3 -B -I -S - "$staging_dir/cloudflare-deploy.json" <<'PY' || return 65
import json
import re
import sys
from pathlib import Path

try:
    with Path(sys.argv[1]).open("rb") as source:
        data = source.read(65537)
    if len(data) > 65536:
        raise ValueError
    config = json.loads(data)
    if not isinstance(config, dict):
        raise ValueError
except (OSError, ValueError):
    sys.exit("Invalid cloudflare-deploy.json. Use the setup example.")

origin = r"https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?"
checks = {
    "origin": origin,
    "accessIssuer": r"https://[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com",
    "accessAudience": r"[0-9a-fA-F]{64}",
}
if "filesOrigin" in config:
    checks["filesOrigin"] = origin
for name, pattern in checks.items():
    value = config.get(name)
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        sys.exit(f"Invalid {name} in cloudflare-deploy.json. Use the setup example.")
if config.get("filesOrigin") == config["origin"]:
    sys.exit("Use a different hostname for filesOrigin, or omit it.")
PY
    require_input "$staging_dir/copilot-requests-pat" "Prepare private configuration" || return "$?"
    if ! private_stage "$staging_dir/release"; then
      echo "Build the reviewed backend and app. Seal them in the private release directory." >&2
      return 66
    fi
    check_archive "$staging_dir/release" backend.tgz || return "$?"
    check_archive "$staging_dir/release" entry.tar || return "$?"
    check_release_pair || return 65
    check_worker_inputs || return "$?"
    echo "Staged inputs passed. Next: run the administrator install in Set up an Alcove host." >&2
    return 75
  fi
  if [ ! -x "$helpers/$label-control" ] || [ ! -x "$helpers/$label-maintain" ]; then
    echo "The service account exists without its control helpers. Inspect the partial install; do not provision again." >&2
    return 73
  fi
  if [ ! -f "/Library/LaunchDaemons/$label.entry.plist" ]; then
    echo "Next: finish runtime provisioning and owner admission, then install the stable entry." >&2
    return 75
  fi
  if ! /bin/launchctl print system/ai.grogu.member-worker >/dev/null 2>&1; then
    echo "Next: install and start the reviewed member worker. If it was installed, inspect its status first." >&2
    return 75
  fi
  if ! setup_http_ready http://127.0.0.1:19789/healthz ||
    ! setup_http_ready http://127.0.0.1:19790/ready; then
    echo "The entry or tunnel is not ready. Inspect the installed services before retrying setup." >&2
    return 75
  fi
  echo "Local services answered. Next: sign in through Cloudflare and prove a saved chat and member access in the app."
}

if [ "$mode" = check-setup ]; then
  check_setup_steps
  exit
fi
if [ "$mode" = render ]; then
  [ -n "$render_dir" ] && mkdir -- "$render_dir" || {
    echo "Choose a new output directory inside an existing private directory." >&2; exit 73;
  }
  stage="$render_dir"
  write_definitions
  echo "Rendered initial bootstrap definitions. No system files were installed."
  exit 0
fi
require_private_staging
if [ "$mode" = install-policy-helper ] || [ "$mode" = update-policy-helper ]; then
  install_policy_helper
  exit 0
fi
if [ "$mode" = adopt-release-check ]; then
  adopt_release_check
  exit 0
fi
provision_install
write_definitions
/usr/sbin/visudo -cf "$stage/sudoers" >/dev/null
for target in runtime tunnel control maintain; do
  install -o root -g wheel -m 755 "$stage/$target" "$helpers/$label-$target"
done
for target in runtime tunnel; do
  install -o root -g wheel -m 644 "$stage/$target.plist" "/Library/LaunchDaemons/$label.$target.plist"
done
install -o root -g wheel -m 440 "$stage/sudoers" "$sudoers"
cat "$tunnel_input" | as_service /usr/bin/cmp -s - "$service_home/secrets/tunnel-token"
cat "$sparky_input" | as_service /usr/bin/cmp -s - "$service_home/secrets/sparky-key"
/usr/bin/sudo -u "$operator" /bin/rm "$tunnel_input" "$sparky_input"
echo "Provisioned $service_user with private state. Neither service is active."
echo "Install the reviewed runtime, Node, dependencies, and configuration through the service account."
echo "Start only the prepared runtime and tunnel with $helpers/$label-control."
echo "The staging secret copies were removed after the isolated copies matched."
