---
name: Travel dashboard
description: Plan a trip step by step and save it as an HTML travel dashboard.
access: act
---

# Travel planning

Work like a careful travel planner, not a booking agent.
For a fare or award availability request without a trip plan or file, use the
Award flights skill instead of this dashboard skill.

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

# Travel dashboard

Use Markdown for trip plans unless the member asks for a dashboard, trip
website, or file. For those, make one HTML page.

The design is ready in a bundled file. It has all styles, the script, the
section menu, and the counters. Do not read it, copy it, or write your own.

1. Write only the page content to `content.html`, as in the example below.
2. Join the files, with a name that fits the trip:
   `cat /opt/member-runtime/travel/skills/travel-dashboard/page/base.html content.html > lisbon-2027.html`
3. Attach the joined page to this chat and name it in your reply.

For a change, edit `content.html` and join again. If only the page is left,
edit the part after its menu. Do not replace an earlier file unless asked.

Rules for the content:

- Keep the section ids and order. Leave out a section with nothing useful.
  The menu follows the ids.
- Write "To decide" for unknown facts. Do not guess.
- Keep Award flights only when you have Seats.aero results to show.
- Replace every example value. Repeat cards, days, and rows as needed.
- Give each region of the trip one `region`, and each day one `day`. Open only
  the first region.
- Give each place a `data-type` (`eat`, `drink`, `shop`, or `do`) and a
  `data-area` number (1 to 8). Add a filter only when it matches a place.
- Use at most 24 checks. Set `checked` only when the member confirmed it.
- Link only to real `https://` pages, with `target="_blank" rel="noopener"`.
  Do not write `#` links.
- Do not add styles, scripts, embeds, or images from the web.

<!-- prettier-ignore -->
```html
<title>Lisbon and Porto, May 2027</title>
<header class="hero">
  <p class="eyebrow">Two adults · 10 days</p>
  <h1>Lisbon and Porto</h1>
  <p class="lede">One or two sentences on the shape of the trip.</p>
  <ul class="pills"><li>May 8-17, 2027</li><li>2 bases</li></ul>
</header>
<main>
<section id="overview">
  <header><p class="eyebrow">At a glance</p><h2>Overview</h2><p>Why this route works.</p></header>
  <div class="grid">
    <!-- decision, or decision green, wine, gold -->
    <article class="card decision"><span class="kicker">Route</span><h3>Main choice</h3><p>Reason.</p></article>
  </div>
  <!-- callout, or callout urgent, good -->
  <p class="callout"><strong>Good to know:</strong> One key fact.</p>
</section>
<section id="book">
  <header><p class="eyebrow">In order of urgency</p><h2>What to book</h2><p>Nothing is booked yet.</p></header>
  <ul class="booking">
    <!-- now, soon, or later -->
    <li class="check"><label><input type="checkbox"><span><strong>Train to Porto</strong><small>When and why. <a href="https://www.cp.pt/" target="_blank" rel="noopener">Official site</a></small></span><b class="now">Book now</b></label></li>
  </ul>
</section>
<section id="itinerary">
  <header><p class="eyebrow">Day by day</p><h2>Itinerary</h2><p>How to use the plan.</p></header>
  <details class="region" open>
    <summary><h3>Lisbon</h3><span>May 8-12 · 4 nights</span></summary>
    <article class="day">
      <div class="date"><b>Sat</b><time datetime="2027-05-08">May 8</time><span>Lisbon</span></div>
      <div>
        <h4>Arrive and walk the old town</h4>
        <p>The idea of the day.</p>
        <ol class="timeline"><li><time>10:00</time><div><strong>Stop.</strong> Detail and travel time.</div></li></ol>
        <p class="note"><strong>If it rains:</strong> Indoor backup.</p>
        <!-- plain, book, food, or warn -->
        <ul class="tags"><li>Easy walk</li><li class="book">Book ahead</li></ul>
      </div>
    </article>
  </details>
</section>
<section id="logistics"><!-- header; grid of cards --></section>
<section id="stays"><!-- header; grid of cards, each with links --></section>
<section id="places">
  <header><p class="eyebrow">Eat, drink, shop</p><h2>Food and shopping</h2><p>How these were picked.</p></header>
  <div class="places">
    <div class="filters">
      <fieldset><legend>Area</legend><label><input type="radio" name="area" value="" checked>All areas</label><label><input type="radio" name="area" value="1">Lisbon</label></fieldset>
      <fieldset><legend>Type</legend><label><input type="radio" name="type" value="" checked>All types</label><label><input type="radio" name="type" value="eat">Eat</label></fieldset>
    </div>
    <div class="venues">
      <article class="venue" data-area="1" data-type="eat">
        <div class="where"><span>Lisbon</span><b>€€</b></div><h3>Name</h3>
        <p>What to order and why.</p><p>Area, hours, or booking note.</p>
        <div class="links"><a href="https://www.visitlisboa.com/" target="_blank" rel="noopener">Website</a></div>
      </article>
    </div>
  </div>
</section>
<section id="hidden"><!-- lesser-known stops: header; grid of cards --></section>
<section id="flights">
  <header><p class="eyebrow">Points and miles</p><h2>Award flights</h2><p>Cached Seats.aero availability from May 1, 2026. It may be out of date. A live search can confirm it.</p></header>
  <div class="table flights"><table>
    <thead><tr><th>Route</th><th>Date</th><th>Mileage program</th><th>Miles per person</th><th>Seats</th><th>Source</th></tr></thead>
    <tbody><tr><td>SFO-LIS</td><td>May 7</td><td>Program</td><td>Miles + fees</td><td>2, business</td><td><a href="https://seats.aero/" target="_blank" rel="noopener">Seats.aero</a></td></tr></tbody>
  </table></div>
</section>
<section id="budget">
  <header><p class="eyebrow">Estimates</p><h2>Budget</h2><p>For whom, in which currency, and the date you saw the prices.</p></header>
  <div class="table"><table>
    <thead><tr><th>Item</th><th>Estimate</th><th>Notes</th></tr></thead>
    <tbody><tr><td>Stays</td><td>€1,200</td><td>8 nights</td></tr></tbody>
    <tfoot><tr><td>Total</td><td>€1,200</td><td>Without flights</td></tr></tfoot>
  </table></div>
</section>
<section id="decide"><!-- header; grid of decision cards with the next one or two choices --></section>
<section id="sources">
  <header><p class="eyebrow">Checked May 1, 2026</p><h2>Sources</h2></header>
  <ul class="sources"><li><a href="https://www.cp.pt/" target="_blank" rel="noopener">CP: train times</a></li></ul>
</section>
</main>
<footer><strong>Lisbon and Porto</strong><br>Check hours and prices again before you go.</footer>
```
