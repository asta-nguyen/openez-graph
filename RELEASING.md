# Releasing OpenEZ Graph

This is the checklist for taking a change from a branch to a published release. People and agents
follow the same steps. Each check exists because the problem it catches has already happened once.

- Every change lands in `beta` through a pull request. `main` holds released code and only changes
  through a `Release vX.Y.Z` pull request from `beta`, or a hotfix. The branch flow is in
  [CONTRIBUTING.md](CONTRIBUTING.md#branches).
- Only the maintainer merges into `main` and pushes `v*` tags. An agent prepares the release and
  stops before both.
- `.github/workflows/release.yml` is the only publish path. Never run `npm publish` locally.

## What CI checks, and what it does not

- `native.yml` runs on pull requests that touch `packages/native`, `packages/indexer/src` or
  `tests`, and on the same paths on `main`. It builds the native extension and runs seven native
  test files on Linux x64, macOS arm64 and Windows x64.
- `binary.yml` runs on pushes to `beta` that touch `apps/cli`, `apps/web` or `packages`, by hand,
  and from `release.yml`. It builds, signs, smoke-tests and packs the standalone executable on all
  five platforms.
- `release.yml` runs on `v*.*.*` tags, or by hand with an existing tag to publish npm only. It
  checks the tag against `apps/cli/package.json`, builds, attests, creates the GitHub release and
  publishes the npm packages. The npm job is skipped when the `NPM_TOKEN` repository secret is not
  set.

No workflow runs `pnpm typecheck` or the full `pnpm test`, and no pull request builds for macOS
Intel (`darwin-x64`) or Linux arm64. Those problems show up only when you run the checks yourself,
or after the merge into `beta`. The checklists below fill that gap.

## 1. Before merging a pull request into `beta`

Run these on the pull request's branch, up to date with `beta`.

- [ ] **Typecheck and the full test suite.**

  ```bash
  pnpm install --frozen-lockfile
  pnpm typecheck
  pnpm test
  ```

  CI runs neither, so a pull request can be green on GitHub and still fail here.

- [ ] **CLI build** (changes under `apps/cli`, `apps/web` or `packages`).

  ```bash
  pnpm build:web    # always before build:cli, or the CLI bundles a stale web UI
  pnpm build:cli
  bun apps/cli/dist/cli.cjs --version
  bun apps/cli/dist/cli.cjs --help
  ```

  Then run `init` and `status` in a temporary project.

- [ ] **Upgrade from the released index** (changes to storage, the schema, FTS, parser versions or
      indexing). Index a project with the current release, then open the same index with the branch:

  ```bash
  pnpm --filter @openez-graph/native build   # in the checkout, so the branch parses like the release
  export AI_MEMORY_REGISTRY_DB_PATH="$(mktemp -d)/registry.sqlite"   # keeps your real registry out of it
  cp -R <some project> /tmp/upgrade-test && cd /tmp/upgrade-test
  npx -y @openez-graph/cli@latest init .            # index with the released version
  npx -y @openez-graph/cli@latest query "<a question>"

  bun <checkout>/apps/cli/src/cli.ts status
  bun <checkout>/apps/cli/src/cli.ts query "<the same question>"   # same results
  # Add a function to a file, query its name: it must be found.
  # Delete a file, query something only it had: it must be gone.
  ```

  Then compare the upgraded index with a fresh one made by the branch (`openez init` in a second
  copy): the same tables and indexes (`sqlite3 .openez/index.sqlite .schema`), a similar file size,
  and similar times for an edit and a delete. Finally run the released version against the
  upgraded index. If it can no longer read it, the CHANGELOG must say so and tell users what to do.

  PR #80 passed its tests but an index built by 1.9.1 lost two indexes on `chunks` when the branch
  opened it, which made edits and deletes two to four times slower, and 1.9.1 could no longer
  search the converted index.

- [ ] **A long-running MCP session.** In one process, without reopening the database: index, run a
      full reindex (`index_workspace` with `mode: "full"`), search with `code_query`, edit a file and
      search again. The CLI cannot catch this, because each command opens the database fresh.

  The reliable way is a Bun test that drives the server in-process with `createMcpServer` and
  `InMemoryTransport`, as `tests/workspace-isolation.test.ts` does. To check by hand, set up an
  agent with `openez setup <agent>` and ask it to call those tools in that order in one session.

  In PR #80 a full reindex inside a running MCP server left `code_query` empty until the server
  restarted, and later edits never reached the search index.

- [ ] **Speed, memory and index size against `beta`.** On the same machine, measure `beta` first
      and then the branch. Use throwaway clones of the benchmark projects: the script deletes their
      `.openez` directory (saved memories included) and reverts its test edit with `git checkout`.

  ```bash
  git switch beta
  bun benchmarks/scripts/perf-check.ts excalidraw=<path> fastapi=<path> --write-baseline
  git switch <branch>
  bun benchmarks/scripts/perf-check.ts excalidraw=<path> fastapi=<path>
  git checkout -- benchmarks/results/perf-baseline.json   # unless the baseline should change
  ```

  [benchmarks/README.md](benchmarks/README.md#how-to-run-suite-a) says which commits to check out.
  For changes to parsing or indexing, also measure peak memory of `init` on the same repositories
  with `/usr/bin/time -v` (Linux, "Maximum resident set size") or `/usr/bin/time -l` (macOS). Put
  the numbers in the pull request.

- [ ] **Bot review comments.** Check each comment against the code, and reproduce it when you can.
      Fix the ones that are real problems. Reply to the others with the reason, then resolve them.
      Not every bot comment needs a code change, and none should be left unanswered.

- [ ] **CHANGELOG.** Every change a user can notice has a bullet under `## [Unreleased]` in
      `CHANGELOG.md`, in the [Keep a Changelog](https://keepachangelog.com/) groups. A change in
      behaviour goes under `### Changed` and says what users have to do, such as run `openez init`
      or `openez reindex <path>`. If it could break an existing setup (a CLI command, an MCP tool
      schema or the database schema), say so in the pull request, so the maintainer can choose the
      version.

  In 1.9.1, `openez index` and `openez watch` stopped registering the folder they run in. Anyone
  whose setup relied on that needs the CHANGELOG line to know why it stopped working.

- [ ] **Workflow and dependency updates** (Dependabot pull requests, anything in
      `.github/workflows`). Dependabot security updates always target `main`, whatever
      `.github/dependabot.yml` says, so change their base to `beta` first. Pull request CI may not
      run the workflow that changed at all. Run the `binary` workflow on the branch by hand and
      wait for all five platforms:

  ```bash
  gh workflow run binary.yml --ref <branch>
  ```

  (or Actions → binary → Run workflow). Dependabot #73 (`pnpm/action-setup` v6) passed its checks
  and broke the macOS Intel build once it reached `beta`.

## 2. Releasing

### 2.1 Check `beta`

- [ ] The `binary` run for the `beta` commit you are releasing is green on all five platforms:
      `git fetch origin beta && gh run list --workflow binary.yml --commit "$(git rev-parse origin/beta)"`,
      and use that same commit for the clean checkout below. If that commit
      has no run because it did not touch the paths that start the workflow, run it by hand on
      `beta`.
- [ ] In a clean checkout of `beta`, every check from the first two items of section 1 passes.
- [ ] `## [Unreleased]` covers every pull request merged since the last release (when you run 2.1
      again after 2.3, the new `## [X.Y.Z]` section covers them instead):
      `gh pr list --base beta --state merged --search "merged:>YYYY-MM-DD"`.

### 2.2 Choose the version

Read `apps/cli/package.json` for the current version and classify the changes since the last
release:

- **Patch**: bug fixes, doc updates, small UI fixes, no new features.
- **Minor**: new features, significant fixes (security, data integrity), new routes or pages.
- **Major**: breaking changes to CLI commands, MCP tool schemas or the database schema.

Default to minor when several fixes ship together, and ask the maintainer when unsure.

### 2.3 Bump the version on `beta`

On a branch from `beta`:

- Change only the `"version"` field of `apps/cli/package.json`.
- In `CHANGELOG.md`, turn the `## [Unreleased]` entries into a `## [X.Y.Z] - YYYY-MM-DD` section
  below an empty `## [Unreleased]` heading. Use the groups `### Security`, `### Added`,
  `### Changed`, `### Removed` and `### Fixed`, one bullet per entry.
- Update the compare links at the end of the file: `[Unreleased]` from `vX.Y.Z`, plus a new
  `[X.Y.Z]` link.
- Commit both files together as `chore(cli): release vX.Y.Z` and merge the pull request into
  `beta`. Then run the checks in 2.1 again, and check that `bun apps/cli/dist/cli.cjs --version`
  prints the new version.

### 2.4 Open the release pull request

Open a pull request from `beta` into `main` titled `Release vX.Y.Z`. Its description is the
CHANGELOG section, followed by one `Closes #N` line for every issue closed by the pull requests it
releases (GitHub only closes issues when a pull request merges into `main`). Take them from the
description of every pull request merged into `beta` since the last release, whatever merge
method it used: `gh pr list --base beta --state merged --search "merged:>YYYY-MM-DD"`. The maintainer merges
it with a **merge commit**, not squash or rebase, so `main` keeps the history of `beta`.

### 2.5 Tag `main` (maintainer)

Tag only after the release pull request has merged, and check the version on `main` first:

```bash
git fetch origin main --tags
git show origin/main:apps/cli/package.json | grep '"version"'   # must print X.Y.Z
git log -1 --oneline origin/main                                # the Release vX.Y.Z merge commit
git tag vX.Y.Z origin/main
git push origin vX.Y.Z
```

v1.9.1 was first tagged on the 1.9.0 commit, before the release pull request had merged. The
workflow's version check stopped it, so nothing was published, but the tag had to be deleted and
pushed again.

If a tag points at the wrong commit and the release workflow published nothing (no GitHub release,
nothing new on npm), delete it and tag again:

```bash
git push origin :refs/tags/vX.Y.Z
git tag -d vX.Y.Z
```

Once a version is on npm it cannot be published again. Fix the problem in the next patch version
instead.

### 2.6 Check the published release

- [ ] The `release` run for the tag is green:
      `gh run list --workflow release.yml --branch vX.Y.Z` (a tag run is listed under the tag name).
- [ ] The GitHub release `vX.Y.Z` has seven files: `openez-linux-x64.tar.gz`,
      `openez-linux-arm64.tar.gz`, `openez-darwin-arm64.tar.gz`, `openez-darwin-x64.tar.gz`,
      `openez-win32-x64.zip`, `SHA256SUMS` and the Scoop manifest `openez.json`.
- [ ] npm has the new version (skip this when the `NPM_TOKEN` secret is not set, since the npm job
      was skipped): `npm view @openez-graph/cli version`, and the same for the platform
      packages (`@openez-graph/cli-linux-x64`, `-linux-arm64`, `-darwin-arm64`, `-darwin-x64`,
      `-win32-x64`). If the npm job failed, run the `release` workflow by hand with the tag. Versions
      already on npm are skipped.
- [ ] The real install works, in a fresh shell:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.sh | sh
  openez --version                       # X.Y.Z
  npm i -g @openez-graph/cli@X.Y.Z       # only when npm was published
  openez --version                       # X.Y.Z
  ```

  Then, in a test project, run `openez setup claude` (or another agent), start the agent, check
  that `/mcp` lists openez as connected, and ask a question that makes it call `code_query`.

- [ ] After Vercel deploys `main`, <https://openez.astalife.co> loads and
      <https://openez.astalife.co/changelog> shows the new version.

### 2.7 Sync `beta`

The maintainer fast-forwards `beta` to `main`, so both branches point at the released commit. If a
pull request merged into `beta` after the release pull request, merge `main` into `beta` through a
pull request instead.

## Hotfix

For an urgent fix to a released version, branch from `main` and put the fix, the version bump and
its CHANGELOG section (as in 2.3) in one pull request into `main`. Run the checks in section 1 on
it, then tag and check as in 2.5 and 2.6. Afterwards merge `main` back into `beta` through a pull
request.
