import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  installSessionStartHook,
  setPromptContextHook,
  setSearchContextHook,
  type PromptContextChoice,
  type SearchContextChoice,
} from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import {
  assertJsonConfigsReadable,
  ConfigFileError,
  isPlanningChanges,
  MCP_SERVER_LABEL,
  readPlannedText,
  recordPlannedMcpEntry,
  resolveProjectDir,
  writeFileAtomic,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";
import { parse, stringify } from "smol-toml";

/** Codex reads `config.toml` and `hooks.json` from `$CODEX_HOME`, which defaults to `~/.codex`. */
export function getCodexHome(homeDir = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim();
  return codexHome ? path.resolve(codexHome) : path.join(homeDir, ".codex");
}

function parseCodexConfig(configPath: string, text: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>;
  } catch {
    // Never replace a config we cannot read: it holds the user's models, profiles and auth.
    throw new ConfigFileError(`Could not parse ${configPath} as TOML; fix it, then rerun setup.`);
  }
}

const TABLE_HEADER = /^\s*\[\[?([^\]]*)\]\]?\s*(?:#.*)?$/;

/** The key path of a `[table]` or `[[array]]` header, with quotes and spaces removed. */
function headerKeys(line: string): string[] | undefined {
  const match = TABLE_HEADER.exec(line);
  if (!match) return undefined;
  const keys: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of match[1]) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ".") {
      keys.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  keys.push(current.trim());
  return keys;
}

/**
 * Copies parsed TOML into null-prototype objects so two configs compare by content alone.
 * smol-toml returns null-prototype tables, while the entry we add is an ordinary object.
 */
function toComparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toComparable);
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const copy: Record<string, unknown> = Object.create(null);
  for (const [key, child] of Object.entries(value)) copy[key] = toComparable(child);
  return copy;
}

function isCommentOrBlank(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.startsWith("#");
}

/** The lines of a config.toml without its `[mcp_servers.<label>]` tables and their sub-tables. */
function withoutCodexServerTables(text: string, label: string): string[] {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let skipped: string[] = [];
  const flushSkipped = () => {
    // Comments and blank lines at the end of a removed table belong to whatever follows it.
    let tail = skipped.length;
    while (tail > 0 && isCommentOrBlank(skipped[tail - 1])) tail--;
    kept.push(...skipped.slice(tail));
    skipped = [];
  };
  for (const line of lines) {
    const keys = headerKeys(line);
    if (keys) {
      const ours = keys.length >= 2 && keys[0] === "mcp_servers" && keys[1] === label;
      if (skipping) flushSkipped();
      skipping = ours;
      if (ours) {
        skipped.push(line);
        continue;
      }
    }
    if (skipping) skipped.push(line);
    else kept.push(line);
  }
  if (skipping) flushSkipped();

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  return kept;
}

/**
 * Sets `[mcp_servers.<label>]` in a Codex config.toml by editing the text, so the user's comments
 * and layout stay as they were. The old `[mcp_servers.<label>]` tables (and their sub-tables) are
 * cut out, keeping the comments that lead into the next table, and the new table is appended.
 * Returns undefined when the result does not parse back to the expected config, for example when
 * the server is written inline or with dotted keys; the caller then rewrites the whole file.
 */
