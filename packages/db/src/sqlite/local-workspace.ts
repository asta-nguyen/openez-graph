import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import type { RegistryWorkspace } from "./types";
import { assertNotFilesystemRoot, assertSafeLocalDataDir, isSameRealPath } from "./utils";

const OPENEZ_DIRNAME = ".openez";
const WORKSPACE_CONFIG_FILENAME = "workspace.json";

export interface LocalWorkspaceConfig {
  workspaceId: string;
  rootPath: string;
  name: string;
  updatedAt: string;
}

export function getLocalWorkspaceDir(rootPath: string): string {
  return path.join(path.resolve(rootPath), OPENEZ_DIRNAME);
}

export function getLocalWorkspaceConfigPath(rootPath: string): string {
  return path.join(getLocalWorkspaceDir(rootPath), WORKSPACE_CONFIG_FILENAME);
}

export async function writeLocalWorkspaceConfig(
  workspace: Pick<RegistryWorkspace, "id" | "name" | "rootPath">,
): Promise<void> {
  assertNotFilesystemRoot(workspace.rootPath);
  assertSafeLocalDataDir(getLocalWorkspaceDir(workspace.rootPath));
  const configPath = getLocalWorkspaceConfigPath(workspace.rootPath);

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        workspaceId: workspace.id,
        rootPath: workspace.rootPath,
        name: workspace.name,
        updatedAt: new Date().toISOString(),
      } satisfies LocalWorkspaceConfig,
      null,
      2,
    ) + "\n",
    "utf8",
  );

  await ensureGitExcludeEntry(workspace.rootPath, OPENEZ_DIRNAME);
}

/**
 * Keeps the machine-specific `.openez/` directory out of commits through `.git/info/exclude`,
 * which is local to this clone, instead of editing the tracked `.gitignore`. The nearest
 * repository at or above the workspace gets the entry, anchored to the workspace's place in it.
 * The directory may be untrusted, so a symlinked `.git`, `info` or `exclude` is never followed.
 */
