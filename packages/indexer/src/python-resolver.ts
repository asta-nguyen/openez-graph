import type { ImportBinding } from "./parsers/types";

/**
 * Bounded Python binding extraction, shadow marking, and module/call
 * resolution for graph edges. Everything derives from source text and the
 * workspace file list — no Python runtime is consulted. See
 * docs/agent-devkit/changes/2026-10-20-39-python-index-accuracy.
 *
 * - Bindings: one extractor reads logical import statements from the source
 *   (comments/strings blanked; parenthesized and backslash-continued
 *   statements joined) so native, WASM, and regex results carry identical
 *   `ImportBinding` records. An import inside a function or class body gets
 *   `scopeStart`/`scopeEnd` set to the enclosing symbol's line range — it
 *   applies only to calls inside that scope and conflicts with any other
 *   binding of the same name.
 * - Modules: a module path resolves through source roots — the workspace
 *   root plus each non-package ancestor of the importing file; the nearest
 *   root wins and a root holding both `a.py` and `a/__init__.py` is
 *   ambiguous and resolves nothing.
 * - Module symbols: a name resolves to a top-level function or class, then
 *   to a named re-export (`from .mod import f`, up to three modules deep
 *   with a cycle guard), then to a submodule of a package `__init__.py`.
 *   Star re-exports never expand.
 * - Calls: bare names walk enclosing function scopes (class scopes are
 *   skipped), then the module level, then a unique import binding. Dotted
 *   calls are walked segment by segment from a bound root; `self`/`cls`
 *   resolve to the enclosing class's own method; `Class.name()` resolves
 *   only for statically bound classes. Conflicting bindings, unresolved
 *   roots, and deeper member chains drop the call.
 * - Shadowing is function-granular: a call whose root name is bound as a
 *   local value by the calling function or an enclosing function is marked
 *   `shadowedLocal` at parse time and never resolves through imports.
 *   `self`/`cls` are exempt.
 */

// ── Source blanking ──

/** Blank comments and string literal contents, preserving byte offsets and
 *  newlines so positions stay meaningful. Handles `'`/`"`/`'''`/`"""`
 *  literals with r/b/f/u prefixes and escapes in non-raw strings. */
export function blankPythonTrivia(source: string): string {
  const out = source.split("");
  let i = 0;
  while (i < out.length) {
    const ch = out[i];
    if (ch === "#") {
      while (i < out.length && out[i] !== "\n") out[i++] = " ";
      continue;
    }
    // String literal: optional prefix (r/b/f/u combos) then quote. The
    // prefix must not be a tail of an identifier (`for x in range` etc.).
    let j = i;
    while (j < out.length && /[rRbBuUfF]/.test(out[j])) j++;
    const prevWord = i > 0 && /\w/.test(out[i - 1]);
    if (!prevWord && j < out.length && (out[j] === '"' || out[j] === "'")) {
      const quote = out[j];
      const prefix = source.slice(i, j);
      const raw = /[rR]/.test(prefix);
      const triple = out[j + 1] === quote && out[j + 2] === quote;
      for (let k = i; k < j + (triple ? 3 : 1); k++) out[k] = " ";
      i = j + (triple ? 3 : 1);
      while (i < out.length) {
        if (!raw && out[i] === "\\") {
          out[i] = " ";
          if (i + 1 < out.length) out[i + 1] = " ";
          i += 2;
          continue;
        }
        if (triple) {
          if (out[i] === quote && out[i + 1] === quote && out[i + 2] === quote) {
            out[i] = " ";
            out[i + 1] = " ";
            out[i + 2] = " ";
            i += 3;
            break;
          }
        } else if (out[i] === quote) {
          out[i++] = " ";
          break;
        } else if (out[i] === "\n") {
          break; // unterminated single-line string
        }
        if (out[i] !== "\n") out[i] = " ";
        i++;
      }
      continue;
    }
    i++;
  }
  return out.join("");
}

// ── Logical statements ──

export interface PythonStatement {
  text: string;
  /** 1-based line where the statement starts. */
  startLine: number;
}

/** Split blanked source into logical statements: `;` at bracket depth 0
 *  separates, bracket-open lines and trailing backslashes continue. */
export function pythonLogicalStatements(blanked: string, firstLine = 1): PythonStatement[] {
  const statements: PythonStatement[] = [];
  // Pieces of the current statement, joined once when it ends. Appending to
  // one string and trimming it per character was quadratic: a 7,000-line
  // call expression took seconds.
  let parts: string[] = [];
  let hasText = false;
  let curStart = 0;
  let depth = 0;
  const push = () => {
    if (hasText) statements.push({ text: parts.join(""), startLine: curStart });
    parts = [];
    hasText = false;
  };
  const lines = blanked.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const lineNo = firstLine + li;
    const line = lines[li]!;
    let pieceStart = 0;
    for (let ci = 0; ci < line.length; ci++) {
      const c = line[ci]!;
      if (depth === 0 && c === ";") {
        parts.push(line.slice(pieceStart, ci));
        pieceStart = ci + 1;
        push();
        continue;
      }
      if (!hasText && c.trim()) {
        hasText = true;
        curStart = lineNo;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    }
    parts.push(line.slice(pieceStart));
    const last = parts[parts.length - 1]!.trimEnd();
    if (depth <= 0 && !last.endsWith("\\")) {
      push();
    } else if (last.endsWith("\\")) {
      // A trailing backslash continues the statement — drop the marker so
      // `import a, \` + `b` parses as `import a, b`.
      parts[parts.length - 1] = `${last.slice(0, -1)} `;
    } else {
      parts.push("\n");
    }
  }
  push();
  return statements;
}

// ── Import bindings ──

interface SymbolRange {
  name: string;
  symbolType?: string;
  type?: string;
  startLine?: number;
  endLine?: number;
}

/**
 * Extract import bindings from source. Produces the shared `ImportBinding`
 * shape: `import a.b.c` binds `a` to module `a.b.c`; `import a.b as m`
 * binds `m`; `from p import n as m` binds `m`; `from . import x` binds `x`
 * to module `.`; `from p import *` yields a marker binding with empty
 * `local` and imported `*`.
 *
 * When `symbols` is given, an import that sits inside a function or class
 * body gets `scopeStart`/`scopeEnd` = that symbol's line range — the
 * binding is function/class-local, not module-level.
 */
