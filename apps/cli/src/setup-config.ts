import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isFilesystemRoot, isSameRealPath } from "@openez-graph/db";

import {
  applyEdits,
  modify,
  parse,
  printParseErrorCode,
  type JSONPath,
  type ParseError,
} from "jsonc-parser";

export const MCP_SERVER_LABEL = "openez";

/** One file that a planned (dry-run) setup or uninstall would write or delete. */
export interface PlannedChange {
  path: string;
  /** Content before the first planned change; undefined when the file does not exist. */
  before: string | undefined;
  /** Content after the last planned change; undefined when the file would be deleted. */
  after: string | undefined;
}

/** An MCP server entry, in the file format of the agent config it goes into. */
export interface PlannedMcpEntry {
  path: string;
  format: "json" | "toml";
  /** The entry with its enclosing keys, for example `{ mcpServers: { openez: {...} } }`. */
  snippet: Record<string, unknown>;
}

interface ChangePlan {
  changes: Map<string, PlannedChange>;
  entries: PlannedMcpEntry[];
}

let activePlan: ChangePlan | undefined;

/**
 * Starts recording instead of writing: until `finishChangePlan`, every write that goes through
 * these helpers (config files, instruction files, hook scripts) is kept in memory, and later
 * reads of the same file see the recorded content. Used by `openez setup --dry-run` and
 * `--print-config`, and by `openez uninstall`, which plans every change before making any.
 */
export function startChangePlan(): void {
  activePlan = { changes: new Map(), entries: [] };
}

/** Stops recording and returns what would have been written, in the order first touched. */
export function finishChangePlan(): { changes: PlannedChange[]; entries: PlannedMcpEntry[] } {
  const plan = activePlan;
  activePlan = undefined;
  if (!plan) return { changes: [], entries: [] };
  return {
    changes: [...plan.changes.values()].filter((change) => change.before !== change.after),
    entries: plan.entries,
  };
}

export function isPlanningChanges(): boolean {
  return activePlan !== undefined;
}

function readFromDisk(filePath: string): string | undefined {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : undefined;
}

/**
 * Records a write (or, with `content` undefined, a delete) while a plan is active. Returns false
 * when no plan is active, so the caller writes for real.
 */
export function recordPlannedChange(filePath: string, content: string | undefined): boolean {
  if (!activePlan) return false;
  const key = path.resolve(filePath);
  const existing = activePlan.changes.get(key);
  if (existing) existing.after = content;
  else activePlan.changes.set(key, { path: key, before: readFromDisk(key), after: content });
  return true;
}

/** Records the MCP entry a planned setup adds, for `openez setup --print-config`. */
export function recordPlannedMcpEntry(entry: PlannedMcpEntry): void {
  activePlan?.entries.push(entry);
}

/** The change an active plan recorded for a file, if any. */
export function getPlannedChange(filePath: string): PlannedChange | undefined {
  return activePlan?.changes.get(path.resolve(filePath));
}

/** A file's current text, including changes recorded by an active plan; undefined when absent. */
export function readPlannedText(filePath: string): string | undefined {
  const planned = activePlan?.changes.get(path.resolve(filePath));
  return planned ? planned.after : readFromDisk(filePath);
}

/** Whether a file exists, counting changes recorded by an active plan. */
export function plannedFileExists(filePath: string): boolean {
  return readPlannedText(filePath) !== undefined;
}

/**
 * A config file that setup refuses to touch because it cannot read it. The CLI prints only the
 * message, without a stack trace.
 */
export class ConfigFileError extends Error {
  override name = "ConfigFileError";
}

