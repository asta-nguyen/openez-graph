import path from "node:path";

import { exactTokenCounter, type TokenCounter } from "@openez-graph/core";
import { publicSymbolKind } from "@openez-graph/db";

import { hashContent } from "./hash";
import { extractPythonBindings, pythonImpliedImportPaths } from "./python-resolver";
import type { IndexedChunk } from "./types";

const searchTermPattern = /[A-Z]?[a-z0-9]+|[A-Z]+(?=[A-Z][a-z]|\b)/g;

export function codeSearchText(text: string): string {
  const unique = new Set<string>();
  searchTermPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while (unique.size < 256 && (match = searchTermPattern.exec(text)) !== null) {
    const term = match[0].toLowerCase();
    if (term.length > 1) unique.add(term);
  }
  return Array.from(unique).join(" ");
}

// ── Language detection ──

export const codeExtensions = new Map<string, string>([
  [".ts", "typescript"],
  [".tsx", "tsx"],
  [".js", "javascript"],
  [".jsx", "jsx"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".py", "python"],
  [".go", "go"],
  [".rs", "rust"],
  [".rb", "ruby"],
  [".rake", "ruby"],
  [".gemspec", "ruby"],
  // C++. Headers (`.h`) map to cpp because they are shared by C and C++
  // sources; lowercase `.c` is C (below). Uppercase `.C` is C++ —
  // `inferDocumentKind` preserves the raw-case extension for this key.
  [".cpp", "cpp"],
  [".cc", "cpp"],
  [".cxx", "cpp"],
  [".c++", "cpp"],
  [".hpp", "cpp"],
  [".hh", "cpp"],
  [".hxx", "cpp"],
  [".h++", "cpp"],
  [".h", "cpp"],
  [".C", "cpp"],
  [".cs", "csharp"],
  [".csx", "csharp"],
  [".java", "java"],
  [".zig", "zig"],
  [".php", "php"],
  [".kt", "kotlin"],
  [".kts", "kotlin"],
  [".swift", "swift"],
  [".c", "c"],
  [".dart", "dart"],
]);

export const configExtensions = new Map<string, string>([
  [".yaml", "yaml"],
  [".yml", "yaml"],
  [".json", "json"],
  [".toml", "toml"],
]);

export const styleExtensions = new Map<string, string>([
  [".css", "css"],
  [".scss", "scss"],
  [".sass", "scss"],
  [".less", "less"],
]);

export const templateExtensions = new Map<string, string>([
  [".slim", "slim"],
  [".haml", "haml"],
]);

export const scriptExtensions = new Map<string, string>([
  [".coffee", "coffeescript"],
  [".litcoffee", "coffeescript"],
]);

export const markdownExtensions = new Set([".md", ".mdx"]);

export interface LanguageInfo {
  kind: "markdown" | "code" | "config" | "text";
  language: string | null;
  extension: string;
}

export function inferDocumentKind(filePath: string): LanguageInfo {
  const rawExtension = path.extname(filePath);
  // `.C` is the only case-sensitive C++ extension — keep its raw case so it
  // maps to cpp while lowercase `.c` maps to C.
  const extension = rawExtension === ".C" ? rawExtension : rawExtension.toLowerCase();

  if (markdownExtensions.has(extension)) {
    return { kind: "markdown", language: "markdown", extension };
  }

  if (codeExtensions.has(extension)) {
    return { kind: "code", language: codeExtensions.get(extension) ?? null, extension };
  }

  if (styleExtensions.has(extension)) {
    return { kind: "code", language: styleExtensions.get(extension) ?? null, extension };
  }

  if (templateExtensions.has(extension)) {
    return { kind: "code", language: templateExtensions.get(extension) ?? null, extension };
  }

  if (scriptExtensions.has(extension)) {
    return { kind: "code", language: scriptExtensions.get(extension) ?? null, extension };
  }

  if (configExtensions.has(extension)) {
    return { kind: "config", language: configExtensions.get(extension) ?? null, extension };
  }

  return { kind: "text", language: extension.slice(1) || null, extension };
}

// ── Symbol extraction ──

export interface ExtractedSymbol {
  name: string;
  symbolType: string;
  type: string;
  exported: boolean;
  startLine: number;
  endLine: number;
  content?: string;
  decorators?: string[];
  receiver?: string;
  heritage?: Array<{ kind: "extends" | "implements"; target: string }>;
}

export interface IndexedCodeResult {
  chunks: IndexedChunk[];
  importPaths: string[];
  definedSymbols: ExtractedSymbol[];
  calledIdentifiers: string[];
  callExpressions: Array<{ callerName: string; calleeName: string }>;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  while (text[index - slashes - 1] === "\\") slashes++;
  return slashes % 2 === 1;
}