export function upsertCodexMcpServerText(
  text: string,
  label: string,
  entry: Record<string, unknown>,
): string | undefined {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const kept = withoutCodexServerTables(text, label);
  const table = stringify({ mcp_servers: { [label]: entry } })
    .trimEnd()
    .split("\n");
  const result = [...kept, ...(kept.length > 0 ? [""] : []), ...table, ""].join(eol);

  let expected: Record<string, unknown>;
  let actual: Record<string, unknown>;
  try {
    expected = parse(text) as Record<string, unknown>;
    const servers = expected.mcp_servers;
    if (servers !== undefined && (typeof servers !== "object" || Array.isArray(servers))) {
      return undefined;
    }
    expected.mcp_servers = { ...(servers as Record<string, unknown> | undefined), [label]: entry };
    actual = parse(result) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return isDeepStrictEqual(toComparable(actual), toComparable(expected)) ? result : undefined;
}

/**
 * Removes `[mcp_servers.<label>]` from a Codex config.toml by editing the text, keeping comments
 * and layout. Drops an `[mcp_servers]` table that is left empty. Returns the text unchanged when
 * there is no such server, and undefined when the result does not parse back to the config minus
 * that server (an inline or dotted-key entry); the caller then leaves the file alone.
 */
export function removeCodexMcpServerText(text: string, label: string): string | undefined {
  let expected: Record<string, unknown>;
  try {
    expected = parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const servers = expected.mcp_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers) || !(label in servers)) {
    return text;
  }
  const rest = { ...(servers as Record<string, unknown>) };
  delete rest[label];
  if (Object.keys(rest).length > 0) expected.mcp_servers = rest;
  else delete expected.mcp_servers;

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let kept = withoutCodexServerTables(text, label);
  // An `[mcp_servers]` header with nothing under it but blank lines and comments.
  if (!("mcp_servers" in expected)) {
    const header = kept.findIndex((line) => {
      const keys = headerKeys(line);
      return keys?.length === 1 && keys[0] === "mcp_servers";
    });
    if (header >= 0) {
      let next = header + 1;
      while (next < kept.length && kept[next].trim() === "") next++;
      if (next >= kept.length || headerKeys(kept[next])) kept.splice(header, next - header);
    }
    while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  }
  const result = kept.length > 0 ? [...kept, ""].join(eol) : "";
  try {
    const actual = parse(result) as Record<string, unknown>;
    return isDeepStrictEqual(toComparable(actual), toComparable(expected)) ? result : undefined;
  } catch {
    return undefined;
  }
}

export async function setupCodex(
  rootPath: string,
  promptContext?: PromptContextChoice,
  searchContext?: SearchContextChoice,
): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const codexHome = getCodexHome();
  const configPath = path.join(codexHome, "config.toml");
  const hooksJsonPath = path.join(codexHome, "hooks.json");

  // Check every file setup will edit before changing any of them.
  const text = readPlannedText(configPath) ?? "";
  const config = parseCodexConfig(configPath, text);
  assertJsonConfigsReadable(hooksJsonPath);

  const entry = { command, args, startup_timeout_sec: 120 };
  let updated = upsertCodexMcpServerText(text, label, entry);
  if (updated === undefined) {
    const servers =
      config.mcp_servers &&
      typeof config.mcp_servers === "object" &&
      !Array.isArray(config.mcp_servers)
        ? (config.mcp_servers as Record<string, unknown>)
        : {};
    config.mcp_servers = { ...servers, [label]: entry };
    updated = stringify(config).trimEnd() + "\n";
    console.warn(
      isPlanningChanges()
        ? `Note: ${configPath} cannot be updated in place, so setup would rewrite it and drop its comments.`
        : `Note: could not update ${configPath} in place, so it was rewritten and its comments were dropped.`,
    );
  }

  // Owner-only when created; an existing file keeps the permissions its owner chose.
  writeFileAtomic(configPath, updated);
  recordPlannedMcpEntry({
    path: configPath,
    format: "toml",
    snippet: { mcp_servers: { [label]: entry } },
  });
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");
  const hooksPath = installSessionStartHook(hooksJsonPath);
  // Codex hook timeouts are in seconds; the hook itself gives up after 3.
  const contextHook = setPromptContextHook(hooksPath, "codex", promptContext, { command, args }, 5);
  const searchHook = setSearchContextHook(hooksPath, "codex", searchContext, { command, args }, 5);
  if (isPlanningChanges()) return;

  console.log(`Codex MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(`  Hook:    ${hooksPath} (code_query reminder at session start)`);
  console.log(
    contextHook
      ? "  Context: on, index lookups for the symbols and files a prompt names (--no-prompt-context turns it off)"
      : "  Context: off (--prompt-context adds index lookups for the names in each prompt)",
  );
  console.log(
    searchHook
      ? "  Search:  on, the definition, callers and callees of a name before grep or rg looks for it (--no-search-context turns it off)"
      : "  Search:  off (--search-context adds them before a search for a name)",
  );
  console.log("           Codex runs hooks only after you trust them: open Codex and run /hooks.");
  console.log("");
  console.log("Restart Codex or open a new session for the changes to take effect.");
  console.log("Check with: codex mcp list");
}
