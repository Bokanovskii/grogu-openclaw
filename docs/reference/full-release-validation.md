---
doc-schema-version: 1
summary: "Index of the Full Release Validation reference, one page per reader job"
title: "Full release validation"
read_when:
  - Running or rerunning Full Release Validation
  - Comparing stable and full release validation profiles
  - Debugging release validation stage failures
---

`Full Release Validation` is the release product-validation umbrella. Most work
happens in child workflows so a failed box can be rerun without restarting the
whole release.

Test failures remain failures. Full Release Validation never automatically reruns
failed or timed out jobs. Diagnose the original failure before using an explicit
operator recovery command.

This page is an index. The reference is documented on seven pages, one per
reader job. Open the page that matches your task and complete that validation
pass there.

For a frozen target, declare exact test omissions in the initial request; see
[exact frozen-target test omissions](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/dispatch.md#exact-frozen-target-test-omissions).
The Node and extension inputs validate the selected inventory and remain bound
to the immutable coverage identity.

| Page                                                                                                                                                      | Read it when                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [Dispatch a validation run](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/dispatch.md)                            | Starting a run: Code SHA, Tooling SHA, helper inputs, and the immutable execution plan.            |
| [Continue a failed validation](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/continuation.md)                     | Rerunning one job or failed children on an existing parent, and the post-merge continuation proof. |
| [Extended-stable and changelog-only validation](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/extended-stable.md) | Extended-stable dispatch, changelog-only reuse, coverage policies, and Telegram waivers.           |
| [Top-level stages](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/stages.md)                                       | The umbrella stage matrix, evidence reuse, artifact producers, and decision states.                |
| [Release checks stages](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/release-checks.md)                          | The `OpenClaw Release Checks` stage matrix and the Docker release-path chunks.                     |
| [Release profiles and focused reruns](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/profiles.md)                  | Comparing profile coverage and picking a focused `rerun_group` or suite filter.                    |
| [Evidence to keep](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/evidence.md)                                     | Recording evidence after a pass, and the backing workflow files.                                   |

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as
`/reference/full-release-validation#post-merge-continuation-proof` still
resolves. Each entry points at the page that now holds the content.

- <a id="continue-failed-child-jobs" />[Continue failed child jobs](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/continuation.md#continue-failed-child-jobs)
- <a id="post-merge-continuation-proof" />[Post-merge continuation proof](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/continuation.md#post-merge-continuation-proof)
- <a id="extended-stable-validation" />[Extended-stable validation](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/extended-stable.md#extended-stable-validation)
- <a id="top-level-stages" />[Top-level stages](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/stages.md#top-level-stages)
- <a id="release-checks-stages" />[Release checks stages](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/release-checks.md#release-checks-stages)
- <a id="docker-release-path-chunks" />[Docker release-path chunks](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/release-checks.md#docker-release-path-chunks)
- <a id="release-profiles" />[Release profiles](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/profiles.md#release-profiles)
- <a id="full-only-additions" />[Full-only additions](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/profiles.md#full-only-additions)
- <a id="focused-reruns" />[Focused reruns](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/profiles.md#focused-reruns)
- <a id="evidence-to-keep" />[Evidence to keep](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/evidence.md#evidence-to-keep)
- <a id="workflow-files" />[Workflow files](https://github.com/openclaw/openclaw/blob/main/docs/reference/full-release-validation/evidence.md#workflow-files)

## Related

- [Releasing](/reference/RELEASING)
- [Release validation workflows](https://github.com/openclaw/openclaw/blob/main/docs/ci/release-validation.md)
- [Release performance sweep](https://github.com/openclaw/openclaw/blob/main/docs/reference/release-performance-sweep.md)
