import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Command } from "commander";

import { resolveMaxFileBytes } from "@openez-graph/indexer";
import {
  clampSearchContextTokens,
  createSourceReader,
  searchContext,
  searchPatternNames,
  type SearchContextResult,
} from "@openez-graph/core";

import { findHookWorkspace } from "./prompt-hook-command";

/** Setting this to 1 turns the hook off without editing any agent config. */
export const SEARCH_CONTEXT_OFF_ENV = "OPENEZ_NO_SEARCH_CONTEXT";
/** Token budget for the added block (200..1200, default 600). */
export const SEARCH_CONTEXT_TOKENS_ENV = "OPENEZ_SEARCH_CONTEXT_TOKENS";

/** The hook gives up and prints nothing after this long, so a search never waits on it. */
const DEFAULT_TIME_LIMIT_MS = 2000;
/** Most blocks added in one agent session, so a long session of searches stays cheap. */
const DEFAULT_SESSION_LIMIT = 8;
/** Most patterns taken from one shell command. */
const MAX_PATTERNS = 3;

interface HookEvent {
  tool_name?: unknown;
  tool_input?: { pattern?: unknown; command?: unknown } | null;
  session_id?: unknown;
  cwd?: unknown;
}

function readStdinEvent(): HookEvent {
  if (process.stdin.isTTY) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(0, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Splits a shell command into simple commands (at `;`, `&&`, `||`, `|`, `&` and line breaks)
 * and each into words, following single quotes, double quotes and backslashes. It runs nothing
 * and expands nothing: `$VAR` and globs stay as written.
 */
export function splitShellCommand(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "'") {
      const close = command.indexOf("'", index + 1);
      const end = close === -1 ? command.length : close;
      word += command.slice(index + 1, end);
      inWord = true;
      index = end;
    } else if (char === '"') {
      inWord = true;
      for (index++; index < command.length && command[index] !== '"'; index++) {
        if (command[index] === "\\" && /["\\$`]/.test(command[index + 1] ?? "")) index++;
        word += command[index];
      }
    } else if (char === "\\") {
      inWord = true;
      if (command[index + 1] === "\n") index++;
      else word += command[++index] ?? "";
    } else if (char === ";" || char === "&" || char === "|" || char === "\n") {
      endCommand();
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

// Options that take a value, so the next word is not the pattern. One letter each for short
// options; long ones are matched with or without `=value`.
const GREP_SHORT_VALUES = new Set(["e", "f", "m", "A", "B", "C", "d", "D", "O"]);
const GREP_LONG_VALUES = new Set([
  "regexp",
  "file",
  "max-count",
  "after-context",
  "before-context",
  "context",
  "include",
  "exclude",
  "exclude-dir",
  "exclude-from",
  "label",
  "binary-files",
  "devices",
  "directories",
  "max-depth",
  "threads",
  "open-files-in-pager",
]);
const RG_SHORT_VALUES = new Set(["e", "f", "g", "t", "T", "m", "A", "B", "C", "E", "j", "M", "r"]);
const RG_LONG_VALUES = new Set([
  "regexp",
  "file",
  "glob",
  "iglob",
  "type",
  "type-not",
  "type-add",
  "type-clear",
  "max-count",
  "after-context",
  "before-context",
  "context",
  "encoding",
  "threads",
  "max-columns",
  "replace",
  "max-depth",
  "max-filesize",
  "context-separator",
  "field-context-separator",
  "field-match-separator",
  "path-separator",
  "pre",
  "pre-glob",
  "sort",
  "sortr",
  "colors",
  "engine",
  "dfa-size-limit",
  "regex-size-limit",
  "ignore-file",
  "hostname-bin",
  "hyperlink-format",
]);

/** The patterns one simple command searches for, when it is grep, egrep, fgrep, rg or git grep. */
function searchPatternsOf(words: string[]): string[] {
  let rest = words;
  // Leading `NAME=value` assignments set the environment for the command.
  while (rest.length > 0 && /^[A-Za-z_][\w]*=/.test(rest[0])) rest = rest.slice(1);
  const program = path.basename(rest[0] ?? "");
  let tool: "grep" | "rg";
  if (program === "rg") {
    tool = "rg";
    rest = rest.slice(1);
  } else if (program === "grep" || program === "egrep" || program === "fgrep") {
    tool = "grep";
    rest = rest.slice(1);
  } else if (program === "git") {
    // `git [-C dir] [-c key=value] [--flag] grep ...`
    let index = 1;
    while (index < rest.length && rest[index].startsWith("-")) {
      index += rest[index] === "-C" || rest[index] === "-c" ? 2 : 1;
    }
    if (rest[index] !== "grep") return [];
    tool = "grep";
    rest = rest.slice(index + 1);
  } else {
    return [];
  }

  const shortValues = tool === "rg" ? RG_SHORT_VALUES : GREP_SHORT_VALUES;
  const longValues = tool === "rg" ? RG_LONG_VALUES : GREP_LONG_VALUES;
  const explicit: string[] = [];
  let positional: string | undefined;
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index];
    if (word === "--") {
      if (positional === undefined && explicit.length === 0) positional = rest[index + 1];
      break;
    }
    if (word.startsWith("--")) {
      const [name, value] = word.slice(2).split(/=(.*)/s, 2);
      // A search for lines without the name is not looking for it.
      if (name === "invert-match") return [];
      if (!longValues.has(name)) continue;
      const taken = value ?? rest[++index];
      if (name === "regexp" && taken !== undefined) explicit.push(taken);
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      // A cluster of short options: `-rn`, `-e foo`, `-efoo`, `-A3`, `-nA 3`.
      for (let at = 1; at < word.length; at++) {
        const option = word[at];
        if (option === "v") return [];
        if (!shortValues.has(option)) continue;
        const taken = at + 1 < word.length ? word.slice(at + 1) : rest[++index];
        if (option === "e" && taken !== undefined) explicit.push(taken);
        break;
      }
      continue;
    }
    if (positional === undefined) positional = word;
    // The first plain word is the pattern; the rest are paths.
    if (explicit.length === 0) break;
  }
  if (explicit.length > 0) return explicit;
  return positional === undefined ? [] : [positional];
}

/** The patterns a shell command searches for with grep, egrep, fgrep, rg or git grep. */
export function searchPatternsFromCommand(command: string): string[] {
  const patterns: string[] = [];
  for (const words of splitShellCommand(command)) {
    for (const pattern of searchPatternsOf(words)) {
      if (!patterns.includes(pattern)) patterns.push(pattern);
    }
  }
  return patterns.slice(0, MAX_PATTERNS);
}

/** The patterns a PreToolUse event searches for: the Grep tool's pattern, or a shell search. */
export function searchPatternsFromEvent(event: HookEvent): string[] {
  const input = event.tool_input;
  if (!input || typeof input !== "object") return [];
  if (event.tool_name === "Grep") {
    return typeof input.pattern === "string" ? [input.pattern] : [];
  }
  if (typeof input.command === "string") return searchPatternsFromCommand(input.command);
  return [];
}

/** The names the hook has looked up in one agent session, so it adds each one once. */
interface SessionState {
  tried: string[];
  shown: number;
}

function sessionStatePath(sessionId: string): string {
  return path.join(
    os.tmpdir(),
    `openez-search-context-${sessionId.replace(/[^\w-]/g, "_").slice(0, 120)}.json`,
  );
}

function readSessionState(file: string | undefined): SessionState {
  if (!file) return { tried: [], shown: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      tried: Array.isArray(parsed.tried) ? parsed.tried.map(String) : [],
      shown: Number.isFinite(parsed.shown) ? Number(parsed.shown) : 0,
    };
  } catch {
    return { tried: [], shown: 0 };
  }
}

function writeSessionState(file: string | undefined, state: SessionState): void {
  if (!file) return;
  try {
    fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  } catch {
    // A session that cannot keep state may see a name twice; that is all.
  }
}

/** The hook output for a PreToolUse event: Claude Code and Codex read the same shape. */
export function formatSearchHookOutput(context: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context },
  });
}

