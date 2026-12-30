---
summary: "Find owner sign-in, disconnect, custody, and connection status."
doc-schema-version: 1
read_when:
  - "Find owner sign-in, disconnect, custody, and connection status."
title: "Gmail connection and credentials"
---

# Gmail connection and credentials

[Protected runtime index](README.md)

### Owner Gmail sign-in and disconnect

The installed protected release leaves Gmail off unless `ownerGmail: true` is
set in `protected.json`. It requires an approved admission for the configured
Access owner and the exact canonical profile. Provision a separate reviewed
Google AI-agent client and a settled recovery witness before enabling it. The
release reads `secrets/owner-gmail-oauth.json` next to its storage key: a regular,
service-owned `0600` file. The default, pre-pinned form has exactly `profileId`,
`googleAccountId` (the pinned `sub`), `clientId`, and `clientSecret`. Do not use
the personal Gateway's client or an email address as the account ID.

The explicit first-sign-in enrollment form instead has exactly `profileId`,
`clientId`, `clientSecret`, `enrollOnFirstSignIn: true`, and
`expectedGoogleAddress`. It does not contain `googleAccountId`. Use the
release operator's reviewed no-echo staging helper: it obtains the profile
and client ID from the reviewed pins, prompts the owner only for the exact
Google address and separate client secret, and creates the file without
overwriting an existing one. Never derive the Google address from the Alcove
login. The existing `provision-gmail-witness` command does not create this
file. Enrollment needs the adapted staging helper and exact-release
qualification before activation.

The exact Google redirect URI is
`https://chat.bokanovski.com/api/protected/v1/personal-connections/gmail/callback`.
Check `capabilities.ownerGmailConnection`
on `/me`. Send the exact service `Origin` and
`x-grogu-profile` with both mutations. `POST /api/protected/v1/personal-connections/gmail`
returns `{ authorizationUrl, expiresAt }` (Unix milliseconds); open the URL
in the same browser login. The top-level Google callback needs no client headers:
it uses the current Access identity and one-use state tied to the original
login. It returns a no-store, no-referrer `303` to `/?gmailSignIn=connected`
or `/?gmailSignIn=failed`; reload `/me` and status rather than trusting that
browser hint. Malformed or ambiguous callbacks do not exchange the code.
`DELETE` on the same mutation path removes local access and returns
`{ kind: "disconnected", providerRevocation }`. `"unconfirmed"` means Google
may still have the grant. `"not-attempted"` means no local grant was present,
not that an earlier revocation succeeded.

`gmail-oauth-admission.ts` binds one Google OAuth attempt per member to an
admitted Alcove session for five minutes. OAuth grants access without sharing
a password. The operator supplies a fixed client ID and an exact HTTPS callback
URI. The server supplies the profile, session identity, and live authority.
The session signal must stay active across requests and abort when the session
ends. The server consumes each callback once, before it waits or exchanges
the code. Canceling the attempt or closing the owner aborts pending work.