export function extractPythonBindings(
  source: string,
  symbols?: Array<SymbolRange>,
): ImportBinding[] {
  const statements = pythonLogicalStatements(blankPythonTrivia(source));
  const scopeOf = (line: number): { start: number; end: number } | null => {
    if (!symbols) return null;
    let best: { start: number; end: number } | null = null;
    for (const sym of symbols) {
      if (sym.startLine === undefined || sym.endLine === undefined) continue;
      if (line < sym.startLine || line > sym.endLine) continue;
      const size = sym.endLine - sym.startLine;
      if (!best || size < best.end - best.start) {
        best = { start: sym.startLine, end: sym.endLine };
      }
    }
    return best;
  };

  const bindings: ImportBinding[] = [];
  for (const stmt of statements) {
    const s = stmt.text.trim();
    if (!s) continue;
    const scope = scopeOf(stmt.startLine);
    const scoped = scope && symbols ? { scopeStart: scope.start, scopeEnd: scope.end } : {};

    const fromMatch = /^from\s+([.\w]+)\s+import\s+([\s\S]+)$/.exec(s);
    if (fromMatch) {
      const modulePath = fromMatch[1];
      let names = fromMatch[2].trim();
      if (names.startsWith("(") && names.endsWith(")")) {
        names = names.slice(1, -1);
      }
      for (const item of names.split(",")) {
        const part = item.trim();
        if (!part) continue;
        if (part === "*") {
          bindings.push({ local: "", module: modulePath, imported: "*", ...scoped });
          continue;
        }
        const asMatch = /^([\w.]+)\s+as\s+(\w+)$/.exec(part);
        if (asMatch) {
          bindings.push({ local: asMatch[2], module: modulePath, imported: asMatch[1], ...scoped });
        } else if (/^[\w.]+$/.test(part)) {
          bindings.push({
            local: part.split(".").pop()!,
            module: modulePath,
            imported: part,
            ...scoped,
          });
        }
      }
      continue;
    }
    const importMatch = /^import\s+([\s\S]+)$/.exec(s);
    if (importMatch) {
      for (const item of importMatch[1].split(",")) {
        const part = item.trim();
        if (!part) continue;
        const asMatch = /^([\w.]+)\s+as\s+(\w+)$/.exec(part);
        if (asMatch) {
          bindings.push({ local: asMatch[2], module: asMatch[1], imported: "*", ...scoped });
        } else if (/^[\w.]+$/.test(part)) {
          bindings.push({ local: part.split(".")[0], module: part, imported: "*", ...scoped });
        }
      }
    }
  }
  return bindings;
}

/** The import paths a binding set implies — module path plus one joined
 *  path per named import. Used to derive regex-path `importPaths` from the
 *  same statements the bindings come from, and asserted equal to the AST
 *  parsers' `importPaths` by test. */
export function pythonImpliedImportPaths(bindings: ImportBinding[]): string[] {
  const paths: string[] = [];
  for (const binding of bindings) {
    paths.push(binding.module);
    if (binding.imported !== "*") {
      paths.push(
        binding.module.endsWith(".")
          ? `${binding.module}${binding.imported}`
          : `${binding.module}.${binding.imported}`,
      );
    }
  }
  return [...new Set(paths)];
}

// ── Function-granular local names (shadowing) ──

const PYTHON_IDENT = /^[A-Za-z_]\w*$/;
const CASE_KEYWORDS = new Set([
  "case",
  "as",
  "if",
  "and",
  "or",
  "not",
  "in",
  "is",
  "None",
  "True",
  "False",
]);

/** Identifier names bound by a target fragment (`x`, `a, b`, `(a, b)`,
 *  `[a, *rest]`, `x: int`). Attribute/subscript targets (`x.y`, `x[0]`) do
 *  not rebind the root and produce nothing. */
function namesInTarget(target: string): string[] {
  const text = target.trim();
  if (!text) return [];
  // Unwrap one level of tuple/list parens.
  if (
    (text.startsWith("(") && text.endsWith(")")) ||
    (text.startsWith("[") && text.endsWith("]"))
  ) {
    return namesInTarget(text.slice(1, -1));
  }
  const names: string[] = [];
  // Split top-level commas (no bracket nesting survives blanking anyway).
  for (const item of text.split(",")) {
    let piece = item.trim();
    if (!piece) continue;
    piece = piece.replace(/^\*+/, "").trim();
    // `x: int` annotated target — keep the name before the annotation.
    const colon = piece.indexOf(":");
    if (colon >= 0) piece = piece.slice(0, colon).trim();
    if (PYTHON_IDENT.test(piece)) names.push(piece);
  }
  return names;
}

/** Parameter names from a `def`/`lambda` parameter list text (without the
 *  surrounding parens). */
function namesInParams(params: string): string[] {
  const names: string[] = [];
  for (const item of params.split(",")) {
    let piece = item.trim();
    if (!piece || piece === "/" || piece === "*") continue;
    piece = piece.replace(/^\*{1,2}/, "");
    const m = /^([A-Za-z_]\w*)/.exec(piece);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Slice a balanced `(...)` region starting at `open` (the `(` index). */
function parenSlice(text: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** Bound-name contributions of one logical statement. `import`/`from`
 *  statements bind modules through `ImportBinding`, not locals, so they
 *  produce nothing here. */
function boundNamesInStatement(stmt: string, out: Set<string>): void {
  const s = stmt.trim();
  if (!s || /^import\s/.test(s) || /^from\s/.test(s)) return;

  // def/class headers — nested definitions bind their name in the parent.
  const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(s);
  if (defMatch) {
    out.add(defMatch[1]);
    const open = s.indexOf("(", defMatch[0].length - 1);
    const params = open >= 0 ? parenSlice(s, open) : null;
    if (params !== null) for (const n of namesInParams(params)) out.add(n);
    return;
  }
  const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(s);
  if (classMatch) {
    out.add(classMatch[1]);
    return;
  }

  // for/comprehension targets — `for x, y in`, anywhere in the statement.
  for (const m of s.matchAll(/\bfor\s+([^=]+?)\s+in\s/g)) {
    for (const n of namesInTarget(m[1])) out.add(n);
  }

  // `with … as x` / `except … as x` names.
  if (/\bwith\b|\bexcept\b/.test(s)) {
    for (const m of s.matchAll(/\bas\s+([A-Za-z_]\w*)/g)) out.add(m[1]);
  }

  // Walrus targets.
  for (const m of s.matchAll(/\b([A-Za-z_]\w*)\s*:=/g)) out.add(m[1]);

  // Lambda parameters.
  for (const m of s.matchAll(/\blambda\b/g)) {
    let i = m.index! + m[0].length;
    const start = i;
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === ":" && depth === 0) break;
    }
    for (const n of namesInParams(s.slice(start, i))) out.add(n);
  }

  // `case` pattern captures: `as name`, and bare identifiers not followed
  // by `(`/`.`/`=` and not preceded by `.` (class/enum patterns excluded).
  if (/^case\b/.test(s)) {
    const pat = s.replace(/:\s*$/, "");
    for (const m of pat.matchAll(/\b([A-Za-z_]\w*)/g)) {
      const name = m[1];
      if (CASE_KEYWORDS.has(name)) continue;
      const index = m.index!;
      const next = pat[index + name.length];
      const prev = pat[index - 1];
      if (next === "(" || next === "." || next === "=" || prev === ".") continue;
      out.add(name);
    }
    return;
  }

  // Assignment targets: every `=` at bracket depth 0 that is not a
  // comparison (`==`, `<=`, `>=`, `!=`) or walrus (`:=`). Handles augmented
  // and chained assignments; the fragment before each `=` is a target.
  let segStart = 0;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "=" && depth === 0) {
      const prev = s[i - 1] ?? "";
      const next = s[i + 1] ?? "";
      if (next === "=" || prev === "=" || prev === "!" || prev === ":") continue;
      if (prev === "<" || prev === ">") {
        // `<<=`/`>>=` augmented — single `<`/`>` are comparisons.
        const before = s[i - 2] ?? "";
        if (before !== prev) continue;
        for (const n of namesInTarget(s.slice(segStart, i - 2))) out.add(n);
        segStart = i + 1;
        continue;
      }
      let end = i;
      if ("+-*/%@&|^".includes(prev)) {
        end = i - 1;
        // `**=`/`//=` double operators.
        if ((prev === "*" || prev === "/") && s[end - 1] === prev) end = i - 2;
      }
      for (const n of namesInTarget(s.slice(segStart, end))) out.add(n);
      segStart = i + 1;
    }
  }
}

