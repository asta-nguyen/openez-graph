/**
 * Static detection of web routes and the code that handles them.
 *
 * Supported frameworks:
 * - Express: `app.get("/x", handler)`, `router.route("/x").get(h).post(h)`, and routers
 *   mounted with `app.use("/prefix", router)` across files (ESM imports and `require`).
 * - Next.js: App Router `route.*` handlers (exported `GET`, `POST`, ...) and `page.*` files,
 *   Pages Router `pages/api/**` handlers and pages, inside a project whose package.json
 *   depends on `next`.
 * - NestJS: `@Controller("prefix")` classes with `@Get(":id")`-style methods, plus a unique
 *   `app.setGlobalPrefix("api")` per package.
 * - FastAPI: `@app.get("/x")` / `@router.post(...)` / `api_route(methods=[...])`, `APIRouter`
 *   prefixes and `include_router(..., prefix=...)` across modules.
 * - Hono: `app.get/post/...` (chained too), `app.on(methods, paths, h)`, sub-apps mounted with
 *   `app.route("/prefix", sub)` and `basePath("/api")`.
 * - Flask: `@app.route(path, methods=[...])`, `@bp.get(...)`, `Blueprint(url_prefix=...)`,
 *   `register_blueprint(bp, url_prefix=...)` (which replaces the blueprint's own prefix) and
 *   `add_url_rule(rule, view_func=...)`, including `MethodView.as_view()`.
 * - Django: `urlpatterns` with `path`, `re_path` and `url`, `include()` prefixes across
 *   URLconfs, and class-based views split into one route per method the class defines.
 * - Django REST framework: `router.register(prefix, ViewSet)` on a `DefaultRouter` or
 *   `SimpleRouter` whose `urls` a URLconf mounts, with the list and detail routes the viewset
 *   supports (its own methods and the DRF mixins it extends) and its `@action` routes.
 *
 * Detection is syntactic and conservative: paths come from string literals (a prefix computed
 * in code becomes a `${expr}` placeholder segment), and a handler
 * is named only when the code names it directly (identifier, imported binding, controller
 * method or decorated function). This module finds routes and describes how each names its
 * handler; the graph builder resolves those names to symbol nodes.
 */
import path from "node:path";

import { getOxc } from "./parsers/oxc-parser";
import { blankPythonTrivia, extractPythonBindings } from "./python-resolver";

export type RouteFramework =
  | "express"
  | "hono"
  | "nextjs"
  | "nestjs"
  | "fastapi"
  | "flask"
  | "django"
  | "drf";

/** `handler` serves a request; `page` renders a page (Next.js). */
export type RouteKind = "handler" | "page";

/** How a route names its handler, before the graph builder resolves it. */
export type RouteHandlerRef =
  /** A symbol declared in the route's own file, by name (and line when known). */
  | { kind: "local"; name: string; line?: number }
  /** An import binding of the route's file: the export `imported` of `module`, then `member`. */
  | { kind: "import"; module: string; imported: string; member?: string }
  /** The route file's own export `name` (Next.js `GET`, `default`). */
  | { kind: "export"; name: string }
  /** An inline function written at the route itself. */
  | { kind: "inline"; line: number }
  /** A symbol already located: `name` (then `member`) in `filePath` (DRF viewsets). */
  | { kind: "symbol"; filePath: string; name: string; member?: string }
  /**
   * A Python name reached through the route file's imports: each candidate is a module path
   * (resolved from the route file), a name in that module and an optional member (`Cls.get`).
   * The first candidate that resolves wins.
   */
  | {
      kind: "python";
      candidates: Array<{ module: string; name: string; member?: string }>;
    };

export interface RouteDeclaration {
  framework: RouteFramework;
  kind: RouteKind;
  /** Upper-case HTTP method, or `ANY` for handlers that serve every method. */
  method: string;
  /** Full path with a leading slash, parameters as the framework writes them. */
  path: string;
  /** Workspace-relative file that declares the route. */
  filePath: string;
  /** 1-based line of the declaration. */
  line: number;
  handler?: RouteHandlerRef;
  /** Source text of the handler expression, for display when it does not resolve. */
  handlerText?: string;
  /** Names of middleware passed before the handler (Express). */
  middleware?: string[];
  /** True when the route sits on an Express router that no file mounts, so a prefix may be missing. */
  unmounted?: boolean;
  /**
   * The handler is a class-based view (`View.as_view()`): when its class defines `get`, `post`
   * and so on, the graph builder turns the route into one route per method.
   */
  expandMethods?: boolean;
  /** A short remark shown with the route, such as an action a viewset inherits. */
  note?: string;
}

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];
const EXPRESS_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "all",
]);
const NEST_METHOD_DECORATORS: Record<string, string> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Options: "OPTIONS",
  Head: "HEAD",
  All: "ANY",
};
/** Hono methods that return the app, so calls can chain: `app.get(...).post(...)`. */
const HONO_CHAIN_METHODS = new Set(["on", "use", "route", "basePath"]);
const FASTAPI_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);
const JS_ROUTE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/;
/** Files read at once while looking for routes. */
const READ_BATCH = 32;
/** Most mount prefixes kept for one router, so a fan-out of mounts stays bounded. */
const MAX_PREFIXES = 16;

/** Joins path parts into one path with a leading slash and no trailing slash. */
export function joinRoutePath(...parts: string[]): string {
  const segments = parts.flatMap((part) => part.split("/")).filter((segment) => segment.length > 0);
  return `/${segments.join("/")}`;
}

/** One line of code for display: whitespace collapsed, a function body shown as `{…}`. */
function shortCode(code: string, max: number): string {
  const oneLine = code.replace(/\s+/g, " ").trim();
  const arrow = oneLine.indexOf("=> {");
  const body =
    arrow >= 0 ? arrow + 3 : oneLine.indexOf(") {") >= 0 ? oneLine.indexOf(") {") + 2 : -1;
  const compact = body >= 0 && oneLine.endsWith("}") ? `${oneLine.slice(0, body)}{…}` : oneLine;
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

/** Line lookup for byte offsets in one source string. */
function lineIndex(source: string): (offset: number) => number {
  const starts = [0];
  for (let index = source.indexOf("\n"); index >= 0; index = source.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return (offset: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

// ── JavaScript / TypeScript ──

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: any;
}

interface JsImport {
  module: string;
  /** `default`, a named export, or `*` for a namespace import or a whole `require`. */
  imported: string;
}

/** Where a mount points: a router in this file or an export of another module. */
export type JsRouterRef =
  | { kind: "local"; name: string }
  | { kind: "module"; module: string; imported: string };

export interface ExpressRoute {
  framework: "express" | "hono";
  receiver: string;
  method: string;
  path: string;
  line: number;
  handler?: RouteHandlerRef;
  handlerText?: string;
  middleware: string[];
}

export interface ExpressMount {
  parent: string;
  prefix: string;
  child: JsRouterRef;
  line: number;
}

export interface NestRoute {
  method: string;
  /** Controller prefix and method path joined, without the global prefix. */
  path: string;
  line: number;
  handlerName: string;
}

/** What one JS/TS file says about routes, before cross-file assembly. */
export interface JsRouteFacts {
  imports: Map<string, JsImport>;
  /** Names of module exports (`default` included), for Next.js route files. */
  exportNames: Set<string>;
  express: {
    /** Variables created with `express()` (apps), `Router()` (routers) or `new Hono()` (apps). */
    routers: Map<string, "app" | "router">;
    /** Hono `basePath("/api")` prefixes of router variables. */
    prefixes: Map<string, string>;
    routes: ExpressRoute[];
    mounts: ExpressMount[];
    /** Export name -> local variable (`module.exports = r` sets both `default` and `*`). */
    exports: Map<string, string>;
  };
  nest: { routes: NestRoute[]; globalPrefixes: string[] };
}

function stringValue(node: AstNode | undefined | null): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "StringLiteral" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && (node.expressions?.length ?? 0) === 0) {
    const quasi = node.quasis?.[0];
    return typeof quasi?.value?.cooked === "string" ? quasi.value.cooked : null;
  }
  return null;
}

/** Turns code into a placeholder segment: `settings.API_V1_STR` -> `${settings.API_V1_STR}`. */
export function codeSegment(code: string): string {
  return `\${${code.replace(/\s+/g, "").replace(/[/{}$]/g, "")}}`;
}

/**
 * A path prefix: a string literal, a template literal whose expressions become placeholder
 * segments (`${base}/v1` -> `${base}/v1`), or a dotted name (`config.prefix` -> `${config.prefix}`)
 * when `allowNames` is set. A placeholder stands for a prefix the code computes.
 */
function prefixValue(
  node: AstNode | undefined | null,
  source: string,
  allowNames: boolean,
): string | null {
  const literal = stringValue(node);
  if (literal !== null) return literal;
  const target = unwrapExpression(node);
  if (target?.type === "TemplateLiteral") {
    let text = "";
    (target.quasis ?? []).forEach((quasi: AstNode, index: number) => {
      text += quasi.value?.cooked ?? "";
      const expression = target.expressions?.[index];
      if (expression) text += codeSegment(source.slice(expression.start, expression.end));
    });
    return text;
  }
  if (
    allowNames &&
    target &&
    (target.type === "Identifier" || target.type === "MemberExpression") &&
    /^[\w$.]+$/.test(source.slice(target.start, target.end))
  ) {
    return codeSegment(source.slice(target.start, target.end));
  }
  return null;
}

function stringList(node: AstNode | undefined | null): string[] | null {
  const single = stringValue(node);
  if (single !== null) return [single];
  if (node?.type === "ArrayExpression") {
    const values = (node.elements ?? []).map((element: AstNode) => stringValue(element));
    return values.every((value: string | null) => value !== null) ? (values as string[]) : null;
  }
  return null;
}

function unwrapExpression(node: AstNode | undefined | null): AstNode | undefined {
  let current = node ?? undefined;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "TSTypeAssertion")
  ) {
    current = current.expression;
  }
  return current;
}

function identifierName(node: AstNode | undefined | null): string | null {
  const target = unwrapExpression(node);
  return target?.type === "Identifier" && typeof target.name === "string" ? target.name : null;
}

function memberName(node: AstNode | undefined | null): string | null {
  if (!node || node.computed) return null;
  return identifierName(node.property);
}

/** An expression that can be a request handler (not an options object or a string). */
function isHandlerLike(node: AstNode | undefined): boolean {
  const target = unwrapExpression(node);
  return (
    target?.type === "Identifier" ||
    target?.type === "MemberExpression" ||
    target?.type === "ArrowFunctionExpression" ||
    target?.type === "FunctionExpression" ||
    target?.type === "CallExpression"
  );
}

function requireModule(node: AstNode | undefined | null): string | null {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression") return null;
  if (identifierName(call.callee) !== "require" || call.arguments?.length !== 1) return null;
  return stringValue(call.arguments[0]);
}

/** Calls every node of the tree once, parents first. */
function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const record = node as AstNode;
  if (typeof record.type === "string") visit(record);
  for (const key in record) {
    if (key === "start" || key === "end" || key === "type") continue;
    const value = record[key];
    if (value && typeof value === "object") walk(value, visit);
  }
}