[Google requires an AI-agent OAuth client for Gmail MCP](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server).
Google lists `gmail.messages.readonly` for
[`search_threads`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/search_threads),
[`get_thread`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_thread),
and [`get_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_message).
The admission owner requests `openid email` for identity and
`gmail.messages.readonly` as the only Gmail permission. It refuses missing or
extra scopes. Google can report `email` as
`https://www.googleapis.com/auth/userinfo.email`. Google's setup guide lists the broader
`gmail.readonly` scope, so a separate live acceptance check must make sure
that Google grants the narrower scope to the reviewed client.

`gmail-google-oauth.ts` sends the code and PKCE verifier to the fixed Google
token endpoint. The verifier proves that the server started the attempt.
Custody checks Google's signature, issuer, client ID, expiry, and one-use
nonce. It requires the signed `at_hash` to match the exact access token.
Google [documents `at_hash`](https://developers.google.com/identity/openid-connect/openid-connect#obtainuserinfo)
for an ID token issued with an access token in this server flow.
For first enrollment only, the signed claims must have the exact expected
address and `email_verified: true`. Custody atomically stores the verified
`sub`, Google's stable account ID, with the first encrypted grant in the
existing versioned slot. Later sign-ins match that subject, not the email.
The ID token and nonce stay in the sign-in attempt. Do not log callback URLs,
authorization codes, verifiers, or tokens. Cancellation cannot undo a write
that already took place.

Sign-in requests offline access (`access_type=offline`, `prompt=consent`), and
the exchange must return a refresh token bound to the verified grant. The
refresh token stays in the encrypted owner slot and is never returned by a read.
When the access token expires, a status check or read renews it with one
standard Google token refresh. The reply must grant the Gmail read scope; extra
fields and scopes, such as `refresh_token_expires_in`, are accepted. Renewal
runs once per grant version and commits any rotated refresh token with the new
access token. Gateway restarts and releases keep the grant, so the owner does
not sign in again. A rejected refresh, such as a revoked grant, reports
`reauthorization_required`. Each failed refresh writes one
`protected-gmail-refresh` event to the runtime stderr log with `outcome`,
`phase` (`material`, `token-request`, or `token-response`), `reason` (for
example `none`, `invalid_grant`, `timeout`, or `malformed`), and the Google
HTTP status when there is one. The event never includes tokens.

Run the fake-network HTTP boundary proof with
`bash grogu/protected/test-http-isolated.sh --file owner-gmail.test.ts`. Set
`OPENCLAW_OWNER_GMAIL_CAPTURE_FILE` to an absolute output path to capture the
synthetic wire responses for Settings, with OAuth attempt identifiers removed.
This proof does not contact Google.

Gmail read diagnostics record fixed reasons for unreadable responses, such as
an empty body or a stream that ends without a result. They do not retain
response text or mail content.

### Gmail credential custody

After a macOS restart, Gmail recovery checks the inode and file creation time,
not the [device number](member-worker-installation.md#receipt-and-fixed-lifecycle).

`gmail-credential-custody.ts` defines the boundary between protected admission,
encrypted storage, and the Gmail adapter. Bind each OAuth attempt to its own
prepared acceptor before starting sign-in. It checks the original member and
session and requires an injected verifier to check the token against the
admitted, immutable Google account ID. The exchange supplies the ID token,
but only the verifier establishes identity. The read adapter receives a bearer
token only for the admitted operation;
the custody result contains the read result or an explicit disconnected or
reauthorization-required outcome. Custody renews an expired grant through the
injected refresh owner. Disconnect revokes the refresh token, which ends the
whole Google grant.

For a Settings search, HTTP 204 confirms that the listener accepted the
one-time answer, not that Gmail finished the search. Before replaying an
allowed request, custody revalidates the original admission and exact grant
through the protected worker. An unrelated SQLite checkpoint does not replace
that grant. A retired or replaced grant, or an invalid witness, prevents replay.

The store must encrypt the grant in the existing protected storage owner,
compare and replace by version in the writer transaction, and invalidate older
operation authority when the write commits. Disconnect first replaces the grant
with a durable token-free tombstone, including when a callback has not yet written.
Older callbacks and refreshes cannot write across that version. Provider revocation
is tied to the retired grant, so another disconnect can fence sign-in without
canceling the original revocation. If revocation cannot be confirmed, local access
stays disconnected and the caller must surface that Google may still have the
grant. A subsequent disconnect
with no retained credential does not retry or attest to earlier revocation.
Before first enrollment, disconnect drains the pending callback but writes
no tombstone because no account is pinned yet. After enrollment the
token-free tombstone keeps the pin across disconnect and restart. Neither the
credential format nor the database schema changes.

The binding uses private member/connection records in the existing
encrypted `secret_store_entries` table. It rejects unencrypted shared state.
The protected worker compares and replaces inside the writer transaction. The
listener fences the old version before releasing the commit grant and installs
the new version from the commit receipt. A missing receipt leaves the affected
authority closed pending reconciliation. Member removal replaces each grant
with a new token-free fence in the same transaction. Re-admission does not
restore the grant; ordinary restarts and deployments retain valid grants.

The [offline storage contract](https://github.com/Bokanovskii/grogu-openclaw/issues/388#issuecomment-7395880502)
adds an optional `offline` object with `clientId` and `refreshToken` alongside
the access grant inside the same encrypted, versioned owner Gmail slot. No
table, migration, or backfill is needed. The record is valid only under the
current recovery-authority generation; a managed recovery makes it read as
absent, so the owner signs in again. Grants stored by releases before offline
sign-in have no refresh token: after upgrading, the owner signs in once.

The immediate predecessor's strict online record decoder refuses offline
records, including during member removal. Do not downgrade to an older release
against offline records, even with Gmail disabled.

The [refresh adapter](https://github.com/Bokanovskii/grogu-openclaw/issues/541#issuecomment-7397386869)
checks the current owner, Google subject, client, and version against live
authority and listens for revocation. After the fixed Google refresh request,
it sends the new bearer only in the Authorization header of a POST to Google's
fixed `tokeninfo` endpoint. Both replies must report the exact scopes; the
shorter of the refresh lifetime and the attested expiry limits the grant.
Tokeninfo must also attest the exact client and Google `sub`.
[OpenID Connect §12.2](https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse)
allows refresh replies without an ID token. If present, the adapter verifies its
signature, issuer, client, subject, timing, and bearer hash. A failed or
unproven refresh yields only `personal_read_reauthorization_required`; it does
not start consent.

The [accepted recovery design](https://github.com/Bokanovskii/grogu-openclaw/issues/388#issuecomment-7299187755)
keeps a private authority next to the protected storage key, outside shared
state. Never copy or restore that authority with SQLite. The witness hashes the
encrypted Gmail rows as seen by SQLite, including WAL changes. The worker makes
the new external witness durable before committing credential changes. A
missing, invalid, unsettled, or mismatched witness denies Gmail rather than
accepting an older grant, even if the SQLite inode did not change.
Protected member removal still commits if the optional Gmail authority cannot
be updated. That failed publication closes Gmail in the running listener and
requires explicit stopped-listener recovery. Do not repair it by reinstating an
old authority or database copy.

The source recovery entry takes the native exclusive state-owner lock with the
listener stopped. It marks a new generation unsettled before a verified
publisher can replace state and settles only after verifying the published
database with the worker. Records from earlier generations cannot authorize
access; members must sign in again. Ordinary restart, deployment, and
compatible code-only rollback leave the generation alone.

With first-sign-in enrollment provisioned, the recovery entry refuses to
replace state: a restored copy could predate the immutable pin. Do not remove
or replace the operator file, restore raw copies, or roll back an enrolled
installation to a predecessor that cannot read the enrollment configuration.
That predecessor accepts the old pre-pinned form only. Qualify a
pin-preserving recovery and rollback procedure before allowing either
operation for an enrolled installation.

For the first owner Gmail installation only, the release operator runs this once
from the installed release during its maintenance window, with the protected
listener stopped, the approved owner profile and encrypted shared state already
in place, and `ownerGmail` still off:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run provision-gmail-witness
```

The command refuses if any witness entry or prior Gmail credential record
exists. It does not repair or replace a witness, change settings, or start the
listener. If it fails or is interrupted, keep Gmail off and inspect the state
and witness before proceeding; do not delete an existing witness to retry.

The owner-only pilot accepts the residual raw-restore risk; do not extend that
exception to other members. The protected runtime has no installed publisher
for replacing shared state. Archive staging is not publication. A same-inode
raw copy with the same Gmail rows is indistinguishable to this fence, including
rollback across a membership removal whose witness could not be updated.
Before activating the pilot, verify real Google narrow scope, signed token
binding, hosted MCP access and revocation behavior, plus callback login
continuity through Cloudflare and exact release compatibility. An older runtime
that cannot enforce the fence must leave Gmail disabled. A local tombstone is not
forensic erasure or proof that Google revoked the grant.

### Personal connection status

When an authoritative status reader is installed, an admitted human account
sees `capabilities.personalConnectionsStatusV2: true` on `GET /api/protected/v1/me`.
Send the current `x-grogu-profile` on
`GET /api/protected/v1/personal-connections/status`. The route checks the
admitted account again after reading and never selects an account from the URL
or request body, even for an admin.

The no-store response is `{ connections: [{ id, kind, state }] }`. IDs are
opaque. Kinds are `seaglass`, `calendar`, and `gmail`; states are `connected`,
`unavailable`, and `reauthorization_required`. These states, including
`connected`, come only from the reader, not configuration. An authorized member
with no rows gets `{ connections: [] }`. A missing
reader returns `404`; an admitted profile mismatch returns `403`, a lost
admission returns `401`, and a reader failure returns a generic `503`.
The ordinary release launch has no status reader. When owner-only host
registration is supplied, status is available only to the exact owner profile
and human login, and reports only current, verified Calendar and recent Messages
observations. The installed Main-only Seaglass reader reports Messages status
using its pinned registration, even from another browser login for the same owner.
Its Settings reads stay off. Configuration, another account's health, and a successful tool
call are not status evidence. If the source revokes the connection before HTTP
sends the status, the response omits its row.

The response uses the v2 shape, which adds guidance and the provisioned owner's
Gmail row.
`disconnected` and `reauthorization_required` include
`nextStep: { kind: "sign_in" }`. A legacy Gmail row can still report
`nextStep: { kind: "contact_administrator" }`; show that as guidance rather
than a sign-in control.

Show a read control only after a successful status response for the current
profile. Require exactly one row for that control's connector kind, a
`connected` state on that row, and its matching owner capability from `/me`:

| Read            | Connector kind | Required capability        |
| --------------- | -------------- | -------------------------- |
| Recent Messages | `seaglass`     | `foregroundRecentMessages` |
| List Calendar   | `calendar`     | `foregroundCalendarList`   |
| Search Gmail    | `gmail`        | `foregroundGmailSearch`    |

Hide the control while status is missing, loading, or failed, or if multiple
rows match its kind. Do not select a source by row order or use general health
as evidence. A visible control does not grant access. The read route still
checks the current member and source.

To export fixture responses from the isolated HTTP harness, set
`OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE` to a new absolute file path and run
`bash grogu/protected/test-http-isolated.sh --file revocation-http.test.ts --test-name-pattern='personal connection status'`
with the prerequisites in [isolated verification](isolated-verification.md#isolated-verification).
