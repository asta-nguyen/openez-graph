import { exactTokenCounter, type TokenCounter } from "@openez-graph/core";

import { hashContent } from "../hash";
import { codeSearchText, createSymbolChunks, type ExtractedSymbol } from "../languages";
import type { IndexedChunk } from "../types";
import type { CodeParser, ParseInput, ParsedDocument } from "./types";

/**
 * SQL files: each CREATE statement for a table, view, function, procedure,
 * trigger, index, type, sequence, schema or package becomes a symbol with its
 * own chunk, so `orders` or `get_customer_total` find their definition. Lines
 * outside those statements (inserts, grants, ALTER TABLE, ...) are kept as
 * plain chunks, so the whole file stays searchable. There are no imports or
 * call edges.
 *
 * Statement ends are found on a copy of the text with comments and string
 * literals blanked (dollar-quoted bodies included), so a `;` or a CREATE inside
 * them is never taken as structure. A routine body ends at a batch separator
 * line (`GO`, a lone `/`, a MySQL `DELIMITER` delimiter), or at the `;` that
 * closes its outermost BEGIN ... END.
 */

const GAP_CHUNK_LINES = 80;

const IDENTIFIER =
  String.raw`(?:"[^"\n]+"|\[[^\]\n]+\]|` + "`[^`\\n]+`" + String.raw`|[#@]?[A-Za-z_][\w$#@]*)`;
const QUALIFIED_NAME = String.raw`(${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER}){0,2})`;

const HEADER = new RegExp(
  String.raw`^\s*(CREATE|ALTER)\s+` +
    String.raw`(?:OR\s+(?:REPLACE|ALTER)\s+)?` +
    String.raw`(?:DEFINER\s*=\s*\S+\s+)?` +
    String.raw`(?:SQL\s+SECURITY\s+\w+\s+)?` +
    String.raw`(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?\s+)?(?:UNLOGGED\s+)?` +
    String.raw`(?:UNIQUE\s+)?(?:(?:NON)?CLUSTERED\s+)?(?:MATERIALIZED\s+)?(?:RECURSIVE\s+)?` +
    String.raw`(?:CONSTRAINT\s+)?` +
    String.raw`(TABLE|VIEW|FUNCTION|PROCEDURE|PROC|TRIGGER|INDEX|TYPE|SEQUENCE|SCHEMA|DOMAIN|PACKAGE\s+BODY|PACKAGE)\s+` +
    String.raw`(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?` +
    QUALIFIED_NAME,
  "i",
);

const ROUTINE_KINDS = new Set(["function", "procedure", "trigger", "package"]);

/** ALTER defines a routine or view only in T-SQL style migrations; ALTER TABLE does not. */
const ALTER_DEFINES = new Set(["view", "function", "procedure", "trigger"]);

const SYMBOL_TYPES: Record<string, string> = {
  table: "table",
  view: "view",
  function: "function",
  procedure: "procedure",
  proc: "procedure",
  trigger: "trigger",
  index: "index",
  type: "type",
  domain: "type",
  sequence: "sequence",
  schema: "schema",
  package: "package",
  "package body": "package",
};

/** Words that the header regex can take for a name but are not one. */
const NOT_A_NAME = new Set(["on", "as", "if"]);

