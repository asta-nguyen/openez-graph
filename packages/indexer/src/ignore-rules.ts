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
  /**
   * The rule's compiled glob, when `test` is exactly `glob === path || regex.test(path)`.
   * Lets compileIgnoreRules merge neighbouring rules into one regular expression.
   */
  pattern?: { glob: string; regex: RegExp };
}

/** Neighbouring rules that share negate, dirOnly and base, tested together. */
export interface RuleGroup {
  negate: boolean;
  dirOnly: boolean;
  base: string;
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
      // picomatch's matcher is `input === glob || regex.test(input)` for these options.
      pattern: isSelf ? undefined : { glob, regex: picomatch.makeRe(glob, globOptions) },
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

/**
 * Merges each run of neighbouring rules with the same negate, dirOnly, base and regex flags into
 * one regular expression, so a path is tested once per run instead of once per rule. The rules
 * in a run all give the same result, so "the last matching rule wins" becomes "the last matching
 * run wins". A rule without a compiled glob (a `dir/**` rule or a built-in function) stays alone.
 */
export function compileIgnoreRules(rules: IgnoreRule[]): RuleGroup[] {
  const groups: RuleGroup[] = [];
  let run: IgnoreRule[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const first = run[0]!;
    if (run.length === 1) {
      groups.push({
        negate: first.negate,
        dirOnly: first.dirOnly,
        base: first.base,
        test: first.test,
      });
    } else {
      const globs = new Set(run.map((rule) => rule.pattern!.glob));
      const regex = new RegExp(
        run.map((rule) => `(?:${rule.pattern!.regex.source})`).join("|"),
        first.pattern!.regex.flags,
      );
      groups.push({
        negate: first.negate,
        dirOnly: first.dirOnly,
        base: first.base,
        test: (p) => globs.has(p) || regex.test(p),
      });
    }
    run = [];
  };
  for (const rule of rules) {
    const previous = run[run.length - 1];
    const joins =
      previous !== undefined &&
      rule.pattern !== undefined &&
      previous.pattern !== undefined &&
      rule.negate === previous.negate &&
      rule.dirOnly === previous.dirOnly &&
      rule.base === previous.base &&
      rule.pattern.regex.flags === previous.pattern.regex.flags;
    if (!joins) flush();
    run.push(rule);
  }
  flush();
  return groups;
}

/** Result of the last group that matches, or undefined when none does. */
function lastMatch(groups: RuleGroup[], relativePath: string, isDir: boolean): boolean | undefined {
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index]!;
    if (group.dirOnly && !isDir) continue;
    let rel = relativePath;
    if (group.base) {
      if (!relativePath.startsWith(`${group.base}/`)) continue;
      rel = relativePath.slice(group.base.length + 1);
    }
    if (group.test(rel)) return !group.negate;
  }
  return undefined;
}

// The built-in rules are the same array on every scan, so they are compiled once.
const compiledRuleCache = new WeakMap<IgnoreRule[], RuleGroup[]>();
function compileCached(rules: IgnoreRule[]): RuleGroup[] {
  let groups = compiledRuleCache.get(rules);
  if (!groups) {
    groups = compileIgnoreRules(rules);
    compiledRuleCache.set(rules, groups);
  }
  return groups;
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
  const ownRules = [...compileCached(input.defaults), ...compileIgnoreRules(input.openez)];
  const gitRulesByDir = new Map<string, RuleGroup[]>();
  const dirExcludedCache = new Map<string, boolean>();

  const gitRulesIn = (dir: string): RuleGroup[] => {
    let rules = gitRulesByDir.get(dir);
    if (!rules) {
      rules = compileIgnoreRules(
        loadIgnoreRules(path.join(input.rootPath, dir, ".gitignore"), dir),
      );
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
