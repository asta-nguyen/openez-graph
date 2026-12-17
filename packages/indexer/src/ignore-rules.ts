import path from "node:path";
import { existsSync, readFileSync } from "node:fs";

// @ts-expect-error — picomatch v4 ships no type declarations
import picomatch from "picomatch";

/** One line of a .gitignore-style file, or a built-in rule. */
export interface IgnoreRule {
  /** `!pattern`: re-include what an earlier rule in the same list excluded. */
  negate: boolean;
  /** `pattern/`: matches directories only. */
  dirOnly: boolean;
  /** Directory of the ignore file, relative to the root with "/" ("" for the root). */
  base: string;
  /** Tests a path relative to `base`. */
  test: (relativePath: string) => boolean;
}

/**
 * Parses .gitignore syntax: `#` comments, `!` re-includes, a trailing `/` for directories only,
 * and a `/` at the start or in the middle anchoring the pattern to the file's own directory.
 * Patterns are compiled with picomatch, so `{a,b}` braces work as well.
 */
export function parseIgnoreLines(
  content: string,
  base = "",
  options: { nocase?: boolean } = {},
): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split("\n")) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
      line = line.slice(1);
    }
    const dirOnly = line.endsWith("/");
    line = line.replace(/\/+$/, "");
    const anchored = line.includes("/");
    line = line.replace(/^\/+/, "");
    if (!line) continue;

    const glob = anchored ? line : `**/${line}`;
    // nonegate: a leading `!` left after `\!` is a literal character, not picomatch negation.
    const globOptions = { dot: true, nocase: options.nocase ?? false, nonegate: true };
    const isMatch = picomatch(glob, globOptions);
    // `dir/**` matches what is inside dir, not dir itself, so `!dir/keep.ts` can re-include.
    const isSelf = glob.endsWith("/**") ? picomatch(glob.slice(0, -3), globOptions) : null;
    rules.push({
      negate,
      dirOnly,
      base,
      test: isSelf ? (p) => isMatch(p) && !isSelf(p) : isMatch,
    });
  }
  return rules;
}

export function loadIgnoreRules(filePath: string, base = ""): IgnoreRule[] {
  if (!existsSync(filePath)) return [];
  try {
    return parseIgnoreLines(readFileSync(filePath, "utf8"), base);
  } catch {
    return [];
  }
}

/** Result of the last rule that matches, or undefined when none does. */
function lastMatch(rules: IgnoreRule[], relativePath: string, isDir: boolean): boolean | undefined {
  let result: boolean | undefined;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let rel = relativePath;
    if (rule.base) {
      if (!relativePath.startsWith(`${rule.base}/`)) continue;
      rel = relativePath.slice(rule.base.length + 1);
    }
    if (rule.test(rel)) result = !rule.negate;
  }
  return result;
}

/**
 * Decides which workspace paths to skip. Two independent rule lists, each with gitignore
 * semantics (last match wins; nothing under an excluded directory comes back):
 *
 * - Git: the root `.gitignore` and every nested `.gitignore` (read on demand), deeper files
 *   taking precedence, each relative to its own directory. A `!` line here re-includes only
 *   what Git itself ignored.
 * - OpenEZ: the built-in defaults followed by `.openezignore`, so `!pattern` in
 *   `.openezignore` re-includes a file the defaults skip. It cannot re-include a path Git
 *   ignores.
 *
 * Paths are relative to the root and use "/".
 */
export function createIgnoreMatcher(input: {
  rootPath: string;
  defaults: IgnoreRule[];
  openez: IgnoreRule[];
}): (relativePath: string) => boolean {
  const ownRules = [...input.defaults, ...input.openez];
  const gitRulesByDir = new Map<string, IgnoreRule[]>();
  const dirExcludedCache = new Map<string, boolean>();

  const gitRulesIn = (dir: string): IgnoreRule[] => {
    let rules = gitRulesByDir.get(dir);
    if (!rules) {
      rules = loadIgnoreRules(path.join(input.rootPath, dir, ".gitignore"), dir);
      gitRulesByDir.set(dir, rules);
    }
    return rules;
  };

  const excludedItself = (relativePath: string, isDir: boolean): boolean => {
    // .gitignore files in the root and in each directory above the path, shallowest first.
    let git = false;
    const segments = relativePath.split("/");
    for (let depth = 0; depth < segments.length; depth++) {
      const dir = segments.slice(0, depth).join("/");
      const matched = lastMatch(gitRulesIn(dir), relativePath, isDir);
      if (matched !== undefined) git = matched;
    }
    return git || lastMatch(ownRules, relativePath, isDir) === true;
  };

  const dirExcluded = (dir: string): boolean => {
    const cached = dirExcludedCache.get(dir);
    if (cached !== undefined) return cached;
    const slash = dir.lastIndexOf("/");
    const parent = slash === -1 ? "" : dir.slice(0, slash);
    const excluded = (parent !== "" && dirExcluded(parent)) || excludedItself(dir, true);
    dirExcludedCache.set(dir, excluded);
    return excluded;
  };

  return (relativePath) => {
    const slash = relativePath.lastIndexOf("/");
    if (slash !== -1 && dirExcluded(relativePath.slice(0, slash))) return true;
    return excludedItself(relativePath, false);
  };
}

/**
 * fast-glob `ignore` patterns that prune directories an ignore file excludes, so the walk does
 * not descend into them. Only for a file with no `!` lines: nothing under an excluded
 * directory can come back, but a later `!dir` line could re-include the directory itself.
 * (A nested .gitignore that re-includes a directory the root file excludes is not seen.)
 */
export function pruneGlobsFromIgnoreFile(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (lines.some((line) => line.startsWith("!"))) return [];
  return lines.flatMap((pattern) => {
    // A literal leading `!` would read as a negated glob to fast-glob; leave it to the matcher.
    if (pattern.startsWith("\\!")) return [];
    const body = pattern.replace(/^\\/, "").replace(/\/+$/, "");
    const anchored = body.includes("/");
    const clean = body.replace(/^\/+/, "");
    if (!clean) return [];
    // fast-glob's `dir/**` also matches a file named dir, so prune only the subdirectories
    // (`dir/*/**`); files directly inside are dropped by the matcher.
    return [anchored ? `${clean}/*/**` : `**/${clean}/*/**`];
  });
}