/** Logical statements starting in `[startLine, endLine]` (1-based,
 *  inclusive); the file is split once, on first use. */
function pythonStatementsInRange(
  blankedLines: string[],
): (startLine: number, endLine: number) => PythonStatement[] {
  let all: PythonStatement[] | null = null;
  return (startLine, endLine) => {
    all ??= pythonLogicalStatements(blankedLines.join("\n"));
    let low = 0;
    let high = all.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (all[middle]!.startLine < startLine) low = middle + 1;
      else high = middle;
    }
    const out: PythonStatement[] = [];
    for (let i = low; i < all.length && all[i]!.startLine <= endLine; i++) out.push(all[i]!);
    return out;
  };
}

/** Local names bound by the statements of one function. */
function boundNamesInRange(statements: PythonStatement[]): Set<string> {
  const names = new Set<string>();
  // The range's own `def` header binds its name in the parent scope, not
  // inside the function, so a recursive call is not a shadowed local.
  let ownHeader = true;
  for (const stmt of statements) {
    const text = stmt.text.trim();
    if (ownHeader && text.startsWith("@")) continue;
    if (ownHeader) {
      ownHeader = false;
      const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(text);
      if (defMatch) {
        const open = text.indexOf("(", defMatch[0].length - 1);
        const params = open >= 0 ? parenSlice(text, open) : null;
        if (params !== null) for (const n of namesInParams(params)) names.add(n);
        continue;
      }
    }
    boundNamesInStatement(stmt.text, names);
  }
  return names;
}

/**
 * Mark calls whose callee root is bound as a local value in the calling
 * function or an enclosing function. Mutates the call records in place and
 * returns the same array. `self`/`cls` are exempt.
 *
 * Calls through a receiver whose class is certain are first rewritten to
 * `Type.method` (see `typePythonReceivers`), so they resolve like
 * `Class.method()` and are not dropped as shadowed locals.
 */
export function markPythonCallShadowing<
  T extends { callerName: string; calleeName: string; shadowedLocal?: boolean },
>(content: string, symbols: SymbolRange[], calls: T[]): T[] {
  const blankedLines = blankPythonTrivia(content).split("\n");
  const statementsIn = pythonStatementsInRange(blankedLines);
  const symbolByName = new Map(symbols.map((s) => [s.name, s]));
  const boundCache = new Map<string, Set<string>>();

  const boundForCaller = (callerName: string): Set<string> => {
    const cached = boundCache.get(callerName);
    if (cached) return cached;
    const caller = symbolByName.get(callerName);
    let range = caller;
    // Outermost enclosing *function* wins — a whole-function scan covers
    // the caller plus every nested definition inside the same function.
    const parts = callerName.split("::");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = symbolByName.get(parts.slice(0, i).join("::"));
      if (ancestor && (ancestor.symbolType ?? ancestor.type) === "function") {
        range = ancestor;
        break;
      }
    }
    const bound =
      range && range.startLine !== undefined && range.endLine !== undefined
        ? boundNamesInRange(statementsIn(range.startLine, range.endLine))
        : new Set<string>();
    boundCache.set(callerName, bound);
    return bound;
  };

  // Only a name bound in the caller's function can be a typed local.
  typePythonReceivers(
    statementsIn,
    symbols,
    calls,
    (call, root) => boundForCaller(call.callerName).has(root),
    () => extractPythonBases(content, symbols),
  );
  for (const call of calls) {
    const root = call.calleeName.split(".")[0];
    if (root === "self" || root === "cls") continue;
    if (boundForCaller(call.callerName).has(root)) {
      call.shadowedLocal = true;
    }
  }
  return calls;
}

// ── Receiver types ──
//
// `self.x.m()` and `x.m()` become `T.m()` when the receiver's class `T` is
// certain from the file: every binding of local `x` in the calling function
// (or of attribute `x` in the enclosing class) is `x = T(...)`, `x: T`, a
// parameter `x: T`, or `self.x = p` for such a parameter, and no other
// statement in the function or class can rebind it (`cls.x = …` counts as a
// rebinding; writes from outside the class are not checked). `T` is a dotted name whose last segment is
// capitalized (a class by convention); the resolver still requires it to be
// a class. Anything less certain keeps the call as it was.

const PYTHON_TYPE_NAME = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;

/** Class named by an annotation: `T`, `mod.T`, `Optional[T]`, `T | None`. */
function annotationType(annotation: string): string | null {
  let text = annotation.trim();
  const optional = /^(?:typing\.)?Optional\[([\s\S]+)\]$/.exec(text);
  if (optional) text = optional[1]!.trim();
  const union = /^([\s\S]+?)\s*\|\s*None$/.exec(text) ?? /^None\s*\|\s*([\s\S]+)$/.exec(text);
  if (union) text = union[1]!.trim();
  if (!PYTHON_TYPE_NAME.test(text)) return null;
  const last = text.slice(text.lastIndexOf(".") + 1);
  return /^[A-Z]/.test(last) ? text : null;
}

