import { createRegistryRepository, createWorkspaceRepository } from "@openez-graph/db";

import { symbolCard } from "./graph";
import { countTokens } from "./tokenizer";

/**
 * Context for an agent's prompt hook: before the model sees a prompt, look up the symbols and
 * files the prompt names in the index, and return a short block with where each one is, who
 * calls it, what it calls, and the start of its source.
 *
 * It only answers when the prompt names something the index knows exactly. A plain-language
 * question ("how does indexing work?") gets nothing, because ranked search always returns
 * something and the hook has no way to tell a good match from a weak one; the agent can still
 * call code_query for that. Every lookup reads the existing index and graph; nothing is indexed
 * or built here, so the hook stays fast.
 */

/** Default token budget for the whole block. */
export const PROMPT_CONTEXT_DEFAULT_TOKENS = 1200;
/** Upper bound for the budget. Codex saves hook output over about 2,500 tokens to a file. */
export const PROMPT_CONTEXT_MAX_TOKENS = 2400;
/** Claude Code moves `additionalContext` over 10,000 characters to a file. */
const MAX_CHARS = 9000;
/** Most symbols and files that get a section. */
const MAX_SYMBOLS = 3;
const MAX_FILES = 2;
/** Most names tried, so a prompt full of identifiers (a pasted log) stays cheap. */
const MAX_CANDIDATES = 12;
/** A name matching more symbols than this says too little to pick one. */
const MAX_DEFINITIONS = 3;
/** Callers and callees listed per symbol. */
const LIST_LIMIT = 5;
/** Most tokens one section may take, so one long function never fills the whole block. */
const MAX_SECTION_TOKENS = 600;

export type PromptContextSkip = "empty" | "command" | "no_names" | "no_matches" | "disabled";

export interface PromptAnchors {
  /** Code-shaped names: `snake_case`, `camelCase`, `Class.method`, `ns::fn`, `name()`, or any
   *  word in backticks. */
  symbols: string[];
  /** Things that look like file paths: `src/a.ts`, `agent-hooks.ts`. */
  files: string[];
}

