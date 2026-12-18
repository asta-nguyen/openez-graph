import { Query, type Node } from "web-tree-sitter";

import { cppFunctionName, cppTypeName, extractCppImports } from "./configs";
import type { LanguageConfig } from "./parse";

/**
 * Tree-sitter configs for the languages resolved by unique-resolver.ts (Zig, PHP, Kotlin,
 * Swift, C and Dart). They run on the WASM grammars only; callees keep their qualifier
 * (`math.addOne`, `self.scale`) so the resolver can use it.
 */

function stringContent(node: Node): string | null {
  const string = node.descendantsOfType("string_content")[0] ?? null;
  return string ? string.text : null;
}

/** Collapse whitespace inside a callee so `a .\n b` and `a.b` compare equal. */
function compactCallee(value: string): string {
  return value.replace(/\s+/g, "");
}

// ── Local variable types ──

interface LocalTypeRules {
  /** Node types that hold their own locals (functions, and the file for top-level code). */
  scopes: ReadonlySet<string>;
  /** The declaration or assignment node type that binds a local. */
  declaration: string;
  /** The local's name and the type it was given, or null when unknown. */
  read: (declaration: Node) => { name: string | null; type: string | null };
}

type ScopeLocals = Map<string, Array<{ start: number; type: string }>>;

/** Locals per scope, built once per tree: a call looks its receiver up instead of rescanning. */
const localsCache = new WeakMap<object, Map<string, ScopeLocals>>();

function nearestScope(node: Node, scopes: ReadonlySet<string>): Node | null {
  let scope: Node | null = node.parent;
  while (scope && !scopes.has(scope.type)) scope = scope.parent;
  return scope;
}

function scopeLocals(scope: Node, rules: LocalTypeRules): ScopeLocals {
  let byScope = localsCache.get(scope.tree);
  if (!byScope) localsCache.set(scope.tree, (byScope = new Map()));
  const key = `${rules.declaration}:${scope.startIndex}:${scope.endIndex}`;
  const cached = byScope.get(key);
  if (cached) return cached;
  const locals: ScopeLocals = new Map();
  for (const declaration of scope.descendantsOfType(rules.declaration)) {
    // Only this scope's own locals: a nested function keeps its own.
    const owner = nearestScope(declaration, rules.scopes);
    if (owner?.startIndex !== scope.startIndex || owner.endIndex !== scope.endIndex) continue;
    const { name, type } = rules.read(declaration);
    if (!name) continue;
    const list = locals.get(name) ?? [];
    list.push({ start: declaration.startIndex, type: type ?? "" });
    locals.set(name, list);
  }
  byScope.set(key, locals);
  return locals;
}

/**
 * The type of local `name` at `callNode`: every binding of it in the call's scope before the
 * call gave the same known type. Null when there is none, or they disagree.
 */
function localType(callNode: Node, name: string, rules: LocalTypeRules): string | null {
  const scope = nearestScope(callNode, rules.scopes);
  if (!scope) return null;
  const types = new Set(
    (scopeLocals(scope, rules).get(name) ?? [])
      .filter((binding) => binding.start < callNode.startIndex)
      .map((binding) => binding.type),
  );
  const [type] = types;
  return types.size === 1 && type ? type : null;
}

// ── Field types ──

interface FieldTypeRules {
  /** Type declarations whose fields their members reach. */
  typeNodes: ReadonlySet<string>;
  /** Body nodes of those declarations that hold the members. */
  bodies: ReadonlySet<string>;
  /** Node types that may stand between a call and its type's member, and whether one does:
   *  there `this` or a bare name may mean something else. */
  barrierTypes: readonly string[];
  barrier: (node: Node) => boolean;
  /** Field name → declared type (null when not certain) for one type declaration. */
  fields: (typeNode: Node) => Map<string, string | null>;
  /** A query capturing each identifier that binds a local name (parameter, variable, loop
   *  or catch variable). */
  bindings: string;
  /** Nodes outside a member that still bind its locals (Dart's signature before its body). */
  memberExtras?: (member: Node) => Array<Node | null>;
  /** Declarations that make a type name stand for another type (`typealias Store = Db`). */
  aliases: RegExp;
}

const aliasCache = new WeakMap<object, Set<string>>();

/** Names this file declares as aliases of other types. */
function typeAliases(node: Node, pattern: RegExp): Set<string> {
  let aliases = aliasCache.get(node.tree);
  if (!aliases) {
    aliases = new Set();
    for (const match of node.tree.rootNode.text.matchAll(pattern)) aliases.add(match[1]);
    aliasCache.set(node.tree, aliases);
  }
  return aliases;
}

/** `List<Store>` → `List`, `a.b.Store` → `Store`, `Store?` / `*Store` → `Store`. */
function plainTypeName(text: string | null | undefined): string | null {
  const name = text
    ?.replace(/<[\s\S]*$/, "")
    .replace(/[?!*\s]/g, "")
    .replace(/^const/, "")
    .split(/\.|::/)
    .pop();
  return name && UPPER_IDENTIFIER.test(name) ? name : null;
}

/** Record a field's type; a second declaration with another type makes it unknown. */
function noteField(fields: Map<string, string | null>, name: string, type: string | null): void {
  fields.set(name, fields.has(name) && fields.get(name) !== type ? null : type);
}

const sameNode = (a: Node | null | undefined, b: Node | null | undefined) =>
  Boolean(
    a && b && a.startIndex === b.startIndex && a.endIndex === b.endIndex && a.type === b.type,
  );