/** Nearest ancestor (or self) holding `.git`: a directory, or a file in a linked worktree. */
export function findGitRoot(startPath: string): string | null {
  // Walk up from the real path, so a symlinked subdirectory of a checkout finds that checkout.
  let start = path.resolve(startPath);
  try {
    start = fs.realpathSync.native(start);
  } catch {
    // A path that does not exist is walked as given.
  }
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/** The Git root `openez setup` registers for `targetPath`, or null (no Git, or home / filesystem root). */
export function setupProjectRoot(targetPath: string): string | null {
  const projectRoot = findGitRoot(targetPath);
  if (!projectRoot || isFilesystemRoot(projectRoot) || isSameRealPath(projectRoot, os.homedir())) {
    return null;
  }
  return projectRoot;
}

/**
 * The directory where setup writes a project's agent files (instructions, hooks, project config).
 * Exits with an error unless `rootPath` is an existing directory. Inside a Git repository this is
 * the repository root, the same project `openez setup` registers, so running setup from a
 * subdirectory does not leave the files where the agent, opened at the root, never reads them.
 * Outside Git it is `rootPath` itself.
 */
export function resolveProjectDir(rootPath: string): string {
  const resolvedPath = path.resolve(rootPath);

  if (!fs.existsSync(resolvedPath)) {
    console.error(`Error: path does not exist: ${resolvedPath}`);
    process.exit(1);
  }

  if (!fs.statSync(resolvedPath).isDirectory()) {
    console.error(`Error: path is not a directory: ${resolvedPath}`);
    process.exit(1);
  }

  return setupProjectRoot(resolvedPath) ?? resolvedPath;
}

/**
 * Refuses a project file that resolves outside the project. `writeFileAtomic` follows symlinks on
 * purpose (a user-level config kept in a dotfiles repo stays a link), but a cloned repository
 * can ship `.claude` or `.claude/settings.local.json` as a symlink to a file elsewhere, and setup
 * or uninstall would then edit that file. The nearest existing part of `filePath` must resolve
 * inside the project's real directory; a link that stays inside the project is fine.
 */
export function assertInsideProject(projectDir: string, filePath: string): void {
  let root: string;
  try {
    root = fs.realpathSync.native(projectDir);
  } catch {
    return;
  }
  let existing = path.resolve(filePath);
  let rest = "";
  for (;;) {
    let real: string | undefined;
    try {
      fs.lstatSync(existing);
      real = fs.realpathSync.native(existing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A dangling link has an lstat but no realpath: it points at a path that does not exist.
      if (code !== "ENOENT") throw error;
      try {
        if (fs.lstatSync(existing).isSymbolicLink())
          real = path.resolve(path.dirname(existing), fs.readlinkSync(existing));
      } catch {
        // Missing: look at its parent.
      }
    }
    if (real !== undefined) {
      const resolved = path.join(real, rest);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        throw new ConfigFileError(
          `Refusing to write ${filePath}: it resolves to ${resolved}, outside the project ${root}. Remove the symlink and rerun.`,
        );
      }
      return;
    }
    const parent = path.dirname(existing);
    if (parent === existing) return;
    rest = path.join(path.basename(existing), rest);
    existing = parent;
  }
}

/**
 * Appends `entry` as a line of `<projectDir>/.git/info/exclude` when `.git` and `info` are real directories
 * and `exclude` is missing or a regular file. A symlink anywhere on that path is left alone, and
 * the file is opened with O_NOFOLLOW so it cannot be swapped for one after the check.
 */
export function appendGitExcludeLine(projectDir: string, entry: string): void {
  const gitDir = path.join(projectDir, ".git");
  const infoDir = path.join(gitDir, "info");
  const exclude = path.join(infoDir, "exclude");
  const kind = (target: string) => {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) return "symlink";
      return stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
    } catch {
      return "missing";
    }
  };
  if (kind(gitDir) !== "directory" || kind(infoDir) !== "directory") return;
  const excludeKind = kind(exclude);
  if (excludeKind !== "missing" && excludeKind !== "file") return;
  const current = readPlannedText(exclude) ?? "";
  if (current.split("\n").includes(entry)) return;
  const line = `${current && !current.endsWith("\n") ? "\n" : ""}${entry}\n`;
  if (recordPlannedChange(exclude, current + line)) return;
  const fd = fs.openSync(
    exclude,
    fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0),
    0o644,
  );
  try {
    fs.writeSync(fd, line);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes `content` to `filePath` through a temporary file in the same directory and a rename, so
 * an agent that reads the file at the same moment sees either the old or the new version, never a
 * half-written one. A symlinked config is updated at its target, so the link stays. A new file is
 * owner-only; an existing file keeps the permissions its owner chose.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  if (recordPlannedChange(filePath, content)) return;
  let target = filePath;
  try {
    target = fs.realpathSync(filePath);
  } catch {
    // The file does not exist yet.
  }
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });

  let mode = 0o600;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // New file: owner-only.
  }

  const tempPath = path.join(
    dir,
    `.${path.basename(target)}.openez-${process.pid}-${Date.now().toString(36)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf-8", mode });
    // The umask can narrow the mode given at creation; set the intended one exactly.
    fs.chmodSync(tempPath, mode);
    try {
      fs.renameSync(tempPath, target);
    } catch (error) {
      // Windows refuses to replace a file another process holds open; write it in place there.
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) {
        throw error;
      }
      fs.writeFileSync(target, content, "utf-8");
    }
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function readConfigText(configPath: string): string | undefined {
  return readPlannedText(configPath);
}

/**
 * Parses JSON with comments and trailing commas (JSONC), which several agents accept in their
 * config files (Gemini CLI's settings.json, opencode.jsonc). A file that does not parse is never
 * overwritten: agent config files such as `~/.claude.json` also hold the agent's own state, so
 * replacing them would lose far more than the MCP entry.
 */
function parseJsonConfig(configPath: string, raw: string): Record<string, any> {
  if (raw.trim() === "") return {};
  const errors: ParseError[] = [];
  const parsed: unknown = parse(raw, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first) {
    throw new ConfigFileError(
      `Could not parse ${configPath} as JSON (${printParseErrorCode(first.error)} at offset ${first.offset}); fix or remove it, then rerun setup.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigFileError(
      `${configPath} does not hold a JSON object; fix or remove it, then rerun setup.`,
    );
  }
  return parsed as Record<string, any>;
}

