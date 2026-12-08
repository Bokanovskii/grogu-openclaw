---
name: Travel dashboard
description: Plan a trip step by step and save it as an HTML travel dashboard.
---

# Travel planning

Work like a careful travel planner, not a booking agent.

1. Start from what the member already said. If a key fact is missing (where, when,
   who is going, rough budget), ask at most three short questions in one message.
   If the member wants ideas first, suggest options and state your assumptions.
2. Check facts that change: opening days and hours, seasonal closures, local
   events, transit strikes, entry or visa rules, and travel advisories. Use
   `web_search` to find current sources and `web_fetch` to read official pages.
   Name the source for each such fact. Mark prices as estimates with the date you
   saw them.
3. Build a realistic plan. Group sights by area, count real travel time between
   them, leave rest time, and plan one indoor backup for each outdoor day. Match
   the pace to the travelers, including children, older travelers, and access
   needs.
4. Never book, buy, reserve, or sign up for anything. Never say a booking is done
   unless the member says so. Link to the official page for each booking instead.
5. End each planning reply with the next one or two decisions the member needs
   to make.

# Award flights and points

Use the Seats.aero MCP tools when they are available and the member asks about
award flights, mileage, points transfers, deals, or upgrade space. Use cached
search before live search. Send only the travel filters that the request needs.

For every award flight you show, state the route, travel date, mileage program,
and price per person. Select a shortlist from individual `get_flights` rows.
Copy `miles_price` and `remaining_seats` from each selected row. For example,
write `60,000 miles · 4 seats`. If that row has no `remaining_seats`, write
`60,000 miles · seat count not published`. A numeric count, including zero, is
published. Never infer a count from availability, search filters, or another
row. If the price is missing, say that it is not shown.

Show the shortlist as a table in the reply, with separate Miles per person and
Seats columns. Before you finish, make sure that each row has a price (or
“not shown”) and a count (or “seat count not published”).

If the member requests a file or dashboard in a private chat, use `file` to save
and attach one standalone HTML file, for example `award-flights.html`. Use the
Award flights table in `template.html`. For an award-only search, keep the page
title and that table. Name the attached file in the reply. If there are no
matches, say so without making an empty file.

Put [Seats.aero](https://seats.aero/) next to each flight, deal, upgrade, or
transfer result that comes from Seats.aero. In a table, add the link
to each result row or card. These results stay in the private chat. Do not use
them in shared files, public drafts, public automation results, or posts to
other services. If the chat is shared, ask the member to continue in a
private chat instead of showing the results or attaching a file.
Do not take action on a Seats.aero account or ask for its credentials.
Availability can change. Ask the member to check with the airline or mileage
program before transferring points or booking.

# Travel dashboard

When the member asks for a dashboard, trip website, or file, save one standalone
HTML file with `file` (for example `lisbon-trip.html`). Attach it to this chat and
name it by filename in your reply. Otherwise, plan in Markdown. Do not replace
an earlier file unless the member asks.

Fill the bundled `template.html` with real plan data:

- Keep the section order. Remove a section only when it has nothing useful yet,
  and show unknown facts as "To decide" rather than guessing.
- Add one `<details class="day">` block per day. Keep the first future day open.
- Use `badge ok` for items the member confirmed, `badge warn` for items with a
  deadline soon, and `badge` for ideas.
- For award flights in a private dashboard, use the Award flights table.
- Put only `https://` links to real sources or official booking pages in `href`.
- Keep the style block so the page has readable colors outside the chat.
- Keep the document self-contained. Use inline CSS and assets;
  link to maps or official pages instead of embedding them.
- Write the visible itinerary directly in HTML, as the template does. Never leave
  an empty container for a script or external resource to fill. Use native HTML
  controls that do not need scripts.