/** Type parameter names written in a type declaration's header (`class Box<T>`). */
function headerTypeParameters(typeNode: Node, body: Node | null): Set<string> {
  const header = body
    ? typeNode.text.slice(0, body.startIndex - typeNode.startIndex)
    : typeNode.text.split("{")[0];
  const match = /<([^{]*)>/.exec(header);
  return new Set(match ? (match[1].match(/[A-Za-z_][\w]*/g) ?? []) : []);
}

interface Range {
  start: number;
  end: number;
}

interface TreeFields {
  /** Field types per type declaration, keyed by its start offset. */
  fields: Map<number, Map<string, string | null>>;
  /** Whether a barrier node stops field lookups, keyed by its start offset. */
  barriers: Map<number, boolean>;
  /** Every binding identifier in the tree, found once. */
  bound?: Array<{ start: number; name: string }>;
  /** Bound names per member, keyed by its start offset. */
  bindings: Map<number, Set<string>>;
}

/** Lookups for one tree, built lazily once per rule set. */
const treeFieldsCache = new WeakMap<object, Map<FieldTypeRules, TreeFields>>();

function treeFields(node: Node, rules: FieldTypeRules): TreeFields {
  let byRules = treeFieldsCache.get(node.tree);
  if (!byRules) treeFieldsCache.set(node.tree, (byRules = new Map()));
  let cached = byRules.get(rules);
  if (!cached) {
    cached = { fields: new Map(), barriers: new Map(), bindings: new Map() };
    byRules.set(rules, cached);
  }
  return cached;
}

/** Binding queries per grammar, compiled once. */
const bindingQueries = new WeakMap<object, Map<string, Query>>();

function bindingQuery(node: Node, rules: FieldTypeRules): Query {
  const language = node.tree.language;
  let queries = bindingQueries.get(language);
  if (!queries) bindingQueries.set(language, (queries = new Map()));
  let query = queries.get(rules.bindings);
  if (!query) {
    query = new Query(language, rules.bindings);
    queries.set(rules.bindings, query);
  }
  return query;
}

const contains = (outer: Range, start: number, end: number) =>
  outer.start <= start && end <= outer.end;

/**
 * The declared type of field `name` of the type around `callNode`, or null. A bare receiver
 * (`store.save()`) also needs no local, parameter or loop variable of that name in the member.
 */
function fieldType(
  callNode: Node,
  name: string,
  explicitSelf: boolean,
  rules: FieldTypeRules,
): string | null {
  const cache = treeFields(callNode, rules);
  // Walk up to the member of the innermost type's body that holds the call.
  let owner: Node | null = null;
  let member: Node = callNode;
  for (let node = callNode.parent; node; member = node, node = node.parent) {
    if (rules.bodies.has(node.type) && node.parent && rules.typeNodes.has(node.parent.type)) {
      owner = node.parent;
      break;
    }
    if (!rules.barrierTypes.includes(node.type)) continue;
    let blocks = cache.barriers.get(node.startIndex);
    if (blocks === undefined) cache.barriers.set(node.startIndex, (blocks = rules.barrier(node)));
    if (blocks) return null;
  }
  if (!owner) return null;
  let fields = cache.fields.get(owner.startIndex);
  if (!fields) cache.fields.set(owner.startIndex, (fields = rules.fields(owner)));
  const type = fields.get(name);
  if (!type || typeAliases(callNode, rules.aliases).has(type)) return null;
  if (explicitSelf) return type;

  let bound = cache.bindings.get(member.startIndex);
  if (!bound) {
    cache.bound ??= bindingQuery(callNode, rules)
      .captures(callNode.tree.rootNode)
      .map((capture) => ({ start: capture.node.startIndex, name: capture.node.text }));
    const ranges: Range[] = [];
    for (const node of [member, ...(rules.memberExtras?.(member) ?? [])]) {
      if (node) ranges.push({ start: node.startIndex, end: node.endIndex });
    }
    bound = new Set(
      cache.bound
        .filter((binding) => ranges.some((range) => contains(range, binding.start, binding.start)))
        .map((binding) => binding.name),
    );
    cache.bindings.set(member.startIndex, bound);
  }
  return bound.has(name) ? null : type;
}

// ── Zig ──

/** `const Point = struct { ... }` names the container after its declaration. */
function zigContainerName(node: Node): string | null {
  const parent = node.parent;
  if (parent?.type !== "variable_declaration") return null;
  return parent.namedChildren.find((child) => child.type === "identifier")?.text ?? null;
}

function zigIsPublic(node: Node): boolean {
  const declaration = node.type === "function_declaration" ? node : node.parent;
  return declaration?.children.some((child) => child.type === "pub") ?? false;
}

function extractZigImports(node: Node): string[] {
  if (node.namedChildren[0]?.text !== "@import") return [];
  const target = stringContent(node);
  return target ? [target] : [];
}

/** Field types of a Zig container (`store: Store`, `cache: *Cache`), cached per tree. */
const zigFieldCache = new WeakMap<object, Map<string, Map<string, string | null>>>();

function zigFields(container: Node): Map<string, string | null> {
  let byTree = zigFieldCache.get(container.tree);
  if (!byTree) zigFieldCache.set(container.tree, (byTree = new Map()));
  const key = `${container.startIndex}:${container.endIndex}`;
  let fields = byTree.get(key);
  if (fields) return fields;
  fields = new Map();
  for (const field of container.namedChildren) {
    if (field.type !== "container_field") continue;
    const name = field.childForFieldName("name")?.text;
    if (name) noteField(fields, name, plainTypeName(field.childForFieldName("type")?.text));
  }
  byTree.set(key, fields);
  return fields;
}

/**
 * `self.store.save()` → `Store.save`: `self` is a parameter of a method typed as its container
 * (`*Service`, `Self`, `@This()`), and the container declares `store: Store`.
 */
function zigQualifyCall(callNode: Node, _callee: string, normalized: string): string | null {
  const callee = callNode.childForFieldName("function");
  const inner = callee?.type === "field_expression" ? callee.childForFieldName("object") : null;
  const receiver = inner?.type === "field_expression" ? inner.childForFieldName("object") : null;
  const field = inner?.childForFieldName("member")?.text;
  const method = callee?.childForFieldName("member")?.text;
  if (receiver?.type !== "identifier" || !field || !method) return null;
  let fn = callNode.parent;
  while (fn && fn.type !== "function_declaration") fn = fn.parent;
  const container = fn?.parent;
  if (!fn || container?.type !== "struct_declaration") return null;
  const containerName = zigContainerName(container);
  const selfAliases = new Set(["@This()"]);
  if (containerName) selfAliases.add(containerName);
  for (const declaration of container.namedChildren) {
    if (declaration.type !== "variable_declaration") continue;
    const value = declaration.namedChildren.find((c) => c.type === "builtin_function");
    const alias = declaration.namedChildren.find((c) => c.type === "identifier")?.text;
    if (alias && value?.text.replace(/\s+/g, "") === "@This()") selfAliases.add(alias);
  }
  const parameter = fn.namedChildren
    .find((c) => c.type === "parameters")
    ?.namedChildren.find(
      (c) => c.type === "parameter" && c.childForFieldName("name")?.text === receiver.text,
    );
  const selfType = parameter?.childForFieldName("type")?.text.replace(/[*\s]|const/g, "");
  if (!selfType || !selfAliases.has(selfType)) return null;
  const type = zigFields(container).get(field);
  return type && zigNamesWorkspaceType(callNode, type) ? `${type}.${method}` : null;
}

/**
 * Whether `Name` in this file can name a workspace type called `Name`: not an alias for another
 * name (`const Name = @import("db.zig").Database;`) or for the standard library.
 */
function zigNamesWorkspaceType(node: Node, name: string): boolean {
  let foreign = zigForeignAliases.get(node.tree);
  if (!foreign) {
    foreign = new Set();
    for (const declaration of node.tree.rootNode.descendantsOfType("variable_declaration")) {
      const alias = declaration.namedChildren[0]?.text;
      const value = declaration.namedChildren[1];
      if (!alias || !value || /^(struct|enum|union|opaque)_declaration$/.test(value.type)) {
        continue;
      }
      const text = value.text.replace(/\s+/g, "");
      if (/^(std|builtin)\./.test(text) || !text.endsWith(`.${alias}`)) foreign.add(alias);
    }
    zigForeignAliases.set(node.tree, foreign);
  }
  return !foreign.has(name);
}

/** Per tree: names declared as aliases of another name or of the standard library. */
const zigForeignAliases = new WeakMap<object, Set<string>>();

const zigContainer = (nodeType: string, symbolType: string) => ({
  nodeType,
  symbolType,
  extractName: zigContainerName,
  establishesContext: true,
  isExported: (_name: string, node: Node) => zigIsPublic(node),
});

export const zigConfig: LanguageConfig = {
  language: "zig",
  symbolRules: [
    {
      nodeType: "function_declaration",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => zigIsPublic(node),
    },
    zigContainer("struct_declaration", "struct"),
    zigContainer("enum_declaration", "enum"),
    zigContainer("union_declaration", "union"),
    zigContainer("opaque_declaration", "struct"),
    {
      nodeType: "test_declaration",
      symbolType: "test",
      extractName: (node) => {
        const label = stringContent(node) ?? node.namedChildren[0]?.text;
        return label ? `test ${label}` : null;
      },
      establishesContext: true,
      isExported: () => false,
    },
  ],
  importRules: [{ nodeType: "builtin_function", extract: extractZigImports }],
  callRule: { nodeType: "call_expression", functionField: "function" },
  callIgnores: new Set(),
  normalizeCallName: compactCallee,
  qualifyCall: zigQualifyCall,
  contextNodeTypes: new Set(["function_declaration", "test_declaration"]),
  contextNameField: "name",
  keepQualifiedCallee: true,
};

// ── PHP ──

/** `\App\Util\Money` → `Money`; `$this` → `this`. */
function phpName(text: string): string {
  return (text.split("\\").pop() ?? text).replace(/^\$/, "");
}

/** Callee text for the four PHP call forms, with `.` between receiver and name. */
function extractPhpCall(node: Node): string | null {
  switch (node.type) {
    case "function_call_expression": {
      const fn = node.childForFieldName("function");
      return fn && (fn.type === "name" || fn.type === "qualified_name") ? phpName(fn.text) : null;
    }
    case "member_call_expression":
    case "nullsafe_member_call_expression": {
      const object = node.childForFieldName("object");
      const name = node.childForFieldName("name");
      if (!object || name?.type !== "name") return null;
      const receiver = object.text
        .replace(/\s+/g, "")
        .replace(/\?->|->/g, ".")
        .replace(/\$/g, "");
      return `${receiver}.${name.text}`;
    }
    case "scoped_call_expression": {
      const scope = node.childForFieldName("scope");
      const name = node.childForFieldName("name");
      if (!scope || name?.type !== "name") return null;
      return `${phpName(scope.text)}.${name.text}`;
    }
    case "object_creation_expression": {
      const type = node.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name");
      return type ? phpName(type.text) : null;
    }
    default:
      return null;
  }
}

const PHP_LOCALS: LocalTypeRules = {
  scopes: new Set(["function_definition", "method_declaration", "anonymous_function", "program"]),
  declaration: "assignment_expression",
  read: (assignment) => {
    const right = assignment.childForFieldName("right");
    const type =
      right?.type === "object_creation_expression"
        ? right.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name")
        : null;
    return {
      name: assignment.childForFieldName("left")?.text ?? null,
      type: type ? phpName(type.text) : null,
    };
  },
};

/** The class `new Cart()` builds, or null. */
function phpCreatedType(node: Node | null | undefined): string | null {
  if (node?.type !== "object_creation_expression") return null;
  const type = node.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name");
  return type ? plainTypeName(phpName(type.text)) : null;
}

/** A declared property type: `Store`, `?Store`; null for unions, builtins and `self`. */
function phpDeclaredType(type: Node | null | undefined): string | null {
  const named = type?.type === "optional_type" ? type.namedChildren[0] : type;
  if (named?.type !== "named_type") return null;
  return plainTypeName(phpName(named.text));
}

/**
 * Property types of a class or trait: a typed property or promoted constructor parameter, or
 * for an untyped property, `new T()` as the only value ever stored in `$this->name`.
 */
function phpFields(typeNode: Node): Map<string, string | null> {
  const declared = new Map<string, string | null>();
  const stored = new Map<string, string | null>();
  const body = typeNode.childForFieldName("body");
  for (const member of body?.namedChildren ?? []) {
    if (member.type === "property_declaration") {
      const type = member.childForFieldName("type");
      for (const element of member.namedChildren) {
        if (element.type !== "property_element") continue;
        const name = element.childForFieldName("name")?.text.replace(/^\$/, "");
        if (!name) continue;
        if (type) {
          noteField(declared, name, phpDeclaredType(type));
        } else {
          const value = element.childForFieldName("default_value");
          if (value && value.type !== "null") noteField(stored, name, phpCreatedType(value));
        }
      }
    } else if (member.type === "method_declaration") {
      if (member.childForFieldName("name")?.text === "__construct") {
        for (const parameter of member.childForFieldName("parameters")?.namedChildren ?? []) {
          if (parameter.type !== "property_promotion_parameter") continue;
          const name = parameter.childForFieldName("name")?.text.replace(/^\$/, "");
          if (name) noteField(declared, name, phpDeclaredType(parameter.childForFieldName("type")));
        }
      }
      for (const assignment of member.descendantsOfType([
        "assignment_expression",
        "augmented_assignment_expression",
        "reference_assignment_expression",
      ])) {
        let owner = assignment.parent;
        while (owner && owner.type !== "anonymous_class" && !sameNode(owner, member)) {
          owner = owner.parent;
        }
        if (owner?.type === "anonymous_class") continue;
        const left = assignment.childForFieldName("left");
        if (left?.type !== "member_access_expression") continue;
        if (left.childForFieldName("object")?.text !== "$this") continue;
        const name = left.childForFieldName("name");
        if (name?.type !== "name") continue;
        noteField(
          stored,
          name.text,
          assignment.type === "assignment_expression"
            ? phpCreatedType(assignment.childForFieldName("right"))
            : null,
        );
      }
    }
  }
  const fields = new Map(stored);
  for (const [name, type] of declared) fields.set(name, type);
  return fields;
}

const PHP_FIELDS: FieldTypeRules = {
  typeNodes: new Set(["class_declaration", "trait_declaration", "enum_declaration"]),
  bodies: new Set(["declaration_list", "enum_declaration_list"]),
  barrierTypes: ["anonymous_class"],
  barrier: () => true,
  fields: phpFields,
  aliases: /\bas\s+(\w+)\s*[;,}]/g,
  // Unused: PHP fields are reached only through `$this->`.
  bindings: "(variable_name) @binding",
};

