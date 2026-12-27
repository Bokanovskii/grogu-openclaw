---
name: alcove-fix-proof
description: Prove an Alcove fix through the original failing flow, a focused local check, and installed evidence when required.
---

# Prove an Alcove fix

1. Reproduce the exact failing item and record the observed outcome. If it
   cannot be reproduced, say so and keep the evidence gap explicit.
2. Use the cheapest isolated check through the real code path. Make sure that
   it fails without the fix and passes with it. Use
   [isolated verification](../../../grogu/protected/isolated-verification.md)
   for HTTP and administration contracts.
3. For model-facing text, keep the current wording as the baseline. Use
   Sparky, Luna, and Haiku. Run the same cases at least three times per model
   with each version. Grade the
   outcomes, including a case that must not trigger. Follow the
   [prompt change rules](../../../grogu/agent-workflow.md#change-prompts-and-tool-text).
   Use [on-demand automation evaluations](../../../grogu/protected/isolated-verification.md#on-demand-automation-evaluations) for repeatable outcome comparisons.
4. Use [candidate proof](../../../grogu/protected/release-verification.md#candidate-proof-lane)
   for native changes that need it. A merge or candidate run does not prove
   the fix is live. After an authorized release, confirm the exact revision
   and replay the failing item through the installed production boundary.
5. Save sanitized evidence before deleting authorized test data. Verify
   deletion. If the evidence is missing or a fixture is unsettled, follow
   the [proof cleanup rules](../../../grogu/protected/release-verification.md).

This skill does not authorize a live check that changes state.
