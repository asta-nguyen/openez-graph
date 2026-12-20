import fs from "node:fs";
import path from "node:path";

const START_MARKER = "<!-- openez:start -->";
const END_MARKER = "<!-- openez:end -->";
const MANAGED_BLOCK = `${START_MARKER}

## OpenEZ workflow

This project is indexed by OpenEZ (a search index plus a symbol and call graph).

- For any question about where code lives, how it works or what calls what, call \`code_query\` before grep, find or reading whole files. A symbol name, \`path#symbol\` or \`what calls X\` returns the definition with numbered source, callers with call-site lines, and callees in one call.
- Read only the line ranges it returns. Do not repeat its search with grep, and do not hand the same lookup to a search subagent (such as Explore).
- Use \`code_outline\` for the functions, classes and exports of one file before reading it in full.
- Before code work in a new session, call \`memory_recall\` with 1–3 keywords from the task. Call \`memory_write\` after a decision or non-obvious constraint is confirmed.
- If the OpenEZ MCP tools are not loaded (or you are a subagent without them), use the shell: \`openez query "<question>"\` (code_query), \`openez callers <symbol>\`, \`openez callees <symbol>\`, \`openez outline <file>\` (code_outline) and \`openez context <symbol>\` (code_context). Add \`--json\` for JSON. Exit code 2 means nothing matched; 3 means several symbols matched and the others are listed, so pass \`path:line\` to pick one.
- If a tool says the project is not indexed, or results are clearly unrelated, use your normal tools. Grep is still right for exact strings and regexes.
${END_MARKER}`;

function readInstructionFile(instructionsPath: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(instructionsPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    return fs.readFileSync(fd, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeInstructionFileAtomic(instructionsPath: string, content: string): void {
  const tempPath = `${instructionsPath}.openez-${process.pid}-${Date.now()}.tmp`;
  let mode = 0o644;
  try {
    mode = fs.statSync(instructionsPath).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      mode,
    );
    fs.writeFileSync(fd, content, "utf-8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // Reject a symlink observed after the read too. If an attacker swaps it
    // immediately after this check, rename replaces the link itself rather
    // than following it, so no outside target is written.
    try {
      if (fs.lstatSync(instructionsPath).isSymbolicLink()) {
        throw new Error("Refusing to manage symlinked instruction file: " + instructionsPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    fs.renameSync(tempPath, instructionsPath);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of our uniquely named temporary file.
    }
    throw error;
  }
}

export function installAgentInstructions(
  rootPath: string,
  fileName: "AGENTS.md" | "CLAUDE.md" | "GEMINI.md",
): string {
  const instructionsPath = path.join(rootPath, fileName);

  // Reject symlinks before any read or write so a check/write race cannot
  // modify a target outside rootPath. lstatSync does not follow symlinks.
  try {
    const stats = fs.lstatSync(instructionsPath);
    if (stats.isSymbolicLink()) {
      throw new Error("Refusing to manage symlinked instruction file: " + instructionsPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const existing = readInstructionFile(instructionsPath);

  const start = existing.indexOf(START_MARKER);
  const end = existing.indexOf(END_MARKER);
  const hasStart = start >= 0;
  const hasEnd = end >= 0;
  if (hasStart !== hasEnd) {
    throw new Error(
      "Unmatched OpenEZ managed-block marker in " +
        fileName +
        ": found " +
        (hasStart ? "START without END" : "END without START") +
        ". Fix the file manually or remove both markers.",
    );
  }
  if (hasStart && end < start) {
    throw new Error(
      `Invalid OpenEZ managed-block marker order in ${fileName}: END appears before START.`,
    );
  }

  const next =
    hasStart && hasEnd
      ? existing.slice(0, start) + MANAGED_BLOCK + existing.slice(end + END_MARKER.length)
      : existing +
        (existing.length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n") +
        MANAGED_BLOCK +
        "\n";

  if (next !== existing) writeInstructionFileAtomic(instructionsPath, next);
  return instructionsPath;
}
