import { createRegistryRepository, createWorkspaceRepository } from "@openez-graph/db";

/**
 * Lookup over the `route` nodes the graph builder writes for web frameworks (Express,
 * Hono, Next.js, NestJS, FastAPI, Flask, Django, Django REST framework): which handler serves `POST /orders/42`, or every route whose
 * path mentions `orders`.
 */

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

/** One place a route is declared, as stored in a route node's metadata. */
export interface RouteDefinition {
  framework: string;
  kind: string;
  filePath: string;
  line: number;
  handler?: { label: string; path: string; startLine?: number; endLine?: number };
  handlerText?: string;
  middleware?: string[];
  unmounted?: boolean;
  note?: string;
}

export interface RouteMatch {
  method: string;
  path: string;
  framework: string;
  /** `handler` serves requests; `page` renders a page (Next.js). */
  kind: string;
  /** File and line that declare the route. */
  file: string;
  line: number;
  /** The symbol that handles the route, or null when it is inline or did not resolve. */
  handler: { label: string; path: string; startLine?: number; endLine?: number } | null;
  /** How the code names the handler, shown when `handler` is null. */
  handlerText?: string;
  middleware?: string[];
  /** The route sits on a router no file mounts, so its path may lack a prefix. */
  unmounted?: boolean;
  /** A remark on the handler, such as a viewset action inherited from Django REST framework. */
  note?: string;
}

export interface RouteLookupResult {
  /** How the query was read: method and path, or free text. */
  query: { method?: string; path?: string; text?: string };
  routes: RouteMatch[];
  /** Matching routes before `limit`. */
  total: number;
  /** Several different handlers match the same method and path equally well. */
  ambiguous: boolean;
}

/** A path segment that matches any one segment (`:id`, `{id}`, `[id]`, `<int:id>`). */
function isParamSegment(segment: string): boolean {
  return (
    /^<(?:[A-Za-z_]\w*:)?[A-Za-z_]\w*>$/.test(segment) ||
    /^:[A-Za-z_$][\w$]*(?:\(.*\)|\{.*\})?\??$/.test(segment) ||
    /^\{[^{}*]+\}$/.test(segment) ||
    /^\[[^[\].]+\]$/.test(segment)
  );
}

/**
 * A segment that matches the rest of the path: `[...slug]`, `[[...slug]]` (optional), `*`,
 * Express 5 `*splat` and `{*splat}` (optional), `:path*`, FastAPI `{p:path}`, Flask and
 * Django `<path:p>`.
 */
function isCatchAllSegment(segment: string): boolean {
  return (
    /^<path:[A-Za-z_]\w*>$/.test(segment) ||
    /^\[\[?\.\.\.[^\]]+\]\]?$/.test(segment) ||
    /^\*[\w$]*$/.test(segment) ||
    /^\{\*[\w$]+\}$/.test(segment) ||
    /^:[A-Za-z_$][\w$]*[*+]$/.test(segment) ||
    /^\{[^{}:]+:path\}$/.test(segment)
  );
}

/** A placeholder for a prefix the code computes (`${settings.API_V1_STR}`): any number of segments. */
function isCodeSegment(segment: string): boolean {
  return /^\$\{[^{}]+\}$/.test(segment);
}

/**
 * Scores how well a request path matches a route path: literal segment matches count 3,
 * parameter matches 2, a catch-all or a computed prefix 1 (0 when the prefix matches no segment).
 * Returns null when they do not match.
 */
export function matchRoutePath(routePath: string, requestPath: string): number | null {
  const route = routePath.split("/").filter(Boolean);
  const request = requestPath.split("/").filter(Boolean);
  const match = (i: number, j: number): number | null => {
    if (i === route.length) return j === request.length ? 0 : null;
    const segment = route[i]!;
    if (isCatchAllSegment(segment)) {
      const optional = segment.startsWith("[[") || segment.startsWith("{*");
      return request.length > j || optional ? 1 : null;
    }
    if (isCodeSegment(segment)) {
      // The computed value is unknown and may be empty (`BASE_PATH = ""`).
      let best: number | null = null;
      for (let k = j; k <= request.length; k++) {
        const rest = match(i + 1, k);
        const score = rest === null ? null : rest + (k > j ? 1 : 0);
        if (score !== null && (best === null || score > best)) best = score;
      }
      return best;
    }
    const wanted = request[j];
    if (wanted === undefined) return null;
    if (segment === wanted) {
      const rest = match(i + 1, j + 1);
      return rest === null ? null : rest + 3;
    }
    if (isParamSegment(segment) || segment.toLowerCase() === wanted.toLowerCase()) {
      const rest = match(i + 1, j + 1);
      return rest === null ? null : rest + 2;
    }
    return null;
  };
  return match(0, 0);
}