/** `T(...)` with nothing after the closing paren → `T`. */
function constructorType(value: string): string | null {
  const text = value.trim();
  const match = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/.exec(text);
  if (!match) return null;
  const open = match[0].length - 1;
  const args = parenSlice(text, open);
  if (args === null || open + args.length + 2 !== text.length) return null;
  return annotationType(match[1]!);
}

/** Split at top-level occurrences of `sep` (brackets respected). */
function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Index of the first top-level plain `=` (not `==`, `<=`, `:=`, `+=`…). */
function plainAssignIndex(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "=" && depth === 0) {
      const prev = text[i - 1] ?? "";
      const next = text[i + 1] ?? "";
      if (next === "=" || "=!<>:+-*/%@&|^".includes(prev)) return -1;
      return i;
    }
  }
  return -1;
}

const BINDING_KEYWORDS = new Set([
  "for",
  "as",
  "del",
  "global",
  "nonlocal",
  "import",
  "def",
  "class",
]);
const BINDS_EVERY_NAME =
  /^\s*(?:(?:async\s+)?def|class|case|import|from|global|nonlocal|del)\b|\blambda\b/;
const WALRUS_AFTER = /\s*:=/y;
const namePatterns = new Map<string, RegExp>();
/** A target (`x` or an escaped `self.x`) as a whole word not after a `.`. */
function namePattern(source: string): RegExp {
  let pattern = namePatterns.get(source);
  if (!pattern) {
    if (namePatterns.size > 10_000) namePatterns.clear();
    pattern = new RegExp(`(?<![\\w.])${source}(?!\\w)`, "g");
    namePatterns.set(source, pattern);
  }
  return pattern;
}
const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13);
const isWordChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c > 127;
const ASSIGN_AFTER = /\s*(?:=(?!=)|(?:\/\/|\*\*|>>|<<|[-+*/%@&|^])=|,)/y;
const COLON_AFTER = /\s*:/y;

/**
 * Occurrences of `pattern` (a global regex matching a target such as `x`
 * or `self.x`, not preceded by `.` or a word character) in a statement,
 * each flagged when it may rebind the target. Reads (`x.a`, `x(…)`,
 * `x[…]`, `x == y`, keyword arguments) do not; assignments, augmented
 * assignments, tuple targets, leading annotations, `for`/`as`/`del`/
 * `global` forms and `def`/`class`/`lambda`/`case`/import statements do.
 * One linear pass per statement.
 */
function targetOccurrences(
  stmt: string,
  pattern: RegExp,
): Array<{ index: number; text: string; rebinds: boolean; leading: boolean }> {
  const out: Array<{ index: number; text: string; rebinds: boolean; leading: boolean }> = [];
  const leadingAt = stmt.length - stmt.trimStart().length;
  const everyName = BINDS_EVERY_NAME.test(stmt);
  const forTargets: Array<[number, number]> = [];
  if (!everyName) {
    for (const m of stmt.matchAll(/\bfor\s+([^=]+?)\s+in\b/g)) {
      const start = m.index! + m[0].indexOf(m[1]!);
      forTargets.push([start, start + m[1]!.length]);
    }
  }
  let depth = 0;
  let scanned = 0;
  pattern.lastIndex = 0;
  for (const m of stmt.matchAll(pattern)) {
    const index = m.index!;
    const text = m[0];
    const leading = index === leadingAt;
    for (; scanned < index; scanned++) {
      const c = stmt[scanned];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
    }
    let rebinds = everyName;
    if (!rebinds) {
      // Keyword right before the target (`for x`, `as x`, `del x`, …).
      let j = index - 1;
      while (j >= 0 && isSpace(stmt.charCodeAt(j))) j--;
      let k = j;
      while (k >= 0 && isWordChar(stmt.charCodeAt(k))) k--;
      const word = stmt.slice(k + 1, j + 1);
      rebinds =
        (BINDING_KEYWORDS.has(word) && stmt[k] !== ".") ||
        stmt[index - 1] === "*" ||
        forTargets.some(([start, end]) => index >= start && index < end);
    }
    if (!rebinds) {
      const after = index + text.length;
      WALRUS_AFTER.lastIndex = after;
      ASSIGN_AFTER.lastIndex = after;
      COLON_AFTER.lastIndex = after;
      rebinds =
        WALRUS_AFTER.test(stmt) ||
        (depth <= 0 && (ASSIGN_AFTER.test(stmt) || (leading && COLON_AFTER.test(stmt))));
    }
    out.push({ index, text, rebinds, leading });
  }
  return out;
}

/** The type a typed-form statement gives `target`, or null. Forms:
 *  `target = T(...)`, `target: T [= …]`, `target = p` (p typed in `params`). */
function typedBinding(
  stmt: string,
  target: string,
  paramType?: (name: string) => string | null,
): string | null {
  const text = stmt.trim();
  if (!text.startsWith(target)) return null;
  const rest = text.slice(target.length);
  const annotated = /^\s*:([\s\S]*)$/.exec(rest);
  if (annotated) {
    const eq = plainAssignIndex(annotated[1]!);
    const annotation = eq < 0 ? annotated[1]! : annotated[1]!.slice(0, eq);
    return annotationType(annotation);
  }
  const assign = /^\s*=(?!=)([\s\S]*)$/.exec(rest);
  if (!assign || plainAssignIndex(assign[1]!) >= 0) return null; // chained
  const value = assign[1]!.trim();
  return constructorType(value) ?? (PYTHON_IDENT.test(value) ? (paramType?.(value) ?? null) : null);
}

/** Merge binding types: one agreed type, else null. */
function agreed(types: Array<string | null>): string | null {
  if (types.length === 0 || types.some((t) => t === null)) return null;
  return types.every((t) => t === types[0]) ? types[0]! : null;
}

/** Typed parameters of a `def` header statement. */
function typedParams(header: string): Map<string, string | null> {
  const params = new Map<string, string | null>();
  const def = /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/.exec(header);
  if (!def) return params;
  const inner = parenSlice(header, def[0].length - 1);
  if (inner === null) return params;
  for (const item of splitTopLevel(inner, ",")) {
    const piece = item.trim().replace(/^\*{1,2}/, "");
    const name = /^([A-Za-z_]\w*)/.exec(piece)?.[1];
    if (!name) continue;
    const annotated = /^[A-Za-z_]\w*\s*:([\s\S]*)$/.exec(piece);
    let type: string | null = null;
    if (annotated && !item.trim().startsWith("*")) {
      const eq = plainAssignIndex(annotated[1]!);
      type = annotationType(eq < 0 ? annotated[1]! : annotated[1]!.slice(0, eq));
    }
    params.set(name, type);
  }
  return params;
}

