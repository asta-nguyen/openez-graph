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

export interface MemoryNoteInput {
  title: string;
  content: string;
  tags?: string[];
}

/**
 * The note as it is stored: title, content and tags trimmed, empty tags dropped.
 * Throws with a readable message when a note is empty, over a size limit, or has a tag
 * with a comma (tags are stored comma-joined, so a comma would split one tag into many).
 */
export function normalizeMemoryInput(input: MemoryNoteInput): Required<MemoryNoteInput> {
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
  const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  if (tags.length > MEMORY_LIMITS.maxTags) {
    throw new Error(`at most ${MEMORY_LIMITS.maxTags} tags are allowed (got ${tags.length})`);
  }
  for (const tag of tags) {
    if (tag.length > MEMORY_LIMITS.tagMaxChars) {
      throw new Error(`each tag must be at most ${MEMORY_LIMITS.tagMaxChars} characters`);
    }
    if (tag.includes(",")) {
      throw new Error("tags must not contain commas");
    }
  }
  return { title, content, tags };
}

/** Throws with a readable message when a note is empty, over a size limit, or has a bad tag. */
export function validateMemoryInput(input: MemoryNoteInput): void {
  normalizeMemoryInput(input);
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
  const note = normalizeMemoryInput(input);
  const repo = await workspaceRepository(input.workspaceId);
  if (input.supersedesId && !(await repo.getMemory(input.supersedesId))) {
    throw new Error(`Memory '${input.supersedesId}' not found`);
  }
  const id = await repo.insertMemory({
    title: note.title,
    content: note.content,
    tags: note.tags.join(","),
    source: input.source ?? "agent",
    supersedesId: input.supersedesId,
  });

  return { id, ...input, ...note };
}

export async function memoryRecall(input: { workspaceId: string; query: string; limit?: number }) {
  const repo = await workspaceRepository(input.workspaceId);
  const memories = await repo.searchMemories(input.query, input.limit ?? 10);
  return {
    memories: memories.map((memory) => ({ ...memory, tags: splitTags(memory.tags) })),
  };
}

/** Active notes of a workspace, newest first, with the total count of active notes. */
export async function memoryList(input: { workspaceId: string; limit?: number; offset?: number }) {
  const repo = await workspaceRepository(input.workspaceId);
  const memories = await repo.listMemories(input.limit ?? 100, input.offset ?? 0);
  return {
    total: await repo.countMemories(),
    memories: memories.map((memory) => ({ ...memory, tags: splitTags(memory.tags) })),
  };
}

/**
 * Deletes a note and the earlier versions it replaced. Returns the deleted
 * notes, the requested one first; empty when no note has this id.
 */
export async function memoryDelete(input: { workspaceId: string; id: string }) {
  const repo = await workspaceRepository(input.workspaceId);
  const deleted = await repo.deleteMemory(input.id);
  return {
    deleted: deleted.map((memory) => ({ ...memory, tags: splitTags(memory.tags) })),
  };
}
