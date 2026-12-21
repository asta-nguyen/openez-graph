# Public benchmark: OpenEZ vs CodeGraph and Graphify

Everything here runs on public repositories pinned in [`repos.json`](repos.json), so anyone can
repeat it. Date: December 2026. OpenEZ: this repository's `beta` branch, no embeddings
(`EMBEDDING_PROVIDER=none`). CodeGraph: `@colbymchenry/codegraph` 1.6.7, telemetry off. Graphify:
the `graphifyy` pip package with `graphify extract . --code-only`, which makes no LLM calls.

OpenEZ's full index times, index sizes, callers scores and retrieval scores were measured again
on v1.9.0 (median of three runs on one Linux machine). The callers and retrieval scores did not change
except the excalidraw concept suite; one-file update and query times and the other tools' numbers
are from the first run.

| Repo       | Language   | Commit    |
| ---------- | ---------- | --------- |
| excalidraw | TypeScript | `0d01218` |
| fastapi    | Python     | `fa94265` |
| zed        | Rust       | `329ef48` |
| prometheus | Go         | `1492150` |

There are two suites:

- **Suite A** measures the tools directly, with no agent: who calls a function, finding the right
  file for a question, and speed. It costs nothing to run. Results are below.
- **Suite B** asks a real coding agent the same questions with no code tool, with OpenEZ, and with
  CodeGraph. It spends model tokens, so it is ready to run but has no results yet. See
  [Suite B](#suite-b-real-agents).

## Suite A results

### Who calls a function

Ground truth comes from a compiler-grade reference search, not from either tool: the TypeScript
language service for excalidraw ([`ts-callers.ts`](scripts/ts-callers.ts)) and jedi for fastapi
([`py-callers.py`](scripts/py-callers.py)). Only references followed by `(` count as calls.

- **Recall:** share of true call sites the tool reports.
- **Caller precision:** share of reported callers that contain at least one true call.
- **Line precision:** share of exact line numbers the tool reports that are true calls. CodeGraph
  and Graphify print every call line. OpenEZ prints one line per calling function (the first call
  in it) and every line for top-level code, so it is scored on fewer lines.

| Repo (symbols, call sites) | Tool               | Recall | Caller precision | Line precision |
| -------------------------- | ------------------ | -----: | ---------------: | -------------: |
| excalidraw (17, 1,426)     | OpenEZ before beta |  0.487 |                – |              – |
|                            | OpenEZ             |  0.994 |            0.996 |          0.983 |
|                            | CodeGraph          |  0.999 |            0.670 |          0.757 |
|                            | Graphify           |  0.590 |            0.984 |          0.986 |
| fastapi (12, 128)          | OpenEZ             |  1.000 |            1.000 |          1.000 |
|                            | CodeGraph          |  1.000 |            0.741 |          0.810 |
|                            | Graphify           |  0.961 |            0.978 |          0.970 |

- Before `beta`, OpenEZ missed calls made outside any function: top-level code, test callbacks and
  class fields. That was 693 of its 724 misses on excalidraw.
- CodeGraph's lower precision comes mostly from listing `import` lines as call sites and from
  attributing module-level calls to the whole file.
- OpenEZ used to miss 8 recursive calls on fastapi (recall 0.938); self-calls are kept since `beta`.
- OpenEZ's wrong lines on excalidraw are mostly a method with the same name on another object
  (`scene.mutateElement(` next to the free function `mutateElement`) and a class method's own
  declaration line, which look like calls to its line search.
- Graphify misses most calls on excalidraw that go through an object or a re-export.

### Who calls a function: Rust (zed)

[zed](https://github.com/zed-industries/zed) at `329ef48` is the whole workspace: 240 crates, 1,772
`.rs` files, about 1.7 million lines. Rust has no reference search as cheap as the TypeScript
language service, so the truth is syntactic ([`syntax-callers.ts`](scripts/syntax-callers.ts)):
15 function names, each defined exactly once in the repository (snake_case, 10 characters or more,
not a test), with every `call_expression` whose last segment is the name, plus `name(` inside a
macro's arguments. Names that are defined once leave no doubt about which definition a call means;
grep counts for the symbols match.

| Symbols, call sites | Tool               | Recall | Caller precision | Line precision |
| ------------------- | ------------------ | -----: | ---------------: | -------------: |
| 15, 214             | OpenEZ before this |  0.650 |            1.000 |              – |
|                     | OpenEZ             |  0.995 |            1.000 |          1.000 |
|                     | CodeGraph          |  0.995 |            0.984 |          0.986 |
|                     | Graphify           |  0.762 |            1.000 |          1.000 |

| Tool      | Full index | One-file update | Index size |
| --------- | ---------: | --------------: | ---------: |
| OpenEZ    |       28 s |           1.7 s |     626 MB |
| CodeGraph |       90 s |           8.2 s |     546 MB |
| Graphify  |      105 s |            66 s |     343 MB |

Full index is the median of three runs for OpenEZ (v1.9.0) and one run for CodeGraph and Graphify
(zed is large); update is the median of three for OpenEZ and CodeGraph, one run for Graphify
(`graphify update .`). OpenEZ's misses before this were calls inside macros
(`assert_eq!(f(x), …)`), method calls on a local or a field (`editor.f()`), calls on a call result
(`a().f()`), and calls into another workspace crate. The one remaining miss is a method on a call
result in another crate, which OpenEZ does not place by name because builder types from
dependencies (`div().on_action(…)`) would collide.

These symbols favour resolving by name, because each name exists once. To check that OpenEZ's
name-based Rust fallback does not invent callers elsewhere, 40 random edges it added across the
whole graph were read by hand: all pointed at the right method. The fallback only fires for
multi-word names that are not std-style (`as_*`, `unwrap_*`, …), in a crate the caller depends on
by path, never for a receiver whose declared type is another type, and never for a method the
workspace also calls on a dependency's type.

### Who calls a function: Go (prometheus)

[prometheus](https://github.com/prometheus/prometheus) at `1492150`: 786 `.go` files, about
430,000 lines. The truth is built the same way as for zed (`syntax-callers.ts go`): 15 functions
and methods whose name is defined once in the repository, and every call whose last selector is
that name.

| Symbols, call sites | Tool               | Recall | Caller precision | Line precision |
| ------------------- | ------------------ | -----: | ---------------: | -------------: |
| 15, 398             | OpenEZ before this |  0.857 |            1.000 |              – |
|                     | OpenEZ             |  0.985 |            1.000 |          1.000 |
|                     | CodeGraph          |  1.000 |            1.000 |          1.000 |
|                     | Graphify           |  0.734 |            1.000 |          1.000 |

| Tool      | Full index | One-file update | Index size |
| --------- | ---------: | --------------: | ---------: |
| OpenEZ    |      7.0 s |           0.4 s |     106 MB |
| CodeGraph |       13 s |           4.8 s |     117 MB |
| Graphify  |       20 s |            16 s |      98 MB |

OpenEZ used to skip every method call on a value (`engine.SetQueryLimits()`, `h.putSeriesBuffer()`
with `h *Head`), and receiver calls to a method in another file of the same package. It now
works out the value's type from parameters, `var` declarations, composite literals, `new(T)`,
type assertions, a workspace function's first result, and struct fields (embedded ones included),
and only falls back to a method name declared once in the workspace when the source shows no
type. The fallback never fires for a value whose type comes from outside the workspace
(`sb *strings.Builder`, `x := pmetric.NewGauge()`), for a method name the workspace also calls on
such a value, for a package outside the workspace (`binary.PutUvarint`), or from non-test code into
a `_test.go` file. The 6 calls OpenEZ still misses sit in function literals inside a package-level
`var` initializer, which OpenEZ does not attribute to any caller. Full index went from 5.2 s to
6.8 s with the type work (7.0 s on v1.9.0).

### Finding the right file

The same questions go to `code_query` (OpenEZ), `codegraph context`, `codegraph explore` (the
text of its `codegraph_explore` MCP tool), and `graphify query`. Each question lists the files that answer it, checked
against the source. Recall@5: an expected file is in the first five files. MRR: 1 / rank of the first
expected file. Tokens: size of the text an agent would read.

| Repo       | Suite (questions) | OpenEZ R@5 / MRR | CodeGraph context | CodeGraph explore | Graphify    |
| ---------- | ----------------- | ---------------- | ----------------- | ----------------- | ----------- |
| excalidraw | concept (12)      | 0.75 / 0.48      | 0.33 / 0.13       | 0.42 / 0.26       | 0.33 / 0.25 |
|            | identifiers (6)   | 1.00 / 1.00      | 1.00 / 0.81       | 1.00 / 1.00       | 0.83 / 0.83 |
|            | relations (6)     | 1.00 / 1.00      | 0.50 / 0.15       | 1.00 / 0.50       | 0.83 / 0.38 |
| fastapi    | concept (12)      | 0.75 / 0.56      | 0.58 / 0.39       | 0.50 / 0.45       | 0.58 / 0.40 |
|            | identifiers (6)   | 1.00 / 1.00      | 1.00 / 1.00       | 1.00 / 1.00       | 0.83 / 0.83 |
|            | relations (6)     | 1.00 / 1.00      | 1.00 / 0.27       | 1.00 / 0.50       | 1.00 / 0.46 |

| Repo, concept suite | OpenEZ tokens, p50 latency | CodeGraph context | CodeGraph explore | Graphify      |
| ------------------- | -------------------------- | ----------------- | ----------------- | ------------- |
| excalidraw          | 3,780, 48 ms               | 1,110, 552 ms     | 6,267, 450 ms     | 1,741, 922 ms |
| fastapi             | 2,497, 50 ms               | 1,626, 464 ms     | 5,489, 413 ms     | 1,481, 1.2 s  |

CodeGraph and Graphify latency includes starting their CLI for each question; OpenEZ runs in
process. OpenEZ returns line-numbered source, so its answers cost more tokens than CodeGraph's
`context` or Graphify's node lists.

### Speed and size

Median of three runs on a clean checkout ([`run-perf.sh`](scripts/run-perf.sh)). Full index is
`openez init`, which now builds the call graph too; first graph query is the `openez callers` call
right after it. One-file update: append a line to the file in [`repos.json`](repos.json)
(`touchFile`) and run `openez index` or `codegraph sync`. `openez index` leaves the graph to the
next graph query.

| Repo       | Tool      | Full index | First graph query | One-file update | Index size |
| ---------- | --------- | ---------: | ----------------: | --------------: | ---------: |
| excalidraw | OpenEZ    |      2.4 s |            0.45 s |          0.31 s |      78 MB |
|            | CodeGraph |      8.2 s |                 – |          1.79 s |      71 MB |
|            | Graphify  |     21.5 s |                 – |           8.5 s |      16 MB |
| fastapi    | OpenEZ    |      3.5 s |            0.64 s |          0.79 s |      85 MB |
|            | CodeGraph |      5.7 s |                 – |          2.08 s |      36 MB |
|            | Graphify  |     14.5 s |                 – |          10.8 s |      37 MB |

Graphify rows are one run of `graphify extract . --code-only` and `graphify update .`.

OpenEZ's fastapi index took 28.6 s before a quadratic Python statement splitter was fixed on `beta`.

## Read this before quoting the numbers

- OpenEZ's authors wrote the questions and picked the symbols. Both repos are public, so nothing is
  held out; treat the concept suites as the least biased part, since they avoid file and symbol
  names.
- Eight of the 17 excalidraw symbols were looked at while fixing OpenEZ's caller search, before the
  symbol list was frozen.
- jedi's results for methods called on instances were unreliable (it mixed up methods with the same
  name on different classes), so the fastapi set has functions only. OpenEZ's caller search for
  Python instance methods is not measured here.
- Suites are small: one question moves a concept score by about 0.08.
- OpenEZ concept misses: reconciliation, the text editor overlay and the eraser on excalidraw; OpenAPI
  schema generation and the request body size limit on fastapi.

## How to run Suite A

```sh
git clone https://github.com/excalidraw/excalidraw.git && git -C excalidraw checkout 0d01218
git clone https://github.com/fastapi/fastapi.git && git -C fastapi checkout fa94265
export EMBEDDING_PROVIDER=none CODEGRAPH_TELEMETRY=0
bun apps/cli/src/cli.ts init excalidraw && codegraph init excalidraw   # same for fastapi

# Callers: build the truth, then score each tool
bun benchmarks/scripts/ts-callers.ts excalidraw benchmarks/callers/excalidraw-symbols.json /tmp/ex.json
python -I benchmarks/scripts/py-callers.py fastapi benchmarks/callers/fastapi-symbols.json > /tmp/fa.json
bun benchmarks/scripts/score-callers.ts excalidraw /tmp/ex.json openez
bun benchmarks/scripts/score-callers.ts excalidraw /tmp/ex.json codegraph
bun benchmarks/scripts/score-callers.ts excalidraw /tmp/ex.json graphify

# Finding files
bun benchmarks/scripts/run-retrieval.ts excalidraw benchmarks/questions/excalidraw openez
bun benchmarks/scripts/run-retrieval.ts excalidraw benchmarks/questions/excalidraw codegraph-explore
bun benchmarks/scripts/run-retrieval.ts excalidraw benchmarks/questions/excalidraw graphify

# Speed and size
benchmarks/scripts/run-perf.sh excalidraw packages/element/src/mutateElement.ts
```

For zed, clone `https://github.com/zed-industries/zed.git` at `329ef48` (prometheus:
`https://github.com/prometheus/prometheus.git` at `1492150`, with `go` in place of `rust`), then:

```sh
bun benchmarks/scripts/syntax-callers.ts rust zed benchmarks/callers/zed-symbols.json /tmp/zed.json 15
bun benchmarks/scripts/score-callers.ts zed /tmp/zed.json openez
```

The committed `callers/*-truth.json` files are the truth used for the tables above.

The `graphify` tool (pip package `graphifyy`) needs a graph built first with
`graphify extract . --code-only` in each repo, which uses no LLM.

## Before each release

```sh
bun benchmarks/scripts/perf-check.ts excalidraw=<path> fastapi=<path>
```

[`perf-check.ts`](scripts/perf-check.ts) measures OpenEZ alone (full index, first graph query,
one-file update, index size, and `code_query` p50/p95 over the question suites) and compares each
value with [`results/perf-baseline.json`](results/perf-baseline.json). It exits 1 when a value is
more than 25% worse (15% for size) and also worse by a fixed margin, so noise on small timings does
not fail it. Timings depend on the machine: after a deliberate change, or on a new machine, run it
with `--write-baseline` and commit the file.

## Suite B: real agents

[`agent/questions.json`](agent/questions.json) holds 10 tasks (5 per repo): find callers, trace a
flow, and assess the impact of a change. Each lists names a correct answer must mention.
[`agent/run-agents.sh`](agent/run-agents.sh) runs Claude Code headless (`claude -p`) on each task three
ways, with only that setup's MCP server loaded: no code tool, OpenEZ, and CodeGraph. It then prints
how many answers are complete and the median tokens, turns, cost and time per setup.

```sh
RUNS=3 benchmarks/agent/run-agents.sh <dir with excalidraw and fastapi> benchmarks/agent/results
```

It uses your own Claude Code login and spends tokens: 30 agent runs per `RUNS`. No results are
published yet.

`SETUPS` picks the setups to run (default `none openez codegraph`). `openez-search` is OpenEZ plus
the opt-in search context hook (`openez setup claude --search-context`), wired through `--settings`
to this checkout, so comparing it with `openez` shows what the hook changes:

```sh
RUNS=3 SETUPS="openez openez-search" benchmarks/agent/run-agents.sh <dir> benchmarks/agent/results
```

The hook stays off by default unless that comparison shows fewer tokens or turns with as many
complete answers.
