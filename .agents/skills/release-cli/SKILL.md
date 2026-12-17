# Release CLI

When the user asks to "release", "publish", "deploy cli", or "bump version", follow the **Release Workflow** section of `AGENTS.md` at the repository root. It is the single source for the release steps.

In short:

1. Bump `apps/cli/package.json` and the `CHANGELOG.md` section on a branch from `beta`, and merge it into `beta`.
2. Verify `beta`: typecheck, tests, `pnpm build:web`, `pnpm build:cli`, `--version`, `--help`, and an `init` + `status` smoke test.
3. Open a `Release vX.Y.Z` pull request from `beta` into `main` that repeats the `Closes #N` lines of the released pull requests; the maintainer merges it with a merge commit.
4. The maintainer pushes the `vX.Y.Z` tag on `main`; `.github/workflows/release.yml` builds the executables, creates the GitHub release and publishes npm.
5. Check the release and npm; the maintainer fast-forwards `beta` to `main` (or, if `beta` moved on, `main` is merged into `beta` through a pull request).

Never push to `main`, create `v*` tags, or run `npm publish` yourself.
