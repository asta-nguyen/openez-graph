import type { Command } from "commander";

import { findRoutes, formatRouteLine } from "@openez-graph/core";
import { ensureGraphReady, indexWorkspace } from "@openez-graph/indexer";

import {
  failQuery,
  positiveInteger,
  printQueryResult,
  queryAction,
  quietly,
  resolveReadWorkspace,
} from "./query-output";

/**
 * `openez routes`: the shell version of the code_routes MCP tool. Answers which handler serves
 * `POST /orders/42`, or lists the routes the index found. Like the other query commands it
 * brings the index up to date first and follows the output rules in query-output.ts: exit 2
 * when no route matches, 3 when several different handlers serve the same route (all printed).
 */
export function registerRouteCommands(program: Command): void {
  program
    .command("routes")
    .description(
      "Find which handler serves a web route ('POST /orders/42'), or list routes (Express, Hono, Next.js, NestJS, FastAPI, Flask, Django, Django REST framework)",
    )
    .argument(
      "[query...]",
      "'METHOD /path', '/path', a method, or a word from a path or handler; empty lists every route",
    )
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("-m, --method <method>", "only routes that serve this HTTP method")
    .option("-l, --limit <number>", "most routes to print (max 500)", "50")
    .option("-j, --json", "print JSON")
    .option("-v, --verbose", "show indexing logs")
    .action(
      queryAction(async (queryParts: string[], options) => {
        const limit = Math.min(500, positiveInteger(options.limit, "--limit", options));
        const workspace = await resolveReadWorkspace(options.path, options);
        const query = queryParts.join(" ").trim();
        const result = await quietly(Boolean(options.verbose), async () => {
          await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
          await ensureGraphReady(workspace.id);
          return findRoutes({ workspaceId: workspace.id, query, method: options.method, limit });
        });
        if (result.total === 0) {
          const asked = [options.method, query].filter(Boolean).join(" ");
          failQuery(
            options,
            "not_found",
            asked
              ? `No route matches '${asked}'. Try 'openez routes' to list them, or 'openez query'.`
              : "No routes found. Route detection covers Express, Hono, Next.js, NestJS, FastAPI, Flask, Django and Django REST framework.",
            { query },
          );
        }
        printQueryResult(
          options,
          result,
          () => {
            const lines = result.routes.map(formatRouteLine);
            if (result.routes.length < result.total) {
              lines.push(`… ${result.total - result.routes.length} more (raise --limit)`);
            }
            if (result.ambiguous) {
              lines.push(
                "",
                "Several handlers serve the same route; check which app handles the request.",
              );
            }
            return lines.join("\n");
          },
          { ambiguous: result.ambiguous },
        );
      }),
    );
}