function normalizeName(raw: string): string {
  return raw
    .split(/\s*\.\s*/)
    .map((part) => part.replace(/^["[`]|["\]`]$/g, ""))
    .join(".");
}

/**
 * Comments and string literals blanked to spaces, newlines kept, so offsets
 * and line numbers match the source. Dollar-quoted bodies (`$$ ... $$`,
 * `$fn$ ... $fn$`) are blanked too unless the file switches delimiters with
 * MySQL's `DELIMITER`, where `$$` is a statement delimiter.
 */
export function maskSqlNonCode(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
  };
  const dollarQuotes = !/^\s*DELIMITER\s+/im.test(source);
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (char === "-" && next === "-") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      blank(i, stop);
      i = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (char === "'") {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "'" && source[j + 1] === "'") j += 2;
        else if (source[j] === "'") break;
        else j++;
      }
      blank(i, Math.min(source.length, j + 1));
      i = j + 1;
    } else if (char === "$" && dollarQuotes) {
      const tag = /^\$[A-Za-z_]?\w*\$/.exec(source.slice(i, i + 64))?.[0];
      if (tag) {
        const end = source.indexOf(tag, i + tag.length);
        if (end === -1) {
          i += tag.length;
        } else {
          // Keep the tags so the statement still reads as one; blank the body.
          blank(i + tag.length, end);
          i = end + tag.length;
        }
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return out.join("");
}

interface Header {
  line: number; // 0-based
  name: string;
  symbolType: string;
  routine: boolean;
}

function findHeaders(maskedLines: string[], originalLines: string[]): Header[] {
  const headers: Header[] = [];
  for (let line = 0; line < maskedLines.length; line++) {
    const masked = maskedLines[line]!;
    if (!/^\s*(?:CREATE|ALTER)\b/i.test(masked)) continue;
    // The mask blanks quoted names in strings only; `"name"`, `[name]` and
    // backtick names survive, so the original line gives the exact name.
    const match = HEADER.exec(originalLines[line]!);
    if (!match) continue;
    const verb = match[1]!.toLowerCase();
    const kind = match[2]!.toLowerCase().replace(/\s+/g, " ");
    const symbolType = SYMBOL_TYPES[kind];
    if (!symbolType) continue;
    if (verb === "alter" && !ALTER_DEFINES.has(symbolType)) continue;
    const name = normalizeName(match[3]!);
    if (!name || NOT_A_NAME.has(name.toLowerCase())) continue;
    headers.push({ line, name, symbolType, routine: ROUTINE_KINDS.has(symbolType) });
  }
  return headers;
}

const BATCH_SEPARATOR = /^\s*(?:GO(?:\s+\d+)?|\/)\s*$/i;
const DELIMITER_LINE = /^\s*DELIMITER\s+(\S+)\s*$/i;

/** The delimiter in force at the start of each line (MySQL `DELIMITER`). */
function delimitersByLine(maskedLines: string[]): string[] {
  const result: string[] = [];
  let current = ";";
  for (const line of maskedLines) {
    result.push(current);
    const match = DELIMITER_LINE.exec(line);
    if (match) current = match[1]!;
  }
  return result;
}

/** Last line (0-based, inclusive) of the statement that starts at `start`. */
function statementEnd(
  header: Header,
  maskedLines: string[],
  delimiters: string[],
  limit: number,
): number {
  const delimiter = delimiters[header.line] ?? ";";
  // `BEGIN;` and `BEGIN TRAN` start a transaction, not a block.
  const blocks = (text: string) =>
    text.replace(/\bBEGIN\s*;/gi, (m) => " ".repeat(m.length - 1) + ";");
  // A routine with no BEGIN block (`AS $$ ... $$`, `RETURN expr;`) ends at its first `;`.
  const hasBegin = /\bBEGIN\b(?!\s+(?:TRAN|TRANSACTION|WORK|DISTRIBUTED)\b)/i.test(
    blocks(maskedLines.slice(header.line, limit).join("\n")),
  );
  let depth = 0;
  let sawBegin = false;
  for (let line = header.line; line < limit; line++) {
    const text = maskedLines[line]!;
    if (line > header.line && (BATCH_SEPARATOR.test(text) || DELIMITER_LINE.test(text))) {
      return line - 1;
    }
    if (delimiter !== ";") {
      if (text.includes(delimiter)) return line;
      continue;
    }
    if (!header.routine) {
      if (text.includes(";")) return line;
      continue;
    }
    // Walk the routine's words and semicolons: a `;` ends it at depth 0 once
    // its BEGIN ... END has closed, or when it has no BEGIN at all.
    const tokens = blocks(text).match(/\b(?:BEGIN|CASE|END)\b(?:\s+\w+)?|;/gi) ?? [];
    for (const token of tokens) {
      if (token === ";") {
        if (depth === 0) {
          if (sawBegin || !hasBegin) return line;
        }
        continue;
      }
      const [word, follower = ""] = token.toUpperCase().split(/\s+/);
      if (word === "BEGIN") {
        if (/^(?:TRAN|TRANSACTION|WORK|DISTRIBUTED)$/.test(follower)) continue;
        depth++;
        sawBegin = true;
      } else if (word === "CASE") {
        depth++;
      } else if (word === "END") {
        if (/^(?:IF|LOOP|WHILE|REPEAT|FOR)$/.test(follower)) continue;
        depth = Math.max(0, depth - 1);
      }
    }
  }
  return limit - 1;
}

function trimRange(lines: string[], start: number, end: number): number {
  let last = end;
  while (last > start && (lines[last] ?? "").trim() === "") last--;
  return last;
}

/** Plain chunks for the lines no symbol covers, at most GAP_CHUNK_LINES each. */
function gapChunks(
  lines: string[],
  covered: boolean[],
  language: string,
  counter: TokenCounter,
): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  let line = 0;
  while (line < lines.length) {
    if (covered[line]) {
      line++;
      continue;
    }
    const start = line;
    while (line < lines.length && !covered[line] && line - start < GAP_CHUNK_LINES) line++;
    const slice = lines.slice(start, line);
    let first = 0;
    let last = slice.length - 1;
    while (first <= last && slice[first]!.trim() === "") first++;
    while (last >= first && slice[last]!.trim() === "") last--;
    if (first > last) continue;
    // Separator-only gaps (`GO`, `/`, `DELIMITER ;`) carry nothing to search.
    const body = slice.slice(first, last + 1);
    if (body.every((text) => BATCH_SEPARATOR.test(text) || DELIMITER_LINE.test(text))) continue;
    const content = body.join("\n");
    chunks.push({
      content,
      tokenCount: counter.count(content),
      contentHash: hashContent(content),
      metadata: {
        kind: "code",
        language,
        searchText: codeSearchText(content),
        fallback: true,
        startLine: start + first + 1,
        endLine: start + last + 1,
      },
    });
  }
  return chunks;
}

export function parseSql(
  content: string,
  counter: TokenCounter = exactTokenCounter,
): { chunks: IndexedChunk[]; definedSymbols: ExtractedSymbol[] } {
  const lines = content.split("\n");
  const maskedLines = maskSqlNonCode(content).split("\n");
  const delimiters = delimitersByLine(maskedLines);
  const headers = findHeaders(maskedLines, lines);
  const symbols: ExtractedSymbol[] = [];
  const covered = new Array<boolean>(lines.length).fill(false);
  for (let index = 0; index < headers.length; index++) {
    const header = headers[index]!;
    const limit = headers[index + 1]?.line ?? lines.length;
    const end = trimRange(lines, header.line, statementEnd(header, maskedLines, delimiters, limit));
    for (let line = header.line; line <= end; line++) covered[line] = true;
    symbols.push({
      name: header.name,
      symbolType: header.symbolType,
      type: header.symbolType,
      exported: true,
      startLine: header.line + 1,
      endLine: end + 1,
    });
  }
  const chunks = [
    ...createSymbolChunks(symbols, lines, "sql", counter),
    ...gapChunks(lines, covered, "sql", counter),
  ].sort((a, b) => Number(a.metadata?.startLine ?? 0) - Number(b.metadata?.startLine ?? 0));
  return { chunks, definedSymbols: symbols };
}

export class SqlParser implements CodeParser {
  readonly name = "sql";

  canParse(_path: string, language: string | null, kind: string): boolean {
    return kind === "code" && language === "sql";
  }

  parse(input: ParseInput, language: string | null, _kind: string): ParsedDocument {
    const counter = input.counter ?? exactTokenCounter;
    const { chunks, definedSymbols } = parseSql(input.content, counter);
    return {
      parser: this.name,
      language: language ?? "sql",
      kind: "code",
      chunks,
      importPaths: [],
      wikilinks: [],
      definedSymbols,
      calledIdentifiers: [],
      callExpressions: [],
    };
  }
}
