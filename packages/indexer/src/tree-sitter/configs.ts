import type { Node } from "web-tree-sitter";

import {
  addRustMacroCalls,
  blankCSharpDirectives,
  markRustCallShadowing,
  normalizeRustCallName,
} from "../languages";
import type { ContextFrame, LanguageConfig, ImportRule, SymbolArity } from "./parse";
import { typedReceiverCall } from "./receiver-types";

// ── Python ──

const PYTHON_CALL_IGNORES = new Set([
  "if",
  "for",
  "while",
  "with",
  "return",
  "yield",
  "print",
  "len",
  "range",
  "str",
  "int",
  "float",
  "list",
  "dict",
  "set",
  "tuple",
  "bool",
  "isinstance",
  "issubclass",
  "super",
  "self",
  "cls",
  "type",
  "abs",
  "min",
  "max",
  "sum",
  "sorted",
  "enumerate",
  "zip",
  "map",
  "filter",
  "open",
  "input",
  "format",
  "getattr",
  "setattr",
  "hasattr",
  "delattr",
  "property",
  "staticmethod",
  "classmethod",
  "abstractmethod",
]);

function normalizePythonCallName(value: string): string {
  // Python keeps the qualified dotted callee (`pkg.func`, `self.m`) —
  // keepQualifiedCallee records the last segment as the called identifier.
  return value;
}

function extractPythonImports(node: Node): string[] {
  const paths: string[] = [];

  if (node.type === "import_statement") {
    // import foo, bar.baz as b
    for (const child of node.namedChildren) {
      if (child.type === "dotted_name") {
        paths.push(child.text);
      } else if (child.type === "aliased_import") {
        const nameNode = child.childForFieldName("name");
        if (nameNode) paths.push(nameNode.text);
      }
    }
  } else if (node.type === "import_from_statement") {
    // from .foo.bar import baz, qux
    const moduleNode = node.childForFieldName("module_name");
    const modulePath = moduleNode?.text ?? "";
    if (modulePath) paths.push(modulePath);

    // Track imported names for graph edges. Skip the module_name child
    // by comparing position (web-tree-sitter returns new wrapper objects).
    const moduleStart = moduleNode?.startIndex ?? -1;
    const moduleEnd = moduleNode?.endIndex ?? -1;
    // Relative imports: modulePath already ends in dots (`from . import x`
    // gives `.`) — joining with another dot would corrupt the level count.
    const join = (name: string) =>
      modulePath.endsWith(".") ? `${modulePath}${name}` : `${modulePath}.${name}`;
    for (const child of node.namedChildren) {
      if (child.type === "dotted_name") {
        if (child.startIndex === moduleStart && child.endIndex === moduleEnd) continue;
        if (modulePath) paths.push(join(child.text));
      } else if (child.type === "aliased_import") {
        const nameNode = child.childForFieldName("name");
        if (nameNode && modulePath) {
          paths.push(join(nameNode.text));
        }
      } else if (child.type === "wildcard_import") {
        // from foo import * — just track the module
      }
    }
  }

  return paths;
}

export const pythonConfig: LanguageConfig = {
  language: "python",
  symbolRules: [
    {
      nodeType: "function_definition",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: (name) => !name.startsWith("_"),
    },
    {
      nodeType: "class_definition",
      symbolType: "class",
      nameField: "name",
      establishesContext: true,
      isExported: (name) => !name.startsWith("_"),
    },
  ],
  importRules: [
    { nodeType: "import_statement", extract: extractPythonImports },
    { nodeType: "import_from_statement", extract: extractPythonImports },
  ],
  callRule: { nodeType: "call", functionField: "function" },
  callIgnores: PYTHON_CALL_IGNORES,
  normalizeCallName: normalizePythonCallName,
  keepQualifiedCallee: true,
  contextNodeTypes: new Set(["function_definition", "class_definition"]),
  contextNameField: "name",
};

// ── Go ──

const GO_CALL_IGNORES = new Set([
  "if",
  "for",
  "switch",
  "select",
  "case",
  "go",
  "defer",
  "return",
  "make",
  "len",
  "cap",
  "append",
  "copy",
  "delete",
  "panic",
  "recover",
  "new",
  "print",
  "println",
  "close",
  "complex",
  "real",
  "imag",
  "min",
  "max",
  "clear",
  "string",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint",
  "float32",
  "float64",
  "bool",
  "byte",
  "rune",
  "error",
]);

function normalizeGoCallName(value: string): string {
  // Strip generic instantiation (`pkg.F[T]` → `pkg.F`); keep the selector so
  // graph resolution can map the qualifier to an import binding.
  return value.split("[")[0] ?? value;
}

function extractGoImports(node: Node): string[] {
  const paths: string[] = [];
  if (node.type === "import_declaration") {
    // import_declaration > import_spec_list > import_spec (path field)
    // Or single: import_declaration > import_spec
    const specs = node.descendantsOfType("import_spec");
    for (const spec of specs) {
      const pathNode = spec.childForFieldName("path");
      if (pathNode) {
        const text = pathNode.text.replace(/^"|"$/g, "");
        if (text) paths.push(text);
      }
    }
    // Handle single import without import_spec (e.g. import "fmt")
    if (specs.length === 0) {
      const literals = node.descendantsOfType("interpreted_string_literal");
      for (const lit of literals) {
        const text = lit.text.replace(/^"|"$/g, "");
        if (text) paths.push(text);
      }
    }
  }
  return paths;
}

/** All identifiers declared by a const/var spec. `identifier_list` is a
 *  hidden grammar rule, so `name` maps to flat identifier children. */
function goSpecNames(node: Node): string[] {
  return node
    .childrenForFieldName("name")
    .filter((child) => child.type === "identifier")
    .map((child) => child.text)
    .filter((text) => text !== "_");
}

