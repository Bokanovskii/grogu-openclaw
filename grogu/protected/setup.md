# Set up an Alcove host

Use a dedicated Apple silicon Mac and your own accounts. Install on a new
service Mac only. For a paired release, use a clean checkout and private staging
on the build Mac. Follow only [Build the guest files](#build-the-guest-files)
here, then return to [release cutover](release-cutover.md).

Run the commands in Bash. Start in the backend checkout. Set `APP` to the
absolute path of the Alcove web app checkout. Use both reviewed source revisions.
Get access to the [private app repository](https://github.com/Bokanovskii/Alcove)
before you clone it. Use [local development](../development.md) for work that
does not need an installed service.

## Prepare the Mac

Install the Xcode Command Line Tools, Node 26.12.1, pnpm 12.15.0, and Python
3.11 or later with pip. Use the app checkout's documented Node version for
the app build. Keep at least 65 GiB free after staging the build files.
Use a named administrator account. Keep the service Mac awake while Alcove runs.

Create a private staging directory outside both checkouts. Run `check_setup`
after each section. It reports the next action and does not install anything.
It returns zero when the local entry and tunnel answer and the worker job is
loaded. It cannot prove an external sign-in or a model reply.

```sh
set -e
umask 077
OPERATOR="$(id -un)"
STAGE="$HOME/.config/grogu-protected/staging"
mkdir -p "$STAGE"
chmod 700 "$STAGE"
check_setup() {
  /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
    --operator "$OPERATOR" --staging-dir "$STAGE" --check-setup
}
check_setup || :
```

## Prepare private configuration

Create a Cloudflare Tunnel and a DNS hostname for the private app. Route the
tunnel to `http://127.0.0.1:19789`. Create a Cloudflare Access application for
the app hostname. Allow only the intended owner at first.

Copy the [example configuration](../deploy/cloudflare-deploy.example.json) to
`$STAGE/cloudflare-deploy.json`. Replace each placeholder with the value from
Cloudflare. Use an HTTPS origin with no path or trailing slash.
The Access audience is 64 hexadecimal digits.
Create these separate files in `$STAGE`:

| File                       | Contents                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflared-tunnel-token` | The Cloudflare Tunnel connector token.                                                                                                                                                   |
| `copilot-requests-pat`     | A [fine-grained GitHub credential](model-accounts.md#chat-fallback-and-server-model-accounts) for delegated requests. It must not read the private repository used for the denial check. |

Use mode `0600` with no extended ACLs for all three files. Run `check_setup`
before and after entering credentials. Do not put secrets or installation values
in Git, build archives, or chat. Ask the operator to enter them in the
private files. Choose a real private GitHub repository that the scoped
credential cannot read. The server tests that denial at startup. A member's
own Copilot sign-in is separate.

## Build the guest files

Run as the operator, without sudo. Use a Git version that supports
`git archive --mtime`. If you build for a paired release, start in the clean
backend checkout at the approved release revision. Use the tools and free space
listed in [Prepare the Mac](#prepare-the-mac). Create fresh private staging
outside both checkouts:

```sh
set -e
umask 077
STAGE="$(mktemp -d "$HOME/alcove-guest.XXXXXX")"
```

First build the Linux image in a disposable native Linux guest.
The guest uses pinned public packages and has no network.
The source commands below assume that the pinned downloads are available.
If a download is missing or its hash differs, stop. Do not substitute a new
package or skip a hash. The two repos do not contain copies of those downloads.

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

For a new installation, run:

```sh
python3 -B -I -S grogu/deploy/compose-member-worker-service.py "$STAGE/worker" \
  --fresh-install --owner-copilot --build-stage "$STAGE"
```

For a paired release, run the command below instead. Ask the release operator
for the [captures from the same settled worker](member-worker-installation.md#fixed-member-worker-installation).
Copy the receipt to `$STAGE/predecessor-receipt.plist` with mode `0600`.
Copy the active control image to `$STAGE/predecessor-control.iso`.

```sh
python3 -B -I -S grogu/deploy/compose-member-worker-service.py "$STAGE/worker" \
  --predecessor-control-stdin --predecessor-receipt "$STAGE/predecessor-receipt.plist" \
  --owner-copilot --build-stage "$STAGE" < "$STAGE/predecessor-control.iso"
```

Review `guest-build.json`. It records the revision, build inputs, tool
versions, proof hash, and all six file hashes. Keep this record in the private
directory. Do not commit it.

On one Apple silicon Mac, the guest build took about 12 minutes.
Downloads took 3 minutes. The package plan took 2 minutes.
The image build and its separate proof took 3 minutes each.
Composition took about 1 minute. These times do not include a build queue.

## Build the release files

Install the [storage helper](../README.md#install-the-storage-helper-and-sampler)
before the backend build. Do not load the sampler yet. Use the pinned tools
from the [build tool setup](../README.md#provision-the-build-cache-tools). Use a clean
backend checkout at the same reviewed revision as the guest build.

In the app checkout, select its documented Node version. Run
`pnpm install --frozen-lockfile` and `pnpm build`. Return to the backend checkout
and select Node 26.12.1.

```sh
pnpm install --frozen-lockfile
BACKEND_SHA="$(git rev-parse HEAD)"
bash grogu/deploy/build-protected-backend.sh "$BACKEND_SHA"
bash grogu/deploy/seal-protected-backend.sh "$BACKEND_SHA" "$STAGE/release" "$STAGE" "$APP/dist"
check_setup || :
```

Continue only if the check says that the staged inputs passed. Keep the
checksums from the reviewed build. Do not edit them to admit different files.

## Install the host and admit the owner

Ask the administrator to authorize the install on this Mac. The bootstrap
creates the service account and storage key. Do not create either by hand.

```sh
SERVICE_HOME=/Users/groguProtected
HELPERS=/Library/PrivilegedHelperTools
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator "$OPERATOR" --staging-dir "$STAGE"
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

Set `ownerCopilotDelegationPrivateRepository` in `config/protected.json`
under the service home to the private repository chosen above.
Keep the file owned by the service account with mode `0600`.
Initialize the encrypted databases before you start the runtime:

```sh
maintain run provision-storage-key
```

GitHub Copilot models do not need a Sparky account. To enable Sparky, create
`secrets/sparky.json` under the service home before you start the runtime.
Set `baseUrl` to the provider's HTTPS base URL and `apiKey` to its credential.
The service account must own the file with mode `0600`. Leave the file absent
if you do not use Sparky. The runtime reads it at startup.

Start the tunnel. In the browser, open `https://<app-hostname>/cdn-cgi/access/get-identity`.
Sign in to Cloudflare Access as the owner. Read the `user_uuid` field from
Cloudflare's identity response. This is the Access subject, not an email address.
Do not copy the full response into chat.

```sh
sudo -n "$HELPERS/ai.grogu.protected-control" start tunnel
```

Set `OWNER_SUBJECT` to the verified UUID. Admit the owner and start the runtime.
Wait for `http://127.0.0.1:19789/healthz` to return 200.

```sh
maintain run add-subject "$OWNER_SUBJECT"
maintain run set-owner "$OWNER_SUBJECT"
sudo -n "$HELPERS/ai.grogu.protected-control" start runtime
```

Set `ENTRY_SHA` to the reviewed `entry.tar` digest from `payload.sha256`.
Install the stable entry before the worker. The worker changes the group and
permissions of the service home.

```sh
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

Install the [storage sampler](../README.md#install-the-storage-helper-and-sampler)
after the services are ready. Remove the private staging copies of secrets and
settled build files. Keep the service storage key under its installed custody.
Do not reuse another host's key or restore data under a new key.

Use [local development](../development.md) to make a change. Use
[release cutover](release-cutover.md) to deploy a reviewed change.
Use [the software factory workflow](../agent-workflow.md#start-the-software-factory)
to start a coordinator and recurring checks.
The stable entry serves the app. It needs no separate Cloudflare Pages site.
Keep [optional integrations](connections-and-readiness.md) out of basic setup.