/**
 * `$cart = new Cart(); $cart->add()` → `Cart.add`: a variable assigned only with `new Cart`
 * in the same function before the call takes that class as its receiver type.
 */
function phpQualifyCall(callNode: Node, _callee: string, normalized: string): string | null {
  if (
    callNode.type !== "member_call_expression" &&
    callNode.type !== "nullsafe_member_call_expression"
  ) {
    return null;
  }
  const object = callNode.childForFieldName("object");
  const method = callNode.childForFieldName("name")?.text;
  // `$this->store->save()`: the property's declared type.
  if (
    (object?.type === "member_access_expression" ||
      object?.type === "nullsafe_member_access_expression") &&
    object.childForFieldName("object")?.text === "$this" &&
    object.childForFieldName("name")?.type === "name" &&
    method
  ) {
    const type = fieldType(callNode, object.childForFieldName("name")!.text, true, PHP_FIELDS);
    return type ? `${type}.${method}` : null;
  }
  if (object?.type !== "variable_name" || !method || object.text === "$this") return null;
  const type = localType(callNode, object.text, PHP_LOCALS);
  return type ? `${type}.${method}` : normalized;
}

function extractPhpImports(node: Node): string[] {
  const target = node.namedChildren.find(
    (c) => c.type === "string" || c.type === "encapsed_string",
  );
  const content = target ? stringContent(target) : null;
  return content ? [content] : [];
}