/**
 * Looks up the names `patterns` search for in the workspace that holds `cwd`. Returns null when
 * the folder is not in a registered OpenEZ workspace. It never creates the registry or registers
 * anything.
 */
export async function searchContextFor(
  names: string[],
  cwd: string,
  maxTokens?: number,
): Promise<SearchContextResult | null> {
  const workspace = await findHookWorkspace(cwd);
  if (!workspace) return null;
  return searchContext({
    workspaceId: workspace.id,
    names,
    maxTokens,
    readLines: createSourceReader(workspace.rootPath, await resolveMaxFileBytes()),
  });
}

interface SearchHookOptions {
  agent: string;
  pattern?: string;
  path?: string;
  maxTokens?: string;
  timeLimit?: string;
  sessionLimit?: string;
  format?: string;
}

/**
 * `openez hook search-context`: the command an agent's search hook runs (opt-in through
 * `openez setup claude|codex --search-context`). It reads a PreToolUse event on stdin and prints
 * the hook JSON with the definition, callers and callees of the name the search looks for, or
 * nothing. It never blocks or fails the search: errors, timeouts, unindexed folders and searches
 * that are not for a known name all print nothing and exit 0.
 */
export function registerSearchHookCommand(hook: Command): void {
  hook
    .command("search-context")
    .description(
      "Print index context for the name a grep, rg or Grep search looks for, in an agent's hook format",
    )
    .option("-a, --agent <agent>", "hook format: claude or codex", "claude")
    .option("--pattern <pattern>", "search pattern to look up instead of reading a hook event")
    .option("-p, --path <path>", "project directory (default: the event's cwd)")
    .option(
      "-t, --max-tokens <number>",
      `token budget, 200..1200 (or ${SEARCH_CONTEXT_TOKENS_ENV})`,
    )
    .option("--time-limit <ms>", "print nothing if the lookup takes longer", "2000")
    .option(
      "--session-limit <n>",
      "most blocks added in one agent session",
      String(DEFAULT_SESSION_LIMIT),
    )
    .option("--format <format>", "hook (default), text, or json (the full result)", "hook")
    .action(async (options: SearchHookOptions) => {
      const debug = process.env.OPENEZ_DEBUG === "1";
      if (process.env[SEARCH_CONTEXT_OFF_ENV] === "1") return;
      const event = options.pattern === undefined ? readStdinEvent() : {};
      const patterns =
        options.pattern === undefined ? searchPatternsFromEvent(event) : [options.pattern];
      const cwd = path.resolve(
        options.path ?? (typeof event.cwd === "string" ? event.cwd : process.cwd()),
      );
      const sessionFile =
        typeof event.session_id === "string" && event.session_id !== ""
          ? sessionStatePath(event.session_id)
          : undefined;
      const state = readSessionState(sessionFile);
      const sessionLimit = Number(options.sessionLimit);
      if (Number.isFinite(sessionLimit) && state.shown >= sessionLimit) return;

      // Each name is looked up once per session: a repeated search learns nothing new.
      const names = [...new Set(patterns.flatMap((pattern) => searchPatternNames(pattern)))].filter(
        (name) => !state.tried.includes(name),
      );
      if (names.length === 0 && options.format !== "json") return;

      const requested = Number(options.maxTokens ?? process.env[SEARCH_CONTEXT_TOKENS_ENV]);
      const maxTokens = clampSearchContextTokens(
        Number.isFinite(requested) ? requested : undefined,
      );
      const timeLimit =
        Number(options.timeLimit) > 0 ? Number(options.timeLimit) : DEFAULT_TIME_LIMIT_MS;

      // Retrieval logs to stderr; agents may show hook stderr, so keep it quiet.
      const error = console.error;
      if (!debug) console.error = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          names.length > 0
            ? searchContextFor(names, cwd, maxTokens)
            : Promise.resolve<SearchContextResult>({
                context: "",
                tokens: 0,
                matches: [],
                skipped: "no_names",
              }),
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeLimit);
          }),
        ]);
        if (result === "timeout") {
          if (debug) error(`[search-context] gave up after ${timeLimit} ms`);
          process.exit(0);
        }
        if (result && names.length > 0) {
          writeSessionState(sessionFile, {
            tried: [...state.tried, ...names].slice(-200),
            shown: state.shown + (result.context ? 1 : 0),
          });
        }
        if (options.format === "json") {
          console.log(
            JSON.stringify(
              {
                patterns,
                names,
                ...(result ?? { context: "", matches: [], skipped: "no_workspace" }),
              },
              null,
              2,
            ),
          );
          return;
        }
        if (!result?.context) return;
        if (options.format === "text") console.log(result.context);
        else process.stdout.write(formatSearchHookOutput(result.context));
      } catch (caught) {
        if (debug) error(caught instanceof Error ? caught.stack : caught);
      } finally {
        if (timer) clearTimeout(timer);
        console.error = error;
      }
    });
}