/** Parses one JS/TS file and collects its route facts, or null when it cannot be parsed. */
export function extractJsRouteFacts(relativePath: string, source: string): JsRouteFacts | null {
  const oxc = getOxc();
  if (!oxc) return null;
  let program: AstNode;
  try {
    const result = oxc.parseSync(relativePath, source);
    if (!result?.program) return null;
    program = result.program;
  } catch {
    return null;
  }
  const lineOf = lineIndex(source);
  const facts: JsRouteFacts = {
    imports: new Map(),
    exportNames: new Set(),
    express: {
      routers: new Map(),
      prefixes: new Map(),
      routes: [],
      mounts: [],
      exports: new Map(),
    },
    nest: { routes: [], globalPrefixes: [] },
  };
  const { imports, express } = facts;
  /** Locals initialized with `new SomeClass()`, for `controller.method` handlers. */
  const instances = new Map<string, string>();
  const localClasses = new Set<string>();

  // Top-level declarations: imports, requires, exports, routers.
  const noteDeclarator = (decl: AstNode, exported: boolean) => {
    const name = identifierName(decl.id);
    const init = unwrapExpression(decl.init);
    const module = requireModule(init);
    if (module !== null) {
      if (name) imports.set(name, { module, imported: "*" });
      else if (decl.id?.type === "ObjectPattern") {
        for (const prop of decl.id.properties ?? []) {
          const key = identifierName(prop.key) ?? stringValue(prop.key);
          const local = identifierName(prop.value);
          if (key && local) imports.set(local, { module, imported: key });
        }
      }
      return;
    }
    if (!name) return;
    if (exported) {
      facts.exportNames.add(name);
      express.exports.set(name, name);
    }
    if (init?.type === "NewExpression") {
      const className = identifierName(init.callee);
      if (className) instances.set(name, className);
    }
  };
  for (const statement of program.body ?? []) {
    if (statement.type === "ImportDeclaration" && typeof statement.source?.value === "string") {
      for (const spec of statement.specifiers ?? []) {
        const local = spec.local?.name;
        if (!local) continue;
        if (spec.type === "ImportDefaultSpecifier") {
          imports.set(local, { module: statement.source.value, imported: "default" });
        } else if (spec.type === "ImportNamespaceSpecifier") {
          imports.set(local, { module: statement.source.value, imported: "*" });
        } else {
          const imported = identifierName(spec.imported) ?? stringValue(spec.imported) ?? local;
          imports.set(local, { module: statement.source.value, imported });
        }
      }
      continue;
    }
    if (statement.type === "VariableDeclaration") {
      for (const decl of statement.declarations ?? []) noteDeclarator(decl, false);
      continue;
    }
    if (statement.type === "ClassDeclaration" && statement.id?.name) {
      localClasses.add(statement.id.name);
      continue;
    }
    if (statement.type === "ExportNamedDeclaration") {
      const decl = statement.declaration as AstNode | undefined;
      if (decl?.type === "VariableDeclaration") {
        for (const declarator of decl.declarations ?? []) noteDeclarator(declarator, true);
      } else if (decl && identifierName(decl.id)) {
        const name = identifierName(decl.id)!;
        facts.exportNames.add(name);
        if (decl.type === "ClassDeclaration") localClasses.add(name);
      }
      if (!statement.source) {
        for (const spec of statement.specifiers ?? []) {
          const local = identifierName(spec.local);
          const exportedName = identifierName(spec.exported) ?? stringValue(spec.exported);
          if (local && exportedName) {
            facts.exportNames.add(exportedName);
            express.exports.set(exportedName, local);
          }
        }
      } else {
        for (const spec of statement.specifiers ?? []) {
          const exportedName = identifierName(spec.exported) ?? stringValue(spec.exported);
          if (exportedName) facts.exportNames.add(exportedName);
        }
      }
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration") {
      facts.exportNames.add("default");
      const local = identifierName(statement.declaration);
      if (local) express.exports.set("default", local);
      if (statement.declaration?.type === "ClassDeclaration" && statement.declaration.id?.name) {
        localClasses.add(statement.declaration.id.name);
      }
      continue;
    }
  }

  const expressBinding = (name: string): JsImport | undefined => {
    const binding = imports.get(name);
    return binding?.module === "express" ? binding : undefined;
  };
  const importsExpress =
    [...imports.values()].some((binding) => binding.module === "express") ||
    /\brequire\(\s*["']express["']\s*\)/.test(source);
  const importsHono = [...imports.values()].some(
    (binding) => binding.module === "hono" || binding.module.startsWith("hono/"),
  );
  const importsNest = [...imports.values()].some((binding) =>
    binding.module.startsWith("@nestjs/"),
  );

  /** `express()`, `express.Router()`, `Router()`, `new express.Router()` and friends. */
  const routerKind = (node: AstNode | undefined): "app" | "router" | null => {
    const call = unwrapExpression(node);
    if (call?.type !== "CallExpression" && call?.type !== "NewExpression") return null;
    const callee = unwrapExpression(call.callee);
    // `require("express")()` and `require("express").Router()`.
    if (requireModule(callee) === "express") return "app";
    if (
      callee?.type === "MemberExpression" &&
      memberName(callee) === "Router" &&
      requireModule(callee.object) === "express"
    ) {
      return "router";
    }
    const calleeName = identifierName(callee);
    if (calleeName) {
      const binding = expressBinding(calleeName);
      if (!binding) return null;
      if (binding.imported === "default" || binding.imported === "*") return "app";
      return binding.imported === "Router" ? "router" : null;
    }
    if (callee?.type === "MemberExpression" && memberName(callee) === "Router") {
      const object = identifierName(callee.object);
      return object && expressBinding(object) ? "router" : null;
    }
    return null;
  };

  /** Turns a handler expression into a reference the graph builder can resolve. */
  const handlerRef = (node: AstNode | undefined): RouteHandlerRef | undefined => {
    let target = unwrapExpression(node);
    for (let depth = 0; target && depth < 4; depth++) {
      if (target.type === "ArrowFunctionExpression" || target.type === "FunctionExpression") {
        return { kind: "inline", line: lineOf(target.start) };
      }
      if (target.type === "CallExpression") {
        const callee = unwrapExpression(target.callee);
        // `ctrl.list.bind(ctrl)` -> `ctrl.list`; `asyncHandler(fn)` -> `fn`.
        if (callee?.type === "MemberExpression" && memberName(callee) === "bind") {
          target = unwrapExpression(callee.object);
        } else {
          target = unwrapExpression(target.arguments?.[0]);
        }
        continue;
      }
      break;
    }
    if (!target) return undefined;
    const name = identifierName(target);
    if (name) {
      const binding = imports.get(name);
      if (binding) {
        return binding.imported === "*"
          ? { kind: "import", module: binding.module, imported: "default" }
          : { kind: "import", module: binding.module, imported: binding.imported };
      }
      return { kind: "local", name };
    }
    if (target.type === "MemberExpression") {
      const member = memberName(target);
      const object = identifierName(target.object);
      if (!member || !object) return undefined;
      const binding = imports.get(object);
      if (binding) {
        return binding.imported === "*"
          ? { kind: "import", module: binding.module, imported: member }
          : { kind: "import", module: binding.module, imported: binding.imported, member };
      }
      const className = instances.get(object);
      if (className) {
        const classBinding = imports.get(className);
        return classBinding && classBinding.imported !== "*"
          ? {
              kind: "import",
              module: classBinding.module,
              imported: classBinding.imported,
              member,
            }
          : { kind: "local", name: `${className}.${member}` };
      }
      if (localClasses.has(object)) return { kind: "local", name: `${object}.static.${member}` };
    }
    return undefined;
  };

  /** Where a mounted child points, or null when it is not a router reference. */
  const routerRef = (node: AstNode | undefined): JsRouterRef | null => {
    const target = unwrapExpression(node);
    const module = requireModule(target);
    if (module !== null) return { kind: "module", module, imported: "*" };
    const name = identifierName(target);
    if (name) {
      const binding = imports.get(name);
      if (binding) return { kind: "module", module: binding.module, imported: binding.imported };
      return { kind: "local", name };
    }
    if (target?.type === "MemberExpression") {
      const member = memberName(target);
      const object = identifierName(target.object);
      const binding = object ? imports.get(object) : undefined;
      if (member && binding?.imported === "*") {
        return { kind: "module", module: binding.module, imported: member };
      }
    }
    return null;
  };

  const sourceText = (node: AstNode) => source.slice(node.start, node.end);

  /** `X.route("/p")` at the base of a `.get(...).post(...)` chain. */
  const routeChainBase = (node: AstNode | undefined): { receiver: string; path: string } | null => {
    const call = unwrapExpression(node);
    if (call?.type !== "CallExpression") return null;
    const callee = unwrapExpression(call.callee);
    if (callee?.type !== "MemberExpression") return null;
    const property = memberName(callee);
    if (property === "route") {
      const receiver = identifierName(callee.object);
      const routePath = stringValue(call.arguments?.[0]);
      return receiver && routePath !== null ? { receiver, path: routePath } : null;
    }
    return property && EXPRESS_METHODS.has(property) ? routeChainBase(callee.object) : null;
  };

  const addExpressRoute = (
    receiver: string,
    method: string,
    routePath: string,
    args: AstNode[],
    line: number,
  ) => {
    const handlerNode = args[args.length - 1];
    express.routes.push({
      framework: routerFrameworks.get(receiver) ?? (importsExpress ? "express" : "hono"),
      receiver,
      method: method === "all" ? "ANY" : method.toUpperCase(),
      path: routePath,
      line,
      handler: handlerRef(handlerNode),
      handlerText: handlerNode ? shortCode(sourceText(handlerNode), 80) : undefined,
      middleware: args
        .slice(0, -1)
        .map((arg) => shortCode(sourceText(arg), 60))
        .filter((text) => text.length > 0),
    });
  };

  /** The call at the start of a `Router().use(a).use(b)` chain. */
  const chainBase = (node: AstNode | undefined): AstNode | undefined => {
    let current = unwrapExpression(node);
    for (;;) {
      if (current?.type !== "CallExpression") return current;
      const callee = unwrapExpression(current.callee);
      if (callee?.type !== "MemberExpression" || memberName(callee) !== "use") return current;
      current = unwrapExpression(callee.object);
    }
  };
  /**
   * Locals made by another package (`const redis = createClient()`, `new Redis()`,
   * `axios.create()`): their `.get("/key", fn)` is a client call, not a route.
   */
  const packageClients = new Set<string>();
  const createdByPackage = (init: AstNode | undefined): boolean => {
    let target = unwrapExpression(init);
    if (target?.type === "AwaitExpression") target = unwrapExpression(target.argument);
    if (target?.type !== "CallExpression" && target?.type !== "NewExpression") return false;
    let callee = unwrapExpression(target.callee);
    while (callee?.type === "MemberExpression") callee = unwrapExpression(callee.object);
    const binding = callee ? imports.get(identifierName(callee) ?? "") : undefined;
    return Boolean(
      binding &&
      binding.module !== "express" &&
      binding.module !== "hono" &&
      !/^(?:\.|\/|@\/|~\/|#)/.test(binding.module),
    );
  };
  /** The framework of each router variable. */
  const routerFrameworks = new Map<string, "express" | "hono">();
  /** Router-creating calls at the base of a chain -> the name the router is known by. */
  const chainedRouters = new Map<AstNode | undefined, string>();
  /** Registers `const api = Router().use(...)` or `export default Router().use(...)`. */
  const noteRouter = (name: string, init: AstNode | undefined): boolean => {
    const base = chainBase(init);
    const kind = routerKind(base);
    if (!kind) return false;
    express.routers.set(name, kind);
    chainedRouters.set(base, name);
    return true;
  };

  /** `new Hono()` with `Hono` imported from hono. */
  const isHonoCreator = (node: AstNode | undefined): boolean => {
    const target = unwrapExpression(node);
    if (target?.type !== "NewExpression") return false;
    const binding = imports.get(identifierName(target.callee) ?? "");
    return Boolean(
      binding &&
      binding.imported === "Hono" &&
      (binding.module === "hono" || binding.module.startsWith("hono/")),
    );
  };
  /**
   * `const api = new Hono().basePath("/api")` (own prefix) or `const v1 = app.basePath("/v1")`
   * (a view of `app` whose routes land under `/v1`, kept as a mount of `app`).
   */
  const noteHonoRouter = (name: string, init: AstNode | undefined): boolean => {
    let target = unwrapExpression(init);
    const prefixes: string[] = [];
    while (target?.type === "CallExpression") {
      const callee = unwrapExpression(target.callee);
      if (callee?.type !== "MemberExpression" || memberName(callee) !== "basePath") return false;
      const prefix = prefixValue(target.arguments?.[0], source, true);
      if (prefix === null) return false;
      prefixes.unshift(prefix);
      target = unwrapExpression(callee.object);
    }
    if (isHonoCreator(target)) {
      express.routers.set(name, "app");
      routerFrameworks.set(name, "hono");
      if (prefixes.length) express.prefixes.set(name, joinRoutePath(...prefixes));
      return true;
    }
    const parent = identifierName(target);
    if (parent && prefixes.length && routerFrameworks.get(parent) === "hono") {
      express.routers.set(name, "router");
      routerFrameworks.set(name, "hono");
      express.mounts.push({
        parent,
        prefix: joinRoutePath(...prefixes),
        child: { kind: "local", name },
        line: lineOf(target!.start),
      });
      return true;
    }
    return false;
  };
  /** The variable at the base of a Hono chain: `app.get("/a", h).post("/b", h)` -> `app`. */
  const honoChainReceiver = (node: AstNode | undefined): string | null => {
    let current = unwrapExpression(node);
    while (current?.type === "CallExpression") {
      const callee = unwrapExpression(current.callee);
      const property = callee?.type === "MemberExpression" ? memberName(callee) : null;
      if (!property || !(HONO_CHAIN_METHODS.has(property) || EXPRESS_METHODS.has(property))) {
        return null;
      }
      current = unwrapExpression(callee!.object);
    }
    const name = identifierName(current);
    return name && routerFrameworks.get(name) === "hono" ? name : null;
  };

  walk(program, (node) => {
    if ((importsExpress || importsHono) && node.type === "VariableDeclarator") {
      const name = identifierName(node.id);
      if (!name) return;
      if (importsHono && noteHonoRouter(name, node.init)) return;
      if (importsExpress && noteRouter(name, node.init)) {
        routerFrameworks.set(name, "express");
        return;
      }
      if (createdByPackage(node.init)) packageClients.add(name);
      return;
    }
    if (importsExpress && node.type === "ExportDefaultDeclaration") {
      if (noteRouter("<default export>", node.declaration)) {
        express.exports.set("default", "<default export>");
      }
      return;
    }
    if (node.type === "AssignmentExpression" && node.operator === "=") {
      // module.exports = router / exports.orders = router / module.exports = { orders }
      const left = unwrapExpression(node.left);
      const right = unwrapExpression(node.right);
      if (left?.type !== "MemberExpression") return;
      const leftText = sourceText(left).replace(/\s+/g, "");
      const rightName = identifierName(right);
      if (
        leftText === "module.exports" &&
        importsExpress &&
        noteRouter("<module.exports>", right)
      ) {
        express.exports.set("default", "<module.exports>");
        express.exports.set("*", "<module.exports>");
        facts.exportNames.add("default");
        return;
      }
      if (leftText === "module.exports") {
        if (rightName) {
          express.exports.set("default", rightName);
          express.exports.set("*", rightName);
        } else if (right?.type === "ObjectExpression") {
          for (const prop of right.properties ?? []) {
            const key = identifierName(prop.key) ?? stringValue(prop.key);
            const value = identifierName(prop.value);
            if (key && value) express.exports.set(key, value);
          }
        }
        facts.exportNames.add("default");
        return;
      }
      const match = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(leftText);
      if (match && rightName) express.exports.set(match[1]!, rightName);
      return;
    }
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      if (callee?.type !== "MemberExpression") return;
      const property = memberName(callee);
      if (!property) return;
      const args = (node.arguments ?? []) as AstNode[];
      if (importsNest && property === "setGlobalPrefix") {
        const prefix = prefixValue(args[0], source, true);
        if (prefix !== null) facts.nest.globalPrefixes.push(prefix);
        return;
      }
      if (!importsExpress && !importsHono) return;
      if (importsHono && property === "route" && args.length === 2) {
        // Hono: app.route("/books", books) mounts a sub-app.
        const parent = identifierName(callee.object) ?? honoChainReceiver(callee.object);
        const prefix = prefixValue(args[0], source, true);
        const ref = routerRef(args[1]);
        if (parent && prefix !== null && ref) {
          express.mounts.push({ parent, prefix, child: ref, line: lineOf(node.start) });
        }
        return;
      }
      if (importsHono && property === "on" && args.length >= 3) {
        // Hono: app.on("PURGE", "/cache", h) and app.on(["GET", "POST"], ["/a", "/b"], h).
        const receiver = identifierName(callee.object) ?? honoChainReceiver(callee.object);
        const methods = stringList(args[0]);
        const paths = stringList(args[1]);
        if (!receiver || routerFrameworks.get(receiver) !== "hono" || !methods || !paths) return;
        if (!isHandlerLike(args[args.length - 1])) return;
        for (const method of methods) {
          for (const routePath of paths) {
            addExpressRoute(
              receiver,
              method.toLowerCase(),
              routePath,
              args.slice(2),
              lineOf(node.start),
            );
          }
        }
        return;
      }
      const base = chainBase(callee.object);
      const receiver =
        identifierName(callee.object) ?? identifierName(base) ?? chainedRouters.get(base);
      if (property === "use" && receiver) {
        // Only a literal or template can be told apart from a middleware argument.
        const prefix = prefixValue(args[0], source, false);
        const children = prefix !== null ? args.slice(1) : args;
        for (const child of children) {
          const ref = routerRef(child);
          if (ref) {
            express.mounts.push({
              parent: receiver,
              prefix: prefix ?? "",
              child: ref,
              line: lineOf(node.start),
            });
          }
        }
        return;
      }
      if (!EXPRESS_METHODS.has(property)) return;
      if (receiver) {
        if (args.length < 2 || !isHandlerLike(args[args.length - 1])) return;
        const routePath = stringValue(args[0]);
        if (routePath === null || !(routePath.startsWith("/") || routePath === "*")) return;
        // An imported receiver (`axios.get("/x", options)`) is a client, not a router.
        if (
          (imports.has(receiver) || packageClients.has(receiver)) &&
          !express.routers.has(receiver)
        ) {
          return;
        }
        addExpressRoute(receiver, property, routePath, args.slice(1), lineOf(node.start));
        return;
      }
      const honoReceiver = importsHono ? honoChainReceiver(callee.object) : null;
      if (honoReceiver) {
        if (args.length < 2 || !isHandlerLike(args[args.length - 1])) return;
        const routePath = stringValue(args[0]);
        if (routePath === null || !(routePath.startsWith("/") || routePath === "*")) return;
        addExpressRoute(honoReceiver, property, routePath, args.slice(1), lineOf(node.start));
        return;
      }
      const chain = routeChainBase(callee.object);
      if (chain && args.length >= 1) {
        addExpressRoute(chain.receiver, property, chain.path, args, lineOf(node.start));
      }
    }
  });

  if (importsNest) collectNestRoutes(program, imports, lineOf, facts.nest.routes);
  return facts;
}

function collectNestRoutes(
  program: AstNode,
  imports: Map<string, JsImport>,
  lineOf: (offset: number) => number,
  routes: NestRoute[],
): void {
  /** The `@nestjs/common` export a decorator name is bound to. */
  const nestName = (decorator: AstNode): { name: string; args: AstNode[] } | null => {
    const expression = unwrapExpression(decorator.expression);
    const call = expression?.type === "CallExpression" ? expression : null;
    const local = identifierName(call ? call.callee : expression);
    if (!local) return null;
    const binding = imports.get(local);
    if (!binding || binding.module !== "@nestjs/common") return null;
    return { name: binding.imported, args: (call?.arguments ?? []) as AstNode[] };
  };
  walk(program, (node) => {
    if (node.type !== "ClassDeclaration" && node.type !== "ClassExpression") return;
    const className = node.id?.name;
    if (!className) return;
    let prefixes: string[] | null = null;
    for (const decorator of node.decorators ?? []) {
      const decorated = nestName(decorator);
      if (decorated?.name !== "Controller") continue;
      const arg = unwrapExpression(decorated.args[0]);
      if (!arg) prefixes = [""];
      else if (arg.type === "ObjectExpression") {
        const pathProp = (arg.properties ?? []).find(
          (prop: AstNode) => identifierName(prop.key) === "path",
        );
        prefixes = pathProp ? stringList(pathProp.value) : [""];
      } else prefixes = stringList(arg);
    }
    if (!prefixes) return;
    for (const member of node.body?.body ?? []) {
      if (member.type !== "MethodDefinition" || member.kind !== "method") continue;
      const methodName = identifierName(member.key);
      if (!methodName) continue;
      for (const decorator of member.decorators ?? []) {
        const decorated = nestName(decorator);
        const method = decorated ? NEST_METHOD_DECORATORS[decorated.name] : undefined;
        if (!decorated || !method) continue;
        const paths = decorated.args.length === 0 ? [""] : stringList(decorated.args[0]);
        if (!paths) continue;
        for (const prefix of prefixes) {
          for (const methodPath of paths) {
            routes.push({
              method,
              path: joinRoutePath(prefix, methodPath),
              line: lineOf(member.start),
              handlerName: member.static
                ? `${className}.static.${methodName}`
                : `${className}.${methodName}`,
            });
          }
        }
      }
    }
  });
}

// ── Next.js ──

export interface NextRouteFile {
  kind: "app-route" | "app-page" | "pages-api" | "pages-page";
  path: string;
}

/**
 * Classifies a file inside a Next.js project (`projectDir` holds its package.json) as an App
 * Router handler or page, or a Pages Router handler or page, with its URL path. Returns null
 * for every other file.
 */
export function classifyNextFile(projectDir: string, filePath: string): NextRouteFile | null {
  const rel = projectDir ? path.posix.relative(projectDir, filePath) : filePath;
  if (rel.startsWith("..") || !JS_ROUTE_EXTENSIONS.test(rel) || /\.d\.[cm]?ts$/.test(rel)) {
    return null;
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)) return null;
  const parts = rel.split("/");
  const rootIndex = parts[0] === "src" ? 1 : 0;
  const root = parts[rootIndex];
  const rest = parts.slice(rootIndex + 1);
  if (rest.length === 0) return null;
  const fileName = rest[rest.length - 1]!;
  const stem = fileName.replace(JS_ROUTE_EXTENSIONS, "");

  if (root === "app") {
    if (stem !== "route" && stem !== "page") return null;
    const segments: string[] = [];
    for (const segment of rest.slice(0, -1)) {
      // Private folders and intercepted routes are not URLs of their own.
      if (segment.startsWith("_") || /^\(\.{1,3}\)/.test(segment)) return null;
      // Route groups and parallel-route slots do not appear in the URL.
      if (/^\(.*\)$/.test(segment) || segment.startsWith("@")) continue;
      segments.push(segment);
    }
    return {
      kind: stem === "route" ? "app-route" : "app-page",
      path: joinRoutePath(...segments),
    };
  }
  if (root === "pages") {
    const segments = [...rest.slice(0, -1), stem];
    if (segments.some((segment) => segment.startsWith("_"))) return null;
    if (segments[segments.length - 1] === "index") segments.pop();
    return {
      kind: segments[0] === "api" ? "pages-api" : "pages-page",
      path: joinRoutePath(...segments),
    };
  }
  return null;
}

// ── FastAPI ──

interface PyStatement {
  /** Original source of the statement. */
  text: string;
  /** Same span with comments and string contents blanked (offsets match `text`). */
  blanked: string;
  line: number;
  indent: number;
}

function pythonStatements(source: string): PyStatement[] {
  const blanked = blankPythonTrivia(source);
  const statements: PyStatement[] = [];
  let depth = 0;
  let start = -1;
  let line = 1;
  let startLine = 1;
  const push = (end: number) => {
    if (start < 0) return;
    const blankedText = blanked.slice(start, end);
    if (blankedText.trim()) {
      const lineStart = blanked.lastIndexOf("\n", start - 1) + 1;
      statements.push({
        text: source.slice(start, end),
        blanked: blankedText,
        line: startLine,
        indent: start - lineStart,
      });
    }
    start = -1;
  };
  for (let index = 0; index < blanked.length; index++) {
    const char = blanked[index]!;
    if (char === "\n") {
      const trailing = blanked.slice(start < 0 ? index : start, index).trimEnd();
      if (depth <= 0 && !trailing.endsWith("\\")) push(index);
      line++;
      continue;
    }
    if (start < 0 && char.trim()) {
      start = index;
      startLine = line;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
  }
  push(blanked.length);
  return statements;
}

/** Splits the argument list that starts at `open` (an opening parenthesis) at top-level commas. */
function pythonArguments(statement: PyStatement, open: number): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let argStart = open + 1;
  for (let index = open; index < statement.blanked.length; index++) {
    const char = statement.blanked[index]!;
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      depth--;
      if (depth === 0) {
        const last = statement.text.slice(argStart, index).trim();
        if (last) args.push(last);
        return args;
      }
    } else if (char === "," && depth === 1) {
      args.push(statement.text.slice(argStart, index).trim());
      argStart = index + 1;
    }
  }
  return null;
}

