import path from "node:path";

import { exactTokenCounter, type TokenCounter } from "@openez-graph/core";

import {
  makeFallbackChunks,
  parseGo,
  parsePython,
  parseRuby,
  parseRust,
  type IndexedCodeResult,
} from "../languages";
import {
  attachPythonBases,
  extractPythonBindings,
  markPythonCallShadowing,
  preparePythonSource,
} from "../python-resolver";
import {
  cConfig,
  cppConfig,
  cppHeaderConfig,
  csharpConfig,
  dartConfig,
  goConfig,
  javaConfig,
  kotlinConfig,
  parseWithTreeSitter,
  pythonConfig,
  rubyConfig,
  phpConfig,
  rustConfig,
  swiftConfig,
  zigConfig,
} from "../tree-sitter";
import type { CodeParser, ParseInput, ParsedDocument } from "./types";

const LANGUAGE_CONFIGS = {
  python: pythonConfig,
  go: goConfig,
  rust: rustConfig,
  ruby: rubyConfig,
  csharp: csharpConfig,
  cpp: cppConfig,
  java: javaConfig,
  zig: zigConfig,
  php: phpConfig,
  kotlin: kotlinConfig,
  swift: swiftConfig,
  c: cConfig,
  dart: dartConfig,
} as const;

/** Languages with no regex parser: a failed WASM parse leaves plain text chunks. */
const CHUNK_ONLY_FALLBACK = new Set([
  "csharp",
  "java",
  "zig",
  "php",
  "kotlin",
  "swift",
  "c",
  "dart",
]);

const REGEX_FALLBACKS: Record<
  string,
  (content: string, counter: TokenCounter) => IndexedCodeResult
> = {
  python: parsePython,
  go: parseGo,
  rust: parseRust,
  ruby: parseRuby,
};

type TreeSitterLanguage = keyof typeof LANGUAGE_CONFIGS;

function isTreeSitterLanguage(language: string): language is TreeSitterLanguage {
  return language in LANGUAGE_CONFIGS;
}

/**
 * Parses tree-sitter languages using the WASM AST.
 * Falls back to the regex parser if tree-sitter fails (grammar unavailable,
 * parse error, etc.) — matching the spec's resilience guidance.
 * C++ has no regex parser: failures degrade to generic chunks with no graph records.
 */
function cppGenericFallback(content: string, counter: TokenCounter): IndexedCodeResult {
  return {
    ...makeFallbackChunks(content, content.split("\n"), counter),
    definedSymbols: [],
    calledIdentifiers: [],
    callExpressions: [],
  };
}

export class TreeSitterParser implements CodeParser {
  readonly name = "tree-sitter";

  canParse(_path: string, language: string | null, kind: string): boolean {
    return kind === "code" && language !== null && isTreeSitterLanguage(language);
  }

  async parse(input: ParseInput, language: string | null, _kind: string): Promise<ParsedDocument> {
    const counter = input.counter ?? exactTokenCounter;
    if (!language || !isTreeSitterLanguage(language)) {
      return this.regexFallback(input, language, counter);
    }

    const config =
      language === "cpp" && path.extname(input.relativePath) === ".h"
        ? cppHeaderConfig
        : LANGUAGE_CONFIGS[language];
    const tsResult = await parseWithTreeSitter(config, input.content, counter);
    // C# and Java have no regex fallback: when the WASM parse fails (grammar
    // missing, parse error), generic text chunks keep the file searchable with
    // no symbols, imports, or calls — parsing never throws.
    const result =
      tsResult ??
      (language === "cpp"
        ? cppGenericFallback(input.content, counter)
        : CHUNK_ONLY_FALLBACK.has(language)
          ? makeFallbackChunks(input.content, input.content.split("\n"), counter)
          : REGEX_FALLBACKS[language](input.content, counter));

    // Python bindings and local-shadow marks are extracted once in
    // TypeScript over the source so the WASM and regex paths agree; see
    // docs/agent-devkit/changes/2026-10-20-39-python-index-accuracy.
    const isPython = language === "python";
    const callExpressions = result.callExpressions ?? [];
    const pythonSource = isPython ? preparePythonSource(input.content) : undefined;
    if (pythonSource) {
      markPythonCallShadowing(
        input.content,
        result.definedSymbols ?? [],
        callExpressions,
        pythonSource,
      );
      attachPythonBases(input.content, result.definedSymbols ?? [], pythonSource);
    }

    return {
      parser: tsResult ? this.name : CHUNK_ONLY_FALLBACK.has(language) ? "fallback" : "regex",
      language,
      kind: "code",
      chunks: result.chunks,
      importPaths: result.importPaths,
      wikilinks: [],
      definedSymbols: result.definedSymbols,
      calledIdentifiers: result.calledIdentifiers,
      callExpressions,
      importBindings: pythonSource
        ? extractPythonBindings(input.content, result.definedSymbols ?? [], pythonSource)
        : undefined,
    };
  }

  private regexFallback(
    input: ParseInput,
    language: string | null,
    counter: TokenCounter,
  ): ParsedDocument {
    const fallback =
      language && REGEX_FALLBACKS[language]
        ? REGEX_FALLBACKS[language](input.content, counter)
        : {
            chunks: [],
            importPaths: [],
            definedSymbols: [],
            calledIdentifiers: [],
            callExpressions: [],
          };

    return {
      parser: "regex",
      language,
      kind: "code",
      ...fallback,
      wikilinks: [],
    };
  }
}
