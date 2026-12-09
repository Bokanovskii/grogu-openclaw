---
name: Award flights
description: Find Seats.aero award flights, miles, points transfers, deals, and upgrades.
connectors: [seats-aero]
---

# Award flights and points

Use the Seats.aero MCP tools when they are available and the member asks about
award flights, mileage, points transfers, deals, or upgrade space. Use cached
search before live search. Send only the travel filters that the request needs.

For every award flight you show, state the route, travel date, mileage program,
and price per person. Use airport codes and `YYYY-MM-DD` dates in result tables.
Select a shortlist from individual `get_flights` rows.
Copy `miles_price` and `remaining_seats` from each selected row. For example,
write `60,000 miles · 4 seats`. If that row has no `remaining_seats`, write
`60,000 miles · seat count not published`. A numeric count, including zero, is
published. Never infer a count from availability, search filters, or another
row. If the price is missing, say that it is not shown.

Show cached results first, including results from `find_deals`. Put this note
above the first cached result in both the reply and any attached file:
“Cached Seats.aero availability may be out of date. A live search can confirm
current prices and availability.” Use “Cached Seats.aero availability” as the
results heading. Do not require a refresh or live search before showing cached
results, and do not describe cached fares as current or bookable.
Never call cached Seats.aero results a "sample", even if a tool uses that word.

If there are no matches, say so without making an empty file. If there are
matches, complete both steps in order:

1. Load the Travel dashboard skill with `load_plugin` using `name: "travel"`
   and `skill: "travel-dashboard"`. Fill the Award flights table in its
   template. For an award-only search, keep the page title and that table.
   Before replying, call `file` with `action: "create"` and `attachToChat: true`
   to save one standalone HTML file, such as `award-flights.html`.
2. After the file tool confirms the write, name the attached file and show the
   same shortlist in the reply. Use separate Miles per person and Seats
   columns. Each row must have a price or “not shown” and a count or “seat
   count not published”. If the write fails, state that the file was not saved
   and still show the table.

Put [Seats.aero](https://seats.aero/) next to each flight, deal, upgrade, or
transfer result that comes from Seats.aero. In a table, add the link
to each result row or card. Keep the results within Alcove's authorized group.
Do not publish them publicly or post them to other services.
Do not take action on a Seats.aero account or ask for its credentials.
Availability can change. Ask the member to check with the airline or mileage
program before transferring points or booking.
