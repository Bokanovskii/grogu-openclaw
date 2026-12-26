import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chromium } from "playwright";

const imageRoot = "/opt/member-runtime/";
const skill = readFileSync(
  new URL("../member-runtime/travel/skills/travel-dashboard/SKILL.md", import.meta.url),
  "utf8",
);
// Follow the command the model runs, so a wrong path in the skill fails here.
const basePath = /`cat (\S+) content\.html > \S+`/u.exec(skill)?.[1] ?? "";
const base = readFileSync(
  new URL(`../member-runtime/${basePath.slice(imageRoot.length)}`, import.meta.url),
  "utf8",
);
const content = /```html\n([\s\S]+?)\n```/u.exec(skill)?.[1] ?? "";

void test("the travel page design has its own colors and no text to fill in", () => {
  assert.ok(basePath.startsWith(imageRoot));
  const dockerfile = readFileSync(new URL("../member-runtime/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /^COPY .*travel\/ \/opt\/member-runtime\/travel\/$/mu);
  assert.doesNotMatch(
    base,
    /\b(?:Canvas|CanvasText|GrayText|Highlight|HighlightText|LinkText|ButtonFace|ButtonText|Field|FieldText)\b|light-dark\(|prefers-color-scheme/u,
  );
  // Alcove replaces the values of its own theme names inside the preview.
  for (const [, name] of base.matchAll(/var\(--([\w-]+)/gu)) {
    assert.match(name ?? "", /^(?:trip-[\w-]+|all|c\d+)$/u);
  }
  assert.doesNotMatch(base, /\{\{|\[(?:Trip|City|Date)|lorem|https?:\/\//iu);
  assert.doesNotMatch(content, /<style|<script|<iframe|style=|href="(?!https:\/\/)/u);
});

void test("a travel page works in Alcove's script-free preview", { timeout: 30_000 }, async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    colorScheme: "dark",
    reducedMotion: "reduce",
    viewport: { width: 390, height: 800 },
  });
  page.setDefaultTimeout(5_000);
  await page.setContent(
    '<!doctype html><style>body{margin:0}iframe{border:0;width:100%;height:780px}</style><iframe sandbox=""></iframe>',
  );
  await page.locator("iframe").evaluate((frame, html) => {
    (frame as HTMLIFrameElement).srcdoc = html;
  }, base + content);
  const frame = page.frameLocator("iframe");

  // Every section in the page has one working menu link; missing sections have none.
  const ids = await frame
    .locator("main > section")
    .evaluateAll((sections) => sections.map((section) => section.id));
  const links = frame.locator(".menu a:visible");
  assert.deepEqual(
    await links.evaluateAll((items) =>
      items.map((item) => item.getAttribute("href")?.replace("about:srcdoc#", "")),
    ),
    ids,
  );
  await frame.locator(".menu a:visible", { hasText: "Sources" }).click();
  await frame.locator("#sources:target").waitFor();
  const menuTop = await frame
    .locator(".menu:visible")
    .evaluate((menu) => menu.getBoundingClientRect().top);
  assert.equal(menuTop, 0, "the menu stays in view");
  await frame.locator(".preview-note:visible").waitFor();
  assert.equal(await frame.locator("button:visible, [type=search]:visible").count(), 0);

  // Progress and filters work without a script.
  const bar = () =>
    frame.locator(".booking").evaluate((list) => getComputedStyle(list, "::before").backgroundSize);
  assert.match(await bar(), /^0% /u);
  await frame.locator(".check input").first().check();
  assert.match(await bar(), /^100% /u);
  const venue = frame.locator(".venue").first();
  await venue.evaluate((card) => card.setAttribute("data-type", "shop"));
  await frame.getByLabel("Eat", { exact: true }).check();
  await venue.waitFor({ state: "hidden" });
  await frame.getByLabel("All types").check();
  await venue.waitFor({ state: "visible" });

  // Long notes must not break words or amounts in the other columns.
  const brokenWords = await frame.locator("#budget table").evaluate((table) => {
    for (const row of table.querySelectorAll("tbody tr")) {
      row.children[0]!.textContent = "Accommodation in Edinburgh";
      row.children[1]!.textContent = "£2,484";
      row.lastElementChild!.textContent = "Estimate for two adults, checked 26 Dec 2026. ".repeat(
        8,
      );
    }
    const broken: string[] = [];
    for (const cell of table.querySelectorAll("th, td")) {
      const text = cell.firstChild!;
      for (const word of (text.textContent ?? "").matchAll(/\S+/gu)) {
        const range = document.createRange();
        range.setStart(text, word.index);
        range.setEnd(text, word.index + word[0].length);
        if (range.getClientRects().length > 1) {
          broken.push(word[0]);
        }
      }
    }
    return broken;
  });
  assert.deepEqual(brokenWords, []);

  const layout = await frame.locator("html").evaluate((root) => ({
    overflow: root.scrollWidth - root.clientWidth,
    paper: getComputedStyle(root).backgroundColor,
  }));
  assert.deepEqual(layout, { overflow: 0, paper: "rgb(247, 243, 235)" });

  // The downloaded page keeps confirmed items, then remembers the reader's own changes.
  await page.route("https://trip.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: base + content.replace('<input type="checkbox"', '<input type="checkbox" checked'),
    }),
  );
  await page.goto("https://trip.test/");
  const confirmed = page.locator(".check input").first();
  assert.equal(await confirmed.isChecked(), true);
  await confirmed.uncheck();
  await page.reload();
  assert.equal(await confirmed.isChecked(), false);
});