/** Reads a JSON or JSONC config file, or returns `{}` when it does not exist. */
export function readJsonConfig(configPath: string): Record<string, any> {
  const raw = readConfigText(configPath);
  return raw === undefined ? {} : parseJsonConfig(configPath, raw);
}

/**
 * Throws a ConfigFileError for any listed config file that exists but cannot be read. Setup calls
 * this before its first write, so a bad file stops it before it has changed anything.
 */
export function assertJsonConfigsReadable(...configPaths: string[]): void {
  for (const configPath of configPaths) readJsonConfig(configPath);
}

/** Replaces a whole JSON file. Only for files OpenEZ owns outright. */
export function writeJsonConfig(configPath: string, config: Record<string, any>): void {
  writeFileAtomic(configPath, JSON.stringify(config, null, 2) + "\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The smallest set of property edits that turns `before` into `after`. */
function jsonEdits(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  base: JSONPath = [],
): Array<[JSONPath, unknown]> {
  const edits: Array<[JSONPath, unknown]> = [];
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) edits.push([[...base, key], undefined]);
  }
  for (const [key, value] of Object.entries(after)) {
    const previous = Object.hasOwn(before, key) ? before[key] : undefined;
    if (isPlainObject(previous) && isPlainObject(value)) {
      edits.push(...jsonEdits(previous, value, [...base, key]));
    } else if (previous === undefined || !sameJson(previous, value)) {
      edits.push([[...base, key], value]);
    }
  }
  return edits;
}

/**
 * Reads a JSON or JSONC config file, lets `update` change the parsed object, and writes back only
 * the properties that changed. Comments, key order and formatting elsewhere in the file are kept.
 * Nothing is written when nothing changed.
 */
export function updateJsonConfig(
  configPath: string,
  update: (config: Record<string, any>) => void,
): void {
  const raw = readConfigText(configPath);
  const before = raw === undefined ? {} : parseJsonConfig(configPath, raw);
  const after = structuredClone(before);
  update(after);

  const edits = jsonEdits(before, after);
  if (raw !== undefined && edits.length === 0) return;

  let text = raw === undefined || raw.trim() === "" ? "{}" : raw;
  for (const [jsonPath, value] of edits) {
    text = applyEdits(
      text,
      modify(text, jsonPath, value, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
      }),
    );
  }
  writeFileAtomic(configPath, text.endsWith("\n") ? text : `${text}\n`);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

/**
 * Sets `config[serverKey][label] = entry` in a JSON config file, keeping everything else.
 */
export function upsertJsonMcpServer(
  configPath: string,
  serverKey: string,
  entry: Record<string, unknown>,
  label = MCP_SERVER_LABEL,
): void {
  updateJsonConfig(configPath, (config) => {
    const servers = asObject(config[serverKey]) ?? {};
    servers[label] = entry;
    config[serverKey] = servers;
  });
  recordPlannedMcpEntry({
    path: configPath,
    format: "json",
    snippet: { [serverKey]: { [label]: entry } },
  });
}

/**
 * Removes `config[serverKey][label]` from a JSON config file that an earlier `openez setup`
 * wrote to a location the agent does not read. Drops `serverKey` when it ends up empty. Returns
 * true when an entry was removed; a missing file, key or entry is left alone.
 */
export function removeJsonMcpServer(
  configPath: string,
  serverKey: string,
  label = MCP_SERVER_LABEL,
): boolean {
  if (!plannedFileExists(configPath)) return false;
  let removed = false;
  updateJsonConfig(configPath, (config) => {
    const servers = asObject(config[serverKey]);
    if (!servers || !(label in servers)) return;
    delete servers[label];
    if (Object.keys(servers).length === 0) delete config[serverKey];
    removed = true;
  });
  return removed;
}
