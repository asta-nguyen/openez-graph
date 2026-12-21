import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import {
  getDefaultSettings,
  getOpenezVersion,
  INDEX_VERSION_META_KEY,
  isStandaloneExecutable,
} from "@openez-graph/config";
import {
  DEFAULT_SERIAL_PARSE_BYTES,
  fastTokenCounter,
  resolveFileSizeLimits,
  resolveSerialParseBytes,
  type FileSizeLimits,
  type TokenCounter,
} from "@openez-graph/core";
import {
  createRegistryRepository,
  createWorkspaceRepository,
  publicSymbolKind,
  writeLocalWorkspaceConfig,
} from "@openez-graph/db";
import type { RegistryWorkspace, WorkspaceRepository } from "@openez-graph/db";

import { hashContent } from "./hash";
import { isNativeDisabled, loadNativeBinding, resetNativeBindingCache } from "./native-binding";
import {
  COMPONENT_LANGUAGES,
  createSymbolChunks,
  inferDocumentKind,
  makeFallbackChunks,
  type ExtractedSymbol,
} from "./languages";
import { parseDocument } from "./parsers";
import type { ExportBinding, ImportBinding } from "./parsers/types";
import { createTypeScriptModuleResolver } from "./typescript-resolver";
import { elementSelectors } from "./parsers/angular-template";
import { createGoResolver, isGoVendorPath, type GoResolver } from "./go-resolver";
import { addRustMacroCalls, markRustCallShadowing } from "./languages";
import { createRustResolver, type RustResolver } from "./rust-resolver";
import { createCppResolver, type CppResolver } from "./cpp-resolver";
import { createCSharpResolver, type CSharpResolver } from "./csharp-resolver";
import {
  createPythonModuleResolver,
  createPythonResolver,
  attachPythonBases,
  extractPythonBindings,
  markPythonCallShadowing,
  type PythonModuleResolver,
  type PythonResolver,
} from "./python-resolver";
import { createRubyImportResolver, createRubyResolver, type RubyResolver } from "./ruby-resolver";
import { createUniqueResolver, UNIQUE_RESOLVER_LANGUAGES } from "./unique-resolver";
import { createJavaResolver, type JavaResolver } from "./java-resolver";
import { buildRouteGraph } from "./route-graph";
import { scanWorkspaceFiles } from "./scanner";
import type { IndexedChunk, IndexWorkspaceSummary } from "./types";

const RESOLVABLE_SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".md",
  ".mdx",
  ".py",
  ".rb",
] as const;

// Parser version tags stored alongside cached parse results in
// `parsed_documents`. Bump these when parser logic changes so stale cache
// entries are invalidated on the next index/graph build.
const SELF_RECEIVERS = new Set(["self", "this", "Self", "cls", "static"]);
// Languages where a bare `name()` inside a method calls that method on the
// implicit receiver.
const IMPLICIT_RECEIVER_LANGUAGES = new Set([
  "java",
  "csharp",
  "cpp",
  "ruby",
  "kotlin",
  "swift",
  "dart",
]);

/**
 * Whether a call's text names its own caller: `walk()` inside `walk`,
 * `self.size()` / `this.run()` / `Self::mk()` inside the method of that name,
 * or a callee the parser already qualified to the caller's own name.
 */
export function isSyntacticSelfCall(
  callerName: string,
  calleeName: string,
  language = "",
): boolean {
  if (!callerName || !calleeName) return false;
  const normalize = (name: string) => name.replaceAll("::", ".").replaceAll(".static.", ".");
  const caller = normalize(callerName);
  const callee = normalize(calleeName);
  if (caller === callee) return true;
  const callerMember = caller.slice(caller.lastIndexOf(".") + 1);
  const separator = callee.lastIndexOf(".");
  if (separator <= 0) {
    return IMPLICIT_RECEIVER_LANGUAGES.has(language) && callee === callerMember;
  }
  const receiver = callee.slice(0, separator);
  const member = callee.slice(separator + 1);
  return SELF_RECEIVERS.has(receiver) && member === callerMember && caller.includes(".");
}

const PARSER_VERSION_OXC = "oxc-v13";
const PARSER_VERSION_NATIVE = "native-v14";
const PARSER_VERSION_FALLBACK = "fallback-v15";
/** Dart `export 'src/client.dart' show Client;` → the exported library. */
const DART_EXPORT_DIRECTIVE = /^\s*export\s+['"]([^'"]+)['"]/gm;
/** Bumped when building the graph from parsed files changes (graph-v2: each
 *  overload's node points at its own chunk; graph-v6: route nodes linked to
 *  their handlers; graph-v7: Flask, Django and Hono routes; graph-v8: Django REST
 *  framework router routes), so existing
 *  indexes rebuild the graph once without re-parsing anything. */
const GRAPH_BUILD_VERSION = "graph-v8";
/** Bumped when the parsers change what they read from Vue, Svelte and Astro
 *  files or from Vue component options. An index made before re-parses, once
 *  and even when unchanged, every component file (1.10.0 and earlier kept
 *  them as plain text) and every TS/JS file that looks like Vue options
 *  (component-v2: Options API members became symbols). */
