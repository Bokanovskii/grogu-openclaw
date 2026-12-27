---
summary: "Use the offline helper for one member's automations."
doc-schema-version: 1
read_when:
  - "Use the offline helper for one member's automations."
title: "Member automation maintenance"
---

# Member automation maintenance

[Protected runtime index](README.md)

### Maintain one member's automations

The trusted local operator can inspect, create, and patch automations with
`run automations --json`. Stop the protected listener first. Every operation,
including inspection, requires the exclusive state-owner lock. The command
uses the installed service environment and storage key. It does not create
members, impersonate an HTTP client, or change access policy.

Pass exactly one JSON object on stdin, at most 65,536 bytes. Do not pass an
input file path or executable code. Keep private definitions and command output
out of shared logs. For example, inspect a synthetic account with:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run automations --json <<'JSON'
{"operation":"inspect","email":"member@example.test"}
JSON
```

The email must match exactly one approved admission with a bound human subject
and an active canonical profile. Matching ignores case and surrounding spaces.
Missing, removed, unbound, revoked, or ambiguous members are refused.
Inspection returns `profileId`, `catalog`, and owned `automations`.
Each automation includes its definition, `id`, `version`, `enabled`, `state`,
`visibility`, and the latest five lifecycle `runs` with their linked `results`.
Run and result IDs remain available for reconciliation. Add `automationId` to
inspect one owned job. Another member's ID is refused.

Create one paused automation with an explicitly chosen lowercase UUID v4:

```json
{
  "operation": "create",
  "email": "member@example.test",
  "automationId": "11111111-1111-4111-8111-111111111111",
  "definition": {
    "name": "Morning digest",
    "instructions": "Summarize the public sources named in this task.",
    "whenToNotify": "When a useful update appears.",
    "agentId": "grogu",
    "model": { "provider": "sparky", "id": "qwen3.8-flash-next" },
    "contextAccess": "isolated",
    "schedule": { "kind": "cron", "expr": "0 8 * * *", "tz": "America/Los_Angeles" }
  }
}
```

Use the returned catalog for supported agents, models, reasoning, and schedules.
The normal draft validator applies. Omitted reasoning uses the catalog default.
Intraday schedules use the same limits as Alcove clients. Create and patch
also admit the member's own personal models when that member's server GitHub
Copilot account is `ready`; the helper reads that account's live model list, as
`GET /automations/catalog` does. Inspection stays offline and lists only Sparky.
Declare `contextAccess` explicitly: `isolated` excludes ordinary member chats
and memory, while `member` permits the normal member context. Omission retains
the existing legacy member-context behavior.
Creation returns `status: "created"` and `automation`. Repeating the same ID
and normalized definition returns `status: "exists"` without changing its
enabled state or charging storage again. A different definition or foreign ID
is refused. Creation never enables or publishes a job.

Patch only after inspecting the current version:

```json
{
  "operation": "patch",
  "email": "member@example.test",
  "automationId": "11111111-1111-4111-8111-111111111111",
  "expectedVersion": "1",
  "patch": { "enabled": true }
}
```

The patch accepts the existing automation fields, including `schedule`,
`pacing`, and `enabled`, but not ownership, publication, or context access.
It returns `status: "updated"` and the new `automation.version`. A stale
version is refused, as is a definition edit during an active isolated run.
An `enabled`-only patch is accepted during a run and keeps its version. Enabling first provisions the
existing lifecycle metadata through normal quota admission. All storage
measurements, member overrides, owner exemptions, and encryption stay unchanged.

There is no run or delete operation. Restart the listener to use its real
scheduler. For a one-time acceptance run, choose a supported daily time, then
inspect retained evidence offline and patch the intended cadence. Inspection
cannot observe an active live run without first stopping the listener.

Success writes one JSON object to stdout. Failure exits nonzero and writes
`error` and `message` to stderr. Runtime diagnostics also use stderr.
After any uncertain write, inspect before
retrying. Reuse the creation ID, or compare the saved version and fields before
sending another patch. Provisioning can remain committed when a later enable
fails. The inspection result shows the authoritative automation and run state.
No schema, retention, helper, or network permission changes are required.

To recreate the owner's reviewed personal automations, run
`python3 grogu/protected/owner-automations.py <email> <definitions.json>` in the
same stopped-listener window. The definitions stay outside this public repository.
The script refuses any file whose SHA-256 differs from its reviewed digest. It
creates each automation paused through this helper; a repeat reports `exists`.
