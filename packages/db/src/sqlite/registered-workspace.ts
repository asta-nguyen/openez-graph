import os from "node:os";
import path from "node:path";

import {
  findLocalWorkspaceConfig,
  readLocalWorkspaceConfig,
  registryWorkspaceMatchesRoot,
} from "./local-workspace";
import { resolveRegistryDbPath } from "./registry-db";
import { createRegistryRepository } from "./repository";
import type { RegistryWorkspace } from "./types";
import { isFilesystemRoot, isSameRealPath, realpathOrNull } from "./utils";

function canonicalPath(target: string): string {
  return realpathOrNull(target) ?? path.resolve(target);
}

/**
 * True for a workspace root at or above the home folder, or one whose `.openez` folder is the
 * shared folder that holds the registry. A hint there sits in `~/.openez`, which every project
 * under home has as an ancestor, so it must not be picked up by walking up from those projects.
 */
function isHomeLevelRoot(rootPath: string): boolean {
  const root = canonicalPath(rootPath);
  const registryDir = canonicalPath(path.dirname(resolveRegistryDbPath()));
  if (canonicalPath(path.join(root, ".openez")) === registryDir) return true;
  const homes = new Set(
    [process.env.HOME, process.env.USERPROFILE, os.homedir()]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map(canonicalPath),
  );
  for (const home of homes) {
    if (isFilesystemRoot(home)) continue;
    const relative = path.relative(root, home);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return true;
  }
  return false;
}

/**
 * The registered workspace that holds `start`: through the nearest `.openez/workspace.json`
 * when its registry entry is that same directory, else a registry entry at exactly `start`.
 * A workspace ID in a cloned repository's `.openez` folder never selects another project, and a
 * workspace at the home folder is never selected from a folder below it.
 */
export async function findRegisteredWorkspace(start: string): Promise<RegistryWorkspace | null> {
  const searchRoot = path.resolve(start);
  const registry = createRegistryRepository();
  const localConfig = await findLocalWorkspaceConfig(searchRoot);
  // A workspace at the home folder (or above it) is found only from that folder itself, never
  // from a project under it that has no registration of its own.
  if (
    localConfig &&
    (isSameRealPath(localConfig.rootPath, searchRoot) || !isHomeLevelRoot(localConfig.rootPath))
  ) {
    const workspace = await registry.getWorkspace(localConfig.workspaceId);
    if (workspace && registryWorkspaceMatchesRoot(workspace, localConfig.rootPath)) {
      return workspace;
    }
  }
  const byPath = await registry.getWorkspaceByPath(searchRoot);
  return byPath && registryWorkspaceMatchesRoot(byPath, searchRoot) ? byPath : null;
}

/**
 * The registered workspace whose root is exactly `rootPath`. The directory's own
 * `.openez/workspace.json` is only a hint: its workspace ID is used when the registry entry
 * with that ID has this same root. Otherwise the registry is looked up by path, so a cloned
 * repository's `.openez` folder cannot make a command such as `openez embed` act on another
 * registered project.
 */
export async function findRegisteredWorkspaceAt(
  rootPath: string,
): Promise<RegistryWorkspace | null> {
  const root = path.resolve(rootPath);
  const registry = createRegistryRepository();
  const localConfig = await readLocalWorkspaceConfig(root);
  if (localConfig) {
    const workspace = await registry.getWorkspace(localConfig.workspaceId);
    if (workspace && registryWorkspaceMatchesRoot(workspace, root)) return workspace;
  }
  const byPath = await registry.getWorkspaceByPath(root);
  return byPath && registryWorkspaceMatchesRoot(byPath, root) ? byPath : null;
}
