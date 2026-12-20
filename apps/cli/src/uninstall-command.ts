import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import type { Command } from "commander";

import { createRegistryRepository, resolveRegistryDbPath } from "@openez-graph/db";

import { AGENT_IDS, isAgentId, planUninstall, type AgentId } from "./agents";
import { currentInstall, removeProgramHint } from "./install-channel";
import { formatPlannedChanges } from "./plan-output";
import {
  finishChangePlan,
  setupProjectRoot,
  startChangePlan,
  writeFileAtomic,
  type PlannedChange,
} from "./setup-config";

// ── openez uninstall [agents...] ──
// Takes out what `openez setup` wrote: MCP entries, hooks, allow rules and the OpenEZ block in
// instruction files. It plans every change first and writes nothing if any file cannot be read,
// so a broken config is never overwritten. The program and the indexes stay.

interface UninstallCommandOptions {
  path?: string;
  allProjects?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

/** The project directory whose instruction files and project hooks are cleaned. */
function projectFor(targetPath: string): string | null {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
  return setupProjectRoot(resolved) ?? resolved;
}

async function registeredProjectRoots(): Promise<string[]> {
  // Reading the registry must not create one.
  if (!fs.existsSync(resolveRegistryDbPath())) return [];
  const workspaces = await createRegistryRepository().listWorkspaces();
  return workspaces
    .map((workspace) => workspace.rootPath)
    .filter((root) => fs.existsSync(root) && fs.statSync(root).isDirectory());
}

async function confirm(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`${prompt} [y/N] `, (answer) => {
      rl.close();
      resolve(["y", "yes"].includes(answer.trim().toLowerCase()));
    });
  });
}

function readDisk(file: string): string | undefined {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined;
}

/** Writes a planned change unless the file changed on disk since it was planned. */
export function applyPlannedChanges(changes: PlannedChange[]): string[] {
  const skipped: string[] = [];
  for (const change of changes) {
    if (readDisk(change.path) !== change.before) {
      skipped.push(change.path);
      continue;
    }
    if (change.after === undefined) fs.rmSync(change.path, { force: true });
    else writeFileAtomic(change.path, change.after);
  }
  return skipped;
}

export function registerUninstallCommand(program: Command): void {
  program
    .command("uninstall")
    .description(
      "Remove what 'openez setup' wrote (MCP entries, hooks, instruction blocks) for the given agents, or all of them",
    )
    .argument("[agents...]", `agents to remove: ${AGENT_IDS.join(", ")} (default: all)`)
    .option(
      "-p, --path <path>",
      "project whose instruction files to clean (default: current directory)",
    )
    .option("--all-projects", "also clean every registered project, not only the current one")
    .option("--dry-run", "show what would change, and change nothing")
    .option("-y, --yes", "skip the confirmation prompt")
    .action(async (agentArgs: string[], options: UninstallCommandOptions) => {
      const unknown = agentArgs.filter((agent) => !isAgentId(agent));
      if (unknown.length > 0) {
        console.error(
          `Error: unknown agent ${unknown.join(", ")}. Supported: ${AGENT_IDS.join(", ")}.`,
        );
        process.exit(1);
      }
      const agents: AgentId[] = agentArgs.length > 0 ? (agentArgs as AgentId[]) : [...AGENT_IDS];

      const projects = new Set<string>();
      const current = projectFor(options.path ?? process.cwd());
      if (current) projects.add(current);
      if (options.allProjects) {
        for (const root of await registeredProjectRoots()) projects.add(root);
      }

      startChangePlan();
      let plan: ReturnType<typeof planUninstall>;
      try {
        plan = planUninstall({
          agents,
          projects: [...projects],
          removeSharedScripts: agentArgs.length === 0,
        });
      } catch (error) {
        finishChangePlan();
        console.error(`Error: ${(error as Error).message}`);
        console.error("Nothing was changed.");
        process.exit(1);
      }
      const { changes } = finishChangePlan();

      for (const note of plan.kept) console.log(`Note: ${note}`);
      if (changes.length === 0) {
        console.log(
          `OpenEZ is not set up for ${agentArgs.length > 0 ? agents.join(", ") : "any agent"} here. Nothing to remove.`,
        );
        return;
      }

      if (options.dryRun) {
        console.log("Dry run: these changes would be made (nothing was written).");
        console.log("");
        for (const line of formatPlannedChanges(changes)) console.log(line);
        return;
      }

      console.log("openez uninstall will:");
      for (const step of plan.steps) {
        console.log(`  - ${step.description}`);
      }
      if (!options.yes) {
        if (!process.stdin.isTTY) {
          console.error("Not a terminal: rerun with --yes to confirm, or --dry-run to preview.");
          process.exit(1);
        }
        if (!(await confirm("Proceed?"))) {
          console.log("Aborted. Nothing was changed.");
          return;
        }
      }

      const skipped = applyPlannedChanges(changes);
      for (const file of skipped) {
        console.log(
          `! Skipped ${file}: it changed while uninstall ran. Run 'openez uninstall' again.`,
        );
      }
      console.log(
        `✓ Removed OpenEZ from ${agents.length === AGENT_IDS.length ? "every agent" : agents.join(", ")}.`,
      );
      console.log("Restart the agents for the change to take effect.");
      console.log("");
      console.log("The openez program and project indexes are still here.");
      console.log(`  Index data: openez remove <path> for each project (openez list shows them)`);
      console.log(`  Program:    ${removeProgramHint(currentInstall())}`);
      if (skipped.length > 0) process.exitCode = 1;
    });
}
