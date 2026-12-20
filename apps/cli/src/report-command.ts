import fs from "node:fs";
import path from "node:path";

import type { Command } from "commander";

import {
  architectureReport,
  ARCHITECTURE_REPORT_DEFAULT_LIMIT,
  ARCHITECTURE_REPORT_MAX_LIMIT,
  formatArchitectureReport,
} from "@openez-graph/core";
import { findRegisteredWorkspace } from "@openez-graph/db";
import { ensureGraphReady, indexWorkspace } from "@openez-graph/indexer";

// Same exit codes and `--json` error shape as the other query commands: 0 ok, 1 error,
// 2 nothing found, and `{ "error": { code, message, ... } }` on stdout with --json.
// Kept local so this command does not depend on the shared query-output helper landing first.
const EXIT_ERROR = 1;
const EXIT_NOT_FOUND = 2;

interface ReportOptions {
  path?: string;
  limit: string;
  json?: boolean;
  verbose?: boolean;
}

function fail(
  options: ReportOptions,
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
  process.exit(code === "not_found" ? EXIT_NOT_FOUND : EXIT_ERROR);
}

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

/** `openez report`: the architecture_report MCP tool for the shell. */
export function registerReportCommand(program: Command): void {
  program
    .command("report")
    .description(
      "Architecture overview like the architecture_report MCP tool: file clusters, most connected and bridge symbols, hub files, entry points and dependencies between clusters",
    )
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option(
      "-l, --limit <number>",
      `entries per list (max ${ARCHITECTURE_REPORT_MAX_LIMIT})`,
      String(ARCHITECTURE_REPORT_DEFAULT_LIMIT),
    )
    .option("-j, --json", "print the report as JSON")
    .option("-v, --verbose", "show indexing logs")
    .action(async (options: ReportOptions) => {
      const limit = Number(options.limit);
      if (!Number.isInteger(limit) || limit <= 0 || limit > ARCHITECTURE_REPORT_MAX_LIMIT) {
        fail(
          options,
          "error",
          `Error: --limit must be a whole number from 1 to ${ARCHITECTURE_REPORT_MAX_LIMIT}, got '${options.limit}'`,
        );
      }
      const start = path.resolve(options.path ?? process.cwd());
      const workspace = await findRegisteredWorkspace(start);
      if (!workspace) {
        fail(
          options,
          "no_workspace",
          `Error: ${start} is not in an OpenEZ workspace. Run 'openez init' there first.`,
          { path: start },
        );
      }
      let report: Awaited<ReturnType<typeof architectureReport>>;
      try {
        report = await quietly(Boolean(options.verbose), async () => {
          await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
          await ensureGraphReady(workspace.id);
          return architectureReport({ workspaceId: workspace.id, limit });
        });
      } catch (error) {
        // Keep the --json contract (one JSON document on stdout) when indexing or the graph fails.
        fail(options, "error", `Error: ${error instanceof Error ? error.message : String(error)}`, {
          workspaceId: workspace.id,
        });
      }
      if (report.summary.codeFiles === 0) {
        fail(options, "not_found", report.hint, { workspaceId: workspace.id });
      }
      console.log(
        options.json ? JSON.stringify(report, null, 2) : formatArchitectureReport(report),
      );
    });
}
