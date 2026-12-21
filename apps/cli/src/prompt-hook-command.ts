import fs from "node:fs";
import path from "node:path";

import type { Command } from "commander";

import {
  findLocalWorkspaceConfig,
  findRegisteredWorkspace,
  resolveRegistryDbPath,
} from "@openez-graph/db";
import { resolveMaxFileBytes } from "@openez-graph/indexer";
import {
  clampPromptContextTokens,
  createSourceReader,
  promptContext,
  type PromptContextResult,
} from "@openez-graph/core";

import { PROMPT_CONTEXT_AGENTS, type PromptContextAgent } from "./agent-hooks";

/** Setting this to 1 turns the hook off without editing any agent config. */
export const PROMPT_CONTEXT_OFF_ENV = "OPENEZ_NO_PROMPT_CONTEXT";
/** Token budget for the injected block (200..2400, default 1200). */
export const PROMPT_CONTEXT_TOKENS_ENV = "OPENEZ_PROMPT_CONTEXT_TOKENS";

/** The hook gives up and prints nothing after this long, so a prompt never waits on it. */
const DEFAULT_TIME_LIMIT_MS = 3000;

interface HookEvent {
  prompt?: unknown;
  cwd?: unknown;
}

function readStdinEvent(): HookEvent {
  if (process.stdin.isTTY) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(0, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** The hook output for one agent: the shape its prompt event reads `additionalContext` from. */
export function formatPromptHookOutput(agent: PromptContextAgent, context: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: PROMPT_CONTEXT_AGENTS[agent], additionalContext: context },
  });
}

/**
 * Looks up the context for a prompt typed in `cwd`. Returns null when the folder is not in a
 * registered OpenEZ workspace. It never creates the registry or registers anything.
 */
/**
 * The registered workspace that holds `cwd`, for a hook. Returns null when there is none. It never
 * creates the registry or registers anything.
 */
export async function findHookWorkspace(cwd: string) {
  // Cheap checks first: most events in an agent with a user-level hook come from other folders.
  if (!(await findLocalWorkspaceConfig(cwd))) return null;
  if (!fs.existsSync(resolveRegistryDbPath())) return null;
  return (await findRegisteredWorkspace(cwd)) ?? null;
}

export async function promptContextFor(
  prompt: string,
  cwd: string,
  maxTokens?: number,
): Promise<PromptContextResult | null> {
  const workspace = await findHookWorkspace(cwd);
  if (!workspace) return null;
  return promptContext({
    workspaceId: workspace.id,
    prompt,
    maxTokens,
    readLines: createSourceReader(workspace.rootPath, await resolveMaxFileBytes()),
  });
}

interface PromptHookOptions {
  agent: string;
  prompt?: string;
  path?: string;
  maxTokens?: string;
  timeLimit?: string;
  format?: string;
}

/**
 * `openez hook prompt-context`: the command an agent's prompt hook runs (opt-in through
 * `openez setup <agent> --prompt-context`). It reads the hook event on stdin and prints the
 * agent's hook JSON with the context, or nothing. It never fails the prompt: errors, timeouts,
 * unindexed folders and prompts with nothing worth adding all print nothing and exit 0.
 */
export function registerPromptHookCommand(program: Command): Command {
  const hook = program
    .command("hook")
    .description("Commands that agent hooks run (written by 'openez setup')");

  hook
    .command("prompt-context")
    .description(
      "Print index context for the symbols and files a prompt names, in an agent's hook format",
    )
    .option("-a, --agent <agent>", "hook format: claude, codex or gemini", "claude")
    .option("--prompt <text>", "prompt to look up instead of reading a hook event on stdin")
    .option("-p, --path <path>", "project directory (default: the event's cwd)")
    .option(
      "-t, --max-tokens <number>",
      `token budget, 200..2400 (or ${PROMPT_CONTEXT_TOKENS_ENV})`,
    )
    .option("--time-limit <ms>", "print nothing if the lookup takes longer", "3000")
    .option("--format <format>", "hook (default), text, or json (the full result)", "hook")
    .action(async (options: PromptHookOptions) => {
      const debug = process.env.OPENEZ_DEBUG === "1";
      if (process.env[PROMPT_CONTEXT_OFF_ENV] === "1") return;
      const agent = (
        options.agent in PROMPT_CONTEXT_AGENTS ? options.agent : "claude"
      ) as PromptContextAgent;
      const event = options.prompt === undefined ? readStdinEvent() : {};
      const prompt = options.prompt ?? (typeof event.prompt === "string" ? event.prompt : "");
      const cwd = path.resolve(
        options.path ?? (typeof event.cwd === "string" ? event.cwd : process.cwd()),
      );
      const requested = Number(options.maxTokens ?? process.env[PROMPT_CONTEXT_TOKENS_ENV]);
      const maxTokens = clampPromptContextTokens(
        Number.isFinite(requested) ? requested : undefined,
      );
      const timeLimit =
        Number(options.timeLimit) > 0 ? Number(options.timeLimit) : DEFAULT_TIME_LIMIT_MS;

      // Retrieval logs to stderr; agents may show hook stderr, so keep it quiet.
      const error = console.error;
      if (!debug) console.error = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          promptContextFor(prompt, cwd, maxTokens),
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeLimit);
          }),
        ]);
        if (result === "timeout") {
          if (debug) error(`[prompt-context] gave up after ${timeLimit} ms`);
          process.exit(0);
        }
        if (options.format === "json") {
          console.log(
            JSON.stringify(
              result ?? { context: "", matches: [], skipped: "no_workspace" },
              null,
              2,
            ),
          );
          return;
        }
        if (!result?.context) return;
        if (options.format === "text") console.log(result.context);
        else process.stdout.write(formatPromptHookOutput(agent, result.context));
      } catch (caught) {
        if (debug) error(caught instanceof Error ? caught.stack : caught);
      } finally {
        if (timer) clearTimeout(timer);
        console.error = error;
      }
    });
  return hook;
}
