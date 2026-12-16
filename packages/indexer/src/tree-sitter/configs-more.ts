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

const PHP_SCOPES = new Set(["function_definition", "method_declaration", "program"]);

/**
 * `$cart = new Cart(); $cart->add()` → `Cart.add`: a variable assigned once with `new` in the
 * same function before the call takes that class as its receiver type.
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
  let scope: Node | null = callNode.parent;
  while (scope && !PHP_SCOPES.has(scope.type)) scope = scope.parent;
  if (!scope) return null;
  const types = new Set<string>();
  for (const assignment of scope.descendantsOfType("assignment_expression")) {
    if (assignment.startIndex > callNode.startIndex) continue;
    if (assignment.childForFieldName("left")?.text !== object.text) continue;
    const right = assignment.childForFieldName("right");
    const type =
      right?.type === "object_creation_expression"
        ? right.namedChildren.find((c) => c.type === "name" || c.type === "qualified_name")
        : null;
    types.add(type ? phpName(type.text) : "");
  }
  const [type] = types;
  return types.size === 1 && type ? `${type}.${method}` : normalized;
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
  const callee = node.namedChildren[0];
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
function localTypeQualifier(options: {
  scopes: ReadonlySet<string>;
  declaration: string;
  declared: (declaration: Node) => { name: string | null; type: string | null };
}) {
  return (callNode: Node, _callee: string, normalized: string): string | null => {
    const navigation = callNode.namedChildren[0];
    if (navigation?.type !== "navigation_expression") return null;
    const receiver = navigation.namedChildren[0];
    if (receiver?.type !== "identifier" && receiver?.type !== "simple_identifier") return null;
    const parts = normalized.split(/\?\.|!!\.|!\.|\./);
    if (parts.length !== 2 || parts[0] !== receiver.text) return null;
    let scope: Node | null = callNode.parent;
    while (scope && !options.scopes.has(scope.type)) scope = scope.parent;
    if (!scope) return null;
    const types = new Set<string>();
    for (const declaration of scope.descendantsOfType(options.declaration)) {
      if (declaration.startIndex > callNode.startIndex) continue;
      const { name, type } = options.declared(declaration);
      if (name === receiver.text) types.add(type ?? "");
    }
    const [type] = types;
    return types.size === 1 && type ? `${type}.${parts[1]}` : normalized;
  };
}

function isPrivate(node: Node): boolean {
  const modifiers = node.namedChildren.find((child) => child.type === "modifiers");
  return /\b(private|fileprivate)\b/.test(modifiers?.text ?? "");
}

const memberOrFunction = (_node: Node, contextStack: ReadonlyArray<{ name: string }>) =>
  contextStack.length > 0 ? "method" : "function";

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
        contextStack.length > 0 || kotlinFunctionName(node)?.includes("::") ? "method" : "function",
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
    scopes: new Set(["function_declaration", "anonymous_initializer", "source_file"]),
    declaration: "property_declaration",
    declared: kotlinDeclared,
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
    scopes: new Set(["function_declaration", "init_declaration", "source_file"]),
    declaration: "property_declaration",
    declared: swiftDeclared,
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
