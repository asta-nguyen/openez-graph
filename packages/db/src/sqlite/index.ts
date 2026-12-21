export {
  getRegistryDb,
  closeRegistryDb,
  resolveRegistryDbPath,
  getRegistryDdl,
  migrateRegistrySchema,
} from "./registry-db";
export type { SqliteLike } from "./registry-db";
export {
  getWorkspaceDb,
  closeAllWorkspaceDbs,
  getFullWorkspaceDdl,
  getWorkspaceIndexPath,
  readWorkspaceIndexMeta,
} from "./workspace-db";
export { createRegistryRepository, createWorkspaceRepository } from "./repository";
export { encryptValue, decryptValue, isEncrypted, isSensitiveKey } from "./secure-storage";
export {
  findLocalWorkspaceConfig,
  getLocalWorkspaceConfigPath,
  getLocalWorkspaceDir,
  readLocalWorkspaceConfig,
  registryWorkspaceMatchesRoot,
  writeLocalWorkspaceConfig,
} from "./local-workspace";
export { findRegisteredWorkspace, findRegisteredWorkspaceAt } from "./registered-workspace";
export { isSharedOpenezDir, removeWorkspace } from "./remove-workspace";
export type { RemoveWorkspaceReport, RemoveWorkspaceSelector } from "./remove-workspace";
export {
  assertNotFilesystemRoot,
  assertSafeLocalDataDir,
  isFilesystemRoot,
  isSameRealPath,
  publicSymbolKind,
  queryTerms,
} from "./utils";
export type {
  FileOutlineResult,
  FileOutlineSymbol,
  RegistryWorkspace,
  RegistryRepository,
  StoredMemory,
  WorkspaceRepository,
  WorkspaceSettings,
} from "./types";
export type { LocalWorkspaceConfig } from "./local-workspace";
export type {
  ArchitectureGraph,
  ArchitectureGraphEdge,
  ArchitectureGraphFile,
  ArchitectureGraphSymbol,
} from "./graph-report-ops";
export * as schema from "./schema";
