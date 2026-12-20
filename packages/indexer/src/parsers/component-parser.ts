import { exactTokenCounter, type TokenCounter } from "@openez-graph/core";

import { hashContent } from "../hash";
import { codeSearchText, COMPONENT_LANGUAGES, makeFallbackChunks } from "../languages";
import type { IndexedChunk } from "../types";
import { MAX_GENERATED_LINE_CHARS, OxcParser } from "./oxc-parser";
import type { CodeParser, ParseInput, ParsedDocument } from "./types";

/** oxc dialect of one script block; also the extension of its virtual file. */
export type ScriptLang = "ts" | "tsx" | "js" | "jsx";

export interface ScriptBlock {
  /** Offset (UTF-16 code units, like oxc) of the first character of the code. */
  start: number;
  /** Offset just past the last character of the code. */
  end: number;
  lang: ScriptLang;
}

const SCRIPT_LANGUAGE: Record<ScriptLang, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
};

const LANG_ATTRIBUTE: Record<string, ScriptLang> = {
  ts: "ts",
  typescript: "ts",
  tsx: "tsx",
  js: "js",
  javascript: "js",
  jsx: "jsx",
};

// `type` values of a script that holds code. Any other type (JSON, an import
// map, a client-side template) is data and is left as text.
const SCRIPT_TYPES: Record<string, ScriptLang | null> = {
  module: null,
  "text/javascript": "js",
  "application/javascript": "js",
  "text/typescript": "ts",
  "application/typescript": "ts",
  "text/ts": "ts",
};

/** Same-length copy of `text` with every character but newlines turned into a space. */
function blank(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

/** Attributes of a start tag as lower-case name → value ("" for a bare attribute). */
function parseAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const attributeRegex = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attributeRegex.exec(source)) !== null) {
    attributes.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

/** The dialect of a `<script>` tag, or null when it holds no code we parse. */
function scriptLang(attributes: Map<string, string>, defaultLang: ScriptLang): ScriptLang | null {
  if (attributes.has("src")) return null;
  let lang = defaultLang;
  const type = attributes.get("type")?.trim().toLowerCase();
  if (type !== undefined && type !== "") {
    if (!Object.hasOwn(SCRIPT_TYPES, type)) return null;
    lang = SCRIPT_TYPES[type] ?? lang;
  }
  const langAttribute = attributes.get("lang")?.trim().toLowerCase();
  if (langAttribute !== undefined && langAttribute !== "") {
    if (!Object.hasOwn(LANG_ATTRIBUTE, langAttribute)) return null;
    lang = LANG_ATTRIBUTE[langAttribute]!;
  }
  return lang;
}

const VOID_ELEMENTS = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);

/**
 * Offset just past the end tag that closes the element whose start tag ends
 * at `from`, counting nested elements of the same name only (so `{a<b}` in
 * Svelte markup or a nested `<template>` in Vue cannot unbalance it). An
 * unclosed element returns `from`, and scanning goes on inside it.
 */
function elementEnd(scan: string, name: string, from: number): number {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tagRegex = new RegExp(`<(/?)${escaped}(?=[\\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>`, "gi");
  tagRegex.lastIndex = from;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(scan)) !== null) {
    if (match[1]) {
      if (--depth === 0) return tagRegex.lastIndex;
    } else if (!(match[2] ?? "").trimEnd().endsWith("/")) {
      depth++;
    }
  }
  return from;
}

/**
 * Astro frontmatter: the code between a `---` line at the top of the file and
 * the next `---` line. It is always TypeScript.
 */
function astroFrontmatter(content: string): ScriptBlock | null {
  const open = /^\s*---[^\S\n]*\n/.exec(content);
  if (!open) return null;
  const start = open[0].length;
  const close = /^---[^\S\n]*\r?$/m.exec(content.slice(start));
  if (!close) return null;
  return { start, end: start + close.index, lang: "ts" };
}

