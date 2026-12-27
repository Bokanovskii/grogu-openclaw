# Contribute to the Alcove backend

Start with the [Grogu instruction map](grogu/AGENTS.md) and the
[product direction](grogu/product-direction.md). For a change that crosses the
frontend and backend, follow the [shared contract guide](grogu/agent-workflow.md).

## Source dependencies

Use a Node version allowed by [`package.json`](package.json). From the repository
root, run `pnpm install --frozen-lockfile` with the package manager version in
that file. Give each checkout its own dependency installation. Do not replace
an installation that another checkout, build, or test uses.

## Pull requests

Keep each pull request focused on one change. Run the smallest tests that prove
the changed behavior. For a change to the host build or its inputs, follow the
[backend artifact guide](grogu/protected/release-entry.md#prepare-exact-artifacts).
Record the proof and any gaps in the pull request. Do not put live configuration,
credentials, or member data in issues, pull requests, or test evidence.
