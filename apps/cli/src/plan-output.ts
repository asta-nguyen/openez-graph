import os from "node:os";
import path from "node:path";

import { stringify as stringifyToml } from "smol-toml";

import type { PlannedChange, PlannedMcpEntry } from "./setup-config";

/** A path with the home directory shown as `~`, for shorter output. */
export function displayPath(file: string, homeDir = os.homedir()): string {
  const relative = path.relative(homeDir, file);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? path.join("~", relative)
    : file;
}

const CONTEXT = 2;
const MAX_LCS_CELLS = 4_000_000;
const MAX_NEW_FILE_LINES = 15;

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type DiffLine = { kind: " " | "-" | "+"; text: string };

/** Line diff of two texts: common prefix and suffix, then an LCS of the changed middle. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle: DiffLine[] = [];
  if (midA.length * midB.length <= MAX_LCS_CELLS) {
    // table[i][j]: LCS length of midA[i..] and midB[j..].
    const table = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i][j] =
          midA[i] === midB[j]
            ? table[i + 1][j + 1] + 1
            : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        middle.push({ kind: " ", text: midA[i++] });
        j++;
      } else if (j < midB.length && (i >= midA.length || table[i][j + 1] > table[i + 1][j])) {
        middle.push({ kind: "+", text: midB[j++] });
      } else {
        middle.push({ kind: "-", text: midA[i++] });
      }
    }
  } else {
    for (const text of midA) middle.push({ kind: "-", text });
    for (const text of midB) middle.push({ kind: "+", text });
  }
  return [
    ...a.slice(0, start).map((text) => ({ kind: " " as const, text })),
    ...middle,
    ...a.slice(endA).map((text) => ({ kind: " " as const, text })),
  ];
}

/** The changed lines with a little context, unchanged runs folded into `...`. */
function formatHunks(lines: DiffLine[]): string[] {
  const show = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === " ") return;
    for (
      let k = Math.max(0, index - CONTEXT);
      k <= Math.min(lines.length - 1, index + CONTEXT);
      k++
    ) {
      show[k] = true;
    }
  });
  const out: string[] = [];
  let folded = false;
  lines.forEach((line, index) => {
    if (!show[index]) {
      if (!folded) out.push("    ...");
      folded = true;
      return;
    }
    folded = false;
    out.push(`  ${line.kind} ${line.text}`);
  });
  return out;
}

/** What `openez setup --dry-run` and `openez uninstall --dry-run` print for each file. */
export function formatPlannedChanges(changes: PlannedChange[], homeDir = os.homedir()): string[] {
  const out: string[] = [];
  for (const change of changes) {
    const shown = displayPath(change.path, homeDir);
    if (change.after === undefined) {
      out.push(`delete ${shown}`);
    } else if (change.before === undefined) {
      const lines = splitLines(change.after);
      out.push(`create ${shown}`);
      for (const line of lines.slice(0, MAX_NEW_FILE_LINES)) out.push(`  + ${line}`);
      if (lines.length > MAX_NEW_FILE_LINES) {
        out.push(`    ... ${lines.length - MAX_NEW_FILE_LINES} more lines`);
      }
    } else {
      out.push(`update ${shown}`);
      out.push(...formatHunks(diffLines(change.before, change.after)));
    }
    out.push("");
  }
  return out;
}

/** The MCP entries a setup adds, each in its file's own format, for `--print-config`. */
export function formatMcpEntries(entries: PlannedMcpEntry[], homeDir = os.homedir()): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    out.push(`# ${displayPath(entry.path, homeDir)}`);
    out.push(
      entry.format === "toml"
        ? stringifyToml(entry.snippet).trimEnd()
        : JSON.stringify(entry.snippet, null, 2),
    );
    out.push("");
  }
  return out;
}
