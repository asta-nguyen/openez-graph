# Security

## Reporting a vulnerability

Please report security problems privately, not in a public issue. Use
[GitHub's private vulnerability reporting](https://github.com/asta-nguyen/openez-graph/security/advisories/new)
for this repository. Include the OpenEZ version (`openez --version`), your platform, and the steps
to reproduce. You will get an answer once the report has been read; fixes ship in the next release
and are listed under Security in [CHANGELOG.md](CHANGELOG.md).

Only the latest release gets security fixes.

## What OpenEZ protects against

OpenEZ runs locally. It reads the source code of the projects you register, stores an index in
`<project>/.openez/`, and serves it to coding agents over MCP and to you in a web dashboard on
127.0.0.1. It assumes the code it indexes, the agents that call it and the websites open in your
browser may not be trustworthy, and limits what each can reach.

### A cloned repository

- The MCP server never registers a directory on its own. Opening an agent in a freshly cloned
  repository indexes nothing until you run `openez init` or `openez setup <agent>` there.
- `.openez/workspace.json` is only a hint. It counts only when `.openez` is a real directory, the
  file's `rootPath` is that same directory, and the registered workspace with that ID has the same
  root, so a repository cannot ship a file that points the agent at another project.
- A symlinked `.openez` directory, `index.sqlite` (and its `-wal`, `-shm`, `-journal` files) or
  `workspace.json` is refused, so index writes cannot be redirected to another file.
- `openez setup` and `openez uninstall` refuse a symlinked `AGENTS.md`, `CLAUDE.md` or `GEMINI.md`,
  and a `.claude` folder or `.claude/settings.local.json` that links outside the project, so a
  repository cannot point them at another file of yours.
- `openez init` adds `.openez/` to `.git/info/exclude`, so the index is not committed and the
  tracked `.gitignore` is not changed.

### An agent

- MCP tools reach only the project the agent runs in. `workspaceId`, `workspaceIds`, `path` or
  `paths` naming another project are refused, and `list_workspaces` shows only the current
  project. Turn cross-project access on with `openez config set mcp.cross_workspace true` or
  `OPENEZ_MCP_CROSS_WORKSPACE=1`.
- The optional prompt hook (`openez setup <agent> --prompt-context`) adds text from the project's
  files to the agent's context only between `<openez-index-data>` markers, with a header saying
  it is data, not instructions. Copies of the markers inside that text are escaped and control
  and bidi characters are replaced, so code or a file name cannot close the block early.
- `remove_workspace` is hidden and refused unless the server runs with
  `OPENEZ_MCP_ADMIN_TOOLS=1`.
- `memory_recall` returns each note inside `untrustedNote` with a notice, because notes were
  written by earlier agent sessions and may carry instructions from code those sessions read.
  `memory_write` limits a note to a 200-character title, 4000 characters of content and 20 tags.
  Review and delete notes with `openez memory list` and `openez memory rm <id>`.

### Secrets in your project

Indexing skips common secret files by default: `.env` files, keys and certificates, SSH private
keys, package manager and cloud credential files, framework secret files such as
`appsettings*.json`, `wp-config.php` or Spring profile files, Terraform state and vars, Docker
Compose files, and config files named like passwords, tokens, keys or secrets. The README section
[Ignoring files](README.md#ignoring-files) lists every pattern. A `!name` line in `.openezignore`
indexes one of them again; it cannot override `.gitignore`.

Secret values inside other files, for example a password written into `application.yml`, are
still indexed. Keep secrets in files that are skipped or ignored.

### Large files

Source code files larger than 2 MB and other files larger than 4 MB are skipped, because parsing a
dense generated file can take gigabytes of memory. Change the limits with
`openez config set index.max_code_file_bytes <bytes>` and
`openez config set index.max_file_bytes <bytes>`. Source code files use the lower of the two
limits, so indexing code files above 4 MB needs both settings raised. A `.openezignore` entry
does not bring back a file that is over its limit.

### Websites in your browser

The web dashboard (`openez serve --web`) listens on 127.0.0.1 and answers only its own page:

- the Host header must be a loopback name with the server's own port, which stops DNS rebinding
- writes need the server's own `Origin` or `Referer`, which stops cross-site form posts
- every `/api` request except a CORS preflight (`OPTIONS`) needs the `X-Openez-Token` header with a token the server creates when it
  starts and puts in the page, so another website cannot read the API

### Installing

`install.sh` and `install.ps1` check the SHA-256 of the download against the release's
`SHA256SUMS`. When the GitHub CLI is installed and signed in, they also check the archive's build
provenance with `gh attestation verify` and refuse a release after v1.8.0 that fails it. The npm
packages are published with npm provenance. The scripts set up an agent only when you name one.

## Out of scope

- A process running as your user can read and change `~/.openez/` and every `.openez/` directory
  directly; OpenEZ does not protect against local malware.
- Embedding providers you configure (OpenAI, Ollama) receive the code chunks they embed.
