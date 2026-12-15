import fs from "node:fs";
import path from "node:path";

/** Per-call cache of workspace files split into lines. A file that cannot be
 *  read (deleted, outside the workspace, binary-sized) yields null. */
export function createSourceReader(rootPath: string) {
  const cache = new Map<string, string[] | null>();
  const root = path.resolve(rootPath);
  return (relativePath: string): string[] | null => {
    if (cache.has(relativePath)) return cache.get(relativePath)!;
    let lines: string[] | null = null;
    const absolute = path.resolve(root, relativePath);
    if (absolute === root || absolute.startsWith(root + path.sep)) {
      try {
        const stat = fs.statSync(absolute);
        if (stat.isFile() && stat.size <= 2_000_000) {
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