/** Splits `POST /orders/42` into method and path; either part may be missing. */
export function parseRouteQuery(query: string): { method?: string; path?: string; text?: string } {
  const trimmed = query.trim();
  const match = /^(?:([A-Za-z]+)\s+)?(\/\S*)$/.exec(trimmed);
  if (match) {
    const method = match[1]?.toUpperCase();
    return { ...(method ? { method } : {}), path: match[2]!.split(/[?#]/)[0] };
  }
  const methodOnly = /^([A-Za-z]+)$/.exec(trimmed);
  if (methodOnly && [...HTTP_METHODS, "ANY"].includes(methodOnly[1]!.toUpperCase())) {
    return { method: methodOnly[1]!.toUpperCase() };
  }
  return trimmed ? { text: trimmed } : {};
}

/** Whether a route's method serves the requested method. */
export function methodMatches(routeMethod: string, requested?: string): boolean {
  if (!requested) return true;
  const wanted = requested.toUpperCase();
  if (routeMethod === "ANY" || routeMethod === wanted) return true;
  // Express and FastAPI answer HEAD with the GET handler.
  return wanted === "HEAD" && routeMethod === "GET";
}

function parseDefinitions(
  raw: string,
): { method: string; path: string; definitions: RouteDefinition[] } | null {
  try {
    const meta = JSON.parse(raw);
    if (typeof meta?.method !== "string" || typeof meta?.path !== "string") return null;
    return {
      method: meta.method,
      path: meta.path,
      definitions: Array.isArray(meta.definitions) ? meta.definitions : [],
    };
  } catch {
    return null;
  }
}

function toMatch(method: string, routePath: string, definition: RouteDefinition): RouteMatch {
  return {
    method,
    path: routePath,
    framework: definition.framework,
    kind: definition.kind,
    file: definition.filePath,
    line: definition.line,
    handler: definition.handler ?? null,
    ...(definition.handlerText ? { handlerText: definition.handlerText } : {}),
    ...(definition.middleware?.length ? { middleware: definition.middleware } : {}),
    ...(definition.unmounted ? { unmounted: true } : {}),
    ...(definition.note ? { note: definition.note } : {}),
  };
}

/**
 * Finds routes in one workspace's graph. `query` is `METHOD /path`, `/path`, a bare method,
 * free text matched against paths and handler names, or empty to list every route. A request
 * path such as `/orders/42` matches route patterns (`/orders/:id`, `/orders/{id}`,
 * `/orders/[id]`); the best-scoring patterns come first.
 */
export async function findRoutes(input: {
  workspaceId: string;
  query?: string;
  method?: string;
  limit?: number;
}): Promise<RouteLookupResult> {
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(input.workspaceId);
  if (!workspace) throw new Error(`Workspace '${input.workspaceId}' not found`);
  const repo = createWorkspaceRepository(workspace.rootPath);
  const parsed = parseRouteQuery(input.query ?? "");
  const method = input.method?.toUpperCase() ?? parsed.method;
  const query = { ...parsed, ...(method ? { method } : {}) };
  const limit = Math.max(1, Math.min(500, input.limit ?? 50));
  const text = parsed.text?.toLowerCase();

  const scored: Array<{ match: RouteMatch; score: number }> = [];
  for (const node of repo.listGraphNodesByType("route")) {
    const route = parseDefinitions(node.metadata);
    if (!route || !methodMatches(route.method, method)) continue;
    let score = 0;
    if (parsed.path !== undefined) {
      const pathScore = matchRoutePath(route.path, parsed.path);
      if (pathScore === null) continue;
      // An exact method beats a catch-all method handler for the same path.
      score = pathScore * 2 + (method && route.method === method ? 1 : 0);
    }
    for (const definition of route.definitions) {
      if (
        text &&
        !route.path.toLowerCase().includes(text) &&
        !(definition.handler?.label ?? definition.handlerText ?? "").toLowerCase().includes(text) &&
        !definition.filePath.toLowerCase().includes(text)
      ) {
        continue;
      }
      scored.push({ match: toMatch(route.method, route.path, definition), score });
    }
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.match.path.localeCompare(b.match.path) ||
      a.match.method.localeCompare(b.match.method) ||
      a.match.file.localeCompare(b.match.file) ||
      a.match.line - b.match.line,
  );

  let ambiguous = false;
  if (parsed.path !== undefined && scored.length > 1) {
    const best = scored[0]!.score;
    const handlersByMethod = new Map<string, Set<string>>();
    for (const { match, score } of scored) {
      if (score !== best) break;
      const key = match.handler
        ? `${match.handler.path}\0${match.handler.label}`
        : `${match.file}\0${match.line}`;
      const set = handlersByMethod.get(match.method) ?? new Set<string>();
      set.add(key);
      handlersByMethod.set(match.method, set);
    }
    ambiguous = [...handlersByMethod.values()].some((set) => set.size > 1);
  }

  return {
    query,
    routes: scored.slice(0, limit).map((entry) => entry.match),
    total: scored.length,
    ambiguous,
  };
}

/** One line per route: `GET /orders/:id -> OrdersController.findOne (src/orders.controller.ts:12)`. */
export function formatRouteLine(route: RouteMatch): string {
  const target = route.handler
    ? `${route.handler.label} (${route.handler.path}:${route.handler.startLine ?? "?"})`
    : `${route.handlerText ?? "inline handler"} (${route.file}:${route.line})`;
  const notes = [
    route.kind === "page" ? "page" : null,
    route.framework,
    route.middleware?.length ? `middleware: ${route.middleware.join(", ")}` : null,
    route.unmounted ? "router not mounted anywhere; path may lack a prefix" : null,
    route.note ?? null,
    /\$\{[^{}]+\}/.test(route.path) ? "${...} is a prefix computed in code" : null,
  ].filter(Boolean);
  return `${route.method} ${route.path} -> ${target} [${notes.join("; ")}]`;
}
