export { getRegistryDb, closeRegistryDb, resolveRegistryDbPath } from "./sqlite/registry-db";
export { getWorkspaceDb, closeWorkspaceDb, closeAllWorkspaceDbs } from "./sqlite/workspace-db";
export { createRegistryRepository, createWorkspaceRepository } from "./sqlite/repository";
export {
  findLocalWorkspaceConfig,
  getLocalWorkspaceConfigPath,
  getLocalWorkspaceDir,
  readLocalWorkspaceConfig,
  registryWorkspaceMatchesRoot,
  writeLocalWorkspaceConfig,
} from "./sqlite/local-workspace";
export { findRegisteredWorkspace, findRegisteredWorkspaceAt } from "./sqlite/registered-workspace";
export { removeWorkspace } from "./sqlite/remove-workspace";
export type { RemoveWorkspaceReport, RemoveWorkspaceSelector } from "./sqlite/remove-workspace";
export type {
  RegistryWorkspace,
  RegistryRepository,
  StoredMemory,
  WorkspaceRepository,
  WorkspaceSettings,
} from "./sqlite/types";
export type { LocalWorkspaceConfig } from "./sqlite/local-workspace";
