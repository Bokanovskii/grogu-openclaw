---
name: Award flights
description: Load for flight recommendations or availability, including unqualified flight requests and follow-up origins or dates, plus award fares, miles, points, deals, and upgrades. The member need not name Seats.aero.
connectors: [seats-aero]
access: read
---

# Award flights and points

For a requested award lookup, call Seats.aero in this turn as soon as the
connector loads: use `seats-aero-find_deals` for a deals shortlist or
`seats-aero-get_flights` for route and date filters. Start with cached results
and send only the filters the request needs. Carry those filters into follow-ups.
Prior chats, memory, and public web pages can supply preferences or background,
not fare results. Do not switch to the Travel dashboard for an award lookup
unless the member also asks for a trip plan or file.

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

If there are no matches, say so without making an empty file.
By default, show the shortlist in the chat as a Markdown table with separate Route, Date,
Mileage program, Miles per person, and Seats columns. Use “not shown” for a
missing price and “seat count not published” for a missing count.

Create an HTML file only if the member asks for a file, dashboard, page, or
trip plan. For a trip plan alone, use Markdown as the Travel dashboard skill
directs. When the member requests an HTML deliverable, load the Travel
dashboard skill with `load_plugin` using `name: "travel"` and
`skill: "travel-dashboard"`. Put the same shortlist in its Award flights
table and attach the requested page to the chat.

Put [Seats.aero](https://seats.aero/) next to each flight, deal, upgrade, or
transfer result that comes from Seats.aero. In a table, add the link
to each result row or card. Keep the results within Alcove's authorized group.
Do not publish them publicly or post them to other services.
Do not take action on a Seats.aero account or ask for its credentials.
Availability can change. Ask the member to check with the airline or mileage
program before transferring points or booking.
