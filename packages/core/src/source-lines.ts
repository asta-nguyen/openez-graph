import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

/** Files larger than this are not indexed (setting `index.max_file_bytes` overrides it). */
export const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Source code files larger than this are not indexed (setting `index.max_code_file_bytes`
 * overrides it). Lower than DEFAULT_MAX_FILE_BYTES because parsing a dense generated code file
 * costs far more memory and time than reading prose of the same size.
 */
export const DEFAULT_MAX_CODE_FILE_BYTES = 2 * 1024 * 1024;

/** Per-call cache of workspace files split into lines. A file that cannot be
 *  read (deleted, outside the workspace, larger than `maxBytes`) yields null.
 *  Callers pass the configured limit (resolveMaxFileBytes) so every indexed file can be read. */
export function createSourceReader(rootPath: string, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  const cache = new Map<string, string[] | null>();
  const root = path.resolve(rootPath);
  return (relativePath: string): string[] | null => {
    if (cache.has(relativePath)) return cache.get(relativePath)!;
    let lines: string[] | null = null;
    const absolute = path.resolve(root, relativePath);
    if (absolute === root || absolute.startsWith(root + path.sep)) {
      try {
        const stat = fs.statSync(absolute);
        if (stat.isFile() && stat.size <= maxBytes) {
          lines = fs.readFileSync(absolute, "utf8").split("\n");
        }
      } catch {
        lines = null;
      }
    }
    cache.set(relativePath, lines);
    return lines;
  };
}

/** Prefix each line with its 1-based line number and a tab. */
export function numberLines(lines: string[], firstLine: number): string {
  return lines.map((line, index) => `${firstLine + index}\t${line}`).join("\n");
}

/**
 * Number a chunk's lines when the file on disk still has them at
 * `startLine`. The first line of a chunk split mid-line may be the end of
 * the file's line, and the last line may be its start. Returns null when the
 * file differs (changed since indexing) or cannot be read.
 */
export function numberChunk(
  content: string,
  startLine: number,
  fileLines: string[] | null,
): string | null {
  if (!fileLines || !Number.isInteger(startLine) || startLine < 1) return null;
  const chunkLines = content.split("\n");
  if (startLine - 1 + chunkLines.length > fileLines.length) return null;
  for (let index = 0; index < chunkLines.length; index++) {
    const fileLine = fileLines[startLine - 1 + index]!;
    const chunkLine = chunkLines[index]!;
    const matches =
      chunkLines.length === 1
        ? fileLine.includes(chunkLine)
        : index === 0
          ? fileLine.endsWith(chunkLine)
          : index === chunkLines.length - 1
            ? fileLine.startsWith(chunkLine)
            : fileLine === chunkLine;
    if (!matches) return null;
  }
  return numberLines(chunkLines, startLine);
}

export interface IndexedFileState {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  contentHash: string;
}

/**
 * Whether a file differs on disk from what was indexed: "deleted" when it is
 * gone, "changed" when its content hash differs, null when it is current. The
 * hash is only computed when size or mtime moved, so a touched but unchanged
 * file is still current.
 */
export function fileChangedSinceIndex(
  rootPath: string,
  indexed: IndexedFileState,
): "changed" | "deleted" | null {
  const absolute = path.resolve(rootPath, indexed.path);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolute);
  } catch {
    return "deleted";
  }
  if (!stat.isFile()) return "deleted";
  if (stat.size === indexed.sizeBytes && stat.mtimeMs === indexed.mtimeMs) return null;
  try {
    const content = fs.readFileSync(absolute, "utf8");
    return createHash("sha256").update(content).digest("hex") === indexed.contentHash
      ? null
      : "changed";
  } catch {
    return "deleted";
  }
}

/** One line telling the reader which result files changed after indexing. */
export function formatStaleWarning(
  stale: Array<{ path: string; state: "changed" | "deleted" }>,
): string {
  const shown = stale
    .slice(0, 10)
    .map((file) => (file.state === "deleted" ? `${file.path} (deleted)` : file.path));
  const more = stale.length > 10 ? ` and ${stale.length - 10} more` : "";
  const noun = stale.length === 1 ? "file has" : "files have";
  return `Warning: ${stale.length} ${noun} changed since indexing, so code and line numbers from ${stale.length === 1 ? "it" : "them"} may be out of date; read ${stale.length === 1 ? "it" : "them"} directly: ${shown.join(", ")}${more}.`;
}
