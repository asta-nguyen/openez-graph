import type { Node } from "web-tree-sitter";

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
function localTypeQualifier(rules: LocalTypeRules) {
  return (callNode: Node, _callee: string, normalized: string): string | null => {
    const navigation = callNode.namedChildren[0];
    if (navigation?.type !== "navigation_expression") return null;
    const receiver = navigation.namedChildren[0];
    if (receiver?.type !== "identifier" && receiver?.type !== "simple_identifier") return null;
    const parts = normalized.split(/\?\.|!!\.|!\.|\./);
    if (parts.length !== 2 || parts[0] !== receiver.text) return null;
    const type = localType(callNode, receiver.text, rules);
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
  qualifyCall: localTypeQualifier({
    scopes: new Set([
      "function_declaration",
      "anonymous_initializer",
      "lambda_literal",
      "source_file",
    ]),
    declaration: "property_declaration",
    read: kotlinDeclared,
  }),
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
  qualifyCall: localTypeQualifier({
    scopes: new Set([
      "function_declaration",
      "init_declaration",
      "lambda_literal",
      "class_body",
      "source_file",
    ]),
    declaration: "property_declaration",
    read: swiftDeclared,
  }),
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
  if (parts.length !== 2 || !/^[a-z_$][\w$]*$/.test(parts[0]) || parts[0] === "this") return null;
  const type = localType(callNode, parts[0], DART_LOCALS);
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
