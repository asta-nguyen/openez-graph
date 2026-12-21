import path from "node:path";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";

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
    } else if (line.startsWith("\\!") || line.startsWith("\\#") || line.startsWith("\\~")) {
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
    const matches: (p: string) => boolean = isSelf ? (p) => isMatch(p) && !isSelf(p) : isMatch;
    // Most patterns end in literal text (`.pem`, `.env`, `id_rsa`), so a path that does not end
    // with it cannot match: an end-of-string check skips the glob for nearly every path.
    const literal = literalTail(glob);
    // picomatch's `nocase` also folds letters outside ASCII (é and É), which the check below
    // does not, so such a tail goes straight to the glob.
    const tail = globOptions.nocase && /[^\x00-\x7f]/.test(literal) ? "" : literal;
    rules.push({
      negate,
      dirOnly,
      base,
      test: tail ? (p) => endsWithTail(p, tail, globOptions.nocase) && matches(p) : matches,
    });
  }
  return rules;
}

// Characters that can make a glob match more than their literal text.
const GLOB_MAGIC = new Set(["*", "?", "[", "]", "{", "}", "(", ")", "!", "+", "@", "\\", "|"]);

/**
 * The literal text every match of `glob` ends with, or "" when the glob ends in a wildcard,
 * class, brace or group. picomatch anchors its expression at the end of the path, allowing one
 * trailing "/" after a final `*` segment, so a match always ends with this text, or with it
 * followed by "/".
 */
export function literalTail(glob: string): string {
  let start = glob.length;
  while (start > 0 && !GLOB_MAGIC.has(glob[start - 1]!)) start--;
  // `**/` also matches nothing, so in `**/.env` the "/" is not part of every match.
  if (start > 0 && glob[start] === "/" && glob[start - 1] === "*") start++;
  return glob.slice(start);
}

/** `path` ends with `tail`, or with `tail` and "/"; with `nocase`, A-Z and a-z compare equal (callers pass only ASCII tails then). */
function endsWithTail(path: string, tail: string, nocase: boolean): boolean {
  const end = path.endsWith("/") ? path.length - 1 : path.length;
  const start = end - tail.length;
  if (start < 0) return false;
  if (!nocase) return path.startsWith(tail, start);
  for (let index = 0; index < tail.length; index++) {
    let a = path.charCodeAt(start + index);
    let b = tail.charCodeAt(index);
    if (a >= 65 && a <= 90) a += 32;
    if (b >= 65 && b <= 90) b += 32;
    if (a !== b) return false;
  }
  return true;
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
 * Result of the last rule that matches, or undefined when none does. Rules are tried from the
 * last one back, so the search stops at the first match.
 */
export function lastMatch(
  rules: IgnoreRule[],
  relativePath: string,
  isDir: boolean,
): boolean | undefined {
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]!;
    if (rule.dirOnly && !isDir) continue;
    let rel = relativePath;
    if (rule.base) {
      if (!relativePath.startsWith(`${rule.base}/`)) continue;
      rel = relativePath.slice(rule.base.length + 1);
    }
    if (rule.test(rel)) return !rule.negate;
  }
  return undefined;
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
  return pruneGlobsFromIgnoreText(content);
}

/** {@link pruneGlobsFromIgnoreFile} for content already read. */
export function pruneGlobsFromIgnoreText(content: string): string[] {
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

/** Larger `.openezignore` files are not read: a real one is a few hundred lines. */
export const MAX_OPENEZIGNORE_BYTES = 256 * 1024;

/**
 * Reads `<root>/.openezignore`, or returns "" when there is none. A file that is not a regular
 * file, that resolves outside the root through a symlink, or that is larger than
 * {@link MAX_OPENEZIGNORE_BYTES} is treated as absent, so a cloned repository cannot point
 * OpenEZ at a file elsewhere on the machine.
 */
export function readOpenezIgnore(rootPath: string): string {
  const filePath = path.join(rootPath, ".openezignore");
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_OPENEZIGNORE_BYTES) return "";
    const realRoot = realpathSync(rootPath);
    const realFile = realpathSync(filePath);
    const inside = path.relative(realRoot, realFile);
    if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return "";
    return readFileSync(realFile, "utf8");
  } catch {
    return "";
  }
}

/**
 * Splits `.openezignore` into skip lines and lower-rank lines. A line that starts with `~`
 * keeps the path in the index but ranks it lower in results (`~tests/fixtures/`, and
 * `~!tests/fixtures/keep.ts` to rank one back at its normal place); the rest is .gitignore
 * syntax as before. `\~` starts a skip pattern with a literal `~`.
 */
export function splitOpenezIgnore(content: string): { ignore: string; lower: string } {
  const ignore: string[] = [];
  const lower: string[] = [];
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("~")) lower.push(line.slice(1).trimStart());
    else ignore.push(rawLine);
  }
  return { ignore: ignore.join("\n"), lower: lower.join("\n") };
}
