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
 * which is local to this clone, instead of editing the tracked `.gitignore`. A directory that is
 * not a Git repository root gets nothing.
 */
async function ensureGitExcludeEntry(rootPath: string, entry: string): Promise<void> {
  const infoDir = await resolveGitInfoDir(rootPath);
  if (!infoDir) return;
  try {
    if (!(await fs.stat(infoDir)).isDirectory()) return;
  } catch {
    return;
  }
  const excludePath = path.join(infoDir, "exclude");

  let content = "";
  try {
    content = await fs.readFile(excludePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const pattern = entry.endsWith("/") ? entry : entry + "/";
  const hasEntry = content
    .split("\n")
    .some((l) => l.trim() === entry || l.trim() === pattern || l.trim() === "/" + pattern);
  if (hasEntry) return;

  const nl = content === "" || content.endsWith("\n") ? "" : "\n";
  await fs.writeFile(excludePath, content + nl + pattern + "\n", "utf8");
}

/** `.git/info` of a repository root; a linked worktree's `.git` file points at the shared one. */
async function resolveGitInfoDir(rootPath: string): Promise<string | null> {
  const dotGit = path.join(rootPath, ".git");
  let stat;
  try {
    stat = await fs.stat(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return path.join(dotGit, "info");
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, "utf8"));
    if (!match) return null;
    const gitDir = path.resolve(rootPath, match[1].trim());
    let commonDir = gitDir;
    try {
      commonDir = path.resolve(
        gitDir,
        (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim(),
      );
    } catch {}
    return path.join(commonDir, "info");
  } catch {
    return null;
  }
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
    const parsed = JSON.parse(raw) as Partial<LocalWorkspaceConfig>;
    if (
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
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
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
