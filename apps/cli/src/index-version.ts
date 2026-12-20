import { INDEX_VERSION_META_KEY, parseVersion } from "@openez-graph/config";
import { readWorkspaceIndexMeta } from "@openez-graph/db";

export interface IndexVersionStatus {
  /** False when the project has no index file (or it cannot be read). */
  indexed: boolean;
  /** The OpenEZ version that last updated the index; null for indexes older than the stamp. */
  version: string | null;
  /** True when that version is an older minor or major release than `currentVersion`. */
  stale: boolean;
}

/**
 * Which OpenEZ release last updated a project's index, read without opening it for writing.
 * Patch releases do not count as stale: they never change what an index holds.
 */
export function indexVersionStatus(rootPath: string, currentVersion: string): IndexVersionStatus {
  const meta = readWorkspaceIndexMeta(rootPath);
  if (!meta) return { indexed: false, version: null, stale: false };
  const version = meta[INDEX_VERSION_META_KEY] ?? null;
  const current = parseVersion(currentVersion);
  if (!current) return { indexed: true, version, stale: false };
  const built = version ? parseVersion(version) : null;
  if (!built) return { indexed: true, version, stale: version === null };
  const stale = built[0] < current[0] || (built[0] === current[0] && built[1] < current[1]);
  return { indexed: true, version, stale };
}

/** "openez 1.10.0", or a phrase for indexes made before the version was recorded. */
export function describeIndexVersion(status: IndexVersionStatus): string {
  return status.version
    ? `openez ${status.version}`
    : "an older openez that did not record its version";
}
