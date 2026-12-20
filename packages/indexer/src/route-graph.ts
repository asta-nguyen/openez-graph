import crypto from "node:crypto";

import { extractWorkspaceRoutes, type RouteDeclaration } from "./routes";

/** The parts of a parsed file the route pass reads. */
interface RouteParsedFile {
  language: string | null;
  importPaths: string[];
  importBindings?: Array<{ local: string; module: string; imported: string; scopeStart?: number }>;
  definedSymbols: Array<{ name: string; startLine?: number; endLine?: number }>;
}

export interface RouteGraphInput {
  /** Workspace-relative paths of every indexed file (package.json and next.config.* included). */
  documentPaths: Iterable<string>;
  parsedFiles: Map<string, RouteParsedFile>;
  /** Reads one indexed file within its size limit, or null when it cannot be read. */
  readDocument(relativePath: string): Promise<string | null>;
  resolveModuleSpecifier(fromFile: string, specifier: string): string | null;
  resolvePythonModule(fromFile: string, modulePath: string): string | null;
  resolveUniqueModuleExport(
    moduleFile: string,
    exportName: string,
  ): { filePath: string; symbolName: string } | null;
  symbolNodeIdsByFileAndName: Map<string, string>;
  fileNodeIdsByPath: Map<string, string>;
}

export interface RouteGraph {
  nodes: Array<{
    id: string;
    input: { type: string; label: string; metadata: string };
  }>;
  edges: Array<{ fromNodeId: string; toNodeId: string; type: string; metadata?: string }>;
}

/** Methods a class-based view can define, in the order routes list them. */
const VIEW_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

/** Last name segment of a symbol label: `OrdersController.findOne` -> `findOne`. */
function shortName(label: string): string {
  return label.split(/::|\./).pop() ?? label;
}

/**
 * Finds the workspace's web routes and turns them into `route` nodes (`GET /orders/:id`),
 * with `handled_by` edges to the handler symbols and `declares_route` edges from the files
 * that declare them. Routes that share method and path become one node that lists each
 * definition.
 */
