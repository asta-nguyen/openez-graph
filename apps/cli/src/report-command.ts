import type { Command } from "commander";

import {
  architectureReport,
  ARCHITECTURE_REPORT_DEFAULT_LIMIT,
  ARCHITECTURE_REPORT_MAX_LIMIT,
  formatArchitectureReport,
} from "@openez-graph/core";
import { ensureGraphReady, indexWorkspace } from "@openez-graph/indexer";

import {
  failQuery,
  printQueryResult,
  queryAction,
  quietly,
  resolveReadWorkspace,
  type QueryOutputOptions,
} from "./query-output";

interface ReportOptions extends QueryOutputOptions {
  path?: string;
  limit: string;
  verbose?: boolean;
}

/** `openez report`: the architecture_report MCP tool for the shell. Exit codes and the
 *  `--json` error shape follow the other query commands (see query-output.ts). */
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
    .action(
      queryAction(async (options: ReportOptions) => {
        const limit = Number(options.limit);
        if (!Number.isInteger(limit) || limit <= 0 || limit > ARCHITECTURE_REPORT_MAX_LIMIT) {
          failQuery(
            options,
            "error",
            `Error: --limit must be a whole number from 1 to ${ARCHITECTURE_REPORT_MAX_LIMIT}, got '${options.limit}'`,
          );
        }
        const workspace = await resolveReadWorkspace(options.path, options);
        const report = await quietly(Boolean(options.verbose), async () => {
          await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
          await ensureGraphReady(workspace.id);
          return architectureReport({ workspaceId: workspace.id, limit });
        });
        if (report.summary.codeFiles === 0) {
          failQuery(options, "not_found", report.hint, { workspaceId: workspace.id });
        }
        printQueryResult(options, report, () => formatArchitectureReport(report));
      }),
    );
}
