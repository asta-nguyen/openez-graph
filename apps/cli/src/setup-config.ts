import fs from "node:fs";
import path from "node:path";

export const MCP_SERVER_LABEL = "openez";

/**
 * Exits with an error unless `rootPath` is an existing directory; returns its absolute path.
 */
export function resolveProjectDir(rootPath: string): string {
  const resolvedPath = path.resolve(rootPath);

  if (!fs.existsSync(resolvedPath)) {
    console.error(`Error: path does not exist: ${resolvedPath}`);
    process.exit(1);
  }

  if (!fs.statSync(resolvedPath).isDirectory()) {
    console.error(`Error: path is not a directory: ${resolvedPath}`);
    process.exit(1);
  }

  return resolvedPath;
}

/**
 * Reads a JSON config file, or returns `{}` when it does not exist. A file that does not parse
 * is never overwritten: agent config files such as `~/.claude.json` also hold the agent's own
 * state, so replacing them with an empty object would lose far more than the MCP entry.
 */
export function readJsonConfig(configPath: string): Record<string, any> {
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, "utf-8");
  if (raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Could not parse ${configPath} as JSON (comments are not supported); fix or remove it, then rerun setup.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `${configPath} does not hold a JSON object; fix or remove it, then rerun setup.`,
    );
  }
  return parsed as Record<string, any>;
}

export function writeJsonConfig(configPath: string, config: Record<string, any>): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  // Owner-only when created; an existing file keeps the permissions its owner chose.
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Sets `config[serverKey][label] = entry` in a JSON config file, keeping everything else.
 */
export function upsertJsonMcpServer(
  configPath: string,
  serverKey: string,
  entry: Record<string, unknown>,
  label = MCP_SERVER_LABEL,
): void {
  const config = readJsonConfig(configPath);
  const servers = asObject(config[serverKey]) ?? {};
  servers[label] = entry;
  config[serverKey] = servers;
  writeJsonConfig(configPath, config);
}

/**
 * Removes `config[serverKey][label]` from a JSON config file that an earlier `openez setup`
 * wrote to a location the agent does not read. Drops `serverKey` when it ends up empty. Returns
 * true when an entry was removed; a missing file, key or entry is left alone.
 */
export function removeJsonMcpServer(
  configPath: string,
  serverKey: string,
  label = MCP_SERVER_LABEL,
): boolean {
  if (!fs.existsSync(configPath)) return false;
  const config = readJsonConfig(configPath);
  const servers = asObject(config[serverKey]);
  if (!servers || !(label in servers)) return false;
  delete servers[label];
  if (Object.keys(servers).length === 0) delete config[serverKey];
  writeJsonConfig(configPath, config);
  return true;
}
