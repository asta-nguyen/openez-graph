import { getEmbeddedFile } from "@openez-graph/config";
import { exactTokenCounter, type TokenCounter } from "@openez-graph/core";

import { hashContent } from "../hash";
import { codeSearchText, createSymbolChunks, type ExtractedSymbol } from "../languages";
import type { IndexedChunk } from "../types";
import { angularTemplateReferences } from "./angular-template";
import type { CodeParser, ExportBinding, ImportBinding, ParseInput, ParsedDocument } from "./types";

const TS_LANGUAGES = new Set(["typescript", "tsx", "javascript", "jsx"]);
// Type-only import/export specifiers (`import type`, `export type`) only exist
// in TypeScript — the flag stays absent on JavaScript payloads.
const TS_ONLY_LANGUAGES = new Set(["typescript", "tsx"]);

/**
 * A source line longer than this marks the file as generated/minified (base64
 * WASM wrappers, bundled output). Such files skip the AST parse and get plain
 * text chunks — they contain no useful symbols and parsing them dominates
 * index time. Hand-written files stay well below it (excalidraw's longest
 * hand-written line, an SVG path in ExcalidrawLogo.tsx, is ~16.6k chars).
 */
export const MAX_GENERATED_LINE_CHARS = 20_000;

// Lazy-load oxc-parser
let _oxc: any | null | undefined;
export function getOxc(): any | null {
  if (_oxc !== undefined) return _oxc;
  // Standalone executable: oxc-parser's loader finds its addon through node_modules, which the
  // binary does not have, so point it at the embedded copy (napi-rs reads this variable).
  const embedded = getEmbeddedFile("oxc-parser.node");
  const previous = process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
  if (embedded) process.env.NAPI_RS_NATIVE_LIBRARY_PATH = embedded;
  try {
    _oxc = require("oxc-parser");
  } catch {
    _oxc = null;
  } finally {
    if (embedded) {
      if (previous === undefined) delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
      else process.env.NAPI_RS_NATIVE_LIBRARY_PATH = previous;
    }
  }
  return _oxc;
}

interface OxcNode {
  type: string;
  start: number;
  end: number;
  [key: string]: any;
}

function getNodeId(node: OxcNode): string | null {
  // oxc AST: identifier nodes have .name, function/class declarations have .id
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.id && node.id.type === "Identifier") return node.id.name;
  return null;
}

/**
 * Internal pairing of a public symbol with the AST node that covers its body.
 * The public symbol only stores `startLine`/`endLine`, which are not precise
 * enough for subtree selection during call extraction. The node retains the
 * raw `start`/`end` offsets and the full subtree we need to walk.
 */
type SymbolAst = {
  symbol: ExtractedSymbol;
  node: OxcNode;
  capturesClassThis?: boolean;
  /** Set when extracted via `export default <decl>` — the symbol's own name
   *  is not a named export (only "default" is). */
  defaultExport?: boolean;
  /** Angular `@Component`: its inline template and the files it names. */
  angular?: AngularComponent;
};

interface AngularComponent {
  selector?: string;
  templateUrl?: string;
  /** Field name → class name, for fields whose type the class shows. */
  fields?: Record<string, string>;
  /** `templateUrl`, `styleUrl` and `styleUrls`, as written. */
  files: string[];
  /** `template: "..."` text and the offset of its first character. */
  template?: { text: string; start: number };
}

/**
 * Extract top-level (and exported) symbols from the program body.
 * Returns both the public symbols and their matching AST nodes so callers can
 * walk each symbol's subtree for call extraction.
 */
/**
 * The function a variable initializer defines: a function itself, or a function passed to a call
 * such as `memo(function Row() {})`, `memo(forwardRef(() => {}))`, or zustand's `create(() => {})`.
 */
function initializerFunction(init: OxcNode | undefined): OxcNode | null {
  if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") return init;
  if (init?.type !== "CallExpression") return null;
  for (const argument of (init.arguments ?? []) as OxcNode[]) {
    const fn = initializerFunction(argument);
    if (fn) return fn;
  }
  return null;
}

/** `Base` or `ns.Base` from an Identifier / MemberExpression; null otherwise
 *  (a call such as a mixin `extends mix(A)`, or a computed member). */
function dottedName(node: OxcNode | undefined | null): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return typeof node.name === "string" ? node.name : null;
  if (node.type === "MemberExpression" && !node.computed) {
    const object = dottedName(node.object as OxcNode);
    const property = (node.property as OxcNode | undefined)?.name;
    return object && typeof property === "string" ? `${object}.${property}` : null;
  }
  if (node.type === "TSQualifiedName") {
    const left = dottedName(node.left as OxcNode);
    const right = (node.right as OxcNode | undefined)?.name;
    return left && typeof right === "string" ? `${left}.${right}` : null;
  }
  return null;
}

/** What a class extends and implements, or what an interface extends. */
function extractHeritage(node: OxcNode): Array<{ kind: "extends" | "implements"; target: string }> {
  const heritage: Array<{ kind: "extends" | "implements"; target: string }> = [];
  const add = (kind: "extends" | "implements", expression: OxcNode | undefined | null) => {
    const target = dottedName(expression);
    if (target) heritage.push({ kind, target });
  };
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    add("extends", node.superClass as OxcNode | null);
    for (const entry of (node.implements ?? []) as OxcNode[])
      add("implements", entry.expression as OxcNode);
  } else if (node.type === "TSInterfaceDeclaration") {
    for (const entry of (node.extends ?? []) as OxcNode[])
      add("extends", entry.expression as OxcNode);
  }
  return heritage;
}

/**
 * Offsets of every "\n" in the source being parsed, so line lookups are a binary search.
 * `OxcParser.parse` clears it when it returns, so no source stays alive between files.
 */
let lineIndexSource: string | undefined;
let lineIndexOffsets: number[] = [];

function clearLineIndex(): void {
  lineIndexSource = undefined;
  lineIndexOffsets = [];
}

/**
 * 1-based line of `offset` in `source`, the same as `source.slice(0, offset).split("\n").length`
 * without copying the prefix: that cost grew with file size for every symbol, which made
 * large generated files take minutes.
 */
export function lineAt(source: string, offset: number): number {
  if (lineIndexSource !== source) {
    const offsets: number[] = [];
    for (let index = source.indexOf("\n"); index !== -1; index = source.indexOf("\n", index + 1)) {
      offsets.push(index);
    }
    lineIndexSource = source;
    lineIndexOffsets = offsets;
  }
  // Count newlines before `offset`.
  let low = 0;
  let high = lineIndexOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lineIndexOffsets[mid]! < offset) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

function extractSymbols(body: OxcNode[], source: string): SymbolAst[] {
  const results: SymbolAst[] = [];

  for (const node of body) {
    // Export wrappers don't have their own name — recurse into the inner
    // declaration before the getNodeId check below would skip them.
    if (node.type === "ExportNamedDeclaration") {
      if (node.declaration) {
        const inner = extractSymbols([node.declaration as OxcNode], source);
        for (const s of inner) {
          s.symbol.exported = true;
          results.push(s);
        }
      }
      continue;
    }
    if (node.type === "ExportDefaultDeclaration") {
      if (node.declaration) {
        const inner = extractSymbols([node.declaration as OxcNode], source);
        if (inner.length > 0) {
          for (const s of inner) {
            s.symbol.exported = true;
            s.defaultExport = true;
            results.push(s);
          }
        } else if ((node.declaration as OxcNode).type !== "Identifier") {
          // Anonymous `export default <expr>` — give it a stable "default"
          // symbol so default imports of anonymous callables (and other
          // expressions) resolve to a real graph node. `default` is a
          // reserved word so the name cannot collide with user symbols.
          const decl = node.declaration as OxcNode;
          const isClass = decl.type === "ClassDeclaration" || decl.type === "ClassExpression";
          const symbolType = isClass
            ? "class"
            : FUNCTION_NODE_TYPES.has(decl.type)
              ? "function"
              : "variable";
          const startLine = lineAt(source, startWithDecorators(decl));
          const endLine = lineAt(source, decl.end);
          const heritage = isClass ? extractHeritage(decl) : [];
          const decorators = isClass ? decoratorNames(decl) : [];
          results.push({
            symbol: {
              name: "default",
              symbolType,
              type: symbolType,
              exported: true,
              startLine,
              endLine,
              ...(heritage.length > 0 ? { heritage } : {}),
              ...(decorators.length > 0 ? { decorators } : {}),
            },
            node: decl,
            defaultExport: true,
          });
          // Anonymous default classes expose methods as `default.<name>` so
          // member calls inside them attribute to a real graph symbol —
          // same naming a named default-export class would produce.
          if (isClass) {
            for (const methodAst of extractClassMethods(decl, "default", source)) {
              methodAst.symbol.exported = true;
              methodAst.defaultExport = true;
              results.push(methodAst);
            }
          }
          // A Vue Options API component (`export default { methods: … }`,
          // `export default defineComponent({…})`) names its members the same way.
          const options = vueOptionsObject(decl);
          if (options) {
            for (const memberAst of extractVueOptionMembers(options, "default", source)) {
              memberAst.symbol.exported = true;
              memberAst.defaultExport = true;
              results.push(memberAst);
            }
          }
        }
      }
      continue;
    }

    // VariableDeclaration must be handled before the getNodeId guard below:
    // VariableDeclaration nodes have .declarations[], not .id, so getNodeId
    // returns null and would skip them. This handles both exported and
    // non-exported arrow/function expressions assigned to variables.
    if (node.type === "VariableDeclaration") {
      for (const decl of node.declarations ?? []) {
        if (decl.id?.type === "Identifier") {
          const declName = decl.id.name;
          const fn = initializerFunction(decl.init as OxcNode | undefined);
          if (fn) {
            const startLine = lineAt(source, decl.start);
            const endLine = lineAt(source, decl.end);
            // Associate the symbol with the function node so its body subtree
            // is walked for call extraction.
            const bodyNode = fn;
            results.push({
              symbol: {
                name: declName,
                symbolType: "function",
                type: "function",
                exported: node.exportKind === "value" || (node as any).exported,
                startLine,
                endLine,
              },
              node: bodyNode,
            });
            continue;
          }
          // `const TodoList = defineComponent({ methods: … })`: the component
          // and its members (`TodoList.addItem`).
          const options = vueOptionsObject(decl.init as OxcNode | undefined);
          if (options) {
            const exported = node.exportKind === "value" || (node as any).exported;
            results.push({
              symbol: {
                name: declName,
                symbolType: "variable",
                type: "variable",
                exported,
                startLine: lineAt(source, decl.start),
                endLine: lineAt(source, decl.end),
              },
              node: decl.init as OxcNode,
            });
            results.push(...extractVueOptionMembers(options, declName, source));
          }
        }
      }
      continue;
    }

    const name = getNodeId(node);
    if (!name) continue;

    let symbolType = "function";
    let exported = false;

    switch (node.type) {
      case "FunctionDeclaration":
        symbolType = "function";
        break;
      case "ClassDeclaration":
        symbolType = "class";
        break;
      case "TSInterfaceDeclaration":
        symbolType = "interface";
        break;
      case "TSTypeAliasDeclaration":
        symbolType = "type";
        break;
      case "TSEnumDeclaration":
        symbolType = "enum";
        break;
      default:
        continue;
    }

    const startLine = lineAt(source, startWithDecorators(node));
    const endLine = lineAt(source, node.end);
    const heritage = extractHeritage(node);
    const decorators = decoratorNames(node);
    const angular = node.type === "ClassDeclaration" ? angularComponent(node) : null;
    results.push({
      symbol: {
        name,
        symbolType,
        type: symbolType,
        exported,
        startLine,
        endLine,
        ...(heritage.length > 0 ? { heritage } : {}),
        ...(decorators.length > 0 ? { decorators } : {}),
        ...(angular && (angular.selector || angular.templateUrl || angular.fields)
          ? {
              component: {
                ...(angular.selector ? { selector: angular.selector } : {}),
                ...(angular.templateUrl ? { templateUrl: angular.templateUrl } : {}),
                ...(angular.fields ? { fields: angular.fields } : {}),
              },
            }
          : {}),
      },
      node,
      ...(angular ? { angular } : {}),
    });

    // For class declarations, also extract methods as first-class symbols
    // with qualified `ClassName.methodName` naming so they appear in the
    // public definedSymbols list and the graph.
    if (node.type === "ClassDeclaration") {
      for (const methodAst of extractClassMethods(node, name, source)) {
        results.push(methodAst);
      }
    }
  }

  return results;
}

