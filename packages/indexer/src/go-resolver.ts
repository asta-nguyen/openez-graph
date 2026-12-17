import fs from "node:fs";
import path from "node:path";

/**
 * Bounded Go module/package resolution for graph edges. Reads `go.mod`
 * module directives and Go source headers at graph-build time; nothing is
 * persisted. See docs/agent-devkit/changes/archive/2026-10-20-39-go-indexing-accuracy.
 *
 * - Module matching: longest `/`-bounded module-path prefix wins; a tie goes
 *   to the importing file's own module.
 * - Package identity: (directory, declared package name). `_test.go` files
 *   never provide import targets; a directory with more than one non-test
 *   package name resolves to nothing.
 * - Import names: explicit alias wins; an unaliased workspace import binds
 *   the target's declared package name; external/blank/dot imports bind no
 *   name. Two imports binding one name drop calls through it.
 * - Shadowing is function-granular: receivers, parameters, result names, and
 *   `:=`/`var`/`const` names inside a function drop calls whose root matches.
 */

const IGNORED_DIR = /^(?:vendor|testdata|_.*|\..*)$/;

export interface GoFileContext {
  /** Declared `package` name of this file, or null when unreadable. */
  packageName: string | null;
  /** Bound import name -> resolved workspace package. */
  imports: Map<string, { dir: string; packageName: string }>;
  /** Bound names seen more than once across this file's imports. */
  ambiguousNames: Set<string>;
  /** Local names per caller symbol name (`Func` or `Type::Method`). */
  localNamesByCaller: Map<string, Set<string>>;
  /** Workspace-relative directory of the package this file belongs to. */
  packageDir: string;
  /** Names bound by imports from outside the workspace (best guess: the
   *  alias, or the last path element without a `/vN` suffix). */
  externalImports: Set<string>;
}

interface GoModule {
  /** Module path from the `module` directive. */
  modulePath: string;
  /** Workspace-relative directory containing go.mod. */
  dir: string;
}

export interface GoResolver {
  /** Per-file Go context: package decl, bound imports, local names. */
  contextForFile(relPath: string): GoFileContext | null;
  /** Resolve an import specifier to {dir, packageName} or null. */
  packageForImport(
    importerRel: string,
    importPath: string,
  ): { dir: string; packageName: string } | null;
  /** Workspace files in a directory declaring `packageName`. When
   *  `includeTests` is false, `_test.go` files are excluded (import-target
   *  eligibility); when true, `_test.go` files declaring the same package
   *  name join the caller's own package. */
  packageFiles(dir: string, packageName: string, includeTests: boolean): string[];
  /** Static type of `expr` as seen inside `callerName` of `relPath`. */
  typeOfExpression(relPath: string, callerName: string, expr: string): GoTypeHint;
  /** Embedded field types of a workspace struct, for promoted methods. */
  embeddedTypes(type: GoTypeRef): GoTypeRef[];
  /** True when `type` is declared as an interface in its package. */
  isInterface(type: GoTypeRef): boolean;
  /** Method names called on values whose declared type comes from outside
   *  the workspace (`b *bytes.Buffer`, `r *http.Request`). With `relevant`,
   *  only names it accepts are looked for (the others are never typed, which is most of the
   *  cost); the result is cached per `relevant` function. */
  externalMethodNames(relevant?: (member: string) => boolean): Set<string>;
}

/** A named type declared in a workspace package directory. */
export interface GoTypeRef {
  dir: string;
  name: string;
}

/** Result of a type lookup: a workspace type, a type from outside the
 *  workspace (stdlib, modules, builtins), conflicting bindings, or unknown. */
export type GoTypeHint =
  | ({ kind: "type" } & GoTypeRef)
  | { kind: "external" }
  | { kind: "conflict" }
  | null;

const GO_BUILTIN_TYPES = new Set([
  "bool",
  "byte",
  "complex64",
  "complex128",
  "error",
  "float32",
  "float64",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "rune",
  "string",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
  "any",
]);

/** Blank comments (and optionally string contents), preserving byte offsets
 *  and newlines so positions stay meaningful. Import parsing blanks comments
 *  only — import paths are string literals and must survive; the header
 *  boundary (first top-level keyword) already excludes import-like text in
 *  strings, which can only appear inside declarations. */
function blankGo(source: string, blankStrings: boolean): string {
  const n = source.length;
  const parts: string[] = [];
  let anchor = 0;

  /** Blank `[from, to)` with spaces, preserving newlines unless told not to
   *  (escaped newlines in interpreted string literals). */
  const blank = (from: number, to: number, keepNewlines: boolean): void => {
    if (to <= from) return;
    if (from > anchor) parts.push(source.slice(anchor, from));
    if (!keepNewlines) {
      parts.push(" ".repeat(to - from));
    } else {
      let run = from;
      for (let k = from; k < to; k++) {
        if (source.charCodeAt(k) === 10) {
          if (k > run) parts.push(" ".repeat(k - run));
          parts.push("\n");
          run = k + 1;
        }
      }
      if (to > run) parts.push(" ".repeat(to - run));
    }
    anchor = to;
  };

  let i = 0;
  while (i < n) {
    const c = source.charCodeAt(i);
    if (c === 47 && i + 1 < n) {
      const next = source.charCodeAt(i + 1);
      if (next === 47) {
        let end = i + 1;
        while (end < n && source.charCodeAt(end) !== 10) end++;
        blank(i, end, true);
        i = end;
        continue;
      }
      if (next === 42) {
        let end = i + 2;
        while (
          end < n &&
          !(source.charCodeAt(end) === 42 && end + 1 < n && source.charCodeAt(end + 1) === 47)
        ) {
          end++;
        }
        if (end < n) end += 2;
        blank(i, end, true);
        i = end;
        continue;
      }
    }
    if (blankStrings && (c === 34 || c === 39 || c === 96)) {
      const quote = c;
      let end = i + 1;
      if (quote === 96) {
        while (end < n && source.charCodeAt(end) !== 96) end++;
        if (end < n) end++;
        blank(i, end, true);
        i = end;
        continue;
      }
      let segStart = i;
      while (end < n) {
        const cc = source.charCodeAt(end);
        if (cc === 92) {
          blank(segStart, end, true);
          const escEnd = Math.min(end + 2, n);
          blank(end, escEnd, false);
          end = escEnd;
          segStart = end;
          continue;
        }
        end++;
        if (cc === quote) break;
      }
      blank(segStart, end, true);
      i = end;
      continue;
    }
    i++;
  }
  if (parts.length === 0) return source;
  if (anchor < n) parts.push(source.slice(anchor));
  return parts.join("");
}