/**
 * Rewrite calls through typed receivers in place: `x.m` → `T.m` for a typed
 * local of the calling function, `self.x.m` → `T.m` for a typed attribute
 * of the enclosing class.
 */
export function typePythonReceivers<T extends { callerName: string; calleeName: string }>(
  statementsIn: (startLine: number, endLine: number) => PythonStatement[],
  symbols: SymbolRange[],
  calls: T[],
  mayBeLocal: (call: T, root: string) => boolean = () => true,
  basesOf: () => Map<string, string[]> = () => new Map(),
): void {
  const typeOf = (s: SymbolRange) => s.symbolType ?? s.type ?? "";
  const symbolByName = new Map(symbols.map((s) => [s.name, s]));
  const statementsOf = (sym: SymbolRange) => statementsIn(sym.startLine!, sym.endLine!);
  const hasRange = (s: SymbolRange | undefined): s is SymbolRange =>
    s !== undefined && s.startLine !== undefined && s.endLine !== undefined;

  // Type of one local (parameters included) of a function, or null.
  const headerCache = new Map<string, { header: number; params: Map<string, string | null> }>();
  const localCache = new Map<string, string | null>();
  const localType = (fn: SymbolRange, name: string): string | null => {
    const key = `${fn.name}\0${name}`;
    const cached = localCache.get(key);
    if (cached !== undefined) return cached;
    const statements = statementsOf(fn);
    let info = headerCache.get(fn.name);
    if (!info) {
      const header = statements.findIndex((st) => /^\s*(?:async\s+)?def\b/.test(st.text));
      info = { header, params: header >= 0 ? typedParams(statements[header]!.text) : new Map() };
      headerCache.set(fn.name, info);
    }
    const bindings: Array<string | null> = info.params.has(name) ? [info.params.get(name)!] : [];
    const pattern = namePattern(name);
    for (let i = info.header + 1; i < statements.length; i++) {
      const stmt = statements[i]!.text;
      if (!stmt.includes(name)) continue;
      for (const occurrence of targetOccurrences(stmt, pattern)) {
        if (occurrence.rebinds) bindings.push(occurrence.leading ? typedBinding(stmt, name) : null);
      }
    }
    const type = name === "self" || name === "cls" ? null : agreed(bindings);
    localCache.set(key, type);
    return type;
  };

  // Type of one attribute of a class, or null.
  const classCache = new Map<
    string,
    { dynamic: boolean; owners: Array<{ stmt: string; fn: SymbolRange | null }> }
  >();
  const attrCache = new Map<string, string | null>();
  let basesByClass: Map<string, string[]> | null = null;
  // Each statement of the class body or its methods, with its method.
  const classInfo = (klass: SymbolRange) => {
    const prefix = `${klass.name}::`;
    let info = classCache.get(klass.name);
    if (!info) {
      // Each statement of the class body or its methods, with its method;
      // statements of nested classes belong to them.
      const inner = symbols
        .filter((s) => s.name.startsWith(prefix) && hasRange(s))
        .sort((a, b) => a.startLine! - b.startLine! || b.endLine! - a.endLine!);
      const owners: Array<{ stmt: string; fn: SymbolRange | null }> = [];
      let dynamic = false;
      // Sweep: `open` holds the nested symbols whose range covers the line.
      const open: SymbolRange[] = [];
      let next = 0;
      for (const st of statementsOf(klass)) {
        if (/\bsetattr\s*\(|__dict__|\bvars\s*\(|__setattr__/.test(st.text)) dynamic = true;
        while (next < inner.length && inner[next]!.startLine! <= st.startLine) {
          open.push(inner[next++]!);
        }
        for (let i = open.length - 1; i >= 0; i--) {
          if (open[i]!.endLine! < st.startLine) open.splice(i, 1);
        }
        let owner: SymbolRange | null = null;
        for (const s of open) {
          if (!owner || s.endLine! - s.startLine! < owner.endLine! - owner.startLine!) owner = s;
        }
        const path = owner ? owner.name.slice(prefix.length).split("::") : [];
        const inNestedClass = path.some((_, i) => {
          const sym = symbolByName.get(prefix + path.slice(0, i + 1).join("::"));
          return sym !== undefined && typeOf(sym) === "class";
        });
        if (inNestedClass) continue;
        const fn = owner && typeOf(owner) === "function" ? owner : null;
        if (!fn && st.startLine === klass.startLine) continue; // class header
        if (fn && st.startLine === fn.startLine && /^\s*(?:async\s+)?def\b/.test(st.text)) continue;
        owners.push({ stmt: st.text, fn });
      }
      info = { dynamic, owners };
      classCache.set(klass.name, info);
    }
    return info;
  };
  // Every binding of `self.<attr>` (or `<attr>` in the class body) in one
  // class, typed where the type is certain; null when the class is dynamic.
  const attrBindings = (klass: SymbolRange, attr: string): Array<string | null> | null => {
    const info = classInfo(klass);
    const bindings: Array<string | null> = [];
    if (!info.dynamic) {
      const selfTarget = `self.${attr}`;
      const selfPattern = namePattern(`self\\.${attr}`);
      const clsTarget = `cls.${attr}`;
      const clsPattern = namePattern(`cls\\.${attr}`);
      const bodyPattern = namePattern(attr);
      for (const { stmt, fn } of info.owners) {
        if (fn) {
          // `cls.x = …` in a classmethod rebinds the class attribute: untyped.
          if (stmt.includes(clsTarget)) {
            for (const occurrence of targetOccurrences(stmt, clsPattern)) {
              if (occurrence.rebinds) bindings.push(null);
            }
          }
          if (!stmt.includes(selfTarget)) continue;
          for (const occurrence of targetOccurrences(stmt, selfPattern)) {
            if (!occurrence.rebinds) continue;
            bindings.push(
              occurrence.leading
                ? typedBinding(stmt, selfTarget, (param) => localType(fn, param))
                : null,
            );
          }
        } else {
          if (!stmt.includes(attr)) continue;
          for (const occurrence of targetOccurrences(stmt, bodyPattern)) {
            if (occurrence.rebinds)
              bindings.push(occurrence.leading ? typedBinding(stmt, attr) : null);
          }
        }
      }
    }
    return info.dynamic ? null : bindings;
  };
  // True when a base class defined in this file (or one of its own bases)
  // also binds the attribute, so the subclass's binding is not the only one.
  const baseBinds = (klass: SymbolRange, attr: string, seen: Set<string>): boolean => {
    basesByClass ??= basesOf();
    for (const base of basesByClass.get(klass.name) ?? []) {
      const sym = symbolByName.get(base);
      if (!sym || typeOf(sym) !== "class" || !hasRange(sym) || seen.has(sym.name)) continue;
      seen.add(sym.name);
      const bindings = attrBindings(sym, attr);
      if (bindings === null || bindings.length > 0) return true;
      if (baseBinds(sym, attr, seen)) return true;
    }
    return false;
  };
  const attrType = (klass: SymbolRange, attr: string): string | null => {
    const key = `${klass.name}\0${attr}`;
    const cached = attrCache.get(key);
    if (cached !== undefined) return cached;
    // A method or property of the same name wins over the attribute.
    let type: string | null = null;
    if (!symbolByName.has(`${klass.name}::${attr}`)) {
      const bindings = attrBindings(klass, attr);
      type = bindings === null ? null : agreed(bindings);
      if (type !== null && baseBinds(klass, attr, new Set([klass.name]))) type = null;
    }
    attrCache.set(key, type);
    return type;
  };

  const enclosingClassOf = (callerName: string): SymbolRange | null => {
    const parts = callerName.split("::");
    for (let i = parts.length - 1; i >= 1; i--) {
      const sym = symbolByName.get(parts.slice(0, i).join("::"));
      if (sym && typeOf(sym) === "class") return hasRange(sym) ? sym : null;
    }
    return null;
  };

  for (const call of calls) {
    const segs = call.calleeName.split(".");
    if (!segs.every((seg) => PYTHON_IDENT.test(seg))) continue;
    const caller = symbolByName.get(call.callerName);
    if (!hasRange(caller) || typeOf(caller) !== "function") continue;
    let type: string | undefined;
    if (segs.length === 3 && segs[0] === "self") {
      const klass = enclosingClassOf(call.callerName);
      if (klass) type = attrType(klass, segs[1]!) ?? undefined;
    } else if (
      segs.length === 2 &&
      segs[0] !== "self" &&
      segs[0] !== "cls" &&
      mayBeLocal(call, segs[0]!)
    ) {
      type = localType(caller, segs[0]!) ?? undefined;
    }
    if (type) call.calleeName = `${type}.${segs[segs.length - 1]}`;
  }
}

// ── Module resolution ──

const normRel = (p: string) => p.split("\\").join("/").replace(/^\.\//, "");
const dirOf = (rel: string) => {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
};

interface ModuleLookup {
  file?: string;
  /** Both `a.py` and `a/__init__.py` exist under this base — ambiguous. */
  ambiguous?: boolean;
}

export interface PythonModuleResolver {
  /** Resolve an absolute (`pkg.mod`) or dot-relative (`.mod`, `..`) module
   *  path to a workspace-relative .py file, or null. */
  resolveModule(importerRel: string, modulePath: string): string | null;
}

/** Create a resolver over the known workspace file set (normalized
 *  workspace-relative paths). */
export function createPythonModuleResolver(pythonFiles: Iterable<string>): PythonModuleResolver {
  const fileSet = new Set([...pythonFiles].map(normRel));
  const isPkgDir = (dir: string) => fileSet.has(dir ? `${dir}/__init__.py` : "__init__.py");

  /** Source roots of an importer: the workspace root plus each ancestor
   *  directory that is not itself a package, nearest first. */
  function sourceRoots(importerRel: string): string[] {
    const roots: string[] = [];
    let dir = dirOf(importerRel);
    while (dir) {
      if (!isPkgDir(dir)) roots.push(dir);
      dir = dirOf(dir);
    }
    roots.push("");
    return roots;
  }

  function moduleIn(base: string, segs: string[]): ModuleLookup {
    const p = segs.join("/");
    const py = `${base ? `${base}/` : ""}${p}.py`;
    const init = `${base ? `${base}/` : ""}${p}/__init__.py`;
    const hasPy = fileSet.has(py);
    const hasInit = fileSet.has(init);
    if (hasPy && hasInit) return { ambiguous: true };
    if (hasPy) return { file: py };
    if (hasInit) return { file: init };
    return {};
  }

  function resolveModule(importerRel: string, modulePath: string): string | null {
    const importer = normRel(importerRel);
    if (modulePath.startsWith(".")) {
      const m = /^(\.*)(.*)$/.exec(modulePath);
      if (!m) return null;
      const level = m[1].length;
      const rest = m[2];
      let base = dirOf(importer);
      for (let i = 1; i < level; i++) {
        if (!base) return null;
        base = dirOf(base);
      }
      if (!rest) {
        // `from . import x` — the module is the package directory itself.
        return isPkgDir(base) ? (base ? `${base}/__init__.py` : "__init__.py") : null;
      }
      return moduleIn(base, rest.split(".")).file ?? null;
    }
    const segs = modulePath.split(".").filter(Boolean);
    if (segs.length === 0) return null;
    for (const root of sourceRoots(importer)) {
      const found = moduleIn(root, segs);
      if (found.ambiguous) return null;
      if (found.file) return found.file;
    }
    return null;
  }

  return { resolveModule };
}

// ── Call resolution ──

export interface PythonSymbol extends SymbolRange {
  name: string;
}

export interface PythonResolver extends PythonModuleResolver {
  /** Resolve a Python call to a unique in-workspace (file, symbol) target,
   *  or null when the call is external, ambiguous, shadowed, or dynamic. */
  resolveCall(call: {
    callerName: string;
    calleeName: string;
    filePath: string;
    shadowedLocal?: boolean;
  }): { filePath: string; symbolName: string } | null;
}

type ResolvedValue =
  | { kind: "module"; file: string }
  | { kind: "symbol"; file: string; name: string; symbolType: string };

export function createPythonResolver(options: {
  /** Workspace-relative paths of every indexed .py file. */
  pythonFiles: Iterable<string>;
  /** Symbols parsed for a file (name + symbolType + line range). */
  symbolsFor: (file: string) => PythonSymbol[] | undefined;
  /** Import bindings for a file (extractPythonBindings output). */
  bindingsFor: (file: string) => ImportBinding[] | undefined;
}): PythonResolver {
  const { resolveModule } = createPythonModuleResolver(options.pythonFiles);
  const pyFileSet = new Set([...options.pythonFiles].map(normRel));

  const symbolTypeOf = (s: PythonSymbol) => s.symbolType ?? s.type ?? "";

  // Per-file top-level (non `::`) symbols by name.
  const topLevelCache = new Map<string, Map<string, PythonSymbol[]> | null>();
  function topLevel(file: string): Map<string, PythonSymbol[]> | null {
    if (topLevelCache.has(file)) return topLevelCache.get(file)!;
    const symbols = options.symbolsFor(file);
    if (!symbols) {
      topLevelCache.set(file, null);
      return null;
    }
    const byName = new Map<string, PythonSymbol[]>();
    for (const sym of symbols) {
      if (sym.name.includes("::")) continue;
      const list = byName.get(sym.name) ?? [];
      list.push(sym);
      byName.set(sym.name, list);
    }
    topLevelCache.set(file, byName);
    return byName;
  }

  // Depth-0 entry results are context-free (fresh visited set) and safe to
  // memoize; deeper re-export walks stay uncached since they depend on the
  // caller's visited set.
  const symbolCache = new Map<string, ResolvedValue | null>();
  /** Resolve `name` as an attribute of module file `modFile`: top-level
   *  function/class → module-scope named re-export binding (≤3 modules
   *  deep, cycle guard) → submodule. More than one candidate at a step
   *  resolves to nothing. */
  function resolveModuleSymbol(
    modFile: string,
    name: string,
    visited: Set<string>,
    depth: number,
  ): ResolvedValue | null {
    const key = `${modFile}\0${name}`;
    if (visited.has(key) || depth > 3) return null;
    if (depth === 0) {
      const cached = symbolCache.get(key);
      if (cached !== undefined) return cached;
      visited.add(key);
      const result = resolveModuleSymbolInner(modFile, name, visited, depth);
      symbolCache.set(key, result);
      return result;
    }
    visited.add(key);
    return resolveModuleSymbolInner(modFile, name, visited, depth);
  }

  function resolveModuleSymbolInner(
    modFile: string,
    name: string,
    visited: Set<string>,
    depth: number,
  ): ResolvedValue | null {
    // 1. Top-level function or class of the module.
    const syms = topLevel(modFile)?.get(name) ?? [];
    if (syms.length > 1) return null;
    if (syms.length === 1) {
      return { kind: "symbol", file: modFile, name, symbolType: symbolTypeOf(syms[0]) };
    }
    // 2. Module-scope named re-export bindings (function/class-local
    //    imports are not re-exports).
    const candidates = new Map<string, ResolvedValue>();
    for (const binding of options.bindingsFor(modFile) ?? []) {
      if (binding.local !== name || binding.imported === "*") continue;
      if (binding.scopeStart !== undefined) continue;
      const target = resolveModule(modFile, binding.module);
      if (!target) continue;
      const resolved = resolveModuleSymbol(target, binding.imported, visited, depth + 1);
      if (resolved) {
        candidates.set(
          `${resolved.kind}\0${resolved.file}\0${resolved.kind === "symbol" ? resolved.name : ""}`,
          resolved,
        );
      }
    }
    if (candidates.size > 1) return null;
    if (candidates.size === 1) return [...candidates.values()][0];
    // 3. Submodule of a package (__init__.py) file.
    if (modFile.endsWith("/__init__.py") || modFile === "__init__.py") {
      const dir = dirOf(modFile);
      const base = dir ? `${dir}/` : "";
      const py = `${base}${name}.py`;
      const init = `${base}${name}/__init__.py`;
      const hasPy = pyFileSet.has(py);
      const hasInit = pyFileSet.has(init);
      if (hasPy && hasInit) return null; // ambiguous
      if (hasPy) return { kind: "module", file: py };
      if (hasInit) return { kind: "module", file: init };
    }
    return null;
  }

  /**
   * The binding a local name has in a file for a given caller. All bindings
   * of the name file-wide must agree on (module, imported) — a second
   * distinct binding site (module + function-local, or try/except twins)
   * makes the name ambiguous and drops every call through it. A scoped
   * (function/class-local) binding applies only to callers inside its
   * range; a class-scope binding is visible only to the class body itself
   * since class scopes are invisible to nested functions.
   */
  function uniqueBinding(
    file: string,
    local: string,
    callerSym: PythonSymbol | undefined,
  ): ImportBinding | null | "conflict" {
    const matches = (options.bindingsFor(file) ?? []).filter((b) => b.local === local);
    if (matches.length === 0) return null;
    const distinct = new Set(matches.map((b) => `${b.module}\0${b.imported}`));
    if (distinct.size > 1) return "conflict";
    const applies = matches.some((binding) => {
      if (binding.scopeStart === undefined || binding.scopeEnd === undefined) return true;
      if (callerSym?.startLine === undefined || callerSym?.endLine === undefined) return false;
      if (callerSym.startLine < binding.scopeStart || callerSym.endLine > binding.scopeEnd) {
        return false;
      }
      const scopeSym = options
        .symbolsFor(file)
        ?.find((s) => s.startLine === binding.scopeStart && s.endLine === binding.scopeEnd);
      if (scopeSym && symbolTypeOf(scopeSym) === "class" && scopeSym.name !== callerSym.name) {
        return false;
      }
      return true;
    });
    return applies ? matches[0] : null;
  }

  /** Symbols matching `name` in a file — full `A::B` names included. */
  function symbolCount(file: string, name: string): number {
    let count = 0;
    for (const sym of options.symbolsFor(file) ?? []) if (sym.name === name) count++;
    return count;
  }

  /** Nearest enclosing class symbol of a caller name (`K::m` → `K`), or
   *  null. Class ancestors only — function ancestors are skipped over. */
  function enclosingClass(file: string, callerName: string): string | null {
    const parts = callerName.split("::");
    const syms = options.symbolsFor(file);
    for (let i = parts.length - 1; i >= 1; i--) {
      const prefix = parts.slice(0, i).join("::");
      const sym = syms?.find((s) => s.name === prefix);
      if (sym && symbolTypeOf(sym) === "class") return prefix;
    }
    return null;
  }

  function isFunctionSymbol(file: string, name: string): boolean {
    const sym = options.symbolsFor(file)?.find((s) => s.name === name);
    return sym ? symbolTypeOf(sym) === "function" : false;
  }

  function resolveCall(call: {
    callerName: string;
    calleeName: string;
    filePath: string;
    shadowedLocal?: boolean;
  }): { filePath: string; symbolName: string } | null {
    const file = call.filePath;
    const segs = call.calleeName.split(".");
    const root = segs[0];
    const callerSym = options.symbolsFor(file)?.find((s) => s.name === call.callerName);

    if (segs.length === 1) {
      // ── Bare call: enclosing scopes (the caller's own range counts;
      //    class ancestors are skipped), then module level, then a unique
      //    import binding. ──
      if (PYTHON_IDENT.test(root)) {
        const parts = call.callerName.split("::");
        for (let i = parts.length; i >= 1; i--) {
          const prefix = parts.slice(0, i).join("::");
          if (i < parts.length && !isFunctionSymbol(file, prefix)) continue;
          const candidate = `${prefix}::${root}`;
          const count = symbolCount(file, candidate);
          if (count === 1) return { filePath: file, symbolName: candidate };
          if (count > 1) return null; // ambiguous at this scope
        }
      }
      const moduleHits = topLevel(file)?.get(root) ?? [];
      const bound = uniqueBinding(file, root, callerSym);
      if (moduleHits.length > 1) return null;
      if (moduleHits.length === 1) {
        // Module-level definition + an import binding, or a shadowing
        // local → the name is ambiguous/overridden; no edge.
        if (bound || call.shadowedLocal) return null;
        return { filePath: file, symbolName: root };
      }
      if (call.shadowedLocal || !bound || bound === "conflict") return null;
      if (bound.imported === "*") return null; // bound name is a module
      const modFile = resolveModule(file, bound.module);
      if (!modFile) return null;
      const resolved = resolveModuleSymbol(modFile, bound.imported, new Set(), 0);
      if (resolved?.kind === "symbol") {
        return { filePath: resolved.file, symbolName: resolved.name };
      }
      return null;
    }

    // ── Dotted calls ──
    if (!PYTHON_IDENT.test(root)) return null;

    if (root === "self" || root === "cls") {
      if (segs.length !== 2) return null;
      const klass = enclosingClass(file, call.callerName);
      if (!klass) return null;
      const target = `${klass}::${segs[1]}`;
      return symbolCount(file, target) === 1 ? { filePath: file, symbolName: target } : null;
    }

    if (call.shadowedLocal) return null;

    // `Class.name()` — Class is a unique top-level class of this file, or
    // an imported name that resolves to a class. Both present → drop.
    const classHits = (topLevel(file)?.get(root) ?? []).filter((s) => symbolTypeOf(s) === "class");
    const bound = uniqueBinding(file, root, callerSym);
    let importedClass: Extract<ResolvedValue, { kind: "symbol" }> | null = null;
    if (bound && bound !== "conflict" && bound.imported !== "*") {
      const modFile = resolveModule(file, bound.module);
      if (modFile) {
        const r = resolveModuleSymbol(modFile, bound.imported, new Set(), 0);
        if (r?.kind === "symbol" && r.symbolType === "class") importedClass = r;
      }
    }
    if (classHits.length + (importedClass ? 1 : 0) === 1) {
      if (segs.length !== 2) return null;
      const cls = classHits.length === 1 ? { file, name: root } : importedClass!;
      const target = `${cls.name}::${segs[1]}`;
      return symbolCount(cls.file, target) === 1
        ? { filePath: cls.file, symbolName: target }
        : null;
    }
    if (classHits.length > 1 || bound === "conflict" || !bound) return null;

    // Module- and name-bound dotted walks.
    let current: ResolvedValue | null;
    if (bound.imported === "*") {
      // Unaliased `import a.b.c` binds the top-level package `a`; the
      // callee's remaining segments walk submodules from there.
      const moduleName = bound.module.startsWith(".")
        ? bound.module
        : bound.module.includes(".") && bound.local === bound.module.split(".")[0]
          ? bound.module.split(".")[0]
          : bound.module;
      const modFile = resolveModule(file, moduleName);
      if (!modFile) return null;
      current = { kind: "module", file: modFile };
    } else {
      const modFile = resolveModule(file, bound.module);
      if (!modFile) return null;
      current = resolveModuleSymbol(modFile, bound.imported, new Set(), 0);
      if (!current) return null;
    }

    const rest = segs.slice(1);
    for (let i = 0; i < rest.length; i++) {
      const seg = rest[i];
      if (current.kind === "module") {
        current = resolveModuleSymbol(current.file, seg, new Set(), 0);
        if (!current) return null;
      } else {
        // A class accepts exactly one further segment, resolved to its
        // own method in the same file — never through inheritance.
        if (current.symbolType !== "class" || i !== rest.length - 1) return null;
        const target: string = `${current.name}::${seg}`;
        current =
          symbolCount(current.file, target) === 1
            ? { kind: "symbol", file: current.file, name: target, symbolType: "function" }
            : null;
        if (!current) return null;
      }
    }
    return current.kind === "symbol" ? { filePath: current.file, symbolName: current.name } : null;
  }

  return { resolveModule, resolveCall };
}

/**
 * Base classes named in each class header (`class A(Base, mod.Mixin,
 * metaclass=M):`), as written. Keyword arguments and anything that is not a
 * dotted name (calls, `Generic[T]` keeps `Generic`) are dropped. Keys are the
 * class symbols' names; a header is matched to the smallest class symbol of
 * that name whose range contains it.
 */
export function extractPythonBases(
  source: string,
  symbols: Array<SymbolRange>,
): Map<string, string[]> {
  const bases = new Map<string, string[]>();
  const classes = symbols.filter(
    (symbol) =>
      (symbol.symbolType ?? symbol.type) === "class" &&
      symbol.startLine !== undefined &&
      symbol.endLine !== undefined,
  );
  if (classes.length === 0) return bases;
  for (const statement of pythonLogicalStatements(blankPythonTrivia(source))) {
    const header = /^\s*class\s+([A-Za-z_]\w*)\s*\(/.exec(statement.text);
    if (!header) continue;
    const name = header[1]!;
    let depth = 1;
    let index = header[0].length;
    const args: string[] = [];
    let current = "";
    for (; index < statement.text.length && depth > 0; index++) {
      const ch = statement.text[index]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      if (depth === 0) break;
      if (ch === "," && depth === 1) {
        args.push(current);
        current = "";
      } else current += ch;
    }
    args.push(current);
    const targets = args
      .map((arg) => arg.trim())
      .filter((arg) => arg.length > 0 && !/^\*|^[A-Za-z_]\w*\s*=(?!=)/.test(arg))
      .map((arg) => arg.replace(/\[[\s\S]*$/, "").trim())
      .filter((arg) => /^[A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*$/.test(arg) && arg !== "object");
    if (targets.length === 0) continue;
    let owner: SymbolRange | undefined;
    for (const symbol of classes) {
      const short = symbol.name.split("::").pop();
      if (short !== name) continue;
      if (statement.startLine < symbol.startLine! || statement.startLine > symbol.endLine!)
        continue;
      if (!owner || symbol.endLine! - symbol.startLine! < owner.endLine! - owner.startLine!)
        owner = symbol;
    }
    if (owner) bases.set(owner.name, targets);
  }
  return bases;
}

/** Record each class symbol's bases as `extends` heritage, in place. */
export function attachPythonBases(
  source: string,
  symbols: Array<
    SymbolRange & { heritage?: Array<{ kind: "extends" | "implements"; target: string }> }
  >,
): void {
  for (const [name, targets] of extractPythonBases(source, symbols)) {
    const symbol = symbols.find((entry) => entry.name === name);
    if (symbol) symbol.heritage = targets.map((target) => ({ kind: "extends" as const, target }));
  }
}