/**
 * Names of the decorators on a class or member, as written: `Component` for
 * `@Component({...})`, `Injectable`, `customElement`, `ng.Input`.
 */
function decoratorNames(node: OxcNode): string[] {
  const names: string[] = [];
  for (const decorator of (node.decorators ?? []) as OxcNode[]) {
    const expression = decorator.expression as OxcNode | undefined;
    if (!expression) continue;
    const target =
      expression.type === "CallExpression" ? (expression.callee as OxcNode) : expression;
    const name = target ? calleeName(target) : null;
    if (name) names.push(name);
  }
  return names;
}

/** A string literal's value, or a template literal's without `${}` parts. */
function staticString(node: OxcNode | undefined): { text: string; start: number } | null {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return { text: node.value, start: node.start + 1 };
  }
  if (node?.type === "TemplateLiteral" && (node.expressions ?? []).length === 0) {
    const quasi = (node.quasis ?? [])[0] as OxcNode | undefined;
    const text = quasi?.value?.raw ?? quasi?.value?.cooked;
    if (typeof text === "string") return { text, start: node.start + 1 };
  }
  return null;
}

/**
 * The metadata of an Angular `@Component({ ... })` class: its selector, its
 * `templateUrl`/`styleUrl(s)` files and its inline `template`. Null for a
 * class without that decorator.
 */
function angularComponent(classNode: OxcNode): AngularComponent | null {
  for (const decorator of (classNode.decorators ?? []) as OxcNode[]) {
    const call = decorator.expression as OxcNode | undefined;
    if (call?.type !== "CallExpression") continue;
    const name = calleeName(call.callee as OxcNode);
    if (name !== "Component" && !name?.endsWith(".Component")) continue;
    const options = (call.arguments ?? [])[0] as OxcNode | undefined;
    if (options?.type !== "ObjectExpression") return { files: [] };
    const component: AngularComponent = { files: [] };
    // Typed fields, constructor-injected services and `x = inject(T)`: what
    // `cart.total()` in the template calls on.
    const { declared, stored } = classFields(classNode);
    const fields: Record<string, string> = {};
    for (const [name, type] of stored) if (type) fields[name] = type;
    for (const [name, type] of declared) {
      if (type) fields[name] = type;
      else delete fields[name];
    }
    if (Object.keys(fields).length > 0) component.fields = fields;
    for (const property of (options.properties ?? []) as OxcNode[]) {
      const key = propertyKeyName(property);
      const value = property.value as OxcNode | undefined;
      if (key === "selector") component.selector = staticString(value)?.text;
      else if (key === "templateUrl" || key === "styleUrl") {
        const file = staticString(value)?.text;
        if (file) {
          component.files.push(file);
          if (key === "templateUrl") component.templateUrl = file;
        }
      } else if (key === "styleUrls" && value?.type === "ArrayExpression") {
        for (const element of (value.elements ?? []) as OxcNode[]) {
          const file = staticString(element)?.text;
          if (file) component.files.push(file);
        }
      } else if (key === "template") {
        component.template = staticString(value) ?? undefined;
      }
    }
    return component;
  }
  return null;
}

/** Start offset of a declaration, counting decorators written before it. */
function startWithDecorators(node: OxcNode): number {
  let start = node.start;
  for (const decorator of (node.decorators ?? []) as OxcNode[]) {
    start = Math.min(start, decorator.start);
  }
  return start;
}

/**
 * Extract class methods (and arrow-function properties) from a ClassDeclaration
 * body as first-class SymbolAst entries. Each method is named
 * `ClassName.methodName` to avoid collisions with free functions of the same
 * name. The body node is the method's FunctionExpression/ArrowFunctionExpression
 * value so call extraction walks the method's own scope.
 */
function extractClassMethods(classNode: OxcNode, className: string, source: string): SymbolAst[] {
  const methods: SymbolAst[] = [];
  const addedNames = new Set<string>();
  const classBody = classNode.body as OxcNode | undefined;
  if (!classBody || !Array.isArray(classBody.body)) return methods;

  for (const member of classBody.body as OxcNode[]) {
    // MethodDefinition: { run() { ... } } or { constructor() { ... } }
    if (member.type === "MethodDefinition") {
      const key = member.key as OxcNode | undefined;
      if (key?.type !== "Identifier" || typeof key.name !== "string") continue;
      const value = member.value as OxcNode | undefined;
      if (!value) continue;
      const methodName = key.name;
      const memberKind = member.kind === "get" || member.kind === "set" ? member.kind : null;
      const staticPrefix = member.static === true ? `${className}.static.` : `${className}.`;
      const qualifiedName = memberKind
        ? `${className}.${member.static === true ? "static." : ""}${memberKind}.${methodName}`
        : `${staticPrefix}${methodName}`;
      if (addedNames.has(qualifiedName)) continue;
      addedNames.add(qualifiedName);
      const decorators = decoratorNames(member);
      const startLine = lineAt(
        source,
        decorators.length > 0 ? Math.min(value.start, startWithDecorators(member)) : value.start,
      );
      const endLine = lineAt(source, value.end);
      methods.push({
        symbol: {
          name: qualifiedName,
          symbolType: "method",
          type: "method",
          exported: false,
          startLine,
          endLine,
          ...(decorators.length > 0 ? { decorators } : {}),
        },
        node: value,
      });
    }
    // PropertyDefinition with an arrow/function initializer:
    // { handler = () => { ... } }
    if (member.type === "PropertyDefinition") {
      const key = member.key as OxcNode | undefined;
      if (key?.type !== "Identifier" || typeof key.name !== "string") continue;
      const init = member.value as OxcNode | undefined;
      if (!init) continue;
      const isArrow = init.type === "ArrowFunctionExpression";
      const isFunc = init.type === "FunctionExpression";
      if (!isArrow && !isFunc) continue;
      const propName = key.name;
      const qualifiedName =
        member.static === true ? `${className}.static.${propName}` : `${className}.${propName}`;
      if (addedNames.has(qualifiedName)) continue;
      addedNames.add(qualifiedName);
      const decorators = decoratorNames(member);
      const startLine = lineAt(
        source,
        decorators.length > 0 ? Math.min(init.start, startWithDecorators(member)) : init.start,
      );
      const endLine = lineAt(source, init.end);
      methods.push({
        symbol: {
          name: qualifiedName,
          symbolType: "method",
          type: "method",
          exported: false,
          startLine,
          endLine,
          ...(decorators.length > 0 ? { decorators } : {}),
        },
        node: init,
      });
    }
  }

  return methods;
}

/**
 * The component a JSX tag names: `Button`, `Form.Field`. Null for an HTML or
 * SVG element (`div`, `svg:rect`) and for `this.X` tags.
 */
