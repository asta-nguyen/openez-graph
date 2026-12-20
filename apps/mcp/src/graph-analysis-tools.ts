import { z } from "zod";

import { affectedTests, callPath, codeImpact, isValidGitRef } from "@openez-graph/core";
import { createBlobParser } from "@openez-graph/indexer";

// Handlers for code_impact, affected_tests and call_path. The tool list
// entries stay in mcp-core.ts (the landing page check reads them there);
// the input schemas and the calls into core live here.

const MIN_RESPONSE_TOKENS = 32;

const workspaceScope = {
  workspaceId: z.string().optional(),
  path: z.string().optional(),
};

const edgeTypes = z.array(z.enum(["calls", "extends", "implements", "imports", "mentions"]));

const changeTarget = {
  ...workspaceScope,
  targets: z.array(z.string().trim().min(1)).max(100).optional(),
  diff: z.boolean().optional(),
  ref: z.string().optional(),
  staged: z.boolean().optional(),
  maxTokens: z.number().int().min(MIN_RESPONSE_TOKENS).max(100_000).optional(),
};

export const codeImpactSchema = z.object({
  ...changeTarget,
  depth: z.number().int().positive().max(10).optional(),
  limit: z.number().int().positive().max(1000).optional(),
  edgeTypes: edgeTypes.optional(),
});

export const affectedTestsSchema = z.object({
  ...changeTarget,
  depth: z.number().int().positive().max(20).optional(),
  limit: z.number().int().positive().max(1000).optional(),
  imports: z.boolean().optional(),
});

export const callPathSchema = z.object({
  ...workspaceScope,
  from: z.string().trim().min(1),
  to: z.string().trim().min(1),
  maxDepth: z.number().int().positive().max(20).optional(),
  limit: z.number().int().positive().max(20).optional(),
  edgeTypes: edgeTypes.optional(),
  maxTokens: z.number().int().min(MIN_RESPONSE_TOKENS).max(100_000).optional(),
});

export const GRAPH_ANALYSIS_TOOL_NAMES = ["code_impact", "affected_tests", "call_path"] as const;
export type GraphAnalysisToolName = (typeof GRAPH_ANALYSIS_TOOL_NAMES)[number];

export function isGraphAnalysisTool(name: string): name is GraphAnalysisToolName {
  return (GRAPH_ANALYSIS_TOOL_NAMES as readonly string[]).includes(name);
}

/** JSON Schema for the change target shared by code_impact and affected_tests. */
export const CHANGE_TARGET_PROPERTIES = {
  workspaceId: { type: "string" },
  path: { type: "string", description: "Registered workspace root path (selects a workspace)" },
  targets: {
    type: "array",
    items: { type: "string" },
    description:
      "Changed symbols or files: name, Class.method, path#symbol, path:line, or a file path (all its symbols). Omit to use the git diff.",
  },
  diff: {
    type: "boolean",
    description: "Use the symbols changed in the git diff (working tree vs HEAD)",
  },
  ref: { type: "string", description: "Git ref or range to diff against (implies diff)" },
  staged: { type: "boolean", description: "Diff staged changes only (implies diff)" },
  maxTokens: {
    type: "integer",
    minimum: MIN_RESPONSE_TOKENS,
    maximum: 100_000,
    description: "Token budget for the response (default 4000)",
  },
} as const;

interface Workspace {
  id: string;
  rootPath: string;
}

export interface GraphAnalysisDeps {
  /** The one workspace the call reads, already checked against the session. */
  resolveWorkspace(input: { workspaceId?: string; path?: string }): Promise<Workspace>;
  /** Brings the index and graph up to date before a read. */
  prepare(workspace: Workspace): Promise<void>;
  respond(result: unknown, maxTokens: number): unknown;
}

function checkRef(ref: string | undefined): void {
  if (ref && !isValidGitRef(ref)) {
    throw new Error(
      `Invalid git ref '${ref}': ref must not start with '-', must not contain shell metacharacters or control characters, and must be a valid rev expression (e.g. HEAD, HEAD~1, main, origin/main, main..HEAD).`,
    );
  }
}

export async function runGraphAnalysisTool(
  name: GraphAnalysisToolName,
  args: unknown,
  deps: GraphAnalysisDeps,
): Promise<unknown> {
  switch (name) {
    case "code_impact": {
      const input = codeImpactSchema.parse(args ?? {});
      checkRef(input.ref);
      const workspace = await deps.resolveWorkspace(input);
      await deps.prepare(workspace);
      const result = await codeImpact({
        workspaceId: workspace.id,
        targets: input.targets,
        diff: input.diff,
        ref: input.ref,
        staged: input.staged,
        depth: input.depth,
        limit: input.limit,
        edgeTypes: input.edgeTypes,
        parseBlob: createBlobParser(),
      });
      return deps.respond(result, input.maxTokens ?? 4000);
    }
    case "affected_tests": {
      const input = affectedTestsSchema.parse(args ?? {});
      checkRef(input.ref);
      const workspace = await deps.resolveWorkspace(input);
      await deps.prepare(workspace);
      const result = await affectedTests({
        workspaceId: workspace.id,
        targets: input.targets,
        diff: input.diff,
        ref: input.ref,
        staged: input.staged,
        depth: input.depth,
        limit: input.limit,
        imports: input.imports,
        parseBlob: createBlobParser(),
      });
      return deps.respond(result, input.maxTokens ?? 4000);
    }
    case "call_path": {
      const input = callPathSchema.parse(args ?? {});
      const workspace = await deps.resolveWorkspace(input);
      await deps.prepare(workspace);
      const result = await callPath({
        workspaceId: workspace.id,
        from: input.from,
        to: input.to,
        maxDepth: input.maxDepth,
        limit: input.limit,
        edgeTypes: input.edgeTypes,
      });
      return deps.respond(result, input.maxTokens ?? 4000);
    }
  }
}
