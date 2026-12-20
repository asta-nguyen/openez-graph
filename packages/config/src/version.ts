/**
 * The OpenEZ version of the running process. The CLI records it once at startup, and the indexer
 * stamps it into each index it updates (`index_meta.openez_version`), so `openez status`,
 * `openez doctor` and `openez upgrade` can tell when an index was last updated by an older
 * release. Library use without the CLI records nothing and stamps nothing.
 */
const KEY = "__OPENEZ_VERSION__";

export function setOpenezVersion(version: string): void {
  (globalThis as Record<string, unknown>)[KEY] = version;
}

export function getOpenezVersion(): string | null {
  const version = (globalThis as Record<string, unknown>)[KEY];
  return typeof version === "string" && version.length > 0 ? version : null;
}

/** The index_meta key that holds the version of the last OpenEZ that updated the index. */
export const INDEX_VERSION_META_KEY = "openez_version";

/** `[major, minor, patch]` of a version such as `1.10.0` or `v1.11.0-rc.1`; null when not one. */
export function parseVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Compares two versions by major, minor and patch: negative when `a` is older, 0 when equal,
 * positive when newer. A pre-release counts as older than the release with the same numbers.
 * Versions that do not parse compare as equal, so callers never act on them.
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  const preA = /^v?\d+\.\d+\.\d+-/.test(a.trim());
  const preB = /^v?\d+\.\d+\.\d+-/.test(b.trim());
  return preA === preB ? 0 : preA ? -1 : 1;
}