export interface PromptContextMatch {
  kind: "symbol" | "file";
  /** The name as the prompt wrote it. */
  name: string;
  /** What it resolved to: a symbol label or an indexed path. */
  resolved: string;
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface PromptContextResult {
  /** The block to add before the prompt, or "" when there is nothing good to add. */
  context: string;
  tokens: number;
  matches: PromptContextMatch[];
  skipped?: PromptContextSkip;
}

// Source and documentation extensions a prompt may name as a file. A name with another ending
// ("github.com", "e.g") is not looked up as a file.
const FILE_EXTENSIONS = new Set(
  (
    "ts tsx mts cts js jsx mjs cjs vue svelte astro py pyi go rs rb java kt kts scala cs csx " +
    "cpp cc cxx hpp hh hxx h c m mm swift php lua sh bash zsh ps1 sql graphql proto " +
    "json jsonc yaml yml toml md mdx css scss sass less html"
  ).split(" "),
);

const BACKTICKED = /`([^`\n]{2,120})`/g;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const PATH_TOKEN = /(?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]{1,8}\b/g;
const IDENTIFIER_TOKEN = /[A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*(\(\))?/g;
// Plain words ("index", "Router") are left alone; a name must look like code.
const IDENTIFIER_SHAPE = /[_$]|\.|::|[a-z][A-Z]|[A-Z]{2,}[a-z]/;
const WHOLE_IDENTIFIER = /^[A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*$/;

function isFileName(token: string): boolean {
  const extension = token.slice(token.lastIndexOf(".") + 1).toLowerCase();
  return token.includes(".") && FILE_EXTENSIONS.has(extension);
}

/**
 * The names a prompt mentions that may be symbols or files in the index, in the order they
 * appear. Pure: it reads only the text.
 */
export function promptAnchors(prompt: string): PromptAnchors {
  const text = prompt.replace(URL, (url) => " ".repeat(url.length));
  const symbols: Array<{ name: string; at: number }> = [];
  const files: Array<{ name: string; at: number }> = [];
  const add = (list: typeof symbols, name: string, at: number) => {
    if (!list.some((entry) => entry.name === name)) list.push({ name, at });
  };

  // A backticked word is code whatever its shape; a backticked path is a file.
  for (const match of text.matchAll(BACKTICKED)) {
    const inner = match[1].trim().replace(/\(\)$/, "");
    if (isFileName(inner) && /^[\w./@-]+$/.test(inner))
      add(files, inner.replace(/^\.\//, ""), match.index);
    else if (WHOLE_IDENTIFIER.test(inner) && inner.length >= 3) add(symbols, inner, match.index);
  }

  const fileSpans: Array<[number, number]> = [];
  for (const match of text.matchAll(PATH_TOKEN)) {
    if (!isFileName(match[0])) continue;
    fileSpans.push([match.index, match.index + match[0].length]);
    add(files, match[0].replace(/^\.\//, ""), match.index);
  }

  for (const match of text.matchAll(IDENTIFIER_TOKEN)) {
    // Pieces of a file name ("agent-hooks.ts" holds "hooks.ts") are not symbols.
    if (fileSpans.some(([start, end]) => match.index >= start && match.index < end)) continue;
    const called = Boolean(match[1]);
    const name = (called ? match[0].slice(0, -2) : match[0]).replace(/\.$/, "");
    if (name.length >= 3 && (called || IDENTIFIER_SHAPE.test(name)))
      add(symbols, name, match.index);
  }

  const ordered = (list: typeof symbols) =>
    list
      .sort((a, b) => a.at - b.at)
      .slice(0, MAX_CANDIDATES)
      .map((entry) => entry.name);
  return { symbols: ordered(symbols), files: ordered(files) };
}

/** Why a prompt gets no lookup at all, before the index is opened. */
export function promptSkipReason(prompt: string): PromptContextSkip | undefined {
  const trimmed = prompt.trim();
  if (trimmed === "") return "empty";
  // Slash commands and shell escapes are instructions to the agent's harness, not questions.
  if (trimmed.startsWith("/") || trimmed.startsWith("!")) return "command";
  return undefined;
}

/** The label without its owner: `Cart.total` and `Cart::total` give `total`. */
function shortLabel(label: string): string {
  return label.split(/::|\./).pop() ?? label;
}

/** Clamps a requested budget to the supported range. */
export function clampPromptContextTokens(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return PROMPT_CONTEXT_DEFAULT_TOKENS;
  return Math.max(200, Math.min(PROMPT_CONTEXT_MAX_TOKENS, Math.floor(value)));
}

/** Keeps whole lines of `text` up to `maxTokens`, and says how much was left out. */
function fitLines(text: string, maxTokens: number, more: string): string {
  if (countTokens(text) <= maxTokens) return text;
  const kept: string[] = [];
  let used = countTokens(more) + 1;
  for (const line of text.split("\n")) {
    const tokens = countTokens(line) + 1;
    if (used + tokens > maxTokens) break;
    kept.push(line);
    used += tokens;
  }
  return kept.length > 0 ? `${kept.join("\n")}\n${more}` : "";
}

export interface PromptContextInput {
  workspaceId: string;
  prompt: string;
  /** Token budget for the whole block (clamped to 200..2400). */
  maxTokens?: number;
  readLines: (relativePath: string) => string[] | null;
}

export async function promptContext(input: PromptContextInput): Promise<PromptContextResult> {
  const empty = (skipped: PromptContextSkip): PromptContextResult => ({
    context: "",
    tokens: 0,
    matches: [],
    skipped,
  });
  const skip = promptSkipReason(input.prompt);
  if (skip) return empty(skip);
  const anchors = promptAnchors(input.prompt);
  if (anchors.symbols.length === 0 && anchors.files.length === 0) return empty("no_names");

  const workspace = await createRegistryRepository().getWorkspace(input.workspaceId);
  if (!workspace) return empty("no_matches");
  const repo = createWorkspaceRepository(workspace.rootPath);

  const budget = clampPromptContextTokens(input.maxTokens);
  const header =
    "[OpenEZ] Index lookups for names in this prompt, from the project's code. The index may " +
    "lag recent edits; read the file before changing it. code_query (or openez query) has more.";

  type Section = { match: PromptContextMatch; render: (tokens: number) => Promise<string> };
  const sections: Section[] = [];
  const seenPaths = new Set<string>();
  const seenSymbols = new Set<string>();

  for (const name of anchors.symbols) {
    if (sections.filter((s) => s.match.kind === "symbol").length >= MAX_SYMBOLS) break;
    const probe = await symbolCard({
      workspaceId: input.workspaceId,
      reference: name,
      maxTokens: 0,
      listLimit: 1,
      readLines: () => null,
      maxMemberMatches: MAX_DEFINITIONS,
    });
    if (!probe || probe.definitionCount > MAX_DEFINITIONS) continue;
    // A plain word in backticks (`describe`, `documents`) counts only as an exact symbol name, not
    // as the member of some class that happens to share it.
    if (!IDENTIFIER_SHAPE.test(name) && shortLabel(probe.symbol.label) !== probe.symbol.label)
      continue;
    const key = `${probe.definition.path}:${probe.definition.startLine}`;
    if (seenSymbols.has(key)) continue;
    seenSymbols.add(key);
    sections.push({
      match: {
        kind: "symbol",
        name,
        resolved: probe.symbol.label,
        path: probe.definition.path,
        startLine: probe.definition.startLine,
        endLine: probe.definition.endLine,
      },
      render: async (tokens) => {
        const card = await symbolCard({
          workspaceId: input.workspaceId,
          reference: name,
          maxTokens: tokens,
          listLimit: LIST_LIMIT,
          readLines: input.readLines,
          maxMemberMatches: MAX_DEFINITIONS,
        });
        if (!card) return "";
        return fitLines(
          card.text,
          tokens,
          `… more: openez context ${card.symbol.label} or read ${card.definition.path}`,
        );
      },
    });
  }

  for (const name of anchors.files) {
    if (sections.filter((s) => s.match.kind === "file").length >= MAX_FILES) break;
    const outline = await repo.getFileOutline(name);
    if (!outline || seenPaths.has(outline.path)) continue;
    seenPaths.add(outline.path);
    sections.push({
      match: { kind: "file", name, resolved: outline.path, path: outline.path },
      render: async (tokens) =>
        fitLines(
          `[file: ${outline.path}]\n${outline.outlineText}`,
          tokens,
          `… more: openez outline ${outline.path}`,
        ),
    });
  }

  if (sections.length === 0) return empty("no_matches");

  const blocks: string[] = [header];
  const matches: PromptContextMatch[] = [];
  let used = countTokens(header);
  // Each section gets an even share of what is left, so a later one is never starved by a
  // long source listing earlier on. Unused share passes on to the sections after it.
  for (let index = 0; index < sections.length; index++) {
    const share = Math.min(
      MAX_SECTION_TOKENS,
      Math.floor((budget - used) / (sections.length - index)),
    );
    if (share < 40) break;
    const block = await sections[index].render(share);
    if (!block) continue;
    blocks.push(block);
    matches.push(sections[index].match);
    used += countTokens(block) + 1;
  }
  if (blocks.length === 1) return empty("no_matches");

  let context = blocks.join("\n\n");
  if (context.length > MAX_CHARS) {
    context = `${context.slice(0, context.lastIndexOf("\n", MAX_CHARS))}\n… cut to fit`;
  }
  return {
    context,
    tokens: countTokens(context),
    matches,
  };
}
