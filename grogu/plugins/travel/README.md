# Travel

Alcove lists the Travel skill in its chat catalog. The agent reads the full
skill for travel requests. In a native owner chat, the Copilot SDK exposes the
tools that it discovers from the connected Seats.aero MCP server.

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

Only the owner can use the connection. It is not offered in other members'
chats or in scheduled runs and drafts. The host stores and refreshes the OAuth
grant and sends the access token only to Seats.aero. The SDK uses a private relay
in its job to reach the host. The relay does not give Seats.aero credentials to
the worker or model. Alcove requests award and reference scopes, not account or
alert management.

## Connect the owner's account

Follow [Connect Seats.aero on the protected Mac](../../protected/README.md#connect-seatsaero-on-the-protected-mac).
Sign in with the owner's Seats.aero Pro account. Do not copy or share the
callback URL. Settings shows whether the connection needs a new sign-in.

## Limits and release proof

Seats.aero counts authenticated calls against the Pro account's daily quota.
Alcove does not impose a separate quota. For each tool call, the host logs the
tool name, request ID, duration, and HTTP status. It does not log inputs,
results, or credentials.

Before you enable the new host, install the matching Swift worker service and
guest image. The guest image must include the matching runtime and relay pins.

Test the connection in a disposable owner chat on the native SDK route. Ask for
cached award availability on a supported route. Match the chat request ID to the
host log and make sure that the reply contains availability from Seats.aero.
Delete the chat and make sure that a read returns HTTP 404.