/** Comments and string/rune literal contents blanked. */
export function blankGoTrivia(source: string): string {
  return blankGo(source, true);
}

/** Comments blanked; string contents kept. */
export function blankGoComments(source: string): string {
  return blankGo(source, false);
}

/** `package X` declaration from blanked source, or null. */
function packageDeclOf(blanked: string): string | null {
  const m = /^[ \t]*package[ \t]+([A-Za-z_]\w*)/m.exec(blanked);
  return m ? m[1] : null;
}

/** Read the `module` directive from go.mod text (comments stripped, optional
 *  quotes removed). */
function moduleDirectiveOf(text: string): string | null {
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (/^module\s+\(/.test(line)) break; // `module (…)` blocks unsupported
    const m = /^module\s+(?:"([^"]+)"|`([^`]+)`|(\S+))/.exec(line);
    if (m) {
      const p = m[1] ?? m[2] ?? m[3];
      if (/^[A-Za-z0-9][\w.\-~/]*$/.test(p)) return p;
    }
    if (line.startsWith("module")) break; // `module (…)` blocks unsupported
  }
  return null;
}

interface ImportSpec {
  /** Written alias, `_`, `.`, or null when unaliased. */
  alias: string | null;
  path: string;
}

/** Parse the import header: everything up to the first top-level
 *  `func`/`type`/`var`/`const` keyword outside strings/comments. */
function extractImportSpecs(blanked: string): ImportSpec[] {
  const specs: ImportSpec[] = [];
  // Scan only the header — stop at the first top-level keyword that starts a
  // declaration body (`func`, `type`, `var`, `const` at column 0-ish).
  const headerEnd = /^[ \t]*(func|type|var|const)\b/m.exec(blanked)?.index ?? blanked.length;
  const header = blanked.slice(0, headerEnd);
  const importRe = /\bimport\s*(?:\(([^)]*)\)|([^\n]*))/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(header)) !== null) {
    const block = m[1] !== undefined ? m[1] : m[2];
    if (block === undefined) continue;
    for (const line of block.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spec =
        /^(?:(\S+)\s+)?["']([^"']+)["']?$/.exec(trimmed) ??
        /^(?:(\S+)\s+)?["']([^"']+)["']/.exec(trimmed);
      if (!spec) continue;
      const alias = spec[1] && spec[1] !== '"' ? spec[1] : null;
      specs.push({ alias, path: spec[2] });
    }
  }
  return specs;
}

/** Brace-match the body of a function starting at `braceIndex` (`{`). */
function bodyRange(blanked: string, braceIndex: number): { start: number; end: number } | null {
  let depth = 0;
  for (let i = braceIndex; i < blanked.length; i++) {
    if (blanked[i] === "{") depth++;
    else if (blanked[i] === "}") {
      depth--;
      if (depth === 0) return { start: braceIndex, end: i };
    }
  }
  return null;
}

/** Identifier list from a comma-separated segment like `a, b int` → [a,b];
 *  `x *T` → [x]; bare types (`int`, `*T`, `[]byte`) → []. */
function namesBeforeType(segment: string): string[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  const words = trimmed.split(/\s+/);
  // `a, b int` is already split by commas at the caller level when the list
  // contains commas before the type — handled by caller splitting on commas
  // only up to the last type word.
  if (words.length >= 2)
    return words
      .slice(0, -1)
      .flatMap((w) => w.split(","))
      .map((w) => w.trim())
      .filter((w) => /^[A-Za-z_]\w*$/.test(w));
  // single word — could be a bare type (`int`) or a named param (`x`); treat
  // trailing `*`/`[]` markers as part of the word.
  return [];
}

/** Collect parameter/result names from a parenthesized list `(...)`. */
function namesInParamList(text: string): string[] {
  const inner = text.replace(/^\(/, "").replace(/\)$/, "");
  const names: string[] = [];
  // Split by commas at depth 0. A bare name belongs to the next typed group,
  // as in `a, b T`.
  const segments: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of inner) {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      segments.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const s = segment.trim();
    if (!s) continue;
    // `name type`, `name1, name2 type`, or bare `type`
    const commaNames = s.split(/\s*,\s*/);
    if (commaNames.length > 1) {
      // all but the last comma part are names; the last holds `name type`
      for (const piece of commaNames.slice(0, -1)) {
        if (/^[A-Za-z_]\w*$/.test(piece.trim())) names.push(piece.trim());
      }
      const last = commaNames[commaNames.length - 1];
      const words = last.trim().split(/\s+/);
      if (words.length >= 2 && /^[A-Za-z_]\w*$/.test(words[0])) names.push(words[0]);
      continue;
    }
    const typedNames = namesBeforeType(s);
    names.push(...typedNames);
    if (
      !typedNames.length &&
      /^[A-Za-z_]\w*$/.test(s) &&
      segments[i + 1] &&
      namesBeforeType(segments[i + 1]).length
    ) {
      names.push(s);
    }
  }
  return names;
}

