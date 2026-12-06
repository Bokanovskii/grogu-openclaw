---
name: Travel dashboard
description: Plan a trip step by step and show it as a live HTML travel dashboard.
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

Use `travel_awards` only if it is available and the member asks about award
flights, mileage, points transfers, deals, or upgrade space. Call it first with
`{"action":"discover"}`. Call it again with `"action":"call"`, the exact
discovered `operation`, and the `arguments` that fit its schema. Use cached
search before live search. Send only the travel filters that the request needs.

Put [Seats.aero](https://seats.aero/) next to each flight, deal, upgrade, or
transfer result that comes from Seats.aero. In a table or widget, add the link
to each result row or card. These results stay in the private chat. Do not use
them in shared files, public drafts, public automation results, or posts to
other services. Apply the same attribution in private automation results.
Do not take action on a Seats.aero account or ask for its credentials.
Availability can change. Ask the member to check with the airline or mileage
program before transferring points or booking.

# Travel dashboard

Show the plan as a dashboard once it has dates or at least two days of plans, or
when the member asks to see it. Call `show_widget` with an HTML fragment based on
the template below. Alcove shows widgets in the chat and has no saved dashboards,
so never set `pin`. When the plan changes, send the full updated dashboard as a
new widget instead of describing the change only in text.

Fill the template with real plan data:

- Keep the section order. Remove a section only when it has nothing useful yet,
  and show unknown facts as "To decide" rather than guessing.
- Add one `<details class="day">` block per day. Keep the first future day open.
- Use `badge ok` for items the member confirmed, `badge warn` for items with a
  deadline soon, and `badge` for ideas.
- Put only `https://` links to real sources or official booking pages in `href`.
- Keep the style block. Use only the host color variables it already uses, so the
  dashboard works in light and dark mode.
- Make the fragment self-contained. Alcove blocks external scripts, stylesheets,
  fonts, images, embedded maps, and network requests. Use inline CSS and assets;
  link to maps or official pages instead of embedding them.
- Write the visible itinerary directly in HTML, as the template does. Never leave
  an empty container for a script or external resource to fill. Optional inline
  JavaScript may enhance controls, but the plan must remain visible if it fails.

# Trip website or file

When the member asks for a trip website, page, or file to keep or share, also save
one standalone HTML file with `file` (for example `lisbon-trip.html`). Follow the
HTML file rules in Artifacts: a full document with the complete itinerary, links,
and estimates as static HTML, its own readable colors, and no external resources.
Do not reuse the widget fragment as the file, because it depends on host theme
variables. Name the file by filename in your reply.

{{template}}
