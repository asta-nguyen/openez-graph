<!--
Target branch: `beta`. Pull requests into `main` are only for releases and hotfixes.
See CONTRIBUTING.md for the branch and release flow.
-->

## What and why

<!-- The problem, the change, and any user-visible or compatibility impact. -->

Closes #

## Verification

- [ ] Base branch is `beta`
- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] For CLI changes: `pnpm build:web && pnpm build:cli`, then `bun apps/cli/dist/cli.cjs --version` and an `init` + `status` smoke test in a temporary project
- [ ] Docs updated if commands, MCP tool contracts or storage behavior changed