function jsxComponentName(name: OxcNode | undefined): string | null {
  if (!name) return null;
  if (name.type === "JSXIdentifier") {
    return typeof name.name === "string" && /^[A-Z]/.test(name.name) ? name.name : null;
  }
  if (name.type === "JSXMemberExpression") {
    const object = jsxMemberPath(name.object as OxcNode | undefined);
    const property = (name.property as OxcNode | undefined)?.name;
    return object && typeof property === "string" ? `${object}.${property}` : null;
  }
  return null;
}

function jsxMemberPath(node: OxcNode | undefined): string | null {
  if (node?.type === "JSXIdentifier" && typeof node.name === "string" && node.name !== "this") {
    return node.name;
  }
  if (node?.type === "JSXMemberExpression") {
    const object = jsxMemberPath(node.object as OxcNode | undefined);
    const property = (node.property as OxcNode | undefined)?.name;
    return object && typeof property === "string" ? `${object}.${property}` : null;
  }
  return null;
}

// ── Vue Options API ──

/** Keys that mark a plain object literal as Vue component options. */
const VUE_OPTION_KEYS = new Set(
  (
    "methods computed watch data props emits setup components directives mixins extends " +
    "provide inject render template beforeCreate created beforeMount mounted beforeUpdate " +
    "updated beforeUnmount unmounted beforeDestroy destroyed activated deactivated " +
    "errorCaptured renderTracked renderTriggered serverPrefetch"
  ).split(" "),
);

/** Calls whose object argument is component options. */
const VUE_COMPONENT_FACTORIES = new Set(["defineComponent", "defineNuxtComponent", "Vue.extend"]);

function propertyKeyName(property: OxcNode): string | null {
  if (property.type !== "Property" || property.computed === true) return null;
  const key = property.key as OxcNode | undefined;
  if (key?.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key?.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

function isFunctionNode(node: OxcNode | undefined): boolean {
  return node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression";
}

/**
 * The options object of a Vue component written with the Options API:
 * `defineComponent({...})`, `Vue.extend({...})`, or an object literal with a
 * Vue option key (`methods`, `computed`, `data`, `mounted`, …).
 */
function vueOptionsObject(node: OxcNode | undefined | null): OxcNode | null {
  if (!node) return null;
  if (node.type === "ObjectExpression") {
    const keys = ((node.properties ?? []) as OxcNode[]).map(propertyKeyName);
    return keys.some((key) => key !== null && VUE_OPTION_KEYS.has(key)) ? node : null;
  }
  if (node.type === "CallExpression") {
    const name = calleeName(node.callee as OxcNode);
    const options = (node.arguments ?? [])[0] as OxcNode | undefined;
    if (name && VUE_COMPONENT_FACTORIES.has(name) && options?.type === "ObjectExpression") {
      return options;
    }
  }
  return null;
}

/**
 * Methods, computed properties, watchers and other function-valued options
 * (`data`, `setup`, lifecycle hooks) of a Vue options object, as method
 * symbols named `<component>.<name>`; watchers are `<component>.watch.<key>`.
 * A computed with `get`/`set` is one symbol over its getter (or setter), a
 * watcher with `handler` one over its handler. `this.save()` inside any of
 * them names `<component>.save`, like a class method.
 */
function extractVueOptionMembers(options: OxcNode, prefix: string, source: string): SymbolAst[] {
  const members: SymbolAst[] = [];
  const addedNames = new Set<string>();
  const add = (name: string, property: OxcNode, fn: OxcNode): void => {
    if (addedNames.has(name)) return;
    addedNames.add(name);
    members.push({
      symbol: {
        name,
        symbolType: "method",
        type: "method",
        exported: false,
        startLine: lineAt(source, property.start),
        endLine: lineAt(source, property.end),
      },
      node: fn,
    });
  };
  for (const property of (options.properties ?? []) as OxcNode[]) {
    const key = propertyKeyName(property);
    if (!key) continue;
    const value = property.value as OxcNode | undefined;
    if (value && isFunctionNode(value)) {
      add(`${prefix}.${key}`, property, value);
      continue;
    }
    if (value?.type !== "ObjectExpression") continue;
    if (key !== "methods" && key !== "computed" && key !== "watch") continue;
    for (const member of (value.properties ?? []) as OxcNode[]) {
      const memberName = propertyKeyName(member);
      const memberValue = member.value as OxcNode | undefined;
      if (!memberName || !memberValue) continue;
      const name = key === "watch" ? `${prefix}.watch.${memberName}` : `${prefix}.${memberName}`;
      if (isFunctionNode(memberValue)) {
        add(name, member, memberValue);
      } else if (memberValue.type === "ObjectExpression" && key !== "methods") {
        // `{ get() {}, set(v) {} }` for computed, `{ handler() {}, deep }` for watch.
        const inner = new Map<string, OxcNode>();
        for (const part of (memberValue.properties ?? []) as OxcNode[]) {
          const partName = propertyKeyName(part);
          if (partName && isFunctionNode(part.value as OxcNode | undefined)) {
            inner.set(partName, part.value as OxcNode);
          }
        }
        const fn = key === "watch" ? inner.get("handler") : (inner.get("get") ?? inner.get("set"));
        if (fn) add(name, member, fn);
      }
    }
  }
  return members;
}

/**
 * Recursively walk an AST value (node or array), invoking the visitor for each
 * node detected by `typeof value.type === 'string'`. A `WeakSet` guards against
 * circular references. Primitives and null are ignored.
 */
function walkNodes(
  value: unknown,
  visitor: (node: OxcNode) => void,
  visited: WeakSet<object>,
  skippedScopes?: WeakSet<object>,
  isRoot = false,
): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkNodes(item, visitor, visited, skippedScopes, false);
    return;
  }
  if (visited.has(value as object)) return;
  visited.add(value as object);

  if (!isRoot && skippedScopes?.has(value as object)) return;

  const node = value as Record<string, unknown>;
  const nodeType = node.type;
  if (typeof nodeType === "string") {
    visitor(node as unknown as OxcNode);
  }
  for (const key in node) {
    if (key === "parent") continue;
    walkNodes(node[key], visitor, visited, skippedScopes, false);
  }
}

/**
 * Resolve a callee node to a human-readable name.
 * - Identifier -> identifier.name
 * - MemberExpression -> object.name + "." + property.name
 * - other -> null (skip)
 */
function calleeName(callee: OxcNode): string | null {
  if (callee.type === "Identifier" && typeof callee.name === "string") {
    return callee.name;
  }
  if (callee.type === "ThisExpression") return "this";
  // `this.cache!.save()`, `(this.cache).save()` and `(x satisfies T).save()`
  // keep the receiver and its type. `as` and `<T>` casts change the type, so
  // they stay unresolved.
  if (
    callee.type === "TSNonNullExpression" ||
    callee.type === "ParenthesizedExpression" ||
    callee.type === "TSSatisfiesExpression"
  ) {
    const inner = callee.expression as OxcNode | undefined;
    return inner ? calleeName(inner) : null;
  }
  // `s[save]()` calls the method named by `save`'s value, not `save`.
  if (callee.type === "MemberExpression" && callee.computed !== true) {
    const object = callee.object as OxcNode | undefined;
    const property = callee.property as OxcNode | undefined;
    const objectName = object ? calleeName(object) : null;
    if (objectName && property?.type === "Identifier" && typeof property.name === "string") {
      return `${objectName}.${property.name}`;
    }
  }
  return null;
}

function collectPatternBindings(pattern: OxcNode | undefined, bindings: Set<string>): void {
  if (!pattern) return;
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    bindings.add(pattern.name);
    return;
  }
  if (pattern.type === "RestElement") {
    collectPatternBindings(pattern.argument as OxcNode | undefined, bindings);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    collectPatternBindings(pattern.left as OxcNode | undefined, bindings);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements ?? []) {
      collectPatternBindings(element as OxcNode | undefined, bindings);
    }
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties ?? []) {
      if (property.type === "Property") {
        collectPatternBindings(property.value as OxcNode | undefined, bindings);
      } else {
        collectPatternBindings(property as OxcNode, bindings);
      }
    }
  }
}

const FUNCTION_NODE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** `= require("...")` initializer → static specifier, else null. */
function requireCallModule(init: OxcNode | undefined): string | null {
  const callee = init?.callee as OxcNode | undefined;
  const firstArg = init?.arguments?.[0] as OxcNode | undefined;
  return init?.type === "CallExpression" &&
    callee?.type === "Identifier" &&
    callee.name === "require" &&
    firstArg?.type === "Literal" &&
    typeof firstArg.value === "string"
    ? firstArg.value
    : null;
}

/** `Store` from a type annotation naming one class (`Store`, `Store<T>`,
 *  `Store | null`); null for anything else. */
function annotationTypeName(annotation: OxcNode | undefined | null): string | null {
  let type =
    annotation?.type === "TSTypeAnnotation" ? (annotation.typeAnnotation as OxcNode) : null;
  if (type?.type === "TSUnionType") {
    const named = ((type.types ?? []) as OxcNode[]).filter(
      (member) => member.type !== "TSNullKeyword" && member.type !== "TSUndefinedKeyword",
    );
    type = named.length === 1 ? named[0] : null;
  }
  const typeName = type?.type === "TSTypeReference" ? (type.typeName as OxcNode) : null;
  return typeName?.type === "Identifier" && typeof typeName.name === "string"
    ? typeName.name
    : null;
}

/** `Store` from `new Store(...)`; null for anything else. */
function constructedTypeName(init: OxcNode | undefined | null): string | null {
  const callee = init?.type === "NewExpression" ? (init.callee as OxcNode) : null;
  if (callee?.type === "Identifier" && typeof callee.name === "string") return callee.name;
  // Angular `inject(CartService)` returns a CartService.
  if (
    init?.type === "CallExpression" &&
    (init.callee as OxcNode | undefined)?.type === "Identifier" &&
    (init.callee as OxcNode).name === "inject"
  ) {
    const token = (init.arguments ?? [])[0] as OxcNode | undefined;
    if (token?.type === "Identifier" && typeof token.name === "string") return token.name;
  }
  return null;
}

