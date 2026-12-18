import type { Node, Tree } from "web-tree-sitter";

/**
 * Receiver types for Java and C# member calls. `recv.m()` / `this.recv.m()`
 * is rewritten to `Type.m` only when the receiver's declared type is certain
 * from the same file: a field/property, a (primary) constructor or method
 * parameter, a lambda parameter, or a local declared with a type or
 * initialised from `new Type(...)`. Anything that could bind the name
 * differently (an untyped binder, a pattern variable, an inherited member,
 * a partial type, a type parameter) leaves the call unchanged.
 * Mirrors packages/native/src/receiver_types.rs.
 */

type Lang = "java" | "csharp";

/** A type name, or `null` = bound but type unknown. */
type Ty = string | null;

interface Entry {
  pos: number;
  definite: boolean;
  ty: Ty;
}

interface ScopeIndex {
  names: Map<string, Entry[]>;
  /** Type bodies: names of non-variable members (C# methods/types). */
  others: Set<string>;
  /** Type bodies: primary constructor / record parameters. */
  params: Map<string, Ty[]>;
}

type Bind = [string, Ty];

const scopeCache = new WeakMap<Tree, Map<string, ScopeIndex>>();

function kids(node: Node): Node[] {
  return node.namedChildren.filter((c): c is Node => c !== null);
}