function stripNonCode(
  content: string,
  options: {
    hashComments?: boolean;
    backtickStrings?: boolean;
    tripleStrings?: boolean;
    rawStrings?: boolean;
    byteStrings?: boolean;
  } = {},
): string {
  let result = content;
  if (options.tripleStrings) {
    result = result.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, (m) => m.replace(/[^\n]/g, " "));
  }
  if (options.hashComments) {
    result = result.replace(/#[^\n]*/g, (m) => " ".repeat(m.length));
  } else {
    result = result
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
  }
  if (options.backtickStrings) {
    result = result.replace(/`[\s\S]*?`/g, (m) => m.replace(/[^\n]/g, " "));
  }
  if (options.rawStrings) {
    result = result.replace(/r(#*)"[\s\S]*?"\1/g, (m) => m.replace(/[^\n]/g, " "));
  }
  result = result
    .replace(/"(?:\\.|[^"\\])*"/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/'(?:\\.|[^'\\])*'/g, (m) => m.replace(/[^\n]/g, " "));
  return result;
}

// ── Python parser ──

/** Last dotted segment — `calledIdentifiers` keep final segments while
 *  `callExpressions[].calleeName` keeps the qualifier for the resolver. */
function pythonCallIdentifier(value: string): string {
  const parts = value.split(".").filter(Boolean);
  return parts[parts.length - 1] ?? value;
}

const PYTHON_CALL_IGNORES = new Set([
  "if",
  "for",
  "while",
  "with",
  "return",
  "yield",
  "print",
  "len",
  "range",
  "str",
  "int",
  "float",
  "list",
  "dict",
  "set",
  "tuple",
  "bool",
  "isinstance",
  "issubclass",
  "super",
  "self",
  "cls",
]);

export function parsePython(
  content: string,
  counter: TokenCounter = exactTokenCounter,
): IndexedCodeResult {
  const lines = content.split("\n");
  const codeLines = stripNonCode(content, { hashComments: true, tripleStrings: true }).split("\n");
  const definedSymbols: ExtractedSymbol[] = [];
  // Import paths are implied by the shared binding extractor so multiline
  // parenthesized imports and relative imports (`from . import x` → `.x`)
  // match the tree-sitter parsers.
  const importPaths = pythonImpliedImportPaths(extractPythonBindings(content));
  const calledIdentifiers = new Set<string>();
  const callExpressions: Array<{ callerName: string; calleeName: string }> = [];

  const symbolRegex = /^(?:async\s+)?(?:def|class)\s+(\w+)/;
  const callRegex = /(\w+(?:\.\w+)*)\s*\(/g;
  const decoratorRegex = /^@(\w+(?:\.\w+)*)/;

  let pendingDecorators: Array<{ name: string; lineIndex: number }> = [];
  const symbolStack: Array<{ name: string; endLine: number }> = [];

  // A `name(` match is a call only when the root is an identifier — `.name(`
  // after `)`, `]`, `}`, or a string quote belongs to a call result or
  // literal (`super().x()`, `x[0].y()`).
  const callHasNameRoot = (lineStr: string, index: number): boolean => {
    if (lineStr[index - 1] !== ".") return true;
    const before = lineStr[index - 2];
    return before === undefined || /[\w]/.test(before);
  };

  for (let i = 0; i < lines.length; i++) {
    while (symbolStack.length > 0 && i >= symbolStack[symbolStack.length - 1].endLine) {
      symbolStack.pop();
    }

    const trimmed = codeLines[i].trim();

    const decoratorMatch = decoratorRegex.exec(trimmed);
    if (decoratorMatch) {
      pendingDecorators.push({ name: decoratorMatch[1], lineIndex: i });
      const decoratorCalls = decoratorMatch[1];
      const decoratorCalledName = pythonCallIdentifier(decoratorCalls);
      if (!PYTHON_CALL_IGNORES.has(decoratorCalledName)) {
        calledIdentifiers.add(decoratorCalledName);
      }
      continue;
    }

    const symbolMatch = symbolRegex.exec(trimmed);
    if (symbolMatch) {
      const rawName = symbolMatch[1];
      const isAsync = trimmed.startsWith("async");
      const stripped = isAsync ? trimmed.slice(6) : trimmed;
      const symbolType = stripped.startsWith("def") ? "function" : "class";
      const exported = !rawName.startsWith("_");
      const endLine = findBlockEnd(codeLines, i);

      const parentName = symbolStack.length > 0 ? symbolStack[symbolStack.length - 1].name : null;
      const name = parentName ? `${parentName}::${rawName}` : rawName;

      const decoratorNames = pendingDecorators.map((d) => d.name);
      const decoratorStartLine =
        pendingDecorators.length > 0 ? pendingDecorators[0].lineIndex + 1 : i + 1;
      const startLine = decoratorStartLine;

      const content = lines.slice(startLine - 1, endLine).join("\n");

      definedSymbols.push({
        name,
        symbolType,
        type: symbolType,
        exported,
        startLine,
        endLine,
        decorators: decoratorNames,
      });

      for (let lineIdx = i; lineIdx < endLine; lineIdx++) {
        const lineStr = codeLines[lineIdx];
        if (lineIdx > i) {
          const innerTrimmed = lineStr.trim();
          // Skip nested definitions and their decorator lines entirely —
          // their calls are attributed to the nested symbol's own scan.
          if (decoratorRegex.test(innerTrimmed)) continue;
          if (symbolRegex.test(innerTrimmed)) {
            lineIdx = findBlockEnd(codeLines, lineIdx) - 1;
            continue;
          }
        }
        callRegex.lastIndex = 0;
        let callMatch: RegExpExecArray | null;
        while ((callMatch = callRegex.exec(lineStr)) !== null) {
          const rawCalledName = callMatch[1];
          if (!callHasNameRoot(lineStr, callMatch.index)) continue;
          const calledName = pythonCallIdentifier(rawCalledName);
          if (
            !PYTHON_CALL_IGNORES.has(rawCalledName) &&
            !PYTHON_CALL_IGNORES.has(calledName) &&
            !(lineIdx === i && rawCalledName === rawName)
          ) {
            calledIdentifiers.add(calledName);
            callExpressions.push({ callerName: name, calleeName: rawCalledName });
          }
        }
      }

      for (const dec of pendingDecorators) {
        const decIdentifier = pythonCallIdentifier(dec.name);
        if (
          !PYTHON_CALL_IGNORES.has(dec.name) &&
          !PYTHON_CALL_IGNORES.has(decIdentifier) &&
          dec.name !== name
        ) {
          calledIdentifiers.add(decIdentifier);
          callExpressions.push({ callerName: name, calleeName: dec.name });
        }

        const decLine = codeLines[dec.lineIndex];
        let decCallMatch;
        const decCallRegex = new RegExp(callRegex);
        while ((decCallMatch = decCallRegex.exec(decLine)) !== null) {
          const rawCalledName = decCallMatch[1];
          if (!callHasNameRoot(decLine, decCallMatch.index)) continue;
          const calledName = pythonCallIdentifier(rawCalledName);
          if (
            !PYTHON_CALL_IGNORES.has(rawCalledName) &&
            !PYTHON_CALL_IGNORES.has(calledName) &&
            rawCalledName !== name &&
            rawCalledName !== dec.name
          ) {
            calledIdentifiers.add(calledName);
            callExpressions.push({ callerName: name, calleeName: rawCalledName });
          }
        }
      }

      pendingDecorators = [];
      symbolStack.push({ name, endLine });
    }
  }

  const chunks = createSymbolChunks(definedSymbols, lines, "python", counter);
  if (chunks.length === 0) {
    return {
      ...makeFallbackChunks(content, lines, counter),
      importPaths,
    };
  }

  return {
    chunks,
    importPaths,
    definedSymbols,
    calledIdentifiers: [...calledIdentifiers],
    callExpressions,
  };
}

// ── Go parser ──

const GO_CALL_IGNORES = new Set([
  "if",
  "for",
  "switch",
  "select",
  "case",
  "go",
  "defer",
  "return",
  "make",
  "len",
  "cap",
  "append",
  "copy",
  "delete",
  "panic",
  "recover",
  "new",
  "print",
  "println",
  "close",
  "complex",
  "real",
  "imag",
]);

function normalizeGoCallName(value: string): string {
  // Strip generic instantiation (`pkg.F[T]` → `pkg.F`); keep the selector so
  // graph resolution can map the qualifier to an import binding.
  return value.split("[")[0] ?? value;
}

function parseGoImports(lines: string[]): string[] {
  const imports: string[] = [];
  const singleImportRegex = /^import\s+(?:[.\w]+\s+)?"([^"]+)"/;
  const groupedImportPathRegex = /^\s*(?:[.\w]+\s+)?"([^"]+)"/;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();

    if (trimmed === "import (" || /^import\s*\(/.test(trimmed)) {
      for (let j = i + 1; j < lines.length; j++) {
        const innerTrimmed = lines[j].trim();
        if (innerTrimmed === ")") break;

        const pathMatch = groupedImportPathRegex.exec(lines[j]);
        if (pathMatch) {
          imports.push(pathMatch[1]);
        }
      }
      continue;
    }

    const singleMatch = singleImportRegex.exec(trimmed);
    if (singleMatch) {
      imports.push(singleMatch[1]);
    }
  }

  return imports;
}

