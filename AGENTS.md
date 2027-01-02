# Alcove backend instructions

This repository owns the Alcove backend. Start with the [repository map](README.md),
[product direction](grogu/product-direction.md), and [local setup](grogu/development.md).
Read the [Grogu instruction map](grogu/AGENTS.md) and the closest scoped instructions
before editing. Follow the [agent workflow](grogu/agent-workflow.md) for changes
that cross the host, guest, plugins, or web app.

Alcove retains code and history from OpenClaw. Keep the license, credits, and
notices. Do not merge upstream releases. Check upstream for security fixes to
code that Alcove still uses. The personal OpenClaw Gateway is retired. Do not
start, restart, or repair it.

## Design and implementation

- Give each decision and state write one owner. Callers use that owner's facts
  and operations. Adapters translate contracts. Caches need a clear invalidation
  rule. Keep optional capabilities in plugins and use their documented SDK.
- Preserve member behavior and latency. Keep transcripts and model prompt
  prefixes stable. Bound generated context and make it deterministic. Preserve
  lazy loading and keep file scans out of runtime requests.
- Follow the real entry point to reproduce a failure. Read the owner, callers,
  tests, and history before changing it. Remove replaced paths and migrate all
  affected callers together. Add no compatibility layer unless a shipped
  contract requires it and the change names its removal path.
- Preserve access checks and revalidate live authority after awaited work and
  before side effects. Keep configurations, service paths, security identifiers,
  and stored data stable unless the task explicitly changes them.
- Use typed contracts and schemas at boundaries. Surface failures and record
  intentional non-actions. Regenerate derived files from their owners.
- Follow the [database rules](docs/reference/database-schemas.md) for data
  changes. Use SQLite for state and caches. Use the writer broker and read
  workers, not the Gateway main thread. Keep transactions synchronous.
  Check schemas at admission, not for each request. Use [Doctor transforms](docs/gateway/doctor/config-migrations.md)
  for retained OpenClaw configuration migrations.

## Work and proof

- Check `git status -sb` before editing or using GitHub. Preserve work owned by
  others. Do not switch another task's checkout or replace its dependencies.
- Read the relevant docs and use commands from `package.json`. Follow the
  [script instructions](scripts/AGENTS.md) for tooling and the
  [test guides](docs/help/testing/suites.md) for suite selection.
- Prove behavior at the owning boundary. Run focused checks on the affected
  paths. For visual changes, inspect sanitized screenshots before and after.
  Record exact commands, results, and any gaps. Do not mask test failures.
- When removing files, check build inputs, runtime file loads, and test and
  package catalogs. Run the [repository path guard](grogu/agent-workflow.md).
  For unreachable-file deletions, compare the pinned build outputs and guest inputs.
- Use one focused pull request per change, subject to task authority. Follow
  [contribution rules](CONTRIBUTING.md), the PR template, and owner review.
  Report the problem, member impact, proof, and saved knowledge. Keep lasting
  guidance in the document that owns the behavior.

## Authority and live operations

- Review and triage are read-only. Confirm authority before changing live
  state, restarting a service, publishing, releasing, or deleting unrelated
  work. Version bumps, dependency patches, and changes to data retention,
  access, or storage contracts need explicit approval. A merge is not a release.
- Keep credentials, private data, and unreleased model identities out of
  source, logs, transcripts, and shared evidence. Use synthetic fixtures.
  Run untrusted contribution code only in an approved environment without secrets.
- Follow the [protected release contract](grogu/protected/release-entry.md#maintenance-contract).
  Allow approved maintenance to drain active work within its time limit.
  Do not kill live processes or write to live databases to clear work. Confirm
  recovery and report interrupted runs.
- Do not keep backups on GroguBot. Keep rollback files only while their
  operation needs them. The producer owns [scratch cleanup](grogu/README.md#grogubot-host-scratch-cleanup).
  Do not delete files that a process still writes.

## Scoped review

Before committing or landing a nontrivial code change, finish your own review
and focused validation. Request one independent, read-only Copilot review.
Follow the [review skill](.agents/skills/autoreview/SKILL.md), but do not use
Codex CLI for this repository.

Give the reviewer the full diff, expected behavior, proof, and known gaps.
Ask for high-confidence P0/P1 defects and incorrect or missing saved guidance.
Do not ask the reviewer to rerun tests, delegate, or publish. Verify findings
before editing. After a fix, recheck only affected behavior and open findings.
If review is incomplete, report the gap and pause actions that require it.
Documentation-only changes and findings-only requests need no separate review
unless the user requests it or an enforced gate requires it.
