# Set up an Alcove host

Install on a dedicated Apple silicon Mac. Gather these prerequisites before you start:

- A named Mac administrator account, network access for pinned downloads, and at least 65 GiB free after staging the build files.
- A GitHub account with read access to the [private app repository](https://github.com/Bokanovskii/Alcove) and a GitHub Copilot account for the first chat.
- A Cloudflare Zero Trust account, a domain managed by Cloudflare, an app hostname, and an identity that can sign in to Cloudflare Access.
- A Cloudflare Tunnel connector token and the values for the app's Access configuration.
- A [fine-grained GitHub credential](model-accounts.md#chat-fallback-and-server-model-accounts) for delegated requests and a private repository that the credential cannot read.

## Prepare the Mac

Install the Xcode Command Line Tools, Python 3.11 or later with pip, and `zstd`.
Install a Git version that supports `git archive --mtime`.
Install Node 24 for the app and Node 26.12.1 for the backend.
Make pnpm 12.15.0 available with both versions of Node.
Keep the Mac awake while Alcove runs.

Clone both repositories at the reviewed revisions and keep both checkouts clean.
Start a Bash session in the backend checkout with Node 26.12.1 active.
Set `APP` to the absolute path of the app checkout.
Use one private staging directory outside both checkouts.
Run all commands in the same Bash session.

```sh
set -e
umask 077
OPERATOR="$(id -un)"
STAGE="$(mktemp -d "$HOME/alcove-setup.XXXXXX")"
check_setup() {
  /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
    --operator "$OPERATOR" --staging-dir "$STAGE" --check-setup
}
```

## Prepare private configuration

Create a Cloudflare Tunnel and a DNS hostname for the private app. Route the
tunnel to `http://127.0.0.1:19789`. Create a Cloudflare Access application for
the app hostname. Allow only the intended owner at first.

Copy the [example configuration](../deploy/cloudflare-deploy.example.json):

```sh
cp grogu/deploy/cloudflare-deploy.example.json "$STAGE/cloudflare-deploy.json"
```

Replace each placeholder with the value from Cloudflare.
Use an HTTPS origin with no path or trailing slash.
The Access audience is 64 hexadecimal digits.
Create these separate files in `$STAGE`:

| File                       | Contents                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflared-tunnel-token` | The Cloudflare Tunnel connector token.                                                                                                                                                   |
| `copilot-requests-pat`     | A [fine-grained GitHub credential](model-accounts.md#chat-fallback-and-server-model-accounts) for delegated requests. It must not read the private repository used for the denial check. |

Use mode `0600` with no extended ACLs for all three files.
Ask the operator to enter the values directly in the private files.
Do not put the values in Git, build archives, or chat.
The server tests repository denial at startup. A member's Copilot sign-in is separate.

## Build the guest files

Run as the operator, without sudo. Keep the same `STAGE` from [Prepare the Mac](#prepare-the-mac).
For a paired release, use the [paired build instructions](#compose-for-a-paired-release).

`prepare-artifacts.py` downloads and checks the pinned inputs on the Mac.
The `member-worker` commands start temporary Linux guests without network access.
If a download is missing or its hash differs, stop.
Do not substitute a package or skip a hash.

```sh
BACKEND_SHA="$(git rev-parse HEAD)"
hash_file() { shasum -a 256 < "$1" | cut -d ' ' -f 1; }
git archive --format=tar --mtime=2020-01-01T00:00:00Z "$BACKEND_SHA:grogu/member-runtime" -- . \
  ':(exclude)copilot-native-prompt-parity.test.mjs' \
  ':(exclude)copilot-native-sparky.test.mjs' \
  ':(exclude)send-path-invariants.test.mjs' > "$STAGE/recipe.tar"
python3 grogu/member-runtime/prepare-artifacts.py "$STAGE/inputs"
COPYFILE_DISABLE=1 tar -cf "$STAGE/inputs.tar" -C "$STAGE/inputs" .
prepare_guest() {
  python3 -B -I -S grogu/deploy/member-worker-prepare.py "$1" &&
    bash grogu/deploy/member-worker-build.sh "$1" &&
    python3 -B -I -S grogu/deploy/member-worker-media.py "$1" "$2" \
      --inputs "$STAGE/inputs.tar" --inputs-sha256 "$(hash_file "$STAGE/inputs.tar")" \
      --recipe "$STAGE/recipe.tar"
}
prepare_guest "$STAGE/plan" apt-plan
"$STAGE/plan/member-worker" "$STAGE/plan" 600 --control apt-plan
python3 -B -I -S grogu/deploy/member-worker-media.py "$STAGE/plan" apt-plan --export-plan
python3 grogu/member-runtime/prepare-artifacts.py "$STAGE/inputs" \
  --apt-plan "$STAGE/plan/apt-plan.txt"
COPYFILE_DISABLE=1 tar -cf "$STAGE/inputs.tar" -C "$STAGE/inputs" .
prepare_guest "$STAGE/image" runtime
"$STAGE/image/member-worker" "$STAGE/image" 1200 --control runtime
```

Run the image content and isolation proof on the exact archive. The archive
hash is not the image manifest digest. Stop if the proof fails.

```sh
OCI="$STAGE/image/runtime.oci.tar"
OCI_DIGEST="$(python3 -c 'import json, sys; print(json.load(sys.stdin)["evidence"]["imageDigest"])' \
  < "$STAGE/image/control-report.json")"
python3 -B -I -S grogu/deploy/member-worker-prepare.py "$STAGE/image-proof"
bash grogu/deploy/member-worker-build.sh "$STAGE/image-proof"
python3 -B -I -S grogu/deploy/member-worker-media.py "$STAGE/image-proof" proof \
  --inputs "$OCI" --inputs-sha256 "$(hash_file "$OCI")" --image-digest "$OCI_DIGEST"
"$STAGE/image-proof/member-worker" "$STAGE/image-proof" 180 --control proof
```

Compose the six files from the same clean checkout. The composer checks the
build and proof reports before it writes `guest-build.json`.

```sh
python3 -B -I -S grogu/deploy/compose-member-worker-service.py "$STAGE/worker" \
  --fresh-install --owner-copilot --build-stage "$STAGE"
```

Review `$STAGE/guest-build.json`. It records the revision, inputs, tool versions, and file hashes.
Keep it in the private directory. Do not commit it.

## Build the release files

In the app checkout, select Node 24. Use the commands for your Node version manager.

```sh
cd "$APP"
pnpm install --frozen-lockfile
pnpm build
cd -
```

Back in the backend checkout, select Node 26.12.1.

```sh
pnpm install --frozen-lockfile
BACKEND_SHA="$(git rev-parse HEAD)"
bash grogu/deploy/build-protected-backend.sh "$BACKEND_SHA" --fresh-install "$STAGE"
bash grogu/deploy/seal-protected-backend.sh "$BACKEND_SHA" "$STAGE/release" "$STAGE" "$APP/dist"
check_setup || test "$?" -eq 75
```

Continue only if the check prints `Staged inputs passed.` The check returns status 75 until setup is complete.
Keep the checksums from the reviewed build. Do not edit them to admit different files.

## Install the host and admit the owner

Ask the administrator to authorize the install on this Mac. The bootstrap
creates the service account and storage key. Do not create either by hand.

```sh
SERVICE_HOME=/Users/groguProtected
HELPERS=/Library/PrivilegedHelperTools
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator "$OPERATOR" --staging-dir "$STAGE"
sudo install -o root -g wheel -m 0555 grogu/deploy/host-storage-cleanup.py \
  "$HELPERS/ai.grogu.host-storage.py"
maintain() {
  sudo -n -u groguProtected "$HELPERS/ai.grogu.protected-maintain" "$@"
}
maintain provision-node
maintain receive < "$STAGE/release/backend.tgz"
maintain install
maintain dependencies
maintain run init --deploy-json "$SERVICE_HOME/config/cloudflare-deploy.json"
sudo install -o groguProtected -g groguProtected -m 600 \
  "$STAGE/copilot-requests-pat" "$SERVICE_HOME/secrets/copilot-requests-pat"
```

Set `ownerCopilotDelegationPrivateRepository` in `$SERVICE_HOME/config/protected.json`
to the private repository chosen above. Use `OWNER/REPOSITORY`, for example
`"example-org/private-repo"`. Do not use a URL or add `.git`.
Keep the file owned by the service account with mode `0600`.
Initialize the encrypted databases before you start the runtime:

```sh
maintain run provision-storage-key
```

Start the tunnel:

```sh
sudo -n "$HELPERS/ai.grogu.protected-control" start tunnel
```

In the browser, open `https://<app-hostname>/cdn-cgi/access/get-identity`.
Sign in to Cloudflare Access as the owner. Read the `user_uuid` field from the response.
This is the Access subject, not an email address. Do not copy the full response into chat.

Set `OWNER_SUBJECT` to the verified UUID. Admit the owner and start the runtime.
Wait for `http://127.0.0.1:19789/healthz` to return 200.

```sh
maintain run add-subject "$OWNER_SUBJECT"
maintain run set-owner "$OWNER_SUBJECT"
sudo -n "$HELPERS/ai.grogu.protected-control" start runtime
```

Install the stable entry before the worker. The worker changes the group and
permissions of the service home.

```sh
ENTRY_SHA="$(awk '$2 == "entry.tar" {print $1}' "$STAGE/release/payload.sha256")"
sudo /bin/bash grogu/deploy/protected-release-bootstrap-macos.sh \
  "$OPERATOR" "$STAGE/release/entry.tar" "$ENTRY_SHA"
```

## Install the worker and prove the app

Read the [native worker install requirements](member-worker-installation.md#native-administrator-operation).
Make sure the worker account, group, and numeric ID are unused. Review the
installer digest before the administrator installs it. If either staging path
already exists, stop and inspect it instead of overwriting it.

```sh
WORKER_INPUT=/private/var/db/ai.grogu.member-worker-payload
WORKER_INSTALLER=/private/var/db/ai.grogu.member-worker-install.py
sudo mkdir -m 700 "$WORKER_INPUT"
sudo install -o root -g wheel -m 600 grogu/deploy/member-worker-install.py "$WORKER_INSTALLER"
for file in worker kernel initrd seed.iso control.iso root.img; do
  sudo install -o root -g wheel -m 600 "$STAGE/worker/$file" "$WORKER_INPUT/$file"
done
sudo install -o root -g wheel -m 600 "$STAGE/guest-build.json" "$WORKER_INPUT/guest-build.json"
GUEST_BUILD_SHA="$(awk '$2 == "guest-build.json" {print $1}' "$STAGE/release/payload.sha256")"
sudo /usr/bin/python3 -B -I -S "$WORKER_INSTALLER" bootstrap "$GUEST_BUILD_SHA"
sudo "$HELPERS/ai.grogu.member-worker-control" verify
sudo "$HELPERS/ai.grogu.member-worker-control" start
check_setup
```

Sign in through the app hostname. Make sure that an unsigned browser cannot
read the private API. Connect your model account in the app. Send a synthetic
chat and make sure that its reply persists after reload. For the separation
test, add a test identity to the Cloudflare policy and record its Access subject.
Admit that subject through the fixed helper:

```sh
/bin/bash grogu/deploy/protected-bootstrap-macos.sh --operator "$OPERATOR" \
  --add-subject "$TEST_SUBJECT"
```

This step restarts the runtime on the new test installation. Make sure that the
test member cannot read the owner's chat. Remove the test identity after proof.
Use [access invites](invites-and-accounts.md) only after the matching policy
helper is installed.

Provision the [pinned cache tools](../README.md#provision-the-build-cache-tools).
Install the [storage sampler](../README.md#install-the-storage-helper-and-sampler)
after the services are ready. Remove the private staging copies of secrets and
settled build files. Keep the service storage key under its installed custody.
Do not reuse another host's key or restore data under a new key.

Set up [local development](../development.md). Start a coordinator and recurring checks with
[the software factory workflow](../agent-workflow.md#start-the-software-factory).
Use [release cutover](release-cutover.md) to deploy a reviewed change.
The stable entry serves the app. It needs no separate Cloudflare Pages site.
Keep [optional integrations](connections-and-readiness.md) and
[Sparky setup](model-accounts.md#chat-fallback-and-server-model-accounts) out of basic setup.

## Compose for a paired release

Start at the approved release revision in a clean backend checkout on the build Mac.
Use the tools and staging commands in [Prepare the Mac](#prepare-the-mac).
Run the guest build and proof above. Skip the `--fresh-install` composition.
Ask the release operator for the [captures from the same settled worker](member-worker-installation.md#fixed-member-worker-installation).
Copy the receipt to `$STAGE/predecessor-receipt.plist` with mode `0600`.
Copy the active control image to `$STAGE/predecessor-control.iso`.

```sh
python3 -B -I -S grogu/deploy/compose-member-worker-service.py "$STAGE/worker" \
  --predecessor-control-stdin --predecessor-receipt "$STAGE/predecessor-receipt.plist" \
  --owner-copilot --build-stage "$STAGE" < "$STAGE/predecessor-control.iso"
```

Review `$STAGE/guest-build.json` and return to [release cutover](release-cutover.md).
