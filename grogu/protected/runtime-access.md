---
summary: "Find the loopback API, Cloudflare Access, public assets, and request limits."
doc-schema-version: 1
read_when:
  - "Find the loopback API, Cloudflare Access, public assets, and request limits."
title: "Runtime access and policy"
---

[Protected runtime index](README.md)

# Protected Alcove runtime

## Send the expected account

Start or refresh the app session with `GET /api/protected/v1/me` without
`X-Grogu-Profile`. Send that response's `user.id` as `X-Grogu-Profile` on every
later signed-in `/api/protected/v1` request tied to that app session. Use the
ID of the account that started the request, including background reads and
retries. Do not replace that ID with the ID from a newer sign-in. For a shared
chat or an admin action, send the caller's ID, not the chat owner's or the
target member's ID.

If the header names a different profile or is empty, the host returns HTTP
`403` with `error.code: "profile_mismatch"` before the route runs. The failure
record contains the route template, not either profile ID. Stop work for the
old account and call `/me` again without the header. If the account changed,
discard the old account's view, cached data, and pending writes. Do not replay
those writes under the new account. Ignore late replies for the old account.

Without the header, each route keeps its existing rules. Public endpoints,
Access proof and invite setup do not use the header. Owner test tools first
call `/me` with the same test and storage headers as their later requests. Use
the resulting `user.id`, which names the selected storage profile.

The Alcove API listens on loopback. It is not a Gateway or an administrator
endpoint. Run it under the dedicated unprivileged `groguProtected` account,
with a private `HOME` and state directory. Forward the hostname's traffic to
loopback port 19789. Cloudflare Access protects the private app and API; Cloudflare
owns `/cdn-cgi/access/*`. When the approved public policy is activated, only
`/request-access` and its necessary descendants bypass Access. The listener serves
the public entry and its assets separately from the private app shell. The public
app bundle serves content-hashed `js`, `css`, `woff2`, or `png` files under
`/request-access/assets/`, such as a favicon that browsers fetch without cookies.
Content-hashed assets under `/assets/` and `/request-access/assets/` use
`Cache-Control: public, max-age=31536000, immutable`, so browsers and the
Cloudflare edge keep them; Access still checks each request before the edge
cache answers. The app shells, `sw.js`, the manifest, icons, and 404s stay
`no-store`.

The public share preview routes are `/request-access/s/<share-id>` for chats and
`/request-access/f/<artifact-id>` for files. Alcove advertises them through
`/me.capabilities.shareCards`. When `/me.capabilities.shareCardTitles` is `true`,
the Share sheet shows: “Anyone with the link can see this name.” Use
`X-Alcove-Share-Card-Title: 1` on the owner’s Share settings GET after showing the
notice. A GET without this header does not publish an older share’s name.

Turning on sharing and opening Share with the notice save the current name with
the link. A rename updates a published name. It does not publish a name on an
older link for the first time. The first message can name a new chat privately.
It does not replace the name that the owner shared. If a chat rename stops
before the new name reaches the card, the card stays generic until the owner
opens Share again or renames the chat. Revoking or deleting a share removes its
public name. Preview readers can retain a card that they already fetched.

The public preview reads only the short display label. It cannot read chat
content, file contents, or member names. Unknown, revoked, and unlabeled links
all get the same generic card. Links from suspended owners also get the generic
card. If the owner regains access, a still-shared name returns. The backend
serves the versioned `/request-access/share-card-v2.png` with every release,
even when the installed app bundle does not change. The drawing source is
`grogu/protected/share-card-v2.html`. Use a new URL when the image changes
because browsers and the edge can cache it.

Browsers go to the protected chat or file page. The chat redirect keeps the
optional `artifact` value. The preview route grants no access. Preview traffic
has its own rate limit, separate from browser opens and access requests.

For the public request route, the loopback listener uses a single valid
`CF-Connecting-IP` value for rate limiting only. Cloudflare Tunnel supplies
this header for external traffic. A local process or a same-zone Worker can
spoof it, so it is not authorization. Missing or invalid values share a
conservative limit. Global submission and stored-request limits also apply.

The owner can see when each person last made an admitted app request. Automatic
app refreshes also count as activity. The timestamp remains with the admission
record and contains no message or file content.
