import fg from "fast-glob";
import fsAsync from "node:fs/promises";
import path from "node:path";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

// @ts-expect-error — picomatch v4 ships no type declarations
import picomatch from "picomatch";

import type { FileToIndex } from "./types";
import { loadNativeBinding } from "./native-binding";
import {
  codeExtensions,
  configExtensions,
  markdownExtensions,
  scriptExtensions,
  styleExtensions,
  templateExtensions,
} from "./languages";

const DEFAULT_INCLUDE_PATTERNS = [
  ...Array.from(codeExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(configExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(markdownExtensions).map((ext) => `**/*${ext}`),
  ...Array.from(styleExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(templateExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(scriptExtensions.keys()).map((ext) => `**/*${ext}`),
];

const ALLOWED_EXTENSIONS = new Set([
  ...codeExtensions.keys(),
  ...configExtensions.keys(),
  ...markdownExtensions,
  ...styleExtensions.keys(),
  ...templateExtensions.keys(),
  ...scriptExtensions.keys(),
]);

const DEFAULT_EXCLUDE_PATTERNS = [
  "**/node_modules",
  "**/node_modules/**",
  "**/.git",
  "**/.git/**",
  "**/.next",
  "**/.next/**",
  "**/dist",
  "**/dist/**",
  "**/build",
  "**/build/**",
  "**/coverage",
  "**/coverage/**",
  "**/.turbo",
  "**/.turbo/**",
  "**/.openez",
  "**/.openez/**",
  "**/target",
  "**/target/**",
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/yarn.lock",
  // Secrets: indexed text can be returned to an agent and sent to its model provider. Only
  // config extensions, so source files such as secrets.ts stay searchable.
  "**/*credentials*.{json,yaml,yml,toml}",
  "**/*secret*.{json,yaml,yml,toml}",
  "**/service-account*.json",
];

// Written by `openez init` / `openez setup` when a project has no .openezignore yet. Only
// patterns the scanner does not already skip (DEFAULT_EXCLUDE_PATTERNS, .gitignore, hidden dirs).
const DEFAULT_OPENEZIGNORE = `# Paths OpenEZ should not index. Same syntax as .gitignore; edit freely.
# Already skipped without listing: .gitignore matches, hidden directories,
# node_modules, dist, build, coverage, target, and lock files.

# Vendored dependencies
vendor/
venv/
Pods/
bower_components/

# Build output and generated code
out/
obj/
*.min.js
*.min.css
*.pb.go
*_pb2.py
*.generated.*

# Test snapshots
__snapshots__/

# Archived agent plans describe superseded designs
docs/agent-devkit/changes/archive/
`;

// Common ISO 639-1 codes used for documentation translations.
const LANGUAGE_CODES = new Set(
  (
    "ar az bg bn ca cs da de el en eo es et fa fi fr he hi hr hu hy id it ja ka kk ko lt lv " +
    "ms nb nl no pl pt ro ru sk sl sq sr sv ta th tr uk ur uz vi zh"
  ).split(" "),
);
const DOCS_DIR_NAMES = ["docs", "doc", "documentation"];

export interface TranslatedDocs {
  /** Docs folder, relative to the root, such as "docs". */
  docsDir: string;
  /** Translation folders next to `<docsDir>/en`, relative to the root, such as "docs/es/". */
  translations: string[];
}

function languageBase(name: string): string | null {
  const match = /^([a-z]{2})(?:[-_][a-z0-9]{2,8})*$/i.exec(name);
  if (!match) return null;
  const base = match[1]!.toLowerCase();
  return LANGUAGE_CODES.has(base) ? base : null;
}

/**
 * Finds a multi-language docs tree, such as mkdocs' docs/en next to docs/es and docs/fr.
 * Needs an English folder and at least two other language folders, so a lone docs/de or an
 * unrelated folder name is not taken for translations.
 */
export function detectTranslatedDocs(rootPath: string): TranslatedDocs | null {
  for (const docsDir of DOCS_DIR_NAMES) {
    const dirPath = path.join(rootPath, docsDir);
    if (!existsSync(dirPath)) continue;
    let names: string[];
    try {
      names = readdirSync(dirPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    if (!names.includes("en")) continue;
    const translations = names
      .filter((name) => name !== "en" && languageBase(name) !== null)
      .sort()
      .map((name) => `${docsDir}/${name}/`);
    if (translations.length >= 2) return { docsDir, translations };
  }
  return null;
}

function translatedDocsSection(found: TranslatedDocs): string {
  return [
    "",
    `# Translated docs: ${found.docsDir}/ has ${found.translations.length} translations next to ${found.docsDir}/en/.`,
    "# They repeat the English pages and crowd search results. Uncomment to index English only.",
    ...found.translations.map((entry) => `# ${entry}`),
    "",
  ].join("\n");
}

const WATCH_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  ".openez",
]);

/**
 * `ignored` predicate for watching `rootPath` with chokidar 4, which no longer expands globs.
 * Ignores those directories themselves and everything under them, judged relative to the root
 * so a root that itself sits inside e.g. `build/` is still watched.
 */
export function createWatchIgnore(rootPath: string): (filePath: string) => boolean {
  return (filePath) =>
    path
      .relative(rootPath, filePath)
      .split(/[\\/]/)
      .some((segment) => WATCH_IGNORED_DIRS.has(segment));
}

/** Creates `<root>/.openezignore` with common patterns; returns false when one already exists. */
export function ensureOpenezIgnore(rootPath: string): boolean {
  const filePath = path.join(rootPath, ".openezignore");
  if (existsSync(filePath)) return false;
  const found = detectTranslatedDocs(rootPath);
  const content = found
    ? DEFAULT_OPENEZIGNORE + translatedDocsSection(found)
    : DEFAULT_OPENEZIGNORE;
  writeFileSync(filePath, content, { flag: "wx" });
  return true;
}

// .gitignore-style file at the workspace root: `.gitignore`, or `.openezignore` for paths that
// stay in Git but should not be indexed (agent plans, archives, generated docs).
function loadIgnoreFile(rootPath: string, fileName: string): string[] {
  const gitignorePath = path.join(rootPath, fileName);
  if (!existsSync(gitignorePath)) return [];

  try {
    const content = readFileSync(gitignorePath, "utf8");
    if (!content) return [];

    return (
      content
        .split("\n")
        .map((line) => line.trim())
        // ponytail: re-include (`!pattern`) lines are dropped, not honored: as a picomatch pattern
        // a leading `!` matches every other path and ignored the whole workspace. Honor them if a
        // project needs to re-include something its own ignore file excludes.
        .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"))
        .flatMap((pattern) => {
          const hasSlash = pattern.replace(/\/$/, "").includes("/");
          const clean = pattern.replace(/^\//, "").replace(/\/$/, "");
          if (hasSlash) {
            return [clean, `${clean}/**`];
          }
          return [clean, `${clean}/**`, `**/${clean}`, `**/${clean}/**`];
        })
    );
  } catch {
    return [];
  }
}

function baseName(filePath: string): string {
  return path.basename(filePath);
}

export async function scanWorkspaceFiles(input: {
  rootPath: string;
  include?: string;
  exclude?: string;
}): Promise<FileToIndex[]> {
  const rootPath = path.resolve(input.rootPath);
  const gitignorePatterns = [
    ...loadIgnoreFile(rootPath, ".gitignore"),
    ...loadIgnoreFile(rootPath, ".openezignore"),
  ];

  const ignorePatterns = [
    ...DEFAULT_EXCLUDE_PATTERNS,
    ...gitignorePatterns,
    ...(input.exclude
      ? input.exclude
          .split("\n")
          .filter(Boolean)
          .map((p) => p.trim())
      : []),
  ];

  const includePatterns = input.include
    ? input.include
        .split("\n")
        .filter(Boolean)
        .map((p) => p.trim())
    : DEFAULT_INCLUDE_PATTERNS;

  // Native Rust scanner (rayon parallel walk) — fast path for default includes
  if (!input.include) {
    try {
      const nativeBinding = loadNativeBinding() as {
        scanWorkspaceFast?: (
          rootPath: string,
          allowedExtensions: string[],
        ) => Array<{
          absolutePath: string;
          relativePath: string;
          sizeBytes: number;
          mtimeMs: number;
        }>;
      } | null;
      if (nativeBinding && typeof nativeBinding.scanWorkspaceFast === "function") {
        const rawFiles: Array<{
          absolutePath: string;
          relativePath: string;
          sizeBytes: number;
          mtimeMs: number;
        }> = nativeBinding.scanWorkspaceFast(rootPath, [...ALLOWED_EXTENSIONS]);
        if (rawFiles && rawFiles.length > 0) {
          const isIgnored = picomatch(ignorePatterns, { dot: true });
          const results: FileToIndex[] = [];
          for (const f of rawFiles) {
            if (!isIgnored(f.relativePath)) {
              results.push({
                absolutePath: f.absolutePath,
                relativePath: f.relativePath,
                sizeBytes: Number(f.sizeBytes),
                mtimeMs: Number(f.mtimeMs),
              });
            }
          }
          return results.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
        }
      }
    } catch {
      /* fallback to fast-glob */
    }
  }

  const entries = await fg(includePatterns, {
    cwd: rootPath,
    ignore: ignorePatterns,
    onlyFiles: true,
    absolute: true,
    followSymbolicLinks: false,
    dot: false,
  });

  const results = await Promise.all(
    entries.map(async (absolutePath) => {
      const stat = await fsAsync.stat(absolutePath);
      return {
        absolutePath,
        // Stored paths always use "/", as the native scanner returns them, so Windows
        // indexes match ignore patterns and paths written on other systems.
        relativePath: path.relative(rootPath, absolutePath).split(path.sep).join("/"),
        sizeBytes: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
      } satisfies FileToIndex;
    }),
  );

  return results.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}
