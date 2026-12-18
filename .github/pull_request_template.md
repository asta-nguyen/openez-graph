<!--
Target branch: `beta`. Pull requests into `main` are only for releases and hotfixes.
See CONTRIBUTING.md for the branch flow and RELEASING.md for the checks before merging.
-->

## What and why

<!-- The problem, the change, and any user-visible or compatibility impact. -->

Closes #

## Verification

- [ ] Base branch is `beta`
- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] For CLI changes: `pnpm build:web && pnpm build:cli`, then `bun apps/cli/dist/cli.cjs --version` and an `init` + `status` smoke test in a temporary project
- [ ] For storage or indexing changes: an index built by the current release still works after the upgrade, a full reindex inside one MCP session can still be searched, and speed, memory and index size were measured against `beta` (see RELEASING.md)
- [ ] User-visible changes are under `## [Unreleased]` in `CHANGELOG.md`, with what users have to do
- [ ] Docs updated if commands, MCP tool contracts or storage behavior changed