/** Function-level locals: `:=` declarations, `var`/`const` names, and
 *  range/for/if/switch clause variables inside a body range. */
function localsInBody(body: string): string[] {
  const names = new Set<string>();
  const shortDecl =
    /(?:^|[;{}\n])\s*(?:if\s+|for\s+|switch\s+|else\s+|case\s+|go\s+|defer\s+|return\s+)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:=/g;
  let m: RegExpExecArray | null;
  while ((m = shortDecl.exec(body)) !== null) {
    for (const name of m[1].split(",")) names.add(name.trim());
  }
  const varConst =
    /(?:^|[;{}\n])\s*(?:var|const)\s+(?:\(\s*)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)/g;
  while ((m = varConst.exec(body)) !== null) {
    for (const n of m[1].split(",")) {
      const name = n.trim();
      if (name !== "_") names.add(name);
    }
  }
  const groupedVarConst = /(?:^|[;{}\n])\s*(?:var|const)\s*\(([^)]*)\)/g;
  while ((m = groupedVarConst.exec(body)) !== null) {
    for (const line of m[1].split("\n")) {
      const head = /^[ \t]*([A-Za-z_]\w*)/.exec(line);
      if (head && head[1] !== "_") names.add(head[1]);
    }
  }
  const rangeVars = /\bfor\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::=|=)\s*range\b/g;
  while ((m = rangeVars.exec(body)) !== null) {
    for (const name of m[1].split(",")) {
      const n = name.trim();
      if (n !== "_") names.add(n);
    }
  }
  return [...names];
}

/** Signature pieces of a `func` declaration found at `funcIndex`. */
interface GoFuncSig {
  name: string;
  receiverType: string | null;
  localNames: string[];
  bodyStart: number;
  bodyEnd: number;
  /** Declared or assigned bindings: `type` is a type expression, `value` an
   *  expression whose type is inferred on demand (`first` takes the first
   *  result of a multi-value right-hand side). */
  bindings: GoBinding[];
  /** First result type of the signature, as written, or null. */
  resultType: string | null;
}

interface GoBinding {
  name: string;
  kind: "type" | "value" | "first";
  text: string;
}

/** Split `text` on `sep` at bracket depth 0. */
function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/** `(a, b int, c *T)` → [[a,int],[b,int],[c,*T]]. Unnamed lists give []. */
function bindingsInParamList(text: string): Array<[string, string]> {
  const inner = text.replace(/^\(/, "").replace(/\)$/, "");
  const segments = splitTopLevel(inner, ",").map((part) => part.trim());
  const out: Array<[string, string]> = [];
  let pending: string[] = [];
  for (const segment of segments) {
    if (!segment) continue;
    const m = /^([A-Za-z_]\w*)\s+(\S[\s\S]*)$/.exec(segment);
    if (m) {
      for (const name of [...pending, m[1]]) out.push([name, m[2].trim()]);
      pending = [];
    } else if (/^[A-Za-z_]\w*$/.test(segment)) {
      pending.push(segment);
    } else {
      pending = [];
    }
  }
  return out;
}

/** Bindings introduced inside a function body: `x := expr`, `x, y := a, b`,
 *  `var x T`, `var x = expr`, and grouped `var (...)` lines. */