export function parseGo(
  content: string,
  counter: TokenCounter = exactTokenCounter,
): IndexedCodeResult {
  const lines = content.split("\n");
  const codeLines = stripNonCode(content, { backtickStrings: true }).split("\n");
  const definedSymbols: ExtractedSymbol[] = [];
  const calledIdentifiers = new Set<string>();
  const callExpressions: Array<{ callerName: string; calleeName: string }> = [];

  const funcRegex = /^func\s+(?:\(([^)]*)\)\s+)?(\w+)/;
  const typeRegex = /^type\s+(\w+)\s+(?:struct|interface|func|map|chan|\w+)/;
  const constVarRegex = /^(?:const|var)\s+(\w+(?:\s*,\s*\w+)*)/;
  const constVarGroupStart = /^(const|var)\s*\(/;
  const constVarGroupEnd = /^\)/;
  const constVarSpecRegex = /^(\w+(?:\s*,\s*\w+)*)/;
  const callRegex = /(\w+(?:\.\w+)*)\s*(?:\[[^\]]*\])?\s*\(/g;

  const importPaths = parseGoImports(lines);
  let inConstVarGroup: "const" | "var" | null = null;
  const activeFunctions: Array<{
    name: string;
    symbolName: string;
    receiverName?: string;
    receiverType?: string;
    startLine: number;
    endLine: number;
  }> = [];

  for (let i = 0; i < codeLines.length; i++) {
    const currentLineNum = i + 1;
    const lineStr = codeLines[i];
    const trimmed = lineStr.trim();

    while (
      activeFunctions.length > 0 &&
      activeFunctions[activeFunctions.length - 1].endLine < currentLineNum
    ) {
      activeFunctions.pop();
    }

    const funcMatch = funcRegex.exec(trimmed);
    if (funcMatch) {
      const receiver = funcMatch[1]?.trim();
      const name = funcMatch[2];
      // `(s *Stack[T])` → var `s`, type `Stack[T]` — whitespace split keeps
      // the generic arguments like the tree-sitter paths.
      const receiverParts =
        receiver
          ?.replace(/^\(+|\)+$/g, "")
          .trim()
          .split(/\s+/) ?? [];
      const receiverName = receiverParts[0];
      const receiverType = receiverParts[receiverParts.length - 1]?.replace(/^\*/, "");
      const exported = name[0] >= "A" && name[0] <= "Z";
      const startLine = currentLineNum;
      const endLine = findBraceBlockEnd(codeLines, i);
      const symbolName = receiverType ? `${receiverType}::${name}` : name;
      definedSymbols.push({
        name: symbolName,
        symbolType: "function",
        type: "function",
        exported,
        startLine,
        endLine,
        ...(receiver ? { receiver: receiver.trim() } : {}),
      });
      if (endLine > currentLineNum) {
        activeFunctions.push({
          name,
          symbolName,
          receiverName,
          receiverType,
          startLine: currentLineNum,
          endLine,
        });
      }
    }

    const typeMatch = typeRegex.exec(trimmed);
    if (typeMatch) {
      const name = typeMatch[1];
      const exported = name[0] >= "A" && name[0] <= "Z";
      const startLine = currentLineNum;
      const endLine = findBraceBlockEnd(codeLines, i);
      definedSymbols.push({
        name,
        symbolType: "type",
        type: "type",
        exported,
        startLine,
        endLine,
      });
    }

    // Package-level const/var symbols only — locals inside a function body
    // are not graph symbols. Grouped specs (`const ( ... )`) yield one symbol
    // per identifier; the blank identifier is skipped.
    const groupStart = constVarGroupStart.exec(trimmed);
    if (groupStart && activeFunctions.length === 0) {
      inConstVarGroup = groupStart[1] as "const" | "var";
    } else if (inConstVarGroup) {
      if (constVarGroupEnd.test(trimmed)) {
        inConstVarGroup = null;
      } else if (activeFunctions.length === 0) {
        const specMatch = constVarSpecRegex.exec(trimmed);
        if (specMatch) {
          for (const name of specMatch[1].split(",").map((n) => n.trim())) {
            if (name === "_") continue;
            const exported = name[0] >= "A" && name[0] <= "Z";
            definedSymbols.push({
              name,
              symbolType: inConstVarGroup,
              type: inConstVarGroup,
              exported,
              startLine: currentLineNum,
              endLine: currentLineNum,
            });
          }
        }
      }
    }
    const cvMatch = constVarRegex.exec(trimmed);
    if (cvMatch && !groupStart && activeFunctions.length === 0) {
      const kind = trimmed.startsWith("const") ? "const" : "var";
      for (const name of cvMatch[1].split(",").map((n) => n.trim())) {
        if (name === "_") continue;
        const exported = name[0] >= "A" && name[0] <= "Z";
        definedSymbols.push({
          name,
          symbolType: kind,
          type: kind,
          exported,
          startLine: currentLineNum,
          endLine: currentLineNum,
        });
      }
    }

    if (activeFunctions.length > 0) {
      const active = activeFunctions[activeFunctions.length - 1];
      callRegex.lastIndex = 0;
      let callMatch: RegExpExecArray | null;
      while ((callMatch = callRegex.exec(lineStr)) !== null) {
        const rawCalledName = callMatch[1];
        const calledName = normalizeGoCallName(rawCalledName);
        const calleeName =
          active.receiverName &&
          rawCalledName.startsWith(`${active.receiverName}.`) &&
          !rawCalledName.slice(active.receiverName.length + 1).includes(".") &&
          active.receiverType
            ? `${active.receiverType}::${calledName.split(".").pop()}`
            : calledName;
        if (
          !GO_CALL_IGNORES.has(rawCalledName) &&
          !GO_CALL_IGNORES.has(calledName) &&
          // The declaration line itself is not a call.
          !(currentLineNum === active.startLine && rawCalledName === active.name)
        ) {
          calledIdentifiers.add(calleeName);
          callExpressions.push({ callerName: active.symbolName, calleeName });
        }
      }
    }
  }

  const chunks = createSymbolChunks(definedSymbols, lines, "go", counter);
  if (chunks.length === 0) {
    return { ...makeFallbackChunks(content, lines, counter), importPaths };
  }

  return {
    chunks,
    importPaths,
    definedSymbols,
    calledIdentifiers: [...calledIdentifiers],
    callExpressions,
  };
}

// ── Rust parser ──

const RUST_CALL_IGNORES = new Set([
  "if",
  "while",
  "for",
  "loop",
  "match",
  "return",
  "let",
  "as",
  "in",
  "println",
  "print",
  "eprintln",
  "eprint",
  "format",
  "vec",
  "Box",
  "Some",
  "None",
  "Ok",
  "Err",
  "String",
  "str",
  "Vec",
  "Option",
  "Result",
  "self",
  "Self",
  "true",
  "false",
]);

const RUST_CALL_PATH_REGEX = /^\w+(?:::\w+)*(?:\.\w+)*$/;

function stripRustTurbofish(value: string): string {
  let result = "";
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (depth === 0 && value.startsWith("::<", i)) {
      depth = 1;
      i += 2;
      continue;
    }
    if (depth > 0) {
      if (value[i] === "<") depth++;
      else if (value[i] === ">") depth--;
      continue;
    }
    result += value[i];
  }
  return result;
}

/**
 * Preserve the qualified Rust call path (`crate::util::run`, `x.run`,
 * `Self::new`) with whitespace removed and turbofish arguments stripped
 * (`parse::<u8>` → `parse`). Returns "" when the callee is not a plain
 * identifier path (`iter().map`, `[1].iter`) — those never resolve.
 */
export function normalizeRustCallName(value: string): string {
  const stripped = value.replace(/\s+/g, "");
  const path = stripRustTurbofish(stripped);
  if (RUST_CALL_PATH_REGEX.test(path)) return path;
  return rustChainedMethod(path);
}

/**
 * A method called on an expression that is not a plain path
 * (`foo().bar`, `x?.bar`, `items[0].bar`) becomes `_.bar`: the receiver's
 * type is unknown, so only the method name can place it.
 */
function rustChainedMethod(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot <= 0) return "";
  const method = path.slice(dot + 1);
  return /^[A-Za-z_]\w*$/.test(method) ? `_.${method}` : "";
}

/** Last `::`/`.`-separated segment of a normalized Rust call path. */
export function lastRustCallSegment(value: string): string {
  return value.split(/[.:]/).filter(Boolean).pop() ?? value;
}

// ── Rust shadow marker ──

const RUST_SHADOW_KEYWORDS = new Set([
  "let",
  "mut",
  "ref",
  "in",
  "if",
  "else",
  "while",
  "for",
  "loop",
  "match",
  "fn",
  "return",
  "break",
  "continue",
  "self",
  "Self",
  "crate",
  "super",
  "where",
  "move",
  "const",
  "static",
  "type",
  "as",
  "pub",
  "use",
  "mod",
  "impl",
  "struct",
  "enum",
  "trait",
  "Some",
  "None",
  "Ok",
  "Err",
  "true",
  "false",
]);

function addRustBoundNamesInRegion(region: string, bound: Set<string>): void {
  const re = /[A-Za-z_]\w*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(region)) !== null) {
    const w = m[0];
    const first = w.charCodeAt(0);
    if ((first >= 65 && first <= 90) || RUST_SHADOW_KEYWORDS.has(w) || w === "_") continue;
    bound.add(w);
  }
}

function maskNonNewlines(text: string): string {
  return text.replace(/[^\n]+/g, (line) => " ".repeat(line.length));
}

/**
 * Collect names bound by signature params, let/for/if-let/while-let/
 * closure-param/match-arm pattern regions inside a line range. Match scanning
 * masks literals; elsewhere over-marking is safer than missing a local binding.
 */
