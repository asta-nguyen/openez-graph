import path from "node:path";

import type { Command } from "commander";

import { memoryDelete, memoryList } from "@openez-graph/core";
import { createRegistryRepository, findRegisteredWorkspace } from "@openez-graph/db";

// ── openez memory list / openez memory rm ──
// Lets the user see and delete the notes that agents saved with memory_write.

interface WorkspaceOptions {
  path?: string;
  workspace?: string;
}

/** The workspace named by --workspace, or the one that holds --path (default: cwd); exits with a hint. */
async function resolveMemoryWorkspace(options: WorkspaceOptions) {
  const registry = createRegistryRepository();
  if (options.workspace) {
    const workspace = await registry.getWorkspace(options.workspace);
    if (!workspace) {
      console.error(`Error: no registered workspace with id '${options.workspace}'.`);
      process.exit(1);
    }
    return workspace;
  }
  const start = path.resolve(options.path ?? process.cwd());
  // A workspace ID from a cloned repository's .openez folder never selects another project.
  const workspace = await findRegisteredWorkspace(start);
  if (!workspace) {
    console.error(`Error: ${start} is not in an OpenEZ workspace. Run 'openez init' there first.`);
    process.exit(1);
  }
  return workspace;
}

/**
 * One line of note text for the terminal: control characters (including
 * escape sequences an agent may have stored) become spaces, bidi overrides
 * and isolates and zero-width format characters are dropped, runs of
 * whitespace collapse, and long text is cut with an ellipsis.
 */
export function terminalLine(text: string, maxChars: number): string {
  const flat = text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1).trimEnd()}…` : flat;
}

function positiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    console.error(`Error: ${flag} must be a positive integer, got '${value}'`);
    process.exit(1);
  }
  return parsed;
}

export function registerMemoryCommands(program: Command): void {
  const memory = program
    .command("memory")
    .description("See and delete the notes agents saved with the memory_write MCP tool");

  memory
    .command("list")
    .alias("ls")
    .description("List the active notes of the current project's workspace, newest first")
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("-w, --workspace <id>", "workspace id (takes precedence over --path)")
    .option("-l, --limit <number>", "most notes to list", "100")
    .option("-j, --json", "print JSON with the full notes")
    .action(async (options: WorkspaceOptions & { limit: string; json?: boolean }) => {
      const limit = positiveInteger(options.limit, "--limit");
      const workspace = await resolveMemoryWorkspace(options);
      const { total, memories } = await memoryList({ workspaceId: workspace.id, limit });
      if (options.json) {
        console.log(
          JSON.stringify(
            { workspaceId: workspace.id, rootPath: workspace.rootPath, total, memories },
            null,
            2,
          ),
        );
        return;
      }
      if (memories.length === 0) {
        console.log(`No memory notes in ${workspace.name} (${workspace.rootPath}).`);
        return;
      }
      const shown = memories.length < total ? `${memories.length} of ${total}` : `${total}`;
      console.log(
        `${shown} memory note${total === 1 ? "" : "s"} in ${workspace.name} (${workspace.rootPath}):`,
      );
      for (const note of memories) {
        const created = note.createdAt.slice(0, 10);
        const tags = note.tags.length > 0 ? ` [${terminalLine(note.tags.join(", "), 60)}]` : "";
        console.log(`  ${note.id}  ${created}  ${terminalLine(note.title, 80)}${tags}`);
        console.log(`      ${terminalLine(note.content, 100)}`);
      }
      console.log("Delete a note with 'openez memory rm <id>'.");
    });

  memory
    .command("rm")
    .alias("remove")
    .description("Delete one note (and the earlier versions it replaced) by id")
    .argument("<id>", "note id, as shown by 'openez memory list'")
    .option("-p, --path <path>", "project directory (default: current directory)")
    .option("-w, --workspace <id>", "workspace id (takes precedence over --path)")
    .option("-j, --json", "print the deleted notes as JSON")
    .action(async (id: string, options: WorkspaceOptions & { json?: boolean }) => {
      const workspace = await resolveMemoryWorkspace(options);
      const { deleted } = await memoryDelete({ workspaceId: workspace.id, id });
      if (deleted.length === 0) {
        console.error(
          `Error: no memory note '${terminalLine(id, 80)}' in ${workspace.name}. Run 'openez memory list' to see the ids.`,
        );
        process.exit(1);
      }
      if (options.json) {
        console.log(JSON.stringify({ workspaceId: workspace.id, deleted }, null, 2));
        return;
      }
      const [note, ...earlier] = deleted;
      console.log(`Removed memory note ${note!.id}: ${terminalLine(note!.title, 80)}`);
      if (earlier.length > 0) {
        console.log(
          `  and ${earlier.length} earlier version${earlier.length === 1 ? "" : "s"} it replaced: ${earlier.map((version) => version.id).join(", ")}`,
        );
      }
    });
}
