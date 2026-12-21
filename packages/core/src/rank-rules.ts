import path from "node:path";

import {
  lastMatch,
  parseIgnoreLines,
  readOpenezIgnore,
  splitOpenezIgnore,
  type IgnoreRule,
} from "./ignore-rules";

/**
 * Lower-rank rules: `~pattern` lines in `<root>/.openezignore`. A matching path stays in the
 * index but every result list puts it after the paths that do not match. Read at query time, so
 * editing the lines needs no reindex. The most specific path decides: a match on the file
 * itself beats one on a folder above it, and a deeper folder beats a shallower one.
 */
export interface RankRules {
  /** True when the path (relative to the root, "/" separators) is ranked lower. */
  isLowered: (relativePath: string) => boolean;
  /** No `~` lines: nothing is ranked lower. */
  empty: boolean;
}

const NO_RULES: RankRules = { isLowered: () => false, empty: true };

/**
 * Builds the matcher from `~` lines (without the `~`). Same pattern syntax as .gitignore. A
 * directory pattern lowers everything under it, and unlike .gitignore a later `!` line can
 * bring one path under a lowered directory back to its normal rank.
 */
export function parseRankRules(lowerLines: string): RankRules {
  const rules: IgnoreRule[] = parseIgnoreLines(lowerLines);
  if (rules.length === 0) return NO_RULES;
  const dirCache = new Map<string, boolean | undefined>();
  // Result for a directory from its ancestors and itself, the deepest match winning.
  const dirResult = (dir: string): boolean | undefined => {
    if (dirCache.has(dir)) return dirCache.get(dir);
    const slash = dir.lastIndexOf("/");
    const parent = slash === -1 ? undefined : dirResult(dir.slice(0, slash));
    const own = lastMatch(rules, dir, true);
    const result = own ?? parent;
    dirCache.set(dir, result);
    return result;
  };
  return {
    empty: false,
    isLowered: (relativePath) => {
      const slash = relativePath.lastIndexOf("/");
      const inherited = slash === -1 ? undefined : dirResult(relativePath.slice(0, slash));
      return (lastMatch(rules, relativePath, false) ?? inherited) === true;
    },
  };
}

const cache = new Map<string, { content: string; rules: RankRules }>();

/**
 * The lower-rank rules of a workspace root. The file (at most 256 KB) is read on every call and
 * parsed again only when its content changed, so an edit counts at once even when it keeps the
 * size and modification time. Reading goes through {@link readOpenezIgnore}: only a regular file
 * inside the root, never executed.
 */
export function loadRankRules(rootPath: string): RankRules {
  const root = path.resolve(rootPath);
  const content = readOpenezIgnore(root);
  if (!content) {
    cache.delete(root);
    return NO_RULES;
  }
  const cached = cache.get(root);
  if (cached && cached.content === content) return cached.rules;
  const rules = parseRankRules(splitOpenezIgnore(content).lower);
  cache.set(root, { content, rules });
  return rules;
}

/** `items` with the lowered paths moved after the others; each group keeps its order. */
export function sinkLowered<T>(
  items: T[],
  rules: RankRules,
  pathOf: (item: T) => string | undefined,
): T[] {
  if (rules.empty) return items;
  const normal: T[] = [];
  const lowered: T[] = [];
  for (const item of items) {
    const itemPath = pathOf(item);
    (itemPath !== undefined && rules.isLowered(itemPath) ? lowered : normal).push(item);
  }
  return lowered.length === 0 ? items : [...normal, ...lowered];
}
