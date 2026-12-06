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

1. In Alcove Settings, open **Personal Connections** and select **Connect
   Seats.aero**. Keep the same Alcove session open until you finish.
2. Open the sign-in link and approve with the owner's Seats.aero Pro account.
   Alcove requests only currently advertised reference and award scopes, never
   account or alert management.
3. Seats.aero sends the browser to `http://127.0.0.1:8989/oauth/callback`. The
   browser may say the page could not load. Copy the full callback URL from
   its address bar, or the authorization code if shown, then paste it into
   the Seats.aero connection form in Alcove. Do not paste it into chat.

Settings shows whether the service is connected or needs a new sign-in.
If it needs one, select **Reconnect** and repeat these steps. The running
listener exchanges the code, stores the grant in its encrypted host state,
and refreshes expiring tokens. No CLI, service restart, or Partner API key
is needed.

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