/** Record a binding's static type; a second binding of the name makes it unknown. */
function noteType(types: Map<string, string | null>, name: string, type: string | null): void {
  types.set(name, types.has(name) && types.get(name) !== type ? null : type);
}

/** The binding a parameter declares (`p: T`, `p: T = x`, `private p: T`). */
function parameterBinding(parameter: OxcNode): { name: string; type: string | null } | null {
  let node =
    parameter.type === "TSParameterProperty" ? (parameter.parameter as OxcNode) : parameter;
  if (node?.type === "AssignmentPattern") node = node.left as OxcNode;
  return node?.type === "Identifier" && typeof node.name === "string"
    ? { name: node.name, type: annotationTypeName(node.typeAnnotation as OxcNode | undefined) }
    : null;
}

/** `this.x` member expressions a store writes to: the left side or, for a
 *  destructuring store, every `this.x` inside the pattern. */
function storedThisFields(
  left: OxcNode | undefined,
  found: (name: string, direct: boolean) => void,
) {
  const property = left?.property as OxcNode | undefined;
  if (
    left?.type === "MemberExpression" &&
    !left.computed &&
    (left.object as OxcNode | undefined)?.type === "ThisExpression" &&
    property?.type === "Identifier"
  ) {
    found(property.name, true);
  } else if (left?.type === "ArrayPattern" || left?.type === "ObjectPattern") {
    walkNodes(
      left,
      (inner) => {
        const innerProperty = inner.property as OxcNode | undefined;
        if (
          inner.type === "MemberExpression" &&
          (inner.object as OxcNode | undefined)?.type === "ThisExpression" &&
          innerProperty?.type === "Identifier"
        ) {
          found(innerProperty.name, false);
        }
      },
      new WeakSet<object>(),
    );
  }
}

interface ClassFields {
  /** Types from declarations: an annotation or a constructor parameter property (null: unknown). */
  declared: Map<string, string | null>;
  /** Types of the values stored by initializers and `this.x = …` (null: not `new T()`). */
  stored: Map<string, string | null>;
}

/** A class's declared field types and its field initializers, from its members only. */
function classFields(classNode: OxcNode): ClassFields {
  const declared = new Map<string, string | null>();
  const stored = new Map<string, string | null>();
  for (const member of ((classNode.body as OxcNode | undefined)?.body ?? []) as OxcNode[]) {
    const key = member.key as OxcNode | undefined;
    if (member.static === true || member.computed || key?.type !== "Identifier") continue;
    if (member.type === "PropertyDefinition") {
      const value = member.value as OxcNode | undefined;
      if (member.typeAnnotation) {
        noteType(declared, key.name, annotationTypeName(member.typeAnnotation as OxcNode));
      } else if (value) {
        noteType(stored, key.name, constructedTypeName(value));
      }
    } else if (member.type === "MethodDefinition") {
      if (member.kind === "constructor") {
        for (const parameter of ((member.value as OxcNode | undefined)?.params ??
          []) as OxcNode[]) {
          if (parameter.type !== "TSParameterProperty") continue;
          const binding = parameterBinding(parameter);
          if (binding) noteType(declared, binding.name, binding.type);
        }
      } else {
        // An accessor or method of that name: not a plain field.
        noteType(declared, key.name, null);
      }
    }
  }
  return { declared, stored };
}

/** Names hoisted to a function's whole body: params, a named
 *  FunctionExpression's self-name, and every `var` declarator in the subtree
 *  (stopping at nested function boundaries — their `var`s are theirs). */
function collectFunctionScopeNames(
  fnNode: OxcNode,
  visited: WeakSet<object>,
  types?: Map<string, string | null>,
): Set<string> {
  const names = new Set<string>();
  collectPatternBindings(fnNode.id as OxcNode | undefined, names);
  for (const parameter of fnNode.params ?? []) {
    collectPatternBindings(parameter as OxcNode, names);
    if (types) {
      const binding = parameterBinding(parameter as OxcNode);
      if (binding) {
        names.add(binding.name);
        noteType(types, binding.name, binding.type);
      }
    }
  }
  const collectVars = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) collectVars(item);
      return;
    }
    if (visited.has(value as object)) return;
    visited.add(value as object);
    const node = value as OxcNode;
    if (FUNCTION_NODE_TYPES.has(node.type)) return; // nested function boundary
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      for (const decl of (node.declarations ?? []) as OxcNode[]) {
        // `var x = require(...)` is a module binding only when `require` is unbound.
        if (!names.has("require") && requireCallModule(decl.init as OxcNode | undefined) !== null) {
          continue;
        }
        collectPatternBindings(decl.id as OxcNode | undefined, names);
        // A `var` can be redeclared anywhere in the function: never typed.
        if (types && (decl.id as OxcNode | undefined)?.type === "Identifier") {
          noteType(types, (decl.id as OxcNode).name, null);
        }
      }
    }
    for (const key in node) {
      if (key === "parent") continue;
      collectVars(node[key]);
    }
  };
  collectVars(fnNode.body);
  return names;
}

interface ScopeFrame {
  /** Names visible inside this frame's subtree. */
  names: Set<string>;
  /** Static types of bindings in `names` when the declaration shows one (null: unknown). */
  types?: Map<string, string | null>;
  /** The node that opened the frame — its [start,end] range is the scope's
   *  visibility region for function-local require bindings. */
  node: OxcNode;
  /** Optional visibility override for require-binding ranges — e.g. a
   *  switch's case-scope starts at its first case, after the discriminant. */
  scopeStart?: number;
  scopeEnd?: number;
}

interface ScopedRequireBinding {
  local: string;
  module: string;
  imported: string;
  scopeStart: number;
  scopeEnd: number;
}

interface ScopedWalkState {
  scopes: ScopeFrame[];
  /** Stack of indexes into `scopes` that are function frames — `var` targets
   *  the innermost one. */
  fnScopeStack: number[];
  skippedScopes: WeakSet<object>;
  visited: WeakSet<object>;
  /** VariableDeclaration nodes already collected by an enclosing scope
   *  opener — the generic visit must not re-collect them. */
  collectedDecls: WeakSet<object>;
  rootNode: OxcNode;
  requireBindings: ScopedRequireBinding[];
  requirePaths: string[];
  /** TypeScript source: an unannotated `let x = new T()` keeps type T. */
  typed: boolean;
}

/** Collect declaration names owned by a VariableDeclaration into the right
 *  scope — `var` hoists to the innermost function scope, `let`/`const` stay
 *  in the current block frame. `= require("...")` declarators produce scoped
 *  module bindings instead of shadow names when `require` is unbound. */
function collectDeclaratorNames(
  node: OxcNode,
  blockScope: ScopeFrame,
  state: ScopedWalkState,
): void {
  if (state.collectedDecls.has(node)) return;
  state.collectedDecls.add(node);
  const target =
    node.kind === "var"
      ? state.scopes[state.fnScopeStack[state.fnScopeStack.length - 1]]
      : blockScope;
  for (const decl of (node.declarations ?? []) as OxcNode[]) {
    const requireShadowed = state.scopes.some((scope) => scope.names.has("require"));
    const module = requireShadowed ? null : requireCallModule(decl.init as OxcNode | undefined);
    if (module !== null) {
      state.requirePaths.push(module);
      // The binding's visibility matches the declaration's scope: `var`
      // require bindings are visible across the whole function, `let`/`const`
      // only inside their block.
      const id = decl.id as OxcNode | undefined;
      const addBinding = (local: string, imported: string) =>
        state.requireBindings.push({
          local,
          module,
          imported,
          scopeStart: target.scopeStart ?? target.node.start,
          scopeEnd: target.scopeEnd ?? target.node.end,
        });
      if (id?.type === "Identifier" && typeof id.name === "string") {
        addBinding(id.name, "*");
      } else if (id?.type === "ObjectPattern") {
        for (const prop of (id.properties ?? []) as OxcNode[]) {
          const key = prop.key as OxcNode | undefined;
          const value = prop.value as OxcNode | undefined;
          const keyName =
            key?.type === "Identifier"
              ? key.name
              : key?.type === "Literal" && typeof key.value === "string"
                ? key.value
                : null;
          if (prop.type === "Property" && keyName && value?.type === "Identifier") {
            addBinding(value.name, keyName);
          }
        }
      }
      continue;
    }
    collectPatternBindings(decl.id as OxcNode | undefined, target.names);
    const id = decl.id as OxcNode | undefined;
    if (id?.type === "Identifier" && typeof id.name === "string") {
      target.types ??= new Map();
      const annotation = id.typeAnnotation as OxcNode | undefined;
      noteType(
        target.types,
        id.name,
        annotation
          ? annotationTypeName(annotation)
          : node.kind === "const" || (node.kind === "let" && state.typed)
            ? constructedTypeName(decl.init as OxcNode | undefined)
            : null,
      );
    }
  }
}

/** Eagerly collect the declarations a block owns — block-scoped bindings
 *  cover their whole block (TDZ), so a `let`/`const`/function/class declared
 *  later in the same block still shadows earlier call sites. */
function collectBlockScopeNames(
  statements: OxcNode[],
  frame: ScopeFrame,
  state: ScopedWalkState,
): void {
  for (const stmt of statements) {
    if (stmt.type === "VariableDeclaration") {
      collectDeclaratorNames(stmt, frame, state);
    } else if (
      (stmt.type === "FunctionDeclaration" ||
        stmt.type === "ClassDeclaration" ||
        stmt.type === "TSEnumDeclaration") &&
      stmt.id?.type === "Identifier"
    ) {
      frame.names.add(stmt.id.name);
    }
  }
}

