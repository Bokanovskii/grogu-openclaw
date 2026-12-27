---
summary: "Find the loopback API, Cloudflare Access, public assets, and request limits."
doc-schema-version: 1
read_when:
  - "Find the loopback API, Cloudflare Access, public assets, and request limits."
title: "Runtime access and policy"
---

[Protected runtime index](README.md)

# Protected Alcove runtime

The Alcove API listens on loopback. It is not a Gateway or an administrator
endpoint. Run it under the dedicated unprivileged `groguProtected` account,
with a private `HOME` and state directory. Forward the hostname's traffic to
loopback port 19789. Cloudflare Access protects the private app and API; Cloudflare
owns `/cdn-cgi/access/*`. When the approved public policy is activated, only
`/request-access` and its necessary descendants bypass Access. The listener serves
the public entry and its assets separately from the private app shell. Public
assets are content-hashed `js`, `css`, `woff2`, or `png` files under
`/request-access/assets/`, such as a favicon that browsers fetch without cookies.
Content-hashed assets under `/assets/` and `/request-access/assets/` use
`Cache-Control: public, max-age=31536000, immutable`, so browsers and the
Cloudflare edge keep them; Access still checks each request before the edge
cache answers. The app shells, `sw.js`, the manifest, icons, and 404s stay
`no-store`.

For the public request route, the loopback listener uses a single valid
`CF-Connecting-IP` value for rate limiting only. Cloudflare Tunnel supplies
this header for external traffic. A local process or a same-zone Worker can
spoof it, so it is not authorization. Missing or invalid values share a
conservative limit. Global submission and stored-request limits also apply.

The owner can see when each person last made an admitted app request. Automatic
app refreshes also count as activity. The timestamp remains with the admission
record and contains no message or file content.
