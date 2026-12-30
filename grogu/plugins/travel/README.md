# Travel

Travel bundles Cash flights, Award flights, and Travel dashboard. Alcove lists
Travel in Main, chats, side chats, and scheduled runs.
`load_plugin` with `name: "travel/cash-flights"` loads guidance for paid tickets
without attaching Seats.aero. Compare airports and dates before checking the
fare brand, party total, and sale code on the airline's site. If the chat
already loaded Award flights, a follow-up can restore that connector.
`load_plugin` with `name: "travel/award-flights"` loads guidance for points and
miles and adds the Seats.aero tools. The dashboard skill loads trip planning
guidance and example page content without contacting Seats.aero.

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

Every Alcove member can use the shared connection in chats and scheduled runs,
including isolated runs. An isolated run still cannot use members' personal
connections or research topics. Only the owner can manage the Seats.aero grant.
The host stores and refreshes it and sends the access token only to Seats.aero.
The SDK reaches the host through a private relay, which gives neither the worker
nor the model Seats.aero credentials. Alcove requests access to award and reference
data, not account data. The provider can list `list_booked_trips` even when the
shared grant cannot read booked trips. The relay refuses that call with
`insufficient_scope`. It does not send the call or ask the owner to sign in again.

## Connect the owner's account

Follow [Connect Seats.aero on the protected Mac](../../protected/travel-connection.md).
Sign in with the owner's Seats.aero Pro account. Do not copy or share the
callback URL. Settings shows whether the connection needs a new sign-in.

## Limits and release proof

Seats.aero counts authenticated calls against the Pro account's daily quota.
Alcove shares one daily count across all members. Automations and Research stop
sending tool requests when 700 requests are used. Chats can use the remaining
300 requests. The allowance resets at 00:00 UTC. If Alcove cannot read the count,
it refuses automation calls and lets chat calls continue. Each upstream attempt,
including a retry, reserves a request before it is sent. The log records the
shared used count and a reason code for reserve refusals or exhaustion.
For each tool call, the host logs the
tool name, member ID, request ID, duration, and HTTP status. The same request ID
ties that call to the loader offer, load request and result, MCP connection and
catalog timings, and discovered tool count. The logs omit inputs, results, and
credentials.

The host accepts skill IDs on plugin load receipts before a guest sends them.
Pair the host with the matching Swift worker service and guest image, including
the matching runtime and relay pins.

Test a natural award question on the native SDK route in disposable owner and
non-owner chats and an isolated automation. Match each request ID to a real
Seats.aero call and check that the reply contains provider availability.
Delete the fixtures and verify subsequent reads return HTTP 404.