function rustLocalBindingsInRange(
  code: string,
  lineStarts: number[],
  startLine: number,
  endLine: number,
): Set<string> {
  const lineCount = lineStarts.length;
  const startIndex = startLine - 1;
  let body = "";
  if (startIndex < lineCount) {
    const start = lineStarts[startIndex]!;
    const end = endLine < lineCount ? lineStarts[endLine]! - 1 : code.length;
    if (end > start) body = code.slice(start, end);
  }
  const scanBody = body
    .replace(/(?:br|r)(#{0,})"[\s\S]*?"\1/g, maskNonNewlines)
    .replace(/"(?:\\[\s\S]|[^"\\])*"/g, maskNonNewlines)
    .replace(/b?'(?:\\[\s\S]|[^'\\])'/g, maskNonNewlines);
  const bound = new Set<string>();
  const collect = (region: string) => addRustBoundNamesInRegion(region, bound);
  const collectPatternBindings = (region: string) => {
    let genericDepth = 0;
    let cursor = 0;
    const re = /[A-Za-z_]\w*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(region)) !== null) {
      const index = m.index;
      while (cursor < index) {
        const c = region.charCodeAt(cursor);
        if (c === 60) genericDepth++;
        else if (c === 62 && genericDepth > 0) genericDepth--;
        cursor++;
      }
      const name = m[0];
      if (genericDepth > 0 || RUST_SHADOW_KEYWORDS.has(name) || name === "_") continue;
      let k = index;
      while (k > 0 && isJsWhitespaceCode(region.charCodeAt(k - 1))) k--;
      if (k >= 2 && region.charCodeAt(k - 1) === 58 && region.charCodeAt(k - 2) === 58) continue;
      let j = index + name.length;
      while (j < region.length && isJsWhitespaceCode(region.charCodeAt(j))) j++;
      if (j < region.length) {
        const c = region.charCodeAt(j);
        if (c === 58 || c === 40 || c === 123) continue;
      }
      bound.add(name);
    }
  };
  // Capitalized names are valid bindings too; only collect them before the
  // type separator so type names do not become false local shadows.
  const collectUppercaseTypedBindings = (region: string) => {
    for (const m of region.matchAll(/(?:^|,)\s*(?:(?:mut|ref)\s+)*([A-Z]\w*)\s*:/g)) {
      bound.add(m[1]);
    }
  };

  // Function-signature parameters (`fn f(x: T, mut y: U, ..)`).
  const sig = /\bfn\s+\w+\s*(?:<[^>]*>)?\s*\(([^)]*)\)/.exec(body);
  if (sig) {
    collect(sig[1]);
    collectUppercaseTypedBindings(sig[1]);
  }
  for (const m of body.matchAll(/\blet\s+([^=;]+?)\s*(?:=|;|:)/g)) {
    if (prefixEndsWithIfOrWhileWhitespace(body, m.index ?? 0)) continue;
    collectPatternBindings(m[1]);
  }
  for (const m of body.matchAll(/\bfor\s+(.+?)\s+in\b/g)) collectPatternBindings(m[1]);
  for (const m of body.matchAll(/\b(?:if|while)\s+let\s+([^=]+?)\s*=[^=]/g)) {
    collectPatternBindings(m[1]);
  }
  for (const m of body.matchAll(/\|([^|]*)\|/g)) {
    collect(m[1]);
    // Typed closure names are handled separately so type paths stay unbound.
    if (!m[1].includes(":")) collectPatternBindings(m[1]);
    collectUppercaseTypedBindings(m[1]);
  }
  for (const match of scanBody.matchAll(/\bmatch\b/g)) {
    let open = -1;
    let parens = 0;
    let brackets = 0;
    for (let i = (match.index ?? 0) + match[0].length; i < scanBody.length; i++) {
      const char = scanBody[i];
      if (char === "{" && parens === 0 && brackets === 0) {
        let nestedParens = 0;
        let nestedBrackets = 0;
        let nestedBraces = 0;
        let close = -1;
        let hasArm = false;
        for (let j = i + 1; j < scanBody.length; j++) {
          const nested = scanBody[j];
          if (nestedParens === 0 && nestedBrackets === 0 && nestedBraces === 0) {
            if (scanBody.startsWith("=>", j)) {
              hasArm = true;
              break;
            }
            if (nested === "}") {
              close = j;
              break;
            }
          }
          if (nested === "(") nestedParens++;
          else if (nested === ")") nestedParens--;
          else if (nested === "[") nestedBrackets++;
          else if (nested === "]") nestedBrackets--;
          else if (nested === "{") nestedBraces++;
          else if (nested === "}" && nestedBraces > 0) nestedBraces--;
        }
        if (hasArm) {
          open = i + 1;
          break;
        }
        if (close < 0) break;
        i = close;
        continue;
      }
      if (char === ";" && parens === 0 && brackets === 0) break;
      if (char === "(") parens++;
      else if (char === ")") parens--;
      else if (char === "[") brackets++;
      else if (char === "]") brackets--;
    }
    if (open < 0) continue;

    // Arm patterns can nest parentheses, brackets, and struct braces.
    let patternStart = open;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inArmBody = false;
    for (let i = open; i < scanBody.length; i++) {
      const char = scanBody[i];
      if (char === "}" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) break;
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (scanBody.startsWith("=>", i)) {
          const arm = scanBody.slice(patternStart, i);
          const guard = /\bif\b/.exec(arm);
          const guardStart = guard && arm[guard.index - 1] !== "#" ? guard.index : -1;
          collectPatternBindings(guardStart < 0 ? arm : arm.slice(0, guardStart));
          inArmBody = true;
          i++;
          continue;
        }
        if (char === ",") {
          patternStart = i + 1;
          inArmBody = false;
          continue;
        }
      }
      if (char === "(") parenDepth++;
      else if (char === ")") parenDepth--;
      else if (char === "[") bracketDepth++;
      else if (char === "]") bracketDepth--;
      else if (char === "{") braceDepth++;
      else if (char === "}" && braceDepth > 0) {
        braceDepth--;
        if (inArmBody && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          patternStart = i + 1;
          inArmBody = false;
        }
      }
    }
  }
  return bound;
}

/**
 * Mark `call.shadowedLocal` when the callee's last segment is bound as a
 * local (parameter, let/loop/pattern binding, or closure param) anywhere in
 * the caller's symbol range. Function-granular and conservative: names that
 * appear bound anywhere in the caller body mark all of that caller's
 * matching calls.
 */
