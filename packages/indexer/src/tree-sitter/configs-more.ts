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
