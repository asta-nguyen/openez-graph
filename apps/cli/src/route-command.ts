import fs from "node:fs";
import path from "node:path";

import type { Command } from "commander";

import { findRoutes, formatRouteLine } from "@openez-graph/core";
import { findRegisteredWorkspace } from "@openez-graph/db";
import { ensureGraphReady, indexWorkspace } from "@openez-graph/indexer";

// ── openez routes ──
// Shell version of the code_routes MCP tool: which handler serves `POST /orders/42`, or every
// route the index found. Output follows the rules of the other read-only query commands:
// `--json` prints exactly one JSON document on stdout (errors included), and the exit code says
// what happened.

/** Exit codes shared with `openez query`, `callers` and the other read-only query commands. */
export const ROUTE_EXIT_CODES = {
  ok: 0,
  error: 1,
  notFound: 2,
  /** Several different handlers serve the same method and path: all are printed. */
  ambiguous: 3,
} as const;

interface RouteCommandOptions {
  path?: string;
  method?: string;
  limit: string;
  json?: boolean;
  verbose?: boolean;
}

/** Prints a failure (`{ "error": { code, message } }` with --json) and exits. */
function fail(
  options: { json?: boolean },
  code: "error" | "no_workspace" | "not_found",
  message: string,
  details: Record<string, unknown> = {},
): never {
  // Written synchronously: process.exit can drop output still queued for a pipe.
  if (options.json) {
    fs.writeSync(1, `${JSON.stringify({ error: { code, message, ...details } }, null, 2)}\n`);
  } else {
    fs.writeSync(2, `${message}\n`);
  }
  process.exit(code === "not_found" ? ROUTE_EXIT_CODES.notFound : ROUTE_EXIT_CODES.error);
}

/** Runs `work` with indexing progress logs muted unless `verbose`. */
async function quietly<T>(verbose: boolean, work: () => Promise<T>): Promise<T> {
  if (verbose) return work();
  const write = process.stderr.write.bind(process.stderr);
  const error = console.error;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  console.error = () => {};
  try {
    return await work();
  } finally {
    process.stderr.write = write;
    console.error = error;
  }
}

export function registerRouteCommands(program: Command): void {
  program
    .command("routes")
    .description(
      "Find which handler serves a web route ('POST /orders/42'), or list routes (Express, Next.js, NestJS, FastAPI)",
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
    .action(async (queryParts: string[], options: RouteCommandOptions) => {
      const limit = Number(options.limit);
      if (!Number.isInteger(limit) || limit <= 0) {
        fail(options, "error", `Error: --limit must be a positive integer, got '${options.limit}'`);
      }
      const start = path.resolve(options.path ?? process.cwd());
      const workspace = await findRegisteredWorkspace(start);
      if (!workspace) {
        fail(
          options,
          "no_workspace",
          `Error: ${start} is not in an OpenEZ workspace. Run 'openez init' there, or use grep instead.`,
          { path: start },
        );
      }
      const query = queryParts.join(" ").trim();
      const result = await quietly(Boolean(options.verbose), async () => {
        await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
        await ensureGraphReady(workspace.id);
        return findRoutes({
          workspaceId: workspace.id,
          query,
          method: options.method,
          limit: Math.min(500, limit),
        });
      });
      if (result.total === 0) {
        fail(
          options,
          "not_found",
          query || options.method
            ? `No route matches '${[options.method, query].filter(Boolean).join(" ")}'. Try 'openez routes' to list them, or 'openez query'.`
            : "No routes found. Route detection covers Express, Next.js, NestJS and FastAPI.",
          { query },
        );
      }
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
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
        console.log(lines.join("\n"));
      }
      if (result.ambiguous) process.exitCode = ROUTE_EXIT_CODES.ambiguous;
    });
}
