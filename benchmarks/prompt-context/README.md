# Prompt context hook: does it help?

`openez setup claude|codex|gemini --prompt-context` adds a hook that runs before each prompt and
adds index lookups for the symbols and files the prompt names (definition, callers, callees, the
start of the source, or a file outline). It is off by default. This page records how it was
measured and why it stays off by default. Date: December 2026, `beta` branch, no embeddings.

## What the hook adds

It only fires when a prompt names something the index knows exactly: a code-shaped name
(`snake_case`, `camelCase`, `Class.method`, `ns::fn`, `name()`, or any word in backticks) that
matches at most 3 symbols, or a file path. A plain-language prompt ("how does indexing work?")
gets nothing, because ranked search always returns something and there is no score that tells a
good match from a weak one. The block is capped at 1,200 tokens by default (200 to 2,400 with
`OPENEZ_PROMPT_CONTEXT_TOKENS`), at most 600 tokens per symbol or file, 3 symbols and 2 files.

## 1. Relevance on real issues (no agent)

[`relevance.ts`](relevance.ts) runs the hook on the 10 closed issues in [`cases.json`](cases.json)
(issues written before the work, #43 to #56) and compares the files it injects with the non-test
files the fix changed. Issues #53 to #56 were fixed in one commit, so they share its files.

| Prompt             | Fired | Injected a changed file | Mean file precision | Mean tokens | Mean time |
| ------------------ | ----- | ----------------------- | ------------------- | ----------- | --------- |
| Issue title only   | 0/10  | -                       | -                   | 0           | 217 ms    |
| Issue title + body | 9/10  | 7 of 9                  | 0.55                | 688         | 405 ms    |

Time is one `bun apps/cli/src/cli.ts` process per prompt (source mode, including Bun start-up), on
this repository's index of 415 files.

Short task prompts like the titles name no code, so the hook stays silent. Long issue texts name
the functions involved, and about half of what the hook injects is a file the fix touched. The
misses are mostly files the text mentions in passing (`benchmarks/repos.json`) or a helper next
to the real change.

## 2. With and without the hook (agent stand-in)

No headless agent CLI could run on the measuring machine (`claude -p` was not signed in), so this
used Claude Code subagents as a stand-in: one fresh read-only subagent per issue and arm, the same
model and tools in both arms, and the task "which non-test files and functions would need to
change to address this issue?". Arm A read the issue text; arm B read the issue text followed by
exactly what the hook prints for it. The 8 issues are the ones where the hook fired. One run per
arm.

| Issue | A tokens  | B tokens  | A tool calls | B tool calls | A time  | B time  | Named a changed file (A / B) |
| ----- | --------- | --------- | ------------ | ------------ | ------- | ------- | ---------------------------- |
| #43   | 150,752   | 151,757   | 7            | 7            | 28.6 s  | 30.6 s  | yes / yes                    |
| #45   | 157,880   | 153,734   | 6            | 9            | 31.5 s  | 35.0 s  | yes / yes                    |
| #46   | 146,053   | 152,411   | 6            | 6            | 24.3 s  | 25.0 s  | yes / yes                    |
| #47   | 145,022   | 146,760   | 5            | 6            | 21.0 s  | 24.6 s  | yes / yes                    |
| #48   | 141,769   | 143,368   | 5            | 5            | 16.3 s  | 16.6 s  | yes / yes                    |
| #53   | 150,597   | 147,909   | 7            | 8            | 30.9 s  | 29.0 s  | yes / yes                    |
| #54   | 144,489   | 142,172   | 6            | 4            | 20.1 s  | 15.5 s  | yes / yes                    |
| #55   | 148,855   | 149,975   | 4            | 5            | 19.1 s  | 23.1 s  | yes / yes                    |
| Total | 1,185,417 | 1,188,086 | 46           | 50           | 191.8 s | 199.4 s | 8 / 8                        |

Both arms found a changed file every time, and the hook saved nothing: tokens were the same
(+0.2%), tool calls and time slightly higher with it. The issues already name the functions
involved, so the agent's first search lands on them either way.

### What this does not show

- A real agent session with the hook installed. The subagents read the context from a file, while
  a real hook puts it next to the prompt; the subagent token counts include a large fixed system
  prompt, so small differences are noise.
- Repeat runs: one run per arm, 8 issues.
- Fresh code: the current code already contains each fix, which makes "where is it?" easy for
  both arms.
- Long sessions, where the hook adds up to 1,200 tokens to every prompt that names code and that
  context stays in the window.

## Recommendation

Keep it opt-in. In these runs it did not make the agent faster, cheaper or more accurate, and every
prompt it fires on leaves up to 1,200 more tokens in the context window, the cost CodeGraph's own
README warns about for its retrieval context. It may still help with short prompts that name a
symbol in a large or unfamiliar repository; rerun this comparison with a headless agent
(`claude -p` or `codex exec`, median of several runs) before turning it on by default.
