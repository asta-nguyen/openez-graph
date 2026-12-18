# Contributing to OpenEZ Graph

Thanks for helping improve OpenEZ Graph. Keep changes focused, local-first, and easy to verify.

## Development setup

Requirements:

- [Bun](https://bun.sh) 1.1 or newer
- pnpm 10

```bash
git clone https://github.com/asta-nguyen/openez-graph.git
cd openez-graph
pnpm install
pnpm typecheck
pnpm test
```

If you built the native addon (`pnpm --filter @openez-graph/native build`, which needs Rust),
build it again after each pull that changes `packages/native`. The scanner uses an old addon as
it is, so whatever the new Rust code adds is missing until it is rebuilt: in 1.10.0, files
matched by name with no extension, such as `Dockerfile`. New extensions need no rebuild, because
the scanner passes its extension list to the addon.

Useful development commands:

```bash
pnpm start       # web UI and MCP server
pnpm dev:web     # web UI and local API
pnpm mcp         # MCP server only
pnpm build:web   # production web build
pnpm build:cli   # CLI bundle
```

## Architecture rules

- Keep SQLite in WAL mode as the default storage path.
- Keep the runtime multi-workspace aware; use `workspaceId` as the canonical key.
- Treat the CLI and MCP server as primary interfaces. The web app is a management layer.
- Do not add Postgres, Redis, Docker, or embeddings as requirements for the default workflow.
- Keep `.openez/` runtime data out of Git.

## Branches

- `beta` is the integration branch. Every change lands there first and is tried out before it is released.
- `main` is the released code. It only changes through a release pull request from `beta` (or a hotfix). The website deploys from `main`, and every `v*` tag is cut from `main`.
- Do not push directly to `main` or `beta`, and never force-push either branch.

## Making a change

1. Get a branch based on `beta`:
   - **Outside contributors:** fork the repository, then create a branch from `beta` in your fork.
   - **Collaborators with write access:** create the branch from `beta` in this repository. No fork is needed.

   Name it by kind: `feat/<topic>`, `fix/<topic>`, `perf/<topic>`, `docs/<topic>`.

2. Make the smallest change that solves the problem.
3. Add or update a focused Bun test for non-trivial behavior.
4. Run the checks in [Verification](#verification).
5. Open a pull request **into `beta`**, not `main`. GitHub suggests `main` because it is the default branch, so change the base before you create the pull request.
6. List the issues the pull request fixes as `Closes #N` in its description. GitHub only closes issues automatically when a pull request merges into `main`, so they stay open on `beta` and close when the release pull request carries them to `main`.

A pull request into `beta` needs one approving review and passing checks. Merging a change under `apps/cli`, `apps/web` or `packages` into `beta` builds the standalone binaries for every platform automatically.

Use clear, scoped commit messages such as `fix(mcp): resolve workspace from project hint`.

## Verification

Run these checks before opening a pull request. CI does not run them, so a green pull request on GitHub does not mean they pass. [RELEASING.md](RELEASING.md#1-before-merging-a-pull-request-into-beta) lists the full checks before a merge into `beta`, including the upgrade, MCP session and benchmark checks for storage and indexing changes.

```bash
pnpm typecheck
pnpm test
```

For CLI changes:

```bash
pnpm build:web
pnpm build:cli
bun apps/cli/dist/cli.cjs --version
bun apps/cli/dist/cli.cjs --help
```

Also smoke-test `init` and `status` in a temporary project when changing workspace registration, indexing, storage, or CLI behavior.

## Pull requests

- Keep each pull request centered on one problem.
- Describe user-visible behavior and any compatibility impact.
- Include tests for bug fixes and new behavior.
- Update documentation when commands, MCP tool contracts, or storage behavior change.
- Do not include generated `.openez/` data or unrelated formatting changes.

Breaking CLI commands, MCP tool schemas, and database schemas require explicit discussion before implementation.

## Releases

Releases are cut by the maintainer, following [RELEASING.md](RELEASING.md): the version bump and `CHANGELOG.md` section go into `beta` through a pull request, a `Release vX.Y.Z` pull request from `beta` is merged into `main` with a merge commit, and the `vX.Y.Z` tag on that commit builds and publishes the release. Only the maintainer merges into `main` and creates `v*` tags.

## Reporting issues

Open an issue at <https://github.com/asta-nguyen/openez-graph/issues> with:

- steps to reproduce
- expected and actual behavior
- OpenEZ, Bun, and operating system versions
- relevant logs with secrets and private source code removed

Feature requests should explain the workflow being improved, not only the proposed implementation.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