function pythonString(text: string): string | null {
  const fstring = /^(?:[fF][rR]?|[rR][fF])(?:"([^"\\\n]*)"|'([^'\\\n]*)')$/.exec(text.trim());
  if (fstring) {
    // f"{settings.API_V1_STR}/items" -> "${settings.API_V1_STR}/items"
    return (fstring[1] ?? fstring[2] ?? "").replace(/\{([^{}]*)\}/g, (_, code: string) =>
      codeSegment(code.split(/[!:=]/)[0] ?? code),
    );
  }
  const match =
    /^[rRuU]?(?:"""([\s\S]*)"""|'''([\s\S]*)'''|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')$/.exec(
      text.trim(),
    );
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? match[4] ?? null;
}

/** A prefix argument: a string, or a dotted name that becomes a placeholder segment. */
function pythonPrefix(text: string): string | null {
  const value = pythonString(text);
  if (value !== null) return value;
  return /^[A-Za-z_][\w.]*$/.test(text.trim()) ? codeSegment(text.trim()) : null;
}

function pythonStringList(text: string): string[] | null {
  const trimmed = text.trim();
  const single = pythonString(trimmed);
  if (single !== null) return [single];
  const list = /^[[(]([\s\S]*)[\])]$/.exec(trimmed);
  if (!list) return null;
  const items = list[1]!
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const values = items.map(pythonString);
  return values.every((value) => value !== null) ? (values as string[]) : null;
}

