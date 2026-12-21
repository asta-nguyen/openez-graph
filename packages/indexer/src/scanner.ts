import fg from "fast-glob";
import fsAsync from "node:fs/promises";
import path from "node:path";
import { existsSync, readdirSync, writeFileSync } from "node:fs";

// @ts-expect-error — picomatch v4 ships no type declarations
import picomatch from "picomatch";

import type { FileToIndex } from "./types";
import { loadNativeBinding } from "./native-binding";
import {
  createIgnoreMatcher,
  parseIgnoreLines,
  pruneGlobsFromIgnoreFile,
  pruneGlobsFromIgnoreText,
  readOpenezIgnore,
  splitOpenezIgnore,
  type IgnoreRule,
} from "./ignore-rules";
import {
  codeExtensions,
  componentExtensions,
  configExtensions,
  markdownExtensions,
  scriptExtensions,
  styleExtensions,
  templateExtensions,
  textExtensions,
  textFileNames,
} from "./languages";

const DEFAULT_INCLUDE_PATTERNS = [
  ...Array.from(codeExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(componentExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(configExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(markdownExtensions).map((ext) => `**/*${ext}`),
  ...Array.from(styleExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(templateExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(scriptExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(textExtensions.keys()).map((ext) => `**/*${ext}`),
  ...Array.from(textFileNames.keys()).map((name) => `**/${name}`),
];

const ALLOWED_EXTENSIONS = new Set([
  ...codeExtensions.keys(),
  ...componentExtensions.keys(),
  ...configExtensions.keys(),
  ...markdownExtensions,
  ...styleExtensions.keys(),
  ...templateExtensions.keys(),
  ...scriptExtensions.keys(),
  ...textExtensions.keys(),
]);

// Exact file names with no extension, passed to the native scanner beside the
// extensions (an entry without a leading dot is a file name there).
const ALLOWED_FILE_NAMES = [...textFileNames.keys()];

const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  ".openez",
  "target",
]);

// Directories never indexed, on either scan path. Not re-includable with `!`.
const EXCLUDED_DIR_GLOBS = [...EXCLUDED_DIRS].flatMap((dir) => [`**/${dir}`, `**/${dir}/**`]);

// Files skipped by default, in .gitignore syntax and matched case-insensitively. Indexed text can
// be returned to an agent and sent to its model provider, so files that usually hold
// credentials stay out. A `!pattern` line in .openezignore re-includes one.
const DEFAULT_EXCLUDE_LINES = `
pnpm-lock.yaml
package-lock.json
yarn.lock

# Environment files; examples and templates stay searchable
.env
.env.*
*.env
!.env*.example
!.env*.sample
!.env*.template
.envrc

# Keys and certificates
*.pem
*.key
*.p12
*.pfx
*.jks
*.keystore
*.crt
*.cer
*.der
*.gpg
*key*.asc
*private*.asc
*secret*.asc
*.p8
*.ppk
*.jceks
*.bks
*.keytab
*.kdbx
*.ovpn
*.secret
*.secrets

# Credential and auth files
.npmrc
.pypirc
.netrc
_netrc
.pgpass
.htpasswd
.git-credentials
.dockercfg
**/.docker/config.json
.s3cfg
.boto
.my.cnf
.mylogin.cnf
.vault-token
.terraformrc
terraform.rc
.dev.vars
.yarnrc
.yarnrc.yml
sftp-config.json
/auth.json
kubeconfig.{yaml,yml,json}
kubeconfig[-_.]*.{yaml,yml,json}
*[-_.]kubeconfig.{yaml,yml,json}

# App and infrastructure config that often carries passwords
appsettings*.json
**/config/database.yml
**/config/master.key
**/config/credentials*
*.tfvars
*.tfvars.json
*.tfstate
*.tfstate.*
docker-compose*.yml
docker-compose*.yaml
compose.{yml,yaml}
compose.*.{yml,yaml}
local.settings.json
application-*.{yml,yaml,properties}
**/config/application.yml
**/config/initializers/secret_token.rb
vault.{yml,yaml}
wp-config.php
local_settings.py
google-services.json
GoogleService-Info.plist
*firebase-adminsdk*.json

# Config files named like credentials or secrets (secrets.ts and other source stay searchable)
*credentials*.{json,yaml,yml,toml}
*secret*.{json,yaml,yml,toml}
service-account*.json
service_account*.json
serviceaccount*.json
`;

// Extensions of files that are code or prose, never a key or a settings file. `.sql` is left
// out: a key backup such as `id_ed25519.backup.sql` is more likely than SQL named like a key.
const SOURCE_EXTENSIONS = new Set(
  [
    ...[...codeExtensions.keys()].filter((ext) => ext !== ".sql"),
    ...componentExtensions.keys(),
    ...markdownExtensions,
    ...styleExtensions.keys(),
    ...templateExtensions.keys(),
    ...scriptExtensions.keys(),
  ].map((ext) => ext.toLowerCase()),
);

const SECRET_CONFIG_EXTENSIONS = new Set([
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".properties",
  ".xml",
  ".conf",
  ".cfg",
  ".env",
  ".txt",
]);

const SSH_PRIVATE_KEY = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])/i;

/** SSH private keys such as id_rsa or id_ed25519_work; public keys and source files stay. */
function isSshPrivateKey(name: string): boolean {
  if (!SSH_PRIVATE_KEY.test(name)) return false;
  const ext = path.extname(name).toLowerCase();
  return ext !== ".pub" && !SOURCE_EXTENSIONS.has(ext);
}

/**
 * Config files whose name says they hold a password, token, credential, secret or key, such as
 * db-password.yaml, apiToken.json or gcp-key.json. "token" and "key" must be the last word of
 * the name (or "apikey", "api_key", "api-key" anywhere), so tokenizer.json, tokens.json, semantic_token_rules.json,
 * keymap.json, keys.json and key-bindings.json stay searchable.
 */
function isSecretNamedConfig(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  if (!SECRET_CONFIG_EXTENSIONS.has(ext)) return false;
  const stem = name.slice(0, name.length - ext.length);
  const lower = stem.toLowerCase();
  if (/password|passwd|credential|secret|private[_-]?key/.test(lower)) return true;
  const words = stem.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  if (/(?:^|[^a-z0-9])token$/.test(words)) return true;
  if (/api[_ -]?key/.test(words)) return true;
  return /(?:^|[^a-z0-9])key$/.test(words);
}

function basenameRule(test: (name: string) => boolean): IgnoreRule {
  return {
    negate: false,
    dirOnly: false,
    base: "",
    test: (relativePath) => test(relativePath.slice(relativePath.lastIndexOf("/") + 1)),
  };
}

const DEFAULT_EXCLUDE_RULES: IgnoreRule[] = [
  ...parseIgnoreLines(DEFAULT_EXCLUDE_LINES, "", { nocase: true }),
  basenameRule(isSshPrivateKey),
  basenameRule(isSecretNamedConfig),
];

// Written by `openez init` / `openez setup` when a project has no .openezignore yet. Only
// patterns the scanner does not already skip (DEFAULT_EXCLUDE_LINES, .gitignore, hidden dirs).
const DEFAULT_OPENEZIGNORE = `# Paths OpenEZ should not index. Same syntax as .gitignore; edit freely.
# Already skipped without listing: .gitignore matches, hidden directories,
# node_modules, dist, build, coverage, target, lock files, and common secret
# files (.env, keys, credentials). Re-include one with a ! line, e.g.
# !docker-compose.yml
# Keep files indexed but rank them lower in results with a ~ line, e.g.
# ~tests/fixtures/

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
      .some((segment) => EXCLUDED_DIRS.has(segment));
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

function splitPatterns(value: string | undefined): string[] {
  return value
    ? value
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
}

export async function scanWorkspaceFiles(input: {
  rootPath: string;
  include?: string;
  exclude?: string;
}): Promise<FileToIndex[]> {
  const rootPath = path.resolve(input.rootPath);
  // .gitignore files (root and nested) and the defaults plus .openezignore, see
  // createIgnoreMatcher. Applied the same way to both scan paths.
  // `~` lines rank a path lower at query time and do not skip it.
  const openezIgnore = splitOpenezIgnore(readOpenezIgnore(rootPath)).ignore;
  const isIgnoredByRules = createIgnoreMatcher({
    rootPath,
    defaults: DEFAULT_EXCLUDE_RULES,
    openez: parseIgnoreLines(openezIgnore),
  });
  // Workspace exclude globs (picomatch) and the always-skipped directories.
  const userExcludes = splitPatterns(input.exclude);
  const hardExcludes = [...EXCLUDED_DIR_GLOBS, ...userExcludes];
  // `**/dir` and `**/dir/**` for each always-skipped directory match exactly the paths with a
  // segment named dir, so a segment lookup replaces those globs on every path.
  const isUserExcluded = userExcludes.length > 0 ? picomatch(userExcludes, { dot: true }) : null;
  const isHardExcluded = (relativePath: string) =>
    relativePath.split("/").some((segment) => EXCLUDED_DIRS.has(segment)) ||
    (isUserExcluded !== null && isUserExcluded(relativePath));
  const isIgnored = (relativePath: string) =>
    isHardExcluded(relativePath) || isIgnoredByRules(relativePath);

  const includePatterns = input.include ? splitPatterns(input.include) : DEFAULT_INCLUDE_PATTERNS;

  // Native Rust scanner (rayon parallel walk) — fast path for default includes. Its walker
  // already skips hidden paths and, inside a Git repository, .gitignore matches.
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
        }> = nativeBinding.scanWorkspaceFast(rootPath, [
          ...ALLOWED_EXTENSIONS,
          ...ALLOWED_FILE_NAMES,
        ]);
        if (rawFiles && rawFiles.length > 0) {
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

  // fast-glob only prunes directories that can never come back; every entry is then checked
  // against the full rules, including nested .gitignore files.
  const entries = await fg(includePatterns, {
    cwd: rootPath,
    ignore: [
      ...hardExcludes,
      ...pruneGlobsFromIgnoreFile(path.join(rootPath, ".gitignore")),
      ...pruneGlobsFromIgnoreText(openezIgnore),
    ],
    onlyFiles: true,
    absolute: true,
    followSymbolicLinks: false,
    dot: false,
  });

  const kept = entries
    .map((absolutePath) => ({
      absolutePath,
      // Stored paths always use "/", as the native scanner returns them, so Windows
      // indexes match ignore patterns and paths written on other systems.
      relativePath: path.relative(rootPath, absolutePath).split(path.sep).join("/"),
    }))
    .filter((entry) => !isIgnored(entry.relativePath));

  const results = await Promise.all(
    kept.map(async (entry) => {
      const stat = await fsAsync.stat(entry.absolutePath);
      return {
        ...entry,
        sizeBytes: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
      } satisfies FileToIndex;
    }),
  );

  return results.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}
