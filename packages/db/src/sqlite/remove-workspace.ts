import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getLocalWorkspaceDir } from "./local-workspace";
import { resolveRegistryDbPath } from "./registry-db";
import { createRegistryRepository } from "./repository";
import { realpathOrNull } from "./utils";
import { closeWorkspaceDb } from "./workspace-db";

/** The files a workspace keeps in its `.openez` folder (the index, its WAL files and the hint). */
const WORKSPACE_DATA_FILES = [
  "index.sqlite",
  "index.sqlite-wal",
  "index.sqlite-shm",
  "index.sqlite-journal",
  "workspace.json",
];

function canonicalPath(target: string): string {
  return realpathOrNull(target) ?? path.resolve(target);
}

/**
 * True when a workspace's `.openez` folder is OpenEZ's own shared folder: the one that holds the
 * registry, or `~/.openez`, which also holds the master key, agent hooks and downloaded models.
 * That is the case for a workspace registered at the home folder. Removing such a workspace
 * deletes only its own files from the folder, never the folder.
 */
export function isSharedOpenezDir(dataDirPath: string): boolean {
  const dir = canonicalPath(dataDirPath);
  const shared = [path.dirname(resolveRegistryDbPath()), path.join(os.homedir(), ".openez")];
  return shared.some((candidate) => canonicalPath(candidate) === dir);
}

async function removeWorkspaceDataFiles(dataDirPath: string): Promise<string[]> {
  const left: string[] = [];
  const entries = await fs.readdir(dataDirPath).catch(() => [] as string[]);
  // A half-copied template from an interrupted first open is the workspace's too.
  const names = [
    ...WORKSPACE_DATA_FILES,
    ...entries.filter((name) => /^index\.sqlite\.\d+\.tmp$/.test(name)),
  ];
  for (const name of names) {
    const file = path.join(dataDirPath, name);
    await fs.rm(file, { force: true });
    if (await pathExists(file)) left.push(file);
  }
  return left;
}

export interface RemoveWorkspaceSelector {
  id?: string;
  rootPath?: string;
}

export interface RemoveWorkspaceReport {
  workspaceId: string;
  rootPath: string;
  unregistered: boolean;
  dataDirRemoved: boolean;
  dataDirPath: string;
  /**
   * True when the data folder is OpenEZ's shared folder (a workspace at the home folder): only
   * the workspace's own files were deleted and the folder, with the registry, was kept.
   */
  sharedDataDirKept: boolean;
  warnings: string[];
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

export async function removeWorkspace(
  selector: RemoveWorkspaceSelector,
): Promise<RemoveWorkspaceReport | null> {
  const repo = createRegistryRepository();
  const workspace = selector.id
    ? await repo.getWorkspace(selector.id)
    : selector.rootPath
      ? await repo.getWorkspaceByPath(selector.rootPath)
      : null;

  if (!workspace) return null;

  const warnings: string[] = [];
  if (workspace.indexingStatus === "running" || workspace.graphStatus === "running") {
    warnings.push(
      "Workspace appears to be indexing or building its graph; stop the process first to avoid stale writes.",
    );
  }

  const dataDirPath = getLocalWorkspaceDir(workspace.rootPath);
  const sharedDataDirKept = isSharedOpenezDir(dataDirPath);
  let dataDirRemoved = false;
  let rootPathExists: boolean | null = null;

  // Close the native DB handle and remove the data directory BEFORE unregistering.
  // If the data-dir deletion fails, the workspace stays registered so the caller
  // can retry; unregistering first would orphan the data dir with no retry path.
  try {
    rootPathExists = await pathExists(workspace.rootPath);
    if (!rootPathExists) {
      warnings.push(`Workspace root path does not exist on disk: ${workspace.rootPath}`);
    } else {
      closeWorkspaceDb(workspace.rootPath);
      try {
        if (sharedDataDirKept) {
          const left = await removeWorkspaceDataFiles(dataDirPath);
          dataDirRemoved = left.length === 0;
          if (!dataDirRemoved) warnings.push(`Failed to delete ${left.join(", ")}`);
        } else {
          await fs.rm(dataDirPath, { recursive: true, force: true });
          dataDirRemoved = !(await pathExists(dataDirPath));
        }
      } catch (err) {
        dataDirRemoved = false;
        warnings.push(
          `Failed to delete ${dataDirPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    warnings.push(
      `Could not check workspace root path ${workspace.rootPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Only unregister if the data directory was successfully removed (or was
  // already absent because the root path is gone). If removal failed or we
  // could not confirm the root path state, keep the registry row so the
  // caller can retry.
  let unregistered = false;
  let rootPathAbsent = false;
  if (rootPathExists === false) {
    // Root path confirmed missing (ENOENT) — safe to unregister.
    rootPathAbsent = true;
  } else if (rootPathExists === true) {
    try {
      rootPathAbsent = !(await pathExists(workspace.rootPath));
    } catch (err) {
      warnings.push(
        `Could not re-check workspace root path ${workspace.rootPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // rootPathExists === null: stat threw a non-ENOENT error; don't assume it's gone.

  if (dataDirRemoved || rootPathAbsent) {
    await repo.deleteWorkspace(workspace.id);
    unregistered = true;
  } else {
    warnings.push(
      "Workspace was not unregistered because the data directory could not be removed. Retry to attempt cleanup again.",
    );
  }

  return {
    workspaceId: workspace.id,
    rootPath: workspace.rootPath,
    unregistered,
    dataDirRemoved,
    dataDirPath,
    sharedDataDirKept,
    warnings,
  };
}
