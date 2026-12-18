import fs from "node:fs";
import path from "node:path";
import { arityFits } from "./overload-arity";

/**
 * C++ translation-unit include/call resolution for graph edges. A C++ file
 * sees itself plus the recursively reachable literal quoted includes inside
 * the workspace; calls resolve only to unique targets visible through that
 * closure. See docs/agent-devkit/changes/archive/2026-10-20-39-cpp-indexing-accuracy.
 *
 * - Include resolution: the literal quoted path is tried relative to the
 *   including file's directory, then the workspace root, then a unique
 *   path-suffix match among workspace C++ files. Angle/system includes are
 *   never extracted, and nothing may resolve outside the workspace.
 * - Pairing: a candidate name binds to the group of symbols sharing that
 *   qualified name across visible files. The group resolves only when it
 *   holds exactly one definition and at most one declaration (target = the
 *   definition) or exactly one declaration and no definitions.
 * - Lookup: unqualified calls walk the caller's enclosing scopes
 *   innermost-to-global — the first scope holding any visible group with
 *   that name decides (closer scopes hide further ones). Qualified
 *   `a::b::f` names resolve against the same scope prefixes; a leading
 *   `::` binds global scope only. `this.f`/`this->f` look up only methods
 *   on the caller's innermost class/struct/union scope.
 * - Receivers: `x.f`/`x->f` and `this->x->f` resolve when the source says
 *   what `x` is — a local or parameter declared `T x` (`T* x`, `const T& x`,
 *   `auto x = T(…)` / `T{…}` / `new T`), or, when `x` is not a local, a
 *   member of the caller's own class declared with type `T`. `T` must name a
 *   visible class/struct/union; `T::f` then resolves by the unique-target
 *   rule. Anything less certain (templates, smart pointers, a name the
 *   body uses in ways that could hide a declaration) drops.
 * - Overloads: when the unique-target rule fails and the call says how many
 *   arguments it passes, members whose parameter range does not fit are
 *   dropped and the rule runs again; if it still fails, the call links to
 *   every fitting definition (or every fitting declaration when none is
 *   defined). Argument types are not known, so same-count overloads all
 *   stay candidates.
 * - Not resolved (by design): inheritance, overload choice by type, template
 *   specialization, macro-generated declarations, using-directives,
 *   compiler flags, system include paths.
 */

export interface CppCallTarget {
  filePath: string;
  symbolName: string;
  /** Position of the target in its file's symbol list — tells overloads,
   *  which share a label, apart. */
  index: number;
}

export interface CppResolver {
  /** Resolve a quoted include specifier to a workspace-relative C++ file. */
  resolveImport(importerRel: string, spec: string): string | null;
  resolveCall(call: {
    filePath: string;
    callerName: string;
    calleeName: string;
  }): { filePath: string; symbolName: string } | null;
  /** Every target the call may bind to: the unique target, or the
   *  overloads that fit `argCount` (see the file comment). */
  resolveCallTargets(call: {
    filePath: string;
    callerName: string;
    calleeName: string;
    argCount?: number;
    /** 1-based line of the call: picks the caller among same-named
     *  overloads, so only that body's locals type the receiver. */
    line?: number;
  }): CppCallTarget[];
}

interface GroupMember {
  file: string;
  name: string;
  isDefinition: boolean;
  index: number;
  paramMin?: number;
  paramMax?: number;
}

const CALLABLE_TYPES = new Set(["function", "method", "declaration"]);
const IDENT = /^[A-Za-z_]\w*$/;
const TYPE_SCOPE_TYPES = new Set(["class", "struct", "union"]);
const SCOPE_SYMBOL_TYPES = new Set(["namespace", "class", "struct", "union", "enum", "type"]);

