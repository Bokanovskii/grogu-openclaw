import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseDocsDocument, resolveDocsFragment } from "./lib/docs-markdown.mjs";

const index = "grogu/AGENTS.md";
const origin = "https://repo.invalid";
const tracked = execFileSync("git", ["ls-files", "-z", "--", "grogu", ".agents/skills"], {
  encoding: "utf8",
}).split("\0");
const docs = new Set(
  tracked.filter(
    (file) =>
      /^grogu\/.*\.mdx?$/.test(file) &&
      !/^grogu\/(?:templates|plugins\/grogu-coordination\/policy)\//.test(file) &&
      !file.endsWith("/SKILL.md"),
  ),
);
const sources = [
  ...docs,
  ...tracked.filter((file) => /^\.agents\/skills\/alcove-[^/]+\/SKILL\.md$/.test(file)),
];
const documents = new Map();
const references = new Map();
let failures = 0;
let checked = 0;

function fail(message) {
  console.error(message);
  failures++;
}

function document(file) {
  if (!documents.has(file)) {
    const { ids, links } = parseDocsDocument(readFileSync(file, "utf8"), undefined, {
      mapLink: (href, line) => ({ href, line }),
    });
    documents.set(file, { ids: new Set(ids), links });
  }
  return documents.get(file);
}

for (const file of sources) {
  const outgoing = new Set();
  references.set(file, outgoing);
  for (const { href, line } of document(file).links) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
      continue;
    }
    checked++;
    const location = `${file}:${line ?? "?"}`;
    const url = new URL(href, `${origin}/${file}`);
    const target = decodeURIComponent(url.pathname).replace(/^\/|\/$/g, "") || ".";
    if (url.origin !== origin || !existsSync(target)) {
      fail(`${location}: ${href}: missing local path`);
    } else if (
      url.hash &&
      /\.mdx?$/.test(target) &&
      !resolveDocsFragment(url.hash, document(target).ids)
    ) {
      fail(`${location}: ${href}: missing Markdown anchor`);
    } else {
      outgoing.add(target);
    }
  }
}

const reached = new Set(docs.has(index) ? [index] : []);
if (!reached.size) {
  fail(`${index}: documentation index is missing`);
}
for (const file of reached) {
  for (const target of references.get(file) ?? []) {
    if (docs.has(target)) {
      reached.add(target);
    }
  }
}
for (const file of docs) {
  if (!reached.has(file)) {
    fail(`${file}: not reachable from ${index}`);
  }
}
console.log(
  `Grogu docs: ${checked} local links checked; ${reached.size}/${docs.size} pages reachable.`,
);
process.exitCode = Number(failures !== 0);