function same(a: Node | null | undefined, b: Node): boolean {
  return !!a && a.id === b.id;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Strip generic arguments and whitespace; keep a valid dotted name only. */
function cleanType(raw: string): Ty {
  let out = "";
  let depth = 0;
  for (const ch of raw) {
    if (ch === "<") depth++;
    else if (ch === ">") depth--;
    else if (depth === 0 && !/\s/.test(ch)) out += ch;
  }
  const prefix = out.startsWith("global::") ? "global::" : "";
  const body = out.slice(prefix.length);
  if (!body || !body.split(".").every((s) => IDENT.test(s))) return null;
  return prefix + body;
}

// ── Type names ──

function javaType(node: Node | null | undefined, declarator?: Node | null): Ty {
  if (!node) return null;
  switch (node.type) {
    case "type_identifier": {
      if (node.text === "var") {
        const value = declarator?.childForFieldName("value");
        if (value?.type !== "object_creation_expression") return null;
        // An anonymous class body makes the value a subclass with its own methods.
        if (value.namedChildren.some((c) => c?.type === "class_body")) return null;
        return javaType(value.childForFieldName("type"));
      }
      return cleanType(node.text);
    }
    case "scoped_type_identifier":
      return cleanType(node.text);
    case "generic_type":
      return javaType(node.namedChild(0));
    default:
      return null;
  }
}

const CSHARP_NON_TYPES = new Set(["var", "dynamic", "nint", "nuint"]);

function csharpType(node: Node | null | undefined, declarator?: Node | null): Ty {
  if (!node) return null;
  switch (node.type) {
    case "identifier":
      return CSHARP_NON_TYPES.has(node.text) ? null : cleanType(node.text);
    case "qualified_name":
      return cleanType(node.text);
    case "alias_qualified_name":
      return node.text.startsWith("global::") ? cleanType(node.text) : null;
    case "generic_name": {
      const id = kids(node).find((c) => c.type === "identifier");
      return id ? cleanType(id.text) : null;
    }
    case "nullable_type":
      return csharpType(node.childForFieldName("type") ?? node.namedChild(0));
    case "implicit_type": {
      if (!declarator) return null;
      const value = kids(declarator).find((c) => c.type === "object_creation_expression");
      return value ? csharpType(value.childForFieldName("type")) : null;
    }
    default:
      return null;
  }
}

// ── Binders ──

function javaParams(params: Node, out: Bind[]): void {
  switch (params.type) {
    case "identifier":
      out.push([params.text, null]);
      return;
    case "inferred_parameters":
      for (const c of kids(params)) if (c.type === "identifier") out.push([c.text, null]);
      return;
    case "formal_parameters":
      for (const p of kids(params)) {
        if (p.type === "formal_parameter") {
          const n = p.childForFieldName("name");
          if (n) {
            const ty = p.childForFieldName("dimensions")
              ? null
              : javaType(p.childForFieldName("type"));
            out.push([n.text, ty]);
          }
        } else if (p.type === "spread_parameter") {
          for (const c of kids(p)) {
            if (c.type !== "variable_declarator") continue;
            const n = c.childForFieldName("name");
            if (n) out.push([n.text, null]);
          }
        }
      }
      return;
    default:
      return;
  }
}

function javaDeclarators(decl: Node, out: Bind[]): void {
  const tyNode = decl.childForFieldName("type");
  for (const d of kids(decl)) {
    if (d.type !== "variable_declarator") continue;
    const n = d.childForFieldName("name");
    if (n) out.push([n.text, d.childForFieldName("dimensions") ? null : javaType(tyNode, d)]);
  }
}

function csharpParams(params: Node, out: Bind[]): void {
  switch (params.type) {
    case "implicit_parameter":
    case "identifier":
      out.push([params.text, null]);
      return;
    case "parameter_list":
    case "bracketed_parameter_list":
      // `params T[] xs` sits directly in the list, without a `parameter`.
      for (const n of params.childrenForFieldName("name")) {
        if (n) out.push([n.text, null]);
      }
      for (const p of kids(params)) {
        if (p.type !== "parameter") continue;
        const n = p.childForFieldName("name");
        if (n) out.push([n.text, csharpType(p.childForFieldName("type"))]);
      }
      return;
    default:
      return;
  }
}

function csharpDeclarators(decl: Node, out: Bind[]): void {
  const tyNode = decl.childForFieldName("type");
  for (const d of kids(decl)) {
    if (d.type !== "variable_declarator") continue;
    const n = d.childForFieldName("name");
    if (n) {
      out.push([n.text, csharpType(tyNode, d)]);
    } else {
      // `var (a, b) = t;`
      for (const c of kids(d)) if (c.type === "tuple_pattern") collectIdentifiers(c, out);
    }
  }
}

function collectIdentifiers(node: Node, out: Bind[]): void {
  if (node.type === "identifier") {
    out.push([node.text, null]);
    return;
  }
  for (const c of kids(node)) collectIdentifiers(c, out);
}

const JAVA_CLOSED = new Set([
  "block",
  "lambda_expression",
  "class_body",
  "switch_block",
  "class_declaration",
]);
const CSHARP_CLOSED = new Set([
  "block",
  "lambda_expression",
  "anonymous_method_expression",
  "local_function_statement",
  "switch_body",
]);

/** Subtrees that never leak bindings to the following code. */
function isClosedScope(lang: Lang, kind: string): boolean {
  return (lang === "java" ? JAVA_CLOSED : CSHARP_CLOSED).has(kind);
}

const CSHARP_UNTYPED_BINDERS = new Set([
  "var_pattern",
  "tuple_pattern",
  "parenthesized_variable_designation",
  "from_clause",
  "let_clause",
  "join_clause",
  "join_into_clause",
  "query_continuation",
]);

/** Pattern / expression variables anywhere in `node` (outside closed
 *  scopes). These may or may not be in scope at a later call, so they only
 *  ever veto a type. */
function patternBinders(lang: Lang, node: Node, out: Bind[]): void {
  const kind = node.type;
  if (lang === "java") {
    if (kind === "instanceof_expression") {
      const n = node.childForFieldName("name");
      if (n) out.push([n.text, javaType(node.childForFieldName("right"))]);
    } else if (kind === "type_pattern" || kind === "record_pattern_component") {
      const children = kids(node);
      const ty = children.length > 0 ? javaType(children[0]) : null;
      const n = [...children].reverse().find((c) => c.type === "identifier");
      if (n) out.push([n.text, children.length === 2 ? ty : null]);
    }
  } else if (
    kind === "declaration_expression" ||
    kind === "declaration_pattern" ||
    kind === "recursive_pattern"
  ) {
    const n = node.childForFieldName("name");
    if (n) out.push([n.text, csharpType(node.childForFieldName("type"))]);
  } else if (CSHARP_UNTYPED_BINDERS.has(kind)) {
    for (const c of kids(node)) if (c.type === "identifier") out.push([c.text, null]);
  }
  for (const c of kids(node)) {
    if (!isClosedScope(lang, c.type)) patternBinders(lang, c, out);
  }
}

// ── Scope indexes ──

function withIndex<R>(node: Node, build: () => ScopeIndex, use: (idx: ScopeIndex) => R): R {
  let perTree = scopeCache.get(node.tree);
  if (!perTree) {
    perTree = new Map();
    scopeCache.set(node.tree, perTree);
  }
  const key = `${node.startIndex}:${node.endIndex}:${node.typeId}`;
  let idx = perTree.get(key);
  if (!idx) {
    idx = build();
    perTree.set(key, idx);
  }
  return use(idx);
}

function emptyIndex(): ScopeIndex {
  return { names: new Map(), others: new Set(), params: new Map() };
}

function add(idx: ScopeIndex, pos: number, definite: boolean, binds: Bind[]): void {
  for (const [name, ty] of binds) {
    let list = idx.names.get(name);
    if (!list) idx.names.set(name, (list = []));
    list.push({ pos, definite, ty });
  }
}

/** Statements of a block-like scope; switch blocks flatten their groups. */
function blockStatements(lang: Lang, block: Node): Node[] {
  const group = lang === "java" ? "switch_block_statement_group" : "switch_section";
  const out: Node[] = [];
  for (const c of kids(block)) {
    if (c.type === group) out.push(...kids(c));
    else out.push(c);
  }
  return out;
}

function buildBlock(lang: Lang, block: Node): ScopeIndex {
  const idx = emptyIndex();
  for (const stmt of blockStatements(lang, block)) {
    const pos = stmt.startIndex;
    const defs: Bind[] = [];
    if (lang === "java" && stmt.type === "local_variable_declaration") {
      javaDeclarators(stmt, defs);
    } else if (lang === "csharp" && stmt.type === "local_declaration_statement") {
      for (const c of kids(stmt)) if (c.type === "variable_declaration") csharpDeclarators(c, defs);
    }
    add(idx, pos, true, defs);
    if (!isClosedScope(lang, stmt.type)) {
      const maybe: Bind[] = [];
      patternBinders(lang, stmt, maybe);
      add(idx, pos, false, maybe);
    }
  }
  return idx;
}

/** Look `name` up among the statements before `before` in a block scope.
 *  `undefined` = not declared there. `laterMaybe`: later declarations may
 *  also be in scope (they only veto). */
function blockLookup(
  lang: Lang,
  block: Node,
  name: string,
  before: number,
  laterMaybe: boolean,
  maybe: Ty[],
): Ty | undefined {
  return withIndex(
    block,
    () => buildBlock(lang, block),
    (idx) => {
      const entries = idx.names.get(name);
      if (!entries) return undefined;
      let best: Entry | undefined;
      for (const e of entries) {
        if (e.pos >= before) {
          // A local function may use a local declared after it.
          if (laterMaybe) maybe.push(e.ty);
          continue;
        }
        if (e.definite) {
          if (!best || e.pos > best.pos) best = e;
        } else {
          maybe.push(e.ty);
        }
      }
      return best ? best.ty : undefined;
    },
  );
}

function buildJavaTypeBody(body: Node): ScopeIndex {
  const idx = emptyIndex();
  const memberLists = [body];
  if (body.type === "enum_body") {
    for (const c of kids(body)) {
      if (c.type === "enum_constant") {
        const n = c.childForFieldName("name");
        if (n) add(idx, 0, true, [[n.text, null]]);
      } else if (c.type === "enum_body_declarations") {
        memberLists.push(c);
      }
    }
  }
  for (const list of memberLists) {
    for (const m of kids(list)) {
      if (m.type === "field_declaration" || m.type === "constant_declaration") {
        const defs: Bind[] = [];
        javaDeclarators(m, defs);
        add(idx, 0, true, defs);
      }
    }
  }
  const owner = body.parent;
  if (owner?.type === "record_declaration") {
    const params = owner.childForFieldName("parameters");
    if (params) {
      const defs: Bind[] = [];
      javaParams(params, defs);
      add(idx, 0, true, defs);
    }
  }
  return idx;
}

function buildCSharpTypeBody(body: Node): ScopeIndex {
  const idx = emptyIndex();
  for (const m of kids(body)) {
    const defs: Bind[] = [];
    if (m.type === "field_declaration" || m.type === "event_field_declaration") {
      for (const c of kids(m)) if (c.type === "variable_declaration") csharpDeclarators(c, defs);
    } else if (m.type === "property_declaration") {
      const n = m.childForFieldName("name");
      if (n) defs.push([n.text, csharpType(m.childForFieldName("type"))]);
    } else {
      const n = m.childForFieldName("name");
      if (n) idx.others.add(n.text);
    }
    add(idx, 0, true, defs);
  }
  const owner = body.parent;
  if (owner) {
    for (const c of kids(owner)) {
      if (c.type !== "parameter_list") continue;
      const defs: Bind[] = [];
      csharpParams(c, defs);
      for (const [n, t] of defs) {
        let list = idx.params.get(n);
        if (!list) idx.params.set(n, (list = []));
        list.push(t);
      }
    }
  }
  return idx;
}

/** One agreed type out of several bindings, or `null`. */
function agree(types: Ty[]): Ty {
  const first = types[0];
  if (!first) return null;
  return types.every((t) => t === first) ? first : null;
}

/** Look `name` up in a type body. A value stops the walk; `undefined`
 *  continues outward (only for a type that can inherit nothing). */
function typeBodyLookup(lang: Lang, body: Node, name: string, thisOnly: boolean): Ty | undefined {
  const owner = body.parent;
  if (!owner) return undefined;
  let types: Ty[];
  let other = false;
  if (lang === "java") {
    types = withIndex(
      body,
      () => buildJavaTypeBody(body),
      (idx) => (idx.names.get(name) ?? []).map((e) => e.ty),
    );
  } else {
    [types, other] = withIndex(
      body,
      () => buildCSharpTypeBody(body),
      (idx): [Ty[], boolean] => {
        const found = (idx.names.get(name) ?? []).map((e) => e.ty);
        // `this.x` reaches record parameters (properties), never a class's
        // primary constructor parameters.
        if (!thisOnly || owner.type === "record_declaration") {
          found.push(...(idx.params.get(name) ?? []));
        }
        return [found, idx.others.has(name)];
      },
    );
  }
  if (other) return null;
  if (types.length > 0) return agree(types);
  if (thisOnly) return null;
  const inherits =
    lang === "java"
      ? owner.type === "object_creation_expression" ||
        owner.type === "enum_constant" ||
        kids(owner).some(
          (c) =>
            c.type === "superclass" ||
            c.type === "super_interfaces" ||
            c.type === "extends_interfaces",
        )
      : owner.type === "interface_declaration" ||
        kids(owner).some(
          (c) => c.type === "base_list" || (c.type === "modifier" && c.text === "partial"),
        );
  return inherits ? null : undefined;
}

// ── Walk ──

/** Declarations that can introduce type parameters. */
const JAVA_GENERIC_DECLS = new Set([
  "class_declaration",
  "interface_declaration",
  "record_declaration",
  "method_declaration",
  "constructor_declaration",
]);
const CSHARP_GENERIC_DECLS = new Set([
  "class_declaration",
  "struct_declaration",
  "interface_declaration",
  "record_declaration",
  "record_struct_declaration",
  "method_declaration",
  "local_function_statement",
  "delegate_declaration",
]);

function typeParams(lang: Lang, node: Node, out: string[]): void {
  if (!(lang === "java" ? JAVA_GENERIC_DECLS : CSHARP_GENERIC_DECLS).has(node.type)) return;
  const list = lang === "java" ? "type_parameters" : "type_parameter_list";
  for (const c of kids(node)) {
    if (c.type !== list) continue;
    for (const p of kids(c)) {
      if (p.type !== "type_parameter") continue;
      const id =
        kids(p).find((x) => x.type === "type_identifier" || x.type === "identifier") ??
        p.childForFieldName("name");
      if (id) out.push(id.text);
    }
  }
}

function boundIn(binds: Bind[], name: string): Ty | undefined {
  const hits = binds.filter(([n]) => n === name).map(([, t]) => t);
  return hits.length === 0 ? undefined : agree(hits);
}

function buildSiblings(lang: Lang, parent: Node): ScopeIndex {
  const idx = emptyIndex();
  for (const sib of kids(parent)) {
    if (isClosedScope(lang, sib.type)) continue;
    const found: Bind[] = [];
    patternBinders(lang, sib, found);
    add(idx, sib.startIndex, false, found);
  }
  return idx;
}

/** Pattern binders in the siblings before `child` (conditions, earlier
 *  operands and arguments). Wide parents are indexed once. */
function scanPreceding(lang: Lang, parent: Node, child: Node, name: string, maybe: Ty[]): void {
  const before = child.startIndex;
  if (parent.namedChildCount > 16) {
    withIndex(
      parent,
      () => buildSiblings(lang, parent),
      (idx) => {
        for (const e of idx.names.get(name) ?? []) if (e.pos < before) maybe.push(e.ty);
      },
    );
    return;
  }
  for (const sib of kids(parent)) {
    if (sib.startIndex >= before) break;
    if (isClosedScope(lang, sib.type)) continue;
    const found: Bind[] = [];
    patternBinders(lang, sib, found);
    for (const [n, t] of found) if (n === name) maybe.push(t);
  }
}

const JAVA_TYPE_BODIES = new Set([
  "class_body",
  "interface_body",
  "annotation_type_body",
  "enum_body",
]);
const JAVA_TYPE_DECLS = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
  "annotation_type_declaration",
  "object_creation_expression",
  "enum_constant",
]);