const PHP_INCLUDES = [
  "require_expression",
  "require_once_expression",
  "include_expression",
  "include_once_expression",
];

const phpType = (nodeType: string, symbolType: string) => ({
  nodeType,
  symbolType,
  nameField: "name",
  establishesContext: true,
  isExported: () => true,
});

export const phpConfig: LanguageConfig = {
  language: "php",
  symbolRules: [
    {
      nodeType: "function_definition",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: () => true,
    },
    phpType("class_declaration", "class"),
    phpType("interface_declaration", "interface"),
    phpType("trait_declaration", "trait"),
    phpType("enum_declaration", "enum"),
    {
      nodeType: "method_declaration",
      symbolType: "method",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) =>
        !node.children.some((c) => c.type === "visibility_modifier" && c.text === "private"),
    },
  ],
  importRules: PHP_INCLUDES.map((nodeType) => ({ nodeType, extract: extractPhpImports })),
  callRule: {
    nodeType: "function_call_expression",
    functionField: "function",
    extractCall: extractPhpCall,
    extraNodeTypes: [
      "member_call_expression",
      "nullsafe_member_call_expression",
      "scoped_call_expression",
      "object_creation_expression",
    ],
  },
  callIgnores: new Set(),
  normalizeCallName: compactCallee,
  qualifyCall: phpQualifyCall,
  contextNodeTypes: new Set(["function_definition", "method_declaration"]),
  contextNameField: "name",
  keepQualifiedCallee: true,
};

// ── Kotlin and Swift ──

/** Drop call arguments and trailing lambdas: `Point.origin().moved` → `Point.origin.moved`. */
function stripCallArguments(text: string): string {
  let result = compactCallee(text);
  for (let previous = ""; previous !== result; ) {
    previous = result;
    result = result.replace(/\([^()]*\)|\{[^{}]*\}|<[^<>()]*>/g, "");
  }
  return result;
}

/** Kotlin and Swift calls have no `function` field: the callee is the first named child. */
function extractLeadingCallee(node: Node): string | null {
  let callee: Node | null | undefined = node.namedChildren[0];
  // tree-sitter-swift binds `n * fact(x)` as `(n * fact)(x)`: the call's
  // callee is the right-most operand of the binary expression.
  while (callee && /_expression$/.test(callee.type) && callee.childForFieldName("rhs")) {
    callee = callee.childForFieldName("rhs");
  }
  if (!callee) return null;
  if (
    callee.type !== "identifier" &&
    callee.type !== "simple_identifier" &&
    callee.type !== "navigation_expression"
  ) {
    return null;
  }
  return stripCallArguments(callee.text) || null;
}

const UPPER_IDENTIFIER = /^[A-Z][A-Za-z0-9_]*$/;

/** The type a declaration's initializer constructs: `Cart()` → `Cart`. */
function constructedType(value: Node | null | undefined): string | null {
  if (value?.type !== "call_expression") return null;
  const callee = value.namedChildren[0];
  if (callee?.type !== "identifier" && callee?.type !== "simple_identifier") return null;
  return UPPER_IDENTIFIER.test(callee.text) ? callee.text : null;
}

/**
 * `val c = Cart(); c.add(1)` (Kotlin) and `let c = Cart(); c.add(1)` (Swift) → `Cart.add`:
 * a local declared in the same function before the call, with a constructor call or a type
 * annotation, gives the receiver its type.
 */
