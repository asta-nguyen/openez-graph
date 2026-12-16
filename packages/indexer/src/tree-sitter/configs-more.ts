import type { Node } from "web-tree-sitter";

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