/** One step outward from `child` to `parent`; a value stops the walk. */
function javaStep(
  parent: Node,
  child: Node,
  name: string,
  thisOnly: boolean,
  maybe: Ty[],
): Ty | undefined {
  const kind = parent.type;
  if (JAVA_TYPE_BODIES.has(kind)) return typeBodyLookup("java", parent, name, thisOnly);
  if (thisOnly) return undefined;
  const binds: Bind[] = [];
  switch (kind) {
    case "enum_body_declarations":
    case "compact_constructor_declaration":
    case "program":
      return undefined;
    case "block":
    case "constructor_body":
    case "switch_block_statement_group":
    case "switch_block":
      return blockLookup("java", parent, name, child.startIndex, false, maybe);
    case "lambda_expression":
    case "method_declaration":
    case "constructor_declaration": {
      const p = parent.childForFieldName("parameters");
      if (p && !same(p, child)) javaParams(p, binds);
      break;
    }
    case "for_statement":
      for (const init of parent.childrenForFieldName("init")) {
        if (init?.type === "local_variable_declaration") javaDeclarators(init, binds);
      }
      break;
    case "enhanced_for_statement":
      if (same(parent.childForFieldName("body"), child)) {
        const n = parent.childForFieldName("name");
        if (n) {
          const ty = parent.childForFieldName("dimensions")
            ? null
            : javaType(parent.childForFieldName("type"));
          binds.push([n.text, ty]);
        }
      }
      break;
    case "try_with_resources_statement": {
      // Resources are in scope in the try block only, not in catch/finally.
      const inTry = child.type !== "catch_clause" && child.type !== "finally_clause";
      const spec = inTry ? parent.childForFieldName("resources") : null;
      if (spec) {
        for (const r of kids(spec)) {
          const n = r.childForFieldName("name");
          if (n) binds.push([n.text, javaType(r.childForFieldName("type"), r)]);
        }
      }
      break;
    }
    case "catch_clause":
      for (const c of kids(parent)) {
        if (c.type !== "catch_formal_parameter") continue;
        const n = c.childForFieldName("name");
        if (!n) continue;
        const ct = kids(c).find((x) => x.type === "catch_type");
        const types = ct ? kids(ct) : [];
        binds.push([n.text, types.length === 1 ? javaType(types[0]) : null]);
      }
      break;
    default:
      if (JAVA_TYPE_DECLS.has(kind)) return undefined;
      scanPreceding("java", parent, child, name, maybe);
      return undefined;
  }
  scanPreceding("java", parent, child, name, maybe);
  return boundIn(binds, name);
}

