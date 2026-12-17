import path from "node:path";

import {
  findLocalWorkspaceConfig,
  readLocalWorkspaceConfig,
  registryWorkspaceMatchesRoot,
} from "./local-workspace";
import { createRegistryRepository } from "./repository";
import type { RegistryWorkspace } from "./types";

/**
 * The registered workspace that holds `start`: through the nearest `.openez/workspace.json`
 * when its registry entry is that same directory, else a registry entry at exactly `start`.
 * A workspace ID in a cloned repository's `.openez` folder never selects another project.
 */
export async function findRegisteredWorkspace(start: string): Promise<RegistryWorkspace | null> {
  const searchRoot = path.resolve(start);
  const registry = createRegistryRepository();
  const localConfig = await findLocalWorkspaceConfig(searchRoot);
  if (localConfig) {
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
