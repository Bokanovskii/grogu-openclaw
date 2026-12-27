---
summary: "Find invite admission and account management."
doc-schema-version: 1
read_when:
  - "Find invite admission and account management."
title: "Access invites and accounts"
---

# Access invites and accounts

[Protected runtime index](README.md)

## Single-use access invites

Only the configured owner can create, list or revoke an invite. The owner
receives the link once. It contains a secret in the fragment, which browsers do
not send in requests or referrers. Opening the link does not reserve it. The
recipient must submit their email on the public setup page. Alcove allows only
that address to sign in temporarily through the existing Cloudflare policy.
The user must sign in with that address and finish setup in the same browser.
Until that step, the private app denies access even if Cloudflare accepts the
sign-in.

An owner receives
`capabilities.accessInvites` when the runtime recognizes the fixed helper's
invite protocol. `GET` and `POST /api/protected/v1/admin/access-invites` list
and create invites. `DELETE /api/protected/v1/admin/access-invites/:id` revokes
an unused link. To remove an admitted member, use the existing People action.

The public setup endpoints are `POST /request-access/api/invites/start`,
`GET /request-access/api/invites/setup` and
`POST /request-access/api/invites/cancel`. They use a short-lived HttpOnly
cookie to resume setup without a secret in the navigation URL.
`POST /api/protected/v1/access-invites/complete` accepts only a human verified by
the current Cloudflare application and the same setup cookie. Wrong identities
do not use the link. A second browser cannot take a reserved link or replay a
claim. An expired or revoked link is unavailable, including while Cloudflare
cleanup is still pending. The manual access request link is unchanged.

Install the matching fixed helper before trying the invite flow. An older
helper leaves it unavailable. Follow the
[storage and rollback contract](../../docs/reference/database-schemas/storage-changes.md#protected-alcove-access-invites)
before downgrading an installation with invites.

Do not edit the dedicated Cloudflare allow policy while the writer is active.
If an invite add loses its response while the address is present, the writer
cannot prove ownership. It keeps the recovery barrier and does not delete the
address. Revoke the invite, then ask the policy owner to verify the exact
pending address against Cloudflare's policy history. If the owner confirms the
address is only from the unsettled invite, remove that exact entry. Alcove
observes the removal on its next policy sweep. If the address belongs to an
independent grant, leave it in place. After revoking the invite, the configured
owner can send `{"keepPolicyEntry":true}` to
`POST /api/protected/v1/admin/access-invites/:id/reconcile`. This releases the
fence without changing Cloudflare.

## Accounts and people

`GET /api/protected/v1/account` returns the signed-in person's profile and
directory settings. `PUT /api/protected/v1/account/name` saves a `displayName`
of 1 to 40 characters. `PUT /api/protected/v1/account/directory-settings`
saves a `description` of up to 140 characters. The request keeps the `hidden`
field for installed clients. Human members must send `false`. Sending `true`
returns `400 directory_visibility_required` without changing the description.
These are separate saves. Neither endpoint accepts another person's ID.

`/me` reports `capabilities.modelDefaults`, and clients can use `GET` and
`PUT /api/protected/v1/account/model-defaults`. The response includes `chat`
and `automation`, each a model reference or `null`. A `PUT` changes only the
fields it names, and `null` clears one. The
chat default names a provider, model ID, optional `accountGrantId`, reasoning
level, and context size. Clients use it to start new chats on any device. The
automation default names a model and reasoning level that this member's
automation catalog offers now, including an exact grant. Otherwise the save
returns `409 automation_model_unavailable`. Clients use it to start new
automation drafts.

The optional `sharedChat` field holds the member's `thinking` and `contextSize`
choices without pinning a model. A `PUT` to `sharedChat` replaces those choices
without changing `chat` or `automation`. A turn uses its explicit choices
first, then the member's saved choices, then the shared model's defaults.
Reads and turns ignore saved choices that the current shared model does not
offer. A read returns `null` when neither saved choice applies.

The defaults never change an existing chat or automation's model. Each send or
save still names its model. The profile store keeps these defaults with
directory settings and does not store credentials in them.

`GET /api/protected/v1/people` returns eligible people with their ID, display
name, and description. It returns up to 100 people and a `nextCursor`. If the
cursor is not null, pass it as the `cursor` query parameter for the next page.
The directory does not include email addresses or identity claims. All eligible
members appear by name. A description saved under the former Hide me setting
stays unpublished until the member saves a public description. The development identity is always hidden and receives an
empty directory, even if its stored settings say otherwise.

Directory membership follows current canonical admissions, not later edits to
the legacy `allowedSubjects` configuration. Names use the canonical profile store. Directory settings use the existing
profile preferences store. They remain after logout or access revocation and
follow the existing profile merge and deletion rules. A revoked or no longer
allowed identity is not listed.
