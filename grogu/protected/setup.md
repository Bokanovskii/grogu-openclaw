# Set up an Alcove host

Install Alcove on a dedicated Apple silicon Mac.
Use [local development](../development.md) for work that needs no live accounts.

Run the write steps only on the new service Mac. For an existing installation,
use [release cutover](release-cutover.md).

## 1. Prepare the Mac and accounts

Install macOS and the Xcode Command Line Tools. Use a named administrator
for installation. Keep the service account separate. The
[bootstrap](../deploy/protected-bootstrap-macos.sh) creates `groguProtected`,
its private home, its storage key, and the fixed service helpers. Do not create
that account by hand. The [member worker installer](member-worker-installation.md)
owns the worker identity, group access, and Linux guest.

Keep the Mac awake while the service must run. If you need remote maintenance,
restrict SSH to approved operators on a private network. Tailscale is one
option. It is not part of app ingress. Set a process for macOS security updates
and power recovery. If you enable FileVault, plan for disk unlock after a reboot.

## 2. Create external configuration

Create a Cloudflare Tunnel, a DNS hostname for the private app, and a
Cloudflare Access application for that hostname. Route ingress to
`http://127.0.0.1:19789`. Start with an allow policy for only the intended owner.
Leave any public exception off until you enable the
[access request route](runtime-access.md). If you serve saved files on a second
origin, protect it as described in the [file serving contract](chat-files.md).

Use a private staging directory with mode `0700`. Put each input in an
operator-owned regular file with mode `0600`.

| Input                          | Where it comes from                                                                                                                                                                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflared-tunnel-token`     | The Cloudflare Tunnel connector token.                                                                                                                                                                                                                                                                         |
| `cloudflare-deploy.json`       | Set `origin` to the app HTTPS origin, without a path or trailing slash. Use `filesOrigin` only for a separate files hostname. Add `accessIssuer`, `accessAudience`, `tunnelId`, `accountId`, `accessAppId`, and `port: 19789`. Obtain the issuer, audience, and IDs from Cloudflare.                           |
| `sparky-api-key`               | The credential from the configured Sparky provider. The launcher reads the installed copy as `SPARKY_API_KEY`.                                                                                                                                                                                                 |
| `copilot-requests-pat`         | The scoped GitHub credential described in [model accounts and delegation](model-accounts.md). Put it in the service account's `secrets` directory after bootstrap. Runtime startup tests that this credential cannot read the designated private repository. This is separate from a member's Copilot sign-in. |
| `protected-policy-config.json` | For owner-managed admission, prepare the dedicated policy and token described in [Cloudflare policy helper](policy-helper.md).                                                                                                                                                                                 |

Never commit these files. The hostname, Access subject IDs, and account IDs
also belong to the installation. Do not copy them from another host.

## 3. Prepare and install the reviewed artifacts

Start with the [release artifact instructions](release-entry.md#prepare-exact-artifacts).
Use the backend checkout's pinned Node and pnpm versions. Build the client from a reviewed [Alcove revision](https://github.com/Bokanovskii/Alcove).
Pass its absolute `dist` path to the backend seal command for the first install.
Do not put credentials or state in either archive.

Set `STAGE` to the private staging directory and `RUNTIME_ARCHIVE` to the
absolute path of the reviewed backend archive. Run these commands from the
backend checkout as the named administrator:

```sh
OPERATOR="$(id -un)"
SERVICE_HOME=/Users/groguProtected
HELPERS=/Library/PrivilegedHelperTools
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator "$OPERATOR" --staging-dir "$STAGE"
maintain() {
  sudo -n -u groguProtected "$HELPERS/ai.grogu.protected-maintain" "$@"
}
maintain provision-node
maintain receive < "$RUNTIME_ARCHIVE"
maintain install
maintain dependencies
maintain run init --deploy-json "$SERVICE_HOME/config/cloudflare-deploy.json"
```

As the administrator, install the private `copilot-requests-pat` file into
`$SERVICE_HOME/secrets/` with service ownership and mode `0600`.
Set `ownerCopilotDelegationPrivateRepository` in `config/protected.json` to
your designated private repository. Preserve the file's service ownership
and mode `0600`. Install the [policy helper](policy-helper.md#fixed-policy-helper)
if the owner will manage access from the app.

## 4. Admit the owner and prove service readiness

Start the tunnel and sign in to Cloudflare Access as the owner. Alcove
does not yet admit any app requests. Get the subject UUID from the
verified Access JWT's `sub` claim on your own device. Do not copy the token
to an online decoder or use an email address in place of the UUID.
Set `OWNER_SUBJECT` to that UUID.

```sh
sudo -n "$HELPERS/ai.grogu.protected-control" start tunnel
maintain run add-subject "$OWNER_SUBJECT"
maintain run set-owner "$OWNER_SUBJECT"
sudo -n "$HELPERS/ai.grogu.protected-control" start runtime
```

Wait for `http://127.0.0.1:19789/healthz` to return `200`. Follow
[stable entry adoption](release-entry.md#adopt-the-stable-entry-once) with
the entry archive from the same backend revision. Do not install the worker
before adoption. It changes the service home's group and permissions.

Install the reviewed member worker using the
[member worker installation guide](member-worker-installation.md). Install
the [host storage helper and sampler](../README.md#install-the-storage-helper-and-sampler) before operating
release and proof workloads.

Make sure the entry answers `/healthz` on port 19789 and the tunnel answers
`/ready` on port 19790. Sign in as the owner through the app hostname. Check
that a session without an Access login cannot open the private API. Send one
synthetic chat as the owner and make sure the reply saves after reload.
Use [access invites](invites-and-accounts.md) to admit a test member.
Do not treat a loopback health response as proof of sign-in or a model reply.
For later updates, use the [release cutover](release-cutover.md) helper.
The entry serves the app. It needs no separate Cloudflare Pages deployment.

## 5. Decide what to enable or retain

Web Push creates VAPID keys, which identify the push sender, when needed. Treat
them as service state. Do not reuse another host's keys. On a custom app origin,
leave owner Gmail disabled: its OAuth callback is tied to the original
deployment. On that deployment, follow
[Gmail sign-in and credential custody](personal-gmail-connection.md).
For Apple Messages or Calendar, follow the
[personal reader release guide](personal-reader-release.md). It owns Developer
ID signing, host enrollment, and macOS permissions. These integrations are
not needed for a basic chat.

The current host policy keeps no backups on the host. Release rollback does not
restore deleted member data. If an operator needs disaster recovery, agree on
an off-host retention policy first. Any recovery plan must keep the matching
storage key and state available in separate protected custody. Reinstalling
with a new storage key cannot decrypt the old state. See
[encrypted storage](encrypted-storage.md) and [release recovery](release-recovery.md).