function localTypeQualifier(rules: LocalTypeRules, fields: FieldTypeRules, self: string) {
  return (callNode: Node, _callee: string, normalized: string): string | null => {
    const navigation = callNode.namedChildren[0];
    if (navigation?.type !== "navigation_expression") return null;
    const receiver = navigation.namedChildren[0];
    const parts = normalized.split(/\?\.|!!\.|!\.|\./);
    // `this.store.save()` / `self.store.save()`: the field's declared type.
    if (parts.length === 3 && parts[0] === self && receiver?.type === "navigation_expression") {
      const type = fieldType(callNode, parts[1], true, fields);
      return type ? `${type}.${parts[2]}` : null;
    }
    if (receiver?.type !== "identifier" && receiver?.type !== "simple_identifier") return null;
    if (parts.length !== 2 || parts[0] !== receiver.text) return null;
    const type =
      localType(callNode, receiver.text, rules) ??
      fieldType(callNode, receiver.text, false, fields);
    return type ? `${type}.${parts[1]}` : normalized;
  };
}

function isPrivate(node: Node): boolean {
  const modifiers = node.namedChildren.find((child) => child.type === "modifiers");
  return /\b(private|fileprivate)\b/.test(modifiers?.text ?? "");
}

/** A function directly inside a type is a method; one nested in a function is a function. */
const memberOrFunction = (_node: Node, contextStack: ReadonlyArray<{ kind?: string }>) =>
  contextStack[contextStack.length - 1]?.kind === "class" ? "method" : "function";

/** `class` / `interface` / `enum class` / `data class` keywords in a Kotlin class declaration. */
function kotlinClassType(node: Node): string {
  if (node.children.some((child) => child.type === "interface")) return "interface";
  const modifiers = node.namedChildren.find((child) => child.type === "modifiers")?.text ?? "";
  return /\benum\b/.test(modifiers) ? "enum" : "class";
}

function extractKotlinImports(node: Node): string[] {
  if (/\.\*\s*$/.test(node.text) || node.text.includes("*")) return [];
  const target = node.namedChildren.find((child) => child.type === "qualified_identifier");
  return target ? [compactCallee(target.text)] : [];
}

function kotlinDeclared(declaration: Node): { name: string | null; type: string | null } {
  const variable = declaration.namedChildren.find((c) => c.type === "variable_declaration");
  const name = variable?.namedChildren.find((c) => c.type === "identifier")?.text ?? null;
  const annotation = variable?.namedChildren.find((c) => c.type === "user_type")?.text ?? null;
  const value = declaration.namedChildren.find((c) => c.type === "call_expression");
  return { name, type: constructedType(value) ?? annotation };
}

/**
 * `fun KSPLogger.check()` → `KSPLogger::check`: an extension function is named after the
 * type it extends, so a bare `check()` (the standard library's) never reaches it and calls
 * inside it reach that type's members.
 */
function kotlinFunctionName(node: Node): string | null {
  const name = node.childForFieldName("name");
  if (!name) return null;
  const receiver = node.namedChildren.find(
    (child) =>
      child.startIndex < name.startIndex &&
      (child.type === "user_type" || child.type === "nullable_type"),
  );
  if (!receiver) return name.text;
  const type = receiver.text.replace(/<.*$/s, "").replace(/\?$/, "").split(".").pop()?.trim();
  return type ? `${type}::${name.text}` : name.text;
}

/** Calls whose lambda keeps the caller's `this` (no receiver). */
const KOTLIN_PLAIN_LAMBDA_CALLS = new Set([
  "all",
  "also",
  "any",
  "associateBy",
  "count",
  "filter",
  "filterNot",
  "find",
  "first",
  "firstOrNull",
  "flatMap",
  "forEach",
  "forEachIndexed",
  "groupBy",
  "let",
  "map",
  "mapIndexed",
  "mapNotNull",
  "none",
  "onEach",
  "repeat",
  "sortedBy",
  "sumOf",
  "takeIf",
  "takeUnless",
  "use",
]);

function kotlinTypeAnnotation(node: Node): string | null {
  const type = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
  return type ? plainTypeName(type.text) : null;
}

/** `val store: Store`, `val store = Store()` and `class S(private val store: Store)`. */
function kotlinFields(typeNode: Node): Map<string, string | null> {
  const fields = new Map<string, string | null>();
  const body = typeNode.namedChildren.find((c) => c.type === "class_body");
  const constructor = typeNode.namedChildren.find((c) => c.type === "primary_constructor");
  for (const parameter of constructor?.descendantsOfType("class_parameter") ?? []) {
    if (!parameter.children.some((c) => c.type === "val" || c.type === "var")) continue;
    const name = parameter.namedChildren.find((c) => c.type === "identifier")?.text;
    if (name) noteField(fields, name, kotlinTypeAnnotation(parameter));
  }
  for (const property of body?.namedChildren ?? []) {
    if (property.type !== "property_declaration") continue;
    const variable = property.namedChildren.find((c) => c.type === "variable_declaration");
    const name = variable?.namedChildren.find((c) => c.type === "identifier")?.text;
    if (!variable || !name) continue;
    noteField(
      fields,
      name,
      kotlinTypeAnnotation(variable) ??
        constructedType(property.namedChildren.find((c) => c.type === "call_expression")),
    );
  }
  const typeParameters = headerTypeParameters(typeNode, body ?? null);
  for (const [name, type] of fields) if (type && typeParameters.has(type)) fields.set(name, null);
  return fields;
}