export function createCppResolver(options: {
  /** Workspace-relative paths of all parsed C++ files. */
  cppFiles: string[];
  symbolsFor: (file: string) => Array<{
    name: string;
    symbolType: string;
    startLine?: number;
    endLine?: number;
    paramMin?: number;
    paramMax?: number;
  }>;
  importPathsFor: (file: string) => string[];
  workspaceRelativeFor: (absPath: string) => string | null;
  workspaceRoot: string;
}): CppResolver {
  const cppFileSet = new Set(options.cppFiles);

  // Qualified name -> members across every parsed C++ file; visibility is
  // filtered per caller at lookup time. Every declaration counts — two
  // same-name declarations (overloads) make the group ambiguous.
  const groupsByName = new Map<string, GroupMember[]>();
  // `${file}\0${name}` -> symbolType, for caller-scope classification.
  const symbolTypeByFileAndName = new Map<string, string>();
  // type-scope name -> files declaring it (class/struct/union).
  const typeFilesByName = new Map<string, Set<string>>();

  for (const file of options.cppFiles) {
    for (const [index, sym] of options.symbolsFor(file).entries()) {
      symbolTypeByFileAndName.set(`${file}\0${sym.name}`, sym.symbolType);
      if (TYPE_SCOPE_TYPES.has(sym.symbolType)) {
        const files = typeFilesByName.get(sym.name) ?? new Set<string>();
        files.add(file);
        typeFilesByName.set(sym.name, files);
      }
      if (!CALLABLE_TYPES.has(sym.symbolType)) continue;
      const list = groupsByName.get(sym.name) ?? [];
      list.push({
        file,
        name: sym.name,
        isDefinition: sym.symbolType !== "declaration",
        index,
        paramMin: sym.paramMin,
        paramMax: sym.paramMax,
      });
      groupsByName.set(sym.name, list);
    }
  }

  /**
   * Resolve a literal quoted include path: importer directory first, then
   * workspace root, then a unique suffix match among workspace C++ files.
   * Workspace containment is enforced by workspaceRelativeFor.
   */
  function resolveInclude(importerRel: string, spec: string): string | null {
    if (!spec || spec.startsWith("<")) return null;
    const normalizedSpec = spec.replace(/^\.\//, "");
    const dir = path.posix.dirname(importerRel);
    const candidates = new Set<string>([
      dir === "." ? normalizedSpec : `${dir}/${normalizedSpec}`,
      normalizedSpec,
    ]);
    for (const rel of candidates) {
      const resolved = options.workspaceRelativeFor(path.resolve(options.workspaceRoot, rel));
      if (resolved && cppFileSet.has(resolved)) return resolved;
    }
    const suffixMatches = options.cppFiles.filter(
      (p) => p === normalizedSpec || p.endsWith(`/${normalizedSpec}`),
    );
    return suffixMatches.length === 1 ? suffixMatches[0] : null;
  }

  // Self + transitively reachable quoted includes, cycle-safe, memoized.
  const visibilityCache = new Map<string, Set<string>>();
  function visibleFiles(file: string): Set<string> {
    const cached = visibilityCache.get(file);
    if (cached) return cached;
    const seen = new Set<string>();
    const stack = [file];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const spec of options.importPathsFor(cur)) {
        const target = resolveInclude(cur, spec);
        if (target && !seen.has(target)) stack.push(target);
      }
    }
    visibilityCache.set(file, seen);
    return seen;
  }

  function groupFor(name: string, visible: Set<string>): GroupMember[] {
    const members = groupsByName.get(name);
    if (!members) return [];
    return members.filter((m) => visible.has(m.file));
  }

  /** Unique-target rule: one definition (+ at most one declaration), or a
   *  single declaration with no definition. Anything else is ambiguous. */
  function uniqueMember(members: GroupMember[]): GroupMember | null {
    const defs = members.filter((m) => m.isDefinition);
    const decls = members.filter((m) => !m.isDefinition);
    if (defs.length === 1 && decls.length <= 1) return defs[0];
    if (defs.length === 0 && decls.length === 1) return decls[0];
    return null;
  }

  /** One definition plus one declaration whose parameter maximums differ are
   *  two overloads, not a declaration/definition pair (default arguments
   *  live on the declaration, so only the minimum may differ in a pair). */
  function splitPair(members: GroupMember[]): boolean {
    if (members.length !== 2) return false;
    const [a, b] = members;
    if (a.isDefinition === b.isDefinition) return false;
    if (a.paramMin == null || b.paramMin == null) return false;
    return (a.paramMax ?? -1) !== (b.paramMax ?? -1);
  }

  /** The unique target, else (overloads) the members that fit `argCount`:
   *  the unique one among them, or every fitting definition, or every
   *  fitting declaration when none is defined. */
  function resolveGroup(members: GroupMember[], argCount: number | undefined): CppCallTarget[] {
    const toTargets = (list: GroupMember[]) =>
      list.map((m) => ({ filePath: m.file, symbolName: m.name, index: m.index }));
    const unique = uniqueMember(members);
    if (unique && (argCount == null || !splitPair(members))) return toTargets([unique]);
    if (argCount == null) return [];
    const fitting = members.filter((m) => arityFits(m, argCount));
    const narrowed = uniqueMember(fitting);
    if (narrowed) return toTargets([narrowed]);
    const defs = fitting.filter((m) => m.isDefinition);
    return toTargets(defs.length > 0 ? defs : fitting);
  }

  /** Caller scopes innermost-to-global: the caller symbol itself when it is
   *  a scope-bearing type (calls in class/namespace bodies), then each
   *  `::`-separated prefix, then "" for global. */
  function callerScopes(file: string, callerName: string): string[] {
    const scopes: string[] = [];
    const type = symbolTypeByFileAndName.get(`${file}\0${callerName}`);
    if (type && SCOPE_SYMBOL_TYPES.has(type)) scopes.push(callerName);
    let name = callerName;
    for (;;) {
      const index = name.lastIndexOf("::");
      if (index < 0) break;
      name = name.slice(0, index);
      scopes.push(name);
    }
    scopes.push("");
    return scopes;
  }

  /** Innermost caller scope that is a class/struct/union visible to the
   *  caller — the `this` receiver's only legal lookup scope. */
  function ownTypeScope(scopes: string[], visible: Set<string>): string | null {
    for (const scope of scopes) {
      if (!scope) break;
      const files = typeFilesByName.get(scope);
      if (files && [...files].some((f) => visible.has(f))) return scope;
    }
    return null;
  }

  // ── Receiver types ──

  const symbolsByFile = new Map<string, ReturnType<typeof options.symbolsFor>>();
  for (const file of options.cppFiles) symbolsByFile.set(file, options.symbolsFor(file));
  // Non-callable names (types, typedefs, enums, namespaces) → files.
  const otherNameFiles = new Map<string, Set<string>>();
  for (const [file, symbols] of symbolsByFile) {
    for (const sym of symbols) {
      if (CALLABLE_TYPES.has(sym.symbolType)) continue;
      const files = otherNameFiles.get(sym.name) ?? new Set<string>();
      files.add(file);
      otherNameFiles.set(sym.name, files);
    }
  }

  const sourceCache = new Map<string, CppSource | null>();
  function sourceFor(file: string): CppSource | null {
    let cached = sourceCache.get(file);
    if (cached !== undefined) return cached;
    cached = null;
    try {
      const text = fs.readFileSync(path.join(options.workspaceRoot, file), "utf8");
      const lines = blankCppCode(text).split("\n");
      cached = { lines, templateParams: templateParamNames(lines.join("\n")) };
    } catch {
      /* file may be gone */
    }
    sourceCache.set(file, cached);
    return cached;
  }

  const visibleOther = (name: string, visible: Set<string>) =>
    [...(otherNameFiles.get(name) ?? [])].some((f) => visible.has(f));

  /**
   * `T::m` for a type written `T` inside `scopes`: the innermost scope where
   * `T` names a visible class/struct/union decides. A closer non-class name
   * (typedef, enum, namespace) or none at all gives nothing.
   */
  function resolveTypeMember(
    typeName: string,
    member: string,
    scopes: string[],
    visible: Set<string>,
    argCount: number | undefined,
  ): CppCallTarget[] {
    const global = typeName.startsWith("::");
    const name = global ? typeName.slice(2) : typeName;
    for (const scope of global ? [""] : scopes) {
      const candidate = scope ? `${scope}::${name}` : name;
      const files = typeFilesByName.get(candidate);
      if (files && [...files].some((f) => visible.has(f))) {
        return resolveGroup(groupFor(`${candidate}::${member}`, visible), argCount);
      }
      if (visibleOther(candidate, visible)) return [];
    }
    return [];
  }

  const fieldsCache = new Map<string, Map<string, string | null> | null>();
  /** Members of `className` declared in `file`: name → type (null = unknown). */
  function classFields(file: string, className: string): Map<string, string | null> | null {
    const key = `${file}\u0000${className}`;
    let cached = fieldsCache.get(key);
    if (cached !== undefined) return cached;
    cached = null;
    const syms = (symbolsByFile.get(file) ?? []).filter(
      (s) => s.name === className && TYPE_SCOPE_TYPES.has(s.symbolType),
    );
    const source = syms.length === 1 ? sourceFor(file) : null;
    const sym = syms[0];
    if (source && sym?.startLine && sym.endLine) {
      const text = source.lines.slice(sym.startLine - 1, sym.endLine).join("\n");
      cached = parseClassFields(text, source.templateParams);
    }
    fieldsCache.set(key, cached);
    return cached;
  }

  type FieldType = { type: string; classScope: string } | null | undefined;
  const ownFieldCache = new Map<string, FieldType>();
  /** Declared type of member `field` of the caller's own class, if certain. */
  function ownFieldType(file: string, scopes: string[], field: string): FieldType {
    const key = `${file}\u0000${scopes[0]}\u0000${field}`;
    if (ownFieldCache.has(key)) return ownFieldCache.get(key);
    const found = findOwnFieldType(scopes, visibleFiles(file), field);
    ownFieldCache.set(key, found);
    return found;
  }

  function findOwnFieldType(scopes: string[], visible: Set<string>, field: string): FieldType {
    const classScope = ownTypeScope(scopes, visible);
    if (!classScope) return undefined;
    let type: string | null | undefined;
    for (const file of typeFilesByName.get(classScope) ?? []) {
      if (!visible.has(file)) continue;
      const fields = classFields(file, classScope);
      if (!fields) return null;
      if (!fields.has(field)) continue;
      const declared = fields.get(field)!;
      if (declared === null || (type !== undefined && type !== declared)) return null;
      type = declared;
    }
    return type ? { type, classScope } : undefined;
  }

  function resolveFieldCall(
    file: string,
    field: string,
    member: string,
    scopes: string[],
    argCount: number | undefined,
  ): CppCallTarget[] {
    const visible = visibleFiles(file);
    const found = ownFieldType(file, scopes, field);
    if (!found) return [];
    return resolveTypeMember(found.type, member, scopesOf(found.classScope), visible, argCount);
  }

  const receiverCache = new Map<string, ReceiverKind>();
  /** What `name` is inside the caller's body (every definition of it). */
  function receiverKind(
    file: string,
    callerName: string,
    name: string,
    line: number | undefined,
  ): ReceiverKind {
    const bodies = callerDefinitions(file, callerName, line);
    const key = `${file}\u0000${callerName}\u0000${name}\u0000${bodiesKey(bodies)}`;
    const cached = receiverCache.get(key);
    if (cached) return cached;
    const texts = callerBodies(file, callerName, line);
    const kind: ReceiverKind = texts
      ? classifyReceiver(texts, name, sourceFor(file)!.templateParams)
      : { kind: "unknown" };
    receiverCache.set(key, kind);
    return kind;
  }

  /** Every definition of `callerName` in `file`, or only the innermost one
   *  whose lines hold `line` when overloads share the name. */
  // Definitions named `callerName` in a file, filtered once per caller.
  const definitionsByCaller = new Map<string, ReturnType<typeof options.symbolsFor>>();
  function callerDefinitions(
    file: string,
    callerName: string,
    line: number | undefined,
  ): ReturnType<typeof options.symbolsFor> {
    const nameKey = `${file}\0${callerName}`;
    let bodies = definitionsByCaller.get(nameKey);
    if (!bodies) {
      bodies = (symbolsByFile.get(file) ?? []).filter(
        (s) => s.name === callerName && (s.symbolType === "method" || s.symbolType === "function"),
      );
      definitionsByCaller.set(nameKey, bodies);
    }
    if (line != null && bodies.length > 1) {
      const holding = bodies.filter(
        (b) => b.startLine != null && b.endLine != null && b.startLine <= line && line <= b.endLine,
      );
      holding.sort((a, b) => a.endLine! - a.startLine! - (b.endLine! - b.startLine!));
      if (holding.length > 0) bodies = [holding[0]!];
    }
    return bodies;
  }
  /** Which definitions were picked, so calls on different lines of one body share a cache entry. */
  const bodiesKey = (bodies: ReturnType<typeof options.symbolsFor>) =>
    bodies.map((b) => `${b.startLine ?? ""}-${b.endLine ?? ""}`).join(",");

  const bodiesCache = new Map<string, CallerBody[] | null>();
  /** Blanked text of the definitions `callerDefinitions` picks. */
  function callerBodies(
    file: string,
    callerName: string,
    line: number | undefined,
  ): CallerBody[] | null {
    const bodies = callerDefinitions(file, callerName, line);
    const key = `${file}\u0000${callerName}\u0000${bodiesKey(bodies)}`;
    let texts = bodiesCache.get(key);
    if (texts !== undefined) return texts;
    texts = null;
    const source = bodies.length > 0 ? sourceFor(file) : null;
    if (source && bodies.every((b) => b.startLine && b.endLine)) {
      texts = bodies.map((b) =>
        callerBody(source.lines.slice(b.startLine! - 1, b.endLine).join("\n")),
      );
    }
    bodiesCache.set(key, texts);
    return texts;
  }

  function resolveReceiverCall(
    file: string,
    callerName: string,
    receiver: string,
    member: string,
    scopes: string[],
    argCount: number | undefined,
    line: number | undefined,
  ): CppCallTarget[] {
    if (receiver === "this") return [];
    const kind = receiverKind(file, callerName, receiver, line);
    if (kind.kind === "member") return resolveFieldCall(file, receiver, member, scopes, argCount);
    if (kind.kind !== "local") return [];
    const visible = visibleFiles(file);
    // A member of the same name declared with another type: the local may
    // live in an inner block only, so the call is not certain.
    const field = ownFieldType(file, scopes, receiver);
    if (field === null || (field && field.type !== kind.type)) return [];
    return resolveTypeMember(kind.type, member, scopes, visible, argCount);
  }

  function resolveCallTargets(call: {
    filePath: string;
    callerName: string;
    calleeName: string;
    argCount?: number;
    line?: number;
  }): CppCallTarget[] {
    const callee = call.calleeName;
    if (!callee) return [];
    const argCount = call.argCount;
    const visible = visibleFiles(call.filePath);
    const scopes = callerScopes(call.filePath, call.callerName);

    // this.f / this->f (the parser normalizes `->` to `.`): own class only.
    if (callee.startsWith("this.")) {
      const member = callee.slice(5);
      // this->x->f: a member of the caller's own class.
      const field = member.split(".");
      if (field.length === 2 && IDENT.test(field[0]!) && IDENT.test(field[1]!)) {
        return resolveFieldCall(call.filePath, field[0]!, field[1]!, scopes, argCount);
      }
      if (!member || member.includes(".")) return [];
      const scope = ownTypeScope(scopes, visible);
      if (!scope) return [];
      return resolveGroup(groupFor(`${scope}::${member}`, visible), argCount);
    }
    if (callee === "this") return [];

    // obj.f / p->f: a typed local, or else a member of the caller's class.
    if (callee.includes(".")) {
      const parts = callee.split(".");
      if (parts.length !== 2 || !IDENT.test(parts[0]!) || !IDENT.test(parts[1]!)) return [];
      return resolveReceiverCall(
        call.filePath,
        call.callerName,
        parts[0]!,
        parts[1]!,
        scopes,
        argCount,
        call.line,
      );
    }

    // Leading :: binds global scope only.
    if (callee.startsWith("::")) {
      const name = callee.slice(2);
      if (!name) return [];
      return resolveGroup(groupFor(name, visible), argCount);
    }

    // Unqualified or relatively-qualified name: the first scope holding a
    // visible group with that candidate name decides; further scopes are
    // hidden even when their group would have resolved.
    for (const scope of scopes) {
      const candidate = scope ? `${scope}::${callee}` : callee;
      const members = groupFor(candidate, visible);
      if (members.length === 0) continue;
      return resolveGroup(members, argCount);
    }
    return [];
  }

  return {
    resolveImport: resolveInclude,

    resolveCall(call) {
      const targets = resolveCallTargets({ ...call, argCount: undefined });
      return targets.length === 1
        ? { filePath: targets[0]!.filePath, symbolName: targets[0]!.symbolName }
        : null;
    },

    resolveCallTargets,
  };
}

