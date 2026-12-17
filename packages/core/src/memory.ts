import { createRegistryRepository, createWorkspaceRepository } from "@openez-graph/db";

/**
 * Size limits for a stored note. Notes come back to later agent sessions
 * through memory_recall, so they are kept short: a note is a decision or a
 * constraint, not a document. The MCP schema and memoryWrite share these.
 */
export const MEMORY_LIMITS = {
  titleMaxChars: 200,
  contentMaxChars: 4000,
  maxTags: 20,
  tagMaxChars: 50,
} as const;

/** Throws with a readable message when a note is empty or over a size limit. */
export function validateMemoryInput(input: { title: string; content: string; tags?: string[] }) {
  const title = input.title.trim();
  const content = input.content.trim();
  if (!title) throw new Error("title must not be empty");
  if (!content) throw new Error("content must not be empty");
  if (title.length > MEMORY_LIMITS.titleMaxChars) {
    throw new Error(
      `title must be at most ${MEMORY_LIMITS.titleMaxChars} characters (got ${title.length})`,
    );
  }
  if (content.length > MEMORY_LIMITS.contentMaxChars) {
    throw new Error(
      `content must be at most ${MEMORY_LIMITS.contentMaxChars} characters (got ${content.length}); save a shorter summary`,
    );
  }
  const tags = input.tags ?? [];
  if (tags.length > MEMORY_LIMITS.maxTags) {
    throw new Error(`at most ${MEMORY_LIMITS.maxTags} tags are allowed (got ${tags.length})`);
  }
  for (const tag of tags) {
    if (tag.trim().length > MEMORY_LIMITS.tagMaxChars) {
      throw new Error(`each tag must be at most ${MEMORY_LIMITS.tagMaxChars} characters`);
    }
  }
}

function splitTags(tags: string): string[] {
  return tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

async function workspaceRepository(workspaceId: string) {
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(workspaceId);
  if (!workspace) {
    throw new Error(`Workspace '${workspaceId}' not found`);
  }
  return createWorkspaceRepository(workspace.rootPath);
}

export async function memoryWrite(input: {
  workspaceId: string;
  title: string;
  content: string;
  tags?: string[];
  supersedesId?: string;
  source?: "user" | "agent" | "system";
}) {
  validateMemoryInput(input);
  const repo = await workspaceRepository(input.workspaceId);
  if (input.supersedesId && !(await repo.getMemory(input.supersedesId))) {
    throw new Error(`Memory '${input.supersedesId}' not found`);
  }
  const id = await repo.insertMemory({
    title: input.title,
    content: input.content,
    tags: (input.tags ?? []).join(","),
    source: input.source ?? "agent",
    supersedesId: input.supersedesId,
  });

  return { id, ...input };
}

export async function memoryRecall(input: { workspaceId: string; query: string; limit?: number }) {
  const repo = await workspaceRepository(input.workspaceId);
  const memories = await repo.searchMemories(input.query, input.limit ?? 10);
  return {
    memories: memories.map((memory) => ({ ...memory, tags: splitTags(memory.tags) })),
  };
}