/**
 * Script blocks of a Vue, Svelte or Astro file, in source order: Vue
 * `<script>` and `<script setup>`, Svelte instance and module scripts, Astro
 * frontmatter and its `<script>` tags. `lang="ts"` (or `tsx`, `jsx`) and a
 * TypeScript `type` pick the dialect; a script with `src`, a data `type`
 * (JSON, an import map) or another `lang` is skipped. Tags inside HTML
 * comments and `<style>` blocks are ignored, and so, in Vue and Svelte, are
 * scripts nested in another element or block.
 */
export function extractScriptBlocks(content: string, language: string): ScriptBlock[] {
  const blocks: ScriptBlock[] = [];
  let bodyStart = 0;
  if (language === "astro") {
    const frontmatter = astroFrontmatter(content);
    if (frontmatter) {
      blocks.push(frontmatter);
      bodyStart = frontmatter.end;
    }
  }
  // Astro processes its `<script>` tags as TypeScript modules; Vue and Svelte
  // scripts are JavaScript unless they say otherwise.
  const defaultLang: ScriptLang = language === "astro" ? "ts" : "js";

  // Search a copy with comments and style blocks blanked, so offsets match.
  const scan =
    blank(content.slice(0, bodyStart)) +
    content
      .slice(bodyStart)
      .replace(/<!--[\s\S]*?-->/g, blank)
      .replace(/<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>/gi, blank);

  // Vue and Svelte take only top-level `<script>` blocks: a script inside an
  // element (`<svelte:head>`) or a custom block (`<docs>`) is markup. Astro
  // hoists `<script>` tags from anywhere in its template.
  const topLevelOnly = language !== "astro";
  const tagRegex = /<([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const closeRegex = /<\/script\s*>/gi;
  tagRegex.lastIndex = bodyStart;
  let tag: RegExpExecArray | null;
  while ((tag = tagRegex.exec(scan)) !== null) {
    const name = tag[1]!.toLowerCase();
    const attributesSource = tag[2] ?? "";
    const tagEnd = tag.index + tag[0].length;
    const selfClosing = attributesSource.trimEnd().endsWith("/");
    if (name !== "script") {
      if (topLevelOnly && !selfClosing && !VOID_ELEMENTS.has(name)) {
        tagRegex.lastIndex = elementEnd(scan, tag[1]!, tagEnd);
      }
      continue;
    }
    if (selfClosing) continue; // `<script ... />`
    closeRegex.lastIndex = tagEnd;
    const close = closeRegex.exec(scan);
    if (!close) break;
    tagRegex.lastIndex = close.index + close[0].length;
    const lang = scriptLang(parseAttributes(attributesSource), defaultLang);
    if (lang) blocks.push({ start: tagEnd, end: close.index, lang });
  }
  return blocks;
}

/** 1-based line of `offset` in `content`. */
function lineOf(content: string, offset: number): number {
  let line = 1;
  for (let index = content.indexOf("\n"); index !== -1 && index < offset; ) {
    line++;
    index = content.indexOf("\n", index + 1);
  }
  return line;
}

/**
 * Markup lines no script block covers, in windows of up to 80 lines with
 * blank lines trimmed from both ends, so template text stays searchable.
 */
function markupChunks(
  lines: string[],
  covered: Uint8Array,
  language: string,
  counter: TokenCounter,
): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  for (let line = 1; line <= lines.length; ) {
    if (covered[line]) {
      line++;
      continue;
    }
    let end = line;
    while (end <= lines.length && !covered[end]) end++;
    for (let windowStart = line; windowStart < end; windowStart += 80) {
      let first = windowStart;
      let last = Math.min(windowStart + 79, end - 1);
      while (first <= last && !(lines[first - 1] ?? "").trim()) first++;
      while (last >= first && !(lines[last - 1] ?? "").trim()) last--;
      if (first > last) continue;
      const text = lines.slice(first - 1, last).join("\n");
      chunks.push({
        content: text,
        tokenCount: counter.count(text),
        contentHash: hashContent(text),
        metadata: {
          kind: "code",
          searchText: codeSearchText(text),
          fallback: true,
          language,
          startLine: first,
          endLine: last,
        },
      });
    }
    line = end;
  }
  return chunks;
}

/**
 * Vue, Svelte and Astro single-file components. Each script block is parsed
 * with oxc on a copy of the file where everything outside that block is
 * blanked to spaces (newlines kept), so symbol lines and call offsets are
 * those of the real file. Symbols, imports, exports and calls of all blocks
 * are merged; top-level statements of a block (most of a `<script setup>`)
 * belong to the file like module code in a `.ts` file. Markup outside the
 * blocks stays searchable as text windows with line numbers.
 */
export class ComponentParser implements CodeParser {
  readonly name = "component";
  private readonly oxc = new OxcParser();

  canParse(_path: string, language: string | null, kind: string): boolean {
    return kind === "code" && language !== null && COMPONENT_LANGUAGES.has(language);
  }

  parse(input: ParseInput, language: string | null): ParsedDocument {
    const componentLanguage = language ?? "vue";
    const counter = input.counter ?? exactTokenCounter;
    const content = input.content;
    const lines = content.split("\n");
    const blankContent = blank(content);
    const covered = new Uint8Array(lines.length + 2);

    const result: ParsedDocument = {
      parser: this.name,
      language: componentLanguage,
      kind: "code",
      chunks: [],
      importPaths: [],
      wikilinks: [],
      definedSymbols: [],
      calledIdentifiers: [],
      callExpressions: [],
      importBindings: [],
      exportBindings: [],
    };
    const calledIdentifiers = new Set<string>();
    const scriptChunks: IndexedChunk[] = [];

    for (const block of extractScriptBlocks(content, componentLanguage)) {
      // From the line that opens the block (the `<script>` tag or the
      // frontmatter fence) to the line that closes it.
      const firstLine = lineOf(content, Math.max(0, block.start - 1));
      const lastLine = lineOf(content, block.end);
      // A minified script keeps its text chunks; parsing it gains nothing.
      if (lines.slice(firstLine - 1, lastLine).some((l) => l.length > MAX_GENERATED_LINE_CHARS)) {
        continue;
      }
      const masked =
        blankContent.slice(0, block.start) +
        content.slice(block.start, block.end) +
        blankContent.slice(block.end);
      const parsed = this.oxc.parseScript(
        { ...input, relativePath: `${input.relativePath}.${block.lang}`, content: masked },
        SCRIPT_LANGUAGE[block.lang],
        { checkGenerated: false },
      );
      // oxc is not available: keep the whole file as text, tagged so a later
      // run with oxc parses it again.
      if (parsed.parser !== "oxc") return this.textOnly(input, componentLanguage, counter);

      covered.fill(1, firstLine, lastLine + 1);
      for (const chunk of parsed.chunks) {
        chunk.metadata = { ...chunk.metadata, language: componentLanguage };
        scriptChunks.push(chunk);
      }
      for (const specifier of parsed.importPaths) {
        if (!result.importPaths.includes(specifier)) result.importPaths.push(specifier);
      }
      result.definedSymbols.push(...parsed.definedSymbols);
      result.callExpressions.push(...parsed.callExpressions);
      for (const name of parsed.calledIdentifiers) calledIdentifiers.add(name);
      result.importBindings!.push(...(parsed.importBindings ?? []));
      result.exportBindings!.push(...(parsed.exportBindings ?? []));
    }

    result.calledIdentifiers = [...calledIdentifiers];
    result.chunks = [...scriptChunks, ...markupChunks(lines, covered, componentLanguage, counter)];
    return result;
  }

  private textOnly(input: ParseInput, language: string, counter: TokenCounter): ParsedDocument {
    const { chunks } = makeFallbackChunks(input.content, input.content.split("\n"), counter);
    for (const chunk of chunks) chunk.metadata = { ...chunk.metadata, language };
    return {
      parser: "fallback",
      language,
      kind: "code",
      chunks,
      importPaths: [],
      wikilinks: [],
      definedSymbols: [],
      calledIdentifiers: [],
      callExpressions: [],
    };
  }
}