const CSHARP_CALLABLES = new Set([
  "lambda_expression",
  "anonymous_method_expression",
  "method_declaration",
  "constructor_declaration",
  "local_function_statement",
  "operator_declaration",
  "conversion_operator_declaration",
  "indexer_declaration",
  "destructor_declaration",
]);
const CSHARP_PARAM_LISTS = new Set([
  "parameter_list",
  "bracketed_parameter_list",
  "implicit_parameter",
]);
const CSHARP_TYPE_DECLS = new Set([
  "class_declaration",
  "struct_declaration",
  "interface_declaration",
  "record_declaration",
  "record_struct_declaration",
]);

function csharpStep(
  parent: Node,
  child: Node,
  name: string,
  thisOnly: boolean,
  laterMaybe: boolean,
  maybe: Ty[],
): Ty | undefined {
  const kind = parent.type;
  if (kind === "declaration_list") {
    const owner = parent.parent;
    if (!owner) return undefined;
    if (owner.type === "namespace_declaration") return null;
    return typeBodyLookup("csharp", parent, name, thisOnly);
  }
  if (
    kind === "enum_member_declaration_list" ||
    kind === "compilation_unit" ||
    kind === "file_scoped_namespace_declaration" ||
    kind === "namespace_declaration"
  ) {
    return null;
  }
  if (thisOnly) return undefined;
  const binds: Bind[] = [];
  if (kind === "block" || kind === "switch_section" || kind === "switch_body") {
    return blockLookup("csharp", parent, name, child.startIndex, laterMaybe, maybe);
  } else if (CSHARP_CALLABLES.has(kind)) {
    for (const c of kids(parent)) {
      if (!same(c, child) && CSHARP_PARAM_LISTS.has(c.type)) csharpParams(c, binds);
    }
  } else if (kind === "accessor_declaration") {
    return name === "value" ? null : undefined;
  } else if (kind === "for_statement" || kind === "using_statement" || kind === "fixed_statement") {
    for (const c of kids(parent)) {
      if (c.type === "variable_declaration" && !same(c, child)) csharpDeclarators(c, binds);
    }
  } else if (kind === "foreach_statement") {
    if (same(parent.childForFieldName("body"), child)) {
      const left = parent.childForFieldName("left");
      if (left?.type === "identifier") {
        binds.push([left.text, csharpType(parent.childForFieldName("type"))]);
      } else if (left) {
        collectIdentifiers(left, binds);
      }
    }
  } else if (kind === "catch_clause") {
    for (const c of kids(parent)) {
      if (c.type !== "catch_declaration") continue;
      const n = c.childForFieldName("name");
      if (n) binds.push([n.text, csharpType(c.childForFieldName("type"))]);
    }
  } else if (CSHARP_TYPE_DECLS.has(kind)) {
    return undefined;
  } else {
    scanPreceding("csharp", parent, child, name, maybe);
    return undefined;
  }
  scanPreceding("csharp", parent, child, name, maybe);
  return boundIn(binds, name);
}