/** Positional arguments and keyword arguments of one call. */
function splitPythonArgs(args: string[]): { positional: string[]; keywords: Map<string, string> } {
  const positional: string[] = [];
  const keywords = new Map<string, string>();
  for (const arg of args) {
    const keyword = /^([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]*)$/.exec(arg);
    if (keyword) keywords.set(keyword[1]!, keyword[2]!);
    else positional.push(arg);
  }
  return { positional, keywords };
}

/** A router or app reference inside `include_router(...)`, `register_blueprint(...)` or `mount(...)`. */
export type PyRouterRef =
  | { kind: "name"; name: string }
  | { kind: "attr"; base: string; attr: string };

export type PythonFramework = "fastapi" | "flask";

export interface FastApiRoute {
  framework: PythonFramework;
  receiver: string;
  method: string;
  path: string;
  /** Line of the first decorator (or of the `add_url_rule` call). */
  line: number;
  /** Line of the `def`. */
  defLine: number;
  functionName: string;
  className?: string;
  /** Set for `add_url_rule(view_func=...)`: the view named there instead of a decorated `def`. */
  handler?: RouteHandlerRef;
  expandMethods?: boolean;
}

export interface FastApiInclude {
  framework: PythonFramework;
  parent: string;
  child: PyRouterRef;
  /**
   * The prefix the include adds. FastAPI adds it in front of the router's own prefix; Flask's
   * `url_prefix=` replaces the blueprint's own, and null means the call gave none.
   */
  prefix: string | null;
  line: number;
}

export interface PythonRouteFacts {
  /** FastAPI and Flask apps, `APIRouter`s and Flask `Blueprint`s, with their own prefix. */
  routers: Map<string, { kind: "app" | "router"; prefix: string; framework: PythonFramework }>;
  routes: FastApiRoute[];
  includes: FastApiInclude[];
  /** Import bindings: local -> module and imported name (`*` for a module import). */
  imports: Map<string, { module: string; imported: string }>;
}

/** One import binding, as the parse cache stores it (`ImportBinding`). */
export interface RouteImportBinding {
  local: string;
  module: string;
  imported: string;
  scopeStart?: number;
}

function moduleImports(
  bindings: RouteImportBinding[],
): Map<string, { module: string; imported: string }> {
  const imports = new Map<string, { module: string; imported: string }>();
  for (const binding of bindings) {
    if (binding.local && binding.scopeStart === undefined) {
      imports.set(binding.local, { module: binding.module, imported: binding.imported });
    }
  }
  // Flask app factories import their blueprints inside `create_app()`: a function-local
  // import counts when no module-level import has the same name.
  for (const binding of bindings) {
    if (binding.local && binding.scopeStart !== undefined && !imports.has(binding.local)) {
      imports.set(binding.local, { module: binding.module, imported: binding.imported });
    }
  }
  return imports;
}

/** `pkg` + `.mod` -> `pkg.mod`; `.` + `views` -> `.views`. */
function joinModule(module: string, name: string): string {
  return module.endsWith(".") ? `${module}${name}` : `${module}.${name}`;
}

/**
 * A handler reference for a Python view written as `fn`, `views.fn`, `views.OrderView.as_view()`
 * or `OrderView.as_view()`. `expand` is set for class-based views.
 */
export function pythonHandlerRef(
  text: string,
  imports: Map<string, { module: string; imported: string }>,
): { handler: RouteHandlerRef; expand: boolean } | null {
  const trimmed = text.trim();
  const asView = /^([A-Za-z_][\w.]*)\s*\.\s*as_view\s*\(/.exec(trimmed);
  const dotted = asView ? asView[1]! : trimmed;
  if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*$/.test(dotted)) return null;
  const parts = dotted.split(".");
  const [first, ...rest] = parts as [string, ...string[]];
  const binding = imports.get(first);
  const expand = Boolean(asView);
  if (!binding) {
    return rest.length <= 1
      ? { handler: { kind: "local", name: rest.length ? `${first}.${rest[0]}` : first }, expand }
      : null;
  }
  if (binding.imported === "*") {
    if (rest.length === 0) return null;
    return {
      handler: {
        kind: "python",
        candidates: [
          { module: binding.module, name: rest[0]!, ...(rest[1] ? { member: rest[1] } : {}) },
        ],
      },
      expand,
    };
  }
  if (rest.length === 0) {
    return {
      handler: { kind: "python", candidates: [{ module: binding.module, name: binding.imported }] },
      expand,
    };
  }
  // `from . import views` then `views.fn`: `views` is usually a module, else a class.
  return {
    handler: {
      kind: "python",
      candidates: [
        {
          module: joinModule(binding.module, binding.imported),
          name: rest[0]!,
          ...(rest[1] ? { member: rest[1] } : {}),
        },
        { module: binding.module, name: binding.imported, member: rest[0]! },
      ],
    },
    expand,
  };
}

/** The statement's text from `offset` on, as a statement of its own (for nested calls). */
function subStatement(statement: PyStatement, start: number, end: number): PyStatement {
  return {
    text: statement.text.slice(start, end),
    blanked: statement.blanked.slice(start, end),
    line: statement.line + (statement.text.slice(0, start).match(/\n/g)?.length ?? 0),
    indent: 0,
  };
}

/** Splits the bracketed list that opens at `open` into its top-level elements. */
function pythonListElements(statement: PyStatement, open: number): PyStatement[] {
  const elements: PyStatement[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < statement.blanked.length; index++) {
    const char = statement.blanked[index]!;
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      depth--;
      if (depth === 0) {
        if (statement.blanked.slice(start, index).trim()) {
          elements.push(subStatement(statement, start, index));
        }
        return elements;
      }
    } else if (char === "," && depth === 1) {
      if (statement.blanked.slice(start, index).trim()) {
        elements.push(subStatement(statement, start, index));
      }
      start = index + 1;
    }
  }
  return elements;
}

/**
 * Collects FastAPI and Flask apps, routers, routes and includes from one Python file.
 * `bindings` are the file's import bindings when the caller already has them (the parse cache
 * does); otherwise they are read from the source.
 */