const COMPONENT_PARSER_VERSION = "component-v2";
/** A TS/JS file that may hold Vue Options API component options. */
const VUE_OPTIONS_HINT =
  /\bdefineComponent\s*\(|\bVue\.extend\s*\(|\b(?:methods|computed|watch)\s*:/;
const GRAPH_PARSER_VERSIONS = `${PARSER_VERSION_OXC}|${PARSER_VERSION_NATIVE}|${PARSER_VERSION_FALLBACK}|${GRAPH_BUILD_VERSION}`;

/** C++ headers reject the full native parse on any syntax error. */
function nativeBatchLanguage(language: string, relativePath: string): string {
  return language === "cpp" && relativePath.endsWith(".h") ? "cpp-header" : language;
}

/** OXC-family languages that share binding extraction, module-aware call
 *  resolution, and lifted graph caps. JS/JSX callers keep the JS-only target
 *  policy; TS/TSX callers may reach any OXC-family module. */
const OXC_GRAPH_LANGUAGES = new Set([
  "javascript",
  "jsx",
  "typescript",
  "tsx",
  ...COMPONENT_LANGUAGES,
]);
const JS_GRAPH_LANGUAGES = new Set(["javascript", "jsx"]);
/** Targets a JS/JSX caller may reach: JavaScript modules and Vue, Svelte and
 *  Astro components, whose scripts JavaScript code imports directly. */
const JS_TARGET_LANGUAGES = new Set([...JS_GRAPH_LANGUAGES, ...COMPONENT_LANGUAGES]);
/** Languages whose parsers record parameter ranges, argument counts and call
 *  lines: calls pick overloads by argument count and their own caller
 *  occurrence by line (see overload-arity.ts). */
const OVERLOAD_LANGUAGES = new Set(["java", "csharp", "cpp"]);

/**
 * Method names of JavaScript built-ins (Array, Map, Set, String, Promise,
 * Object, Date, DOM, EventEmitter, streams) and other names too generic to
 * name one workspace method from a call alone. An instance call to one of
 * these is never linked by name.
 */
const COMMON_METHOD_NAMES = new Set(
  (
    "add addEventListener all apply at bind call catch clear clone close concat connect constructor " +
    "create delete destroy dispatch dispatchEvent emit end entries every execute fill filter finally " +
    "find findIndex findLast findLastIndex flat flatMap focus forEach from get getAttribute getItem has " +
    "includes indexOf init insert join keys lastIndexOf load log map match next normalize off on once " +
    "open parse pipe pop push query read reduce reduceRight remove removeEventListener render replace " +
    "replaceAll reset resolve reverse run save search send set setAttribute setItem shift slice some " +
    "sort splice split start startsWith endsWith stop subscribe substring test then toJSON toLowerCase " +
    "toString toUpperCase trim unshift unsubscribe update valueOf values write " +
    "append appendChild prepend removeChild replaceChild insertBefore blur click scrollTo " +
    "scrollIntoView postMessage abort play pause observe disconnect"
  ).split(" "),
);

/** Receiver names that hold browser or runtime objects, never workspace class instances. */
const PLATFORM_RECEIVERS = new Set(
  (
    "ctx context canvas document window globalThis navigator console Math JSON Object Array " +
    "Promise Reflect Number String Date localStorage sessionStorage location history performance " +
    "crypto process Buffer body head documentElement style classList dataset"
  ).split(" "),
);
const TS_GRAPH_LANGUAGES = new Set(["typescript", "tsx"]);
const INDEX_LEASE_DURATION_MS = 60_000;
const INDEX_HEARTBEAT_INTERVAL_MS = 15_000;

function indexLeaseExpiry(): string {
  return new Date(Date.now() + INDEX_LEASE_DURATION_MS).toISOString();
}

/**
 * Native tree-sitter parser surface used by the indexer. The native extension
 * is optional (platform-specific .node binary); when unavailable the indexer
 * falls back to the WASM/regex parsers and tags cache rows
 * `PARSER_VERSION_FALLBACK`.
 */
export interface NativeParser {
  readonly id: "native-v9";
  parseCodeBatch(items: Array<{ language: string; content: string }>): Array<{
    symbols: Array<{
      name: string;
      symbolType: string;
      exported: boolean;
      startLine: number;
      endLine: number;
      receiver?: string;
      /** Java, C# and C++ callables: parameters a call must / may pass (-1 = any). */
      paramMin?: number;
      paramMax?: number;
    }>;
    importPaths: string[];
    calledIdentifiers: string[];
    callExpressions: Array<{
      callerName: string;
      calleeName: string;
      argCount?: number;
      line?: number;
    }>;
  } | null>;
}

let _nativeParser: NativeParser | null | undefined;

/**
 * Resolve the native tree-sitter parser once and cache the result. Returns
 * `null` when the platform-specific native extension is unavailable — callers
 * then fall back to the registry parsers and tag cached rows `PARSER_VERSION_FALLBACK`.
 * The resolved capability also drives parsed_documents cache validation: a
 * cache row is only reused when its `parser_version` matches the parser that
 * the current capability would use (`PARSER_VERSION_NATIVE` vs `PARSER_VERSION_FALLBACK`).
 */
export function resolveNativeParser(): NativeParser | null {
  if (isNativeDisabled()) return null;
  if (_nativeParser !== undefined) return _nativeParser;
  _nativeParser = loadNativeBinding() as NativeParser | null;
  return _nativeParser;
}

/**
 * Reset the cached native parser resolution. Exposed for tests that need to
 * simulate the native extension being unavailable.
 */
export function resetNativeParserCache(): void {
  _nativeParser = undefined;
  resetNativeBindingCache();
}

/**
 * Map a parser name (returned by `parseDocument`/`parseTaskBatch`) to the
 * version tag stored in `parsed_documents.parser_version`. Native
 * tree-sitter results use `native-v14`, the fallback parser uses
 * `fallback-v15`, and every other parser (oxc, markdown, config, regex)
 * is grouped under `oxc-v9` since they share the same chunking/call-
 * extraction contract. Non-native tree-sitter/regex fallbacks for
 * Python/Go/Rust/Ruby/C++/C#/Java use `fallback-v15` so cache validation matches
 * the expected version when the native extension is unavailable.
 */
function parserVersionFor(parserName: string): string {
  if (parserName === "tree-sitter-native") return PARSER_VERSION_NATIVE;
  if (parserName === "fallback" || parserName === "tree-sitter" || parserName === "regex")
    return PARSER_VERSION_FALLBACK;
  return PARSER_VERSION_OXC;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export function createWorkspaceFileResolver(
  workspaceRoot: string,
  files: Array<{ relativePath: string; absolutePath: string }>,
) {
  const knownRelativePaths = new Set(files.map((file) => normalizeRelativePath(file.relativePath)));
  const absoluteToRelative = new Map(
    files.map((file) => [
      path.resolve(file.absolutePath),
      normalizeRelativePath(file.relativePath),
    ]),
  );

  function toWorkspaceRelative(candidateAbsolutePath: string): string | null {
    const resolvedAbsolute = path.resolve(candidateAbsolutePath);
    const mapped = absoluteToRelative.get(resolvedAbsolute);
    if (mapped) return mapped;

    const relativeToWorkspace = normalizeRelativePath(
      path.relative(workspaceRoot, resolvedAbsolute),
    );
    if (relativeToWorkspace.startsWith("../")) return null;

    return knownRelativePaths.has(relativeToWorkspace) ? relativeToWorkspace : null;
  }

  function resolveRelativeImport(importerRelativePath: string, importPath: string): string | null {
    const importerDirectory = path.dirname(path.resolve(workspaceRoot, importerRelativePath));
    const baseCandidate = path.resolve(importerDirectory, importPath);
    const directMatch = toWorkspaceRelative(baseCandidate);
    if (directMatch) return directMatch;

    for (const extension of RESOLVABLE_SOURCE_EXTENSIONS) {
      const withExtension = toWorkspaceRelative(`${baseCandidate}${extension}`);
      if (withExtension) return withExtension;
    }

    for (const extension of RESOLVABLE_SOURCE_EXTENSIONS) {
      const asIndexFile = toWorkspaceRelative(path.join(baseCandidate, `index${extension}`));
      if (asIndexFile) return asIndexFile;
    }

    return null;
  }

  // Python module resolution shares the resolver used by graph call edges:
  // absolute and dot-relative paths resolve through the importer's source
  // roots (workspace root + non-package ancestors), nearest root wins,
  // `a.py` + `a/__init__.py` collisions are ambiguous, and unresolvable or
  // external specifiers return null. See python-resolver.ts.
  let pythonModuleResolver: PythonModuleResolver | null = null;
  let rubyImportResolver: ReturnType<typeof createRubyImportResolver> | null = null;

  return {
    workspaceRelativeFor: toWorkspaceRelative,
    resolveImport(
      importerRelativePath: string,
      importPath: string,
      language?: string,
    ): string | null {
      if (language === "python") {
        pythonModuleResolver ??= createPythonModuleResolver(
          [...knownRelativePaths].filter((p) => p.endsWith(".py")),
        );
        return pythonModuleResolver.resolveModule(
          normalizeRelativePath(importerRelativePath),
          importPath,
        );
      }

      if (language === "ruby") {
        // require_relative resolves literal paths to .rb files only — a
        // same-stem .md or other extension never captures the edge.
        rubyImportResolver ??= createRubyImportResolver({
          workspaceRoot,
          workspaceRelativeFor: toWorkspaceRelative,
        });
        return rubyImportResolver.resolveImport(importerRelativePath, importPath);
      }

      if (language === "cpp") return null; // C++ includes resolve in the TU-aware resolver.

      // Dart `package:shop/util/money.dart` names `lib/util/money.dart` of package `shop`:
      // the unique workspace file at that path, preferring one under a `shop/` directory.
      if (language === "dart" && importPath.startsWith("package:")) {
        const [packageName, ...rest] = importPath.slice("package:".length).split("/");
        if (!packageName || rest.length === 0) return null;
        const libPath = `lib/${rest.join("/")}`;
        const matches = [...knownRelativePaths].filter(
          (p) => p === libPath || p.endsWith(`/${libPath}`),
        );
        if (matches.length === 1) return matches[0];
        const inPackage = matches.filter(
          (p) => p === `${packageName}/${libPath}` || p.endsWith(`/${packageName}/${libPath}`),
        );
        return inPackage.length === 1 ? inPackage[0] : null;
      }

      if (importPath.startsWith(".")) {
        return resolveRelativeImport(importerRelativePath, importPath);
      }

      // Zig `@import("math.zig")`, C `#include "util.h"`, PHP `require "lib/db.php"` and
      // Dart `import "src/a.dart"` name a file relative to the importer.
      if (
        language &&
        UNIQUE_RESOLVER_LANGUAGES.has(language) &&
        /\.[A-Za-z]+$/.test(importPath) &&
        !importPath.includes(":") &&
        !path.isAbsolute(importPath)
      ) {
        return resolveRelativeImport(importerRelativePath, `./${importPath}`);
      }

      return null;
    },
  };
}

async function resetDocumentArtifacts(repo: WorkspaceRepository, documentId: string) {
  const chunks = await repo.getChunksByDocument(documentId);
  const chunkIds = chunks.map((c) => c.id);

  if (chunkIds.length > 0) {
    await repo.deleteEmbeddingsByChunkIds(chunkIds);
  }

  await repo.deleteGraphNodesByRefId(documentId);
  await repo.deleteChunksByDocument(documentId);
}

/**
 * Reset artifacts for a file that changed content, preserving stable graph node identities.
 * - Deletes old chunk nodes and chunk rows (content-dependent)
 * - Deletes outgoing edges from the file node (contains, defines, imports, mentions, calls)
 * - Deletes outgoing edges from the file's symbol nodes (represented_by, calls)
 * - Preserves the file node and symbol nodes (identity = path / filePath+name)
 * Caller must reconcile symbol nodes after re-parsing.
 */
async function resetChangedFileArtifacts(
  repo: WorkspaceRepository,
  documentId: string,
  relativePath: string,
): Promise<Map<string, string>> {
  const chunks = await repo.getChunksByDocument(documentId);
  const chunkIds = chunks.map((c) => c.id);

  if (chunkIds.length > 0) {
    await repo.deleteEmbeddingsByChunkIds(chunkIds);
  }

  // Delete old chunk graph nodes only (preserve symbol nodes)
  repo.deleteChunkNodesByChunkIds(chunkIds);

  // Find file node and delete its outgoing edges (will be rebuilt)
  const fileNode = await repo.findFileNode(relativePath);
  if (fileNode) {
    repo.deleteOutgoingEdges(fileNode.id, ["contains", "defines", "imports", "mentions", "calls"]);
  }

  // Get existing symbol nodes for this file, delete their outgoing edges (will be rebuilt)
  const symbolNodes = await repo.getSymbolNodesByFilePath(relativePath);
  const existingSymbolNodes = new Map<string, string>();
  for (const sym of symbolNodes) {
    repo.deleteOutgoingEdges(sym.id, ["represented_by", "calls", "extends", "implements"]);
    existingSymbolNodes.set(sym.label, sym.id);
  }

  await repo.deleteChunksByDocument(documentId);

  return existingSymbolNodes;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (
    let index = text.indexOf("\n", from);
    index >= 0 && index < to;
    index = text.indexOf("\n", index + 1)
  ) {
    count += 1;
  }
  return count;
}

export function boundChunks(
  chunks: IndexedChunk[],
  targetTokens: number,
  overlapTokens: number,
  counter: TokenCounter = fastTokenCounter,
): IndexedChunk[] {
  return chunks.flatMap((chunk) => {
    const parts = counter.split(chunk.content, targetTokens, overlapTokens);
    if (parts.length <= 1) return chunk;

    // Each part gets the lines it actually covers, so a snippet's line
    // numbers stay right; the whole symbol's range is kept separately.
    const baseLine =
      typeof chunk.metadata?.startLine === "number" ? chunk.metadata.startLine : null;
    let searchFrom = 0;
    return parts.map((content, splitIndex) => {
      const metadata: Record<string, unknown> = {
        ...chunk.metadata,
        splitIndex,
        splitCount: parts.length,
      };
      const offset = baseLine === null ? -1 : chunk.content.indexOf(content, searchFrom);
      if (baseLine !== null && offset >= 0) {
        searchFrom = offset + 1;
        const startLine = baseLine + countNewlines(chunk.content, 0, offset);
        metadata.symbolStartLine = chunk.metadata.startLine;
        metadata.symbolEndLine = chunk.metadata.endLine;
        metadata.startLine = startLine;
        metadata.endLine = startLine + countNewlines(content, 0, content.length);
      }
      return {
        ...chunk,
        content,
        tokenCount: counter.count(content),
        contentHash: hashContent(content),
        metadata,
      };
    });
  });
}

export async function chunkDocument(input: {
  relativePath: string;
  absolutePath: string;
  content: string;
  targetTokens: number;
  overlapTokens: number;
  counter?: TokenCounter;
}) {
  const parsed = await parseDocument(input);
  return {
    kind: parsed.kind,
    language: parsed.language,
    parser: parsed.parser,
    chunks: parsed.chunks,
    importPaths: parsed.importPaths,
    wikilinks: parsed.wikilinks,
    definedSymbols: parsed.definedSymbols,
    calledIdentifiers: parsed.calledIdentifiers,
    callExpressions: parsed.callExpressions,
    importBindings: parsed.importBindings,
    exportBindings: parsed.exportBindings,
  };
}

/**
 * Serialize the cached `imports` payload for `parsed_documents`. Rows with
 * JavaScript module-binding metadata store an object
 * `{v:1, paths, importBindings, exportBindings}`; everything else keeps the
 * legacy plain string-array shape so non-oxc rows stay unchanged.
 */
function serializeCachedImports(
  paths: string[],
  importBindings?: ImportBinding[],
  exportBindings?: ExportBinding[],
): string {
  if (!importBindings?.length && !exportBindings?.length) {
    return JSON.stringify(paths ?? []);
  }
  return JSON.stringify({
    v: 1,
    paths: paths ?? [],
    importBindings: importBindings ?? [],
    exportBindings: exportBindings ?? [],
  });
}

/** Inverse of serializeCachedImports — accepts both the legacy string-array
 *  shape and the extended object payload. */
function parseCachedImports(raw: string | null): {
  paths: string[];
  importBindings: ImportBinding[];
  exportBindings: ExportBinding[];
} {
  if (!raw) return { paths: [], importBindings: [], exportBindings: [] };
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return { paths: parsed, importBindings: [], exportBindings: [] };
    }
    return {
      paths: Array.isArray(parsed.paths) ? parsed.paths : [],
      importBindings: Array.isArray(parsed.importBindings) ? parsed.importBindings : [],
      exportBindings: Array.isArray(parsed.exportBindings) ? parsed.exportBindings : [],
    };
  } catch {
    return { paths: [], importBindings: [], exportBindings: [] };
  }
}

/** The part of a parse task a worker needs; `counter` is not cloneable. */
export interface ParseWorkerTask {
  id: string;
  content: string;
  relativePath: string;
  absolutePath: string;
  targetTokens: number;
  overlapTokens: number;
  /**
   * Set for a file above `serialParseBytes`: the worker frees the file's AST garbage before it
   * replies, so the next large file starts on a worker heap that is back to its normal size.
   */
  large?: boolean;
}

export interface ParseTask extends ParseWorkerTask {
  sizeBytes: number;
  mtimeMs: number;
  counter: TokenCounter;
}

type ParseResult = Awaited<ReturnType<typeof chunkDocument>>;

/**
 * Parse one non-native file and bound its chunks exactly as the inline path
 * does. Shared by the main thread and the parse worker so both produce
 * identical results.
 */
export async function chunkAndBound(
  task: ParseWorkerTask,
  counter: TokenCounter = fastTokenCounter,
): Promise<ParseResult> {
  const indexed = await chunkDocument({
    relativePath: task.relativePath,
    absolutePath: task.absolutePath,
    content: task.content,
    targetTokens: task.targetTokens,
    overlapTokens: task.overlapTokens,
    counter,
  });
  if (indexed.kind === "code") {
    indexed.chunks = boundChunks(indexed.chunks, task.targetTokens, task.overlapTokens, counter);
  }
  return indexed;
}

/** Below this many non-native tasks a worker pool costs more than it saves. */
export const PARSE_WORKER_MIN_TASKS = 64;

export interface ParseTasksOptions {
  /** Override `PARSE_WORKER_MIN_TASKS` (tests force the worker path with 1). */
  workerThreshold?: number;
  /** Override the worker entry path (tests inject a recording or failing worker). */
  workerEntry?: string;
  /**
   * Files larger than this many bytes are parsed by one worker at a time (setting
   * `index.serial_parse_bytes`, default `DEFAULT_SERIAL_PARSE_BYTES`). Smaller files keep
   * every worker busy meanwhile.
   */
  serialParseBytes?: number;
}

interface ParseWorkerReply {
  id: string;
  ok: boolean;
  result?: ParseResult;
}

/** Marks a worker thread started by the parse pool (read by the standalone binary's entry). */
export const PARSE_WORKER_DATA = { openezParseWorker: true } as const;

/** Worker entry emitted next to the CLI bundle, the source file next to this module, or the binary itself. */
function resolveParseWorkerEntry(): string | null {
  // A compiled binary re-enters its own entry, which registers the embedded addons
  // and then runs the parse worker when it sees PARSE_WORKER_DATA.
  if (isStandaloneExecutable()) return Bun.main;
  for (const name of ["parse-worker.cjs", "parse-worker.js", "parse-worker.ts"]) {
    const candidate = path.join(__dirname, name);
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return null;
}

/** `OPENEZ_PARSE_WORKERS`: 0 or 1 disables workers; otherwise that many, capped at the task count. */
function resolveParseWorkerCount(taskCount: number, threshold: number): number {
  if (taskCount < threshold) return 0;
  const raw = process.env.OPENEZ_PARSE_WORKERS;
  if (raw !== undefined && raw !== "") {
    const requested = Number(raw);
    if (!Number.isFinite(requested) || requested <= 1) return 0;
    return Math.min(Math.floor(requested), taskCount);
  }
  return Math.max(1, Math.min(os.availableParallelism() - 1, 8));
}

/**
 * Run `tasks` through a pool of `workerCount` workers pulling from a shared
 * queue (largest files first). A task whose parse fails in a worker, and the
 * tasks left by a worker that cannot load or crashes, get no result here: the
 * caller parses them inline, so an inline error surfaces exactly as before and
 * no result is lost or duplicated.
 *
 * Memory: parsing a TS/JS file materializes its whole oxc AST as JS objects in
 * the worker that parses it, a few hundred times the file's size for dense
 * generated code. Because the queue starts with the largest files, every
 * worker would otherwise begin on a large file at once and their peaks would
 * add up. So a file larger than `serialParseBytes` needs the single
 * "large-file slot": while one worker holds it, the other workers take the
 * next small file from the end of the queue, or wait for the slot when only
 * large files are left. The slot is freed when that parse replies or its
 * worker fails, and the waiting workers then try again.
 */
function runParseWorkerPool(
  tasks: ParseTask[],
  workerCount: number,
  workerEntry: string,
  onResult: (id: string, result: ParseResult) => void,
  serialParseBytes: number = DEFAULT_SERIAL_PARSE_BYTES,
): Promise<void> {
  const queue = [...tasks].sort((a, b) => b.sizeBytes - a.sizeBytes);
  const isLarge = (task: ParseTask) => task.sizeBytes > serialParseBytes;

  // Parsing a large file builds an AST of a few hundred times its size, so at most one worker
  // parses a large file at a time. The others take small files meanwhile, or wait for the slot
  // when only large files are left.
  let largeInFlight = false;
  const waiting: Array<() => void> = [];
  const releaseLarge = () => {
    largeInFlight = false;
    for (const wake of waiting.splice(0)) wake();
  };
  /** The next task this worker may take, null when the queue is empty, "wait" when only large files remain and one is being parsed. */
  const take = (): ParseTask | null | "wait" => {
    if (queue.length === 0) return null;
    if (!largeInFlight || !isLarge(queue[0]!)) return queue.shift()!;
    // The queue is sorted largest first, so the small files are at the end.
    const index = queue.findIndex((task) => !isLarge(task));
    return index === -1 ? "wait" : queue.splice(index, 1)[0]!;
  };

  const stopWorker = (worker: Worker) => {
    try {
      void worker.terminate()?.catch?.(() => {});
    } catch {
      // already gone
    }
  };

  const loops = Array.from(
    { length: workerCount },
    () =>
      new Promise<void>((resolve) => {
        let worker: Worker;
        try {
          worker = new Worker(workerEntry, { workerData: PARSE_WORKER_DATA });
        } catch {
          resolve();
          return;
        }
        let current: ParseTask | null = null;
        let finished = false;

        const finish = () => {
          if (finished) return;
          finished = true;
          stopWorker(worker);
          resolve();
        };

        /** Clear the task in progress and free the large-file slot if it held it. */
        const settle = (requeue: boolean) => {
          const task = current;
          current = null;
          if (!task) return;
          if (requeue) {
            // Keep the queue sorted largest first.
            const index = queue.findIndex((queued) => queued.sizeBytes < task.sizeBytes);
            if (index === -1) queue.push(task);
            else queue.splice(index, 0, task);
          }
          if (isLarge(task)) releaseLarge();
        };

        const fail = () => {
          settle(true);
          finish();
        };

        const pump = () => {
          if (finished) return;
          const next = take();
          if (next === "wait") {
            waiting.push(pump);
            return;
          }
          if (!next) {
            finish();
            return;
          }
          current = next;
          if (isLarge(next)) largeInFlight = true;
          try {
            const message: ParseWorkerTask = {
              id: next.id,
              content: next.content,
              relativePath: next.relativePath,
              absolutePath: next.absolutePath,
              targetTokens: next.targetTokens,
              overlapTokens: next.overlapTokens,
              large: isLarge(next),
            };
            worker.postMessage(message);
          } catch {
            settle(true);
            finish();
          }
        };

        worker.on("error", fail);
        worker.on("exit", fail);
        worker.on("message", (reply: ParseWorkerReply) => {
          settle(false);
          if (finished) return;
          // A failed parse is left out and retried inline by the caller.
          if (reply.ok) onResult(reply.id, reply.result!);
          pump();
        });
        pump();
      }),
  );

  return Promise.all(loops).then(() => {});
}

type FtsInput = {
  chunkId: string;
  path: string;
  heading: string | null;
  language: string | null;
  content: string;
  metadata: string;
};

export interface IndexBatchLimits {
  /** Source bytes read, parsed and written per batch. */
  maxBytes: number;
  /** Files per batch, so many small files do not pile up chunks either. */
  maxFiles: number;
}

/** 32 MiB of source per batch: a few hundred MB of peak memory, and still few transactions. */
export const DEFAULT_INDEX_BATCH_BYTES = 32 * 1024 * 1024;
export const DEFAULT_INDEX_BATCH_FILES = 2000;

function positiveIntegerFromEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Batch limits, overridable with OPENEZ_INDEX_BATCH_BYTES and OPENEZ_INDEX_BATCH_FILES. */
export function resolveIndexBatchLimits(): IndexBatchLimits {
  return {
    maxBytes: positiveIntegerFromEnv("OPENEZ_INDEX_BATCH_BYTES") ?? DEFAULT_INDEX_BATCH_BYTES,
    maxFiles: positiveIntegerFromEnv("OPENEZ_INDEX_BATCH_FILES") ?? DEFAULT_INDEX_BATCH_FILES,
  };
}

/**
 * Splits files, in order, into batches of at most `maxFiles` files and `maxBytes` bytes. A file
 * larger than `maxBytes` gets a batch of its own.
 */
export function splitIndexBatches<T extends { sizeBytes: number }>(
  files: T[],
  limits: IndexBatchLimits,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const file of files) {
    const bytes = Math.max(0, file.sizeBytes);
    if (
      current.length > 0 &&
      (current.length >= limits.maxFiles || currentBytes + bytes > limits.maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(file);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function addTiming(timings: Record<string, number>, key: string, ms: number): void {
  timings[key] = (timings[key] ?? 0) + ms;
}

export async function parseTaskBatch(
  tasks: ParseTask[],
  onProgress?: (done: number, total: number) => void,
  options: ParseTasksOptions = {},
): Promise<Map<string, ParseResult>> {
  const results = new Map<string, ParseResult>();

  // ── Batch native tree-sitter parse for Python/Go/Rust/Ruby/C++/C#/Java files ──
  const TS_LANGS = new Set(["python", "go", "rust", "ruby", "csharp", "cpp", "java"]);
  const native = resolveNativeParser();

  const batchTasks: ParseTask[] = [];
  const otherTasks: ParseTask[] = [];
  if (native?.parseCodeBatch) {
    for (const task of tasks) {
      const info = inferDocumentKind(task.relativePath);
      if (info.kind === "code" && info.language && TS_LANGS.has(info.language)) {
        batchTasks.push(task);
      } else {
        otherTasks.push(task);
      }
    }
  } else {
    otherTasks.push(...tasks);
  }

  // Batch parse all tree-sitter files in one rayon-parallel call
  if (batchTasks.length > 0) {
    const _batchStart = Date.now();
    const batchItems = batchTasks.map((t) => ({
      language: nativeBatchLanguage(inferDocumentKind(t.relativePath).language!, t.relativePath),
      content: t.content,
    }));
    // Use parseCodeBatch — rayon-parallel tree-sitter parse for Python/Go/Rust/Ruby/Java
    const nativeResults = native!.parseCodeBatch(batchItems);
    process.stderr.write(
      `[t]   native-batch: ${Date.now() - _batchStart}ms (${batchTasks.length} files)\n`,
    );
    for (let i = 0; i < batchTasks.length; i++) {
      const task = batchTasks[i];
      const nr = nativeResults[i];
      if (nr) {
        const lang = inferDocumentKind(task.relativePath).language ?? "text";
        const lines = task.content.split("\n");
        // Build symbol-aware chunks so code_context can match symbol names
        // to chunks via metadata.symbolName. Fall back to line-based chunks
        // only when no symbols were extracted.
        const symbols: ExtractedSymbol[] = nr.symbols.map((s) => ({
          name: s.name,
          symbolType: s.symbolType,
          type: s.symbolType,
          exported: s.exported,
          startLine: s.startLine,
          endLine: s.endLine,
          ...(s.receiver ? { receiver: s.receiver } : {}),
          ...(s.paramMin != null ? { paramMin: s.paramMin, paramMax: s.paramMax ?? -1 } : {}),
        }));
        let chunks: any[];
        if (symbols.length > 0) {
          chunks = createSymbolChunks(symbols, lines, lang, task.counter);
        } else {
          chunks = makeFallbackChunks(task.content, lines, task.counter).chunks;
        }
        // Bound chunks to configured token limits
        chunks = boundChunks(chunks, task.targetTokens, task.overlapTokens, task.counter);
        // Python keeps qualified call names + all calls (graph caps are
        // lifted for Python only) and gets bindings + shadow marks here —
        // the native result shape is unchanged. Ruby, Rust, and C# are also
        // uncapped; Rust calls carry the same shadow marker.
        const isPython = lang === "python";
        const isRuby = lang === "ruby";
        const isRust = lang === "rust";
        const isCpp = lang === "cpp";
        const isJava = lang === "java";
        const callExpressions =
          lang === "go" || isPython || isRuby || isRust || lang === "csharp" || isCpp || isJava
            ? nr.callExpressions
            : nr.callExpressions.slice(0, 20);
        if (isPython) {
          markPythonCallShadowing(task.content, symbols, callExpressions);
          attachPythonBases(task.content, symbols);
        }
        if (isRust) {
          addRustMacroCalls(task.content, symbols, callExpressions);
          markRustCallShadowing(task.content, symbols, callExpressions);
        }
        results.set(task.id, {
          kind: "code",
          language: lang,
          parser: "tree-sitter-native",
          chunks,
          importPaths: nr.importPaths,
          wikilinks: [],
          definedSymbols: symbols,
          calledIdentifiers: nr.calledIdentifiers,
          callExpressions,
          importBindings: isPython ? extractPythonBindings(task.content, symbols) : undefined,
          exportBindings: undefined,
        });
      } else {
        // Native returned null — fall back to individual parse
        const indexed = await chunkDocument({
          relativePath: task.relativePath,
          absolutePath: task.absolutePath,
          content: task.content,
          targetTokens: task.targetTokens,
          overlapTokens: task.overlapTokens,
          counter: task.counter,
        });
        indexed.chunks = boundChunks(
          indexed.chunks,
          task.targetTokens,
          task.overlapTokens,
          task.counter,
        );
        results.set(task.id, indexed);
      }
      onProgress?.(results.size, tasks.length);
    }
  }

  // Parse remaining files (TS/JS, markdown, config) in a worker pool when the
  // batch is large enough. A custom token counter cannot cross the worker
  // boundary, so such tasks always stay inline.
  const workerEntry =
    options.workerEntry === undefined ? resolveParseWorkerEntry() : options.workerEntry;
  const workerCount = workerEntry
    ? resolveParseWorkerCount(otherTasks.length, options.workerThreshold ?? PARSE_WORKER_MIN_TASKS)
    : 0;
  const useWorkers =
    workerCount > 0 && otherTasks.every((task) => task.counter === fastTokenCounter);

  if (useWorkers) {
    process.stderr.write(
      `[t]   parse-workers: ${workerCount} workers (${otherTasks.length} files)\n`,
    );
    // Completion order is not deterministic, so results are inserted into the
    // returned Map in the original task order once the pool is done.
    const completed = new Map<string, ParseResult>();
    await runParseWorkerPool(
      otherTasks,
      workerCount,
      workerEntry!,
      (id, result) => {
        completed.set(id, result);
        onProgress?.(results.size + completed.size, tasks.length);
      },
      options.serialParseBytes,
    );
    // Tasks a worker failed to parse, or left behind by crashing or not loading,
    // run inline with the exact same parsing code.
    for (const task of otherTasks) {
      if (completed.has(task.id)) continue;
      completed.set(task.id, await chunkAndBound(task, task.counter));
      onProgress?.(results.size + completed.size, tasks.length);
    }
    for (const task of otherTasks) {
      results.set(task.id, completed.get(task.id)!);
    }
  } else {
    for (const task of otherTasks) {
      results.set(task.id, await chunkAndBound(task, task.counter));
      onProgress?.(results.size, tasks.length);
    }
  }

  return results;
}

// brain.config.* used to be evaluated as code, which let an indexed repository run code on this
// machine. It is no longer read; tell users who still have one where their settings went.
const LEGACY_CONFIG_FILES = ["brain.config.ts", "brain.config.js", "brain.config.mjs"];
function warnLegacyBrainConfig(rootPath: string): void {
  const legacy = LEGACY_CONFIG_FILES.find((name) => fsSync.existsSync(path.join(rootPath, name)));
  if (legacy) {
    console.error(
      `[openez] ${legacy} is no longer read (config files are never executed). ` +
        "List paths to skip in .openezignore instead.",
    );
  }
}

export {
  MAX_CODE_FILE_BYTES_SETTING,
  MAX_FILE_BYTES_SETTING,
  resolveFileSizeLimits,
  resolveMaxCodeFileBytes,
  resolveMaxFileBytes,
  resolveSerialParseBytes,
  SERIAL_PARSE_BYTES_SETTING,
  DEFAULT_SERIAL_PARSE_BYTES,
  type FileSizeLimits,
} from "@openez-graph/core";

/** The size limit for one file: source code gets the lower code limit, never above the general one. */
export function fileSizeLimitFor(relativePath: string, limits: FileSizeLimits): number {
  return inferDocumentKind(relativePath).kind === "code"
    ? Math.min(limits.maxCodeFileBytes, limits.maxFileBytes)
    : limits.maxFileBytes;
}

export class FileTooLargeError extends Error {
  constructor(
    readonly filePath: string,
    readonly bytes: number,
  ) {
    super(`File is larger than the indexing limit: ${filePath} (${bytes} bytes)`);
  }
}

/**
 * Reads a text file of at most `maxBytes`, so one huge file cannot exhaust memory. The read
 * itself is bounded: a file that grows after the size check still stops at `maxBytes + 1`.
 */
export async function readFileWithinLimit(absolutePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(absolutePath, "r");
  try {
    const { size } = await handle.stat();
    if (size > maxBytes) throw new FileTooLargeError(absolutePath, size);
    let buffer = Buffer.allocUnsafe(Math.min(size, maxBytes) + 1);
    let total = 0;
    for (;;) {
      if (total === buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(buffer.length * 2, maxBytes + 1));
        buffer.copy(grown, 0, 0, total);
        buffer = grown;
      }
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new FileTooLargeError(absolutePath, total);
    }
    return buffer.toString("utf8", 0, total);
  } finally {
    await handle.close();
  }
}

export async function indexWorkspace(input: {
  workspaceId?: string;
  rootPath?: string;
  mode?: "incremental" | "full";
  onProgress?: (progress: { message: string; progress: number }) => Promise<void> | void;
}): Promise<IndexWorkspaceSummary> {
  // Token counting is scoped via the TokenCounter interface — no global
  // state to reset. The try/finally ensures cleanup of the indexing lease,
  // heartbeat, and FTS write mode even when indexing fails.
  let registry: ReturnType<typeof createRegistryRepository> | undefined;
  let indexingClaimed = false;
  let claimedWorkspaceId: string | undefined;
  let indexingOwnerToken: string | undefined;
  let indexingHeartbeat: ReturnType<typeof setInterval> | undefined;
  let indexingLeaseLost = false;
  let invalidation: "parser" | "artifacts" | undefined;

  // A reader can build from the reset or partially written index, even on a failed run.
  const invalidatePartialGraph = async () => {
    if (invalidation !== "artifacts" || !registry || !claimedWorkspaceId) return;
    const current = await registry.getWorkspace(claimedWorkspaceId);
    if (!current || current.indexBuildOwner !== indexingOwnerToken) return;
    if (
      current.graphStatus === "running" ||
      (current.graphStatus === "completed" && current.graphGeneration === current.indexGeneration)
    ) {
      await registry.invalidateWorkspaceGraph(claimedWorkspaceId);
    }
  };

  try {
    const activeRegistry = createRegistryRepository();
    registry = activeRegistry;
    let workspace: RegistryWorkspace;

    if (input.workspaceId) {
      const w = await activeRegistry.getWorkspace(input.workspaceId);
      if (!w) throw new Error(`Workspace '${input.workspaceId}' not found`);
      workspace = w;
    } else if (input.rootPath) {
      workspace = await activeRegistry.ensureWorkspace({
        rootPath: path.resolve(input.rootPath),
      });
    } else {
      throw new Error("Either workspaceId or rootPath is required");
    }

    indexingOwnerToken = crypto.randomUUID();
    if (
      !(await activeRegistry.tryClaimIndexing(workspace.id, indexingOwnerToken, indexLeaseExpiry()))
    ) {
      throw new Error(`Workspace '${workspace.id}' is already being indexed`);
    }
    indexingClaimed = true;
    claimedWorkspaceId = workspace.id;
    let heartbeatBusy = false;
    indexingHeartbeat = setInterval(() => {
      if (heartbeatBusy || indexingLeaseLost || !indexingOwnerToken) return;
      heartbeatBusy = true;
      void activeRegistry
        .refreshIndexingLease(workspace.id, indexingOwnerToken, indexLeaseExpiry())
        .then((refreshed) => {
          if (!refreshed) indexingLeaseLost = true;
        })
        .catch(() => {
          indexingLeaseLost = true;
        })
        .finally(() => {
          heartbeatBusy = false;
        });
    }, INDEX_HEARTBEAT_INTERVAL_MS);

    const assertIndexingLease = async () => {
      if (indexingLeaseLost || !indexingOwnerToken) {
        throw new Error(`Indexing lease lost for workspace '${workspace.id}'`);
      }
      const refreshed = await activeRegistry.refreshIndexingLease(
        workspace.id,
        indexingOwnerToken,
        indexLeaseExpiry(),
      );
      if (!refreshed) {
        indexingLeaseLost = true;
        throw new Error(`Indexing lease lost for workspace '${workspace.id}'`);
      }
    };

    await writeLocalWorkspaceConfig(workspace);

    const repo = createWorkspaceRepository(workspace.rootPath);
    const settings = getDefaultSettings();
    warnLegacyBrainConfig(workspace.rootPath);
    const includeGlobs = workspace.includeGlobs || "";
    const excludeGlobs = workspace.excludeGlobs || "";
    const runMode = input.mode ?? "incremental";
    const chunkingFingerprint = hashContent(JSON.stringify(settings.chunking));
    const forceRechunk =
      runMode === "incremental" && repo.getMeta("chunking_fingerprint") !== chunkingFingerprint;
    // Component files, and TS/JS files with Vue component options, indexed by
    // an older parser (or as plain text) are parsed again even when unchanged.
    const reparseComponents =
      runMode === "incremental" &&
      repo.getMeta("component_parser_version") !== COMPONENT_PARSER_VERSION;
    /** Without `content`: whether the file must be read to decide. */
    const mustReparse = (relativePath: string, content?: string): boolean => {
      if (!reparseComponents) return false;
      const language = inferDocumentKind(relativePath).language ?? "";
      if (COMPONENT_LANGUAGES.has(language)) return true;
      if (!OXC_GRAPH_LANGUAGES.has(language)) return false;
      return content === undefined || VUE_OPTIONS_HINT.test(content);
    };

    const invalidateGraph = async (reason: "parser" | "artifacts") => {
      if (!invalidation) await activeRegistry.invalidateWorkspaceGraph(workspace.id);
      if (invalidation !== "artifacts") invalidation = reason;
    };

    const reportProgress = async (message: string, progress: number) => {
      await input.onProgress?.({ message, progress });
    };

    if (runMode === "full") {
      await assertIndexingLease();
      repo.resetIndexArtifacts();
      await invalidateGraph("artifacts");
    }

    // A parser upgrade changes what the graph holds (new edge kinds, better
    // call extraction) even when no file changed: rebuild it once.
    if (repo.getMeta("graph_parser_versions") !== GRAPH_PARSER_VERSIONS) {
      await invalidateGraph("parser");
      repo.setMeta("graph_parser_versions", GRAPH_PARSER_VERSIONS);
    }

    const runId = await repo.createIndexRun({ mode: runMode });

    await reportProgress("Scanning workspace files...", 5);

    const scannedFiles = await scanWorkspaceFiles({
      rootPath: workspace.rootPath,
      include: includeGlobs,
      exclude: excludeGlobs,
    });
    await assertIndexingLease();

    // Files over the size limit are left out like ignored files, so an earlier copy is removed.
    const sizeLimits = await resolveFileSizeLimits(activeRegistry);
    const { maxFileBytes, maxCodeFileBytes } = sizeLimits;
    const skippedLargeFiles: Array<{ path: string; bytes: number; limit: number }> = [];
    let files = scannedFiles.filter((file) => {
      const limit = fileSizeLimitFor(file.relativePath, sizeLimits);
      if (file.sizeBytes <= limit) return true;
      skippedLargeFiles.push({ path: file.relativePath, bytes: file.sizeBytes, limit });
      return false;
    });

    const existingDocuments = await repo.listDocuments();
    const existingDocumentsByPath = new Map(
      existingDocuments.map((document) => [normalizeRelativePath(document.path), document]),
    );

    const removeDocuments = async (removed: typeof existingDocuments) => {
      if (removed.length === 0) return;
      // The FTS delete trigger scans chunks_fts once per chunk (chunk_id is UNINDEXED):
      // drop it, clear stale FTS rows once, restore it, all in one transaction so an
      // interrupted run rolls back with chunks and FTS still in step.
      await repo.transaction(async () => {
        repo.dropFtsTriggers();
        for (const document of removed) {
          await resetDocumentArtifacts(repo, document.id);
          await repo.deleteDocument(document.id);
        }
        repo.deleteStaleFtsRows();
        repo.restoreFtsTriggersOnly({ withinTransaction: true });
      });
      await invalidateGraph("artifacts");
    };

    if (runMode === "incremental") {
      const scannedPaths = new Set(files.map((file) => normalizeRelativePath(file.relativePath)));
      await removeDocuments(
        existingDocuments.filter(
          (document) => !scannedPaths.has(normalizeRelativePath(document.path)),
        ),
      );
    }

    const workspaceFileResolver = createWorkspaceFileResolver(
      workspace.rootPath,
      files.map((file) => ({
        relativePath: file.relativePath,
        absolutePath: file.absolutePath,
      })),
    );

    let filesUpdated = 0;
    let chunksWritten = 0;
    let bulkWriteMode = false;
    let needsWriteModeRestore = false;
    const _T0 = Date.now();

    try {
      await reportProgress(
        files.length === 0
          ? "No files matched the workspace filters"
          : `Queued ${files.length} file(s) for indexing`,
        files.length === 0 ? 100 : 10,
      );

      // ── Phase 1: Check which files changed (fast DB lookups, no file reads) ──
      const filesToRead: typeof files = [];

      for (const file of files) {
        const existingDocument = existingDocumentsByPath.get(
          normalizeRelativePath(file.relativePath),
        );
        // Fast path: skip file read if mtime and size match (incremental only)
        const statUnchanged =
          runMode === "incremental" &&
          !forceRechunk &&
          !mustReparse(file.relativePath) &&
          existingDocument &&
          existingDocument.mtimeMs === file.mtimeMs &&
          existingDocument.sizeBytes === file.sizeBytes;

        if (!statUnchanged) {
          filesToRead.push(file);
        }
      }

      process.stderr.write(
        `[t] phase1 stat-check: ${Date.now() - _T0}ms (${filesToRead.length} to read)\n`,
      );

      // Phases 2-4 run one bounded batch at a time. Holding every changed file, its chunks and its
      // FTS rows in memory at once grew the process past 25 GB on a 4-million-chunk index, so a
      // batch is cut at a byte and file budget and committed in its own transaction before the
      // next one is read. A run that stops part way keeps the batches it already committed.
      const readBatches = splitIndexBatches(filesToRead, resolveIndexBatchLimits());
      const serialParseBytes = await resolveSerialParseBytes(activeRegistry);
      const _dbSub: Record<string, number> = {};
      const _T1 = Date.now();
      let readMs = 0;
      let hashMs = 0;
      let parseMs = 0;
      let dbMs = 0;
      let ftsRestoreTime = 0;
      let parsedTotal = 0;
      let readDone = 0;
      let optimizedWriteMode = false;

      for (const readBatch of readBatches) {
        // ── Phase 2: Read this batch's changed files in parallel (concurrency-limited) ──
        const _T1b = Date.now();
        const fileContents = new Map<string, string>();
        const grewPastLimit = new Set<string>();
        const READ_CONCURRENCY = 32;
        let readIndex = 0;
        async function readWorker() {
          while (readIndex < readBatch.length) {
            const file = readBatch[readIndex++]!;
            try {
              fileContents.set(
                file.relativePath,
                await readFileWithinLimit(
                  file.absolutePath,
                  fileSizeLimitFor(file.relativePath, sizeLimits),
                ),
              );
            } catch (error) {
              // Grew past the limit since the scan: skip it like the scan would have.
              if (!(error instanceof FileTooLargeError)) throw error;
              grewPastLimit.add(normalizeRelativePath(file.relativePath));
              skippedLargeFiles.push({
                path: file.relativePath,
                bytes: error.bytes,
                limit: fileSizeLimitFor(file.relativePath, sizeLimits),
              });
            }
          }
        }
        await Promise.all(
          Array.from({ length: Math.min(READ_CONCURRENCY, readBatch.length) }, () => readWorker()),
        );
        if (grewPastLimit.size > 0) {
          // Like a scan-time skip: the file leaves the scanned set and its earlier copy is removed.
          files = files.filter(
            (file) => !grewPastLimit.has(normalizeRelativePath(file.relativePath)),
          );
          await removeDocuments(
            existingDocuments.filter((document) =>
              grewPastLimit.has(normalizeRelativePath(document.path)),
            ),
          );
        }
        readMs += Date.now() - _T1b;

        // ── Phase 2b: Verify content hash for changed files ──
        const _T2 = Date.now();
        const parseTasks: ParseTask[] = [];
        for (const file of readBatch) {
          const content = fileContents.get(file.relativePath);
          if (content === undefined) continue;
          const contentHash = hashContent(content);
          const existingDocument = existingDocumentsByPath.get(
            normalizeRelativePath(file.relativePath),
          );
          const unchanged =
            runMode === "incremental" &&
            !forceRechunk &&
            !mustReparse(file.relativePath, content) &&
            existingDocument &&
            existingDocument.contentHash === contentHash;

          if (unchanged) {
            await repo.updateDocument(existingDocument.id, {
              absolutePath: file.absolutePath,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
            });
          } else {
            parseTasks.push({
              id: file.relativePath,
              content,
              relativePath: file.relativePath,
              absolutePath: file.absolutePath,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              targetTokens: settings.chunking.targetTokens,
              overlapTokens: settings.chunking.overlapTokens,
              // Indexing uses the fast chars/4 counter — BPE encoding is 100x
              // slower and unnecessary for chunk-size budgeting. Retrieval
              // budgeting continues to use exactTokenCounter (countTokens).
              counter: fastTokenCounter,
            });
          }
        }
        // The parse tasks hold the contents they need; the map would keep a second reference.
        fileContents.clear();
        hashMs += Date.now() - _T2;
        readDone += readBatch.length;
        if (parseTasks.length === 0) continue;

        // ── Phase 3: Parse this batch's changed files ──
        const _T3 = Date.now();
        const parseOffset = parsedTotal;
        const parseResults = await parseTaskBatch(
          parseTasks,
          (done) => {
            const total = Math.max(filesToRead.length, 1);
            reportProgress(
              `Parsing ${parseOffset + done}/${filesToRead.length} files...`,
              Math.min(50, 10 + Math.round(((readDone - readBatch.length + done) / total) * 40)),
            );
          },
          { serialParseBytes },
        );
        parsedTotal += parseTasks.length;
        parseMs += Date.now() - _T3;

        await assertIndexingLease();
        if (!optimizedWriteMode) {
          // A true no-op never changes SQLite write pragmas or FTS triggers.
          await invalidateGraph("artifacts");
          bulkWriteMode = true;
          optimizedWriteMode = true;
          repo.setOptimizedWriteMode(true);
        }

        // ── Phase 4: Write this batch to the DB in one transaction ──
        const _T4 = Date.now();
        // FTS inputs collected during the transaction, inserted before it commits.
        const ftsInputs: FtsInput[] = [];
        await repo.transaction(async () => {
          const _dbT0 = Date.now();
          repo.dropFtsTriggers();
          bulkWriteMode = true;
          let resetExisting = false;
          // Step 1: Handle existing documents (reset artifacts + update) in bulk
          const newDocs: Array<{
            path: string;
            absolutePath: string;
            kind: string;
            language?: string | null;
            contentHash: string;
            sizeBytes: number;
            mtimeMs: number;
          }> = [];
          const docIdMap = new Map<string, string>(); // relativePath -> documentId

          for (const file of parseTasks) {
            const indexed = parseResults.get(file.id)!;
            const contentHash = hashContent(file.content);
            const existingDocument = existingDocumentsByPath.get(
              normalizeRelativePath(file.relativePath),
            );

            if (existingDocument) {
              resetExisting = true;
              await resetChangedFileArtifacts(repo, existingDocument.id, file.relativePath);
              await repo.updateDocument(existingDocument.id, {
                absolutePath: file.absolutePath,
                kind: indexed.kind,
                language: indexed.language,
                contentHash,
                sizeBytes: file.sizeBytes,
                mtimeMs: file.mtimeMs,
              });
              docIdMap.set(normalizeRelativePath(file.relativePath), existingDocument.id);
            } else {
              newDocs.push({
                path: normalizeRelativePath(file.relativePath),
                absolutePath: file.absolutePath,
                kind: indexed.kind,
                language: indexed.language,
                contentHash,
                sizeBytes: file.sizeBytes,
                mtimeMs: file.mtimeMs,
              });
            }
          }

          // Batch insert all new documents in one query
          addTiming(_dbSub, "existing-update", Date.now() - _dbT0);
          const _dbT1 = Date.now();
          if (newDocs.length > 0) {
            const newDocIds = await repo.insertDocumentsBatch(newDocs);
            for (let i = 0; i < newDocs.length; i++) {
              docIdMap.set(newDocs[i].path, newDocIds[i]);
            }
          }

          // Step 2: Batch insert the batch's chunks in one call
          const allChunkInputs: Array<{
            documentId: string;
            chunkIndex: number;
            heading: string | null;
            content: string;
            tokenCount: number;
            contentHash: string;
            metadata: string;
          }> = [];
          for (const file of parseTasks) {
            const indexed = parseResults.get(file.id)!;
            const documentId = docIdMap.get(normalizeRelativePath(file.relativePath))!;
            for (let ci = 0; ci < indexed.chunks.length; ci++) {
              const chunk = indexed.chunks[ci];
              allChunkInputs.push({
                documentId,
                chunkIndex: ci,
                heading: chunk.heading ?? null,
                content: chunk.content,
                tokenCount: chunk.tokenCount,
                contentHash: chunk.contentHash,
                metadata: JSON.stringify(chunk.metadata),
              });
            }
          }
          const allChunkIds = await repo.insertChunks(allChunkInputs);
          addTiming(_dbSub, "insert-chunks", Date.now() - _dbT1);
          const _dbT2 = Date.now();

          // Collect FTS inputs for bulk insert (triggers down — no double-write)
          let chunkOffset = 0;
          for (const file of parseTasks) {
            const indexed = parseResults.get(file.id)!;
            for (let ci = 0; ci < indexed.chunks.length; ci++) {
              const chunk = indexed.chunks[ci];
              ftsInputs.push({
                chunkId: allChunkIds[chunkOffset + ci],
                path: file.relativePath,
                heading: chunk.heading ?? null,
                language: indexed.language ?? null,
                content: chunk.content,
                metadata: allChunkInputs[chunkOffset + ci].metadata,
              });
            }
            chunkOffset += indexed.chunks.length;
            chunksWritten += indexed.chunks.length;
            filesUpdated += 1;
          }
          addTiming(_dbSub, "collect-fts", Date.now() - _dbT2);

          // Step 3: Cache parse results (symbols/imports/calls) so graph build
          // can skip re-parsing. Keyed by document_id, invalidated on content change.
          for (const file of parseTasks) {
            const indexed = parseResults.get(file.id)!;
            const documentId = docIdMap.get(normalizeRelativePath(file.relativePath))!;
            const contentHash = hashContent(file.content);
            repo.insertParsedDocument({
              documentId,
              contentHash,
              symbols: JSON.stringify(indexed.definedSymbols ?? []),
              imports: serializeCachedImports(
                indexed.importPaths ?? [],
                indexed.importBindings,
                indexed.exportBindings,
              ),
              calls: JSON.stringify(indexed.callExpressions ?? []),
              calledIdentifiers: JSON.stringify(indexed.calledIdentifiers ?? []),
              parserVersion: parserVersionFor(indexed.parser),
            });
          }

          // Graph (nodes + edges + call edges) is built lazily on first
          // graph_neighbors/code_context query — see buildGraphFromIndexedFiles()

          const _T5 = Date.now();
          // Only a reset document leaves FTS rows behind while the triggers are down; the stale-row
          // sweep reads the whole FTS table, so a batch of new files skips it.
          if (resetExisting) repo.deleteStaleFtsRows();
          if (ftsInputs.length > 0) {
            _ftsBuildingWorkspaces.set(workspace.id, true);
            const _ftsT = Date.now();
            try {
              await repo.bulkInsertFts(ftsInputs);
              process.stderr.write(
                `[t]   fts-insert: ${Date.now() - _ftsT}ms (${ftsInputs.length} entries)\n`,
              );
            } finally {
              _ftsBuildingWorkspaces.delete(workspace.id);
            }
          }
          repo.restoreFtsTriggersOnly({ withinTransaction: true });
          needsWriteModeRestore = true;
          bulkWriteMode = false;
          ftsRestoreTime += Date.now() - _T5;

          await reportProgress(
            `Writing ${parsedTotal}/${filesToRead.length}...`,
            Math.min(95, 50 + Math.round((readDone / Math.max(filesToRead.length, 1)) * 45)),
          );
        });
        dbMs += Date.now() - _T4;
        if (readBatches.length > 1) {
          process.stderr.write(
            `[t]   batch: ${readDone}/${filesToRead.length} files read, ${chunksWritten} chunks written\n`,
          );
        }
      }

      process.stderr.write(`[t] phase2 file-read: ${readMs}ms\n`);
      process.stderr.write(`[t] phase2b hash-check: ${hashMs}ms (${parsedTotal} parsed)\n`);
      process.stderr.write(`[t] phase3 parse: ${parseMs}ms\n`);
      process.stderr.write(`[t]   db sub: ${JSON.stringify(_dbSub)}\n`);
      process.stderr.write(
        `[t] phase4 db-write: ${dbMs}ms (${readBatches.length} batch(es), ${Date.now() - _T1}ms total)\n`,
      );
      repo.setMeta("chunking_fingerprint", chunkingFingerprint);
      repo.setMeta("component_parser_version", COMPONENT_PARSER_VERSION);
      process.stderr.write(`[t] phase5 fts-restore: ${ftsRestoreTime}ms\n`);
      const _T7 = Date.now();
      await reportProgress("Finalizing index run...", 98);
      await assertIndexingLease();
      await repo.completeIndexRun(runId, {
        status: "completed",
        filesScanned: files.length,
        filesUpdated,
        chunksWritten,
        embeddingsWritten: 0,
      });
      // Record which release last updated this index, for `openez status` and `openez upgrade`.
      const openezVersion = getOpenezVersion();
      if (openezVersion) repo.setMeta(INDEX_VERSION_META_KEY, openezVersion);

      await invalidatePartialGraph();

      const docCount = await repo.getDocumentCount();
      const chunkCountResult = await repo.getChunkCount();
      const nodeCount = await repo.getNodeCount();
      const edgeCount = await repo.getEdgeCount();

      const completed = await activeRegistry.completeIndexing(workspace.id, indexingOwnerToken!, {
        documentCount: docCount,
        chunkCount: chunkCountResult,
        nodeCount,
        edgeCount,
        completedAt: new Date().toISOString(),
      });
      if (!completed) {
        process.stderr.write(
          `[openez] Index lease was lost before completion; another owner may have taken over.\n`,
        );
      }

      // Switch out of optimized write mode AFTER all writes are done.
      // Doing it earlier causes fsync to flush ~70MB of dirty pages mid-finalize.
      if (needsWriteModeRestore) {
        repo.setOptimizedWriteMode(false);
      }
      process.stderr.write(`[t] phase7 finalize: ${Date.now() - _T7}ms\n`);
    } catch (error) {
      if (bulkWriteMode || needsWriteModeRestore) {
        try {
          repo.restoreFtsTriggers();
        } catch {
          /* preserve original indexing error */
        }
        repo.setOptimizedWriteMode(false);
      }

      const errorMessage = error instanceof Error ? error.message : String(error);
      await repo.completeIndexRun(runId, {
        status: "failed",
        filesScanned: files.length,
        filesUpdated,
        chunksWritten,
        embeddingsWritten: 0,
        errorMessage,
      });

      throw error;
    }

    await reportProgress("Index complete", 100);
    process.stderr.write("[t] TOTAL: " + (Date.now() - _T0) + "ms\n");

    return {
      workspaceId: workspace.id,
      filesScanned: files.length,
      filesUpdated,
      chunksWritten,
      embeddingsWritten: 0,
      embeddingFailures: 0,
      maxFileBytes,
      maxCodeFileBytes: Math.min(maxCodeFileBytes, maxFileBytes),
      skippedLargeFiles: skippedLargeFiles.sort((left, right) =>
        left.path.localeCompare(right.path),
      ),
    };
  } catch (error) {
    if (registry && claimedWorkspaceId && indexingOwnerToken) {
      try {
        await invalidatePartialGraph();
        await registry.failIndexing(
          claimedWorkspaceId,
          indexingOwnerToken,
          error instanceof Error ? error.message : String(error),
        );
      } catch {
        // Preserve the original error; the finally block retries lease release.
      }
    }
    throw error;
  } finally {
    if (indexingHeartbeat) clearInterval(indexingHeartbeat);
    if (registry && indexingClaimed && claimedWorkspaceId) {
      try {
        await registry.releaseIndexing(
          claimedWorkspaceId,
          indexingOwnerToken!,
          "Indexing aborted before completion",
        );
      } catch {
        // Preserve the original indexing error if registry cleanup fails.
      }
    }
  }
}

// ── Background FTS tracking ──
// When FTS is building in background, code_query should wait for it.
const _ftsBuildingWorkspaces = new Map<string, boolean>();

export async function waitForFts(workspaceId: string): Promise<void> {
  // Poll until background FTS build finishes (typically <3s)
  let waited = 0;
  while (_ftsBuildingWorkspaces.has(workspaceId) && waited < 10000) {
    await new Promise((r) => setTimeout(r, 100));
    waited += 100;
  }
}

// ── Lazy graph builder ──
// Called on first graph_neighbors/code_context query.
// Re-parses files with parseDocument (TS/JS/Markdown/config) and native
// batch (Python/Go/Rust), inserts graph nodes + edges + call edges.
// One-time cost (~5s for 2K files). Subsequent queries use cached graph.

/**
 * Build graph artifacts for one captured index generation. Graph lifecycle
 * state is intentionally owned by graph-service.ts; this function only
 * persists nodes and edges for the root resolved by that service.
 */
export async function buildGraphGeneration(
  _workspaceId: string,
  rootPath: string,
  _generation: number,
  buildEpoch: number,
): Promise<{ nodeCount: number; edgeCount: number; published: boolean }> {
  const _graphStart = Date.now();

  const repo = createWorkspaceRepository(rootPath);
  const settings = getDefaultSettings();
  const targetTokens = settings.chunking.targetTokens;
  const overlapTokens = settings.chunking.overlapTokens;

  // Get all documents from DB
  const documents = await repo.listDocuments();
  const graphDocs = documents.filter(
    (d) => d.kind === "code" || d.kind === "markdown" || d.kind === "config",
  );

  if (graphDocs.length === 0) {
    process.stderr.write(`[t] graph-build: 0 docs (${Date.now() - _graphStart}ms)\n`);
    const published = repo.replaceGraphArtifacts({ buildEpoch, nodes: [], edges: [] });
    return { nodeCount: 0, edgeCount: 0, published };
  }

  // Read file contents
  const sizeLimits = await resolveFileSizeLimits();

  // Split documents: native-parseable (python/go/rust/ruby/csharp/cpp/java) vs registry-parseable
  const NATIVE_LANGS = new Set(["python", "go", "rust", "ruby", "csharp", "cpp", "java"]);
  const nativeDocs: typeof graphDocs = [];
  const registryDocs: typeof graphDocs = [];
  for (const doc of graphDocs) {
    const lang = doc.language ?? inferDocumentKind(doc.path).language ?? "text";
    if (doc.kind === "code" && NATIVE_LANGS.has(lang)) {
      nativeDocs.push(doc);
    } else {
      registryDocs.push(doc);
    }
  }

  // ── Parse registry docs (TS/JS/Markdown/config) with parseDocument ──
  type ParsedFile = {
    filePath: string;
    language: string | null;
    kind: string;
    parser: string;
    definedSymbols: Array<{
      name: string;
      symbolType: string;
      type: string;
      exported: boolean;
      startLine?: number;
      endLine?: number;
      receiver?: string;
      heritage?: Array<{ kind: "extends" | "implements"; target: string }>;
      /** Decorator names as written (`Component`, `Injectable`); TS/JS and Python. */
      decorators?: string[];
      /** Angular `@Component` classes: the element selector and template file. */
      component?: { selector?: string; templateUrl?: string; fields?: Record<string, string> };
      /** Java, C# and C++ callables: parameters a call must / may pass (-1 = any). */
      paramMin?: number;
      paramMax?: number;
    }>;
    importPaths: string[];
    calledIdentifiers: string[];
    callExpressions: Array<{
      callerName: string;
      calleeName: string;
      start?: number;
      shadowedLocal?: boolean;
      receiverType?: string;
      /** Java, C# and C++: arguments the call passes. */
      argCount?: number;
      /** Java, C# and C++: 1-based line of the call. */
      line?: number;
    }>;
    importBindings?: ImportBinding[];
    exportBindings?: ExportBinding[];
  };

  const parsedFiles = new Map<string, ParsedFile>();

  for (const doc of registryDocs) {
    // Try cache first — skip re-parsing if content_hash matches and the
    // parser version is current (cache invalidation on parser logic change).
    const cached = repo.getParsedDocument(doc.id);
    if (
      cached &&
      cached.contentHash === doc.contentHash &&
      (cached.parserVersion === PARSER_VERSION_OXC ||
        cached.parserVersion === PARSER_VERSION_FALLBACK)
    ) {
      const cachedImports = parseCachedImports(cached.imports);
      parsedFiles.set(doc.path, {
        filePath: doc.path,
        language: doc.language,
        kind: doc.kind,
        parser: "cached",
        definedSymbols: cached.symbols ? JSON.parse(cached.symbols) : [],
        importPaths: cachedImports.paths,
        calledIdentifiers: cached.calledIdentifiers ? JSON.parse(cached.calledIdentifiers) : [],
        callExpressions: cached.calls ? JSON.parse(cached.calls) : [],
        importBindings: cachedImports.importBindings,
        exportBindings: cachedImports.exportBindings,
      });
      continue;
    }

    try {
      const content = await readFileWithinLimit(
        doc.absolutePath,
        fileSizeLimitFor(doc.path, sizeLimits),
      );
      const parsed = await parseDocument({
        relativePath: doc.path,
        absolutePath: doc.absolutePath,
        content,
        targetTokens,
        overlapTokens,
      });
      parsedFiles.set(doc.path, {
        filePath: doc.path,
        language: parsed.language,
        kind: parsed.kind,
        parser: parsed.parser,
        definedSymbols: parsed.definedSymbols,
        importPaths: parsed.importPaths,
        calledIdentifiers: parsed.calledIdentifiers,
        callExpressions: parsed.callExpressions,
        importBindings: parsed.importBindings,
        exportBindings: parsed.exportBindings,
      });
      // Cache the parse result so future graph builds skip re-parsing.
      repo.insertParsedDocument({
        documentId: doc.id,
        contentHash: doc.contentHash,
        symbols: JSON.stringify(parsed.definedSymbols ?? []),
        imports: serializeCachedImports(
          parsed.importPaths ?? [],
          parsed.importBindings,
          parsed.exportBindings,
        ),
        calls: JSON.stringify(parsed.callExpressions ?? []),
        calledIdentifiers: JSON.stringify(parsed.calledIdentifiers ?? []),
        parserVersion: parserVersionFor(parsed.parser),
      });
    } catch {
      /* file may have been deleted */
    }
  }

  // ── Parse native docs (Python/Go/Rust/Ruby/Java) with native batch, fallback to parseDocument ──
  if (nativeDocs.length > 0) {
    // Resolve the native parser capability once. The expected cache version
    // for native-language docs depends on this: `PARSER_VERSION_NATIVE` when the native
    // extension is available, `PARSER_VERSION_FALLBACK` when it is not (the fallback
    // parser would re-parse them). A cache row is only reused when both the
    // content hash AND this expected version match.
    const nativeCapability = resolveNativeParser();
    const expectedNativeVersion = nativeCapability
      ? PARSER_VERSION_NATIVE
      : PARSER_VERSION_FALLBACK;

    // Serve cached native docs first; only batch-parse the misses.
    const nativeToParse: typeof nativeDocs = [];
    for (const doc of nativeDocs) {
      const cached = repo.getParsedDocument(doc.id);
      if (
        cached &&
        cached.contentHash === doc.contentHash &&
        cached.parserVersion === expectedNativeVersion
      ) {
        const cachedImports = parseCachedImports(cached.imports);
        parsedFiles.set(doc.path, {
          filePath: doc.path,
          language: doc.language,
          kind: doc.kind,
          parser: "cached",
          definedSymbols: cached.symbols ? JSON.parse(cached.symbols) : [],
          importPaths: cachedImports.paths,
          calledIdentifiers: cached.calledIdentifiers ? JSON.parse(cached.calledIdentifiers) : [],
          callExpressions: cached.calls ? JSON.parse(cached.calls) : [],
          importBindings: cachedImports.importBindings,
        });
      } else {
        nativeToParse.push(doc);
      }
    }

    if (nativeCapability?.parseCodeBatch && nativeToParse.length > 0) {
      const batchItems: Array<{ language: string; content: string }> = [];
      const batchDocPaths: string[] = [];
      for (const doc of nativeToParse) {
        try {
          const content = await readFileWithinLimit(
            doc.absolutePath,
            fileSizeLimitFor(doc.path, sizeLimits),
          );
          const lang = doc.language ?? inferDocumentKind(doc.path).language ?? "text";
          batchItems.push({ language: nativeBatchLanguage(lang, doc.path), content });
          batchDocPaths.push(doc.path);
        } catch {
          /* file may have been deleted */
        }
      }

      if (batchItems.length > 0) {
        const nativeResults = nativeCapability.parseCodeBatch(batchItems);
        for (let i = 0; i < nativeResults.length; i++) {
          const nr = nativeResults[i];
          if (!nr) continue;
          const filePath = batchDocPaths[i];
          const doc = nativeToParse.find((d) => d.path === filePath)!;
          const lang = doc.language ?? inferDocumentKind(doc.path).language ?? "text";
          const definedSymbols = nr.symbols.map((s) => ({
            name: s.name,
            symbolType: s.symbolType,
            type: s.symbolType,
            exported: s.exported,
            startLine: s.startLine,
            endLine: s.endLine,
            ...(s.receiver ? { receiver: s.receiver } : {}),
            ...(s.paramMin != null ? { paramMin: s.paramMin, paramMax: s.paramMax ?? -1 } : {}),
          }));
          // Python keeps qualified call names + every call; bindings and
          // shadow marks are derived in TypeScript so the native result
          // shape stays unchanged. Calls ride through the shared imports
          // envelope so cached native rows keep their bindings. Ruby, Rust,
          // and C# are also uncapped; Rust calls carry the same shadow marker.
          const isPython = lang === "python";
          const isRuby = lang === "ruby";
          const isRust = lang === "rust";
          const isCpp = lang === "cpp";
          const isJava = lang === "java";
          const callExpressions =
            lang === "go" || isPython || isRuby || isRust || lang === "csharp" || isCpp || isJava
              ? nr.callExpressions
              : nr.callExpressions.slice(0, 20);
          if (isPython) {
            markPythonCallShadowing(batchItems[i].content, definedSymbols, callExpressions);
            attachPythonBases(batchItems[i].content, definedSymbols);
          }
          if (isRust) {
            addRustMacroCalls(batchItems[i].content, definedSymbols, callExpressions);
            markRustCallShadowing(batchItems[i].content, definedSymbols, callExpressions);
          }
          const importBindings = isPython
            ? extractPythonBindings(batchItems[i].content, definedSymbols)
            : undefined;
          parsedFiles.set(filePath, {
            filePath,
            language: lang,
            kind: "code",
            parser: "tree-sitter-native",
            definedSymbols,
            importPaths: nr.importPaths,
            calledIdentifiers: nr.calledIdentifiers,
            callExpressions,
            importBindings,
          });
          // Cache the native parse result.
          repo.insertParsedDocument({
            documentId: doc.id,
            contentHash: doc.contentHash,
            symbols: JSON.stringify(definedSymbols),
            imports: serializeCachedImports(nr.importPaths ?? [], importBindings, undefined),
            calls: JSON.stringify(callExpressions),
            calledIdentifiers: JSON.stringify(nr.calledIdentifiers ?? []),
            parserVersion: PARSER_VERSION_NATIVE,
          });
        }
      }
    }

    // Fallback: parse native docs that weren't handled by native batch
    for (const doc of nativeToParse) {
      if (parsedFiles.has(doc.path)) continue;
      try {
        const content = await readFileWithinLimit(
          doc.absolutePath,
          fileSizeLimitFor(doc.path, sizeLimits),
        );
        const parsed = await parseDocument({
          relativePath: doc.path,
          absolutePath: doc.absolutePath,
          content,
          targetTokens,
          overlapTokens,
        });
        parsedFiles.set(doc.path, {
          filePath: doc.path,
          language: parsed.language,
          kind: parsed.kind,
          parser: parsed.parser,
          definedSymbols: parsed.definedSymbols,
          importPaths: parsed.importPaths,
          calledIdentifiers: parsed.calledIdentifiers,
          callExpressions: parsed.callExpressions,
        });
        // Cache the fallback parse result.
        repo.insertParsedDocument({
          documentId: doc.id,
          contentHash: doc.contentHash,
          symbols: JSON.stringify(parsed.definedSymbols ?? []),
          imports: serializeCachedImports(
            parsed.importPaths ?? [],
            parsed.importBindings,
            parsed.exportBindings,
          ),
          calls: JSON.stringify(parsed.callExpressions ?? []),
          calledIdentifiers: JSON.stringify(parsed.calledIdentifiers ?? []),
          parserVersion: parserVersionFor(parsed.parser),
        });
      } catch {
        /* file may have been deleted */
      }
    }
  }

  if (parsedFiles.size === 0) {
    process.stderr.write(`[t] graph-build: 0 parsed (${Date.now() - _graphStart}ms)\n`);
    const published = repo.replaceGraphArtifacts({ buildEpoch, nodes: [], edges: [] });
    return { nodeCount: 0, edgeCount: 0, published };
  }

  // ── Build known files set for import resolution ──
  const knownFiles = graphDocs.map((d) => ({
    relativePath: d.path,
    absolutePath: d.absolutePath,
  }));
  const resolver = createWorkspaceFileResolver(rootPath, knownFiles);
  const tsResolver = createTypeScriptModuleResolver({
    workspaceRoot: rootPath,
    workspaceRelativeFor: resolver.workspaceRelativeFor,
    knownFiles: knownFiles.map((file) => file.relativePath),
  });

  // Go module/package resolution is reconstructed from go.mod and source at
  // graph-build time; see docs/agent-devkit/changes/archive/2026-10-20-39-go-indexing-accuracy.
  const goFiles = [...parsedFiles.keys()].filter((p) => parsedFiles.get(p)?.language === "go");
  const goResolver: GoResolver | null =
    goFiles.length > 0 ? createGoResolver({ workspaceRoot: rootPath, goFiles }) : null;

  // Python call resolution runs entirely on parsed data — symbols and
  // import bindings per file plus the workspace .py file set; see
  // docs/agent-devkit/changes/2026-10-20-39-python-index-accuracy.
  const pythonFiles = [...parsedFiles.keys()].filter(
    (p) => parsedFiles.get(p)?.language === "python",
  );
  const pythonResolver: PythonResolver | null =
    pythonFiles.length > 0
      ? createPythonResolver({
          pythonFiles,
          symbolsFor: (file) => parsedFiles.get(file)?.definedSymbols,
          bindingsFor: (file) => parsedFiles.get(file)?.importBindings,
        })
      : null;

  const uniqueImportTargets = new Map<string, Set<string>>();
  const uniqueExportTargets = new Map<string, Set<string>>();
  const dartPackages = new Map<string, string | null>();
  /** Nearest directory at or above `dir` holding a pubspec.yaml ("" for the root). */
  const dartPackageOf = (dir: string): string | null => {
    const key = dir === "." ? "" : dir;
    const cached = dartPackages.get(key);
    if (cached !== undefined) return cached;
    let found: string | null = null;
    if (fsSync.existsSync(path.join(rootPath, key, "pubspec.yaml"))) found = key;
    else if (key !== "") found = dartPackageOf(path.posix.dirname(key));
    dartPackages.set(key, found);
    return found;
  };

  // Zig, PHP, Kotlin, Swift, C and Dart: unique-only resolution over their own symbols
  // (C also reaches C++-parsed headers) — see unique-resolver.ts.
  const uniqueResolverFiles = [...parsedFiles.keys()].filter((p) => {
    const language = parsedFiles.get(p)?.language ?? "";
    return UNIQUE_RESOLVER_LANGUAGES.has(language) || language === "cpp";
  });
  const uniqueResolver = uniqueResolverFiles.some((p) =>
    UNIQUE_RESOLVER_LANGUAGES.has(parsedFiles.get(p)?.language ?? ""),
  )
    ? createUniqueResolver(
        uniqueResolverFiles.flatMap((file) => {
          const parsed = parsedFiles.get(file);
          return (parsed?.definedSymbols ?? []).map((s) => ({
            filePath: file,
            language: parsed?.language ?? "",
            name: s.name,
            symbolType: s.symbolType,
          }));
        }),
        {
          importsOf: (file) => {
            let targets = uniqueImportTargets.get(file);
            if (!targets) {
              targets = new Set(
                (parsedFiles.get(file)?.importPaths ?? [])
                  .map((specifier) => resolveModuleSpecifier(file, specifier))
                  .filter((target): target is string => target !== null),
              );
              uniqueImportTargets.set(file, targets);
            }
            return targets;
          },
          exportsOf: (file) => {
            let targets = uniqueExportTargets.get(file);
            if (!targets) {
              targets = new Set();
              if (parsedFiles.get(file)?.language === "dart") {
                let source = "";
                try {
                  const absolute = path.join(rootPath, file);
                  if (fsSync.statSync(absolute).size <= fileSizeLimitFor(file, sizeLimits)) {
                    source = fsSync.readFileSync(absolute, "utf8");
                  }
                } catch {
                  // Unreadable files re-export nothing.
                }
                for (const match of source.matchAll(DART_EXPORT_DIRECTIVE)) {
                  const target = resolveModuleSpecifier(file, match[1]!);
                  if (target) targets.add(target);
                }
              }
              uniqueExportTargets.set(file, targets);
            }
            return targets;
          },
          packageOf: (file) => dartPackageOf(path.posix.dirname(file)),
        },
      )
    : null;

  // Ruby call resolution is scope-aware: bare calls bind to a unique method
  // of the caller's own class/module (across reopened-class files) then to a
  // unique top-level method; ::-qualified callees walk the caller's lexical
  // scopes. See docs/agent-devkit/changes/archive/2026-10-20-39-ruby-native-indexing.
  const rubyFiles = [...parsedFiles.keys()].filter((p) => parsedFiles.get(p)?.language === "ruby");
  const rubyResolver: RubyResolver | null =
    rubyFiles.length > 0
      ? createRubyResolver({
          symbols: rubyFiles.flatMap((file) =>
            (parsedFiles.get(file)?.definedSymbols ?? []).map((s) => ({
              filePath: file,
              name: s.name,
              symbolType: s.symbolType,
            })),
          ),
        })
      : null;

  // Rust call resolution is crate/module-aware: `crate`/`self`/`super`
  // paths, `use` bindings, package-library names, and supported method forms
  // resolve to unique in-crate symbols only — see rust-resolver.ts.
  const rustFiles = [...parsedFiles.keys()].filter((p) => parsedFiles.get(p)?.language === "rust");
  const rustResolver: RustResolver | null =
    rustFiles.length > 0
      ? createRustResolver(
          rustFiles.map((file) => {
            const parsed = parsedFiles.get(file);
            return {
              filePath: file,
              symbols: (parsed?.definedSymbols ?? []).map((s) => ({
                ...s,
                type: s.symbolType,
              })),
              importPaths: parsed?.importPaths ?? [],
            };
          }),
          [...parsedFiles.keys()],
          rootPath,
        )
      : null;

  // C++ translation-unit resolution: quoted includes build a per-file
  // visibility closure; calls resolve to unique targets visible from the
  // translation unit — see cpp-resolver.ts.
  const cppFiles = [...parsedFiles.keys()].filter((p) => parsedFiles.get(p)?.language === "cpp");
  const cppResolver: CppResolver | null =
    cppFiles.length > 0
      ? createCppResolver({
          cppFiles,
          symbolsFor: (file) => parsedFiles.get(file)?.definedSymbols ?? [],
          importPathsFor: (file) => parsedFiles.get(file)?.importPaths ?? [],
          workspaceRelativeFor: resolver.workspaceRelativeFor,
          workspaceRoot: rootPath,
        })
      : null;

  // C# call resolution is namespace/using-aware with project-root scoping —
  // see csharp-resolver.ts. Same-type partial calls, explicitly qualified
  // calls, and uniquely bound using-static calls resolve, overloads by
  // argument count; everything else (variable receivers, inherited members,
  // ambiguous or cross-root-duplicate identities, external names) produces
  // no edge.
  const csharpFiles = [...parsedFiles.keys()].filter(
    (p) => parsedFiles.get(p)?.language === "csharp",
  );
  const csharpResolver: CSharpResolver | null =
    csharpFiles.length > 0
      ? createCSharpResolver(
          csharpFiles.map((file) => {
            const parsed = parsedFiles.get(file);
            return {
              filePath: file,
              symbols: (parsed?.definedSymbols ?? []).map((s) => ({
                ...s,
                type: s.symbolType,
              })),
              importPaths: parsed?.importPaths ?? [],
            };
          }),
          rootPath,
        )
      : null;

  // Java call resolution is package/type/member-aware: package identity,
  // enclosing-type members, explicit single-type and static imports, and
  // same-package types resolve unique workspace targets only — see
  // java-resolver.ts.
  const javaFiles = [...parsedFiles.keys()].filter((p) => parsedFiles.get(p)?.language === "java");
  const javaResolver: JavaResolver | null =
    javaFiles.length > 0
      ? createJavaResolver(
          javaFiles.map((file) => {
            const parsed = parsedFiles.get(file);
            return {
              filePath: file,
              symbols: (parsed?.definedSymbols ?? []).map((sym) => ({
                name: sym.name,
                symbolType: sym.symbolType,
                paramMin: sym.paramMin,
                paramMax: sym.paramMax,
              })),
              importPaths: parsed?.importPaths ?? [],
            };
          }),
        )
      : null;

  // ── Build nodes ──
  const allNodeInputs: Array<{ type: string; label: string; refId?: string; metadata?: string }> =
    [];
  const allEdges: Array<{ fromNodeId: string; toNodeId: string; type: string; metadata?: string }> =
    [];
  const symbolNodeIdsByFileAndName = new Map<string, string>();
  // C# occurrence routing: `${file}\0${emissionIndex}` -> node id, so same
  // (file,label) symbols (same-named members in one file) map to their own
  // graph node instead of collapsing to the label's last writer.
  const symbolNodeIdsByFileAndIndex = new Map<string, string>();
  const pendingCallEdges: Array<{
    callerName: string;
    calleeName: string;
    filePath: string;
    start?: number;
    shadowedLocal?: boolean;
    receiverType?: string;
    argCount?: number;
    line?: number;
  }> = [];

  // Map: filePath -> { fileNodeIdx, symNodeStart, symCount }
  const _symMeta: Array<{
    filePath: string;
    fileNodeIdx: number;
    symNodeStart: number;
    symCount: number;
  }> = [];

  const docByPath = new Map(graphDocs.map((doc) => [doc.path, doc]));

  for (const [filePath, parsed] of parsedFiles) {
    const doc = docByPath.get(filePath);
    if (!doc) continue;
    const language = parsed.language ?? doc.language ?? "text";
    if (language === "go" && isGoVendorPath(filePath)) continue;

    // Load chunks for this document to map symbolName -> chunkId. Same-named
    // symbols in one file (overloads, #if/#else bodies) each keep their own
    // chunk, matched by the symbol's start line.
    const chunks = await repo.getChunksByDocument(doc.id);
    const chunkIdBySymbolName = new Map<string, string>();
    const chunkIdBySymbolStart = new Map<string, string>();
    for (const chunk of chunks) {
      try {
        const meta = JSON.parse(chunk.metadata);
        if (meta.symbolName) {
          chunkIdBySymbolName.set(meta.symbolName, chunk.id);
          const start = meta.symbolStartLine ?? meta.startLine;
          if (typeof start === "number") {
            // The last part of a split symbol wins, as for chunkIdBySymbolName.
            chunkIdBySymbolStart.set(`${meta.symbolName}\0${start}`, chunk.id);
          }
        }
      } catch {
        /* ignore malformed metadata */
      }
    }

    // File node
    const fileNodeIdx = allNodeInputs.length;
    allNodeInputs.push({
      type: "file",
      label: filePath,
      refId: doc.id,
      metadata: JSON.stringify({ path: filePath, language }),
    });

    // Symbol nodes (cap 30 for non-OXC languages; Go, Python, Ruby, Rust, C#,
    // C++, Java and SQL are uncapped, so a schema's 31st table can be looked up).
    const isOxcFile = OXC_GRAPH_LANGUAGES.has(language);
    const uncapped =
      isOxcFile ||
      language === "go" ||
      language === "python" ||
      language === "ruby" ||
      language === "rust" ||
      language === "csharp" ||
      language === "cpp" ||
      language === "java" ||
      language === "sql" ||
      // An Angular template's calls are kept whole (see resolveAngularTemplateCall).
      language === "html" ||
      UNIQUE_RESOLVER_LANGUAGES.has(language);
    const symbols = uncapped ? parsed.definedSymbols : parsed.definedSymbols.slice(0, 30);
    const symNodeStart = allNodeInputs.length;
    for (const sym of symbols) {
      const refId =
        (typeof sym.startLine === "number"
          ? chunkIdBySymbolStart.get(`${sym.name}\0${sym.startLine}`)
          : undefined) ??
        chunkIdBySymbolName.get(sym.name) ??
        null;
      allNodeInputs.push({
        type: "symbol",
        label: sym.name,
        refId: refId ?? undefined,
        metadata: JSON.stringify({
          // Node metadata keeps the public kind vocabulary; internal
          // static_* markers only live in parsed_documents.symbols.
          symbolType: publicSymbolKind(sym.symbolType),
          filePath,
          language,
          parser: parsed.parser,
          ...(sym.decorators?.length ? { decorators: sym.decorators } : {}),
        }),
      });
    }

    // Call expressions (cap 20 for non-OXC languages; Go, Python, Ruby,
    // Rust, and C# uncapped)
    const callExpressions = uncapped ? parsed.callExpressions : parsed.callExpressions.slice(0, 20);
    for (const call of callExpressions) {
      pendingCallEdges.push({
        callerName: call.callerName,
        calleeName: call.calleeName,
        filePath,
        start: call.start,
        shadowedLocal: call.shadowedLocal,
        receiverType: call.receiverType,
        argCount: call.argCount,
        line: call.line,
      });
    }

    _symMeta.push({ filePath, fileNodeIdx, symNodeStart, symCount: symbols.length });
  }

  // Generate IDs in memory so nodes and edges can be atomically swapped into
  // the live graph only after the complete snapshot has been assembled.
  const nodeIds: string[] = allNodeInputs.map(() => crypto.randomUUID());

  // ── Build edges ──
  // Maps for node lookup
  const fileNodeIdsByPath = new Map<string, string>();
  // Java, C# and C++: `${file}\0${label}` -> every symbol with that label
  // (overloads), so a call's line picks the caller occurrence it sits in.
  const overloadedCallers = new Map<
    string,
    Array<{ index: number; startLine: number; endLine: number }>
  >();
  for (const meta of _symMeta) {
    const fileNodeId = nodeIds[meta.fileNodeIdx];
    if (fileNodeId) fileNodeIdsByPath.set(meta.filePath, fileNodeId);
    const fileSymbols = OVERLOAD_LANGUAGES.has(parsedFiles.get(meta.filePath)?.language ?? "")
      ? parsedFiles.get(meta.filePath)?.definedSymbols
      : undefined;
    if (fileSymbols) {
      const byLabel = new Map<
        string,
        Array<{ index: number; startLine: number; endLine: number }>
      >();
      for (let si = 0; si < meta.symCount; si++) {
        const sym = fileSymbols[si];
        if (!sym || typeof sym.startLine !== "number") continue;
        const list = byLabel.get(sym.name) ?? [];
        list.push({ index: si, startLine: sym.startLine, endLine: sym.endLine ?? sym.startLine });
        byLabel.set(sym.name, list);
      }
      for (const [label, list] of byLabel) {
        if (list.length > 1) overloadedCallers.set(`${meta.filePath}\0${label}`, list);
      }
    }

    for (let si = 0; si < meta.symCount; si++) {
      const symNodeId = nodeIds[meta.symNodeStart + si];
      symbolNodeIdsByFileAndName.set(
        `${meta.filePath}\0${allNodeInputs[meta.symNodeStart + si].label}`,
        symNodeId,
      );
      symbolNodeIdsByFileAndIndex.set(`${meta.filePath}\0${si}`, symNodeId);
      if (fileNodeId && symNodeId && fileNodeId !== symNodeId) {
        allEdges.push({ fromNodeId: fileNodeId, toNodeId: symNodeId, type: "defines" });
      }
    }
  }

  // Import edges
  for (const [filePath, parsed] of parsedFiles) {
    const importerNode = fileNodeIdsByPath.get(filePath);
    if (!importerNode) continue;
    const seenTargets = new Set<string>();
    for (const importPath of parsed.importPaths) {
      const targetPath = resolveModuleSpecifier(filePath, importPath);
      if (!targetPath) continue;
      if (seenTargets.has(targetPath)) continue; // deduplicate
      seenTargets.add(targetPath);
      const targetNode = fileNodeIdsByPath.get(targetPath);
      if (!targetNode || targetNode === importerNode) continue;
      allEdges.push({ fromNodeId: importerNode, toNodeId: targetNode, type: "imports" });
    }
  }

  // Go symbol type lookup: `${file}\0${name}` -> symbolType, for the Go
  // resolver's package-level-function check.
  const goSymbolTypes = new Map<string, string>();
  // Go methods by `${dir}\0${Type}\0${method}` (generic arguments dropped)
  // and by bare method name, for receiver-typed and name-only resolution.
  const goMethodTargets = new Map<string, string[]>();
  const goMethodsByName = new Map<
    string,
    Array<{ dir: string; typeName: string; id: string; test: boolean }>
  >();
  for (const meta of _symMeta) {
    const filePath = meta.filePath;
    for (let si = 0; si < meta.symCount; si++) {
      const input = allNodeInputs[meta.symNodeStart + si];
      if (!input.metadata?.includes('"language":"go"')) continue;
      goSymbolTypes.set(`${filePath}\0${input.label}`, JSON.parse(input.metadata).symbolType);
      const sep = input.label.indexOf("::");
      if (sep <= 0) continue;
      const id = nodeIds[meta.symNodeStart + si];
      if (!id) continue;
      const rawDir = path.posix.dirname(filePath);
      const dir = rawDir === "." ? "" : rawDir;
      const typeName = input.label.slice(0, sep).replace(/\[.*$/, "");
      const method = input.label.slice(sep + 2);
      const key = `${dir}\0${typeName}\0${method}`;
      goMethodTargets.set(key, [...(goMethodTargets.get(key) ?? []), id]);
      if (filePath.split("/").some((part) => /^(?:testdata|_.*)$/.test(part))) continue;
      const list = goMethodsByName.get(method) ?? [];
      list.push({ dir, typeName, id, test: filePath.endsWith("_test.go") });
      goMethodsByName.set(method, list);
    }
  }

  // Call edges
  const globalSymbolNodes = new Map<string, string>();
  for (const [key, nodeId] of symbolNodeIdsByFileAndName) {
    const label = key.slice(key.indexOf("\0") + 1);
    if (!globalSymbolNodes.has(label)) globalSymbolNodes.set(label, nodeId);
  }

  // ── OXC module-binding resolution maps ──
  // Cross-file OXC-language calls resolve through static ESM imports and
  // CommonJS require bindings to unique module exports; a same-name global
  // symbol is never substituted for a missing or ambiguous import target.
  // TypeScript callers may reach any OXC-family target; JavaScript callers
  // keep the JS-only target policy (the JS→TS guard below).
  const bindingsByFile = new Map<string, Map<string, ImportBinding[]>>();
  const exportsByFile = new Map<string, ExportBinding[]>();
  for (const [filePath, parsed] of parsedFiles) {
    if (!OXC_GRAPH_LANGUAGES.has(parsed.language ?? "")) continue;
    if (parsed.importBindings?.length) {
      const byLocal = new Map<string, ImportBinding[]>();
      for (const binding of parsed.importBindings) {
        const list = byLocal.get(binding.local) ?? [];
        list.push(binding);
        byLocal.set(binding.local, list);
      }
      bindingsByFile.set(filePath, byLocal);
    }
    if (parsed.exportBindings?.length) exportsByFile.set(filePath, parsed.exportBindings);
  }

  /** Pick the import binding that applies at a call site: the innermost
   *  function-local `require` scope containing the call's byte offset wins,
   *  else the module-scope binding. */
  function findImportBinding(
    filePath: string,
    local: string,
    callStart: number | undefined,
  ): ImportBinding | undefined {
    const list = bindingsByFile.get(filePath)?.get(local);
    if (!list) return undefined;
    let moduleScope: ImportBinding | undefined;
    let best: ImportBinding | undefined;
    let bestSize = Infinity;
    for (const binding of list) {
      if (binding.scopeStart === undefined || binding.scopeEnd === undefined) {
        moduleScope ??= binding;
        continue;
      }
      if (
        callStart !== undefined &&
        binding.scopeStart <= callStart &&
        callStart <= binding.scopeEnd
      ) {
        const size = binding.scopeEnd - binding.scopeStart;
        if (size < bestSize) {
          best = binding;
          bestSize = size;
        }
      }
    }
    return best ?? moduleScope;
  }

  /** Resolve a module specifier with the resolver matching the language of
   *  the file that contains it: tsconfig-aware for TS/TSX, the workspace
   *  resolver for everything else. */
  function resolveModuleSpecifier(fromFile: string, specifier: string): string | null {
    const language = parsedFiles.get(fromFile)?.language ?? "";
    // C# importPaths carry full using-directive text — only a binding that
    // resolves to exactly one in-workspace file produces an imports edge.
    // The generic resolver returns null for non-relative specifiers anyway;
    // routing here keeps that guarantee explicit.
    if (language === "csharp") return csharpResolver?.resolveImport(fromFile, specifier) ?? null;
    if (language === "cpp") return cppResolver?.resolveImport(fromFile, specifier) ?? null;
    // Component scripts resolve like TypeScript: their projects map aliases
    // such as `@/` in tsconfig.json.
    if (TS_GRAPH_LANGUAGES.has(language) || COMPONENT_LANGUAGES.has(language)) {
      return tsResolver.resolve(fromFile, specifier);
    }
    // Java imports are package paths, not filesystem paths — only explicit
    // single-type/static imports that resolve to a unique workspace type
    // produce an imports edge; wildcards and external packages return null.
    if (language === "java") return javaResolver?.resolveImport(fromFile, specifier) ?? null;
    // Kotlin imports name a package member (`shop.util.Money`), not a file.
    if (language === "kotlin")
      return uniqueResolver?.resolvePackageImport(specifier, language) ?? null;
    return resolver.resolveImport(fromFile, specifier, language);
  }

  /**
   * Collect (filePath, symbolName) candidates an export name resolves to in a
   * module file. `local` and `reexport` entries that match the name take
   * precedence over wildcard `star` re-exports (ESM semantics); more than one
   * explicit match or more than one distinct star target means the export is
   * ambiguous and contributes nothing. `visited` guards re-export cycles.
   */
  function collectModuleExports(
    moduleFile: string,
    exportName: string,
    visited: Set<string>,
  ): Array<{ filePath: string; symbolName: string }> {
    const visitKey = `${moduleFile}\0${exportName}`;
    if (visited.has(visitKey)) return [];
    visited.add(visitKey);
    const entries = exportsByFile.get(moduleFile);
    if (!entries) return [];
    const matched: ExportBinding[] = [];
    const seenMatch = new Set<string>();
    const stars: ExportBinding[] = [];
    for (const entry of entries) {
      // Type-only exports never resolve a `calls` target.
      if (entry.typeOnly) continue;
      if (entry.kind === "star") {
        stars.push(entry);
      } else if (entry.name === exportName) {
        // `exports.f = f; module.exports.f = f` yields identical entries —
        // dedupe by target so only genuinely different definitions conflict.
        const key = `${entry.kind}\0${entry.local ?? ""}\0${entry.module ?? ""}\0${entry.imported ?? ""}`;
        if (seenMatch.has(key)) continue;
        seenMatch.add(key);
        matched.push(entry);
      }
    }
    if (matched.length > 1) return []; // ambiguous duplicate export
    if (matched.length === 1) {
      const entry = matched[0];
      if (entry.kind === "local" && entry.local) {
        if (symbolNodeIdsByFileAndName.has(`${moduleFile}\0${entry.local}`)) {
          return [{ filePath: moduleFile, symbolName: entry.local }];
        }
        // `export { x }` where `x` is itself an import binding forwards to
        // the bound module's export (`import {x} from "./m"; export {x}`).
        const forwarded = bindingsByFile
          .get(moduleFile)
          ?.get(entry.local)
          ?.find((b) => b.scopeStart === undefined);
        if (forwarded && !forwarded.typeOnly && forwarded.imported !== "*") {
          const target = resolveModuleSpecifier(moduleFile, forwarded.module);
          return target ? collectModuleExports(target, forwarded.imported, visited) : [];
        }
        return [];
      }
      if (entry.kind === "reexport" && entry.module && entry.imported) {
        const target = resolveModuleSpecifier(moduleFile, entry.module);
        return target ? collectModuleExports(target, entry.imported, visited) : [];
      }
      return [];
    }
    // `export *` forwards named exports only — never `default`.
    if (exportName === "default") return [];
    const candidates: Array<{ filePath: string; symbolName: string }> = [];
    for (const star of stars) {
      const target = star.module ? resolveModuleSpecifier(moduleFile, star.module) : null;
      if (target) candidates.push(...collectModuleExports(target, exportName, visited));
    }
    return candidates;
  }

  /** Resolve an export name in a module file to exactly one symbol target;
   *  returns null when unresolved or ambiguous. Results are memoized —
   *  barrel-heavy workspaces re-run the same re-export walk per call. */
  const exportResolutionCache = new Map<string, { filePath: string; symbolName: string } | null>();
  function resolveUniqueModuleExport(
    moduleFile: string,
    exportName: string,
  ): { filePath: string; symbolName: string } | null {
    const cacheKey = `${moduleFile}\0${exportName}`;
    if (exportResolutionCache.has(cacheKey)) return exportResolutionCache.get(cacheKey)!;
    const candidates = collectModuleExports(moduleFile, exportName, new Set());
    const distinct = new Map<string, { filePath: string; symbolName: string }>();
    for (const candidate of candidates) {
      distinct.set(`${candidate.filePath}\0${candidate.symbolName}`, candidate);
    }
    const resolved = distinct.size === 1 ? [...distinct.values()][0] : null;
    exportResolutionCache.set(cacheKey, resolved);
    return resolved;
  }

  /**
   * Resolve an OXC-language call expression through its file's module
   * bindings.
   * - `name()` — local bound to a named/default import or destructured
   *   require → that export in the bound workspace module.
   * - `ns.member()` — namespace import/require binding → `member` uniquely
   *   exported by the bound module.
   * - `exports.member()` / `module.exports.member()` — self-module export.
   * Anything else (external packages, computed requires, missing or
   * ambiguous exports, deeper member chains) resolves to null → no edge.
   * A JS/JSX caller whose final resolved target is not a JS/JSX file is
   * dropped — TypeScript callers may reach any OXC-family module.
   */
  function resolveOxcCallTarget(call: {
    calleeName: string;
    filePath: string;
    shadowedLocal?: boolean;
    start?: number;
  }): string | null {
    // A param/local variable with the same name shadows any import binding.
    if (call.shadowedLocal) return null;
    let moduleFile: string | null = null;
    let exportName: string | null = null;

    if (!call.calleeName.includes(".")) {
      const binding = findImportBinding(call.filePath, call.calleeName, call.start);
      if (!binding || binding.imported === "*" || binding.typeOnly) return null;
      moduleFile = resolveModuleSpecifier(call.filePath, binding.module);
      exportName = binding.imported;
    } else {
      let receiver: string;
      let member: string;
      if (call.calleeName.startsWith("module.exports.")) {
        receiver = "module.exports";
        member = call.calleeName.slice("module.exports.".length);
      } else {
        const separator = call.calleeName.indexOf(".");
        receiver = call.calleeName.slice(0, separator);
        member = call.calleeName.slice(separator + 1);
      }
      if (!member || member.includes(".")) return null;
      if (receiver === "exports" || receiver === "module.exports") {
        moduleFile = call.filePath;
      } else {
        const binding = findImportBinding(call.filePath, receiver, call.start);
        if (!binding || binding.imported !== "*" || binding.typeOnly) return null;
        moduleFile = resolveModuleSpecifier(call.filePath, binding.module);
      }
      exportName = member;
    }

    if (!moduleFile || !exportName) return null;
    const resolved = resolveUniqueModuleExport(moduleFile, exportName);
    if (!resolved) return null;
    // JavaScript callers keep the JS-only target policy: a resolved target
    // in a TypeScript (or other non-JS) module is dropped.
    const callerLanguage = parsedFiles.get(call.filePath)?.language ?? "";
    const targetLanguage = parsedFiles.get(resolved.filePath)?.language ?? "";
    if (JS_GRAPH_LANGUAGES.has(callerLanguage) && !JS_TARGET_LANGUAGES.has(targetLanguage)) {
      return null;
    }
    return symbolNodeIdsByFileAndName.get(`${resolved.filePath}\0${resolved.symbolName}`) ?? null;
  }

  /**
   * Go call resolution: `pkg.Func` resolves through the file's bound import to
   * an exported package-level function declared directly in the imported
   * package; a bare name resolves to a unique package-level function of the
   * caller's own package. A root name in the caller's function-local names
   * (receiver, params, results, `:=`/`var`/`const`) drops the package call.
   * Method calls (`x.M()`, receiver-qualified `Type::M`) resolve through the
   * value's static type when the source shows it (see goMethodCall).
   */
  const resolveGoCall = (call: {
    callerName: string;
    calleeName: string;
    filePath: string;
  }): string | null => {
    if (!goResolver) return null;
    const ctx = goResolver.contextForFile(call.filePath);
    if (!ctx?.packageName) return null;
    const rawDir = path.posix.dirname(call.filePath);
    const callerDir = rawDir === "." ? "" : rawDir;
    if (call.calleeName.includes("::")) {
      const sameFile = symbolNodeIdsByFileAndName.get(`${call.filePath}\0${call.calleeName}`);
      if (sameFile) return sameFile;
      const sep = call.calleeName.indexOf("::");
      const typeName = call.calleeName.slice(0, sep).replace(/\[.*$/, "");
      return goMethodOnType({ dir: callerDir, name: typeName }, call.calleeName.slice(sep + 2));
    }
    const locals = ctx.localNamesByCaller.get(call.callerName);

    const uniquePackageFunction = (files: string[], name: string): string | null => {
      let found: string | null = null;
      for (const file of files) {
        if (goSymbolTypes.get(`${file}\0${name}`) !== "function") continue;
        const id = symbolNodeIdsByFileAndName.get(`${file}\0${name}`);
        if (!id) continue;
        if (found) return null; // ambiguous
        found = id;
      }
      return found;
    };

    const dotIndex = call.calleeName.lastIndexOf(".");
    if (dotIndex >= 0) {
      const receiver = call.calleeName.slice(0, dotIndex);
      const member = call.calleeName.slice(dotIndex + 1);
      if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(member)) return null;
      const isPackage =
        /^[\p{L}_][\p{L}\p{N}_]*$/u.test(receiver) &&
        !locals?.has(receiver) &&
        ctx.imports.has(receiver);
      if (isPackage) {
        if (ctx.ambiguousNames.has(receiver) || !/^\p{Lu}/u.test(member)) return null;
        const target = ctx.imports.get(receiver)!;
        return uniquePackageFunction(
          goResolver.packageFiles(target.dir, target.packageName, false),
          member,
        );
      }
      if (ctx.ambiguousNames.has(receiver)) return null;
      // `binary.PutUvarint`: a package from outside the workspace.
      if (ctx.externalImports.has(receiver) && !locals?.has(receiver)) return null;
      return goMethodCall(call, callerDir, receiver, member);
    }

    if (locals?.has(call.calleeName)) return null;
    return uniquePackageFunction(
      goResolver.packageFiles(ctx.packageDir, ctx.packageName, true),
      call.calleeName,
    );
  };

  /** Method `name` on a workspace type, or on a type it embeds. */
  function goMethodOnType(
    type: { dir: string; name: string },
    name: string,
    depth = 0,
  ): string | null {
    const direct = goMethodTargets.get(`${type.dir}\0${type.name}\0${name}`);
    if (direct) return direct.length === 1 ? direct[0] : null;
    if (depth >= 2 || !goResolver) return null;
    let found: string | null = null;
    for (const inner of goResolver.embeddedTypes(type)) {
      const hit = goMethodOnType(inner, name, depth + 1);
      if (!hit) continue;
      if (found && found !== hit) return null;
      found = hit;
    }
    return found;
  }

  /**
   * `x.M()` where `x` is a value. A static type from the source (parameter,
   * `var`, composite literal, type assertion, a workspace function's result,
   * a struct field) picks `Type::M`; a type from outside the workspace or
   * conflicting bindings drop the call. With no type in sight, a method name
   * declared once in the workspace is taken when it is distinctive (camel
   * case, 8+ characters), never called on an outside type anywhere in the
   * workspace, and its package is the caller's own or one the caller imports
   * (unexported methods: the caller's own package only). A method in a
   * `_test.go` file is only reached from test files.
   */
  function goMethodCall(
    call: { callerName: string; filePath: string },
    callerDir: string,
    receiver: string,
    member: string,
  ): string | null {
    if (!goResolver) return null;
    const hint = goResolver.typeOfExpression(call.filePath, call.callerName, receiver);
    if (hint?.kind === "type") {
      const hit = goMethodOnType(hint, member);
      if (hit) return hit;
      // An interface value may hold the one workspace type with this method.
      if (!goResolver.isInterface(hint)) return null;
    } else if (hint) {
      return null;
    }
    if (member.length < 8 || !/[a-z0-9][A-Z]/.test(member)) return null;
    if (goResolver.externalMethodNames().has(member)) return null;
    const candidates = goMethodsByName.get(member);
    if (candidates?.length !== 1) return null;
    const target = candidates[0];
    // Test files are not part of the package other code builds against.
    if (target.test && !call.filePath.endsWith("_test.go")) return null;
    if (target.dir === callerDir) return target.id;
    if (!/^\p{Lu}/u.test(member)) return null;
    const ctx = goResolver.contextForFile(call.filePath);
    for (const imported of ctx?.imports.values() ?? []) {
      if (imported.dir === target.dir) return target.id;
    }
    return null;
  }

  const oxcClassNames = new Map<string, Set<string>>();
  /** Classes, plus the scopes that hold methods (`Class.static`, a Vue
   *  options object such as `default` in `default.addItem`): a bare call
   *  inside a method never reaches a member of these scopes. */
  const oxcMemberScopes = new Map<string, Set<string>>();
  function oxcMemberScopesFor(filePath: string): Set<string> {
    let scopes = oxcMemberScopes.get(filePath);
    if (!scopes) {
      scopes = new Set(oxcClassNamesFor(filePath));
      for (const symbol of parsedFiles.get(filePath)?.definedSymbols ?? []) {
        if (symbol.symbolType !== "method") continue;
        // The method's owner, and the owner's owner for a grouped member
        // (`Class.static.x`, `Class.get.x`, `default.watch.count`). Scopes
        // further out (a function around a class) stay lexical.
        const owner = symbol.name.slice(0, Math.max(0, symbol.name.lastIndexOf(".")));
        if (!owner) continue;
        scopes.add(owner);
        const group = /^(.+)\.(?:static|get|set|watch)$/.exec(owner);
        if (group) scopes.add(group[1]!);
        // A watcher's key may hold dots (`default.watch.user.name`).
        const watchAt = symbol.name.indexOf(".watch.");
        if (watchAt > 0) {
          scopes.add(symbol.name.slice(0, watchAt));
          scopes.add(symbol.name.slice(0, watchAt + ".watch".length));
        }
      }
      oxcMemberScopes.set(filePath, scopes);
    }
    return scopes;
  }
  function oxcClassNamesFor(filePath: string): Set<string> {
    let names = oxcClassNames.get(filePath);
    if (!names) {
      names = new Set(
        (parsedFiles.get(filePath)?.definedSymbols ?? [])
          .filter((symbol) => symbol.symbolType === "class")
          .map((symbol) => symbol.name),
      );
      oxcClassNames.set(filePath, names);
    }
    return names;
  }
  // Instance method calls (`scene.replaceAllElements()`, `this.app.scene.x()`)
  // have no import to follow and the receiver's type is unknown here. When the
  // member name belongs to exactly one class method in the workspace and is
  // not a common built-in method name, that method is the target.
  const uniqueOxcMethods = new Map<string, { nodeId: string; filePath: string } | null>();
  for (const [filePath, parsed] of parsedFiles) {
    if (!OXC_GRAPH_LANGUAGES.has(parsed.language ?? "")) continue;
    for (const symbol of parsed.definedSymbols) {
      if (symbol.symbolType !== "method") continue;
      const member = symbol.name.slice(symbol.name.lastIndexOf(".") + 1);
      if (!member || COMMON_METHOD_NAMES.has(member)) continue;
      const nodeId = symbolNodeIdsByFileAndName.get(`${filePath}\0${symbol.name}`);
      if (!nodeId) continue;
      const existing = uniqueOxcMethods.get(member);
      uniqueOxcMethods.set(
        member,
        existing === undefined || existing?.nodeId === nodeId ? { nodeId, filePath } : null,
      );
    }
  }
  const resolveUniqueMethod = (call: { calleeName: string; filePath: string; start?: number }) => {
    const separator = call.calleeName.lastIndexOf(".");
    if (separator <= 0) return undefined;
    const target = uniqueOxcMethods.get(call.calleeName.slice(separator + 1));
    if (!target) return undefined;
    const receiver = call.calleeName.slice(0, separator);
    const receiverRoot = receiver.split(".")[0]!;
    const receiverLast = receiver.slice(receiver.lastIndexOf(".") + 1);
    // Browser and runtime objects (`ctx.translate`, `document.body.append`)
    // are never workspace classes.
    if (PLATFORM_RECEIVERS.has(receiverRoot) || PLATFORM_RECEIVERS.has(receiverLast)) {
      return undefined;
    }
    if (/(?:^|[a-z])(?:Context|Ctx|Canvas)$/.test(receiverLast)) return undefined;
    // A receiver imported from a package outside the workspace
    // (`fireEvent.click` from a testing library) is that package's object.
    const binding = findImportBinding(call.filePath, receiverRoot, call.start);
    if (binding && !resolveModuleSpecifier(call.filePath, binding.module)) return undefined;
    const callerLanguage = parsedFiles.get(call.filePath)?.language ?? "";
    const targetLanguage = parsedFiles.get(target.filePath)?.language ?? "";
    if (JS_GRAPH_LANGUAGES.has(callerLanguage) && !JS_TARGET_LANGUAGES.has(targetLanguage)) {
      return undefined;
    }
    return target.nodeId;
  };
  /**
   * `recv.m()` whose receiver's class the caller's source declares (a typed
   * field, parameter or local, or one built with `new T()`): `T.m` when T is
   * a workspace class (same file or imported) that declares `m`. Otherwise
   * undefined, and the usual rules apply.
   */
  const resolveTypedReceiverCall = (call: {
    calleeName: string;
    filePath: string;
    start?: number;
    receiverType?: string;
  }): string | undefined => {
    const type = call.receiverType;
    if (!type) return undefined;
    const member = call.calleeName.slice(call.calleeName.lastIndexOf(".") + 1);
    let target: { filePath: string; symbolName: string } | null = null;
    if (oxcClassNamesFor(call.filePath).has(type)) {
      target = { filePath: call.filePath, symbolName: type };
    } else {
      // `import type { Store }` counts: the name is only used as a type here.
      const binding = findImportBinding(call.filePath, type, call.start);
      if (!binding || binding.imported === "*") return undefined;
      const moduleFile = resolveModuleSpecifier(call.filePath, binding.module);
      target = moduleFile ? resolveUniqueModuleExport(moduleFile, binding.imported) : null;
    }
    if (!target || !oxcClassNamesFor(target.filePath).has(target.symbolName)) return undefined;
    const callerLanguage = parsedFiles.get(call.filePath)?.language ?? "";
    const targetLanguage = parsedFiles.get(target.filePath)?.language ?? "";
    if (JS_GRAPH_LANGUAGES.has(callerLanguage) && !JS_TARGET_LANGUAGES.has(targetLanguage)) {
      return undefined;
    }
    return symbolNodeIdsByFileAndName.get(`${target.filePath}\0${target.symbolName}.${member}`);
  };
  const _callMeta = `{"heuristic":true,"confidence":"low"}`;
  /** Of several same-named callers (overloads), the one whose line range
   *  holds the call — the smallest such range. */
  const callerOccurrence = (call: {
    filePath: string;
    callerName: string;
    line?: number;
  }): number | undefined => {
    if (call.line == null) return undefined;
    const list = overloadedCallers.get(`${call.filePath}\0${call.callerName}`);
    if (!list) return undefined;
    let best: { index: number; startLine: number; endLine: number } | undefined;
    for (const occ of list) {
      if (call.line < occ.startLine || call.line > occ.endLine) continue;
      if (!best || occ.endLine - occ.startLine < best.endLine - best.startLine) best = occ;
    }
    return best?.index;
  };
  // ── Angular components ──
  // Element selectors (`app-cart`) name a component class; a component's
  // `templateUrl` file belongs to it. Both come from `@Component({...})`.
  const angularSelectors = new Map<string, string | null>();
  const angularTemplateOwners = new Map<string, Array<{ filePath: string; className: string }>>();
  // `${file}\0${class}` → the component's typed fields (`cart` → `CartService`).
  const angularFieldTypes = new Map<string, Record<string, string>>();
  for (const [filePath, parsed] of parsedFiles) {
    if (!OXC_GRAPH_LANGUAGES.has(parsed.language ?? "")) continue;
    for (const symbol of parsed.definedSymbols) {
      const component = symbol.component;
      if (!component) continue;
      if (component.fields) angularFieldTypes.set(`${filePath}\0${symbol.name}`, component.fields);
      const nodeId = symbolNodeIdsByFileAndName.get(`${filePath}\0${symbol.name}`);
      if (nodeId && component.selector) {
        for (const selector of elementSelectors(component.selector)) {
          // A selector two components declare names neither.
          angularSelectors.set(selector, angularSelectors.has(selector) ? null : nodeId);
        }
      }
      if (component.templateUrl) {
        const specifier = component.templateUrl.startsWith(".")
          ? component.templateUrl
          : `./${component.templateUrl}`;
        const templatePath = resolveModuleSpecifier(filePath, specifier);
        if (templatePath) {
          const owners = angularTemplateOwners.get(templatePath) ?? [];
          owners.push({ filePath, className: symbol.name });
          angularTemplateOwners.set(templatePath, owners);
        }
      }
    }
  }
  /**
   * A call from an Angular template: `<app-cart>` (callee `<app-cart>`) links
   * to the component with that selector. In a `templateUrl` file, `addItem()`
   * links to the owning component's `addItem` method, and `cart.total()` to
   * `total` on the class the component's `cart` field holds
   * (`CartService.total`, typed by its declaration or `inject(CartService)`);
   * both leave from that component. An inline template's field calls come
   * as `ng:cart.total` from the component itself. An HTML file no single
   * component owns links nothing.
   */
  const resolveAngularTemplateCall = (
    call: { calleeName: string; callerName: string; filePath: string },
    callerNodeId: string,
  ): { from: string; to: string } | null => {
    const isTemplateFile = parsedFiles.get(call.filePath)?.language === "html";
    let from = callerNodeId;
    let owner: { filePath: string; className: string } | undefined;
    if (isTemplateFile) {
      const owners = angularTemplateOwners.get(call.filePath);
      if (owners?.length !== 1) return null;
      owner = owners[0]!;
      const ownerNodeId = symbolNodeIdsByFileAndName.get(`${owner.filePath}\0${owner.className}`);
      if (!ownerNodeId) return null;
      from = ownerNodeId;
    } else if (call.calleeName.startsWith("ng:")) {
      owner = { filePath: call.filePath, className: call.callerName };
    }
    const name = call.calleeName.startsWith("ng:") ? call.calleeName.slice(3) : call.calleeName;
    let to: string | null | undefined;
    if (name.startsWith("<")) {
      to = angularSelectors.get(name.slice(1, -1));
    } else if (owner && !name.includes(".")) {
      to = symbolNodeIdsByFileAndName.get(`${owner.filePath}\0${owner.className}.${name}`);
    } else if (owner) {
      // `cart.total`: only a field's own method; longer paths stay unlinked.
      const [field, method, ...rest] = name.split(".");
      const type = angularFieldTypes.get(`${owner.filePath}\0${owner.className}`)?.[field!];
      if (type && method && rest.length === 0) {
        to = resolveTypedReceiverCall({
          calleeName: `${field}.${method}`,
          filePath: owner.filePath,
          receiverType: type,
        });
      }
    }
    return to && to !== from ? { from, to } : null;
  };

  for (const call of pendingCallEdges) {
    // An empty caller name is module-scope code (top-level statements, test
    // callbacks): the file node is the caller.
    const callerIndex = call.callerName === "" ? undefined : callerOccurrence(call);
    const callerNodeId =
      call.callerName === ""
        ? fileNodeIdsByPath.get(call.filePath)
        : callerIndex != null
          ? symbolNodeIdsByFileAndIndex.get(`${call.filePath}\0${callerIndex}`)
          : symbolNodeIdsByFileAndName.get(`${call.filePath}\0${call.callerName}`);
    if (!callerNodeId) continue;
    if (
      call.calleeName.startsWith("<") ||
      call.calleeName.startsWith("ng:") ||
      parsedFiles.get(call.filePath)?.language === "html"
    ) {
      const edge = resolveAngularTemplateCall(call, callerNodeId);
      if (edge) {
        allEdges.push({
          fromNodeId: edge.from,
          toNodeId: edge.to,
          type: "calls",
          metadata: _callMeta,
        });
      }
      continue;
    }
    // Resolve call targets with lexical scope awareness:
    // 1. Try qualified name (callerName.calleeName) — handles nested functions
    //    that shadow top-level symbols (e.g. `two.helper` called from `two`)
    // 2. Try same-file unqualified name
    // 3. JavaScript files: try module-binding import resolution — a same-name
    //    global symbol is never substituted for a missing import target
    //    Other languages: try global symbol map (cross-file resolution)
    const lexicalNames: string[] = [];
    const callerClasses = OXC_GRAPH_LANGUAGES.has(parsedFiles.get(call.filePath)?.language ?? "")
      ? oxcMemberScopesFor(call.filePath)
      : undefined;
    if (!call.calleeName.includes(".") && call.callerName !== "") {
      let scope = call.callerName;
      for (;;) {
        // A bare identifier in JS/TS never names a class member (that needs
        // `this.`), so class scopes (and Vue options objects, whose methods
        // are reached through `this.` too) contribute no lexical candidate. Without
        // this, `mutateElement()` inside `Scene.mutateElement` resolved to
        // the method itself and the real import target was lost.
        if (!callerClasses?.has(scope)) lexicalNames.push(`${scope}.${call.calleeName}`);
        const separator = scope.lastIndexOf(".");
        if (separator < 0) break;
        scope = scope.slice(0, separator);
      }
    }
    lexicalNames.push(call.calleeName);
    const isOxcCaller = OXC_GRAPH_LANGUAGES.has(parsedFiles.get(call.filePath)?.language ?? "");
    const isGoCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "go";
    const isPythonCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "python";
    const isRubyCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "ruby";
    const isRustCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "rust";
    const isCppCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "cpp";
    const isCSharpCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "csharp";
    const isJavaCaller = (parsedFiles.get(call.filePath)?.language ?? "") === "java";
    let calleeNodeId: string | undefined;
    // Java, C# and C++: a call may reach several overloads of one name.
    let overloadNodeIds: string[] | undefined;
    const overloadNodes = (targets: Array<{ filePath: string; index: number }>) =>
      targets
        .map((t) => symbolNodeIdsByFileAndIndex.get(`${t.filePath}\0${t.index}`))
        .filter((id): id is string => Boolean(id));
    if (isGoCaller) {
      calleeNodeId = resolveGoCall(call) ?? undefined;
    } else if (isPythonCaller) {
      // Python never uses lexical-name guessing or the global symbol map —
      // resolution goes through unique bindings, enclosing scopes, and the
      // self/cls/Class rules in python-resolver.ts.
      const target = pythonResolver?.resolveCall(call);
      calleeNodeId = target
        ? symbolNodeIdsByFileAndName.get(`${target.filePath}\0${target.symbolName}`)
        : undefined;
    } else if (isRubyCaller) {
      // Ruby never uses lexical-name guessing or the global symbol map —
      // resolution is scope-aware via ruby-resolver.ts and unique-only.
      const target = rubyResolver?.resolveCall(call);
      calleeNodeId = target
        ? symbolNodeIdsByFileAndName.get(`${target.filePath}\0${target.symbolName}`)
        : undefined;
    } else if (isCppCaller) {
      // C++ uses translation-unit visibility and unique target resolution.
      overloadNodeIds = overloadNodes(
        cppResolver?.resolveCallTargets({
          filePath: call.filePath,
          callerName: call.callerName,
          calleeName: call.calleeName,
          argCount: call.argCount,
          line: call.line,
        }) ?? [],
      );
    } else if (isRustCaller) {
      // Rust never uses lexical-name guessing, OXC bindings, or the global
      // symbol map — resolution is crate/module-aware via rust-resolver.ts
      // and emits only unique in-crate targets.
      const target = rustResolver?.resolveCall(
        call.filePath,
        call.callerName,
        call.calleeName,
        call.shadowedLocal,
      );
      calleeNodeId = target
        ? symbolNodeIdsByFileAndName.get(`${target.filePath}\0${target.name}`)
        : undefined;
    } else if (isCSharpCaller) {
      // C# never uses lexical-name guessing, OXC bindings, or the global
      // symbol map — resolution is namespace/using-aware via
      // csharp-resolver.ts and emits only unique targets.
      overloadNodeIds = overloadNodes(
        csharpResolver?.resolveCallTargets(
          call.filePath,
          call.callerName,
          call.calleeName,
          call.argCount,
          callerIndex,
        ) ?? [],
      );
    } else if (isJavaCaller) {
      // Java never uses lexical-name guessing or the global symbol map —
      // resolution is package/type/member-aware via java-resolver.ts and
      // emits only unique workspace targets.
      overloadNodeIds = overloadNodes(
        javaResolver?.resolveCallTargets({
          filePath: call.filePath,
          callerName: call.callerName,
          calleeName: call.calleeName,
          argCount: call.argCount,
        }) ?? [],
      );
    } else if (UNIQUE_RESOLVER_LANGUAGES.has(parsedFiles.get(call.filePath)?.language ?? "")) {
      const target = uniqueResolver?.resolveCall({
        filePath: call.filePath,
        language: parsedFiles.get(call.filePath)?.language ?? "",
        callerName: call.callerName,
        calleeName: call.calleeName,
      });
      calleeNodeId = target
        ? symbolNodeIdsByFileAndName.get(`${target.filePath}\0${target.symbolName}`)
        : undefined;
    } else {
      calleeNodeId = lexicalNames
        .map((name) => symbolNodeIdsByFileAndName.get(`${call.filePath}\0${name}`))
        .find((id): id is string => Boolean(id));
      if (!calleeNodeId) {
        calleeNodeId = isOxcCaller
          ? (resolveTypedReceiverCall(call) ??
            resolveOxcCallTarget(call) ??
            resolveUniqueMethod(call))
          : globalSymbolNodes.get(call.calleeName);
      }
    }
    const calleeNodeIds = overloadNodeIds ?? (calleeNodeId ? [calleeNodeId] : []);
    // Several targets: overloads the argument count could not tell apart.
    // The call links to each, and the edge says how many there were.
    const metadata =
      calleeNodeIds.length > 1
        ? `{"heuristic":true,"confidence":"low","overloads":${calleeNodeIds.length}}`
        : _callMeta;
    for (const targetNodeId of calleeNodeIds) {
      // A call that resolves to its own caller is kept only when the call
      // text names the caller itself (recursion), never when a different
      // call happened to resolve there.
      if (
        callerNodeId === targetNodeId &&
        !isSyntacticSelfCall(
          call.callerName,
          call.calleeName,
          parsedFiles.get(call.filePath)?.language ?? "",
        )
      ) {
        continue;
      }
      allEdges.push({ fromNodeId: callerNodeId, toNodeId: targetNodeId, type: "calls", metadata });
    }
  }

  // Inheritance edges (JS/TS, Python): class -> base class (`extends`), class ->
  // interface (`implements`), interface -> base interface (`extends`).
  // Targets resolve like call targets, except that `import type` bindings
  // count, since heritage clauses often name types only.
  const resolveHeritageTarget = (filePath: string, target: string): string | null => {
    const separator = target.indexOf(".");
    if (separator < 0) {
      const local = symbolNodeIdsByFileAndName.get(`${filePath}\0${target}`);
      if (local) return local;
      const binding = findImportBinding(filePath, target, undefined);
      if (!binding || binding.imported === "*") return null;
      const moduleFile = resolveModuleSpecifier(filePath, binding.module);
      const resolved = moduleFile ? resolveUniqueModuleExport(moduleFile, binding.imported) : null;
      return resolved
        ? (symbolNodeIdsByFileAndName.get(`${resolved.filePath}\0${resolved.symbolName}`) ?? null)
        : null;
    }
    const receiver = target.slice(0, separator);
    const member = target.slice(separator + 1);
    if (member.includes(".")) return null;
    const binding = findImportBinding(filePath, receiver, undefined);
    if (!binding || binding.imported !== "*") return null;
    const moduleFile = resolveModuleSpecifier(filePath, binding.module);
    const resolved = moduleFile ? resolveUniqueModuleExport(moduleFile, member) : null;
    return resolved
      ? (symbolNodeIdsByFileAndName.get(`${resolved.filePath}\0${resolved.symbolName}`) ?? null)
      : null;
  };
  // Python bases resolve like a call to the base name from module scope.
  const resolvePythonBase = (filePath: string, target: string): string | null => {
    const resolved = pythonResolver?.resolveCall({ callerName: "", calleeName: target, filePath });
    return resolved
      ? (symbolNodeIdsByFileAndName.get(`${resolved.filePath}\0${resolved.symbolName}`) ?? null)
      : null;
  };
  for (const [filePath, parsed] of parsedFiles) {
    const isPython = parsed.language === "python";
    if (!isPython && !OXC_GRAPH_LANGUAGES.has(parsed.language ?? "")) continue;
    for (const symbol of parsed.definedSymbols) {
      if (!symbol.heritage?.length) continue;
      const fromNodeId = symbolNodeIdsByFileAndName.get(`${filePath}\0${symbol.name}`);
      if (!fromNodeId) continue;
      for (const { kind, target } of symbol.heritage) {
        const toNodeId = isPython
          ? resolvePythonBase(filePath, target)
          : resolveHeritageTarget(filePath, target);
        if (toNodeId && toNodeId !== fromNodeId)
          allEdges.push({ fromNodeId, toNodeId, type: kind });
      }
    }
  }

  // Route nodes: web routes (Express, Hono, Next.js, NestJS, FastAPI, Flask,
  // Django) linked to the symbols that handle them. A failure here never costs
  // the rest of the graph.
  try {
    const routeStart = Date.now();
    const documentsByPath = new Map(documents.map((doc) => [doc.path, doc]));
    const routeGraph = await buildRouteGraph({
      documentPaths: documentsByPath.keys(),
      parsedFiles,
      readDocument: async (relativePath) => {
        const doc = documentsByPath.get(relativePath);
        if (!doc) return null;
        try {
          return await readFileWithinLimit(
            doc.absolutePath,
            fileSizeLimitFor(relativePath, sizeLimits),
          );
        } catch {
          return null;
        }
      },
      resolveModuleSpecifier,
      resolvePythonModule: (fromFile, modulePath) =>
        pythonResolver?.resolveModule(fromFile, modulePath) ?? null,
      resolveUniqueModuleExport,
      symbolNodeIdsByFileAndName,
      fileNodeIdsByPath,
    });
    for (const node of routeGraph.nodes) {
      allNodeInputs.push(node.input);
      nodeIds.push(node.id);
    }
    allEdges.push(...routeGraph.edges);
    process.stderr.write(
      `[t] routes: ${Date.now() - routeStart}ms (${routeGraph.nodes.length} route nodes)\n`,
    );
  } catch (error) {
    process.stderr.write(
      `[openez] route detection skipped: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }

  // One edge per (from, to, type), the last one winning — except that a call
  // edge which several overloads could also explain never replaces one with
  // fewer candidates: a caller that calls the target for certain once is not
  // marked as "fits N overloads" because another of its calls was ambiguous.
  const overloadCount = (edge: (typeof allEdges)[number]): number => {
    const match = edge.type === "calls" ? /"overloads":(\d+)/.exec(edge.metadata ?? "") : null;
    return match ? Number(match[1]) : 1;
  };
  const edgesByKey = new Map<string, (typeof allEdges)[number]>();
  for (const edge of allEdges) {
    const key = `${edge.fromNodeId}\0${edge.toNodeId}\0${edge.type}`;
    const previous = edgesByKey.get(key);
    if (previous && overloadCount(previous) < overloadCount(edge)) continue;
    edgesByKey.set(key, edge);
  }
  const uniqueEdges = [...edgesByKey.values()];
  const published = repo.replaceGraphArtifacts({
    buildEpoch,
    nodes: allNodeInputs.map((node, index) => ({ ...node, id: nodeIds[index] })),
    edges: uniqueEdges.map((edge) => ({ ...edge, id: crypto.randomUUID() })),
  });

  process.stderr.write(
    `[t] graph-build: ${Date.now() - _graphStart}ms (${parsedFiles.size} files, ${allNodeInputs.length} nodes, ${uniqueEdges.length} edges)\n`,
  );

  return { nodeCount: allNodeInputs.length, edgeCount: uniqueEdges.length, published };
}