/**
 * Walk each symbol's AST subtree and collect call expressions, attributing
 * calls to the owning symbol. Scope tracking is lexical: a call is marked
 * `shadowedLocal` only when its callee root is bound by a scope that actually
 * encloses the call site — a `const` in a sibling block does not suppress a
 * valid import resolution. Calls nested inside a nested callable declaration
 * are skipped so they attribute to the inner function instead.
 */
/**
 * Caller name for calls made outside every function, method and class body:
 * module top-level code, test callbacks (`it("…", () => …)`), and object
 * literals passed to calls (`register({ perform: () => … })`). The graph
 * attributes these to the file node.
 */
export const MODULE_CALLER = "";

function extractCalls(
  symbolAsts: SymbolAst[],
  program?: OxcNode,
  typed = false,
): {
  callExpressions: Array<{
    callerName: string;
    calleeName: string;
    start: number;
    shadowedLocal?: boolean;
    receiverType?: string;
  }>;
  calledIdentifiers: Set<string>;
  scopedRequireBindings: ScopedRequireBinding[];
  scopedRequirePaths: string[];
} {
  const callExpressions: Array<{
    callerName: string;
    calleeName: string;
    start: number;
    shadowedLocal?: boolean;
    receiverType?: string;
  }> = [];
  const calledIdentifiers = new Set<string>();
  const scopedRequireBindings: ScopedRequireBinding[] = [];
  const scopedRequirePaths: string[] = [];
  const staticSymbolNames = new Set(
    symbolAsts.map(({ symbol }) => symbol.name).filter((name) => name.includes(".static.")),
  );
  const classNames = new Set(
    symbolAsts
      .filter(({ symbol }) => symbol.symbolType === "class")
      .map(({ symbol }) => symbol.name),
  );
  // Field types per class, computed on the first `this.x.m()` call.
  const classNodes = new Map(
    symbolAsts
      .filter(({ symbol }) => symbol.symbolType === "class")
      .map(({ symbol, node }) => [symbol.name, node]),
  );
  const fieldsByClass = new Map<string, ClassFields>();
  const fieldsOf = (className: string): ClassFields | undefined => {
    let fields = fieldsByClass.get(className);
    const classNode = classNodes.get(className);
    if (!fields && classNode) {
      fields = classFields(classNode);
      fieldsByClass.set(className, fields);
    }
    return fields;
  };
  // `this.x.m()` calls whose field has no declared type: typed once every
  // `this.x = …` of the class has been seen.
  const pendingFieldCalls: Array<{
    call: { receiverType?: string };
    className: string;
    field: string;
    reject: (type: string) => boolean;
  }> = [];

  // Calls outside every symbol body belong to the module, and calls in a class
  // body outside its methods (field initializers, static blocks) to the class.
  const owners: SymbolAst[] = program
    ? [
        ...symbolAsts,
        {
          symbol: {
            name: MODULE_CALLER,
            symbolType: "module",
            type: "module",
            exported: false,
            startLine: 1,
            endLine: 1,
          },
          node: program,
        },
      ]
    : symbolAsts;
  // Every symbol's node, built once: a walk from one symbol stops at the others (the walk's own
  // root is let through below). Building a set per symbol made this quadratic in symbol count.
  const skippedScopes = new WeakSet<object>(symbolAsts.map((entry) => entry.node));
  for (const { symbol, node, capturesClassThis } of owners) {
    // Only function-like symbols, classes and the module can contain calls.
    if (
      symbol.symbolType !== "function" &&
      symbol.symbolType !== "method" &&
      symbol.symbolType !== "class" &&
      symbol.symbolType !== "module"
    )
      continue;
    const state: ScopedWalkState = {
      scopes: [],
      fnScopeStack: [],
      skippedScopes,
      visited: new WeakSet<object>(),
      collectedDecls: new WeakSet<object>(),
      rootNode: node,
      // Top-level requires are module bindings already (extractModuleBindings).
      requireBindings: symbol.symbolType === "module" ? [] : scopedRequireBindings,
      requirePaths: symbol.symbolType === "module" ? [] : scopedRequirePaths,
      typed,
    };
    // The symbol's own function scope: params, self-name, hoisted `var`s.
    const rootTypes = new Map<string, string | null>();
    const rootFrame: ScopeFrame = {
      names: collectFunctionScopeNames(node, new WeakSet<object>([node]), rootTypes),
      types: rootTypes,
      node,
    };
    state.scopes.push(rootFrame);
    state.fnScopeStack.push(0);

    const inScope = (name: string): boolean => state.scopes.some((s) => s.names.has(name));
    /** The static type of the innermost binding of `name`, when its declaration shows one. */
    const localType = (name: string): string | null => {
      for (let index = state.scopes.length - 1; index >= 0; index--) {
        const frame = state.scopes[index];
        if (frame.names.has(name)) return frame.types?.get(name) ?? null;
      }
      return null;
    };
    /** A type parameter of the symbol or its class: never a class name. */
    const isTypeParam = (name: string): boolean => {
      const ownerClass = classNodes.get(
        symbol.symbolType === "class" ? symbol.name : symbol.name.split(".")[0],
      );
      return [
        ...((node.typeParameters?.params ?? []) as OxcNode[]),
        ...((ownerClass?.typeParameters?.params ?? []) as OxcNode[]),
      ].some((param) => (param.name as OxcNode | undefined)?.name === name);
    };

    const instanceThis =
      (symbol.symbolType === "method" ||
        symbol.symbolType === "class" ||
        capturesClassThis === true) &&
      !symbol.name.includes(".static.");
    const ownerClassName =
      symbol.symbolType === "class"
        ? symbol.name
        : symbol.name.includes(".")
          ? symbol.name.split(".")[0]
          : null;
    // Plain functions and nested classes bind another `this`; class methods
    // walked inline (computed or private keys) keep the class's.
    let otherThisDepth = 0;
    const classMethodBodies = new WeakSet<object>();

    const visit = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (state.visited.has(value as object)) return;
      state.visited.add(value as object);
      if (value !== node && skippedScopes.has(value as object)) return; // nested symbol
      const current = value as OxcNode;

      if (current.type === "MethodDefinition" && current.static !== true && current.value) {
        classMethodBodies.add(current.value as object);
      }
      if (
        current.type === "AssignmentExpression" &&
        instanceThis &&
        ownerClassName &&
        otherThisDepth === 0
      ) {
        const stored = fieldsOf(ownerClassName)?.stored;
        if (stored) {
          storedThisFields(current.left as OxcNode | undefined, (field, direct) =>
            noteType(
              stored,
              field,
              direct && current.operator === "="
                ? constructedTypeName(current.right as OxcNode)
                : null,
            ),
          );
        }
      }

      // A nested class binds another `this`.
      if (
        current !== node &&
        (current.type === "ClassExpression" || current.type === "ClassDeclaration")
      ) {
        otherThisDepth++;
        for (const key in current) {
          if (key === "parent") continue;
          visit(current[key]);
        }
        otherThisDepth--;
        return;
      }

      // Nested (non-symbol) functions open their own scope.
      if (current !== node && FUNCTION_NODE_TYPES.has(current.type)) {
        const otherThis =
          current.type !== "ArrowFunctionExpression" && !classMethodBodies.has(current);
        if (otherThis) otherThisDepth++;
        const types = new Map<string, string | null>();
        const frame: ScopeFrame = {
          names: collectFunctionScopeNames(current, new WeakSet<object>(), types),
          types,
          node: current,
        };
        state.scopes.push(frame);
        state.fnScopeStack.push(state.scopes.length - 1);
        for (const key in current) {
          if (key === "parent") continue;
          visit(current[key]);
        }
        state.fnScopeStack.pop();
        state.scopes.pop();
        if (otherThis) otherThisDepth--;
        return;
      }

      if (current.type === "BlockStatement" || current.type === "StaticBlock") {
        const frame: ScopeFrame = { names: new Set(), node: current };
        state.scopes.push(frame);
        collectBlockScopeNames((current.body ?? []) as OxcNode[], frame, state);
        for (const key in current) {
          if (key === "parent") continue;
          visit(current[key]);
        }
        state.scopes.pop();
        return;
      }

      if (current.type === "SwitchStatement") {
        // The discriminant is evaluated in the enclosing scope — case-block
        // declarations must not shadow it, and require bindings inside cases
        // must not cover the discriminant's position either.
        visit(current.discriminant);
        const firstCase = (current.cases ?? [])[0] as OxcNode | undefined;
        const frame: ScopeFrame = {
          names: new Set(),
          node: current,
          scopeStart: firstCase?.start ?? current.end,
          scopeEnd: current.end,
        };
        state.scopes.push(frame);
        const statements = ((current.cases ?? []) as OxcNode[]).flatMap(
          (c) => (c.consequent ?? []) as OxcNode[],
        );
        collectBlockScopeNames(statements, frame, state);
        for (const caze of (current.cases ?? []) as OxcNode[]) {
          visit(caze);
        }
        state.scopes.pop();
        return;
      }

      if (
        current.type === "ForStatement" ||
        current.type === "ForInStatement" ||
        current.type === "ForOfStatement"
      ) {
        const frame: ScopeFrame = { names: new Set(), node: current };
        state.scopes.push(frame);
        const decl = (current.type === "ForStatement" ? current.init : current.left) as
          | OxcNode
          | undefined;
        if (decl?.type === "VariableDeclaration") collectDeclaratorNames(decl, frame, state);
        for (const key in current) {
          if (key === "parent") continue;
          visit(current[key]);
        }
        state.scopes.pop();
        return;
      }

      if (current.type === "CatchClause") {
        const frame: ScopeFrame = { names: new Set(), node: current };
        state.scopes.push(frame);
        collectPatternBindings(current.param as OxcNode | undefined, frame.names);
        for (const key in current) {
          if (key === "parent") continue;
          visit(current[key]);
        }
        state.scopes.pop();
        return;
      }

      if (current.type === "VariableDeclaration") {
        // Stragglers not collected by a block/for opener (e.g. `label: let x`).
        const top = state.scopes[state.scopes.length - 1];
        collectDeclaratorNames(current, top, state);
      }

      if (current.type === "CallExpression") {
        const rawName = calleeName(current.callee as OxcNode);
        const className =
          symbol.symbolType === "class"
            ? symbol.name
            : symbol.name.includes(".")
              ? symbol.name.split(".")[0]
              : null;
        let name = rawName;
        // `this.field.m()` / `local.m()`: the receiver's class when its declaration shows it.
        let receiverType: string | null = null;
        let pendingField: string | null = null;
        const parts = rawName?.includes(".") ? rawName.split(".") : [];
        if (
          parts.length === 3 &&
          parts[0] === "this" &&
          instanceThis &&
          otherThisDepth === 0 &&
          ownerClassName
        ) {
          const declared = fieldsOf(ownerClassName)?.declared;
          if (declared?.has(parts[1])) receiverType = declared.get(parts[1]) ?? null;
          else if (declared) pendingField = parts[1];
        } else if (parts.length === 2 && parts[0] !== "this") {
          receiverType = localType(parts[0]);
        }
        if (receiverType && (inScope(receiverType) || isTypeParam(receiverType))) {
          receiverType = null;
        }
        if (
          rawName?.startsWith("this.") &&
          (symbol.symbolType === "method" ||
            symbol.symbolType === "class" ||
            capturesClassThis === true) &&
          className
        ) {
          const memberName = rawName.slice("this.".length);
          name = symbol.name.includes(".static.")
            ? `${className}.static.${memberName}`
            : `${className}.${memberName}`;
        } else if (rawName && rawName.includes(".")) {
          const [receiver, ...memberParts] = rawName.split(".");
          const staticName = `${receiver}.static.${memberParts.join(".")}`;
          if (classNames.has(receiver) && !inScope(receiver) && staticSymbolNames.has(staticName)) {
            name = staticName;
          }
        }
        if (name) {
          const rootName = name.split(".")[0];
          const call = {
            callerName: symbol.name,
            calleeName: name,
            start: current.start,
            ...(inScope(rootName) ? { shadowedLocal: true } : {}),
            ...(receiverType ? { receiverType } : {}),
          };
          callExpressions.push(call);
          calledIdentifiers.add(name);
          if (pendingField) {
            // Names in scope now: a local class name shadows the field's type.
            const scopes = state.scopes.map((frame) => frame.names);
            pendingFieldCalls.push({
              call,
              className: ownerClassName!,
              field: pendingField,
              reject: (type) => scopes.some((names) => names.has(type)) || isTypeParam(type),
            });
          }
        }
      }

      // `new Foo()` / `new ns.Foo()` calls Foo's constructor: link it like a
      // call so a class lists where it is constructed.
      if (current.type === "NewExpression") {
        const callee = current.callee as OxcNode | undefined;
        const name =
          callee?.type === "Identifier" ||
          (callee?.type === "MemberExpression" &&
            !callee.computed &&
            (callee.object as OxcNode | undefined)?.type === "Identifier")
            ? calleeName(callee)
            : null;
        if (name) {
          callExpressions.push({
            callerName: symbol.name,
            calleeName: name,
            start: current.start,
            ...(inScope(name.split(".")[0]) ? { shadowedLocal: true } : {}),
          });
          calledIdentifiers.add(name);
        }
      }

      // `<Button />` / `<Form.Field>` renders a component: link it like a call
      // so a component lists where it is used. Lower-case tags are elements.
      if (current.type === "JSXOpeningElement") {
        const name = jsxComponentName(current.name as OxcNode | undefined);
        if (name) {
          callExpressions.push({
            callerName: symbol.name,
            calleeName: name,
            start: current.start,
            ...(inScope(name.split(".")[0]) ? { shadowedLocal: true } : {}),
          });
          calledIdentifiers.add(name);
        }
      }

      for (const key in current) {
        if (key === "parent") continue;
        visit(current[key]);
      }
    };

    visit(node);
  }

  for (const pending of pendingFieldCalls) {
    const type = fieldsByClass.get(pending.className)?.stored.get(pending.field);
    if (type && !pending.reject(type)) pending.call.receiverType = type;
  }

  return { callExpressions, calledIdentifiers, scopedRequireBindings, scopedRequirePaths };
}

