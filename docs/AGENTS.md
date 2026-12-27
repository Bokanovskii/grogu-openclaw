# Docs Guide

This directory owns docs authoring, published link rules, and docs i18n policy.

## Source Ownership

- Maintainers author `/clawhub/**` pages in [openclaw/clawhub](https://github.com/openclaw/clawhub/tree/main/docs). `scripts/docs-sync-publish.mjs` replaces the entire publish `docs/clawhub/` tree from that source. Do not keep authored copies here.
- This repo therefore holds no `/clawhub/**` page sources, even though `docs/docs.json` lists them in the navigation. Both link-audit modes accept those declared routes without a ClawHub checkout; undeclared routes still fail.
- Keep OpenClaw-specific skill and plugin guidance in the owning OpenClaw docs, such as `docs/cli/skills.md` and `docs/cli/plugins.md`. That guidance covers installation, update, verification, removal, and release trust. Standalone ClawHub CLI and publishing reference belongs upstream.
- For links into `/clawhub/**`, plain `pnpm docs:check-links` does not check fragments. To verify anchors, run `pnpm docs:check-links:anchors` with `OPENCLAW_DOCS_SYNC_CLAWHUB_REPO` pointing to the actual ClawHub source checkout. Without that source, fragments into declared mirrored routes are reported as unverified.
- OpenClaw release history is maintained [upstream](https://github.com/openclaw/openclaw/blob/main/CHANGELOG.md). Alcove maintenance guidance belongs in `grogu/README.md`.

## Local Preview

- Run `pnpm docs:dev -- --page <route>` to preview uncommitted English content using the current website UI. Repeat `--page` for more pages; the preview is bounded to 30 pages.
- Clone `openclaw/docs` as `../openclaw-docs` beside the main checkout and run `npm ci` there first. For another checkout, pass `--site-repo <path>` or set `OPENCLAW_DOCS_SITE_REPO`.
- The preview reads this checkout and writes only ignored `.cache/docs-preview/` output. It does not sync, translate, or publish. Re-run after edits. Use `--build-only` for artifacts without a server, or `--port <port>` to change the loopback server's default port 4173. Serving requires Python 3.
- Website styling and renderer changes belong in `openclaw/docs`; content, navigation, redirects, and the shared publishing parser remain here.

## Published Link Rules

- The publish pipeline pushes docs to `https://docs.openclaw.ai` from the `openclaw/docs` publishing repo, which owns the website design and UI.
- Internal doc links in `docs/**/*.md` must stay root-relative with no `.md` or `.mdx` suffix (example: `[Config](/gateway/configuration)`).
- Section cross-references should use anchors on root-relative paths (example: `[Hooks](/gateway/config-hooks#hooks)`).
- Anchor IDs come from the shared publishing parser in `scripts/lib/docs-markdown.mjs`. Verify them with `pnpm docs:check-links:anchors`. Published heading IDs stay stable. Compatibility aliases never replace an existing target.
- Use an explicit `<a id="stable-section-name" />` for a durable section link when heading wording may change. Keep existing named anchors when reorganizing content.
- README and other GitHub-rendered docs should keep absolute docs URLs so links work outside the docs site.
- Docs content must stay generic: no personal device names, hostnames, or local paths. Use placeholders like `user@gateway-host` and `~/path/to/skills`.
- For tokens, API keys, and credential snippets, follow [Secret Placeholder Conventions](/reference/secret-placeholder-conventions). Keep example values obviously fake so secret scanners stay quiet.

## Docs Content Rules

- When `node-version.mjs`, `package.json` engines, the Bun minimum in `src/infra/runtime-guard.ts`, or the SQLite floors in `src/infra/sqlite-runtime-version.ts` change, update the supported-versions and history tables in `docs/install/node-compatibility.md` and `docs/install/bun-compatibility.md`.
- For docs, UI copy, and picker lists, order services and providers alphabetically. The one exception is a section that explicitly describes runtime order or auto-detection order.
- Keep bundled plugin naming consistent with the repo-wide plugin terminology rules in the root `AGENTS.md`.
- CI verifies JSON5 and JSON config fences that look like whole `openclaw.json` documents against the schema. `pnpm docs:check-config-examples` runs that verification. Deliberately partial or legacy snippets opt out with `validate=false` in the fence info string.
- Generated plugin docs come from `pnpm plugins:inventory:gen`. Do not hand-edit the generated inventory.
- Publishing and packaging generate the public and packaged docs map from `pnpm docs:list --headings`. Keep only the small source stub at `docs/docs_map.md`. Never commit the expanded heading mirror.

## Internal Docs

- Long-lived private operator docs belong in a private operator repo outside this one.
- Repo-local internal scratch/mirror docs may live under ignored `docs/internal/`.
- Never add `docs/internal/**` pages to `docs/docs.json` navigation or link them from public docs.
- `scripts/docs-sync-publish.mjs` excludes and prunes `docs/internal/**` from the public `openclaw/docs` publish repo if a page is force-added later.
- Root `docs/AGENTS.md` and `docs/CLAUDE.md` are repository instructions, not public pages. Source sync excludes and prunes them; translation finalization removes their locale copies. Public workspace templates under `docs/reference/templates/**` remain published.
- Internal docs may mention repo paths, private app names, 1Password item names, and runbooks, but never include secret values.

Localization and historical OpenClaw scorecards are maintained upstream.