export function extractPythonRouteFacts(
  source: string,
  bindings: RouteImportBinding[] = extractPythonBindings(source),
): PythonRouteFacts {
  const facts: PythonRouteFacts = {
    routers: new Map(),
    routes: [],
    includes: [],
    imports: moduleImports(bindings),
  };
  /** The export of `pkg` a dotted callee names (`FastAPI`, `fastapi.APIRouter`, `flask.Blueprint`). */
  const packageName = (callee: string, pkg: string): string | null => {
    const parts = callee.split(".");
    const binding = facts.imports.get(parts[0]!);
    if (!binding || !(binding.module === pkg || binding.module.startsWith(`${pkg}.`))) {
      return null;
    }
    if (parts.length === 1) return binding.imported === "*" ? null : binding.imported;
    return binding.imported === "*" ? parts[parts.length - 1]! : null;
  };
  const usesModule = (pkg: string) =>
    [...facts.imports.values()].some(
      (binding) => binding.module === pkg || binding.module.startsWith(`${pkg}.`),
    );
  const fileFramework: PythonFramework =
    usesModule("flask") && !usesModule("fastapi") ? "flask" : "fastapi";
  const frameworkOf = (receiver: string): PythonFramework =>
    facts.routers.get(receiver)?.framework ?? fileFramework;

  const statements = pythonStatements(source);
  const classStack: Array<{ name: string; indent: number }> = [];
  let pending: Array<{
    framework: PythonFramework;
    receiver: string;
    method: string;
    path: string;
    line: number;
  }> = [];
  for (const statement of statements) {
    const head = statement.blanked.trimStart();
    while (classStack.length > 0 && classStack[classStack.length - 1]!.indent >= statement.indent) {
      classStack.pop();
    }
    const offset = statement.blanked.length - head.length;

    if (head.startsWith("@")) {
      const decorator = /^@\s*([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*\(/.exec(head);
      if (!decorator) continue;
      const [, receiver, method] = decorator;
      const framework = frameworkOf(receiver!);
      const isRoute = framework === "flask" ? method === "route" : method === "api_route";
      if (!FASTAPI_METHODS.has(method!) && !isRoute) continue;
      const args = pythonArguments(statement, offset + decorator[0].length - 1);
      if (!args) continue;
      const { positional, keywords } = splitPythonArgs(args);
      const routePath = pythonString(
        positional[0] ?? keywords.get(framework === "flask" ? "rule" : "path") ?? "",
      );
      if (routePath === null) continue;
      const methods = isRoute
        ? (pythonStringList(keywords.get("methods") ?? '["GET"]') ?? [])
        : [method!];
      for (const name of methods) {
        pending.push({
          framework,
          receiver: receiver!,
          method: name.toUpperCase(),
          path: routePath,
          line: statement.line,
        });
      }
      continue;
    }

    const def = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(head);
    if (def) {
      const className = classStack[classStack.length - 1]?.name;
      for (const route of pending) {
        facts.routes.push({
          ...route,
          defLine: statement.line,
          functionName: def[1]!,
          ...(className ? { className } : {}),
        });
      }
      pending = [];
      continue;
    }
    pending = [];

    const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(head);
    if (classMatch) {
      classStack.push({ name: classMatch[1]!, indent: statement.indent });
      continue;
    }

    const assignment = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*([A-Za-z_][\w.]*)\s*\(/.exec(head);
    if (assignment) {
      const fastapi = packageName(assignment[2]!, "fastapi");
      const flask = packageName(assignment[2]!, "flask");
      const args = () => {
        const list = pythonArguments(statement, offset + assignment[0].length - 1) ?? [];
        return splitPythonArgs(list).keywords;
      };
      if (fastapi === "FastAPI" || fastapi === "APIRouter") {
        const prefix =
          fastapi === "APIRouter" ? (pythonPrefix(args().get("prefix") ?? `""`) ?? "") : "";
        facts.routers.set(assignment[1]!, {
          kind: fastapi === "FastAPI" ? "app" : "router",
          prefix,
          framework: "fastapi",
        });
      } else if (flask === "Flask" || flask === "Blueprint") {
        const prefix =
          flask === "Blueprint" ? (pythonPrefix(args().get("url_prefix") ?? `""`) ?? "") : "";
        facts.routers.set(assignment[1]!, {
          kind: flask === "Flask" ? "app" : "router",
          prefix,
          framework: "flask",
        });
      }
      continue;
    }

    const call =
      /^([A-Za-z_]\w*)\s*\.\s*(include_router|register_blueprint|mount|add_url_rule)\s*\(/.exec(
        head,
      );
    if (!call) continue;
    const [, receiver, method] = call;
    const args = pythonArguments(statement, offset + call[0].length - 1);
    if (!args) continue;
    const { positional, keywords } = splitPythonArgs(args);

    if (method === "add_url_rule") {
      // Flask: app.add_url_rule("/x", view_func=fn) / ("/x", "name", View.as_view("name"))
      const rule = pythonString(positional[0] ?? keywords.get("rule") ?? "");
      const viewText = keywords.get("view_func") ?? positional[2];
      const view = viewText ? pythonHandlerRef(viewText, facts.imports) : null;
      if (rule === null || !view) continue;
      const methods = keywords.has("methods")
        ? (pythonStringList(keywords.get("methods")!) ?? [])
        : [view.expand ? "ANY" : "GET"];
      for (const name of methods) {
        facts.routes.push({
          framework: "flask",
          receiver: receiver!,
          method: name.toUpperCase(),
          path: rule,
          line: statement.line,
          defLine: statement.line,
          functionName: viewText!.trim(),
          handler: view.handler,
          ...(view.expand ? { expandMethods: true } : {}),
        });
      }
      continue;
    }

    const isMount = method === "mount";
    const framework: PythonFramework = method === "register_blueprint" ? "flask" : "fastapi";
    const childText =
      (isMount
        ? (positional[1] ?? keywords.get("app"))
        : (positional[0] ?? keywords.get(framework === "flask" ? "blueprint" : "router"))) ?? "";
    let prefix: string | null;
    if (isMount) prefix = pythonString(positional[0] ?? keywords.get("path") ?? "");
    else if (framework === "flask") {
      prefix = keywords.has("url_prefix") ? pythonPrefix(keywords.get("url_prefix")!) : null;
    } else prefix = pythonPrefix(keywords.get("prefix") ?? '""');
    const childMatch = /^([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?$/.exec(childText.trim());
    if (!childMatch || (prefix === null && framework !== "flask")) continue;
    facts.includes.push({
      framework,
      parent: receiver!,
      child: childMatch[2]
        ? { kind: "attr", base: childMatch[1]!, attr: childMatch[2] }
        : { kind: "name", name: childMatch[1]! },
      prefix,
      line: statement.line,
    });
  }
  return facts;
}

// ── Django ──

export interface DjangoPattern {
  /** The route as written, with a `re_path` regex turned into a path. */
  route: string;
  line: number;
  handler?: RouteHandlerRef;
  handlerText?: string;
  expandMethods?: boolean;
  /** `include("app.urls")` (a module path) or `include(app.urls)` (a dotted name). */
  include?: { module: string } | { dotted: string };
}

/** One `router.register(prefix, ViewSet)` call. */
export interface DrfRegistration {
  /** The prefix as a route (`articles`, `users/<user_pk>/posts`). */
  prefix: string;
  line: number;
  /** The viewset, as the URLconf names it. */
  viewset: RouteHandlerRef | null;
  viewsetText: string;
}

export interface DjangoUrlFacts {
  patterns: DjangoPattern[];
  /** Django REST framework routers built at module level, by variable name. */
  drfRouters: Map<string, DrfRegistration[]>;
  /** `router.urls` mounted into `urlpatterns`: the router's dotted name under `route`. */
  routerMounts: Array<{ route: string; router: string; line: number }>;
  imports: Map<string, { module: string; imported: string }>;
}

/**
 * A `re_path` regex as a route: anchors dropped, `(?P<pk>\d+)` -> `<pk>`, other groups ->
 * `<param>`. A regex with other syntax is kept as written.
 */
export function djangoRegexRoute(regex: string): string {
  return regex
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\/\?$/, "/")
    .replace(/\(\?P<([A-Za-z_]\w*)>[^()]*(?:\([^()]*\)[^()]*)*\)/g, "<$1>")
    .replace(/\((?!\?)[^()]*\)/g, "<param>")
    .replace(/\\\//g, "/");
}

/**
 * Records a module-level `router = DefaultRouter()` or `router.register(prefix, ViewSet)`.
 * Returns true when the statement was one of them.
 */
function collectDrfRouter(statement: PyStatement, facts: DjangoUrlFacts): boolean {
  const head = statement.blanked.trimStart();
  const offset = statement.blanked.length - head.length;
  const created = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*((?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*))\s*\(/.exec(
    head,
  );
  if (created) {
    // DefaultRouter, SimpleRouter and routers built on them. Nested routers
    // (drf-nested-routers) add a parent lookup to every path, so they are left out.
    if (!/Router$/.test(created[3]!) || /^Nested/.test(created[3]!)) return false;
    facts.drfRouters.set(created[1]!, []);
    return true;
  }
  const register = /^([A-Za-z_]\w*)\s*\.\s*register\s*\(/.exec(head);
  if (!register) return false;
  const registrations = facts.drfRouters.get(register[1]!);
  if (!registrations) return false;
  const args = pythonArguments(statement, offset + register[0].length - 1);
  if (!args) return true;
  const { positional, keywords } = splitPythonArgs(args);
  const prefix = pythonString(positional[0] ?? keywords.get("prefix") ?? "");
  const viewsetText = (positional[1] ?? keywords.get("viewset") ?? "").trim();
  if (prefix === null || !viewsetText) return true;
  registrations.push({
    prefix: djangoRegexRoute(prefix),
    line: statement.line,
    viewset: pythonHandlerRef(viewsetText, facts.imports)?.handler ?? null,
    viewsetText: viewsetText.replace(/\s+/g, " ").slice(0, 80),
  });
  return true;
}

/** Collects the `urlpatterns` of a Django URLconf: routes with their views, and includes. */
export function extractDjangoUrlFacts(
  source: string,
  bindings: RouteImportBinding[] = extractPythonBindings(source),
): DjangoUrlFacts {
  const facts: DjangoUrlFacts = {
    patterns: [],
    drfRouters: new Map(),
    routerMounts: [],
    imports: moduleImports(bindings),
  };
  // Module-level pattern lists by name: `urlpatterns`, and lists it includes by name
  // (`_patterns = [...]` then `path(BASE_PATH, include(_patterns))`).
  type ListEntry =
    | { kind: "pattern"; pattern: DjangoPattern }
    | { kind: "mount"; route: string; router: string; line: number };
  const lists = new Map<string, ListEntry[]>();
  const entriesOf = (name: string) => {
    let entries = lists.get(name);
    if (!entries) lists.set(name, (entries = []));
    return entries;
  };
  for (const statement of pythonStatements(source)) {
    if (statement.indent !== 0) continue;
    if (collectDrfRouter(statement, facts)) continue;
    const head = /^([A-Za-z_]\w*)\s*(?::[^=]+)?\+?=\s*/.exec(statement.blanked);
    if (!head) continue;
    const listName = head[1]!;
    const rest = statement.blanked.slice(head[0].length);
    const named = listName === "urlpatterns";
    if (!named && !/^[[(]/.test(rest.trimStart()) && !/\.urls\b/.test(rest)) continue;
    const entries = entriesOf(listName);
    // `urlpatterns += router.urls`, `urlpatterns = [...] + router.urls`
    for (const concat of statement.blanked.matchAll(/(?:=|\+)\s*([A-Za-z_][\w.]*)\.urls\b/g)) {
      entries.push({ kind: "mount", route: "", router: concat[1]!, line: statement.line });
    }
    // The first list or tuple, inside a wrapping call (`format_suffix_patterns([...])`).
    let open = head[0].length;
    while (open < statement.blanked.length) {
      const char = statement.blanked[open]!;
      if (char === "[") break;
      if (char === "(" && !/[\w.]$/.test(statement.blanked.slice(0, open).trimEnd())) break;
      open++;
    }
    if (open >= statement.blanked.length) continue;
    for (const element of pythonListElements(statement, open)) {
      const elementHead = element.blanked.trimStart();
      const offset = element.blanked.length - elementHead.length;
      const splat = /^\*\s*([A-Za-z_][\w.]*)\.urls\s*$/.exec(elementHead);
      if (splat) {
        entries.push({ kind: "mount", route: "", router: splat[1]!, line: element.line });
        continue;
      }
      const call = /^(path|re_path|url)\s*\(/.exec(elementHead);
      if (!call) continue;
      const args = pythonArguments(element, offset + call[0].length - 1);
      if (!args || args.length < 2) continue;
      const { positional, keywords } = splitPythonArgs(args);
      // A route computed in code (`settings.BASE_PATH`) becomes a placeholder segment.
      const raw = pythonPrefix(positional[0] ?? keywords.get("route") ?? "");
      if (raw === null) continue;
      const route = call[1] === "path" ? raw : djangoRegexRoute(raw);
      const viewText = (positional[1] ?? keywords.get("view") ?? "").trim();
      const include = /^include\s*\(\s*([\s\S]*)\)$/.exec(viewText);
      if (include) {
        const target = include[1]!
          .split(",")[0]!
          .trim()
          .replace(/^\(\s*/, "");
        const module = pythonString(target);
        if (module !== null) {
          entries.push({
            kind: "pattern",
            pattern: { route, line: element.line, include: { module } },
          });
        } else if (/^[A-Za-z_][\w.]*$/.test(target)) {
          // `include(router.urls)`: a DRF router when the name resolves to one.
          const router = /^([A-Za-z_][\w.]*)\.urls$/.exec(target);
          if (router && router[1] !== "admin.site") {
            entries.push({ kind: "mount", route, router: router[1]!, line: element.line });
          }
          entries.push({
            kind: "pattern",
            pattern: { route, line: element.line, include: { dotted: target } },
          });
        }
        continue;
      }
      // `admin.site.urls` and `router.urls` are URLconfs of their own, not views.
      if (/\.urls$/.test(viewText)) continue;
      const view = pythonHandlerRef(viewText, facts.imports);
      entries.push({
        kind: "pattern",
        pattern: {
          route,
          line: element.line,
          ...(view ? { handler: view.handler } : {}),
          handlerText: viewText.replace(/\s+/g, " ").slice(0, 80),
          ...(view?.expand ? { expandMethods: true } : {}),
        },
      });
    }
  }

  // Flatten from `urlpatterns`, following includes of the file's own lists.
  const expand = (name: string, prefix: string, seen: Set<string>) => {
    for (const entry of lists.get(name) ?? []) {
      if (entry.kind === "mount") {
        facts.routerMounts.push({ ...entry, route: `${prefix}/${entry.route}` });
        continue;
      }
      const { pattern } = entry;
      const local =
        pattern.include && "dotted" in pattern.include && lists.has(pattern.include.dotted)
          ? pattern.include.dotted
          : null;
      if (local) {
        if (!seen.has(local)) {
          expand(local, `${prefix}/${pattern.route}`, new Set([...seen, local]));
        }
        continue;
      }
      facts.patterns.push(prefix ? { ...pattern, route: `${prefix}/${pattern.route}` } : pattern);
    }
  };
  expand("urlpatterns", "", new Set(["urlpatterns"]));
  return facts;
}

// ── Django REST framework viewsets ──

/** A viewset `@action`: its own path segment and the methods it answers. */
export interface DrfExtraAction {
  name: string;
  detail: boolean;
  urlPath: string;
  /** HTTP method -> method name (`@action` itself, then `@<action>.mapping.<verb>`). */
  methods: Array<{ method: string; handler: string }>;
  line: number;
}

/** What one Python class declares that a DRF router reads. */
export interface PyClassFacts {
  line: number;
  /** Base classes as written (`viewsets.ModelViewSet`). */
  bases: string[];
  /** Methods defined in the class body. */
  methods: Set<string>;
  actions: DrfExtraAction[];
  /** Class-level `name = "string"` attributes (`lookup_field`). */
  attributes: Map<string, string>;
}

/** Classes of one Python file with their bases, methods, `@action`s and string attributes. */
export function extractPythonClasses(source: string): Map<string, PyClassFacts> {
  const classes = new Map<string, PyClassFacts>();
  const stack: Array<{ facts: PyClassFacts; indent: number; bodyIndent?: number }> = [];
  let pending: Array<
    | { kind: "action"; detail: boolean; methods: string[]; urlPath: string | null; line: number }
    | { kind: "mapping"; action: string; method: string }
  > = [];
  for (const statement of pythonStatements(source)) {
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= statement.indent) stack.pop();
    const head = statement.blanked.trimStart();
    const offset = statement.blanked.length - head.length;
    const top = stack[stack.length - 1];
    if (top && top.bodyIndent === undefined) top.bodyIndent = statement.indent;
    const member = top !== undefined && top.bodyIndent === statement.indent;

    const classMatch = /^class\s+([A-Za-z_]\w*)\s*(\()?/.exec(head);
    if (classMatch) {
      const args = classMatch[2]
        ? (pythonArguments(statement, offset + classMatch[0].length - 1) ?? [])
        : [];
      const facts: PyClassFacts = {
        line: statement.line,
        bases: splitPythonArgs(args).positional.map((base) => base.replace(/\s+/g, "")),
        methods: new Set(),
        actions: [],
        attributes: new Map(),
      };
      if (!classes.has(classMatch[1]!)) classes.set(classMatch[1]!, facts);
      stack.push({ facts, indent: statement.indent });
      pending = [];
      continue;
    }
    if (!member) continue;
    const facts = top.facts;

    if (head.startsWith("@")) {
      const mapping = /^@\s*([A-Za-z_]\w*)\s*\.\s*mapping\s*\.\s*([a-z]+)\b/.exec(head);
      if (mapping) {
        pending.push({ kind: "mapping", action: mapping[1]!, method: mapping[2]!.toUpperCase() });
        continue;
      }
      const action =
        /^@\s*(?:[A-Za-z_]\w*\s*\.\s*)?(action|detail_route|list_route)\b\s*(\()?/.exec(head);
      if (!action) continue;
      const args = action[2]
        ? (pythonArguments(statement, offset + action[0].length - 1) ?? [])
        : [];
      const { keywords } = splitPythonArgs(args);
      const detail =
        action[1] === "detail_route" ||
        (action[1] === "action" && keywords.get("detail")?.trim() === "True");
      const methods = pythonStringList(keywords.get("methods") ?? '["get"]') ?? ["get"];
      const urlPath = keywords.has("url_path") ? pythonString(keywords.get("url_path")!) : null;
      pending.push({ kind: "action", detail, methods, urlPath, line: statement.line });
      continue;
    }

    const def = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(head);
    if (def) {
      const name = def[1]!;
      facts.methods.add(name);
      for (const decorator of pending) {
        if (decorator.kind === "action") {
          facts.actions.push({
            name,
            detail: decorator.detail,
            urlPath: djangoRegexRoute(decorator.urlPath ?? name),
            methods: decorator.methods.map((method) => ({
              method: method.toUpperCase(),
              handler: name,
            })),
            line: decorator.line,
          });
        } else {
          facts.actions
            .find((action) => action.name === decorator.action)
            ?.methods.push({ method: decorator.method, handler: name });
        }
      }
      pending = [];
      continue;
    }
    pending = [];
    const attribute = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)\s*([\s\S]*)$/.exec(
      statement.text.trim(),
    );
    if (attribute) {
      const value = pythonString(attribute[2]!);
      if (value !== null) facts.attributes.set(attribute[1]!, value);
    }
  }
  return classes;
}

/** Router actions of a viewset in the order DRF lists them, with the route each sits on. */
const DRF_LIST_ACTIONS: Array<[string, string]> = [
  ["GET", "list"],
  ["POST", "create"],
];
const DRF_DETAIL_ACTIONS: Array<[string, string]> = [
  ["GET", "retrieve"],
  ["PUT", "update"],
  ["PATCH", "partial_update"],
  ["DELETE", "destroy"],
];

/** Actions the DRF base classes provide, for a base that is not a workspace class. */
const DRF_BASE_ACTIONS: Record<string, string[]> = {
  ModelViewSet: ["list", "create", "retrieve", "update", "partial_update", "destroy"],
  ReadOnlyModelViewSet: ["list", "retrieve"],
  ListModelMixin: ["list"],
  CreateModelMixin: ["create"],
  RetrieveModelMixin: ["retrieve"],
  UpdateModelMixin: ["update", "partial_update"],
  DestroyModelMixin: ["destroy"],
};

/** Where a viewset's action comes from: a workspace class, or a DRF base class. */
type DrfActionOwner = { filePath: string; className: string } | { inherited: string };

interface DrfViewSet {
  filePath: string;
  className: string;
  actions: Map<string, DrfActionOwner>;
  extra: Map<string, DrfExtraAction & { owner: { filePath: string; className: string } }>;
  lookup: string;
}

// ── Mount prefixes ──

/**
 * Full prefixes for every router key, given the mounts that point at it: a router mounted
 * nowhere gets `[""]`; a router mounted under several parents gets one prefix per path.
 * Cycles and fan-out are bounded.
 */
export function computeMountPrefixes(
  keys: Iterable<string>,
  incoming: Map<string, Array<{ parent: string; prefix: string }>>,
  /** The prefix of a router that nothing mounts (its own prefix); "" by default. */
  rootPrefix: (key: string) => string = () => "",
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const visiting = new Set<string>();
  const resolve = (key: string): string[] => {
    const cached = result.get(key);
    if (cached) return cached;
    const parents = incoming.get(key);
    if (!parents?.length) {
      const root = [rootPrefix(key)];
      result.set(key, root);
      return root;
    }
    if (visiting.has(key)) return [rootPrefix(key)];
    visiting.add(key);
    const prefixes = new Set<string>();
    for (const { parent, prefix } of parents) {
      for (const parentPrefix of resolve(parent)) {
        if (prefixes.size >= MAX_PREFIXES) break;
        prefixes.add(joinRoutePath(parentPrefix, prefix));
      }
    }
    visiting.delete(key);
    const list = prefixes.size > 0 ? [...prefixes] : [""];
    result.set(key, list);
    return list;
  };
  for (const key of keys) resolve(key);
  return result;
}

// ── Workspace assembly ──

export interface RouteSourceFile {
  filePath: string;
  language: string;
  /** Module specifiers the parse cache already recorded for the file. */
  importPaths: string[];
  /** Import bindings from the parse cache, when it has them (Python). */
  importBindings?: RouteImportBinding[];
}

export interface ExtractWorkspaceRoutesInput {
  files: RouteSourceFile[];
  /** Workspace-relative paths of every indexed file (package.json included). */
  allPaths: Set<string>;
  readFile(filePath: string): Promise<string | null>;
  /** JS/TS module specifier -> workspace file, as the graph resolves imports. */
  resolveJsModule(fromFile: string, specifier: string): string | null;
  /** Python module path (`.routers.orders`, `app.api`) -> workspace file. */
  resolvePythonModule(fromFile: string, modulePath: string): string | null;
}

const JS_LANGUAGES = new Set(["javascript", "jsx", "typescript", "tsx"]);

/** Nearest ancestor directory of `filePath` (or "") whose package.json depends on `next`. */
function nextProjectFinder(
  allPaths: Set<string>,
  readFile: (filePath: string) => Promise<string | null>,
) {
  const cache = new Map<string, Promise<boolean>>();
  const isNextProject = (dir: string): Promise<boolean> => {
    let cached = cache.get(dir);
    if (!cached) {
      cached = (async () => {
        const manifest = dir ? `${dir}/package.json` : "package.json";
        const hasConfig = ["js", "mjs", "cjs", "ts", "mts"].some((ext) =>
          allPaths.has(dir ? `${dir}/next.config.${ext}` : `next.config.${ext}`),
        );
        if (hasConfig) return true;
        if (!allPaths.has(manifest)) return false;
        const text = await readFile(manifest);
        if (!text) return false;
        try {
          const json = JSON.parse(text);
          return Boolean(json?.dependencies?.next ?? json?.devDependencies?.next);
        } catch {
          return false;
        }
      })();
      cache.set(dir, cached);
    }
    return cached;
  };
  return async (filePath: string): Promise<string | null> => {
    let dir = path.posix.dirname(filePath);
    for (;;) {
      const key = dir === "." ? "" : dir;
      if (await isNextProject(key)) return key;
      if (!key) return null;
      dir = path.posix.dirname(key);
    }
  };
}

/** Nearest ancestor directory holding a package.json, for scoping NestJS global prefixes. */
function packageDirOf(allPaths: Set<string>, filePath: string): string {
  let dir = path.posix.dirname(filePath);
  for (;;) {
    const key = dir === "." ? "" : dir;
    if (allPaths.has(key ? `${key}/package.json` : "package.json") || !key) return key;
    dir = path.posix.dirname(key);
  }
}

const routeFileCandidate = (filePath: string) =>
  /(?:^|\/)(?:app|pages)\//.test(filePath) && JS_ROUTE_EXTENSIONS.test(filePath);

/** Finds every route the supported frameworks declare in the workspace. */
export async function extractWorkspaceRoutes(
  input: ExtractWorkspaceRoutesInput,
): Promise<RouteDeclaration[]> {
  const routes: RouteDeclaration[] = [];
  const findNextProject = nextProjectFinder(input.allPaths, input.readFile);
  const jsFacts = new Map<string, JsRouteFacts>();
  const pyFacts = new Map<string, PythonRouteFacts>();
  const djangoFacts = new Map<string, DjangoUrlFacts>();
  const nextFiles = new Map<string, NextRouteFile>();

  // Pick the files worth reading from what the parse cache already knows, then read them
  // in parallel batches.
  const candidates: Array<{ file: RouteSourceFile; nextFile: NextRouteFile | null }> = [];
  for (const file of input.files) {
    if (JS_LANGUAGES.has(file.language)) {
      const usesFramework = file.importPaths.some(
        (specifier) =>
          specifier === "express" ||
          specifier === "hono" ||
          specifier.startsWith("hono/") ||
          specifier.startsWith("@nestjs/"),
      );
      let nextFile: NextRouteFile | null = null;
      if (routeFileCandidate(file.filePath)) {
        const project = await findNextProject(file.filePath);
        if (project !== null) nextFile = classifyNextFile(project, file.filePath);
      }
      if (usesFramework || nextFile) candidates.push({ file, nextFile });
    } else if (
      file.language === "python" &&
      (/(?:^|\/)urls\.py$/.test(file.filePath) ||
        file.importPaths.some((specifier) =>
          /^(?:fastapi|flask)(?:\.|$)|^django\.(?:urls|conf\.urls)(?:\.|$)|^rest_framework(?:\.routers)?$/.test(
            specifier,
          ),
        ))
    ) {
      candidates.push({ file, nextFile: null });
    }
  }
  for (let index = 0; index < candidates.length; index += READ_BATCH) {
    const batch = candidates.slice(index, index + READ_BATCH);
    const sources = await Promise.all(batch.map(({ file }) => input.readFile(file.filePath)));
    batch.forEach(({ file, nextFile }, offset) => {
      const source = sources[offset];
      if (source === null || source === undefined) return;
      if (file.language === "python") {
        const bindings = file.importBindings ?? extractPythonBindings(source);
        if (
          /(?:^|\/)urls\.py$/.test(file.filePath) ||
          file.importPaths.some((specifier) =>
            /^django\.|^rest_framework(?:\.routers)?$/.test(specifier),
          )
        ) {
          djangoFacts.set(file.filePath, extractDjangoUrlFacts(source, bindings));
        }
        if (file.importPaths.some((specifier) => /^(?:fastapi|flask)(?:\.|$)/.test(specifier))) {
          pyFacts.set(file.filePath, extractPythonRouteFacts(source, bindings));
        }
        return;
      }
      const facts = extractJsRouteFacts(file.filePath, source);
      if (!facts) return;
      jsFacts.set(file.filePath, facts);
      if (nextFile) nextFiles.set(file.filePath, nextFile);
    });
  }

  // A file that only builds a router (`require("express").Router()` inline) may not
  // import express at the top level: follow mounts into the modules they point at.
  const jsFiles = new Map(
    input.files
      .filter((file) => JS_LANGUAGES.has(file.language))
      .map((file) => [file.filePath, file]),
  );
  const pending = [...jsFacts.keys()];
  while (pending.length > 0) {
    const fromFile = pending.pop()!;
    for (const mount of jsFacts.get(fromFile)?.express.mounts ?? []) {
      if (mount.child.kind !== "module") continue;
      const target = input.resolveJsModule(fromFile, mount.child.module);
      if (!target || jsFacts.has(target) || !jsFiles.has(target)) continue;
      const source = await input.readFile(target);
      const facts = source === null ? null : extractJsRouteFacts(target, source);
      if (!facts) continue;
      jsFacts.set(target, facts);
      pending.push(target);
    }
  }

  // Next.js: the file system is the router.
  for (const [filePath, nextFile] of nextFiles) {
    const facts = jsFacts.get(filePath)!;
    if (nextFile.kind === "app-route") {
      for (const method of HTTP_METHODS) {
        if (!facts.exportNames.has(method)) continue;
        routes.push({
          framework: "nextjs",
          kind: "handler",
          method,
          path: nextFile.path,
          filePath,
          line: 1,
          handler: { kind: "export", name: method },
          handlerText: method,
        });
      }
    } else if (facts.exportNames.has("default")) {
      routes.push({
        framework: "nextjs",
        kind: nextFile.kind === "pages-api" ? "handler" : "page",
        method: nextFile.kind === "pages-api" ? "ANY" : "GET",
        path: nextFile.path,
        filePath,
        line: 1,
        handler: { kind: "export", name: "default" },
        handlerText: "default export",
      });
    }
  }

  // Express: routers, mounts across files, then one route per mount prefix.
  const routerKey = (filePath: string, name: string) => `${filePath}\0${name}`;
  const resolveRouterRef = (fromFile: string, ref: JsRouterRef): string | null => {
    if (ref.kind === "local") return routerKey(fromFile, ref.name);
    const target = input.resolveJsModule(fromFile, ref.module);
    const targetFacts = target ? jsFacts.get(target) : undefined;
    if (!target || !targetFacts) return null;
    const exported =
      targetFacts.express.exports.get(ref.imported) ??
      (ref.imported === "*" ? targetFacts.express.exports.get("default") : undefined) ??
      (ref.imported === "default" ? targetFacts.express.exports.get("*") : undefined);
    return exported ? routerKey(target, exported) : null;
  };
  const incoming = new Map<string, Array<{ parent: string; prefix: string }>>();
  const keys = new Set<string>();
  for (const [filePath, facts] of jsFacts) {
    for (const route of facts.express.routes) keys.add(routerKey(filePath, route.receiver));
    for (const mount of facts.express.mounts) {
      const child = resolveRouterRef(filePath, mount.child);
      if (!child) continue;
      const parent = routerKey(filePath, mount.parent);
      keys.add(child);
      keys.add(parent);
      const list = incoming.get(child) ?? [];
      // A Hono sub-app's own basePath sits under the mount prefix.
      const [childFile, childName] = child.split("\0") as [string, string];
      const childOwn = jsFacts.get(childFile)?.express.prefixes.get(childName) ?? "";
      list.push({ parent, prefix: joinRoutePath(mount.prefix, childOwn) });
      incoming.set(child, list);
    }
  }
  const prefixes = computeMountPrefixes(keys, incoming, (key) => {
    const [file, name] = key.split("\0") as [string, string];
    return jsFacts.get(file)?.express.prefixes.get(name) ?? "";
  });
  for (const [filePath, facts] of jsFacts) {
    for (const route of facts.express.routes) {
      const key = routerKey(filePath, route.receiver);
      const mounted = incoming.has(key) || facts.express.routers.get(route.receiver) === "app";
      for (const prefix of prefixes.get(key) ?? [""]) {
        routes.push({
          framework: route.framework,
          kind: "handler",
          method: route.method,
          path: joinRoutePath(prefix, route.path),
          filePath,
          line: route.line,
          ...(route.handler ? { handler: route.handler } : {}),
          ...(route.handlerText ? { handlerText: route.handlerText } : {}),
          ...(route.middleware.length ? { middleware: route.middleware } : {}),
          ...(mounted ? {} : { unmounted: true }),
        });
      }
    }
  }

  // NestJS: controller routes, with the package's global prefix when it sets exactly one.
  const globalPrefixByPackage = new Map<string, Set<string>>();
  for (const [filePath, facts] of jsFacts) {
    for (const prefix of facts.nest.globalPrefixes) {
      const pkg = packageDirOf(input.allPaths, filePath);
      const set = globalPrefixByPackage.get(pkg) ?? new Set<string>();
      set.add(prefix);
      globalPrefixByPackage.set(pkg, set);
    }
  }
  for (const [filePath, facts] of jsFacts) {
    if (facts.nest.routes.length === 0) continue;
    const globals = globalPrefixByPackage.get(packageDirOf(input.allPaths, filePath));
    const globalPrefix = globals?.size === 1 ? [...globals][0]! : "";
    for (const route of facts.nest.routes) {
      routes.push({
        framework: "nestjs",
        kind: "handler",
        method: route.method,
        path: joinRoutePath(globalPrefix, route.path),
        filePath,
        line: route.line,
        handler: { kind: "local", name: route.handlerName, line: route.line },
        handlerText: route.handlerName,
      });
    }
  }

  // FastAPI and Flask: routers and blueprints included across modules.
  const resolvePyRef = (fromFile: string, ref: PyRouterRef): string | null => {
    const facts = pyFacts.get(fromFile);
    if (!facts) return null;
    if (ref.kind === "name") {
      if (facts.routers.has(ref.name)) return routerKey(fromFile, ref.name);
      const binding = facts.imports.get(ref.name);
      if (!binding || binding.imported === "*") return null;
      const target = input.resolvePythonModule(fromFile, binding.module);
      return target ? routerKey(target, binding.imported) : null;
    }
    const binding = facts.imports.get(ref.base);
    if (!binding) return null;
    const modulePath =
      binding.imported === "*" ? binding.module : joinModule(binding.module, binding.imported);
    const target = input.resolvePythonModule(fromFile, modulePath);
    return target ? routerKey(target, ref.attr) : null;
  };
  const ownPrefix = (key: string): string => {
    const [file, name] = key.split("\0") as [string, string];
    return pyFacts.get(file)?.routers.get(name)?.prefix ?? "";
  };
  const pyIncoming = new Map<string, Array<{ parent: string; prefix: string }>>();
  const pyKeys = new Set<string>();
  for (const [filePath, facts] of pyFacts) {
    for (const name of facts.routers.keys()) pyKeys.add(routerKey(filePath, name));
    for (const include of facts.includes) {
      const child = resolvePyRef(filePath, include.child);
      if (!child) continue;
      // FastAPI adds the include prefix in front of the router's own; Flask's url_prefix
      // replaces the blueprint's own, which applies when the call gives none.
      const prefix =
        include.framework === "flask"
          ? (include.prefix ?? ownPrefix(child))
          : joinRoutePath(include.prefix ?? "", ownPrefix(child));
      const list = pyIncoming.get(child) ?? [];
      list.push({ parent: routerKey(filePath, include.parent), prefix });
      pyIncoming.set(child, list);
      pyKeys.add(child);
    }
  }
  const pyPrefixes = computeMountPrefixes(pyKeys, pyIncoming, ownPrefix);
  for (const [filePath, facts] of pyFacts) {
    for (const route of facts.routes) {
      const key = routerKey(filePath, route.receiver);
      const router = facts.routers.get(route.receiver);
      const mounted = pyIncoming.has(key) || router?.kind === "app";
      // Mount prefixes already hold each router's own prefix.
      for (const prefix of pyPrefixes.get(key) ?? [router?.prefix ?? ""]) {
        routes.push({
          framework: route.framework,
          kind: "handler",
          method: route.method === "ANY" ? "ANY" : route.method,
          path: joinRoutePath(prefix, route.path),
          filePath,
          line: route.line,
          handler: route.handler ?? {
            kind: "local",
            name: route.className ? `${route.className}.${route.functionName}` : route.functionName,
            line: route.defLine,
          },
          handlerText: route.functionName,
          ...(mounted ? {} : { unmounted: true }),
          ...(route.expandMethods ? { expandMethods: true } : {}),
        });
      }
    }
  }

  // Django: URLconfs included into each other.
  const resolveDjangoInclude = (
    fromFile: string,
    include: NonNullable<DjangoPattern["include"]>,
  ): string | null => {
    if ("module" in include) return input.resolvePythonModule(fromFile, include.module);
    const facts = djangoFacts.get(fromFile);
    const [first, ...rest] = include.dotted.split(".") as [string, ...string[]];
    const binding = facts?.imports.get(first);
    if (!binding) return input.resolvePythonModule(fromFile, include.dotted);
    const base =
      binding.imported === "*" ? binding.module : joinModule(binding.module, binding.imported);
    return input.resolvePythonModule(
      fromFile,
      rest.length ? joinModule(base, rest.join(".")) : base,
    );
  };
  // Follow includes and router imports into modules that were not read yet (a DRF
  // `api/urls.py` that imports only a custom router class, a `routers.py`).
  const pythonFiles = new Map(
    input.files.filter((file) => file.language === "python").map((file) => [file.filePath, file]),
  );
  const djangoPending = [...djangoFacts.keys()];
  while (djangoPending.length > 0) {
    const fromFile = djangoPending.pop()!;
    const facts = djangoFacts.get(fromFile)!;
    const targets = [
      ...facts.patterns.flatMap((pattern) =>
        pattern.include ? [resolveDjangoInclude(fromFile, pattern.include)] : [],
      ),
      ...facts.routerMounts.map(
        (mount) =>
          resolvePythonName(input.resolvePythonModule, fromFile, facts.imports, mount.router)
            ?.filePath ?? null,
      ),
    ];
    for (const target of targets) {
      if (!target || djangoFacts.has(target) || !pythonFiles.has(target)) continue;
      const source = await input.readFile(target);
      if (source === null) continue;
      const bindings = pythonFiles.get(target)!.importBindings ?? extractPythonBindings(source);
      djangoFacts.set(target, extractDjangoUrlFacts(source, bindings));
      djangoPending.push(target);
    }
  }
  const djangoIncoming = new Map<string, Array<{ parent: string; prefix: string }>>();
  for (const [filePath, facts] of djangoFacts) {
    for (const pattern of facts.patterns) {
      if (!pattern.include) continue;
      const child = resolveDjangoInclude(filePath, pattern.include);
      if (!child || !djangoFacts.has(child)) continue;
      const list = djangoIncoming.get(child) ?? [];
      list.push({ parent: filePath, prefix: pattern.route });
      djangoIncoming.set(child, list);
    }
  }
  const djangoPrefixes = computeMountPrefixes(djangoFacts.keys(), djangoIncoming);
  for (const [filePath, facts] of djangoFacts) {
    for (const pattern of facts.patterns) {
      if (pattern.include) continue;
      for (const prefix of djangoPrefixes.get(filePath) ?? [""]) {
        routes.push({
          framework: "django",
          kind: "handler",
          method: "ANY",
          path: joinRoutePath(prefix, pattern.route),
          filePath,
          line: pattern.line,
          ...(pattern.handler ? { handler: pattern.handler } : {}),
          ...(pattern.handlerText ? { handlerText: pattern.handlerText } : {}),
          ...(pattern.expandMethods ? { expandMethods: true } : {}),
        });
      }
    }
  }

  routes.push(...(await drfRoutes(input, djangoFacts, djangoPrefixes)));
  return routes;
}

/** Module path after an import binding, for `name.rest` names. */
function bindingModule(binding: { module: string; imported: string }, rest: string[]): string {
  const base =
    binding.imported === "*" ? binding.module : joinModule(binding.module, binding.imported);
  return rest.length ? joinModule(base, rest.join(".")) : base;
}

/** A dotted Python name in `fromFile` -> the workspace file that defines it and its name there. */
function resolvePythonName(
  resolvePythonModule: ExtractWorkspaceRoutesInput["resolvePythonModule"],
  fromFile: string,
  imports: Map<string, { module: string; imported: string }>,
  dotted: string,
): { filePath: string; name: string } | null {
  const parts = dotted.split(".");
  const name = parts.pop()!;
  if (parts.length === 0) {
    const binding = imports.get(name);
    if (!binding) return { filePath: fromFile, name };
    if (binding.imported === "*") return null;
    const filePath = resolvePythonModule(fromFile, binding.module);
    return filePath ? { filePath, name: binding.imported } : null;
  }
  const [first, ...rest] = parts as [string, ...string[]];
  const binding = imports.get(first);
  if (!binding) return null;
  const filePath = resolvePythonModule(fromFile, bindingModule(binding, rest));
  return filePath ? { filePath, name } : null;
}

/**
 * Django REST framework: each router `urls` mounted into a URLconf, expanded into the list,
 * detail and `@action` routes of every viewset registered on it. A router that no URLconf
 * mounts still lists its routes, marked unmounted.
 */
async function drfRoutes(
  input: ExtractWorkspaceRoutesInput,
  djangoFacts: Map<string, DjangoUrlFacts>,
  djangoPrefixes: Map<string, string[]>,
): Promise<RouteDeclaration[]> {
  const routes: RouteDeclaration[] = [];
  if (![...djangoFacts.values()].some((facts) => facts.drfRouters.size > 0)) return routes;

  const pythonFiles = new Map(
    input.files.filter((file) => file.language === "python").map((file) => [file.filePath, file]),
  );
  const resolveName = (
    fromFile: string,
    imports: Map<string, { module: string; imported: string }>,
    dotted: string,
  ) => resolvePythonName(input.resolvePythonModule, fromFile, imports, dotted);
  // Routers: the file and variable each `router.urls` mount points at.
  const resolveRouter = (fromFile: string, dotted: string) => {
    const facts = djangoFacts.get(fromFile);
    if (!facts) return null;
    if (!dotted.includes(".") && facts.drfRouters.has(dotted)) {
      return { filePath: fromFile, name: dotted };
    }
    const target = resolveName(fromFile, facts.imports, dotted);
    return target && djangoFacts.get(target.filePath)?.drfRouters.has(target.name) ? target : null;
  };
  const mounts = new Map<string, Array<{ prefix: string }>>();
  for (const [filePath, facts] of djangoFacts) {
    for (const mount of facts.routerMounts) {
      const router = resolveRouter(filePath, mount.router);
      if (!router) continue;
      const key = `${router.filePath}\0${router.name}`;
      const list = mounts.get(key) ?? [];
      for (const prefix of djangoPrefixes.get(filePath) ?? [""]) {
        const full = joinRoutePath(prefix, mount.route);
        if (list.length < MAX_PREFIXES && !list.some((entry) => entry.prefix === full)) {
          list.push({ prefix: full });
        }
      }
      mounts.set(key, list);
    }
  }

  // Viewset classes, read once per file.
  const classCache = new Map<
    string,
    Promise<{
      classes: Map<string, PyClassFacts>;
      imports: Map<string, { module: string; imported: string }>;
    } | null>
  >();
  const classesOf = (filePath: string) => {
    let cached = classCache.get(filePath);
    if (!cached) {
      cached = (async () => {
        const source = await input.readFile(filePath);
        if (source === null) return null;
        const bindings = pythonFiles.get(filePath)?.importBindings ?? extractPythonBindings(source);
        return { classes: extractPythonClasses(source), imports: moduleImports(bindings) };
      })();
      classCache.set(filePath, cached);
    }
    return cached;
  };
  /** Actions, extra actions and lookup of a class, following its bases (first base wins). */
  const analyzed = new Map<string, Promise<DrfViewSet | null>>();
  const analyze = (
    filePath: string,
    className: string,
    ancestors: ReadonlySet<string> = new Set(),
  ): Promise<DrfViewSet | null> => {
    const key = `${filePath}\0${className}`;
    // A class that is its own base, directly or through others, adds nothing.
    if (ancestors.has(key) || ancestors.size >= 8) return Promise.resolve(null);
    let cached = analyzed.get(key);
    if (!cached) {
      cached = analyzeClass(filePath, className, new Set([...ancestors, key]));
      analyzed.set(key, cached);
    }
    return cached;
  };
  const analyzeClass = async (
    filePath: string,
    className: string,
    ancestors: ReadonlySet<string>,
  ): Promise<DrfViewSet | null> => {
    const file = await classesOf(filePath);
    const facts = file?.classes.get(className);
    if (!file || !facts) return null;
    const result: DrfViewSet = {
      filePath,
      className,
      actions: new Map(),
      extra: new Map(),
      lookup: "",
    };
    for (const base of [...facts.bases].reverse()) {
      const baseName = base.split(".").pop()!;
      const target = resolveName(filePath, file.imports, base);
      const inherited = target ? await analyze(target.filePath, target.name, ancestors) : null;
      if (inherited) {
        for (const [action, owner] of inherited.actions) result.actions.set(action, owner);
        for (const [name, action] of inherited.extra) result.extra.set(name, action);
        if (inherited.lookup) result.lookup = inherited.lookup;
      } else {
        for (const action of DRF_BASE_ACTIONS[baseName] ?? []) {
          result.actions.set(action, { inherited: baseName });
        }
      }
    }
    for (const [, action] of [...DRF_LIST_ACTIONS, ...DRF_DETAIL_ACTIONS]) {
      if (facts.methods.has(action)) result.actions.set(action, { filePath, className });
    }
    for (const action of facts.actions) {
      result.extra.set(action.name, { ...action, owner: { filePath, className } });
    }
    const lookup = facts.attributes.get("lookup_url_kwarg") ?? facts.attributes.get("lookup_field");
    if (lookup) result.lookup = lookup;
    return result;
  };
  const viewsetOf = async (fromFile: string, ref: RouteHandlerRef | null) => {
    if (!ref) return null;
    if (ref.kind === "local") {
      return ref.name.includes(".") ? null : analyze(fromFile, ref.name);
    }
    if (ref.kind !== "python") return null;
    for (const candidate of ref.candidates) {
      if (candidate.member) continue;
      const filePath = input.resolvePythonModule(fromFile, candidate.module);
      if (!filePath) continue;
      const viewset = await analyze(filePath, candidate.name);
      if (viewset) return viewset;
    }
    return null;
  };

  for (const [filePath, facts] of djangoFacts) {
    for (const [name, registrations] of facts.drfRouters) {
      const routerMounts = mounts.get(`${filePath}\0${name}`);
      const prefixes = routerMounts?.map((mount) => mount.prefix) ?? [""];
      for (const registration of registrations) {
        const viewset = await viewsetOf(filePath, registration.viewset);
        const base = {
          framework: "drf" as const,
          kind: "handler" as const,
          filePath,
          line: registration.line,
          ...(routerMounts ? {} : { unmounted: true }),
        };
        for (const prefix of prefixes) {
          const listPath = joinRoutePath(prefix, registration.prefix);
          if (!viewset) {
            // The viewset is not a workspace class: one route per path, any method.
            for (const routePath of [listPath, joinRoutePath(listPath, "<pk>")]) {
              routes.push({
                ...base,
                method: "ANY",
                path: routePath,
                ...(registration.viewset ? { handler: registration.viewset } : {}),
                handlerText: registration.viewsetText,
              });
            }
            continue;
          }
          const detailPath = joinRoutePath(listPath, `<${viewset.lookup || "pk"}>`);
          const push = (method: string, routePath: string, action: string) => {
            const owner = viewset.actions.get(action);
            if (!owner) return;
            routes.push({
              ...base,
              method,
              path: routePath,
              handler:
                "inherited" in owner
                  ? { kind: "symbol", filePath: viewset.filePath, name: viewset.className }
                  : {
                      kind: "symbol",
                      filePath: owner.filePath,
                      name: owner.className,
                      member: action,
                    },
              handlerText: `${viewset.className}.${action}`,
              ...("inherited" in owner
                ? { note: `${action}() inherited from ${owner.inherited}` }
                : {}),
            });
          };
          for (const [method, action] of DRF_LIST_ACTIONS) push(method, listPath, action);
          for (const [method, action] of DRF_DETAIL_ACTIONS) push(method, detailPath, action);
          for (const action of viewset.extra.values()) {
            const routePath = joinRoutePath(action.detail ? detailPath : listPath, action.urlPath);
            for (const { method, handler } of action.methods) {
              routes.push({
                ...base,
                method,
                path: routePath,
                handler: {
                  kind: "symbol",
                  filePath: action.owner.filePath,
                  name: action.owner.className,
                  member: handler,
                },
                handlerText: `${viewset.className}.${handler}`,
              });
            }
          }
        }
      }
    }
  }
  return routes;
}