async function ensureGitExcludeEntry(rootPath: string, entry: string): Promise<void> {
  let workspaceRoot: string;
  try {
    workspaceRoot = await fs.realpath(rootPath);
  } catch {
    return;
  }
  const repo = await findGitRepository(workspaceRoot);
  if (!repo) return;

  const infoDir = path.join(repo.commonDir, "info");
  const infoKind = await entryKind(infoDir);
  if (infoKind === "missing") {
    // Only a real `.git` directory gets a new info/; a `.git` file's target is left as is.
    if (!repo.ownGitDir) return;
    await fs.mkdir(infoDir);
  } else if (infoKind !== "directory") {
    return;
  }
  const excludePath = path.join(infoDir, "exclude");
  const excludeKind = await entryKind(excludePath);
  if (excludeKind !== "missing" && excludeKind !== "file") return;

  const content = excludeKind === "file" ? await fs.readFile(excludePath, "utf8") : "";
  const name = entry.replace(/\/+$/, "");
  const relative = path.relative(repo.root, workspaceRoot).split(path.sep).join("/");
  const pattern = relative ? `/${escapeGitignore(relative)}/${name}/` : `${name}/`;
  const accepted = new Set([name, `${name}/`, `/${name}/`, pattern, pattern.replace(/^\//, "")]);
  if (content.split("\n").some((line) => accepted.has(line.trim()))) return;

  const nl = content === "" || content.endsWith("\n") ? "" : "\n";
  // O_NOFOLLOW: refuse an exclude file swapped for a symlink after the check (POSIX only).
  const handle = await fs.open(
    excludePath,
    fsConstants.O_WRONLY |
      fsConstants.O_APPEND |
      fsConstants.O_CREAT |
      (fsConstants.O_NOFOLLOW ?? 0),
    0o644,
  );
  try {
    await handle.writeFile(nl + pattern + "\n", "utf8");
  } finally {
    await handle.close();
  }
}

/** Escapes characters that gitignore would read as glob syntax in a literal path. */
function escapeGitignore(literal: string): string {
  return literal.replace(/[\\*?[\]!#]/g, "\\$&");
}

async function entryKind(
  target: string,
): Promise<"missing" | "symlink" | "directory" | "file" | "other"> {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) return "symlink";
    if (stat.isDirectory()) return "directory";
    if (stat.isFile()) return "file";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

/**
 * The nearest Git repository at or above `start`: its root (the directory holding `.git`) and
 * the directory that holds `info/` (a linked worktree's or submodule's `.git` file points at a
 * git directory, whose `commondir` names the shared one). Null when there is none, or when the
 * nearest `.git` or the git directory it names is a symlink or not a git directory.
 */
async function findGitRepository(
  start: string,
): Promise<{ root: string; commonDir: string; ownGitDir: boolean } | null> {
  let current = start;
  for (;;) {
    const dotGit = path.join(current, ".git");
    const kind = await entryKind(dotGit).catch(() => "other" as const);
    if (kind === "directory") return { root: current, commonDir: dotGit, ownGitDir: true };
    if (kind === "file") {
      const gitDir = await gitDirFromFile(dotGit, current);
      return gitDir ? { root: current, commonDir: gitDir, ownGitDir: false } : null;
    }
    if (kind !== "missing") return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function gitDirFromFile(dotGitFile: string, root: string): Promise<string | null> {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGitFile, "utf8"));
    if (!match) return null;
    const gitDir = path.resolve(root, match[1].trim());
    if (!(await isRealGitDir(gitDir))) return null;
    let commonDir = gitDir;
    try {
      commonDir = path.resolve(
        gitDir,
        (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim(),
      );
    } catch {}
    return commonDir === gitDir || (await isRealGitDir(commonDir)) ? commonDir : null;
  } catch {
    return null;
  }
}

/**
 * The git directory shared by every checkout of the repository whose root is `rootPath` (the
 * main `.git` for a linked worktree too), or null when `rootPath` is not the root of a checkout.
 * A `.git` file is trusted only as git lays out a linked worktree: its git directory is
 * `<common>/worktrees/<name>` and that directory's `gitdir` file points back at this `.git`. A
 * repository can ship a `.git` file naming another repository's git directory; without the
 * back-link it would pass for a checkout of that repository.
 */
export async function gitCommonDirOfRoot(rootPath: string): Promise<string | null> {
  try {
    const dotGit = path.join(rootPath, ".git");
    const kind = await entryKind(dotGit);
    if (kind === "directory")
      return (await isRealGitDir(dotGit)) ? await fs.realpath(dotGit) : null;
    if (kind !== "file") return null;
    const match = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, "utf8"));
    if (!match) return null;
    const gitDir = path.resolve(rootPath, match[1].trim());
    if (!(await isRealGitDir(gitDir))) return null;
    const commonDir = await fs.realpath(
      path.resolve(gitDir, (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim()),
    );
    if (!(await isRealGitDir(commonDir))) return null;
    const realGitDir = await fs.realpath(gitDir);
    if (path.dirname(realGitDir) !== path.join(commonDir, "worktrees")) return null;
    const backLink = (await fs.readFile(path.join(gitDir, "gitdir"), "utf8")).trim();
    if ((await fs.realpath(path.resolve(gitDir, backLink))) !== (await fs.realpath(dotGit))) {
      return null;
    }
    return commonDir;
  } catch {
    return null;
  }
}

/** A real (not symlinked) directory with a HEAD file, as every git directory has. */
async function isRealGitDir(dir: string): Promise<boolean> {
  return (
    (await entryKind(dir)) === "directory" && (await entryKind(path.join(dir, "HEAD"))) === "file"
  );
}

/**
 * Reads `<rootPath>/.openez/workspace.json`. The file is only a local hint, and a cloned
 * repository can ship its own, so it is ignored unless `.openez` is a real directory and the
 * config's `rootPath` is this same directory.
 */
export async function readLocalWorkspaceConfig(
  rootPath: string,
): Promise<LocalWorkspaceConfig | null> {
  const configPath = getLocalWorkspaceConfigPath(rootPath);

  try {
    assertSafeLocalDataDir(getLocalWorkspaceDir(rootPath));
  } catch {
    return null;
  }

  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LocalWorkspaceConfig> | null;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.workspaceId !== "string" ||
      typeof parsed.rootPath !== "string" ||
      typeof parsed.name !== "string" ||
      typeof parsed.updatedAt !== "string"
    ) {
      return null;
    }
    if (!isSameRealPath(parsed.rootPath, rootPath)) {
      return null;
    }
    return parsed as LocalWorkspaceConfig;
  } catch (error) {
    // A missing file, or one left half-written or edited by hand, is treated as no hint, so the
    // caller falls back to the registry instead of failing.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

export async function findLocalWorkspaceConfig(
  startPath: string,
): Promise<LocalWorkspaceConfig | null> {
  let currentPath = path.resolve(startPath);

  try {
    const stat = await fs.stat(currentPath);
    if (!stat.isDirectory()) {
      currentPath = path.dirname(currentPath);
    }
  } catch {
    currentPath = path.dirname(currentPath);
  }

  while (true) {
    const config = await readLocalWorkspaceConfig(currentPath);
    if (config) {
      return config;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return null;
    }
    currentPath = parentPath;
  }
}

/**
 * True when a registered workspace is the project at `rootPath`. A workspace ID read from a
 * local `workspace.json` only selects a registry entry when that entry's root is the same
 * directory, so a cloned repository cannot point the agent at another registered project.
 */
export function registryWorkspaceMatchesRoot(
  workspace: Pick<RegistryWorkspace, "rootPath"> | null | undefined,
  rootPath: string,
): boolean {
  return !!workspace && isSameRealPath(workspace.rootPath, rootPath);
}