/**
 * Discover nested callable declarations (FunctionDeclaration, named
 * FunctionExpression) within each function/method symbol's subtree and return
 * them as additional SymbolAst entries. This ensures calls inside a nested
 * function are attributed to the nested symbol, not the outer one. These
 * nested callables are also included in the public `definedSymbols` list so
 * they appear as first-class graph symbols.
 */
function discoverNestedCallables(topLevel: SymbolAst[], source: string): SymbolAst[] {
  type NestedCandidate = { name: string; node: OxcNode; capturesClassThis?: boolean };
  const candidates: NestedCandidate[] = [];
  const registeredBodyNodes = new Set<OxcNode>();

  function registerCandidate(name: string, bodyNode: OxcNode): void {
    if (registeredBodyNodes.has(bodyNode)) return;
    registeredBodyNodes.add(bodyNode);
    candidates.push({ name, node: bodyNode });
  }

  for (const { symbol, node } of topLevel) {
    if (symbol.symbolType !== "function" && symbol.symbolType !== "method") continue;
    walkNodes(
      node,
      (current: OxcNode) => {
        if (current === node) return;
        if (current.type === "FunctionDeclaration" && current.id?.type === "Identifier") {
          registerCandidate(current.id.name, current);
        }
        if (current.type === "FunctionExpression" && current.id?.type === "Identifier") {
          registerCandidate(current.id.name, current);
        }
        if (
          current.type === "VariableDeclarator" &&
          current.id?.type === "Identifier" &&
          (current.init?.type === "ArrowFunctionExpression" ||
            current.init?.type === "FunctionExpression")
        ) {
          registerCandidate(current.id.name, current.init);
        }
      },
      new WeakSet<object>(),
    );
  }

  const qualifiedNames = new Map<OxcNode, string>();
  const candidateByNode = new Map<OxcNode, NestedCandidate>(
    candidates.map((candidate) => [candidate.node, candidate]),
  );
  const containers = [
    ...topLevel,
    ...candidates.map((item) => ({ symbol: { name: item.name }, node: item.node })),
  ].sort((left, right) => left.node.start - right.node.start || right.node.end - left.node.end);
  const containingSymbol = (
    candidate: NestedCandidate,
  ): (typeof containers)[number] | undefined => {
    let closest: (typeof containers)[number] | undefined;
    for (const container of containers) {
      if (
        container.node === candidate.node ||
        container.node.start > candidate.node.start ||
        container.node.end < candidate.node.end ||
        (closest &&
          container.node.end - container.node.start >= closest.node.end - closest.node.start)
      ) {
        continue;
      }
      closest = container;
    }
    return closest;
  };
  const parents = new Map<OxcNode, SymbolAst | { symbol: { name: string }; node: OxcNode }>();
  for (const candidate of candidates) {
    const closest = containingSymbol(candidate);
    if (closest) parents.set(candidate.node, closest);
  }

  const capturesClassThis = (candidate: (typeof candidates)[number]): boolean => {
    if (candidate.capturesClassThis !== undefined) return candidate.capturesClassThis;
    if (candidate.node.type !== "ArrowFunctionExpression") return false;
    const parent = parents.get(candidate.node);
    if (!parent) return false;
    const parentCandidate = candidateByNode.get(parent.node);
    const inherited = parentCandidate
      ? capturesClassThis(parentCandidate)
      : "symbolType" in parent.symbol && parent.symbol.symbolType === "method";
    candidate.capturesClassThis = inherited;
    return inherited;
  };
  for (const candidate of candidates) {
    candidate.capturesClassThis = capturesClassThis(candidate);
  }

  const qualify = (candidate: NestedCandidate): string => {
    const cached = qualifiedNames.get(candidate.node);
    if (cached) return cached;
    const parent = parents.get(candidate.node);
    if (!parent) return candidate.name;
    const parentCandidate = candidateByNode.get(parent.node);
    const parentName = parentCandidate ? qualify(parentCandidate) : parent.symbol.name;
    const qualified = `${parentName}.${candidate.name}`;
    qualifiedNames.set(candidate.node, qualified);
    return qualified;
  };

  return candidates.map((candidate) => {
    const qualifiedName = qualify(candidate);
    const bodyNode = candidate.node;
    const startLine = lineAt(source, bodyNode.start);
    const endLine = lineAt(source, bodyNode.end);
    return {
      symbol: {
        name: qualifiedName,
        symbolType: "function",
        type: "function",
        exported: false,
        startLine,
        endLine,
      },
      node: bodyNode,
      capturesClassThis: candidate.capturesClassThis,
    };
  });
}

/**
 * Extract static module bindings (ESM imports/re-exports and CommonJS
 * require/exports) alongside the symbols the exports declare.
 *
 * importBindings: local name -> { module specifier, imported export name }
 *   ("default" for default imports, "*" for namespace imports and plain
 *   `const x = require()` bindings).
 * exportBindings: this file's export table — `local` maps an export name to a
 *   same-file symbol, `reexport` forwards to another module's export, and
 *   `star` is a wildcard re-export expanded at graph build time.
 * extraSymbolAsts: function/class values assigned via `exports.foo = ...`,
 *   `module.exports.foo = ...`, or object-literal `module.exports` — each is a
 *   real local declaration the property name identifies, so it becomes a
 *   first-class exported symbol (and produces a derived `local` export entry
 *   through its `exported` flag downstream).
 * requirePaths: static `require("...")` specifiers — recorded as import paths
 *   like ESM sources. Computed/dynamic requires are ignored.
 */
