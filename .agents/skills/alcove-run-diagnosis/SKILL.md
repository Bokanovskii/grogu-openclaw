---
name: alcove-run-diagnosis
description: Diagnose a failed, stalled, or misleadingly successful Alcove chat, automation, or Research run from its recorded evidence.
---

# Diagnose an Alcove run

1. Find the exact run in [Health](../../../grogu/protected/feedback-and-telemetry.md).
   Record its time range, last phase, and reason. If there is no admitted run,
   check [scheduling](../../../grogu/protected/automation-scheduling.md) and
   [startup](../../../grogu/protected/runtime-startup.md) before blaming a tool.
2. For an unexplained failure, compare disk and worker evidence with the
   failure time. The [read-only superblock check](../../../grogu/protected/member-worker-installation.md#trusted-live-boot-and-cold-admission)
   shows errors recorded when read, not when a past run failed. A ready
   `/healthz` does not rule out guest disk errors.
3. List recorded tool outcomes, durations, and errors. Mark missing fields
   unknown. A successful run can contain failed tool calls or no useful read.
   Use [turn activity](../../../grogu/protected/turn-activity.md) for field details.
4. Compare other runs in the same retained window. State whether the evidence
   shows one run, one member, or a wider problem. Missing traces prove neither.
5. Compare the reported facts and reply with the available source evidence.
   If there is no source read, do not treat the reply or a source card as proof.
6. If an unexpected failure has no recorded reason, record an observability
   defect separately from the original failure. Report what is proven, likely,
   or unknown. Do not publish private run data.

This skill does not authorize a restart, repair, or live state change.