// ── Source scanning for receiver types ──

/** `a::B` → [`a::B`, `a`, ""]: a class scope, its enclosing scopes, global. */
function scopesOf(name: string): string[] {
  const scopes = [name];
  for (let i = name.lastIndexOf("::"); i > 0; i = name.lastIndexOf("::", i - 1)) {
    scopes.push(name.slice(0, i));
  }
  scopes.push("");
  return scopes;
}

interface CppSource {
  /** Source lines with comments, strings and directives blanked. */
  lines: string[];
  /** Names declared as template type parameters anywhere in the file. */
  templateParams: Set<string>;
}

interface CallerBody {
  text: string;
  /** Identifier → start offsets in `text`. */
  identifiers: Map<string, number[]>;
}

function callerBody(text: string): CallerBody {
  const identifiers = new Map<string, number[]>();
  const re = /[A-Za-z_$][\w$]*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const list = identifiers.get(m[0]);
    if (list) list.push(m.index);
    else identifiers.set(m[0], [m.index]);
  }
  return { text, identifiers };
}

type ReceiverKind =
  | { kind: "local"; type: string }
  /** Not declared in the body and only used as `x.f` / `x->f`. */
  | { kind: "member" }
  | { kind: "unknown" };

/** Blank comments, string/char literals and preprocessor lines; keep lines. */
function blankCppCode(content: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  // One left-to-right pass, so `//` inside a string (`"https://…"`) starts no
  // comment and a quote inside a comment starts no string.
  return content
    .replace(
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|R"([^(\s]*)\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/g,
      blank,
    )
    .replace(/^[ \t]*#[^\n]*(?:\\\n[^\n]*)*/gm, blank);
}

function templateParamNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\btemplate\s*</g)) {
    let depth = 0;
    let end = -1;
    for (let i = (m.index ?? 0) + m[0].length - 1; i < text.length; i++) {
      if (text[i] === "<") depth++;
      else if (text[i] === ">" && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) continue;
    const params = text.slice((m.index ?? 0) + m[0].length, end);
    for (const p of params.matchAll(/\b(?:typename|class)\s*(?:\.\.\.)?\s*([A-Za-z_]\w*)/g)) {
      names.add(p[1]!);
    }
  }
  return names;
}