export const goConfig: LanguageConfig = {
  language: "go",
  symbolRules: [
    {
      nodeType: "function_declaration",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
    {
      nodeType: "method_declaration",
      symbolType: "function",
      nameField: "name",
      receiverField: "receiver",
      normalizeReceiver: (text) => text.replace(/^\(+|\)+$/g, "").trim(),
      establishesContext: true,
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
    {
      nodeType: "type_spec",
      symbolType: "type",
      nameField: "name",
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
    {
      nodeType: "const_spec",
      symbolType: "const",
      extractNames: goSpecNames,
      topLevelOnly: true,
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
    {
      nodeType: "var_spec",
      symbolType: "var",
      extractNames: goSpecNames,
      topLevelOnly: true,
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
  ],
  importRules: [{ nodeType: "import_declaration", extract: extractGoImports }],
  callRule: {
    nodeType: "call_expression",
    functionField: "function",
    // Bare generic instantiation (`Map[int](x)`) parses as
    // type_conversion_expression, not call_expression.
    typeConversion: {
      nodeType: "type_conversion_expression",
      typeField: "type",
      requiredTypeKind: "generic_type",
    },
  },
  callIgnores: GO_CALL_IGNORES,
  normalizeCallName: normalizeGoCallName,
  contextNodeTypes: new Set(["function_declaration", "method_declaration"]),
  contextNameField: "name",
};

// ── Rust ──

const RUST_CALL_IGNORES = new Set([
  "if",
  "while",
  "for",
  "loop",
  "match",
  "return",
  "let",
  "as",
  "in",
  "println",
  "print",
  "eprintln",
  "eprint",
  "format",
  "vec",
  "Box",
  "Some",
  "None",
  "Ok",
  "Err",
  "String",
  "str",
  "Vec",
  "Option",
  "Result",
  "self",
  "Self",
  "true",
  "false",
]);

function extractRustImports(node: Node): string[] {
  const paths: string[] = [];
  if (node.type === "use_declaration") {
    // The argument field contains the use tree
    const argNode = node.childForFieldName("argument");
    const target = argNode ?? node;
    // Extract the full path text, strip trailing semicolons
    const text = target.text.replace(/;$/, "").trim();
    if (text) paths.push(text);
  }
  return paths;
}

export const rustConfig: LanguageConfig = {
  language: "rust",
  symbolRules: [
    {
      nodeType: "function_item",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => {
        // Check if any ancestor is an impl/trait block, or if pub keyword present
        // tree-sitter doesn't expose modifiers directly; check text for pub prefix
        const text = node.text.slice(0, 20);
        return text.includes("pub ");
      },
    },
    {
      nodeType: "struct_item",
      symbolType: "struct",
      nameField: "name",
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
    {
      nodeType: "enum_item",
      symbolType: "enum",
      nameField: "name",
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
    {
      nodeType: "trait_item",
      symbolType: "trait",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
    {
      nodeType: "impl_item",
      symbolType: "impl",
      nameField: "type",
      extractName: (node) => {
        const traitNode = node.childForFieldName("trait");
        const typeNode = node.childForFieldName("type");
        const typeName = typeNode?.text ?? "";
        if (traitNode) {
          return `impl ${traitNode.text} for ${typeName}`;
        }
        return typeName ? `impl ${typeName}` : null;
      },
      extractContextName: (node, _contextStack) => {
        // Use the type name for nesting (Circle::draw, not impl Circle::draw)
        return node.childForFieldName("type")?.text ?? null;
      },
      establishesContext: true,
      isExported: () => false,
    },
    {
      nodeType: "type_item",
      symbolType: "type",
      nameField: "name",
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
    {
      nodeType: "const_item",
      symbolType: "const",
      nameField: "name",
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
    {
      nodeType: "static_item",
      symbolType: "const",
      nameField: "name",
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
    {
      nodeType: "mod_item",
      symbolType: "module",
      nameField: "name",
      isExported: (_name, node) => node.text.slice(0, 20).includes("pub "),
    },
  ],
  importRules: [{ nodeType: "use_declaration", extract: extractRustImports }],
  callRule: { nodeType: "call_expression", functionField: "function" },
  callIgnores: RUST_CALL_IGNORES,
  normalizeCallName: normalizeRustCallName,
  keepQualifiedCallee: true,
  markCallShadowing: (content, symbols, calls) => {
    addRustMacroCalls(content, symbols, calls);
    markRustCallShadowing(content, symbols, calls);
  },
  contextNodeTypes: new Set(["function_item", "trait_item", "impl_item"]),
  contextNameField: "name",
};

// ── Ruby ──

const RUBY_CALL_IGNORES = new Set([
  "if",
  "unless",
  "while",
  "until",
  "for",
  "return",
  "yield",
  "break",
  "next",
  "redo",
  "retry",
  "puts",
  "pp",
  "p",
  "print",
  "raise",
  "require",
  "require_relative",
  "load",
  "autoload",
  "attr_accessor",
  "attr_reader",
  "attr_writer",
  "include",
  "extend",
  "define_method",
  "lambda",
  "proc",
  "send",
  "public_send",
  "method_missing",
  "eval",
  "const_get",
  "respond_to",
  "respond_to?",
  "super",
  "self",
  "nil",
  "true",
  "false",
  "new",
  "Array",
  "Hash",
  "String",
  "Integer",
  "Float",
  "Symbol",
]);

function normalizeRubyCallName(value: string): string {
  const parts = value.split(/[.::]/).filter(Boolean);
  return parts[parts.length - 1] ?? value;
}

function extractRubyImports(node: Node): string[] {
  const paths: string[] = [];
  // Only require_relative calls produce import edges.
  // require (gem), load, autoload do not resolve to local files.
  if (node.type === "call") {
    const methodNode = node.childForFieldName("method");
    if (methodNode && methodNode.text === "require_relative") {
      const argsNode = node.childForFieldName("arguments");
      if (argsNode) {
        const stringNode = argsNode.namedChildren.find(
          (c) => c.type === "string" || c.type === "argument_list",
        );
        const target =
          stringNode?.type === "string"
            ? stringNode
            : stringNode?.namedChildren.find((c) => c.type === "string");
        if (target) {
          const text = target.text.replace(/^['"]|['"]$/g, "");
          if (text) paths.push(text);
        }
      }
    }
  }
  return paths;
}

// Receiver types and bare calls — mirrors parser.rs. `@x.m` / `x.m` /
// `T.new.m` name `T::m` only when every binding of `@x` in its class (or of
// local `x` in its method) is `T.new` and every other use is a plain read.
// A bare identifier is a call only when its name is never bound in the method.
// Each tree is walked top-down once (no per-node `parent` lookups) and the
// results are cached per tree.

type RubyRole = "read" | "neutral" | "other" | { bind: string | null };

interface RubyLocals {
  /** Start offsets of identifiers that are bare method calls. */
  bareCalls: Set<number>;
  /** name -> type and [visible start, visible end, assignment end] ranges */
  typed: Map<string, { type: string; ranges: Array<[number, number, number]> }>;
}

interface RubyScope {
  method: Node;
  /** Enclosing class of an instance method (not module or singleton). */
  klass: Node | null;
}

interface RubyTreeInfo {
  /** Start offsets of identifiers that are bare calls. */
  bareCalls: Set<number>;
  /** Method scope of each call inside a method, by `rangeKey`. */
  callScopes: Map<number, RubyScope>;
  /** Locals per method, by method start. */
  locals: Map<number, RubyLocals>;
  /** Typed instance variables per class, by class start. */
  ivars: Map<number, Map<string, string>>;
}

const RUBY_SCOPE_KINDS = new Set([
  "method",
  "singleton_method",
  "class",
  "module",
  "singleton_class",
  "program",
]);
const RUBY_READ_PARENTS = new Set([
  "body_statement",
  "block_body",
  "then",
  "else",
  "do",
  "begin",
  "ensure",
  "parenthesized_statements",
  "argument_list",
  "right_assignment_list",
  "binary",
  "interpolation",
  "array",
  "element_reference",
  "if",
  "unless",
  "while",
  "until",
  "elsif",
  "if_modifier",
  "unless_modifier",
  "while_modifier",
  "until_modifier",
  "conditional",
  "case",
]);
const RUBY_DYNAMIC_IVAR_CALLS = new Set([
  "instance_variable_set",
  "instance_variable_get",
  "instance_eval",
  "instance_exec",
]);

const rangeKey = (start: number, end: number) => start * 16_777_216 + end;

/** `T.new(...)` / `A::T.new` → `T` as written. */
function rubyNewType(node: Node | null): string | null {
  if (node?.type !== "call" || node.childForFieldName("method")?.text !== "new") return null;
  const receiver = node.childForFieldName("receiver");
  return receiver && (receiver.type === "constant" || receiver.type === "scope_resolution")
    ? receiver.text
    : null;
}

/** How an identifier or instance variable is used, from its parent type and
 *  field. `parentNode` is only read for the few parents that need it. */
function rubyRole(parentType: string, field: string | null, parentNode: () => Node): RubyRole {
  switch (parentType) {
    case "call":
      if (field === "receiver") return "read";
      return field === "method" ? "neutral" : "other";
    case "method":
    case "singleton_method":
      return field === "name" ? "neutral" : "other";
    case "assignment":
      if (field === "left") return { bind: rubyNewType(parentNode().childForFieldName("right")) };
      return field === "right" ? "read" : "other";
    case "operator_assignment":
      if (field === "left") {
        const node = parentNode();
        const orAssign = node.children.some((child) => child?.type === "||=");
        return { bind: orAssign ? rubyNewType(node.childForFieldName("right")) : null };
      }
      return field === "right" ? "read" : "other";
    case "unary":
      return parentNode().child(0)?.type === "defined?" ? "neutral" : "read";
    case "pair":
      return field === "value" ? "read" : "other";
    default:
      return RUBY_READ_PARENTS.has(parentType) ? "read" : "other";
  }
}

const isImplicitRubyName = (name: string) =>
  name === "it" || /^_\d*$/.test(name) || /^__[A-Z]+__$/.test(name);

interface RubyNameUses {
  disqualified: boolean;
  binds: Array<{ type: string | null; range: [number, number, number] }>;
  reads: number[];
}

/** Identifier uses in one method (nested methods included). */
interface RubyMethodRecord {
  node: Node;
  names: Map<string, RubyNameUses>;
}

/** Instance variable uses in one class (nested and singleton scopes excluded). */
interface RubyClassRecord {
  node: Node;
  names: Map<string, { disqualified: boolean; type: string | null }>;
  writers: Set<string>;
  dynamic: boolean;
}

interface RubyFrame {
  type: string;
  end: number;
  /** Innermost block/lambda range for this frame's children. */
  range: [number, number];
  /** Nearest enclosing scope kind. */
  kind: string;
  scope: RubyScope | null;
  /** The nearest scope, when it is a class. */
  klass: Node | null;
  /** Enclosing methods, outermost first. */
  methods: RubyMethodRecord[];
  /** Class that owns instance variables here, if any. */
  ivarClass: RubyClassRecord | null;
}

function rubyLocals(names: Map<string, RubyNameUses>): RubyLocals {
  const locals: RubyLocals = { bareCalls: new Set(), typed: new Map() };
  for (const [name, { disqualified, binds, reads }] of names) {
    if (disqualified) continue;
    if (binds.length === 0) {
      if (!isImplicitRubyName(name)) for (const read of reads) locals.bareCalls.add(read);
      continue;
    }
    const type = binds[0]!.type;
    if (type && binds.every((bind) => bind.type === type)) {
      locals.typed.set(name, { type, ranges: binds.map((bind) => bind.range) });
    }
  }
  return locals;
}

/** `@x` → `T` when every binding of `@x` in the class is `T.new` and no
 *  writer is exposed. */
function rubyIvars(record: RubyClassRecord): Map<string, string> {
  const ivars = new Map<string, string>();
  if (record.dynamic) return ivars;
  for (const [name, { disqualified, type }] of record.names) {
    if (!disqualified && type && !record.writers.has(name)) ivars.set(name, type);
  }
  return ivars;
}

const rubyTreeInfos = new WeakMap<object, RubyTreeInfo>();

/**
 * Scopes, locals, instance variables and bare calls of a tree, from one
 * top-down cursor walk (no node objects except for scopes and the rare
 * parents a role needs). Cached per tree.
 */
function rubyTreeInfo(node: Node): RubyTreeInfo {
  const cached = rubyTreeInfos.get(node.tree);
  if (cached) return cached;
  const info: RubyTreeInfo = {
    bareCalls: new Set(),
    callScopes: new Map(),
    locals: new Map(),
    ivars: new Map(),
  };
  const root = node.tree.rootNode;
  const methods: RubyMethodRecord[] = [];
  const classes: RubyClassRecord[] = [];
  // Identifier offsets with their innermost method.
  const identifiers: Array<[number, RubyMethodRecord]> = [];
  const frames: RubyFrame[] = [
    {
      type: root.type,
      end: root.endIndex,
      range: [root.startIndex, root.endIndex],
      kind: "program",
      scope: null,
      klass: null,
      methods: [],
      ivarClass: null,
    },
  ];
  const cursor = root.walk();
  const parentNode = () => cursor.currentNode.parent!;
  try {
    let more = cursor.gotoFirstChild();
    while (more) {
      const parent = frames[frames.length - 1]!;
      let descended = false;
      if (cursor.nodeIsNamed) {
        const type = cursor.nodeType;
        const start = cursor.startIndex;
        const end = cursor.endIndex;
        const field = cursor.currentFieldName;
        if (type === "identifier" || type === "instance_variable") {
          const name = cursor.nodeText;
          const owner = type === "identifier" ? parent.methods : null;
          const ivarClass = type === "instance_variable" ? parent.ivarClass : null;
          if ((owner && owner.length > 0) || ivarClass) {
            const role = rubyRole(parent.type, field, parentNode);
            for (const record of owner ?? []) {
              let uses = record.names.get(name);
              if (!uses) {
                uses = { disqualified: false, binds: [], reads: [] };
                record.names.set(name, uses);
              }
              if (role === "read") uses.reads.push(start);
              else if (role === "other") uses.disqualified = true;
              else if (typeof role === "object") {
                uses.binds.push({
                  type: role.bind,
                  range: [parent.range[0], parent.range[1], parent.end],
                });
              }
            }
            // Bare calls only where the nearest scope is a method.
            if (owner && parent.scope) identifiers.push([start, owner[owner.length - 1]!]);
            if (ivarClass) {
              let uses = ivarClass.names.get(name);
              if (!uses) {
                uses = { disqualified: false, type: null };
                ivarClass.names.set(name, uses);
              }
              if (role === "other") uses.disqualified = true;
              else if (typeof role === "object") {
                if (role.bind === null || (uses.type !== null && uses.type !== role.bind)) {
                  uses.disqualified = true;
                } else uses.type = role.bind;
              }
            }
          }
          // Calls that expose or touch instance variables dynamically.
          if (
            type === "identifier" &&
            field === "method" &&
            parent.type === "call" &&
            parent.ivarClass
          ) {
            if (name === "attr_writer" || name === "attr_accessor") {
              const args = parentNode().childForFieldName("arguments")?.namedChildren ?? [];
              for (const arg of args) {
                if (arg) {
                  parent.ivarClass.writers.add(
                    `@${arg.text.replace(/^:/, "").replace(/^"|"$/g, "")}`,
                  );
                }
              }
            } else if (RUBY_DYNAMIC_IVAR_CALLS.has(name)) {
              parent.ivarClass.dynamic = true;
            }
          }
        } else {
          const frame: RubyFrame = {
            type,
            end,
            range:
              type === "block" || type === "do_block" || type === "lambda"
                ? [start, end]
                : parent.range,
            kind: parent.kind,
            scope: parent.scope,
            klass: parent.klass,
            methods: parent.methods,
            ivarClass: parent.ivarClass,
          };
          if (RUBY_SCOPE_KINDS.has(type)) {
            const scopeNode = cursor.currentNode;
            frame.kind = type;
            frame.klass = type === "class" ? scopeNode : null;
            frame.scope = null;
            if (type === "method" || type === "singleton_method") {
              frame.scope = {
                method: scopeNode,
                klass: type === "method" && parent.kind === "class" ? parent.klass : null,
              };
              const record: RubyMethodRecord = { node: scopeNode, names: new Map() };
              methods.push(record);
              frame.methods = [...parent.methods, record];
            }
            if (type === "class") {
              const record: RubyClassRecord = {
                node: scopeNode,
                names: new Map(),
                writers: new Set(),
                dynamic: false,
              };
              classes.push(record);
              frame.ivarClass = record;
            } else if (type !== "method") {
              frame.ivarClass = null;
            }
          } else if (type === "call" && frame.scope) {
            info.callScopes.set(rangeKey(start, end), frame.scope);
          }
          if (cursor.gotoFirstChild()) {
            frames.push(frame);
            descended = true;
          }
        }
      }
      if (descended) continue;
      for (;;) {
        if (cursor.gotoNextSibling()) break;
        if (frames.length === 1 || !cursor.gotoParent()) {
          more = false;
          break;
        }
        frames.pop();
      }
    }
  } finally {
    cursor.delete();
  }
  for (const record of methods) {
    info.locals.set(record.node.startIndex, rubyLocals(record.names));
  }
  for (const record of classes) info.ivars.set(record.node.startIndex, rubyIvars(record));
  for (const [start, record] of identifiers) {
    if (info.locals.get(record.node.startIndex)!.bareCalls.has(start)) info.bareCalls.add(start);
  }
  rubyTreeInfos.set(node.tree, info);
  return info;
}

/** `T::m` for a call whose receiver type is certain, else null. */
function rubyTypedCall(callNode: Node): string | null {
  const method = callNode.childForFieldName("method");
  const receiver = callNode.childForFieldName("receiver");
  if (method?.type !== "identifier" || !receiver) return null;
  let type: string | null = null;
  if (receiver.type === "call") {
    type = rubyNewType(receiver);
  } else if (receiver.type === "instance_variable" || receiver.type === "identifier") {
    const info = rubyTreeInfo(callNode);
    const scope = info.callScopes.get(rangeKey(callNode.startIndex, callNode.endIndex));
    if (!scope) return null;
    if (receiver.type === "instance_variable") {
      if (scope.klass) type = info.ivars.get(scope.klass.startIndex)?.get(receiver.text) ?? null;
    } else {
      const local = info.locals.get(scope.method.startIndex)?.typed.get(receiver.text);
      const at = receiver.startIndex;
      if (
        local?.ranges.some(([start, end, assigned]) => at >= assigned && at >= start && at < end)
      ) {
        type = local.type;
      }
    }
  }
  return type ? `${type}::${method.text}` : null;
}

/** Callee text of a Ruby call node, or the name of a bare identifier call
 *  (`check`) that is not a local, a parameter, or a non-read position. */
function extractRubyCall(node: Node): string | null {
  if (node.type !== "identifier") return node.childForFieldName("method")?.text ?? null;
  return rubyTreeInfo(node).bareCalls.has(node.startIndex) ? node.text : null;
}

function rubyQualifyCall(
  callNode: Node,
  _calleeName: string,
  normalized: string,
  contextStack: ReadonlyArray<ContextFrame>,
): string | null {
  const receiverNode = callNode.childForFieldName("receiver");
  if (!receiverNode) return null;
  const typed = rubyTypedCall(callNode);
  if (typed) return typed;
  const receiverText = receiverNode.text;
  if (receiverText === "self") {
    for (let i = contextStack.length - 1; i >= 0; i--) {
      const frame = contextStack[i];
      if (frame.kind === "class" || frame.kind === "module") {
        return `${frame.name}::${normalized}`;
      }
    }
    return null;
  }
  // Constant receivers keep the scope-qualified target name:
  // Invoice.build → Invoice::build, Billing::Invoice.build → Billing::Invoice::build.
  if (receiverNode.type === "constant" || receiverNode.type === "scope_resolution") {
    return `${receiverText}::${normalized}`;
  }
  // Ordinary receivers (locals, ivars, expressions, &.) never resolve to a
  // method statically — return "" to suppress the call entirely.
  return "";
}

export const rubyConfig: LanguageConfig = {
  language: "ruby",
  symbolRules: [
    {
      nodeType: "class",
      symbolType: "class",
      nameField: "name",
      establishesContext: true,
      contextKind: "class",
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
    {
      nodeType: "module",
      symbolType: "module",
      nameField: "name",
      establishesContext: true,
      contextKind: "module",
      isExported: (name) => name[0] >= "A" && name[0] <= "Z",
    },
    {
      nodeType: "method",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: () => false,
    },
    {
      nodeType: "singleton_method",
      symbolType: "function",
      nameField: "name",
      establishesContext: true,
      isExported: () => false,
    },
    {
      nodeType: "singleton_class",
      symbolType: "class",
      contextOnly: true,
      extractContextName: (_node, contextStack) => {
        for (let i = contextStack.length - 1; i >= 0; i--) {
          const frame = contextStack[i];
          if (frame.kind === "class" || frame.kind === "module") {
            return frame.name;
          }
        }
        return null;
      },
      isExported: () => false,
    },
    {
      nodeType: "assignment",
      symbolType: "lambda",
      extractName: (node) => {
        const rightNode = node.childForFieldName("right");
        if (!rightNode) return null;
        // lambda { } or lambda do |x| end
        if (rightNode.type === "lambda") {
          const leftNode = node.childForFieldName("left");
          return leftNode?.text ?? null;
        }
        // proc { } or Proc.new { } or lambda { } via call
        if (rightNode.type === "call") {
          const methodNode = rightNode.childForFieldName("method");
          const methodName = methodNode?.text;
          if (methodName === "proc" || methodName === "lambda") {
            const leftNode = node.childForFieldName("left");
            return leftNode?.text ?? null;
          }
          // Proc.new — check receiver is "Proc" and method is "new"
          const receiverNode = rightNode.childForFieldName("receiver");
          if (receiverNode?.text === "Proc" && methodName === "new") {
            const leftNode = node.childForFieldName("left");
            return leftNode?.text ?? null;
          }
        }
        return null;
      },
      isExported: () => false,
    },
  ],
  importRules: [{ nodeType: "call", extract: extractRubyImports }],
  callRule: {
    nodeType: "call",
    functionField: "method",
    extractCall: extractRubyCall,
    extraNodeTypes: ["identifier"],
  },
  callIgnores: RUBY_CALL_IGNORES,
  normalizeCallName: normalizeRubyCallName,
  contextNodeTypes: new Set(["class", "module", "method", "singleton_method"]),
  contextNameField: "name",
  qualifyCall: rubyQualifyCall,
};

// ── C++ ──

const CPP_CALL_IGNORES = new Set([
  "if",
  "for",
  "while",
  "switch",
  "return",
  "sizeof",
  "alignof",
  "decltype",
  "typeid",
  "noexcept",
  "static_cast",
  "dynamic_cast",
  "reinterpret_cast",
  "const_cast",
  "new",
  "delete",
  "throw",
  "static_assert",
  "catch",
  "int",
  "char",
  "short",
  "long",
  "float",
  "double",
  "bool",
  "void",
  "unsigned",
  "signed",
  "const",
  "volatile",
  "auto",
  "size_t",
  "nullptr",
  "true",
  "false",
  "this",
]);

/** Strip `<...>` template argument lists, depth-aware. A `<` that begins
 *  an operator-name token (`operator<`, `operator<<`, `operator<=`,
 *  `operator<=>`, `operator<<=`, …) is kept together with the rest of the
 *  operator symbol run — only `<` that cannot be part of an operator name
 *  opens a template-argument group. */
function stripCppTemplateArgs(text: string): string {
  const OP_SYMS = "+-*/%^&|~!=<>,";
  let depth = 0;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth > 0) {
      if (ch === "<") depth++;
      else if (ch === ">") depth--;
      continue;
    }
    if (ch === "<") {
      const before = out[out.length - "operator".length - 1];
      const operatorTail =
        out.endsWith("operator") && (before === undefined || !/[\w]/.test(before));
      if (operatorTail) {
        out += ch;
        while (i + 1 < text.length && OP_SYMS.includes(text[i + 1])) {
          out += text[++i];
        }
        continue;
      }
      depth++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Descend a declaration/function_definition `declarator` chain to its
 *  function_declarator. Pointer and reference layers unwrap; anything else
 *  (init_declarator, parenthesized function pointers, plain variables)
 *  yields null so non-function declarations emit no symbol. */
function cppFunctionDeclarator(node: Node): Node | null {
  let cur: Node | null | undefined = node.childForFieldName("declarator");
  while (cur) {
    if (cur.type === "function_declarator") return cur;
    if (cur.type === "pointer_declarator" || cur.type === "reference_declarator") {
      cur = cur.childForFieldName("declarator");
      continue;
    }
    return null;
  }
  return null;
}

/** Name text of a function_declarator's declarator field — identifier,
 *  field_identifier, qualified_identifier, destructor_name, operator_name,
 *  or template_function (its `name` field) — with whitespace and template
 *  arguments stripped (`a::b::f`, `~A`, `operator==`, `id<int>` → `id`). */
export function cppFunctionName(node: Node): string | null {
  const declarator = cppFunctionDeclarator(node);
  const nameNode = declarator?.childForFieldName("declarator");
  if (!declarator || !nameNode) return null;
  const raw =
    nameNode.type === "template_function"
      ? (nameNode.childForFieldName("name")?.text ?? nameNode.text)
      : nameNode.text;
  const stripped = stripCppTemplateArgs(raw.replace(/\s+/g, ""));
  return stripped || null;
}

/** class/struct/union/enum specifier name — only when the specifier has a
 *  `body`, so elaborated type uses (`class Foo *p`) and forward
 *  declarations emit no symbol. */
export function cppTypeName(node: Node): string | null {
  if (!node.childForFieldName("body")) return null;
  return node.childForFieldName("name")?.text ?? null;
}

/** namespace_definition name — anonymous namespaces emit no symbol and no
 *  context (their members keep the enclosing scope). `namespace a::b`
 *  qualified names keep all segments. */
function cppNamespaceName(node: Node): string | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  return nameNode.text.replace(/\s+/g, "") || null;
}

/** function_definition → "method" when the declarator is qualified
 *  (`A::m`) or it sits directly inside a class/struct/union context;
 *  otherwise "function". */
function cppFunctionType(node: Node, contextStack: ReadonlyArray<ContextFrame>): string {
  const declarator = cppFunctionDeclarator(node);
  const nameNode = declarator?.childForFieldName("declarator");
  if (nameNode?.type === "qualified_identifier") return "method";
  const top = contextStack[contextStack.length - 1];
  return top?.kind === "class" ? "method" : "function";
}

/** Quoted `#include "..."` paths only — angle/system includes
 *  (system_lib_string) and macro-computed paths produce no import path. */
export function extractCppImports(node: Node): string[] {
  const paths: string[] = [];
  if (node.type !== "preproc_include") return paths;
  const pathNode = node.childForFieldName("path");
  if (pathNode?.type === "string_literal") {
    paths.push(pathNode.text.replace(/^"|"$/g, ""));
  }
  return paths;
}

/**
 * Normalize a call-expression function child to its callee name: strip
 * whitespace and template args, convert `->` to `.`, then keep only simple
 * identifier paths (`f`, `a::b::f`, `::f`, `obj.f`, `this.f`, `~A`,
 * `A::operator==`). Anything else (`(*fp)`, `arr[i].f`, casts already
 * covered by callIgnores) returns "" and is dropped.
 */
function normalizeCppCallName(value: string): string {
  const stripped = stripCppTemplateArgs(value.replace(/\s+/g, ""));
  const text = stripped.replace(/->/g, ".");
  if (!text) return "";
  const scopeParts = text.split("::");
  const leadingGlobal = scopeParts[0] === "";
  const parts = leadingGlobal ? scopeParts.slice(1) : scopeParts;
  if (parts.length === 0) return "";
  for (const part of parts) {
    for (const seg of part.split(".")) {
      if (seg === "") return "";
      if (seg.startsWith("operator") && seg.length > 8) continue;
      if (!/^[\w~]+$/.test(seg)) return "";
    }
  }
  return text;
}

/** Comment nodes are never parameters or arguments. */
function isCommentNode(node: Node): boolean {
  return node.type === "comment" || node.type === "line_comment" || node.type === "block_comment";
}

/** Named children of an `arguments` list, comments excluded (Java, C++). */
function countNamedArguments(callNode: Node): number | null {
  const args = callNode.childForFieldName("arguments");
  if (!args) return null;
  return args.namedChildren.filter((child) => !isCommentNode(child)).length;
}

/** `(void)`: one parameter_declaration of primitive type `void` with no declarator. */
function isCppVoidParameter(node: Node): boolean {
  if (node.type !== "parameter_declaration" || node.childForFieldName("declarator")) return false;
  const type = node.childForFieldName("type");
  return type?.type === "primitive_type" && type.text === "void";
}

/**
 * C++ function arity from the symbol's own function_declarator: required
 * `parameter_declaration`s, defaulted `optional_parameter_declaration`s, and
 * `Ts... args` / bare `...` making the maximum unbounded. `(void)` takes none.
 */
function cppArity(node: Node): SymbolArity | null {
  const params = cppFunctionDeclarator(node)?.childForFieldName("parameters");
  if (!params) return null;
  const named = params.namedChildren.filter((child) => !isCommentNode(child));
  if (named.length === 1 && isCppVoidParameter(named[0])) return { paramMin: 0, paramMax: 0 };
  let min = 0;
  let max = 0;
  let variadic = false;
  for (const child of params.children) {
    if (child.type === "parameter_declaration") {
      min += 1;
      max += 1;
    } else if (child.type === "optional_parameter_declaration") {
      max += 1;
    } else if (
      child.type === "variadic_parameter_declaration" ||
      child.type === "variadic_parameter" ||
      (!child.isNamed && child.type === "...")
    ) {
      variadic = true;
    }
  }
  return { paramMin: min, paramMax: variadic ? -1 : max };
}

export const cppConfig: LanguageConfig = {
  language: "cpp",
  symbolRules: [
    {
      nodeType: "namespace_definition",
      symbolType: "namespace",
      nameField: "name",
      extractName: cppNamespaceName,
      establishesContext: true,
      contextKind: "module",
      isExported: () => true,
    },
    {
      nodeType: "class_specifier",
      symbolType: "class",
      nameField: "name",
      extractName: cppTypeName,
      establishesContext: true,
      contextKind: "class",
      isExported: () => true,
    },
    {
      nodeType: "struct_specifier",
      symbolType: "struct",
      nameField: "name",
      extractName: cppTypeName,
      establishesContext: true,
      contextKind: "class",
      isExported: () => true,
    },
    {
      nodeType: "union_specifier",
      symbolType: "union",
      nameField: "name",
      extractName: cppTypeName,
      establishesContext: true,
      contextKind: "class",
      isExported: () => true,
    },
    {
      nodeType: "enum_specifier",
      symbolType: "enum",
      nameField: "name",
      extractName: cppTypeName,
      establishesContext: true,
      isExported: () => true,
    },
    {
      nodeType: "alias_declaration",
      symbolType: "type",
      nameField: "name",
      isExported: () => true,
    },
    {
      nodeType: "type_definition",
      symbolType: "type",
      nameField: "declarator",
      isExported: () => true,
    },
    {
      nodeType: "function_definition",
      symbolType: "function",
      nameField: "name",
      extractName: cppFunctionName,
      symbolTypeFor: cppFunctionType,
      arity: cppArity,
      establishesContext: true,
      isExported: () => true,
    },
    {
      nodeType: "declaration",
      symbolType: "declaration",
      nameField: "name",
      extractName: cppFunctionName,
      arity: cppArity,
      isExported: () => true,
    },
    {
      nodeType: "field_declaration",
      symbolType: "declaration",
      nameField: "name",
      extractName: cppFunctionName,
      arity: cppArity,
      isExported: () => true,
    },
  ],
  importRules: [{ nodeType: "preproc_include", extract: extractCppImports }],
  callRule: {
    nodeType: "call_expression",
    functionField: "function",
    argCount: countNamedArguments,
  },
  callIgnores: CPP_CALL_IGNORES,
  normalizeCallName: normalizeCppCallName,
  keepQualifiedCallee: true,
  contextNodeTypes: new Set([
    "namespace_definition",
    "class_specifier",
    "struct_specifier",
    "union_specifier",
    "enum_specifier",
    "function_definition",
  ]),
  contextNameField: "name",
};

/**
 * `.h` files are shared between C and C++ and get parsed without a
 * compilation context; any syntax error rejects the whole parse so the
 * document falls back to generic text chunks with no graph records — the
 * same contract the native `cpp-header` config enforces.
 */
export const cppHeaderConfig: LanguageConfig = { ...cppConfig, errorFailsParse: true };
// ── C# ──

const CSHARP_CALL_IGNORES = new Set([
  "if",
  "for",
  "foreach",
  "while",
  "switch",
  "catch",
  "using",
  "lock",
  "fixed",
  "return",
  "throw",
  "goto",
  "checked",
  "unchecked",
  "sizeof",
  "typeof",
  "nameof",
  "default",
  "new",
  "delegate",
  "stackalloc",
]);

function csharpExported(_name: string, node: Node): boolean {
  // Accessibility is carried by `modifier` child nodes, so an attribute
  // argument containing the word "public" cannot fake the modifier.
  // Mirrors csharp_exported in parser.rs.
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.type === "modifier" && child.text === "public") return true;
  }
  return false;
}

/** Fully qualified namespace name — walking ancestor namespace declarations
 *  through node.parent gives the true nesting (`A.B` for `namespace B`
 *  inside `namespace A`, `B` for a same-line sibling), which line ranges
 *  alone cannot recover. Mirrors csharp_ns_name in parser.rs. */
function csharpNamespaceName(node: Node): string | null {
  const name = node.childForFieldName("name")?.text;
  if (!name) return null;
  const parts = [name];
  let p = node.parent;
  while (p) {
    if (p.type === "namespace_declaration" || p.type === "file_scoped_namespace_declaration") {
      const pn = p.childForFieldName("name")?.text;
      if (pn) parts.unshift(pn);
    }
    p = p.parent;
  }
  return parts.join(".");
}

/**
 * Field names come from `variable_declarator` nodes (multi-declarator fields
 * like `int a, b;` emit one symbol each), but only when the declarator sits
 * inside `field_declaration` — local `var`/`using` declarators inside methods
 * share the same node type and are never member symbols.
 */
function csharpFieldDeclaratorName(node: Node): string | null {
  const parent = node.parent;
  if (!parent || parent.type !== "variable_declaration") return null;
  if (parent.parent?.type !== "field_declaration") return null;
  return node.childForFieldName("name")?.text ?? null;
}

/**
 * Ordinal of `owner` among the namespace declarations that share its
 * qualified name and start row. Sibling blocks on one line
 * (`namespace N {} namespace N {}`) would otherwise emit identical
 * `N@line` scope keys; the suffix `#k` keeps them distinct. Same-named
 * declarations on one row are never nested (a nested declaration's
 * qualified name includes its ancestors), so document order is byte order.
 * The resolver recomputes this ordinal from symbol emission order.
 * Mirrors csharp_decl_ordinal in parser.rs.
 */
function csharpDeclOrdinal(owner: Node, qualified: string): number {
  let root = owner;
  while (root.parent) root = root.parent;
  const ownerRow = owner.startPosition.row;
  const ownerStart = owner.startIndex;
  let ordinal = 0;
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (
      (n.type === "namespace_declaration" || n.type === "file_scoped_namespace_declaration") &&
      n.startIndex < ownerStart &&
      n.startPosition.row === ownerRow &&
      csharpNamespaceName(n) === qualified
    ) {
      ordinal++;
    }
    const children = n.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return ordinal;
}

/** Scope key of a namespace declaration: `<qualified-name>@<decl-start-
 *  line>` plus `#<ordinal>` when earlier declarations share that name and
 *  line. Shared by using-directive scopes and symbol receivers.
 * Mirrors csharp_scope_key in parser.rs. */
function csharpScopeKey(nsNode: Node): string | null {
  const qual = csharpNamespaceName(nsNode);
  if (!qual) return null;
  const ord = csharpDeclOrdinal(nsNode, qual);
  const base = `${qual}@${nsNode.startPosition.row + 1}`;
  return ord > 0 ? `${base}#${ord}` : base;
}

/**
 * Enclosing declaration scope for a `using` directive, encoded as
 * `<qualified-name>@<decl-start-line>` plus `#<ordinal>` when earlier
 * declarations share that name and line. A directive inside a
 * `declaration_list` belongs to the enclosing block `namespace`, and one
 * that follows a file-scoped namespace belongs to it; both keep their
 * scope so the resolver applies the using inside exactly the declaration
 * block that contains it. A `declaration_list` owned by anything else is
 * not a namespace body — the directive is invalid and returns null so the
 * caller drops it (native parity).
 * Mirrors the csharp arm of extract_imports in parser.rs.
 */
function csharpUsingScope(node: Node): string | null {
  const parent = node.parent;
  if (parent?.type === "declaration_list") {
    const owner = parent.parent;
    if (owner?.type !== "namespace_declaration") return null;
    return csharpScopeKey(owner) ?? "";
  }
  if (parent?.type === "compilation_unit") {
    for (let sib = node.previousNamedSibling; sib; sib = sib.previousNamedSibling) {
      if (sib.type === "file_scoped_namespace_declaration") {
        return csharpScopeKey(sib) ?? "";
      }
    }
  }
  return "";
}

/**
 * Scope key of the innermost namespace declaration enclosing `node` — the
 * same `name@line[#ord]` encoding usings carry, serialized as each C#
 * symbol's `receiver`. Members of a file-scoped namespace are comp-unit
 * siblings of the declaration node, so at compilation-unit level the
 * scope belongs to the nearest preceding file-scoped declaration. True
 * AST ancestry — line ranges cannot distinguish same-line nesting
 * (`A{using U; B{}}`) from same-line siblings (`A{using U;} B{}`).
 * Mirrors csharp_enclosing_scope in parser.rs.
 */
function csharpEnclosingScope(node: Node): string | undefined {
  let inner: Node = node;
  for (let p = node.parent; p; inner = p, p = p.parent) {
    if (p.type === "namespace_declaration" || p.type === "file_scoped_namespace_declaration") {
      return csharpScopeKey(p) ?? undefined;
    }
    if (p.type === "compilation_unit") {
      for (let sib = inner.previousNamedSibling; sib; sib = sib.previousNamedSibling) {
        if (sib.type === "file_scoped_namespace_declaration") {
          return csharpScopeKey(sib) ?? undefined;
        }
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * `using` directives are carried verbatim — the resolver parses
 * global/alias/static modifiers out of the full text. Scoped directives
 * carry their enclosing declaration as `<scope>\0<verbatim text>` so
 * importPaths stays `string[]` while the resolver can apply each using at
 * exactly the levels where C# makes it visible.
 */
function extractCSharpImports(node: Node): string[] {
  const scope = csharpUsingScope(node);
  // A directive inside a non-namespace declaration list is invalid C# —
  // drop it like the native parser instead of emitting compilation-unit
  // text.
  if (scope === null) return [];
  return [scope ? `${scope}\0${node.text}` : node.text];
}

/** `static` modifier → internal `static_method` so `using static` binds
 *  only genuinely static members. Mirrors csharp_method_type in parser.rs. */
function csharpMethodType(node: Node): string {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.type === "modifier" && child.text === "static") return "static_method";
  }
  return "method";
}

/**
 * Keep the qualified dotted callee (`Ns.Type.M`, `this.M`, `Alias.M`) so the
 * resolver can follow the C# lookup order — keepQualifiedCallee records the
 * last segment as the called identifier. Generic type arguments are stripped
 * (`M<T>` → `M`, `X.M<Dict<K,V>>` → `X.M`). Returns "" when the callee is not
 * a plain identifier path: `x?.M`, `(expr).M`, `Foo().M` never resolve.
 */
function normalizeCSharpCallName(value: string): string {
  const stripped = value.replace(/\s+/g, "");
  let out = "";
  let depth = 0;
  for (const ch of stripped) {
    if (ch === "<") depth += 1;
    else if (ch === ">") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  const globalPrefix = out.startsWith("global::") ? "global::" : "";
  const dotted = out.slice(globalPrefix.length);
  const valid = dotted.length > 0 && dotted.split(".").every((seg) => /^[A-Za-z_]\w*$/.test(seg));
  return valid ? `${globalPrefix}${dotted}` : "";
}

/** `_store.Save()` / `this._store.Save()` → `Store.Save` when the receiver's
 *  declared type is certain (receiver-types.ts). */
function csharpQualifyCall(callNode: Node, _calleeName: string, normalized: string): string | null {
  return normalized ? typedReceiverCall("csharp", callNode, normalized) : null;
}

/** A C# parameter's modifier keyword (`this`, `params`, `ref`, ...). */
function csharpHasModifier(param: Node, keyword: string): boolean {
  return param.children.some(
    (child) => (child.type === "modifier" || child.type === keyword) && child.text === keyword,
  );
}

/**
 * C# arity over `parameter` children: defaulted ones are optional, a
 * `params` array (a `parameter` with a `params` modifier, or the grammar's
 * flattened `params T[] name` inside the list) makes the maximum unbounded,
 * and an extension method's `this` parameter is optional so both
 * `x.Ext(a)` and `Ext.Ext(x, a)` fit.
 */
function csharpArity(node: Node): SymbolArity | null {
  const params = node.childForFieldName("parameters");
  if (!params) return null;
  let min = 0;
  let max = 0;
  let variadic = false;
  let extension = false;
  for (const child of params.children) {
    if (!child.isNamed && child.type === "params") {
      variadic = true;
      continue;
    }
    if (child.type !== "parameter") continue;
    if (csharpHasModifier(child, "params")) {
      variadic = true;
      continue;
    }
    if (csharpHasModifier(child, "this")) extension = true;
    const defaulted = child.children.some(
      (part) => part.type === "equals_value_clause" || (!part.isNamed && part.type === "="),
    );
    if (!defaulted) min += 1;
    max += 1;
  }
  if (extension) min = Math.max(0, min - 1);
  return { paramMin: min, paramMax: variadic ? -1 : max };
}

/** `argument` children of an invocation's argument_list. */
function csharpArgCount(callNode: Node): number | null {
  const args = callNode.childForFieldName("arguments");
  if (!args) return null;
  return args.namedChildren.filter((child) => child.type === "argument").length;
}

export const csharpConfig: LanguageConfig = {
  language: "csharp",
  symbolRules: [
    {
      nodeType: "file_scoped_namespace_declaration",
      symbolType: "namespace",
      extractName: csharpNamespaceName,
      isExported: csharpExported,
    },
    {
      nodeType: "namespace_declaration",
      symbolType: "namespace",
      extractName: csharpNamespaceName,
      isExported: csharpExported,
    },
    {
      nodeType: "class_declaration",
      symbolType: "class",
      nameField: "name",
      establishesContext: true,
      isExported: csharpExported,
    },
    {
      nodeType: "struct_declaration",
      symbolType: "struct",
      nameField: "name",
      establishesContext: true,
      isExported: csharpExported,
    },
    {
      nodeType: "interface_declaration",
      symbolType: "interface",
      nameField: "name",
      establishesContext: true,
      isExported: csharpExported,
    },
    {
      nodeType: "record_declaration",
      symbolType: "record",
      nameField: "name",
      establishesContext: true,
      isExported: csharpExported,
    },
    {
      nodeType: "enum_declaration",
      symbolType: "enum",
      nameField: "name",
      establishesContext: true,
      isExported: csharpExported,
    },
    {
      nodeType: "delegate_declaration",
      symbolType: "delegate",
      nameField: "name",
      arity: csharpArity,
      isExported: csharpExported,
    },
    {
      nodeType: "method_declaration",
      symbolType: "method",
      symbolTypeFor: csharpMethodType,
      nameField: "name",
      establishesContext: true,
      arity: csharpArity,
      isExported: csharpExported,
    },
    {
      nodeType: "constructor_declaration",
      symbolType: "constructor",
      nameField: "name",
      establishesContext: true,
      arity: csharpArity,
      isExported: csharpExported,
    },
    {
      nodeType: "destructor_declaration",
      symbolType: "destructor",
      nameField: "name",
      establishesContext: true,
      arity: csharpArity,
      isExported: csharpExported,
    },
    {
      nodeType: "property_declaration",
      symbolType: "property",
      nameField: "name",
      isExported: csharpExported,
    },
    {
      nodeType: "variable_declarator",
      symbolType: "field",
      extractName: csharpFieldDeclaratorName,
      isExported: csharpExported,
    },
    {
      nodeType: "enum_member_declaration",
      symbolType: "field",
      nameField: "name",
      isExported: csharpExported,
    },
  ],
  importRules: [{ nodeType: "using_directive", extract: extractCSharpImports }],
  enclosingScope: csharpEnclosingScope,
  callRule: {
    nodeType: "invocation_expression",
    functionField: "function",
    argCount: csharpArgCount,
  },
  callIgnores: CSHARP_CALL_IGNORES,
  normalizeCallName: normalizeCSharpCallName,
  qualifyCall: csharpQualifyCall,
  keepQualifiedCallee: true,
  contextNodeTypes: new Set([
    "class_declaration",
    "struct_declaration",
    "interface_declaration",
    "record_declaration",
    "enum_declaration",
    "method_declaration",
    "constructor_declaration",
    "destructor_declaration",
  ]),
  contextNameField: "name",
  preprocess: blankCSharpDirectives,
  eofSpanNodeTypes: new Set(["file_scoped_namespace_declaration"]),
};

// ── Java ──

const JAVA_CALL_IGNORES = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "new",
  "super",
  "this",
  "assert",
  "synchronized",
  "try",
  "do",
  "else",
  "case",
  "instanceof",
  "null",
  "true",
  "false",
  "void",
  "break",
  "continue",
  "default",
  "finally",
  "package",
  "import",
]);

const JAVA_QUALIFIED_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

/** Body node types that delimit a type-like scope. The innermost enclosing
 *  body determines whether a call sits inside an anonymous class. */
const JAVA_BODY_TYPES = new Set([
  "class_body",
  "interface_body",
  "enum_body",
  "enum_body_declarations",
  "annotation_type_body",
]);

function normalizeJavaCallName(value: string): string {
  // `x.super.m()`, casts, chained `new`/`()` receivers and other non-qualified
  // receiver text collapse to the empty callee and are dropped.
  const v = value.replace(/\s+/g, "");
  return JAVA_QUALIFIED_NAME_RE.test(v) ? v : "";
}

function extractJavaImports(node: Node): string[] {
  // `import static app.Util.format;` → "static app.Util.format";
  // `import app.Util;` → "app.Util"; `import app.*;` → "app.*"
  const spec = node.text
    .replace(/^import\s+/, "")
    .replace(/;+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return spec ? [spec] : [];
}

/** `obj.m()` → `obj.m`; `this.m()` → `this.m`; `super.m()` → `super.m`;
 *  `x.super.m()` → `x.super.m`; `m()` → `m`; `Outer.Inner.m()` → `Outer.Inner.m`. */
function extractJavaCall(callNode: Node): string | null {
  const nameNode = callNode.childForFieldName("name");
  if (!nameNode) return null;
  const obj = callNode.childForFieldName("object");
  let receiver = obj?.text;
  for (const child of callNode.children) {
    if (child.type === "super" && child.id !== obj?.id) {
      receiver = receiver ? `${receiver}.super` : "super";
    }
  }
  return receiver ? `${receiver}.${nameNode.text}` : nameNode.text;
}

/** `int x, y;` → ["x", "y"]; each declarator name is a field symbol. */
function javaFieldNames(node: Node): string[] {
  const names: string[] = [];
  for (const child of node.namedChildren) {
    if (child.type !== "variable_declarator") continue;
    const nameNode = child.childForFieldName("name");
    if (nameNode) names.push(nameNode.text);
  }
  return names;
}

function javaExported(node: Node): boolean {
  // Only the actual `public` modifier token counts — annotation contents such
  // as `@Doc("public API")` must not mark a declaration exported.
  return node.namedChildren.some(
    (c) => c.type === "modifiers" && c.children.some((m) => m.type === "public"),
  );
}

/** `static` modifier token → internal `static_function` so `import static`
 *  binds only genuinely static members. Mirrors java_method_type in
 *  parser.rs. */
function javaMethodType(node: Node): string {
  return node.namedChildren.some(
    (c) => c.type === "modifiers" && c.children.some((m) => m.type === "static"),
  )
    ? "static_function"
    : "function";
}

/**
 * Anonymous-class suppression: a bare or `this.` callee inside a class body
 * owned by `object_creation_expression` or `enum_constant` (constant-specific
 * class bodies are anonymous subclasses) may be supplied by the supertype, so
 * no edge is emitted. Type-qualified calls are unaffected.
 */
function javaQualifyCall(
  callNode: Node,
  _calleeName: string,
  normalized: string,
  _contextStack: ReadonlyArray<ContextFrame>,
): string | null {
  if (!normalized) return null;
  const typed = typedReceiverCall("java", callNode, normalized);
  if (typed) return typed;
  if (!normalized.startsWith("this.") && normalized.includes(".")) return null;
  let parent = callNode.parent;
  while (parent) {
    if (JAVA_BODY_TYPES.has(parent.type)) {
      const owner = parent.parent;
      if (
        parent.type === "class_body" &&
        owner &&
        (owner.type === "object_creation_expression" || owner.type === "enum_constant")
      ) {
        return "";
      }
      break;
    }
    parent = parent.parent;
  }
  return null;
}

/**
 * Java arity over formal_parameters: each `formal_parameter` is required, a
 * `T... xs` spread_parameter makes the maximum unbounded, and the receiver
 * parameter (`Foo this`) and comments are not parameters.
 */
function javaArity(node: Node): SymbolArity | null {
  const params = node.childForFieldName("parameters");
  if (!params) return null;
  let count = 0;
  let variadic = false;
  for (const child of params.namedChildren) {
    if (child.type === "formal_parameter") count += 1;
    else if (child.type === "spread_parameter") variadic = true;
  }
  return { paramMin: count, paramMax: variadic ? -1 : count };
}

export const javaConfig: LanguageConfig = {
  language: "java",
  symbolRules: [
    {
      nodeType: "package_declaration",
      symbolType: "package",
      extractName: (node) =>
        node.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier")
          ?.text ?? null,
      isExported: () => true,
    },
    {
      nodeType: "class_declaration",
      symbolType: "class",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "interface_declaration",
      symbolType: "interface",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "enum_declaration",
      symbolType: "enum",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "record_declaration",
      symbolType: "record",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "enum_constant",
      symbolType: "const",
      nameField: "name",
      establishesContext: true,
      isExported: () => true,
    },
    {
      nodeType: "method_declaration",
      symbolType: "function",
      symbolTypeFor: javaMethodType,
      nameField: "name",
      establishesContext: true,
      arity: javaArity,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "constructor_declaration",
      symbolType: "constructor",
      nameField: "name",
      establishesContext: true,
      arity: javaArity,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "compact_constructor_declaration",
      symbolType: "constructor",
      nameField: "name",
      establishesContext: true,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "field_declaration",
      symbolType: "field",
      extractNames: javaFieldNames,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "constant_declaration",
      symbolType: "field",
      extractNames: javaFieldNames,
      isExported: (_name, node) => javaExported(node),
    },
    {
      nodeType: "object_creation_expression",
      symbolType: "anonymous",
      contextOnly: true,
      extractContextName: (node, contextStack) =>
        node.namedChildren.some((c) => c.type === "class_body")
          ? `${contextStack[contextStack.length - 1]?.name ?? ""}::<anonymous>`.replace(/^::/, "")
          : null,
    },
  ],
  importRules: [{ nodeType: "import_declaration", extract: extractJavaImports }],
  callRule: {
    nodeType: "method_invocation",
    functionField: "name",
    extractCall: extractJavaCall,
    argCount: countNamedArguments,
  },
  callIgnores: JAVA_CALL_IGNORES,
  normalizeCallName: normalizeJavaCallName,
  contextNodeTypes: new Set([
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "enum_constant",
    "method_declaration",
    "constructor_declaration",
    "compact_constructor_declaration",
  ]),
  contextNameField: "name",
  keepQualifiedCallee: true,
  qualifyCall: javaQualifyCall,
};