interface ExtractedBindings {
  importBindings: ImportBinding[];
  exportBindings: ExportBinding[];
  extraSymbolAsts: SymbolAst[];
  requirePaths: string[];
}

function symbolAstFromValue(name: string, value: OxcNode, source: string): SymbolAst | null {
  const symbolType = value.type === "ClassExpression" ? "class" : "function";
  if (
    value.type !== "FunctionExpression" &&
    value.type !== "ArrowFunctionExpression" &&
    value.type !== "ClassExpression"
  ) {
    return null;
  }
  const startLine = lineAt(source, value.start);
  const endLine = lineAt(source, value.end);
  return {
    symbol: {
      name,
      symbolType,
      type: symbolType,
      exported: true,
      startLine,
      endLine,
    },
    node: value,
  };
}

/** Classify the left side of a CommonJS export assignment: Identifier
 *  `exports.name` and `module.exports.name` -> {kind:"member"} with the
 *  property name; bare `module.exports` -> {kind:"self"}; anything else
 *  (computed, different root) -> null. */
function commonjsExportTarget(
  left: OxcNode,
): { kind: "member"; name: string } | { kind: "self" } | null {
  if (left.type !== "MemberExpression" || left.computed === true) return null;
  const object = left.object as OxcNode | undefined;
  const property = left.property as OxcNode | undefined;
  if (object?.type === "Identifier" && object.name === "exports") {
    return property?.type === "Identifier" ? { kind: "member", name: property.name } : null;
  }
  if (object?.type === "Identifier" && object.name === "module") {
    return property?.type === "Identifier" && property.name === "exports" ? { kind: "self" } : null;
  }
  if (
    object?.type === "MemberExpression" &&
    object.computed !== true &&
    (object.object as OxcNode | undefined)?.type === "Identifier" &&
    (object.object as OxcNode).name === "module" &&
    (object.property as OxcNode | undefined)?.type === "Identifier" &&
    (object.property as OxcNode).name === "exports"
  ) {
    return property?.type === "Identifier" ? { kind: "member", name: property.name } : null;
  }
  return null;
}

function extractModuleBindings(
  body: OxcNode[],
  source: string,
  isTypeScript: boolean,
): ExtractedBindings {
  const importBindings: ImportBinding[] = [];
  const exportBindings: ExportBinding[] = [];
  const extraSymbolAsts: SymbolAst[] = [];
  const requirePaths: string[] = [];
  // Type-only state is per specifier: `import { type A, B }` marks A only.
  const typeOnly = (declKind: unknown, specKind: unknown): true | undefined =>
    isTypeScript && (declKind === "type" || specKind === "type") ? true : undefined;

  for (const node of body) {
    if (node.type === "ImportDeclaration") {
      const module = typeof node.source?.value === "string" ? node.source.value : null;
      if (!module) continue;
      for (const spec of (node.specifiers ?? []) as OxcNode[]) {
        const flag = typeOnly(node.importKind, spec.importKind);
        if (spec.type === "ImportDefaultSpecifier" && typeof spec.local?.name === "string") {
          importBindings.push({
            local: spec.local.name,
            module,
            imported: "default",
            ...(flag ? { typeOnly: true } : {}),
          });
        } else if (
          spec.type === "ImportNamespaceSpecifier" &&
          typeof spec.local?.name === "string"
        ) {
          importBindings.push({
            local: spec.local.name,
            module,
            imported: "*",
            ...(flag ? { typeOnly: true } : {}),
          });
        } else if (
          spec.type === "ImportSpecifier" &&
          typeof spec.local?.name === "string" &&
          typeof spec.imported?.name === "string"
        ) {
          importBindings.push({
            local: spec.local.name,
            module,
            imported: spec.imported.name,
            ...(flag ? { typeOnly: true } : {}),
          });
        }
      }
      continue;
    }

    if (node.type === "ExportNamedDeclaration" && !node.declaration) {
      const module = typeof node.source?.value === "string" ? node.source.value : null;
      for (const spec of (node.specifiers ?? []) as OxcNode[]) {
        if (
          spec.type !== "ExportSpecifier" ||
          typeof spec.exported?.name !== "string" ||
          typeof spec.local?.name !== "string"
        ) {
          continue;
        }
        const flag = typeOnly(node.exportKind, spec.exportKind);
        if (module) {
          exportBindings.push({
            name: spec.exported.name,
            kind: "reexport",
            module,
            imported: spec.local.name,
            ...(flag ? { typeOnly: true } : {}),
          });
        } else {
          exportBindings.push({
            name: spec.exported.name,
            kind: "local",
            local: spec.local.name,
            ...(flag ? { typeOnly: true } : {}),
          });
        }
      }
      continue;
    }

    if (node.type === "ExportDefaultDeclaration" && node.declaration) {
      const decl = node.declaration as OxcNode;
      const declName = getNodeId(decl);
      if (declName) {
        const flag =
          isTypeScript &&
          (decl.type === "TSInterfaceDeclaration" || decl.type === "TSTypeAliasDeclaration");
        exportBindings.push({
          name: "default",
          kind: "local",
          local: declName,
          ...(flag ? { typeOnly: true } : {}),
        });
      } else if (decl.type !== "Identifier") {
        // Anonymous declaration — extractSymbols synthesized a "default" symbol.
        exportBindings.push({ name: "default", kind: "local", local: "default" });
      }
      continue;
    }

    if (node.type === "ExportAllDeclaration" && typeof node.source?.value === "string") {
      // `export * as ns from` exports a namespace object, not top-level
      // re-exports — leave it unresolved rather than mis-expanding members.
      if (node.exported) continue;
      exportBindings.push({
        name: "*",
        kind: "star",
        module: node.source.value,
        ...(typeOnly(node.exportKind, undefined) ? { typeOnly: true } : {}),
      });
      continue;
    }

    // CommonJS require bindings: `const x = require("...")` and
    // `const { a, b: c } = require("...")`. Only string-literal specifiers at
    // top level are static; computed requires produce no bindings.
    if (node.type === "VariableDeclaration") {
      for (const decl of (node.declarations ?? []) as OxcNode[]) {
        const module = requireCallModule(decl.init as OxcNode | undefined);
        if (module === null) continue;
        requirePaths.push(module);
        const id = decl.id as OxcNode | undefined;
        if (id?.type === "Identifier" && typeof id.name === "string") {
          importBindings.push({ local: id.name, module, imported: "*" });
        } else if (id?.type === "ObjectPattern") {
          for (const prop of (id.properties ?? []) as OxcNode[]) {
            const key = prop.key as OxcNode | undefined;
            const value = prop.value as OxcNode | undefined;
            const keyName =
              key?.type === "Identifier"
                ? key.name
                : key?.type === "Literal" && typeof key.value === "string"
                  ? key.value
                  : null;
            if (prop.type === "Property" && keyName && value?.type === "Identifier") {
              importBindings.push({ local: value.name, module, imported: keyName });
            }
          }
        }
      }
      continue;
    }

    // CommonJS exports: `exports.foo = X`, `module.exports.foo = X`, and
    // `module.exports = {foo: X}`. A property resolves only when its value
    // maps to exactly one local declaration.
    if (node.type === "ExpressionStatement") {
      const expr = node.expression as OxcNode | undefined;
      // Bare `require("lit")` is a static dependency (no local binding).
      if (expr?.type === "CallExpression") {
        const callee = expr.callee as OxcNode | undefined;
        const firstArg = expr.arguments?.[0] as OxcNode | undefined;
        if (
          callee?.type === "Identifier" &&
          callee.name === "require" &&
          firstArg?.type === "Literal" &&
          typeof firstArg.value === "string"
        ) {
          requirePaths.push(firstArg.value);
        }
        continue;
      }
      if (expr?.type !== "AssignmentExpression" || expr.operator !== "=") continue;
      const left = expr.left as OxcNode | undefined;
      const right = expr.right as OxcNode | undefined;
      if (!left || !right) continue;
      const target = commonjsExportTarget(left);
      if (!target) continue;
      if (target.kind === "member") {
        const valueSymbol = symbolAstFromValue(target.name, right, source);
        if (valueSymbol) {
          extraSymbolAsts.push(valueSymbol);
        } else if (right.type === "Identifier" && typeof right.name === "string") {
          exportBindings.push({ name: target.name, kind: "local", local: right.name });
        }
      } else if (right.type === "ObjectExpression") {
        for (const prop of (right.properties ?? []) as OxcNode[]) {
          if (prop.type !== "Property" || prop.computed === true) continue;
          const key = prop.key as OxcNode | undefined;
          const value = prop.value as OxcNode | undefined;
          if (key?.type !== "Identifier" || !value) continue;
          const valueSymbol = symbolAstFromValue(key.name, value, source);
          if (valueSymbol) {
            extraSymbolAsts.push(valueSymbol);
          } else if (value.type === "Identifier" && typeof value.name === "string") {
            exportBindings.push({ name: key.name, kind: "local", local: value.name });
          }
        }
      }
      continue;
    }
  }

  return { importBindings, exportBindings, extraSymbolAsts, requirePaths };
}

/**
 * Extract local import binding names for call resolution.
 * - ImportDefaultSpecifier  -> .local.name
 * - ImportNamespaceSpecifier -> .local.name
 * - ImportSpecifier          -> .local.name
 */