export async function buildRouteGraph(input: RouteGraphInput): Promise<RouteGraph> {
  const files = [...input.parsedFiles].map(([filePath, parsed]) => ({
    filePath,
    language: parsed.language ?? "",
    importPaths: parsed.importPaths,
    ...(parsed.language === "python" && parsed.importBindings
      ? { importBindings: parsed.importBindings }
      : {}),
  }));
  const declarations = await extractWorkspaceRoutes({
    files,
    allPaths: new Set(input.documentPaths),
    readFile: input.readDocument,
    resolveJsModule: input.resolveModuleSpecifier,
    resolvePythonModule: input.resolvePythonModule,
  });

  const symbolAt = (filePath: string, symbolName: string) =>
    input.parsedFiles.get(filePath)?.definedSymbols.find((symbol) => symbol.name === symbolName);

  const resolveHandler = (
    declaration: RouteDeclaration,
  ): { filePath: string; symbolName: string } | null => {
    const handler = declaration.handler;
    if (!handler || handler.kind === "inline") return null;
    const has = (filePath: string, symbolName: string) =>
      input.symbolNodeIdsByFileAndName.has(`${filePath}\0${symbolName}`);
    if (handler.kind === "local") {
      if (has(declaration.filePath, handler.name)) {
        return { filePath: declaration.filePath, symbolName: handler.name };
      }
      // Symbol names differ by language (Python methods, decorated functions): fall back
      // to the symbol with the same short name that starts between the declaration and
      // the handler's own line.
      if (handler.line === undefined) return null;
      const wanted = shortName(handler.name);
      const low = Math.min(declaration.line, handler.line);
      const symbol = input.parsedFiles
        .get(declaration.filePath)
        ?.definedSymbols.find(
          (candidate) =>
            typeof candidate.startLine === "number" &&
            candidate.startLine >= low &&
            candidate.startLine <= handler.line! &&
            shortName(candidate.name) === wanted,
        );
      return symbol && has(declaration.filePath, symbol.name)
        ? { filePath: declaration.filePath, symbolName: symbol.name }
        : null;
    }
    if (handler.kind === "export") {
      const resolved = input.resolveUniqueModuleExport(declaration.filePath, handler.name);
      if (resolved && has(resolved.filePath, resolved.symbolName)) return resolved;
      return has(declaration.filePath, handler.name)
        ? { filePath: declaration.filePath, symbolName: handler.name }
        : null;
    }
    if (handler.kind === "symbol") {
      const names = handler.member
        ? [`${handler.name}.${handler.member}`, `${handler.name}::${handler.member}`]
        : [handler.name];
      for (const name of names) {
        if (has(handler.filePath, name)) return { filePath: handler.filePath, symbolName: name };
      }
      return null;
    }
    if (handler.kind === "python") {
      for (const candidate of handler.candidates) {
        const file = input.resolvePythonModule(declaration.filePath, candidate.module);
        if (!file) continue;
        const names = candidate.member
          ? [`${candidate.name}.${candidate.member}`, `${candidate.name}::${candidate.member}`]
          : [candidate.name];
        for (const name of names) {
          if (has(file, name)) return { filePath: file, symbolName: name };
        }
      }
      return null;
    }
    const moduleFile = input.resolveModuleSpecifier(declaration.filePath, handler.module);
    if (!moduleFile) return null;
    const base = input.resolveUniqueModuleExport(moduleFile, handler.imported);
    if (!base) return null;
    if (!handler.member) return has(base.filePath, base.symbolName) ? base : null;
    for (const name of [
      `${base.symbolName}.${handler.member}`,
      `${base.symbolName}.static.${handler.member}`,
    ]) {
      if (has(base.filePath, name)) return { filePath: base.filePath, symbolName: name };
    }
    return null;
  };

  type Definition = Record<string, unknown> & { filePath: string; line: number };
  const byLabel = new Map<
    string,
    {
      method: string;
      path: string;
      definitions: Definition[];
      handlers: Array<{ nodeId: string; framework: string; line: number }>;
      files: Set<string>;
    }
  >();
  /**
   * A class-based view (`OrderView.as_view()`) whose class defines `get`, `post` and so on
   * becomes one route per method, each handled by that method.
   */
  const expanded: Array<{
    declaration: RouteDeclaration;
    resolved: { filePath: string; symbolName: string } | null;
  }> = [];
  for (const declaration of declarations) {
    const resolved = resolveHandler(declaration);
    if (declaration.expandMethods && resolved && declaration.method === "ANY") {
      const methods: Array<{ method: string; symbolName: string }> = [];
      for (const method of VIEW_METHODS) {
        for (const name of [
          `${resolved.symbolName}.${method}`,
          `${resolved.symbolName}::${method}`,
        ]) {
          if (input.symbolNodeIdsByFileAndName.has(`${resolved.filePath}\0${name}`)) {
            methods.push({ method: method.toUpperCase(), symbolName: name });
            break;
          }
        }
      }
      if (methods.length > 0) {
        for (const { method, symbolName } of methods) {
          expanded.push({
            declaration: { ...declaration, method },
            resolved: { filePath: resolved.filePath, symbolName },
          });
        }
        continue;
      }
    }
    expanded.push({ declaration, resolved });
  }

  for (const { declaration, resolved } of expanded) {
    const label = `${declaration.method} ${declaration.path}`;
    const entry = byLabel.get(label) ?? {
      method: declaration.method,
      path: declaration.path,
      definitions: [],
      handlers: [],
      files: new Set<string>(),
    };
    byLabel.set(label, entry);
    const duplicate = entry.definitions.some(
      (definition) =>
        definition.filePath === declaration.filePath && definition.line === declaration.line,
    );
    if (duplicate) continue;
    const symbol = resolved ? symbolAt(resolved.filePath, resolved.symbolName) : undefined;
    entry.definitions.push({
      framework: declaration.framework,
      kind: declaration.kind,
      filePath: declaration.filePath,
      line: declaration.line,
      ...(resolved
        ? {
            handler: {
              label: resolved.symbolName,
              path: resolved.filePath,
              ...(typeof symbol?.startLine === "number" ? { startLine: symbol.startLine } : {}),
              ...(typeof symbol?.endLine === "number" ? { endLine: symbol.endLine } : {}),
            },
          }
        : {}),
      ...(declaration.handlerText ? { handlerText: declaration.handlerText } : {}),
      ...(declaration.middleware?.length ? { middleware: declaration.middleware } : {}),
      ...(declaration.unmounted ? { unmounted: true } : {}),
      ...(declaration.note ? { note: declaration.note } : {}),
    });
    entry.files.add(declaration.filePath);
    const nodeId = resolved
      ? input.symbolNodeIdsByFileAndName.get(`${resolved.filePath}\0${resolved.symbolName}`)
      : undefined;
    if (nodeId) {
      entry.handlers.push({ nodeId, framework: declaration.framework, line: declaration.line });
    }
  }

  const graph: RouteGraph = { nodes: [], edges: [] };
  for (const [label, entry] of byLabel) {
    const id = crypto.randomUUID();
    const first = entry.definitions[0]!;
    graph.nodes.push({
      id,
      input: {
        type: "route",
        label,
        metadata: JSON.stringify({
          method: entry.method,
          path: entry.path,
          filePath: first.filePath,
          startLine: first.line,
          definitions: entry.definitions,
        }),
      },
    });
    for (const handler of entry.handlers) {
      graph.edges.push({
        fromNodeId: id,
        toNodeId: handler.nodeId,
        type: "handled_by",
        metadata: JSON.stringify({ framework: handler.framework, line: handler.line }),
      });
    }
    for (const file of entry.files) {
      const fileNodeId = input.fileNodeIdsByPath.get(file);
      if (fileNodeId)
        graph.edges.push({ fromNodeId: fileNodeId, toNodeId: id, type: "declares_route" });
    }
  }
  return graph;
}
