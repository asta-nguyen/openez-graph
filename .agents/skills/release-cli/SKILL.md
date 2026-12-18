# Release CLI

When the user asks to "release", "publish", "deploy cli", or "bump version", follow `RELEASING.md` at the repository root. It is the single source for the release steps.

In short:

1. Bump `apps/cli/package.json` and the `CHANGELOG.md` section on a branch from `beta`, and merge it into `beta`.
2. Verify `beta`: the `binary` workflow is green on all five platforms; typecheck, tests, `pnpm build:web`, `pnpm build:cli`, `--version`, `--help`, and an `init` + `status` smoke test.
3. Open a `Release vX.Y.Z` pull request from `beta` into `main` that repeats the `Closes #N` lines of the released pull requests; the maintainer merges it with a merge commit.
4. After the release pull request merges and `apps/cli/package.json` on `main` shows the new version, the maintainer pushes the `vX.Y.Z` tag on that merge commit; `.github/workflows/release.yml` builds the executables, creates the GitHub release and publishes npm.
5. Check the release (seven files), npm (skip when the `NPM_TOKEN` secret is not set), a real install with `install.sh`, and with `npm i -g` only when npm was published, `openez setup` plus `/mcp` in an agent, and the website's changelog page; the maintainer fast-forwards `beta` to `main` (or, if `beta` moved on, `main` is merged into `beta` through a pull request).

Never push to `main`, create `v*` tags, or run `npm publish` yourself.
