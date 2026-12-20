import { z } from "zod";

import {
  architectureReport,
  ARCHITECTURE_REPORT_DEFAULT_LIMIT,
  ARCHITECTURE_REPORT_MAX_LIMIT,
  type ArchitectureReport,
} from "@openez-graph/core";

/** The response budget when the caller gives none; a default report is about 1,800 tokens. */
export const ARCHITECTURE_REPORT_DEFAULT_MAX_TOKENS = 2500;

/** Default budget for a `limit`: about 300 tokens per list entry, never under the default. */
export function architectureReportBudget(limit: number | undefined): number {
  return Math.max(ARCHITECTURE_REPORT_DEFAULT_MAX_TOKENS, (limit ?? 0) * 300);
}

export function architectureReportSchema(minResponseTokens: number) {
  return z.object({
    workspaceIds: z.array(z.string()).optional(),
    workspaceId: z.string().optional(),
    paths: z.array(z.string()).optional(),
    path: z.string().optional(),
    limit: z.number().int().positive().max(ARCHITECTURE_REPORT_MAX_LIMIT).optional(),
    maxTokens: z.number().int().min(minResponseTokens).max(100_000).optional(),
  });
}

export function architectureReportToolDefinition(minResponseTokens: number) {
  return {
    name: "architecture_report",
    description:
      "Map of an unfamiliar codebase in one small call: clusters of files that import or call each other (named by directory), the most connected and bridging symbols, hub files, likely entry points and the heaviest dependencies between clusters. Use once at the start of work in a repo you do not know, then code_query the symbols and paths it lists.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceIds: { type: "array", items: { type: "string" } },
        workspaceId: { type: "string" },
        paths: { type: "array", items: { type: "string" } },
        path: { type: "string" },
        limit: {
          type: "number",
          description: `Entries per list (default ${ARCHITECTURE_REPORT_DEFAULT_LIMIT}, max ${ARCHITECTURE_REPORT_MAX_LIMIT}); bridge symbols and hub files get half`,
        },
        maxTokens: {
          type: "number",
          minimum: minResponseTokens,
          description: "Maximum tokens for the complete serialized tool response",
        },
      },
      required: [],
    },
  };
}

type WorkspaceRef = { id: string; name: string; rootPath: string };

/**
 * One report per workspace. `ensureGraph` builds a stale graph first; a workspace
 * whose report fails is left out and logged, like the other read tools do.
 */
export async function architectureReports(
  workspaces: WorkspaceRef[],
  limit: number | undefined,
  ensureGraph: (workspaceId: string) => Promise<void>,
): Promise<Array<{ workspaceId: string; rootPath: string; report: ArchitectureReport }>> {
  await Promise.all(workspaces.map((workspace) => ensureGraph(workspace.id)));
  const settled = await Promise.allSettled(
    workspaces.map(async (workspace) => ({
      workspaceId: workspace.id,
      rootPath: workspace.rootPath,
      report: await architectureReport({ workspaceId: workspace.id, limit }),
    })),
  );
  return settled.flatMap((result, index) => {
    if (result.status === "fulfilled") return [result.value];
    console.error(
      `OpenEZ MCP architecture_report failed for workspace '${workspaces[index]!.id}': ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
    );
    return [];
  });
}
