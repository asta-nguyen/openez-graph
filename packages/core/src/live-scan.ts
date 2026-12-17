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
 * read first, then the rest from the most recently modified (`mtimes`, path to ms), so files
 * being worked on come early. A file matches when it contains any query word; its snippet
 * surrounds the line with the most of them.
 */
export function liveTextScan(input: {
  rootPath: string;
  paths: Iterable<string>;
  query: string;
  budgetMs: number;
  limit: number;
  mtimes?: Map<string, number>;
}): LiveScanResult {
  const terms = queryTerms(input.query);
  const paths = [...input.paths];
  if (terms.length === 0) return { hits: [], scanned: 0, total: paths.length };
  const ordered = paths
    .map((file, index) => ({
      file,
      index,
      pathMatch: terms.some((term) => file.toLowerCase().includes(term)) ? 0 : 1,
      mtime: input.mtimes?.get(file) ?? 0,
    }))
    .sort((a, b) => a.pathMatch - b.pathMatch || b.mtime - a.mtime || a.index - b.index);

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