export function markRustCallShadowing(
  content: string,
  symbols: Array<{ name: string; startLine?: number; endLine?: number }>,
  calls: Array<{ callerName: string; calleeName: string; shadowedLocal?: boolean }>,
): void {
  if (calls.length === 0) return;
  const code = content
    .replace(/\/\*[\s\S]*?\*\//g, maskNonNewlines)
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
  const lineStarts = [0];
  for (let nl = code.indexOf("\n"); nl !== -1; nl = code.indexOf("\n", nl + 1)) {
    lineStarts.push(nl + 1);
  }
  const bindingsByCaller = new Map<string, Set<string>>();
  const symbolByName = new Map(symbols.map((s) => [s.name, s]));

  for (const call of calls) {
    if (!call.callerName) continue;
    let bound = bindingsByCaller.get(call.callerName);
    if (bound === undefined) {
      bound = new Set<string>();
      const sym = symbolByName.get(call.callerName);
      if (sym?.startLine && sym.endLine && sym.endLine >= sym.startLine) {
        bound = rustLocalBindingsInRange(code, lineStarts, sym.startLine, sym.endLine);
      }
      bindingsByCaller.set(call.callerName, bound);
    }
    const root = rustCallRoot(call.calleeName);
    if (root && bound.has(root)) call.shadowedLocal = true;
  }
}

const RUST_MACRO_CALL_KEYWORDS = new Set([
  "if",
  "while",
  "for",
  "match",
  "loop",
  "return",
  "fn",
  "move",
  "in",
  "as",
  "Some",
  "Ok",
  "Err",
  "Box",
  "Vec",
  "None",
  "self",
  "Self",
  "crate",
  "super",
]);
const RUST_CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/**
 * tree-sitter keeps a macro's arguments as flat tokens, so calls written
 * inside `assert_eq!(…)`, `vec![…]` or `format!(…)` never become call
 * expressions. Scan each outermost macro invocation's argument text for
 * `path(` and add those calls for the enclosing function. Not used by the
 * regex parser, which already sees calls inside macros.
 */
export function addRustMacroCalls(
  content: string,
  symbols: ReadonlyArray<{ name: string; symbolType: string; startLine: number; endLine: number }>,
  calls: Array<{ callerName: string; calleeName: string; shadowedLocal?: boolean }>,
): void {
  const functions = symbols.filter(
    (s) => (s.symbolType === "function" || s.symbolType === "method") && s.endLine >= s.startLine,
  );
  if (functions.length === 0 || !content.includes("!")) return;
  const code = blankRustNonCode(content);
  const lineStarts = [0];
  for (let nl = code.indexOf("\n"); nl !== -1; nl = code.indexOf("\n", nl + 1)) {
    lineStarts.push(nl + 1);
  }
  const lineAt = (offset: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const callerAt = (line: number) => {
    let best: (typeof functions)[number] | null = null;
    for (const fn of functions) {
      if (line < fn.startLine || line > fn.endLine) continue;
      if (!best || fn.endLine - fn.startLine < best.endLine - best.startLine) best = fn;
    }
    return best?.name ?? "";
  };

  const macroStart = /\b(\w+)\s*!\s*([(\[{])/g;
  const callInArgs = /(\.\s*)?(\b[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*(?:::\s*<[^()]*>\s*)?\(/g;
  const seen = new Set<string>();
  for (const call of calls) seen.add(`${call.callerName}\u0000${call.calleeName}`);

  let match: RegExpExecArray | null;
  while ((match = macroStart.exec(code))) {
    const open = match.index + match[0].length - 1;
    const opener = code[open]!;
    const closer = RUST_CLOSERS[opener]!;
    let depth = 0;
    let end = open;
    for (; end < code.length; end++) {
      const ch = code[end];
      if (ch === opener) depth++;
      else if (ch === closer && --depth === 0) break;
    }
    macroStart.lastIndex = end + 1;
    // `macro_rules! name { … }` defines a macro; its body is a pattern.
    if (match[1] === "macro_rules") continue;
    const line = lineAt(match.index);
    const callerName = callerAt(line);
    if (!callerName) continue;
    const args = code.slice(open + 1, end);
    callInArgs.lastIndex = 0;
    let inner: RegExpExecArray | null;
    while ((inner = callInArgs.exec(args))) {
      const path = inner[2]!;
      if (RUST_MACRO_CALL_KEYWORDS.has(path)) continue;
      // `fn name(` inside a macro body defines, it does not call.
      if (prefixEndsWithFn(args, inner.index)) continue;
      // `.method(` after an expression: the receiver's type is unknown.
      let calleeName = path;
      if (inner[1]) {
        calleeName = `${rustReceiverPathBefore(args, inner.index)}.${path}`;
      }
      const key = `${callerName}\u0000${calleeName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ callerName, calleeName });
    }
  }
}

// A char literal is `'x'` or `'\…'`; anything else is a lifetime.
const RUST_CHAR_LITERAL = /'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/uy;

/**
 * Replace Rust comments, strings and char literals with spaces, keeping
 * newlines and every offset. A single pass, so `"//"` inside a string and
 * lifetimes (`'a`) do not confuse it.
 */
export function blankRustNonCode(content: string): string {
  const n = content.length;
  const parts: string[] = [];
  let copied = 0;
  const blank = (from: number, to: number) => {
    const end = to < n ? to : n;
    if (end <= from) return;
    if (from > copied) parts.push(content.slice(copied, from));
    parts.push(maskNonNewlines(content.slice(from, end)));
    copied = end;
  };

  const token = /[/"'rb]/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(content))) {
    const i = match.index;
    const ch = content.charCodeAt(i);
    if (ch === 47) {
      const next = content.charCodeAt(i + 1);
      if (next === 47) {
        const end = content.indexOf("\n", i);
        const stop = end === -1 ? n : end;
        blank(i, stop);
        token.lastIndex = stop;
        continue;
      }
      if (next === 42) {
        let depth = 1;
        let j = i + 2;
        while (j < n && depth > 0) {
          const c = content.charCodeAt(j);
          if (c === 47 && content.charCodeAt(j + 1) === 42) {
            depth++;
            j += 2;
          } else if (c === 42 && content.charCodeAt(j + 1) === 47) {
            depth--;
            j += 2;
          } else j++;
        }
        blank(i, j);
        token.lastIndex = j;
        continue;
      }
      continue;
    }
    if (ch === 114 || (ch === 98 && content.charCodeAt(i + 1) === 114)) {
      if (i !== 0 && isWordCode(content.charCodeAt(i - 1))) continue;
      const start = ch === 98 ? i + 1 : i;
      let j = start + 1;
      while (j < n && content.charCodeAt(j) === 35) j++;
      if (j - start < 260 && j < n && content.charCodeAt(j) === 34) {
        const hashes = "#".repeat(j - start - 1);
        const close = `"${hashes}`;
        const end = content.indexOf(close, j + 1);
        const stop = end === -1 ? n : end + close.length;
        blank(i, stop);
        token.lastIndex = stop;
      }
      continue;
    }
    if (ch === 34) {
      let j = i + 1;
      while (j < n && content.charCodeAt(j) !== 34) {
        j += content.charCodeAt(j) === 92 ? 2 : 1;
      }
      const stop = j + 1;
      blank(i, stop);
      token.lastIndex = stop;
      continue;
    }
    if (ch === 39) {
      RUST_CHAR_LITERAL.lastIndex = i;
      const literal = RUST_CHAR_LITERAL.exec(content);
      if (literal && literal[0].length <= 14) {
        blank(i, i + literal[0].length);
        token.lastIndex = i + literal[0].length;
      }
    }
  }
  if (copied < n) parts.push(content.slice(copied));
  return parts.join("");
}

function isWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isJsWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isIdentStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** `\bfn\s*$` on `text.slice(0, end)`, without copying the prefix. */
function prefixEndsWithFn(text: string, end: number): boolean {
  let k = end;
  while (k > 0 && isJsWhitespaceCode(text.charCodeAt(k - 1))) k--;
  if (k < 2 || text.charCodeAt(k - 1) !== 110 || text.charCodeAt(k - 2) !== 102) return false;
  return k === 2 || !isWordCode(text.charCodeAt(k - 3));
}

/** `\b(?:if|while)\s+$` on `text.slice(0, end)`, without copying the prefix. */
function prefixEndsWithIfOrWhileWhitespace(text: string, end: number): boolean {
  if (end === 0 || !isJsWhitespaceCode(text.charCodeAt(end - 1))) return false;
  let k = end;
  while (k > 0 && isJsWhitespaceCode(text.charCodeAt(k - 1))) k--;
  if (k >= 2 && text.charCodeAt(k - 2) === 105 && text.charCodeAt(k - 1) === 102) {
    if (k === 2 || !isWordCode(text.charCodeAt(k - 3))) return true;
  }
  if (
    k >= 5 &&
    text.charCodeAt(k - 5) === 119 &&
    text.charCodeAt(k - 4) === 104 &&
    text.charCodeAt(k - 3) === 105 &&
    text.charCodeAt(k - 2) === 108 &&
    text.charCodeAt(k - 1) === 101
  ) {
    return k === 5 || !isWordCode(text.charCodeAt(k - 6));
  }
  return false;
}

function rustCallRoot(calleeName: string): string {
  const dot = calleeName.indexOf(".");
  const colon = calleeName.indexOf(":");
  if (dot < 0) return colon < 0 ? calleeName : calleeName.slice(0, colon);
  if (colon < 0 || dot < colon) return calleeName.slice(0, dot);
  return calleeName.slice(0, colon);
}

/** `receiverPath(text.slice(0, end).trimEnd())`, without copying the prefix. */
function rustReceiverPathBefore(text: string, end: number): string {
  let e = end;
  while (e > 0 && isJsWhitespaceCode(text.charCodeAt(e - 1))) e--;
  if (e === 0 || !isWordCode(text.charCodeAt(e - 1))) return "_";
  let s = e;
  while (s > 0 && isWordCode(text.charCodeAt(s - 1))) s--;
  while (s < e && !isIdentStartCode(text.charCodeAt(s))) s++;
  if (s === e) return "_";
  while (s > 0 && text.charCodeAt(s - 1) === 46) {
    const dot = s - 1;
    let q = dot;
    while (q > 0 && isWordCode(text.charCodeAt(q - 1))) q--;
    if (q === dot) break;
    let p = q;
    while (p < dot && !isIdentStartCode(text.charCodeAt(p))) p++;
    if (p === dot) break;
    s = p;
  }
  return text.slice(s, e);
}

export function parseRust(
  content: string,
  counter: TokenCounter = exactTokenCounter,
): IndexedCodeResult {
  const lines = content.split("\n");
  const codeLines = stripNonCode(content, { rawStrings: true, byteStrings: true }).split("\n");
  const definedSymbols: ExtractedSymbol[] = [];
  const calledIdentifiers = new Set<string>();
  const callExpressions: Array<{ callerName: string; calleeName: string }> = [];

  const fnRegex = /^(?:pub\s+)?(?:unsafe\s+)?(?:async\s+)?fn\s+(\w+)/;
  const structRegex = /^(?:pub\s+)?struct\s+(\w+)/;
  const enumRegex = /^(?:pub\s+)?enum\s+(\w+)/;
  const traitRegex = /^(?:pub\s+)?trait\s+(\w+)/;
  const implRegex = /^(?:pub\s+)?impl\s+(?:<[^>]+>\s+)?([\w<>:,\s]+?)\s*(?:\{|for\s+)/;
  const implForRegex = /^(?:pub\s+)?impl\s+(?:<[^>]+>\s+)?(\w+)\s+for\s+([\w]+(?:<[^>]+>)?)/;
  const typeRegex = /^(?:pub\s+)?type\s+(\w+)/;
  const constRegex = /^(?:pub\s+)?(?:const|static)\s+(\w+)/;
  const modRegex = /^(?:pub\s+)?mod\s+(\w+)/;
  const useRegex = /^(?:pub(?:\([^)]*\))?\s+)?use\s+(.+?);?$/;
  const callRegex = /(\w+(?:::\w+)*(?:::<[^()]*>)?(?:\.\w+(?:::<[^()]*>)?)*)\s*\(/g;

  const importPaths: string[] = [];
  let implContext: string | null = null;
  let implBraceDepth = 0;
  let traitContext: string | null = null;
  let traitBraceDepth = 0;

  const activeFunctions: Array<{
    name: string;
    symbolName: string;
    startLine: number;
    endLine: number;
  }> = [];

  for (let i = 0; i < codeLines.length; i++) {
    const currentLineNum = i + 1;
    const lineStr = codeLines[i];
    const trimmed = lineStr.trim();

    while (
      activeFunctions.length > 0 &&
      activeFunctions[activeFunctions.length - 1].endLine < currentLineNum
    ) {
      activeFunctions.pop();
    }

    if (implContext) {
      implBraceDepth += countBraces(lineStr);
      if (implBraceDepth <= 0) {
        implContext = null;
        implBraceDepth = 0;
      }
    }

    if (traitContext) {
      traitBraceDepth += countBraces(lineStr);
      if (traitBraceDepth <= 0) {
        traitContext = null;
        traitBraceDepth = 0;
      }
    }

    const isSymbolLine =
      /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|type|const|static|mod|use)\b/.test(
        trimmed,
      );
    if (isSymbolLine) {
      const implForMatch = implForRegex.exec(trimmed);
      if (implForMatch) {
        const traitName = implForMatch[1];
        const typeName = implForMatch[2].trim();
        const startLine = currentLineNum;
        const endLine = findBraceBlockEnd(codeLines, i);
        definedSymbols.push({
          name: `impl ${traitName} for ${typeName}`,
          symbolType: "impl",
          type: "impl",
          exported: false,
          startLine,
          endLine,
        });
        implContext = typeName;
        implBraceDepth = countBraces(lineStr);
        if (implBraceDepth <= 0) implContext = null;
      } else {
        const implMatch = implRegex.exec(trimmed);
        if (implMatch) {
          const typeName = implMatch[1].trim();
          const startLine = currentLineNum;
          const endLine = findBraceBlockEnd(codeLines, i);
          definedSymbols.push({
            name: `impl ${typeName}`,
            symbolType: "impl",
            type: "impl",
            exported: false,
            startLine,
            endLine,
          });
          implContext = typeName;
          implBraceDepth = countBraces(lineStr);
          if (implBraceDepth <= 0) implContext = null;
        }
      }

      const fnMatch = fnRegex.exec(trimmed);
      if (fnMatch) {
        const name = fnMatch[1];
        const exported = trimmed.startsWith("pub");
        const startLine = currentLineNum;
        const endLine = trimmed.endsWith(";") ? currentLineNum : findBraceBlockEnd(codeLines, i);
        const symbolName = implContext
          ? `${implContext}::${name}`
          : traitContext
            ? `${traitContext}::${name}`
            : name;
        definedSymbols.push({
          name: symbolName,
          symbolType: "function",
          type: "function",
          exported,
          startLine,
          endLine,
        });
        if (endLine > currentLineNum) {
          activeFunctions.push({ name, symbolName, startLine: currentLineNum, endLine });
        }
      }

      const structMatch = structRegex.exec(trimmed);
      if (structMatch) {
        const name = structMatch[1];
        const exported = trimmed.startsWith("pub");
        const startLine = currentLineNum;
        const endLine = findBraceBlockEnd(codeLines, i);
        definedSymbols.push({
          name,
          symbolType: "struct",
          type: "struct",
          exported,
          startLine,
          endLine,
        });
      }

      const enumMatch = enumRegex.exec(trimmed);
      if (enumMatch) {
        const name = enumMatch[1];
        const exported = trimmed.startsWith("pub");
        const startLine = currentLineNum;
        const endLine = findBraceBlockEnd(codeLines, i);
        definedSymbols.push({
          name,
          symbolType: "enum",
          type: "enum",
          exported,
          startLine,
          endLine,
        });
      }

      const traitMatch = traitRegex.exec(trimmed);
      if (traitMatch && !implRegex.test(trimmed) && !implForRegex.test(trimmed)) {
        const name = traitMatch[1];
        const exported = trimmed.startsWith("pub");
        const startLine = currentLineNum;
        const endLine = findBraceBlockEnd(codeLines, i);
        definedSymbols.push({
          name,
          symbolType: "trait",
          type: "trait",
          exported,
          startLine,
          endLine,
        });
        traitContext = name;
        traitBraceDepth = countBraces(lineStr);
        if (traitBraceDepth <= 0) traitContext = null;
      }

      const typeMatch = typeRegex.exec(trimmed);
      if (typeMatch) {
        const name = typeMatch[1];
        const exported = trimmed.startsWith("pub");
        definedSymbols.push({
          name,
          symbolType: "type",
          type: "type",
          exported,
          startLine: currentLineNum,
          endLine: currentLineNum,
        });
      }

      const constMatch = constRegex.exec(trimmed);
      if (constMatch) {
        const name = constMatch[1];
        const exported = trimmed.startsWith("pub");
        definedSymbols.push({
          name,
          symbolType: "const",
          type: "const",
          exported,
          startLine: currentLineNum,
          endLine: currentLineNum,
        });
      }

      const modMatch = modRegex.exec(trimmed);
      if (modMatch) {
        const name = modMatch[1];
        const exported = trimmed.startsWith("pub");
        definedSymbols.push({
          name,
          symbolType: "module",
          type: "module",
          exported,
          startLine: currentLineNum,
          endLine: currentLineNum,
        });
      }

      const useMatch = useRegex.exec(trimmed);
      if (useMatch) {
        importPaths.push(useMatch[1].replace(/;$/, ""));
      }
    }

    if (activeFunctions.length > 0 && lineStr.includes("(")) {
      const active = activeFunctions[activeFunctions.length - 1];
      callRegex.lastIndex = 0;
      let callMatch: RegExpExecArray | null;
      while ((callMatch = callRegex.exec(lineStr)) !== null) {
        const rawCalledName = callMatch[1];
        const calledName = normalizeRustCallName(rawCalledName);
        const calledIdentifier = lastRustCallSegment(calledName);
        if (
          calledName &&
          !RUST_CALL_IGNORES.has(rawCalledName) &&
          !RUST_CALL_IGNORES.has(calledName) &&
          !RUST_CALL_IGNORES.has(calledIdentifier) &&
          // The declaration line itself is not a call.
          !(currentLineNum === active.startLine && rawCalledName === active.name)
        ) {
          calledIdentifiers.add(calledIdentifier);
          callExpressions.push({ callerName: active.symbolName, calleeName: calledName });
        }
      }
    }
  }

  const chunks = createSymbolChunks(definedSymbols, lines, "rust", counter);
  if (chunks.length === 0) {
    return { ...makeFallbackChunks(content, lines, counter), importPaths };
  }

  markRustCallShadowing(content, definedSymbols, callExpressions);

  return {
    chunks,
    importPaths,
    definedSymbols,
    calledIdentifiers: [...calledIdentifiers],
    callExpressions,
  };
}

// ── Ruby parser (regex fallback) ──

function findRubyBlockEnd(codeLines: string[], startIndex: number): number {
  const openingLine = codeLines[startIndex] ?? "";
  if (openingLine.includes(";") && /\bend\s*(?:#.*)?$/.test(openingLine)) {
    return startIndex + 1;
  }

  const baseIndent = codeLines[startIndex]?.search(/\S/) ?? 0;
  for (let i = startIndex + 1; i < codeLines.length; i++) {
    const trimmed = codeLines[i].trim();
    if (trimmed === "") continue;
    const indent = codeLines[i].search(/\S/);
    if (indent < 0) continue;
    if (indent < baseIndent) {
      return i;
    }
    if (
      indent === baseIndent &&
      (trimmed === "end" || trimmed.startsWith("end ") || trimmed.startsWith("end\t"))
    ) {
      return i + 1;
    }
  }
  return codeLines.length;
}

export function parseRuby(
  content: string,
  counter: TokenCounter = exactTokenCounter,
): IndexedCodeResult {
  const lines = content.split("\n");
  const codeLines = stripNonCode(content, { hashComments: true }).split("\n");
  const definedSymbols: ExtractedSymbol[] = [];
  const importPaths: string[] = [];
  const calledIdentifiers = new Set<string>();
  const callExpressions: Array<{ callerName: string; calleeName: string }> = [];

  const symbolRegex =
    /^\s*(?:def\s+(?:self\.)?(\w+[?!]?)|class\s+(\w+(?:::\w+)*)|module\s+(\w+(?:::\w+)*))/;
  const requireRelativeRegex = /\brequire_relative\s+['"]([^'"]+)['"]/g;

  const contextStack: Array<{ name: string; endLine: number }> = [];
  let inBeginBlock = false;

  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i];
    const trimmed = line.trim();

    // =begin/=end document blocks and the __END__ trailer are non-code.
    if (inBeginBlock) {
      if (line.startsWith("=end")) inBeginBlock = false;
      continue;
    }
    if (line.startsWith("=begin")) {
      inBeginBlock = true;
      continue;
    }
    if (line.startsWith("__END__")) break;

    while (contextStack.length > 0 && i >= contextStack[contextStack.length - 1].endLine) {
      contextStack.pop();
    }

    const match = symbolRegex.exec(trimmed);
    if (match) {
      const rawName = match[1] ?? match[2] ?? match[3];
      if (!rawName) continue;
      const isMethod = Boolean(match[1]);
      const symbolType = isMethod ? "function" : match[2] ? "class" : "module";
      const parentName =
        contextStack.length > 0 ? contextStack[contextStack.length - 1].name : null;
      const name = parentName ? `${parentName}::${rawName}` : rawName;
      const endLine = findRubyBlockEnd(codeLines, i);

      definedSymbols.push({
        name,
        symbolType,
        type: symbolType,
        exported: isMethod ? false : !rawName.startsWith("_"),
        startLine: i + 1,
        endLine,
      });

      contextStack.push({ name, endLine });
      continue;
    }

    // require_relative only — the stripped line gates out comments and
    // string literals while the match runs on the raw line to keep the
    // literal path argument (stripNonCode removes string contents).
    if (trimmed.includes("require_relative")) {
      requireRelativeRegex.lastIndex = 0;
      let reqMatch: RegExpExecArray | null;
      while ((reqMatch = requireRelativeRegex.exec(lines[i] ?? "")) !== null) {
        importPaths.push(reqMatch[1]);
      }
    }
  }

  const chunks = createSymbolChunks(definedSymbols, lines, "ruby", counter);
  if (chunks.length === 0) {
    return {
      ...makeFallbackChunks(content, lines, counter),
      importPaths: [...new Set(importPaths)],
    };
  }

  return {
    chunks,
    importPaths: [...new Set(importPaths)],
    definedSymbols,
    calledIdentifiers: [...calledIdentifiers],
    callExpressions,
  };
}

// ── YAML/JSON/TOML config chunkers ──

export function indexConfig(
  content: string,
  language: string,
  counter: TokenCounter = exactTokenCounter,
): IndexedChunk[] {
  switch (language) {
    case "yaml":
      return parseYamlConfig(content, counter);
    case "json":
      return parseJsonConfig(content, counter);
    case "toml":
      return parseTomlConfig(content, counter);
    default:
      return [];
  }
}

function parseYamlConfig(content: string, counter: TokenCounter): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  const lines = content.split("\n");

  let currentSection: string[] = [];
  let currentKey = "root";
  let sectionStartLine = 1;
  let sectionIndent = 0;

  const flush = (endLine: number) => {
    const text = currentSection.join("\n").trim();
    if (!text) return;

    chunks.push({
      heading: currentKey,
      content: text,
      tokenCount: counter.count(text),
      contentHash: hashContent(text),
      metadata: {
        kind: "config",
        language: "yaml",
        section: currentKey,
        startLine: sectionStartLine,
        endLine,
      },
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) {
      currentSection.push(line);
      continue;
    }

    const indent = line.search(/\S/);
    const keyMatch = /^(\s*)([\w][\w\s.-]*?):(\s|$)/.exec(line);
    const bareListItemMatch = /^(\s*)-\s/.exec(line);

    const isTopLevel = indent === 0;
    const isListSection = bareListItemMatch && indent < sectionIndent;

    if ((keyMatch && isTopLevel) || isListSection) {
      if (currentSection.length > 0) {
        flush(i);
      }
      currentSection = [line];
      currentKey = keyMatch ? keyMatch[2].trim() : `list-item-${i + 1}`;
      sectionStartLine = i + 1;
      sectionIndent = indent;
    } else if (keyMatch && indent < sectionIndent) {
      if (currentSection.length > 0) {
        flush(i);
      }
      currentSection = [line];
      currentKey = keyMatch[2].trim();
      sectionStartLine = i + 1;
      sectionIndent = indent;
    } else {
      currentSection.push(line);
    }
  }

  flush(lines.length);

  return chunks;
}

function parseJsonConfig(content: string, counter: TokenCounter): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];

  try {
    const parsed = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) {
      return makeFallbackConfigChunk(content, "json", counter);
    }

    const memberLines = topLevelJsonMemberLines(content);
    const entries = Object.entries(parsed);
    for (const [key, value] of entries) {
      const text = JSON.stringify(value, null, 2);
      const lines = memberLines.get(key);
      chunks.push({
        heading: key,
        content: text,
        tokenCount: counter.count(text),
        contentHash: hashContent(text),
        metadata: {
          kind: "config",
          language: "json",
          section: key,
          valueType: Array.isArray(value) ? "array" : typeof value,
          ...(lines ?? {}),
        },
      });
    }

    if (chunks.length === 0) {
      return makeFallbackConfigChunk(content, "json", counter);
    }
  } catch {
    return makeFallbackConfigChunk(content, "json", counter);
  }

  return chunks;
}

function parseTomlConfig(content: string, counter: TokenCounter): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  const lines = content.split("\n");
  let currentSection: string[] = [];
  let currentKey = "root";
  let sectionStartLine = 1;
  let isArrayTable = false;

  const flush = (endLine: number) => {
    const text = currentSection.join("\n").trim();
    if (!text) return;

    chunks.push({
      heading: currentKey,
      content: text,
      tokenCount: counter.count(text),
      contentHash: hashContent(text),
      metadata: {
        kind: "config",
        language: "toml",
        section: currentKey,
        arrayTable: isArrayTable,
        startLine: sectionStartLine,
        endLine,
      },
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === "" || trimmed.startsWith("#")) {
      currentSection.push(line);
      continue;
    }

    const arrayTableMatch = /^\[\[([^\]]+)\]\]/.exec(trimmed);
    const tableMatch = /^\[([^\]]+)\]/.exec(trimmed);

    if (arrayTableMatch) {
      if (currentSection.length > 0) {
        flush(i);
      }
      currentSection = [line];
      currentKey = arrayTableMatch[1];
      isArrayTable = true;
      sectionStartLine = i + 1;
    } else if (tableMatch) {
      if (currentSection.length > 0) {
        flush(i);
      }
      currentSection = [line];
      currentKey = tableMatch[1];
      isArrayTable = false;
      sectionStartLine = i + 1;
    } else {
      currentSection.push(line);
    }
  }

  flush(lines.length);

  return chunks;
}

/**
 * The 1-based first and last line of each top-level member of a JSON object (from the key to the
 * end of its value) or element of a JSON array (keyed "0", "1", ... as Object.entries keys it).
 * Expects text that JSON.parse accepted. A repeated key keeps its last place, as JSON.parse keeps
 * its last value.
 */
export function topLevelJsonMemberLines(
  content: string,
): Map<string, { startLine: number; endLine: number }> {
  const members = new Map<string, { startLine: number; endLine: number }>();
  let line = 1;
  let depth = 0;
  let topLevelArray = false;
  let elementCount = 0;
  let key: string | null = null;
  let keyLine = 1;
  let lastValueLine = 1;
  // An array element has no key, so it is named when its value starts.
  const startElement = () => {
    if (topLevelArray && depth === 1 && key === null) {
      key = String(elementCount++);
      keyLine = line;
    }
  };
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (char === "\n") {
      line++;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") continue;
    if (char === '"') {
      const start = index;
      for (index++; index < content.length && content[index] !== '"'; index++) {
        if (content[index] === "\\") index++;
      }
      // JSON strings cannot hold a raw newline, so the line count stays right.
      if (!topLevelArray && depth === 1 && key === null) {
        key = JSON.parse(content.slice(start, index + 1)) as string;
        keyLine = line;
      } else {
        startElement();
      }
      lastValueLine = line;
      continue;
    }
    if (char === "{" || char === "[") {
      if (depth === 0) topLevelArray = char === "[";
      else startElement();
      depth++;
      lastValueLine = line;
      continue;
    }
    if (char === "}" || char === "]") depth--;
    // The comma after a member, or the bracket that closes the top level, ends the member.
    if (depth === 0 || (char === "," && depth === 1)) {
      if (key !== null) members.set(key, { startLine: keyLine, endLine: lastValueLine });
      key = null;
    } else if (char !== ":" && char !== ",") {
      // A closing bracket inside the value, or part of a number, true, false or null.
      startElement();
      lastValueLine = line;
    }
  }
  return members;
}

function makeFallbackConfigChunk(
  content: string,
  language: string,
  counter: TokenCounter,
): IndexedChunk[] {
  return [
    {
      content,
      tokenCount: counter.count(content),
      contentHash: hashContent(content),
      metadata: {
        kind: "config",
        language,
        startLine: 1,
        endLine: Math.max(1, content.split("\n").length),
      },
    },
  ];
}

// ── Helpers ──

function findBlockEnd(lines: string[], startIndex: number): number {
  const trimmed = lines[startIndex].trim();
  if (trimmed.endsWith(":") || trimmed.endsWith("\\")) {
    return findIndentedBlockEnd(lines, startIndex + 1);
  }
  return startIndex + 1;
}

function findIndentedBlockEnd(lines: string[], startIndex: number): number {
  const baseIndent = lines[startIndex]?.search(/\S/) ?? 0;
  if (baseIndent === 0) return startIndex;

  for (let i = startIndex; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const indent = lines[i].search(/\S/);
    if (indent < baseIndent || indent === 0) {
      return i;
    }
  }
  return lines.length;
}

function findBraceBlockEnd(lines: string[], startIndex: number): number {
  let braceCount = 0;
  let found = false;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    if (!found && !line.includes("{")) continue;

    for (let j = 0; j < line.length; j++) {
      const char = line[j];
      if (char === "{") {
        braceCount++;
        found = true;
      } else if (char === "}") {
        braceCount--;
      }
    }
    if (found && braceCount <= 0) {
      return i + 1;
    }
  }
  return lines.length;
}

function countBraces(line: string): number {
  if (!line.includes("{") && !line.includes("}")) return 0;
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === "{") count++;
    else if (char === "}") count--;
  }
  return count;
}

function findSemicolonEnd(lines: string[], startIndex: number): number {
  for (let i = startIndex; i < lines.length; i++) {
    if (lines[i].trim().endsWith(";")) {
      return i + 1;
    }
  }
  return startIndex + 1;
}

export function createSymbolChunks(
  symbols: ExtractedSymbol[],
  allLines: string[],
  language: string,
  counter: TokenCounter = exactTokenCounter,
): IndexedChunk[] {
  return symbols.map((symbol) => {
    const content =
      symbol.content || allLines.slice(symbol.startLine - 1, symbol.endLine).join("\n");
    return {
      heading: symbol.name,
      content,
      tokenCount: counter.count(content),
      contentHash: hashContent(content),
      symbolName: symbol.name,
      // Chunk labels keep the public kind vocabulary — internal parser
      // markers (static_method/static_function) are normalized here and
      // everywhere else symbolType crosses into public metadata.
      symbolType: publicSymbolKind(symbol.symbolType),
      metadata: {
        kind: "code",
        searchText: codeSearchText(content),
        language,
        symbolName: symbol.name,
        symbolType: publicSymbolKind(symbol.symbolType),
        exported: symbol.exported,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
        ...(symbol.decorators && symbol.decorators.length > 0
          ? { decorators: symbol.decorators }
          : {}),
      },
    };
  });
}

export function makeFallbackChunks(
  content: string,
  lines: string[],
  counter: TokenCounter = exactTokenCounter,
): IndexedCodeResult {
  const chunks: IndexedChunk[] = [];
  for (let index = 0; index < lines.length; index += 80) {
    const slice = lines
      .slice(index, index + 80)
      .join("\n")
      .trim();
    if (!slice) continue;

    chunks.push({
      content: slice,
      tokenCount: counter.count(slice),
      contentHash: hashContent(slice),
      metadata: {
        kind: "code",
        searchText: codeSearchText(slice),
        fallback: true,
        startLine: index + 1,
        endLine: Math.min(index + 80, lines.length),
      },
    });
  }

  return {
    chunks,
    importPaths: [],
    definedSymbols: [],
    calledIdentifiers: [],
    callExpressions: [],
  };
}

/**
 * Blank C# conditional-compilation directive lines (`#if` / `#elif` / `#else` /
 * `#endif`) before parsing, keeping both bodies and every byte offset. Other
 * `#...` directives (`#region`, `#pragma`, `#nullable`, …) parse fine and are
 * left alone. Replacement preserves byte offsets — directive text becomes
 * spaces, newlines and leading indentation stay — so symbol line/column data
 * still maps to the original source. Applied identically by the WASM
 * (configs.ts preprocess) and native (parser.rs) paths.
 */
export function blankCSharpDirectives(source: string): string {
  if (!source.includes("#")) return source;
  return source.replace(
    /^([ \t]*)#[ \t]*(if|elif|else|endif)\b[^\n]*/gm,
    (m, indent: string) => indent + " ".repeat(m.length - indent.length),
  );
}
