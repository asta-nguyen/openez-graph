import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface LiveScanHit {
  path: string;
  startLine: number;
  endLine: number;
  /** Below every indexed result's score: this is a plain text match. */
  score: number;
  snippet: string;
}

export interface LiveScanResult {
  hits: LiveScanHit[];
  /** Files read before the budget ran out. */
  scanned: number;
  total: number;
}

const MAX_SCAN_FILE_BYTES = 1_000_000;
const SNIPPET_CONTEXT_LINES = 3;

/** Lowercase words of two or more letters, digits or underscores. */
function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [])];
}

/**
 * A text scan, within a time budget, of files the index does not hold yet (a first index still
 * running), so a query gets answers from them too. Files whose path contains a query word are
 * read first, then `priority` files (changed in Git), then the rest. A file matches when it
 * contains any query word; its snippet surrounds the line with the most of them.
 */
export function liveTextScan(input: {
  rootPath: string;
  paths: Iterable<string>;
  query: string;
  budgetMs: number;
  limit: number;
  priority?: Set<string>;
}): LiveScanResult {
  const terms = queryTerms(input.query);
  const paths = [...input.paths];
  if (terms.length === 0) return { hits: [], scanned: 0, total: paths.length };
  const rank = (file: string) => {
    const lower = file.toLowerCase();
    if (terms.some((term) => lower.includes(term))) return 0;
    return input.priority?.has(file) ? 1 : 2;
  };
  const ordered = paths
    .map((file, index) => ({ file, index, rank: rank(file) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  const deadline = performance.now() + input.budgetMs;
  const hits: LiveScanHit[] = [];
  let scanned = 0;
  for (const { file } of ordered) {
    if (hits.length >= input.limit || performance.now() >= deadline) break;
    scanned++;
    let text: string;
    try {
      const absolute = path.join(input.rootPath, file);
      if (fs.statSync(absolute).size > MAX_SCAN_FILE_BYTES) continue;
      text = fs.readFileSync(absolute, "utf8");
    } catch {
      continue;
    }
    const lower = text.toLowerCase();
    const found = terms.filter((term) => lower.includes(term));
    if (found.length === 0) continue;
    const lines = text.split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop(); // the final newline ends a line
    let bestLine = 0;
    let bestCount = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!.toLowerCase();
      let count = 0;
      for (const term of found) if (line.includes(term)) count++;
      if (count > bestCount) {
        bestCount = count;
        bestLine = index;
      }
    }
    const start = Math.max(0, bestLine - SNIPPET_CONTEXT_LINES);
    const end = Math.min(lines.length - 1, bestLine + SNIPPET_CONTEXT_LINES);
    hits.push({
      path: file,
      startLine: start + 1,
      endLine: end + 1,
      score: (0.5 * found.length) / terms.length,
      snippet: lines.slice(start, end + 1).join("\n"),
    });
  }
  hits.sort((a, b) => b.score - a.score);
  return { hits, scanned, total: paths.length };
}

/**
 * Files Git reports as modified or untracked (not ignored) under `rootPath`, relative to it; empty
 * outside a Git checkout. Staged changes with no further edit are not listed.
 */
export function gitChangedPaths(rootPath: string): Set<string> {
  try {
    const out = execFileSync("git", ["ls-files", "-m", "-o", "--exclude-standard", "-z"], {
      cwd: rootPath,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return new Set(out.split("\0").filter(Boolean));
  } catch {
    return new Set();
  }
}
