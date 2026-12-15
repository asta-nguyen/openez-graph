import fs from "node:fs";
import path from "node:path";

/**
 * Bounded TypeScript module resolution for graph edges: relative specifiers,
 * `baseUrl` lookups, and `paths` mappings read from the nearest workspace
 * `tsconfig.json`, plus `.js` → TypeScript-source extension substitution.
 *
 * This is not the full compiler resolver — see the TypeScript indexing
 * accuracy design (docs/agent-devkit/changes/archive/2026-10-20-39-typescript-index-accuracy):
 * one relative `extends` hop, `compilerOptions.baseUrl` and
 * `compilerOptions.paths` only, at most one `*` per paths key, ordered target
 * arrays, exact keys before longest-prefix wildcards, and workspace-only
 * targets.
 *
 * Bare specifiers that no `paths`/`baseUrl` entry resolves fall back to
 * workspace packages: a `package.json` inside the workspace whose `name`
 * matches the specifier's package name (monorepo packages that a package
 * manager would symlink into `node_modules`). The entry file comes from
 * `exports` (every condition is tried, source-looking targets before build
 * output), then `source`/`module`/`main`/`types`, then `src/index` and
 * `index`. A package name declared by more than one `package.json` is
 * ambiguous and resolves to nothing.
 */

/** Extensions probed for a TypeScript module specifier, in order. Trailing
 *  entries keep parity with the shared workspace resolver's file kinds. */
const TS_MODULE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".d.ts",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".md",
  ".mdx",
  ".py",
  ".rb",
] as const;

interface CompilerOptions {
  baseUrl?: string;
  paths?: Record<string, string[]>;
  extends?: string;
}

interface EffectiveTsConfig {
  /** Absolute directory the effective `baseUrl` is anchored to. */
  baseUrlAbs?: string;
  /** Effective `paths` mapping (child replaces inherited, never merged). */
  paths?: Record<string, string[]>;
  /** Absolute directory of the config that declared `paths`. */
  pathsOriginAbs?: string;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

/**
 * Strip `//` and `/* … *​/` comments and trailing commas from JSONC while
 * preserving comment-like text inside string literals.
 */
export function normalizeJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < text.length) out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }

  // Trailing commas: drop a `,` whose next non-ws token is `}` or `]`.
  let result = "";
  i = 0;
  inString = false;
  while (i < out.length) {
    const ch = out[i];
    if (inString) {
      result += ch;
      if (ch === "\\") {
        if (i + 1 < out.length) result += out[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      i++;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") {
        i++;
        continue;
      }
    }
    result += ch;
    i++;
  }
  return result;
}

function sanitizePaths(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const paths: Record<string, string[]> = Object.create(null);
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const targets = value.filter((entry): entry is string => typeof entry === "string");
    if (targets.length > 0) paths[key] = targets;
  }
  return paths;
}

/** Parse a tsconfig file; returns null on any read/parse failure. */
function readConfigFile(absPath: string): CompilerOptions | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizeJsonc(fs.readFileSync(absPath, "utf8")));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const topLevel = parsed as Record<string, unknown>;
  const compilerOptions = topLevel.compilerOptions;
  const raw =
    compilerOptions && typeof compilerOptions === "object"
      ? (compilerOptions as Record<string, unknown>)
      : {};
  return {
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : undefined,
    // A declared `paths` replaces the inherited mapping even when it is
    // empty (`"paths": {}` = "no aliases") or malformed — absence inherits.
    paths: Object.hasOwn(raw, "paths")
      ? (sanitizePaths(raw.paths) ?? (Object.create(null) as Record<string, string[]>))
      : undefined,
    // `extends` is a top-level tsconfig field, not a compilerOption.
    extends: typeof topLevel.extends === "string" ? topLevel.extends : undefined,
  };
}

interface PackageManifest {
  name: string;
  exports?: unknown;
  source?: unknown;
  module?: unknown;
  main?: unknown;
  types?: unknown;
}

interface WorkspacePackage extends PackageManifest {
  dirAbs: string;
}

function readPackageManifest(absPath: string): PackageManifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const manifest = raw as Record<string, unknown>;
  if (typeof manifest.name !== "string" || manifest.name.length === 0) return null;
  return {
    name: manifest.name,
    exports: manifest.exports,
    source: manifest.source,
    module: manifest.module,
    main: manifest.main,
    types: manifest.types ?? manifest.typings,
  };
}

