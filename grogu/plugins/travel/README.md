# Travel

Alcove lists the Travel skill in its chat catalog. The agent reads the full
skill for travel requests. It discovers the Seats.aero tools only when it
needs award flight or points information.

## Seats.aero permission

On 2026-12-05, Seats.aero gave the Alcove owner written permission to use the
Seats.aero MCP server through the owner's Pro account. The permission covers
low-volume use by Alcove's private group of family and friends. It covers
results kept in private chat history. The owner confirmed on 2026-12-05 that
the authorized use also included low-volume scheduled runs for the same
private group. The owner keeps the email as the record.

Keep access limited to this group. Do not offer public access, resell access,
or redistribute the data. Put a link to [Seats.aero](https://seats.aero/) next
to each result. Stay within the provider's technical limits. Contact Seats.aero
before Alcove goes public or paid, or before usage grows materially. All other
Seats.aero terms still apply.

The host owns the credential. The guest receives neither the OAuth access token
nor the refresh token. The broker uses the live MCP catalog and only exposes
tools the provider marks read-only and does not mark destructive. It caches
the catalog briefly within the turn. If a tool or schema changes, the broker
returns the updated catalog without retrying a provider call. Admitted
automation runs use the same connector and quotas. Editing an automation
draft does not run the connector. Alcove chat links and shared automation
results require an admitted member; they are not public web links. Each member
can export only their own chats.
The authorization does not permit sharing those exports outside the group.

## Connect the owner's account

Run OpenClaw's MCP OAuth commands on the service host as the protected service
account (`groguProtected` on Grogubot). Use the same `HOME`,
`OPENCLAW_STATE_DIR`, and `OPENCLAW_PROTECTED_STORAGE_KEY_FILE` as the protected
listener. Set `OPENCLAW_CONFIG_PATH` to a separate, operator-only JSON file
with mode `0600`. Do not add this MCP entry to the listener's or chat runner's
configuration. The host broker, not the model or guest, sends the requests.
Check the [provider's OAuth metadata](https://seats.aero/.well-known/oauth-protected-resource/mcp)
before enrolling. Request only the currently advertised read and award search
scopes, not alert management or account writes. The broker uses the stored
grant instead of prescribing scopes at runtime.

```sh
openclaw mcp set alcove-travel-seats-aero \
  '{"url":"https://seats.aero/mcp","transport":"streamable-http","auth":"oauth","oauth":{"scope":"seats.reference.read seats.awards.read seats.awards.live"}}'
openclaw mcp login alcove-travel-seats-aero
```

Open the URL printed by `login`. Sign in with the owner's Seats.aero Pro
account. Approve only if the consent page lists the requested scopes and no
account or alert permissions. If the browser is on
another machine, forward its loopback port `8989` to the service host before
approving, or follow the printed `openclaw mcp login alcove-travel-seats-aero
--code <code>` instructions in the operator terminal. Do not paste the
callback URL or code into chat.

Use `openclaw mcp status --verbose` in the same service environment.
The CLI stores the credentials in the host's MCP OAuth store. OpenClaw
refreshes expiring tokens and saves replacements. If Seats.aero revokes the
connection, sign in again. No Partner API key is needed.

## Limits and release proof

Alcove reserves each discovery or search before it contacts Seats.aero. For each
UTC day, Alcove allows 10 attempts per member and 50 across the private group.
MCP does not identify which tools spend the live-search allowance. To stay
within it even when tools are renamed, all tool calls (not discovery) share
the stricter limits of two per member and five across the group. A failed or
cancelled attempt that already reserved a slot can count against the limit.
The host retains daily counts by member and tool for 30 days. It does not
record search inputs, result data, or credentials in these counts.

On the owner test lane, use a new chat on the protected embedded route.
Ask an unrelated question and make sure that no Seats.aero tool runs.
Ask for a business-class award flight on a supported route 70 to 90 days away.
Make sure that the chat reads Travel, discovers award tools, and credits
Seats.aero next to each result. An empty award search is not a failure if the
provider accepts those dates. Ask for transfer partners, then try a request
to list or create account alerts. The tool must not expose or invoke alerts.
Repeat the search in another admitted test account and inspect the host's
daily counts by member and tool. Verify the same flow on the native Copilot
route after it registers the host binding.