const KOTLIN_FIELDS: FieldTypeRules = {
  typeNodes: new Set(["class_declaration", "object_declaration"]),
  bodies: new Set(["class_body"]),
  barrierTypes: ["object_literal", "anonymous_function", "lambda_literal"],
  barrier: (node) => {
    if (node.type !== "lambda_literal") return true;
    // A lambda may have a receiver (`apply { }`): only known plain ones keep `this`.
    let call = node.parent;
    while (call && call.type !== "call_expression") call = call.parent;
    const callee = call ? extractLeadingCallee(call) : null;
    return !callee || !KOTLIN_PLAIN_LAMBDA_CALLS.has(callee.split(/\?\.|\./).pop() ?? "");
  },
  fields: kotlinFields,
  aliases: /(?:\bimport\s+[\w.`]+\s+as|\btypealias)\s+(\w+)/g,
  bindings: `[
    (variable_declaration (identifier) @binding)
    (parameter (identifier) @binding)
    (class_parameter (identifier) @binding)
    (catch_block (identifier) @binding)
  ]`,
};

export const kotlinConfig: LanguageConfig = {
  language: "kotlin",
  symbolRules: [
    {
      nodeType: "class_declaration",
      symbolType: "class",
      nameField: "name",
      establishesContext: true,
      contextKind: "class",
      symbolTypeFor: (node) => kotlinClassType(node),
      isExported: (_name, node) => !isPrivate(node),
    },
    {
      nodeType: "object_declaration",
      symbolType: "object",
      nameField: "name",
      establishesContext: true,
      contextKind: "class",
      isExported: (_name, node) => !isPrivate(node),
    },
    {
      nodeType: "function_declaration",
      symbolType: "function",
      extractName: kotlinFunctionName,
      establishesContext: true,
      symbolTypeFor: (node, contextStack) =>
        kotlinFunctionName(node)?.includes("::") ? "method" : memberOrFunction(node, contextStack),
      isExported: (_name, node) => !isPrivate(node),
    },
  ],
  importRules: [{ nodeType: "import", extract: extractKotlinImports }],
  callRule: {
    nodeType: "call_expression",
    functionField: "function",
    extractCall: extractLeadingCallee,
  },
  callIgnores: new Set(),
  normalizeCallName: compactCallee,
  qualifyCall: localTypeQualifier(
    {
      scopes: new Set([
        "function_declaration",
        "anonymous_initializer",
        "lambda_literal",
        "source_file",
      ]),
      declaration: "property_declaration",
      read: kotlinDeclared,
    },
    KOTLIN_FIELDS,
    "this",
  ),
  contextNodeTypes: new Set(["function_declaration"]),
  contextNameField: "name",
  keepQualifiedCallee: true,
};

/** `struct` / `class` / `enum` / `actor` / `extension` in a Swift class declaration. */
function swiftClassType(node: Node): string {
  const kind = node.childForFieldName("declaration_kind")?.text ?? "class";
  if (kind === "struct" || kind === "enum" || kind === "extension") return kind;
  return "class";
}

function swiftDeclared(declaration: Node): { name: string | null; type: string | null } {
  const pattern = declaration.childForFieldName("name");
  const name = pattern?.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? null;
  const annotation =
    declaration.namedChildren.find((c) => c.type === "type_annotation")?.childForFieldName("name")
      ?.text ?? null;
  return { name, type: constructedType(declaration.childForFieldName("value")) ?? annotation };
}

/** `let store: Store`, `var store = Store()` in a type's body. */
function swiftFields(typeNode: Node): Map<string, string | null> {
  const fields = new Map<string, string | null>();
  const body = typeNode.childForFieldName("body");
  for (const property of body?.namedChildren ?? []) {
    if (property.type !== "property_declaration") continue;
    const patterns = property.childrenForFieldName("name");
    const names = patterns.flatMap((pattern) =>
      pattern.childrenForFieldName("bound_identifier").map((identifier) => identifier.text),
    );
    const annotation = property.namedChildren.find((c) => c.type === "type_annotation");
    const type =
      names.length !== 1
        ? null
        : annotation
          ? plainTypeName(annotation.childForFieldName("name")?.text)
          : constructedType(property.childForFieldName("value"));
    for (const name of names) noteField(fields, name, type);
  }
  const typeParameters = headerTypeParameters(typeNode, body);
  for (const [name, type] of fields) if (type && typeParameters.has(type)) fields.set(name, null);
  return fields;
}

const SWIFT_FIELDS: FieldTypeRules = {
  typeNodes: new Set(["class_declaration", "protocol_declaration"]),
  bodies: new Set(["class_body", "enum_class_body", "protocol_body"]),
  barrierTypes: [],
  barrier: () => true,
  fields: swiftFields,
  aliases: /\b(?:typealias|associatedtype)\s+(\w+)/g,
  bindings: `[
    (_ bound_identifier: (simple_identifier) @binding)
    (parameter (simple_identifier) @binding)
    (lambda_parameter (simple_identifier) @binding)
    (capture_list_item (simple_identifier) @binding)
  ]`,
};

export const swiftConfig: LanguageConfig = {
  language: "swift",
  symbolRules: [
    {
      nodeType: "class_declaration",
      symbolType: "class",
      nameField: "name",
      establishesContext: true,
      contextKind: "class",
      symbolTypeFor: (node) => swiftClassType(node),
      isExported: (_name, node) => !isPrivate(node),
    },
    {
      nodeType: "protocol_declaration",
      symbolType: "protocol",
      nameField: "name",
      establishesContext: true,
      contextKind: "class",
      isExported: (_name, node) => !isPrivate(node),
    },
    {
      nodeType: "function_declaration",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      symbolTypeFor: memberOrFunction,
      isExported: (_name, node) => !isPrivate(node),
    },
    {
      nodeType: "protocol_function_declaration",
      symbolType: "method",
      nameField: "name",
      establishesContext: true,
      isExported: () => true,
    },
    {
      nodeType: "init_declaration",
      symbolType: "init",
      extractName: () => "init",
      establishesContext: true,
      isExported: (_name, node) => !isPrivate(node),
    },
  ],
  importRules: [
    {
      nodeType: "import_declaration",
      extract: (node) => {
        const target = node.namedChildren.find((child) => child.type === "identifier");
        return target ? [compactCallee(target.text)] : [];
      },
    },
  ],
  callRule: {
    nodeType: "call_expression",
    functionField: "function",
    extractCall: extractLeadingCallee,
  },
  callIgnores: new Set(),
  normalizeCallName: compactCallee,
  qualifyCall: localTypeQualifier(
    {
      scopes: new Set([
        "function_declaration",
        "init_declaration",
        "lambda_literal",
        "class_body",
        "source_file",
      ]),
      declaration: "property_declaration",
      read: swiftDeclared,
    },
    SWIFT_FIELDS,
    "self",
  ),
  contextNodeTypes: new Set(["function_declaration", "init_declaration"]),
  contextNameField: "name",
  keepQualifiedCallee: true,
};

// ── C ──

const cIsExported = (_name: string, node: Node) =>
  !node.children.some(
    (child) => child.type === "storage_class_specifier" && child.text === "static",
  );

const cType = (nodeType: string, symbolType: string) => ({
  nodeType,
  symbolType,
  extractName: cppTypeName,
  isExported: () => true,
});

/**
 * C files (`.c`); headers stay with the C++ grammar. Functions, structs, unions, enums and
 * typedef names become symbols. Only calls by name are kept: a call through a function
 * pointer or a struct field cannot be resolved from the source.
 */
export const cConfig: LanguageConfig = {
  language: "c",
  symbolRules: [
    {
      nodeType: "function_definition",
      symbolType: "function",
      extractName: cppFunctionName,
      establishesContext: true,
      isExported: cIsExported,
    },
    cType("struct_specifier", "struct"),
    cType("union_specifier", "union"),
    cType("enum_specifier", "enum"),
    {
      nodeType: "type_definition",
      symbolType: "typealias",
      extractName: (node) => {
        const declarator = node.childForFieldName("declarator");
        return declarator?.type === "type_identifier" ? declarator.text : null;
      },
      isExported: () => true,
    },
  ],
  importRules: [{ nodeType: "preproc_include", extract: extractCppImports }],
  callRule: {
    nodeType: "call_expression",
    functionField: "function",
    extractCall: (node) => {
      const fn = node.childForFieldName("function");
      return fn?.type === "identifier" ? fn.text : null;
    },
  },
  callIgnores: new Set(["sizeof"]),
  normalizeCallName: compactCallee,
  contextNodeTypes: new Set(["function_definition"]),
  contextNameField: "declarator",
  keepQualifiedCallee: true,
};

// ── Dart ──
// The Dart grammar keeps a function's signature and its `function_body` as siblings, and has
// no call node: a call is a `selector` holding `argument_part` after the expression it calls.
// So a function symbol is its body node (named from the signature before it), and a call is
// read back from the selectors before the argument selector.

const DART_SIGNATURES = new Set([
  "function_signature",
  "getter_signature",
  "setter_signature",
  "constructor_signature",
  "factory_constructor_signature",
  "operator_signature",
]);

const DART_TYPES = new Set([
  "class_definition",
  "mixin_declaration",
  "enum_declaration",
  "extension_type_declaration",
]);

function dartSignature(body: Node): Node | null {
  const previous = body.previousNamedSibling;
  if (!previous) return null;
  if (DART_SIGNATURES.has(previous.type)) return previous;
  if (previous.type !== "method_signature") return null;
  return previous.namedChildren.find((child) => DART_SIGNATURES.has(child.type)) ?? null;
}

/** Name of the class, mixin, enum or extended type that holds a member. */
function dartEnclosingType(node: Node): string | null {
  for (let current = node.parent; current; current = current.parent) {
    if (DART_TYPES.has(current.type)) return dartTypeName(current);
    if (current.type === "extension_declaration") return dartExtendedType(current);
  }
  return null;
}

function dartTypeName(node: Node): string | null {
  return (
    node.childForFieldName("name")?.text ??
    node.namedChildren.find((child) => child.type === "identifier")?.text ??
    null
  );
}

/** `extension Slug on List<String>` → `List`: extension members join the extended type. */
function dartExtendedType(node: Node): string | null {
  const type = node.childForFieldName("class")?.text;
  return type ? type.replace(/<.*$/s, "").trim() || null : null;
}

function dartConstructor(signature: Node): { name: string } | null {
  const identifiers = signature.namedChildren.filter((child) => child.type === "identifier");
  const owner = dartEnclosingType(signature);
  if (signature.type === "factory_constructor_signature" || identifiers[0]?.text === owner) {
    const name = identifiers[1]?.text ?? identifiers[0]?.text;
    return name ? { name } : null;
  }
  return null;
}

function dartFunctionName(body: Node): string | null {
  const signature = dartSignature(body);
  if (!signature) return null;
  if (
    signature.type === "constructor_signature" ||
    signature.type === "factory_constructor_signature"
  ) {
    return (
      dartConstructor(signature)?.name ??
      signature.namedChildren.find((child) => child.type === "identifier")?.text ??
      null
    );
  }
  if (signature.type === "operator_signature") return null;
  return (
    signature.childForFieldName("name")?.text ??
    signature.namedChildren.find((child) => child.type === "identifier")?.text ??
    null
  );
}

function dartFunctionType(body: Node, contextStack: ReadonlyArray<{ kind?: string }>): string {
  const signature = dartSignature(body);
  if (signature && dartConstructor(signature)) return "constructor";
  return memberOrFunction(body, contextStack);
}

function selectorName(selector: Node): string | null {
  const access = selector.namedChildren[0];
  if (
    access?.type !== "unconditional_assignable_selector" &&
    access?.type !== "conditional_assignable_selector"
  ) {
    return null;
  }
  return access.namedChildren.find((child) => child.type === "identifier")?.text ?? null;
}

const isArgumentSelector = (node: Node | null) =>
  node?.type === "selector" && node.namedChildren[0]?.type === "argument_part";

/**
 * `Point.zero().doubled()` at the last argument selector → `Point.zero.doubled`. A chain that
 * starts with anything other than a name or `this` gets `_` as its receiver.
 */
function dartCallee(selector: Node): string | null {
  if (!isArgumentSelector(selector)) return null;
  const segments: string[] = [];
  let current = selector.previousNamedSibling;
  while (current?.type === "selector") {
    if (!isArgumentSelector(current)) {
      const name = selectorName(current);
      if (!name) return null;
      segments.unshift(name);
    }
    current = current.previousNamedSibling;
  }
  if (current?.type === "identifier" || current?.type === "this" || current?.type === "super") {
    segments.unshift(current.text);
  } else if (segments.length > 0) {
    segments.unshift("_");
  } else {
    return null;
  }
  return segments.join(".");
}

function extractDartCall(node: Node): string | null {
  if (node.type === "new_expression" || node.type === "const_object_expression") {
    return node.namedChildren.find((child) => child.type === "type_identifier")?.text ?? null;
  }
  return dartCallee(node);
}

/** The class a local was constructed with: `final c = Cart();` or `var c = new Cart();`. */
function dartConstructedType(definition: Node): string | null {
  const name = definition.childForFieldName("name");
  const value = name?.nextNamedSibling;
  if (value?.type === "new_expression" || value?.type === "const_object_expression") {
    return value.namedChildren.find((child) => child.type === "type_identifier")?.text ?? null;
  }
  if (value?.type === "identifier" && UPPER_IDENTIFIER.test(value.text)) {
    const call = value.nextNamedSibling;
    return isArgumentSelector(call) && !call?.nextNamedSibling ? value.text : null;
  }
  return null;
}

const DART_LOCALS: LocalTypeRules = {
  scopes: new Set(["function_body", "function_expression_body", "class_body", "program"]),
  declaration: "initialized_variable_definition",
  read: (definition) => ({
    name: definition.childForFieldName("name")?.text ?? null,
    type: dartConstructedType(definition),
  }),
};

/** `final Store store = Store();`, `Store? store;` or `var store = Store();` in a type's body. */
function dartFields(typeNode: Node): Map<string, string | null> {
  const fields = new Map<string, string | null>();
  const body =
    typeNode.childForFieldName("body") ??
    typeNode.namedChildren.find((c) => c.type === "class_body") ??
    null;
  for (const declaration of body?.namedChildren ?? []) {
    if (declaration.type !== "declaration") continue;
    const list = declaration.namedChildren.find((c) => c.type === "initialized_identifier_list");
    if (!list) continue;
    const declared = declaration.namedChildren.find((c) => c.type === "type_identifier");
    const inferred = declaration.namedChildren.some(
      (c) => c.type === "inferred_type" || c.type === "final_builtin" || c.type === "const_builtin",
    );
    for (const identifier of list.namedChildren) {
      if (identifier.type !== "initialized_identifier") continue;
      const [name, value, ...rest] = identifier.namedChildren;
      if (name?.type !== "identifier") continue;
      let type: string | null = null;
      if (declared) {
        type = plainTypeName(declared.text);
      } else if (inferred && value) {
        if (value.type === "new_expression" || value.type === "const_object_expression") {
          type =
            value.namedChildren.find((child) => child.type === "type_identifier")?.text ?? null;
        } else if (
          value.type === "identifier" &&
          UPPER_IDENTIFIER.test(value.text) &&
          rest.length === 1 &&
          isArgumentSelector(rest[0])
        ) {
          type = value.text;
        }
      }
      noteField(fields, name.text, type);
    }
  }
  const typeParameters = headerTypeParameters(typeNode, body);
  for (const [name, type] of fields) if (type && typeParameters.has(type)) fields.set(name, null);
  return fields;
}

const DART_FIELDS: FieldTypeRules = {
  typeNodes: new Set([
    "class_definition",
    "mixin_declaration",
    "enum_declaration",
    "extension_type_declaration",
    "extension_declaration",
  ]),
  bodies: new Set(["class_body", "enum_body", "extension_body"]),
  barrierTypes: [],
  barrier: () => true,
  fields: dartFields,
  aliases: /\btypedef\s+(\w+)\s*(?:<[^>]*>)?\s*=/g,
  bindings: `[
    (formal_parameter (identifier) @binding)
    (super_formal_parameter (identifier) @binding)
    (constructor_param (identifier) @binding)
    (catch_parameters (identifier) @binding)
    (constant_pattern (identifier) @binding)
    (variable_pattern (identifier) @binding)
    (initialized_variable_definition name: (identifier) @binding)
    (for_loop_parts name: (identifier) @binding)
    (initialized_identifier . (identifier) @binding)
  ]`,
  memberExtras: (member) => [dartSignature(member)],
};

/** Import prefixes per tree: `import 'src/helpers.dart' as h;` → `h`. */
const dartPrefixCache = new WeakMap<object, Set<string>>();

function dartImportPrefixes(node: Node): Set<string> {
  const cached = dartPrefixCache.get(node.tree);
  if (cached) return cached;
  const prefixes = new Set<string>();
  for (const specification of node.tree.rootNode.descendantsOfType("import_specification")) {
    const prefix = specification.namedChildren.find((child) => child.type === "identifier");
    if (prefix) prefixes.add(prefix.text);
  }
  dartPrefixCache.set(node.tree, prefixes);
  return prefixes;
}

/**
 * `h.round()` through an import prefix calls the library's top-level `round`, so the prefix is
 * dropped (`h.Cart.total()` → `Cart.total()`); `cart.add()` after `final cart = Cart()` becomes `Cart.add`.
 */
function dartQualifyCall(callNode: Node, _callee: string, normalized: string): string | null {
  const parts = normalized.split(".");
  if (parts.length < 2) return null;
  if (dartImportPrefixes(callNode).has(parts[0])) return parts.slice(1).join(".");
  // `this.store.save()`: the field's declared type.
  if (parts.length === 3 && parts[0] === "this") {
    const type = fieldType(callNode, parts[1], true, DART_FIELDS);
    return type ? `${type}.${parts[2]}` : null;
  }
  if (parts.length !== 2 || !/^[a-z_$][\w$]*$/.test(parts[0]) || parts[0] === "this") return null;
  const type =
    localType(callNode, parts[0], DART_LOCALS) ?? fieldType(callNode, parts[0], false, DART_FIELDS);
  return type ? `${type}.${parts[1]}` : normalized;
}

function extractDartImports(node: Node): string[] {
  const uri = node.descendantsOfType("uri")[0];
  const literal = uri?.text.trim();
  if (!literal) return [];
  const value = literal.replace(/^r?(['"]{1,3})([\s\S]*)\1$/, "$2");
  return value.startsWith("dart:") ? [] : [value];
}

const dartPrivate = (name: string) => !name.split("::").pop()?.startsWith("_");

const dartType = (nodeType: string, symbolType: string) => ({
  nodeType,
  symbolType,
  extractName: dartTypeName,
  establishesContext: true,
  contextKind: "class" as const,
  isExported: dartPrivate,
});

export const dartConfig: LanguageConfig = {
  language: "dart",
  symbolRules: [
    dartType("class_definition", "class"),
    dartType("mixin_declaration", "mixin"),
    dartType("enum_declaration", "enum"),
    dartType("extension_type_declaration", "class"),
    {
      nodeType: "extension_declaration",
      symbolType: "extension",
      contextOnly: true,
      extractContextName: dartExtendedType,
      contextKind: "class",
    },
    {
      nodeType: "function_body",
      symbolType: "function",
      extractName: dartFunctionName,
      spanStart: dartSignature,
      establishesContext: true,
      symbolTypeFor: dartFunctionType,
      isExported: dartPrivate,
    },
  ],
  importRules: [
    { nodeType: "import_specification", extract: extractDartImports },
    { nodeType: "part_directive", extract: extractDartImports },
  ],
  callRule: {
    nodeType: "selector",
    functionField: "function",
    extractCall: extractDartCall,
    extraNodeTypes: ["new_expression", "const_object_expression"],
  },
  callIgnores: new Set(),
  normalizeCallName: compactCallee,
  qualifyCall: dartQualifyCall,
  contextNodeTypes: new Set(["function_body"]),
  contextNameField: "name",
  keepQualifiedCallee: true,
};