const DECL_QUALIFIERS =
  /\b(?:const|volatile|static|mutable|constexpr|constinit|inline|register|thread_local|extern|struct|class|union|typename)\b/g;
const NON_TYPE_WORDS = new Set([
  "return",
  "case",
  "delete",
  "throw",
  "else",
  "do",
  "new",
  "sizeof",
  "alignof",
  "co_return",
  "co_yield",
  "co_await",
  "goto",
  "not",
  "and",
  "or",
  "operator",
  "using",
  "typedef",
  "friend",
  "public",
  "private",
  "protected",
  "template",
  "enum",
  "namespace",
  "auto",
  "void",
]);

/**
 * The plain class type of a declaration prefix (`const ns::Store&`,
 * `Store*`), or null when it is not a plain type path (templates, `auto`,
 * builtins, template parameters).
 */
function plainDeclType(prefix: string, templateParams: Set<string>): string | null {
  const text = prefix
    .replace(DECL_QUALIFIERS, " ")
    .replace(/[*&\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!/^(?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(text)) return null;
  const first = text.replace(/^::/, "").split("::")[0]!;
  const last = text.split("::").pop()!;
  if (NON_TYPE_WORDS.has(first) || BUILTIN_TYPES.has(last) || templateParams.has(first)) {
    return null;
  }
  return text;
}

const BUILTIN_TYPES = new Set([
  "int",
  "char",
  "bool",
  "float",
  "double",
  "long",
  "short",
  "signed",
  "unsigned",
  "size_t",
  "wchar_t",
  "char8_t",
  "char16_t",
  "char32_t",
]);

/** Start of the declaration prefix ending at `end` (exclusive). */
function declPrefixStart(text: string, end: number): number {
  let angle = 0;
  let i = end - 1;
  for (; i >= 0; i--) {
    const c = text[i]!;
    if (c === ">") angle++;
    else if (c === "<") {
      if (angle === 0) break;
      angle--;
    } else if (c === ";" || c === "{" || c === "}") break;
    else if (angle > 0) continue;
    else if (!/[\w:*&\s]/.test(c)) break;
  }
  return i + 1;
}

/** Index of the nearest unmatched opening bracket before `index`, or -1. */
function openerIndex(text: string, index: number): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const c = text[i]!;
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth === 0) return i;
      depth--;
    } else if (c === ";" && depth === 0) return -1;
  }
  return -1;
}