function extractImports(body: OxcNode[]): string[] {
  const imports: string[] = [];
  for (const node of body) {
    if (node.type === "ImportDeclaration" && node.source?.value) {
      imports.push(node.source.value);
    } else if (node.type === "ExportNamedDeclaration" && node.source?.value) {
      imports.push(node.source.value);
    } else if (node.type === "ExportAllDeclaration" && node.source?.value) {
      imports.push(node.source.value);
    }
  }
  return imports;
}

/**
 * Plain text chunks for a generated file, bounded by character windows of
 * `targetTokens * 4` (the same limit `boundChunks` applies to parsed chunks).
 * Line numbers track the original source so snippets stay addressable.
 */
function makeGeneratedChunks(
  content: string,
  targetTokens: number,
  counter: TokenCounter,
): IndexedChunk[] {
  const maxChars = Math.max(1, targetTokens * 4);
  const chunks: IndexedChunk[] = [];
  let startLine = 1;
  for (let start = 0; start < content.length; start += maxChars) {
    const text = content.slice(start, start + maxChars);
    const endLine = startLine + text.split("\n").length - 1;
    if (text.trim()) {
      chunks.push({
        content: text,
        tokenCount: counter.count(text),
        contentHash: hashContent(text),
        metadata: {
          kind: "code",
          searchText: codeSearchText(text),
          fallback: true,
          startLine,
          endLine,
        },
      });
    }
    startLine = endLine;
  }
  return chunks;
}

/**
 * Chunks top-level code that no symbol covers — `describe`/`it` blocks,
 * exported constants, top-level statements — in 80-line windows, like
 * `makeFallbackChunks`. Top-level `import` declarations are already captured
 * as import edges/bindings, so they are marked covered and never chunked
 * (re-exports stay). Blank lines at either edge of a window are dropped and
 * the chunk's line range shrinks to the first/last kept line; interior
 * whitespace is preserved. Symbol chunks stay first and unchanged; gap chunks
 * follow in source order.
 */
function makeGapChunks(
  symbols: ExtractedSymbol[],
  body: OxcNode[],
  source: string,
  lines: string[],
  language: string,
  counter: TokenCounter,
): IndexedChunk[] {
  const covered = new Uint8Array(lines.length + 1);
  const cover = (startLine: number, endLine: number): void => {
    const start = Math.max(1, startLine);
    const end = Math.min(lines.length, endLine);
    if (start <= end) covered.fill(1, start, end + 1);
  };
  for (const symbol of symbols) cover(symbol.startLine, symbol.endLine);
  for (const node of body) {
    if (node.type !== "ImportDeclaration") continue;
    cover(lineAt(source, node.start), lineAt(source, node.end));
  }
  const chunks: IndexedChunk[] = [];
  for (let line = 1; line <= lines.length; ) {
    if (covered[line]) {
      line++;
      continue;
    }
    let end = line;
    while (end <= lines.length && !covered[end]) end++;
    for (let windowStart = line; windowStart < end; windowStart += 80) {
      let first = windowStart;
      let last = Math.min(windowStart + 80 - 1, end - 1);
      while (first <= last && !(lines[first - 1] ?? "").trim()) first++;
      while (last >= first && !(lines[last - 1] ?? "").trim()) last--;
      if (first > last) continue;
      const content = lines.slice(first - 1, last).join("\n");
      chunks.push({
        content,
        tokenCount: counter.count(content),
        contentHash: hashContent(content),
        metadata: {
          kind: "code",
          searchText: codeSearchText(content),
          language,
          startLine: first,
          endLine: last,
        },
      });
    }
    line = end;
  }
  return chunks;
}

/**
 * Fast TS/JS parser using oxc-parser (Rust-based, 13x faster than babel).
 * Replaces ts-morph for cold-start performance.
 */
export class OxcParser implements CodeParser {
  readonly name = "oxc";

  canParse(_path: string, language: string | null, kind: string): boolean {
    return kind === "code" && language !== null && TS_LANGUAGES.has(language);
  }

  parse(input: ParseInput, language: string | null, _kind: string): ParsedDocument {
    return this.parseScript(input, language);
  }

  /**
   * Parse TS/JS source; `input.relativePath` picks the oxc dialect by its
   * extension. The component parser passes `checkGenerated: false` with a
   * masked copy of a component file: its blanked markup lines keep their
   * length and must not mark the script as minified.
   */
  parseScript(
    input: ParseInput,
    language: string | null,
    options: { checkGenerated?: boolean } = {},
  ): ParsedDocument {
    try {
      return this.parseSource(input, language, options.checkGenerated ?? true);
    } finally {
      clearLineIndex();
    }
  }

  private parseSource(
    input: ParseInput,
    language: string | null,
    checkGenerated: boolean,
  ): ParsedDocument {
    const counter = input.counter ?? exactTokenCounter;
    const oxc = getOxc();
    if (!oxc) {
      // Fallback: simple line-based chunking
      const lines = input.content.split("\n");
      const chunks: IndexedChunk[] = [
        {
          heading: input.relativePath,
          content: input.content,
          tokenCount: counter.count(input.content),
          contentHash: hashContent(input.content),
          metadata: {},
        },
      ];
      return {
        parser: "fallback",
        language,
        kind: "code",
        chunks,
        importPaths: [],
        wikilinks: [],
        definedSymbols: [],
        calledIdentifiers: [],
        callExpressions: [],
      };
    }

    const lines = input.content.split("\n");
    // Generated/minified content has no useful AST symbols; skip the parse.
    if (checkGenerated && lines.some((line) => line.length > MAX_GENERATED_LINE_CHARS)) {
      return {
        parser: "fallback",
        language,
        kind: "code",
        chunks: makeGeneratedChunks(input.content, input.targetTokens, counter),
        importPaths: [],
        wikilinks: [],
        definedSymbols: [],
        calledIdentifiers: [],
        callExpressions: [],
        importBindings: [],
        exportBindings: [],
      };
    }

    const result = oxc.parseSync(input.relativePath, input.content);
    const body = result.program.body as OxcNode[];
    const symbolAsts = extractSymbols(body, input.content);
    const importPaths = extractImports(body);
    const bindings = extractModuleBindings(
      body,
      input.content,
      TS_ONLY_LANGUAGES.has(language ?? ""),
    );
    importPaths.push(...bindings.requirePaths);
    // Declarations exported directly (`export function f`) produce derived
    // `local` export entries from their `exported` flag; specifier re-exports,
    // default exports, and CommonJS identifier mappings are explicit entries.
    // A default-exported declaration only exports "default" — its own name is
    // not a named export.
    for (const ast of [...symbolAsts, ...bindings.extraSymbolAsts]) {
      if (ast.symbol.exported && !ast.defaultExport) {
        bindings.exportBindings.push({
          name: ast.symbol.name,
          kind: "local",
          local: ast.symbol.name,
        });
      }
    }
    // Discover nested callable declarations so calls inside them attribute to
    // the inner symbol, not the outer one. These nested callables are now
    // included in the public definedSymbols list so they appear as first-class
    // graph symbols (nodes + call edges).
    const nestedCallables = discoverNestedCallables(
      [...symbolAsts, ...bindings.extraSymbolAsts],
      input.content,
    );
    const allSymbolAsts = [...symbolAsts, ...bindings.extraSymbolAsts, ...nestedCallables];
    const allSymbols = allSymbolAsts.map((s) => s.symbol);
    const { callExpressions, calledIdentifiers, scopedRequireBindings, scopedRequirePaths } =
      extractCalls(
        allSymbolAsts,
        result.program as unknown as OxcNode,
        TS_ONLY_LANGUAGES.has(language ?? ""),
      );
    // Function-local `const x = require("...")` bindings carry the byte range
    // of their owning scope — call sites match by position, innermost wins.
    for (const binding of scopedRequireBindings) bindings.importBindings.push(binding);
    for (const specifier of scopedRequirePaths) {
      if (!importPaths.includes(specifier)) importPaths.push(specifier);
    }
    // Angular components: their template and style files are file
    // dependencies, and an inline template's calls and tags leave from the
    // class (`addItem()` names `CartComponent.addItem`; `<app-cart>` a
    // selector, resolved when the graph is built).
    const symbolNames = new Set(allSymbols.map((symbol) => symbol.name));
    for (const { symbol, angular } of allSymbolAsts) {
      if (!angular) continue;
      for (const file of angular.files) {
        const specifier = file.startsWith(".") ? file : `./${file}`;
        if (!importPaths.includes(specifier)) importPaths.push(specifier);
      }
      if (!angular.template) continue;
      for (const reference of angularTemplateReferences(angular.template.text)) {
        // `<app-cart>`: a selector. `cart.total()`: a call on a field, typed
        // when the graph is built (`ng:` routes it there). `save()`: a member.
        const calleeName =
          reference.kind === "tag"
            ? `<${reference.name}>`
            : reference.name.includes(".")
              ? `ng:${reference.name}`
              : `${symbol.name}.${reference.name}`;
        if (
          reference.kind === "call" &&
          !reference.name.includes(".") &&
          !symbolNames.has(calleeName)
        ) {
          continue;
        }
        callExpressions.push({
          callerName: symbol.name,
          calleeName,
          start: angular.template.start + reference.start,
        });
        calledIdentifiers.add(calleeName);
      }
    }

    const chunks = createSymbolChunks(allSymbols, lines, language ?? "typescript", counter);
    chunks.push(
      ...makeGapChunks(allSymbols, body, input.content, lines, language ?? "typescript", counter),
    );

    return {
      parser: this.name,
      language,
      kind: "code",
      chunks,
      importPaths,
      wikilinks: [],
      definedSymbols: allSymbols,
      calledIdentifiers: [...calledIdentifiers],
      callExpressions,
      importBindings: bindings.importBindings,
      exportBindings: bindings.exportBindings,
    };
  }
}