/** Every string target a package `exports` value maps `key` to, in
 *  declaration order across all conditions. Supports the string and
 *  condition-object shorthands for ".", exact subpath keys, and subpath
 *  patterns with one `*`. */
export function exportTargets(exportsField: unknown, key: string): string[] {
  const collect = (value: unknown, star?: string): string[] => {
    if (typeof value === "string") {
      return [star === undefined ? value : value.split("*").join(star)];
    }
    if (Array.isArray(value)) return value.flatMap((item) => collect(item, star));
    if (value && typeof value === "object") {
      return Object.values(value as Record<string, unknown>).flatMap((item) => collect(item, star));
    }
    return [];
  };
  if (typeof exportsField === "string" || Array.isArray(exportsField)) {
    return key === "." ? collect(exportsField) : [];
  }
  if (!exportsField || typeof exportsField !== "object") return [];
  const entries = exportsField as Record<string, unknown>;
  const keys = Object.keys(entries);
  // A condition object at the top level (no "." keys) is the "." export.
  if (keys.length > 0 && keys.every((entry) => !entry.startsWith("."))) {
    return key === "." ? collect(entries) : [];
  }
  if (Object.hasOwn(entries, key)) return collect(entries[key]);
  let best: { prefix: string; value: unknown; star: string } | null = null;
  for (const pattern of keys) {
    const starIndex = pattern.indexOf("*");
    if (starIndex < 0 || pattern.indexOf("*", starIndex + 1) >= 0) continue;
    const prefix = pattern.slice(0, starIndex);
    const suffix = pattern.slice(starIndex + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    if (key.length < prefix.length + suffix.length) continue;
    if (best && prefix.length <= best.prefix.length) continue;
    best = {
      prefix,
      value: entries[pattern],
      star: key.slice(prefix.length, key.length - suffix.length),
    };
  }
  return best ? collect(best.value, best.star) : [];
}

const BUILD_OUTPUT_SEGMENT = /(^|\/)(dist|build|lib|out|esm|cjs|types)\//;

/** Source-looking targets first, build output (`dist/`, `build/`, …) and
 *  declaration files last; order is otherwise kept. */
function orderTargets(targets: string[]): string[] {
  const unique = [...new Set(targets)];
  const rank = (target: string) =>
    (BUILD_OUTPUT_SEGMENT.test(target.replace(/^\.\//, "")) ? 1 : 0) +
    (target.endsWith(".d.ts") ? 1 : 0);
  return unique
    .map((target, index) => ({ target, index, rank: rank(target) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.target);
}

export interface TypeScriptModuleResolver {
  /** Resolve a module specifier written in `importerRelPath` to a
   *  workspace-relative file path, or null. */
  resolve(importerRelPath: string, specifier: string): string | null;
}

/**
 * Create the bounded TypeScript resolver. `workspaceRelativeFor` maps an
 * absolute candidate path to a normalized workspace-relative path when the
 * file is inside the workspace and known to the index, else null.
 */
export function createTypeScriptModuleResolver(options: {
  workspaceRoot: string;
  workspaceRelativeFor: (absolutePath: string) => string | null;
  /** Workspace-relative paths of indexed files. Their ancestor directories
   *  are searched for `package.json` files to find workspace packages. */
  knownFiles?: Iterable<string>;
}): TypeScriptModuleResolver {
  const { workspaceRoot, workspaceRelativeFor } = options;
  const configCache = new Map<string, EffectiveTsConfig | null>();
  let workspacePackages: Map<string, WorkspacePackage | null> | null = null;

  /** name → package, or null when two package.json files declare the name. */
  function loadWorkspacePackages(): Map<string, WorkspacePackage | null> {
    if (workspacePackages) return workspacePackages;
    const packages = new Map<string, WorkspacePackage | null>();
    const seenDirs = new Set<string>();
    for (const file of options.knownFiles ?? []) {
      let dir = normalizeRelativePath(path.dirname(file));
      for (;;) {
        if (seenDirs.has(dir)) break;
        seenDirs.add(dir);
        if (!dir.split("/").includes("node_modules")) {
          const manifest = readPackageManifest(path.join(workspaceRoot, dir, "package.json"));
          if (manifest) {
            const pkg = { ...manifest, dirAbs: path.join(workspaceRoot, dir) };
            packages.set(manifest.name, packages.has(manifest.name) ? null : pkg);
          }
        }
        if (dir === "." || dir === "" || dir === "/") break;
        const parent = normalizeRelativePath(path.dirname(dir));
        if (parent === dir) break;
        dir = parent;
      }
    }
    workspacePackages = packages;
    return packages;
  }

  function resolveWorkspacePackage(specifier: string): string | null {
    const parts = specifier.split("/");
    const nameLength = specifier.startsWith("@") ? 2 : 1;
    if (parts.length < nameLength || parts.slice(0, nameLength).some((part) => !part)) return null;
    const name = parts.slice(0, nameLength).join("/");
    const pkg = loadWorkspacePackages().get(name);
    if (!pkg) return null;
    const subpath = parts.slice(nameLength).join("/");
    const exportKey = subpath ? `./${subpath}` : ".";
    if (pkg.exports !== undefined) {
      const targets = exportTargets(pkg.exports, exportKey);
      // `exports` is authoritative when it maps the subpath; an unmapped
      // subpath still falls through to the plain file lookup below, which is
      // what a bundler alias or a source checkout usually serves.
      for (const target of orderTargets(targets)) {
        const hit = probeCandidate(path.resolve(pkg.dirAbs, target));
        if (hit) return hit;
      }
    }
    if (subpath) {
      return (
        probeCandidate(path.resolve(pkg.dirAbs, subpath)) ??
        probeCandidate(path.resolve(pkg.dirAbs, "src", subpath))
      );
    }
    const fields = orderTargets(
      [pkg.source, pkg.module, pkg.main, pkg.types].filter(
        (value): value is string => typeof value === "string",
      ),
    );
    for (const field of fields) {
      const hit = probeCandidate(path.resolve(pkg.dirAbs, field));
      if (hit) return hit;
    }
    return (
      probeCandidate(path.join(pkg.dirAbs, "src", "index")) ??
      probeCandidate(path.join(pkg.dirAbs, "index"))
    );
  }

  function loadEffectiveConfig(configAbsPath: string): EffectiveTsConfig | null {
    const child = readConfigFile(configAbsPath);
    if (!child) return null;
    const childDir = path.dirname(configAbsPath);
    let base: { options: CompilerOptions; dir: string } | null = null;
    // One relative `extends` hop, inside the workspace only; the base's own
    // extends is never followed.
    if (child.extends && child.extends.startsWith(".")) {
      let baseAbs = path.resolve(childDir, child.extends);
      if (!baseAbs.endsWith(".json")) baseAbs += ".json";
      const relToWorkspace = normalizeRelativePath(path.relative(workspaceRoot, baseAbs));
      if (!relToWorkspace.startsWith("..") && fs.existsSync(baseAbs)) {
        const baseOptions = readConfigFile(baseAbs);
        if (baseOptions) base = { options: baseOptions, dir: path.dirname(baseAbs) };
      }
    }

    const effective: EffectiveTsConfig = {};
    const baseUrlSource =
      child.baseUrl !== undefined
        ? { value: child.baseUrl, dir: childDir }
        : base?.options.baseUrl !== undefined
          ? { value: base!.options.baseUrl!, dir: base!.dir }
          : null;
    if (baseUrlSource) effective.baseUrlAbs = path.resolve(baseUrlSource.dir, baseUrlSource.value);
    if (child.paths !== undefined) {
      effective.paths = child.paths;
      effective.pathsOriginAbs = childDir;
    } else if (base?.options.paths !== undefined) {
      effective.paths = base.options.paths;
      effective.pathsOriginAbs = base.dir;
    }
    return effective;
  }

  /** Nearest `tsconfig.json` walking up from the file's directory toward the
   *  workspace root. Every walked directory caches the RESOLVED config (an
   *  ancestor's config applies to all descendants), so a cached null means
   *  "no config found from here to the root", not "no config in this dir". */
  function configForFile(importerRelPath: string): EffectiveTsConfig | null {
    const visited: string[] = [];
    let dir = normalizeRelativePath(path.dirname(importerRelPath));
    for (;;) {
      const cached = configCache.get(dir);
      if (cached !== undefined) {
        for (const visitedDir of visited) configCache.set(visitedDir, cached);
        return cached;
      }
      visited.push(dir);
      const configAbs = path.join(workspaceRoot, dir, "tsconfig.json");
      if (fs.existsSync(configAbs)) {
        // The nearest config wins even when invalid — its aliases are
        // unavailable and no ancestor config is consulted.
        const effective = loadEffectiveConfig(configAbs);
        for (const visitedDir of visited) configCache.set(visitedDir, effective);
        return effective;
      }
      if (dir === "." || dir === "" || dir === "/") break;
      const parent = normalizeRelativePath(path.dirname(dir));
      if (parent === dir) break;
      dir = parent;
    }
    for (const visitedDir of visited) configCache.set(visitedDir, null);
    return null;
  }

  /** Map an absolute candidate (no guaranteed extension) to a workspace file,
   *  probing TS substitution for `.js` stems and index files. */
  function probeCandidate(absCandidate: string): string | null {
    if (absCandidate.endsWith(".js")) {
      const stem = absCandidate.slice(0, -".js".length);
      for (const ext of [".ts", ".tsx", ".d.ts"] as const) {
        const hit = workspaceRelativeFor(stem + ext);
        if (hit) return hit;
      }
      const jsHit = workspaceRelativeFor(absCandidate);
      if (jsHit) return jsHit;
      return workspaceRelativeFor(stem + ".jsx");
    }
    const direct = workspaceRelativeFor(absCandidate);
    if (direct) return direct;
    for (const ext of TS_MODULE_EXTENSIONS) {
      const hit = workspaceRelativeFor(absCandidate + ext);
      if (hit) return hit;
    }
    for (const ext of TS_MODULE_EXTENSIONS) {
      const hit = workspaceRelativeFor(path.join(absCandidate, `index${ext}`));
      if (hit) return hit;
    }
    return null;
  }

  /** Anchor for `paths` targets: the effective baseUrl when set, else the
   *  directory of the config that declared the paths mapping. */
  function pathsBaseDir(config: EffectiveTsConfig): string {
    return config.baseUrlAbs ?? config.pathsOriginAbs ?? workspaceRoot;
  }

  function resolvePaths(specifier: string, config: EffectiveTsConfig): string | null {
    const paths = config.paths;
    if (!paths) return null;
    // Exact keys win over any wildcard — and the winning pattern alone
    // supplies candidates: a failed exact match does not fall back to
    // wildcard keys (TypeScript's single-pattern rule).
    const exact = Object.hasOwn(paths, specifier) ? paths[specifier] : undefined;
    if (exact) {
      for (const target of exact) {
        const hit = probeCandidate(path.resolve(pathsBaseDir(config), target));
        if (hit) return hit;
      }
      return null;
    }
    // Wildcard keys: at most one `*`; the longest literal prefix wins.
    let best: { prefixLength: number; targets: string[]; matchedPart: string } | null = null;
    for (const [key, targets] of Object.entries(paths)) {
      const star = key.indexOf("*");
      if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      if (specifier.length < prefix.length + suffix.length) continue;
      if (best && prefix.length <= best.prefixLength) continue;
      best = {
        prefixLength: prefix.length,
        targets,
        matchedPart: specifier.slice(prefix.length, specifier.length - suffix.length),
      };
    }
    if (best) {
      for (const target of best.targets) {
        const hit = probeCandidate(
          path.resolve(pathsBaseDir(config), target.replace("*", best.matchedPart)),
        );
        if (hit) return hit;
      }
    }
    return null;
  }

  return {
    resolve(importerRelPath: string, specifier: string): string | null {
      const importerDirAbs = path.dirname(path.resolve(workspaceRoot, importerRelPath));
      if (specifier.startsWith(".")) {
        return probeCandidate(path.resolve(importerDirAbs, specifier));
      }
      const config = configForFile(importerRelPath);
      const viaConfig = config
        ? (resolvePaths(specifier, config) ??
          (config.baseUrlAbs ? probeCandidate(path.resolve(config.baseUrlAbs, specifier)) : null))
        : null;
      return viaConfig ?? resolveWorkspacePackage(specifier);
    },
  };
}