/** Declared type of the receiver `name` at `call`, or `null`. */
function receiverType(lang: Lang, call: Node, name: string, thisOnly: boolean): Ty {
  const params: string[] = [];
  const maybe: Ty[] = [];
  let found: Ty | undefined;
  let inLocalFn = false;
  let child = call;
  for (let parent = child.parent; parent; child = parent, parent = parent.parent) {
    typeParams(lang, parent, params);
    if (found === undefined) {
      found =
        lang === "java"
          ? javaStep(parent, child, name, thisOnly, maybe)
          : csharpStep(parent, child, name, thisOnly, inLocalFn, maybe);
    }
    if (parent.type === "local_function_statement") inLocalFn = true;
  }
  if (!found) return null;
  const head = found.replace(/^global::/, "").split(".")[0];
  if (params.includes(head)) return null;
  if (maybe.some((m) => m !== found)) return null;
  return found;
}

/** `recv.m` / `this.recv.m` → `Type.m` when the receiver type is certain. */
export function typedReceiverCall(lang: Lang, call: Node, normalized: string): string | null {
  const parts = normalized.split(".");
  let recv: string;
  let member: string;
  let thisOnly = false;
  if (parts.length === 2) [recv, member] = parts as [string, string];
  else if (parts.length === 3 && parts[0] === "this") {
    [, recv, member] = parts as [string, string, string];
    thisOnly = true;
  } else return null;
  if (recv === "this" || recv === "super" || recv === "base") return null;
  if (!IDENT.test(recv) || !IDENT.test(member)) return null;
  const ty = receiverType(lang, call, recv, thisOnly);
  return ty ? `${ty}.${member}` : null;
}
