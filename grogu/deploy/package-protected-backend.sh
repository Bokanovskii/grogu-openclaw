#!/bin/bash
set -euo pipefail
umask 077

if [[ $# != 2 || ! $1 =~ ^[0-9a-f]{40}$ || $2 != /* || ! -d $2 || -L $2 ]]; then
  echo "Usage: package-protected-backend.sh FULL_BACKEND_SHA ABSOLUTE_ARTIFACT_DIR" >&2
  exit 64
fi
revision=$1
artifact=$(cd -- "$2" && pwd -P)
cd "$(git rev-parse --show-toplevel)"
checkout=$(pwd -P)
if [[ $artifact == "$checkout" || $artifact == "$checkout/"* ]]; then
  echo "Keep protected backend artifacts outside the source checkout." >&2
  exit 65
fi
if [[ $(git rev-parse HEAD) != "$revision" || -n $(git status --porcelain --untracked-files=no) ]]; then
  echo "Package the protected backend from the clean reviewed source commit." >&2
  exit 65
fi

[[ -d dist && ! -L dist ]] || { echo "Missing protected build output directory." >&2; exit 65; }
for path in dist/build-info.json dist/grogu-maint.js dist/protected-runtime-source/{manifest.json,source.bin} \
  dist/protected-startup-plugins/manifest.json packages/gateway-protocol/dist/index.mjs \
  "$artifact"/entry/{entry.mjs,release.mjs}; do
  [[ -f $path && ! -L $path ]] || { printf 'Missing package input: %s\n' "$path" >&2; exit 65; }
done
if [[ $(node -p 'require("./dist/build-info.json").commit') != "$revision" ]]; then
  echo "Protected build outputs do not match the reviewed source commit." >&2
  exit 65
fi
for module in entry release; do
  if [[ $(head -1 "$artifact/entry/$module.mjs") != "// grogu-entry-source: $revision" ]]; then
    printf 'Entry module %s does not match the reviewed source commit.\n' "$module" >&2
    exit 65
  fi
done

manifest=$(mktemp -d "$artifact/backend-manifest.XXXXXXXX")
transport="$artifact/backend-$revision.tgz"
staged_transport="$manifest/backend.tgz"
trap 'rm -f -- "$staged_transport" "$manifest/grogu-release.json"; rmdir -- "$manifest"' EXIT
checksum() { tail -n +2 "$1" | shasum -a 256 | cut -d' ' -f1; }
printf '{"kind":"backend","sourceCommit":"%s","entry":{"entrySha256":"%s","releaseSha256":"%s"}}\n' \
  "$revision" "$(checksum "$artifact/entry/entry.mjs")" "$(checksum "$artifact/entry/release.mjs")" \
  > "$manifest/grogu-release.json"
outputs=(dist)
for directory in packages/*/dist grogu/plugins/*/dist; do
  if [[ -d $directory && ! -L $directory ]]; then outputs+=("$directory"); fi
done

excludes=()
while IFS= read -r -d '' item; do
  if [[ ${item%% *} == 120000 ]]; then
    excludes+=(":(exclude,literal)${item#*$'\t'}")
  fi
done < <(git ls-files -s -z)

# Stream reviewed Git objects and compiled outputs without an uncompressed archive.
git archive "$revision" -- . "${excludes[@]}" |
  COPYFILE_DISABLE=1 tar -cf - --exclude '*/node_modules' @- \
    "${outputs[@]}" -C "$manifest" grogu-release.json |
  gzip -n > "$staged_transport"
gzip -t "$staged_transport"
tar -xOf "$staged_transport" grogu-release.json | cmp - "$manifest/grogu-release.json"
node -e 'require("node:fs").linkSync(process.argv[1], process.argv[2])' "$staged_transport" "$transport"
shasum -a 256 "$transport"