/** Nearest unmatched opening bracket before `index`, or "" at statement level. */
function enclosingOpener(text: string, index: number): string {
  const i = openerIndex(text, index);
  return i < 0 ? "" : text[i]!;
}

/**
 * Classify every occurrence of `name` in the caller's bodies. An occurrence
 * that may declare `name` (after a type, `*`, `&`, `>`, or after `,` / `[`
 * outside a call) adds its declared type, or "unknown" when the type is not
 * plain. A local needs one consistent type; a member needs no possible
 * declaration at all, so a form this scan misses can never pass as one.
 */
function classifyReceiver(
  bodies: CallerBody[],
  name: string,
  templateParams: Set<string>,
): ReceiverKind {
  const types = new Set<string | null>();
  for (const { text, identifiers } of bodies) {
    for (const start of identifiers.get(name) ?? []) {
      let b = start;
      while (b > 0 && /\s/.test(text[b - 1]!)) b--;
      // A bounded window is enough for every check below.
      const before = text.slice(Math.max(0, b - 64), b);
      const after = text.slice(start + name.length, start + name.length + 200).trimStart();
      // `a.name`, `p->name`, `Q::name`: someone else's member.
      if (/(?:\.|->|::)$/.test(before)) continue;
      // `name.f` / `name->f`: a use.
      if (/^(?:\.(?!\.)|->|::)/.test(after)) continue;
      const base = before.replace(/[*&\s]+$/, "");
      const prev = base.slice(-1);
      const prevWord = /([A-Za-z_]\w*)$/.exec(base)?.[1];
      if ((prevWord && (!NON_TYPE_WORDS.has(prevWord) || prevWord === "auto")) || prev === ">") {
        const prefix = text.slice(declPrefixStart(text, start), start).trim();
        if (/^(?:const\s+)?auto\b[\s*&]*$/.test(prefix)) {
          // `auto x = T(…)`, `auto x = T{…}`, `auto* x = new T…`.
          const init = /^=\s*(new\s+)?((?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*([({;])/.exec(
            after,
          );
          const ok = init !== null && (init[3] !== ";" || Boolean(init[1]));
          types.add(ok ? plainDeclType(init![2]!, templateParams) : null);
        } else {
          types.add(plainDeclType(prefix, templateParams));
        }
        continue;
      }
      // `T a, x;`, `T a, *x;`, `auto [a, x]`, `[x]`, `for (T a, x; …)`.
      if (prev === "," || prev === "[") {
        const opener = enclosingOpener(text, start);
        const keyword =
          opener === "(" ? /(\w+)\s*\($/.exec(text.slice(0, openerIndex(text, start)))?.[1] : "";
        if (opener !== "(" || /^(?:for|if|switch|while)$/.test(keyword ?? "")) types.add(null);
      }
    }
  }
  if (types.size === 0) return { kind: "member" };
  const [only] = [...types];
  return types.size === 1 && only ? { kind: "local", type: only } : { kind: "unknown" };
}

/**
 * Data members declared directly in a class body (blanked text of the class
 * symbol): `T x;`, `T* x = …;`, `T x{…};`, `T a, b;`. Members with a
 * non-plain type map to null; methods and nested types are skipped.
 */
function parseClassFields(
  text: string,
  templateParams: Set<string>,
): Map<string, string | null> | null {
  const open = text.indexOf("{");
  // A forward declaration declares no members.
  if (open < 0) return new Map();
  const fields = new Map<string, string | null>();
  const add = (name: string, type: string | null) => {
    fields.set(name, fields.has(name) && fields.get(name) !== type ? null : type);
  };
  let stmt = "";
  let depth = 0;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i]!;
    if (depth === 0 && c === "}") break;
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    if (c === "{" && depth === 0) {
      // Skip a method body, a nested type body, or a brace initializer.
      let braces = 0;
      let j = i;
      for (; j < text.length; j++) {
        if (text[j] === "{") braces++;
        else if (text[j] === "}" && --braces === 0) break;
      }
      i = j;
      if (
        !stmt.trim() ||
        stmt.includes("(") ||
        /\b(?:class|struct|union|enum|namespace)\b/.test(stmt)
      ) {
        stmt = "";
      } else {
        stmt += "{}";
      }
      continue;
    }
    if (c === ";" && depth === 0) {
      addFieldDecl(stmt, templateParams, add);
      stmt = "";
      continue;
    }
    stmt += c;
  }
  return fields;
}

function addFieldDecl(
  raw: string,
  templateParams: Set<string>,
  add: (name: string, type: string | null) => void,
): void {
  const stmt = raw
    .replace(/^(?:\s*(?:public|private|protected)\s*:)+/, "")
    .replace(/\[\[[^\]]*\]\]/g, " ")
    .trim();
  if (!stmt || /^(?:using|typedef|friend|template|static_assert|enum|operator)\b/.test(stmt)) {
    return;
  }
  // Declarators end at an initializer; a `(` before it is a function.
  const head = stmt.split(/=|\{\}/)[0]!;
  if (head.includes("(") || /[^:]:[^:]/.test(head) || head.includes("[")) return;
  const declarators = head.split(",");
  const first = /^([\s\S]*?)([A-Za-z_]\w*)\s*$/.exec(declarators[0]!);
  if (!first || !first[1]!.trim()) return;
  const type = plainDeclType(first[1]!, templateParams);
  add(first[2]!, type);
  for (const more of declarators.slice(1)) {
    const m = /^[\s*&]*([A-Za-z_]\w*)\s*$/.exec(more);
    if (m) add(m[1]!, type);
  }
}
