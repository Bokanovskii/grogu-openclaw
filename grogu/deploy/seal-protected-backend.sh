#!/bin/bash
set -euo pipefail
umask 077

if [[ ! ${1-} =~ ^[a-f0-9]{40}$ || $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: bash grogu/deploy/seal-protected-backend.sh FULL_BACKEND_SHA NEW_OUTPUT_DIR [ABSOLUTE_INITIAL_CLIENT_DIST]" >&2
  exit 64
fi
commit="$1"
if [[ "$(git rev-parse HEAD)" != "$commit" || -n "$(git status --porcelain)" ]]; then
  echo "Seal the protected backend from the clean reviewed source commit." >&2
  exit 65
fi
if [[ "$(node -p 'require("./dist/build-info.json").commit')" != "$commit" ]]; then
  echo "Build the protected backend from this commit before sealing it." >&2
  exit 65
fi
client="${3-}"
if [[ -n "$client" && ( "$client" != /* || ! -f "$client/index.html" ) ]]; then
  echo "Select the absolute path of the reviewed initial client build." >&2
  exit 66
fi
if [[ -n "$client" ]]; then
  unsafe="$(find "$client" ! -type f ! -type d -print -quit)"
  if [[ -n "$unsafe" ]]; then
    echo "The initial client build must contain only directories and regular files." >&2
    exit 66
  fi
fi
parent="$(cd -P -- "$(dirname -- "$2")" && pwd)"
out="${parent%/}/$(basename -- "$2")"
checkout="$(git rev-parse --show-toplevel)"
case "$out" in
  "$checkout"|"$checkout"/*)
    echo "Use an output directory outside the backend checkout." >&2
    exit 64 ;;
esac

node --import ./scripts/tsx.mjs --input-type=module -e '
  import { prepareProtectedRuntimeDistribution } from "./grogu/protected/runtime-workers.ts";
  await prepareProtectedRuntimeDistribution(process.cwd());
'
for file in dist/grogu-maint.js dist/protected-runtime-source/{manifest.json,source.bin} \
  dist/protected-startup-plugins/manifest.json packages/gateway-protocol/dist/protected.mjs; do
  [[ -f "$file" ]] || { echo "Missing protected build output: $file" >&2; exit 66; }
done

mkdir -m 700 -- "$out"
mkdir -m 700 "$out/entry"
banner="$(printf '// grogu-entry-source: %s\nimport { createRequire as createEntryRequire } from "node:module"; const require = createEntryRequire(import.meta.url);' "$commit")"
for spec in release-entry-main:entry prepared-release-main:release; do
  node_modules/.bin/esbuild "grogu/protected/${spec%:*}.ts" --bundle --platform=node --format=esm \
    --banner:js="$banner" --outfile="$out/entry/${spec#*:}.mjs"
done
entry="$(tail -n +2 "$out/entry/entry.mjs" | shasum -a 256 | cut -d ' ' -f 1)"
release="$(tail -n +2 "$out/entry/release.mjs" | shasum -a 256 | cut -d ' ' -f 1)"
COPYFILE_DISABLE=1 tar --format ustar -cf "$out/entry.tar" -C "$out/entry" entry.mjs release.mjs
/usr/bin/python3 -B -I -S - "$commit" "$entry" "$release" > "$out/grogu-release.json" <<'PY'
import json
import runpy
import sys

commit, entry, release = sys.argv[1:]
installer = runpy.run_path("grogu/deploy/member-worker-install.py")
print(json.dumps({
    "kind": "backend",
    "sourceCommit": commit,
    "entry": {"entrySha256": entry, "releaseSha256": release},
    "guestPins": installer["production_pins"](),
}))
PY

git archive --format=tar --output="$out/source.tar" "$commit"
excludes=()
while IFS= read -r -d '' item; do
  if [[ ${item%% *} == 120000 ]]; then excludes+=(--exclude "${item#*$'\t'}"); fi
done < <(git ls-files -s -z)
outputs=(dist)
for directory in packages/*/dist grogu/plugins/*/dist; do
  if [[ -d "$directory" && ! -L "$directory" ]]; then outputs+=("$directory"); fi
done
COPYFILE_DISABLE=1 tar -cf "$out/backend.tar" ${excludes[@]+"${excludes[@]}"} "@$out/source.tar"
COPYFILE_DISABLE=1 tar -rf "$out/backend.tar" --exclude '*/node_modules' "${outputs[@]}" -C "$out" grogu-release.json
if [[ -n "$client" ]]; then
  # The stable entry copies this tree from the initial service checkout.
  ln -s "$client" "$out/protected-client"
  COPYFILE_DISABLE=1 tar -rHf "$out/backend.tar" -C "$out" protected-client
  rm "$out/protected-client"
fi
gzip -n -c "$out/backend.tar" > "$out/backend.tgz"
gzip -t "$out/backend.tgz"
rm "$out/source.tar" "$out/backend.tar"
(cd "$out" && shasum -a 256 backend.tgz entry.tar entry/entry.mjs entry/release.mjs grogu-release.json | tee payload.sha256)