function bindingsInBody(body: string): GoBinding[] {
  const out: GoBinding[] = [];
  const addPairs = (names: string[], values: string[]) => {
    const cleanNames = names.map((n) => n.trim());
    if (values.length === cleanNames.length) {
      cleanNames.forEach((name, i) => {
        if (name !== "_") out.push({ name, kind: "value", text: values[i].trim() });
      });
    } else if (values.length === 1 && cleanNames[0] && cleanNames[0] !== "_") {
      out.push({ name: cleanNames[0], kind: "first", text: values[0].trim() });
    }
  };
  const shortDecl =
    /(?:^|[;{}\n])[ \t]*(?:if[ \t]+|switch[ \t]+|else[ \t]+if[ \t]+)?([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)[ \t]*:=[ \t]*([^\n]*)/g;
  let m: RegExpExecArray | null;
  while ((m = shortDecl.exec(body)) !== null) {
    if (/^range\b/.test(m[2])) continue;
    const rhs = splitTopLevel(m[2], ";")[0] ?? "";
    addPairs(m[1].split(","), splitTopLevel(rhs, ","));
  }
  const varDecl =
    /(?:^|[;{}\n])[ \t]*var[ \t]+([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)[ \t]*([^\n;]*)/g;
  while ((m = varDecl.exec(body)) !== null) {
    pushVarSpec(m[1], m[2], out, addPairs);
  }
  const groupedVar = /(?:^|[;{}\n])[ \t]*var[ \t]*\(([^)]*)\)/g;
  while ((m = groupedVar.exec(body)) !== null) {
    for (const line of m[1].split("\n")) {
      const spec = /^[ \t]*([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)[ \t]*(.*)$/.exec(line);
      if (spec) pushVarSpec(spec[1], spec[2], out, addPairs);
    }
  }
  return out;
}

function pushVarSpec(
  namesText: string,
  rest: string,
  out: GoBinding[],
  addPairs: (names: string[], values: string[]) => void,
): void {
  const names = namesText.split(",").map((n) => n.trim());
  const eq = rest.indexOf("=");
  const typeText = (eq >= 0 ? rest.slice(0, eq) : rest).trim();
  if (typeText) {
    for (const name of names) if (name !== "_") out.push({ name, kind: "type", text: typeText });
  } else if (eq >= 0) {
    addPairs(names, splitTopLevel(rest.slice(eq + 1), ","));
  }
}

function receiverTypeOf(recvText: string): string | null {
  const inner = recvText.replace(/^\(+|\)+$/g, "").trim();
  const parts = inner.split(/\s+/);
  const last = parts[parts.length - 1];
  if (!last) return null;
  // Keep generic arguments (Stack[T]) — caller keys must match the parser's
  // qualified symbol names (`Stack[T]::Push`). Slices still reduce ([]byte →
  // byte) like the tree-sitter receiver normalization.
  return last.replace(/^\*/, "").replace(/^\[\]/, "") || null;
}

function scanFuncLocals(blanked: string): GoFuncSig[] {
  const sigs: GoFuncSig[] = [];
  const funcRe = /\bfunc\s*(\([^)]*\))?\s*([A-Za-z_]\w*)\s*(\(|\[)/g;
  let m: RegExpExecArray | null;
  while ((m = funcRe.exec(blanked)) !== null) {
    const receiver = m[1];
    const name = m[2];
    // m[0] consumed the opening `(` or `[` of params/type-params.
    let i = m.index + m[0].length;
    if (m[3] === "[") {
      // generic type params — skip to matching ], then expect (
      let depth = 1;
      while (i < blanked.length && depth > 0) {
        if (blanked[i] === "[") depth++;
        else if (blanked[i] === "]") depth--;
        i++;
      }
      while (i < blanked.length && /\s/.test(blanked[i])) i++;
      if (blanked[i] !== "(") continue;
      i++;
    }
    const paramsStart = i - 1;
    let depth = 1;
    while (i < blanked.length && depth > 0) {
      if (blanked[i] === "(") depth++;
      else if (blanked[i] === ")") depth--;
      i++;
    }
    const paramsEnd = i;
    // Results: optional `(...)` or bare type word.
    let j = i;
    while (j < blanked.length && /\s/.test(blanked[j]) && blanked[j] !== "\n") j++;
    let resultsText = "";
    if (blanked[j] === "(") {
      depth = 1;
      const rStart = j;
      j++;
      while (j < blanked.length && depth > 0) {
        if (blanked[j] === "(") depth++;
        else if (blanked[j] === ")") depth--;
        j++;
      }
      resultsText = blanked.slice(rStart, j);
      while (j < blanked.length && /\s/.test(blanked[j])) j++;
    } else {
      // bare result type: consume identifier/*T/[]T until `{` or `\n`
      const typeRe = /^[A-Za-z_*[\],\w.]+/;
      const tm = typeRe.exec(blanked.slice(j, j + 200));
      if (tm) j += tm[0].length;
      while (j < blanked.length && /\s/.test(blanked[j]) && blanked[j] !== "\n") j++;
    }
    if (blanked[j] !== "{") continue; // declaration without body
    const range = bodyRange(blanked, j);
    if (!range) continue;
    const locals = new Set<string>();
    const bindings: GoBinding[] = [];
    if (receiver) {
      // receiver text `(v *T)` — first word is the var name
      const recvName = /^[ \t]*([A-Za-z_]\w*)/.exec(receiver.replace(/^\(+|\)+$/g, ""));
      if (recvName) locals.add(recvName[1]);
    }
    for (const [name, type] of [
      ...(receiver ? bindingsInParamList(receiver) : []),
      ...bindingsInParamList(blanked.slice(paramsStart, paramsEnd)),
      ...(resultsText ? bindingsInParamList(resultsText) : []),
    ]) {
      bindings.push({ name, kind: "type", text: type });
    }
    bindings.push(...bindingsInBody(blanked.slice(range.start + 1, range.end)));
    let resultType: string | null = null;
    if (resultsText) {
      const first = splitTopLevel(resultsText.replace(/^\(/, "").replace(/\)$/, ""), ",")[0];
      const words = (first ?? "").trim().split(/\s+/);
      resultType = words.length >= 2 ? words.slice(1).join(" ") : (words[0] ?? null) || null;
    } else {
      const tm = /^[ \t]*([A-Za-z_*[\]\w.]+)[ \t]*\{/.exec(blanked.slice(paramsEnd, j + 1));
      resultType = tm ? tm[1] : null;
    }
    for (const n of namesInParamList(blanked.slice(paramsStart, paramsEnd))) locals.add(n);
    if (resultsText) for (const n of namesInParamList(resultsText)) locals.add(n);
    for (const n of localsInBody(blanked.slice(range.start, range.end + 1))) locals.add(n);
    sigs.push({
      name,
      receiverType: receiver ? receiverTypeOf(receiver) : null,
      localNames: [...locals],
      bodyStart: range.start,
      bodyEnd: range.end,
      bindings,
      resultType,
    });
  }

  // The graph attributes calls inside function literals to their containing
  // named function, so their parameters shadow imports for that caller too.
  const literalRe = /\bfunc\s*\(/g;
  while ((m = literalRe.exec(blanked)) !== null) {
    const owner = sigs.find((sig) => m!.index > sig.bodyStart && m!.index < sig.bodyEnd);
    if (!owner) continue;
    let i = m.index + m[0].length;
    const paramsStart = i - 1;
    let depth = 1;
    while (i < blanked.length && depth > 0) {
      if (blanked[i] === "(") depth++;
      else if (blanked[i] === ")") depth--;
      i++;
    }
    const paramsEnd = i;
    if (depth !== 0) continue;
    for (const name of namesInParamList(blanked.slice(paramsStart, paramsEnd))) {
      owner.localNames.push(name);
    }
    for (const [name, type] of bindingsInParamList(blanked.slice(paramsStart, paramsEnd))) {
      owner.bindings.push({ name, kind: "type", text: type });
    }
  }
  return sigs;
}

export function createGoResolver(options: {
  workspaceRoot: string;
  /** Workspace-relative .go file paths known to the index. */
  goFiles: string[];
}): GoResolver {
  const { workspaceRoot, goFiles } = options;
  const modules: GoModule[] = [];
  const moduleByDir = new Map<string, GoModule | null>();
  const contextCache = new Map<string, GoFileContext | null>();
  const packageCache = new Map<string, { dir: string; packageName: string } | null>();
  const goFileSet = new Set(goFiles.map((p) => p.split(path.sep).join("/")));

  const readFile = (relPath: string): string | null => {
    try {
      return fs.readFileSync(path.join(workspaceRoot, relPath), "utf8");
    } catch {
      return null;
    }
  };

  const sourceCache = new Map<string, string | null>();
  const commentBlankCache = new Map<string, string | null>();
  const triviaBlankCache = new Map<string, string | null>();
  const sourceOf = (relPath: string): string | null => {
    if (!sourceCache.has(relPath)) sourceCache.set(relPath, readFile(relPath));
    return sourceCache.get(relPath)!;
  };
  const commentBlankedOf = (relPath: string): string | null => {
    if (!commentBlankCache.has(relPath)) {
      const text = sourceOf(relPath);
      commentBlankCache.set(relPath, text === null ? null : blankGoComments(text));
    }
    return commentBlankCache.get(relPath)!;
  };
  const triviaBlankedOf = (relPath: string): string | null => {
    if (!triviaBlankCache.has(relPath)) {
      const text = sourceOf(relPath);
      triviaBlankCache.set(relPath, text === null ? null : blankGoTrivia(text));
    }
    return triviaBlankCache.get(relPath)!;
  };

  // Discover go.mod files: walk up from each .go file's directory.
  const goModDirs = new Set<string>();
  const norm = (p: string) => p.split(path.sep).join("/");
  for (const file of goFiles) {
    let dir = norm(path.dirname(file));
    for (;;) {
      if (dir === "." || dir === "" || dir === "/") break;
      const parts = dir.split("/");
      if (parts.some((seg) => IGNORED_DIR.test(seg))) break;
      goModDirs.add(dir);
      dir = norm(path.dirname(dir));
    }
    goModDirs.add(".");
  }
  for (const dir of [...goModDirs].sort((a, b) => b.length - a.length)) {
    const rel = dir === "." ? "go.mod" : `${dir}/go.mod`;
    const text = readFile(rel);
    if (text === null) continue;
    const modulePath = moduleDirectiveOf(text);
    const moduleDir = dir === "." ? "" : dir;
    if (!modulePath) {
      moduleByDir.set(moduleDir, null);
      continue;
    }
    const mod: GoModule = { modulePath, dir: dir === "." ? "" : dir };
    modules.push(mod);
    moduleByDir.set(moduleDir, mod);
  }

  function moduleForFile(relPath: string): GoModule | null | undefined {
    let dir = norm(path.dirname(relPath));
    for (;;) {
      const key = dir === "." ? "" : dir;
      if (moduleByDir.has(key)) return moduleByDir.get(key) ?? null;
      if (dir === "." || dir === "" || dir === "/") return undefined;
      dir = norm(path.dirname(dir));
    }
  }

  // One pass over every Go file: directory → declared package names and file
  // lists. Keeps `declaredPackageName`/`packageFiles` O(1)-ish instead of
  // rescanning the whole workspace per call edge.
  interface DirEntry {
    nonTestNames: Set<string>;
    filesByPackage: Map<string, { regular: string[]; tests: string[] }>;
  }
  const dirIndex = new Map<string, DirEntry>();
  for (const file of goFileSet) {
    const rawDir = norm(path.dirname(file));
    const dir = rawDir === "." ? "" : rawDir;
    const blanked = commentBlankedOf(file);
    if (!blanked) continue;
    const name = packageDeclOf(blanked);
    if (!name) continue;
    let entry = dirIndex.get(dir);
    if (!entry) {
      entry = { nonTestNames: new Set(), filesByPackage: new Map() };
      dirIndex.set(dir, entry);
    }
    const isTest = file.endsWith("_test.go");
    if (!isTest && !name.endsWith("_test")) entry.nonTestNames.add(name);
    let bucket = entry.filesByPackage.get(name);
    if (!bucket) {
      bucket = { regular: [], tests: [] };
      entry.filesByPackage.set(name, bucket);
    }
    (isTest ? bucket.tests : bucket.regular).push(file);
  }

  /** Declared non-test package names in a directory. >1 → ambiguous. */
  function declaredPackageName(dir: string): string | null {
    const names = dirIndex.get(dir)?.nonTestNames;
    return names && names.size === 1 ? [...names][0] : null;
  }

  function packageFiles(dir: string, packageName: string, includeTests: boolean): string[] {
    const bucket = dirIndex.get(dir)?.filesByPackage.get(packageName);
    if (!bucket) return [];
    return includeTests ? [...bucket.regular, ...bucket.tests] : bucket.regular;
  }

  function packageForImport(
    importerRel: string,
    importPath: string,
  ): { dir: string; packageName: string } | null {
    const key = `${importerRel}\0${importPath}`;
    if (packageCache.has(key)) return packageCache.get(key)!;
    const own = moduleForFile(importerRel);
    // A malformed go.mod is a boundary, not permission to inherit its parent.
    if (own === null) {
      packageCache.set(key, null);
      return null;
    }
    let bestLength = -1;
    const matches: GoModule[] = [];
    for (const mod of modules) {
      if (importPath !== mod.modulePath && !importPath.startsWith(`${mod.modulePath}/`)) continue;
      if (mod.modulePath.length > bestLength) {
        bestLength = mod.modulePath.length;
        matches.length = 0;
        matches.push(mod);
      } else if (mod.modulePath.length === bestLength) {
        matches.push(mod);
      }
    }
    const best = matches.length === 1 ? matches[0] : (matches.find((mod) => mod === own) ?? null);
    let resolved: { dir: string; packageName: string } | null = null;
    if (best) {
      const rest = importPath.slice(best.modulePath.length).replace(/^\//, "");
      const dir = best.dir ? (rest ? `${best.dir}/${rest}` : best.dir) : rest;
      const ignoredTarget = dir.split("/").some((part) => IGNORED_DIR.test(part));
      const packageName = ignoredTarget ? null : declaredPackageName(dir);
      if (packageName) resolved = { dir, packageName };
    }
    packageCache.set(key, resolved);
    return resolved;
  }

  function contextForFile(relPath: string): GoFileContext | null {
    const rel = norm(relPath);
    if (contextCache.has(rel)) return contextCache.get(rel)!;
    const commentBlanked = commentBlankedOf(rel);
    if (commentBlanked === null) {
      contextCache.set(rel, null);
      return null;
    }
    const packageName = packageDeclOf(commentBlanked);
    const imports = new Map<string, { dir: string; packageName: string }>();
    const ambiguousNames = new Set<string>();
    const bound = new Map<string, number>();
    const externalImports = new Set<string>();
    for (const spec of extractImportSpecs(commentBlanked)) {
      const alias = spec.alias;
      if (alias === "_" || alias === ".") continue; // blank/dot bind nothing
      const target = packageForImport(rel, spec.path);
      if (!target) {
        // external/unmatched imports bind no name for package calls
        externalImports.add(alias ?? externalPackageName(spec.path));
        continue;
      }
      const name = alias ?? target.packageName;
      bound.set(name, (bound.get(name) ?? 0) + 1);
      imports.set(name, target);
    }
    for (const [name, count] of bound) {
      if (count > 1) ambiguousNames.add(name);
    }

    const localNamesByCaller = new Map<string, Set<string>>();
    for (const sig of sigsOf(rel)) {
      const caller = sig.receiverType ? `${sig.receiverType}::${sig.name}` : sig.name;
      const set = localNamesByCaller.get(caller) ?? new Set<string>();
      for (const n of sig.localNames) set.add(n);
      localNamesByCaller.set(caller, set);
    }

    const dir = norm(path.dirname(rel));
    const ctx: GoFileContext = {
      packageName,
      imports,
      ambiguousNames,
      localNamesByCaller,
      packageDir: dir === "." ? "" : dir,
      externalImports,
    };
    contextCache.set(rel, ctx);
    return ctx;
  }

  // ── Static types for method calls ──
  // Bindings come from parameter, result, receiver, `var` and `:=` text; the
  // type of a value is inferred from composite literals, `new(T)`, type
  // assertions, conversions-free calls of workspace functions (their first
  // result type), struct fields, and other bindings. Anything else is
  // unknown, which the caller treats as "no hint".

  const sigCache = new Map<string, GoFuncSig[]>();
  const sigsOf = (rel: string): GoFuncSig[] => {
    let sigs = sigCache.get(rel);
    if (!sigs) {
      sigs = scanFuncLocals(triviaBlankedOf(rel) ?? "");
      sigCache.set(rel, sigs);
    }
    return sigs;
  };
  const callerKey = (sig: GoFuncSig) =>
    sig.receiverType ? `${sig.receiverType}::${sig.name}` : sig.name;

  interface GoPackageTypes {
    /** Struct name → field name → {type text, declaring file}. */
    fields: Map<string, Map<string, { type: string; file: string }>>;
    /** Struct name → embedded field types, with the declaring file. */
    embedded: Map<string, Array<{ type: string; file: string }>>;
    interfaces: Set<string>;
    declared: Set<string>;
    /** Package-level function name → first result type and declaring file. */
    results: Map<string, { type: string; file: string } | null>;
  }
  const packageTypesCache = new Map<string, GoPackageTypes>();
  function packageTypes(dir: string): GoPackageTypes {
    const cached = packageTypesCache.get(dir);
    if (cached) return cached;
    const info: GoPackageTypes = {
      fields: new Map(),
      embedded: new Map(),
      interfaces: new Set(),
      declared: new Set(),
      results: new Map(),
    };
    const entry = dirIndex.get(dir);
    const files = entry
      ? [...entry.filesByPackage.values()].flatMap((b) => [...b.regular, ...b.tests])
      : [];
    for (const file of files) {
      const text = triviaBlankedOf(file) ?? "";
      // `type T struct {`, and `T struct {` inside a `type (...)` group.
      const typeRe =
        /^[ \t]*(?:type[ \t]+)?([A-Za-z_]\w*)(?:\[[^\]\n]*\])?[ \t]+(struct|interface)[ \t]*\{/gm;
      let m: RegExpExecArray | null;
      while ((m = typeRe.exec(text)) !== null) {
        const name = m[1];
        info.declared.add(name);
        if (m[2] === "interface") {
          info.interfaces.add(name);
          continue;
        }
        const brace = m.index + m[0].length - 1;
        const range = bodyRange(text, brace);
        if (!range) continue;
        const fields = new Map<string, { type: string; file: string }>();
        const embedded: Array<{ type: string; file: string }> = [];
        for (const rawLine of text.slice(range.start + 1, range.end).split(/[\n;]/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const named = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+([^\s].*?)\s*$/.exec(line);
          if (named && !/^[\w.*]+$/.test(line)) {
            const type = named[2].replace(/\s+$/, "");
            for (const field of named[1].split(",")) fields.set(field.trim(), { type, file });
          } else if (/^\*?[A-Za-z_][\w.]*$/.test(line)) {
            embedded.push({ type: line, file });
            const short = line.replace(/^\*/, "").split(".").pop()!;
            fields.set(short, { type: line, file });
          }
        }
        info.fields.set(name, fields);
        info.embedded.set(name, embedded);
      }
      const otherType = /^[ \t]*type[ \t]+([A-Za-z_]\w*)\b/gm;
      while ((m = otherType.exec(text)) !== null) info.declared.add(m[1]);
      for (const sig of sigsOf(file)) {
        if (sig.receiverType) continue;
        const value = sig.resultType ? { type: sig.resultType, file } : null;
        info.results.set(sig.name, info.results.has(sig.name) ? null : value);
      }
    }
    packageTypesCache.set(dir, info);
    return info;
  }

  const fileDir = (rel: string) => {
    const dir = norm(path.dirname(rel));
    return dir === "." ? "" : dir;
  };

  /** Resolve a written type (`*T`, `pkg.T`, `T[K]`) as seen from `rel`. */
  function resolveTypeText(rel: string, typeText: string): GoTypeHint {
    const text = typeText
      .trim()
      .replace(/^(?:\*|&)+/, "")
      .replace(/\[[^\]]*\]$/, "")
      .trim();
    const qualified = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(text);
    if (qualified) {
      const ctx = contextForFile(rel);
      if (ctx?.ambiguousNames.has(qualified[1])) return null;
      const target = ctx?.imports.get(qualified[1]);
      if (!target) return { kind: "external" };
      return { kind: "type", dir: target.dir, name: qualified[2] };
    }
    if (!/^[A-Za-z_]\w*$/.test(text)) return null;
    if (GO_BUILTIN_TYPES.has(text)) return { kind: "external" };
    const dir = fileDir(rel);
    if (!packageTypes(dir).declared.has(text)) return null;
    return { kind: "type", dir, name: text };
  }

  function bindingsFor(rel: string, caller: string, name: string): GoBinding[] {
    return sigsOf(rel)
      .filter((sig) => callerKey(sig) === caller)
      .flatMap((sig) => sig.bindings.filter((b) => b.name === name));
  }

  function typeOfBinding(rel: string, caller: string, name: string, depth: number): GoTypeHint {
    const bindings = bindingsFor(rel, caller, name);
    if (bindings.length === 0) return null;
    let result: GoTypeHint = null;
    let sawUnknown = false;
    for (const binding of bindings) {
      const hint =
        binding.kind === "type"
          ? resolveTypeText(rel, binding.text)
          : inferExpression(rel, caller, binding.text, depth + 1, binding.kind === "first");
      if (!hint) {
        sawUnknown = true;
        continue;
      }
      if (hint.kind === "conflict") return hint;
      if (!result) result = hint;
      else if (!sameHint(result, hint)) return { kind: "conflict" };
    }
    // One known binding beside unknown ones could be a different type.
    if (result && sawUnknown && result.kind === "type") return { kind: "conflict" };
    return result;
  }

  function sameHint(a: NonNullable<GoTypeHint>, b: NonNullable<GoTypeHint>): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === "type" && b.kind === "type") return a.dir === b.dir && a.name === b.name;
    return true;
  }

  function fieldType(type: GoTypeRef, field: string, depth: number): GoTypeHint {
    if (depth > 3) return null;
    const info = packageTypes(type.dir);
    const own = info.fields.get(type.name)?.get(field);
    if (own) return resolveTypeText(own.file, own.type);
    for (const embedded of info.embedded.get(type.name) ?? []) {
      const inner = resolveTypeText(embedded.file, embedded.type);
      if (inner?.kind === "type") {
        const found = fieldType(inner, field, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function functionResult(dir: string, name: string): GoTypeHint {
    const result = packageTypes(dir).results.get(name);
    return result ? resolveTypeText(result.file, result.type) : null;
  }

  function inferExpression(
    rel: string,
    caller: string,
    rawExpr: string,
    depth: number,
    firstOfMany = false,
  ): GoTypeHint {
    if (depth > 4) return null;
    const expr = rawExpr.trim();
    if (!expr) return null;
    let m = /^&?((?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\{/.exec(expr);
    if (m) return resolveTypeText(rel, m[1]);
    m = /^new\(\s*([\w.*]+(?:\[[^\]]*\])?)\s*\)$/.exec(expr);
    if (m) return resolveTypeText(rel, m[1]);
    m = /\.\(\s*(\*?[A-Za-z_][\w.]*)\s*\)$/.exec(expr);
    if (m) return resolveTypeText(rel, m[1]);
    if (firstOfMany && !/\)$/.test(expr)) return null;
    m = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)(?:\[[^\]]*\])?\(/.exec(expr);
    if (m && closesAtEnd(expr, m[0].length - 1)) {
      const ctx = contextForFile(rel);
      const shadowed = ctx?.localNamesByCaller.get(caller)?.has(m[1]);
      if (!shadowed && ctx?.imports.has(m[1]) && !ctx.ambiguousNames.has(m[1])) {
        return functionResult(ctx.imports.get(m[1])!.dir, m[2]);
      }
      if (!shadowed && ctx?.externalImports.has(m[1])) return { kind: "external" };
      return null;
    }
    m = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\(/.exec(expr);
    if (m && closesAtEnd(expr, m[0].length - 1)) {
      if (GO_BUILTIN_TYPES.has(m[1])) return { kind: "external" };
      return functionResult(fileDir(rel), m[1]);
    }
    if (firstOfMany) return null;
    if (/^[A-Za-z_]\w*$/.test(expr)) return typeOfBinding(rel, caller, expr, depth);
    m = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.([A-Za-z_]\w*)$/.exec(expr);
    if (m) {
      const base = inferExpression(rel, caller, m[1], depth + 1);
      if (base?.kind === "type") return fieldType(base, m[2], 0);
      return base?.kind === "external" ? base : null;
    }
    return null;
  }

  /** True when the `(` at `open` closes at the end of `expr`. */
  function closesAtEnd(expr: string, open: number): boolean {
    let depth = 0;
    for (let i = open; i < expr.length; i++) {
      if (expr[i] === "(") depth++;
      else if (expr[i] === ")" && --depth === 0) return i === expr.length - 1;
    }
    return false;
  }

  function typeOfExpression(relPath: string, callerName: string, expr: string): GoTypeHint {
    const rel = norm(relPath);
    const root = /^([A-Za-z_]\w*)/.exec(expr.trim())?.[1];
    // A package qualifier is not a value.
    if (root && !expr.includes("(")) {
      const ctx = contextForFile(rel);
      const isPackage = ctx?.imports.has(root) || ctx?.externalImports.has(root);
      if (isPackage && !ctx?.localNamesByCaller.get(callerName)?.has(root)) return null;
    }
    return inferExpression(rel, callerName, expr, 0);
  }

  function embeddedTypes(type: GoTypeRef): GoTypeRef[] {
    const out: GoTypeRef[] = [];
    for (const embedded of packageTypes(type.dir).embedded.get(type.name) ?? []) {
      const hint = resolveTypeText(embedded.file, embedded.type);
      if (hint?.kind === "type") out.push({ dir: hint.dir, name: hint.name });
    }
    return out;
  }

  function isInterface(type: GoTypeRef): boolean {
    return packageTypes(type.dir).interfaces.has(type.name);
  }

  const WS_RE = /\s/;
  const isGoWordCode = (c: number): boolean =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);
  const isGoIdentStart = (c: number): boolean =>
    (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);

  const externalMethodsCache = new Map<((member: string) => boolean) | undefined, Set<string>>();
  function externalMethodNames(relevant?: (member: string) => boolean): Set<string> {
    const cached = externalMethodsCache.get(relevant);
    if (cached) return cached;
    const externalMethods = new Set<string>();
    externalMethodsCache.set(relevant, externalMethods);
    for (const file of goFileSet) {
      if (file.split("/").some((part) => IGNORED_DIR.test(part))) continue;
      const text = triviaBlankedOf(file) ?? "";
      // Typing a package's struct fields is costly, so it waits for a field access that matters.
      let externalFields: Set<string> | null = null;
      const isExternalField = (name: string): boolean =>
        (externalFields ??= externalFieldNames(fileDir(file))).has(name);
      for (const sig of sigsOf(file)) {
        const caller = callerKey(sig);
        const names = new Set(sig.bindings.map((b) => b.name));
        const body = text.slice(sig.bodyStart, sig.bodyEnd);
        const externalBindings = new Map<string, boolean>();
        const isExternalBinding = (name: string): boolean => {
          let external = externalBindings.get(name);
          if (external === undefined) {
            external = typeOfBinding(file, caller, name, 0)?.kind === "external";
            externalBindings.set(name, external);
          }
          return external;
        };
        let i = 0;
        while (i < body.length) {
          const c = body.charCodeAt(i);
          if (!isGoWordCode(c)) {
            i++;
            continue;
          }
          const start = i;
          i++;
          while (i < body.length && isGoWordCode(body.charCodeAt(i))) i++;
          if (body.charCodeAt(i) !== 46) continue;
          const token = body.slice(start, i);
          const afterDot = start > 0 && body.charCodeAt(start - 1) === 46;
          const isBinding = names.has(token);
          if (!afterDot && !isBinding) continue;
          const memberStart = i + 1;
          if (!isGoIdentStart(body.charCodeAt(memberStart))) continue;
          let memberEnd = memberStart + 1;
          while (memberEnd < body.length && isGoWordCode(body.charCodeAt(memberEnd))) memberEnd++;
          let p = memberEnd;
          while (p < body.length && WS_RE.test(body[p]!)) p++;
          if (body.charCodeAt(p) !== 40) continue;
          const member = body.slice(memberStart, memberEnd);
          if (relevant && !relevant(member)) continue;
          const isField = afterDot && isExternalField(token);
          if (!isField && !isBinding) continue;
          if (isField || isExternalBinding(token)) externalMethods.add(member);
        }
      }
    }
    return externalMethods;
  }

  const externalFieldCache = new Map<string, Set<string>>();
  /** Struct fields in a package whose declared type comes from outside the
   *  workspace, by name. */
  function externalFieldNames(dir: string): Set<string> {
    let names = externalFieldCache.get(dir);
    if (!names) {
      const found = new Set<string>();
      for (const fields of packageTypes(dir).fields.values()) {
        for (const [name, field] of fields) {
          if (resolveTypeText(field.file, field.type)?.kind === "external") found.add(name);
        }
      }
      names = found;
      externalFieldCache.set(dir, names);
    }
    return names;
  }

  return {
    contextForFile,
    packageForImport,
    packageFiles,
    typeOfExpression,
    embeddedTypes,
    isInterface,
    externalMethodNames,
  };
}

/** Default package name guess for an import path from outside the
 *  workspace: `gopkg.in/yaml.v3` → yaml, `github.com/x/go-kit/v2` → kit. */
function externalPackageName(importPath: string): string {
  const parts = importPath.split("/");
  let last = parts[parts.length - 1] ?? importPath;
  if (/^v\d+$/.test(last) && parts.length > 1) last = parts[parts.length - 2];
  return last
    .replace(/\.v\d+$/, "")
    .replace(/^go-/, "")
    .replace(/[-.]go$/, "")
    .replace(/-/g, "");
}

/** True when a workspace-relative path sits under a `vendor` segment. */
export function isGoVendorPath(relPath: string): boolean {
  return relPath.split("/").includes("vendor");
}
