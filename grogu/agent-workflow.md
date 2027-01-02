# Work across Alcove and Grogu

Use this guide to find the owner of a change, pair frontend and backend work,
and debug the right service on GroguBot. Read each repository's `AGENTS.md` and
the nearest scoped instructions before editing. Read the
[product direction](product-direction.md) before you design or review a change.

## Find the owner

| Responsibility                                                               | Source of truth                                                                                                                                                  |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Alcove frontend, client setup, browser checks, and consumed protocol archive | [Bokanovskii/Alcove agent workflow](https://github.com/Bokanovskii/Alcove/blob/main/docs/agent-workflow.md)                                                      |
| Protected HTTP API, streaming, admission, storage, and protected agents      | [`grogu/protected/`](protected/) and its [runtime runbook](protected/README.md)                                                                                  |
| Shared client types and validators                                           | [`packages/gateway-protocol/`](../packages/gateway-protocol/) and its [package contract](../packages/gateway-protocol/README.md)                                 |
| Protected macOS installation and fixed service helpers                       | [`grogu/deploy/protected-bootstrap-macos.sh`](deploy/protected-bootstrap-macos.sh) and the [protected deployment runbook](protected/release-entry.md#entrypoint) |
| Host cleanup                                                                 | [Grogu maintenance](README.md)                                                                                                                                   |
| Member script worker feasibility and offline native boot prototype           | [Member script foundation](protected/member-script-foundation.md), not an enabled runtime                                                                        |

This backend started from OpenClaw `v2026.10.7` (`157d8c2bc3ea2fa183afdc11088e69690bf8e64e`).
The [OpenClaw license](../LICENSE) remains in the repository. No job syncs upstream releases.

Alcove was previously named `Bokanovskii/grogu-protected`. A repository or
product rename does not rename the installed service account or security
identifiers. Do not infer a service migration from a new product name.

Keep each checkout and its dependencies independently owned. Do not switch
another agent's branch or replace an installation that another task uses.
Use [local development](development.md) to set up both repositories without
production access.

## Pair a change to the shared contract

Client DTOs, the typed objects sent across the API, come from
`@openclaw/gateway-protocol/protected` and its exported protected subpaths.
The backend owns these definitions. Do not copy them into a frontend-only
schema or import backend private files from Alcove.

When a change affects a shared contract:

1. Record the affected route, event, capability, and installed-client behavior.
   Read the [protected API runbook](protected/README.md) and package exports.
2. Change the backend owner and shared types together. Alcove accepts unknown
   optional fields. If one side must ship first, say which. Do not add
   compatibility code.
3. Build and pack the protocol package from the exact backend revision.
   `packages/gateway-protocol/package.json` owns `build` and `prepack`.
   Keep the generated archive in a task-owned output directory.
4. Update Alcove's consumed archive, dependency reference, lockfile, and callers
   together through its frontend workflow. Do not hand-edit generated contents.
5. Record both revisions and the archive's SHA-256 digest in the paired PRs.
   Link the PRs and state their merge and deployment order.
6. Prove the changed frontend flow against the matching backend contract.
   Report any untested installed-client or live-provider boundary.

A package version is not a wire protocol number. Follow the
[package versioning contract](../packages/gateway-protocol/README.md#versioning).
Do not bump a version or publish a package without the required approval.
Merging either PR does not deploy a service.

## Change prompts and tool text

Follow these rules for every text that Alcove sends to a model: the
system prompt, tool descriptions, plugin skills, automation instructions, and
per-turn context.

**Write simply.**

- Use short, general instructions in plain words. Do not add a rule for one
  site, product, model, or past mistake.
- Add text only when a test or a real run shows that the model needs it. First
  try to delete or replace words, or to change the tool so that the model needs
  no instruction.
- State each rule once. Do not write "when available" for a tool that is always
  offered, and do not mention features that Alcove does not have.

**Put each instruction in one place.**

Put a rule at the widest level where it applies. If it only fits one task,
keep it out of the system prompt.

| Instruction                                    | Place                                                                                                             |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Identity and the few rules that fit every task | System prompt: `alcoveIdentity` and `alcoveInstructions` in [`copilot-turn.mjs`](member-runtime/copilot-turn.mjs) |
| When and how to use a tool                     | That tool's description                                                                                           |
| Guidance for one kind of task                  | A plugin skill, loaded on demand. It does not repeat tool guidance.                                               |
| What one automation does and when it posts     | That automation's instructions                                                                                    |
| Facts for this turn, such as the time zone     | Turn context, kept empty or very small                                                                            |

**Keep the cached prefix stable.** Providers reuse a cached prompt only while
its first bytes stay the same.

- The system prompt and Alcove's own base tools (names, descriptions, schemas,
  and order) are fixed text. They are the same for every model, and for chats,
  Main, side chats, automations, and Research. Only the SDK's built-in tools can
  differ by model family. An isolated automation omits the personal tools but
  keeps the same start.
- Offer common tools first, then personal tools, then extras for the run.
- Do not put a date, member, model, count, or availability state in the prefix.
  Report a missing service in the tool result.
- Do not change or reorder the tools already offered, or edit earlier messages,
  during a session.

**Check the change.** Record the size in bytes before and after. Compare the
old and new text on Sparky, GPT, and Claude models with the same wording for
each. Include a case that must not trigger the new behavior. Run
`copilot-native-prompt-parity.test.mjs` for a system prompt change.

Test each new or changed tool schema in the native worker request. The worker
accepts at most 16 nested objects or arrays. A tool's `parameters` starts
at level 5, so its schema can use at most 12 levels, including its root.
Flatten nullable unions. One schema over the limit blocks every Send that
offers the tool, even if the model never calls it.

## Use isolated checks

When removing files, run `node scripts/check-alcove-repo-paths.mjs`. The
offline guard checks literal source paths in root package commands, workflows,
and retained path catalogs. Check computed imports and packaged assets at
their owning build or installed entry point; the path guard cannot see them.

Alcove ships its guest skills from `grogu/member-runtime/`. Put test skills in
the test fixture and contributor skills in `.agents/skills/`. Do not add a
second skill catalog at the root.

Choose checks for the files and behavior in the current PR. Use the
[protected isolated fixtures](protected/isolated-verification.md#isolated-verification) for
backend HTTP and administration boundaries. Follow their launcher and network
isolation requirements. Use synthetic identities, a task-owned HOME and state,
and unused loopback ports. Never point a fixture at member or personal state.

Use the frontend guide for Alcove's focused tests, type checks, and browser
proof. Run one heavy check at a time on a memory-limited host. Do not widen a
small PR into whole-repository validation. For documentation-only work, inspect
commands and links and run `git diff --check`.

Keep automated checks and reviews effective and cheap. Reuse existing fixtures
and CI jobs, do not test the same behavior twice, and report the seconds a new
check adds. Run one focused review per change.

Keep the exact commands, results, revisions, and known gaps in the PR.
Follow [scoped review](../AGENTS.md#scoped-review) for code changes.
Tests of a helper do not prove a working frontend/backend flow.

## Choose the service on GroguBot

GroguBot runs the deployed services. A development checkout is not the installed
runtime. Use the operator's configured SSH connection. On the current operator
machine, that alias is `grogubot`. Other installations supply their own host.

| Service                     | Current loopback endpoint on GroguBot | Control owner                                  |
| --------------------------- | ------------------------------------- | ---------------------------------------------- |
| Alcove protected listener   | `http://127.0.0.1:19789/healthz`      | `ai.grogu.protected-control`, target `runtime` |
| Protected Cloudflare Tunnel | `http://127.0.0.1:19790/ready`        | `ai.grogu.protected-control`, target `tunnel`  |

After [prepared-release adoption](protected/release-entry.md#adopt-the-stable-entry-once),
the protected entry owns port 19789 and forwards API traffic to runtime on 19791.
The entry serves client files and maintenance status during runtime shutdown.
Use its dedicated release helper for subsequent protected frontend or backend
updates. A frontend release never restarts the protected runtime.
The earlier control and maintenance helpers remain the native runtime lifecycle
and offline state-check owners.

For a non-disruptive protected-service check, run these commands from the
machine with the configured alias:

```sh
ssh -o BatchMode=yes grogubot 'sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control status runtime'
ssh -o BatchMode=yes grogubot 'sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control status tunnel'
ssh -o BatchMode=yes grogubot 'curl --fail --silent --show-error --max-time 5 --output /dev/null --write-out "%{http_code}\n" http://127.0.0.1:19789/healthz'
ssh -o BatchMode=yes grogubot 'curl --fail --silent --show-error --max-time 5 --output /dev/null --write-out "%{http_code}\n" http://127.0.0.1:19790/ready'
```

The HTTP probes must return `200`. They prove local readiness, not Access
sign-in, frontend compatibility, or a provider reply. For startup failures, use
the [bounded startup-log command](protected/runtime-startup.md#runtime-startup-and-recovery).
Inspect and sanitize its output before sharing. Redaction does not make raw
logs safe to publish.

Do not run `release-check` as a health probe. It requires a stopped listener and
holds the service-state lock. Follow the
[release gates](protected/release-verification.md#verification-and-release-gates) only during
approved maintenance.

The protected helpers bind `/Users/groguProtected` and
`ai.grogu.protected.runtime` / `ai.grogu.protected.tunnel`.
The existing sudo rules grant the fixed control helper root execution and the
fixed maintenance helper execution as `groguProtected`. The operator also has
an existing broader service-account grant. This is not permission to bypass
the fixed helpers or change live state for a documentation task.

Renaming the repository to Alcove requires no new sudo privileges.
Do not rename the account, helper paths, or LaunchDaemon labels to match it.
Any future security migration belongs in the source deployment helpers and
requires explicit approval. Do not edit sudoers, secrets, member records, or
live configuration as part of a source or package rename.

## Save a verified lesson

Versioned documentation is the shared source of truth for coding agents:

| Lesson                                                             | Save it here                                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Product goal or standing owner decision                            | [Product direction](product-direction.md)                                 |
| Repository ownership or cross-repository handoff                   | This guide and Alcove's linked workflow                                   |
| Protected API behavior, setup, recovery, or a fixed helper command | [Protected runtime runbook](protected/README.md) beside its owning source |
| Personal Gateway maintenance or cleanup                            | [Grogu maintenance](README.md)                                            |
| Frontend setup, client behavior, or browser debugging              | Alcove's `docs/agent-workflow.md` and the relevant frontend owner         |
| Required instruction discovery                                     | A compact link in the nearest canonical `AGENTS.md`                       |
| Idea that was measured and rejected                                | The owning document: the idea, the numbers, and when to reconsider it     |
| Reproduction, exact revisions, and results from one task           | The issue or PR, with sanitized evidence                                  |

Use a test or check when it can enforce the lesson. Otherwise, write the
lesson once in the owning document. State the condition, supported action,
expected result, and source or evidence. Replace outdated guidance instead of
adding another procedure. Save the lesson in the same focused PR as the behavior, and
name it in the PR's `Saved knowledge` section. A required check rejects a PR
without that section.
Every code review checks this saved knowledge. See
[scoped review](../AGENTS.md#scoped-review).

Private skills and memory can point to these documents. Session history can
supply evidence, but neither defines requirements for other contributors.
Keep host aliases and private installation choices in operator configuration.
Never save credentials, member content or identifiers, private configuration,
or raw production logs in shared guides or memory.
