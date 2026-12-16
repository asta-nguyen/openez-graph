import fs from "node:fs";
import path from "node:path";

import { isStandaloneExecutable } from "@openez-graph/config";

declare const __dirname: string | undefined;

function getThisDir(): string {
  if (typeof __dirname !== "undefined") {
    return __dirname;
  }
  try {
    if (typeof import.meta !== "undefined" && import.meta.dirname) {
      return import.meta.dirname;
    }
  } catch {
    // import.meta not available (CJS)
  }
  return process.cwd();
}

export interface CliInvocation {
  command: string;
  args: string[];
  repoRoot: string;
}

/**
 * The MCP server needs Bun (it opens SQLite through `bun:sqlite`), so the command agents launch
 * must be Bun even when setup itself runs under another runtime. Prefer the Bun binary running
 * setup, which is an absolute path, and fall back to `bun` on PATH.
 */
export function getBunRuntime(): string {
  return process.versions.bun ? process.execPath : "bun";
}

export function resolveCliInvocation(): CliInvocation {
  // Standalone executable: it is the CLI and the runtime, so agents launch it directly.
  if (isStandaloneExecutable()) {
    return {
      command: process.execPath,
      args: ["serve", "--mcp"],
      repoRoot: path.dirname(process.execPath),
    };
  }

  const thisDir = getThisDir();

  // Bundled mode: __dirname is dist/
  if (path.basename(thisDir) === "dist") {
    const repoRoot = path.resolve(thisDir, "..");
    const cliPath = path.join(thisDir, "cli.cjs");
    return {
      command: getBunRuntime(),
      args: [cliPath, "serve", "--mcp"],
      repoRoot,
    };
  }

  // Source mode: __dirname is src/ inside monorepo
  const repoRoot = path.resolve(thisDir, "../../..");
  const builtCliPath = path.resolve(thisDir, "../dist/cli.cjs");
  if (fs.existsSync(builtCliPath)) {
    return {
      command: getBunRuntime(),
      args: [builtCliPath, "serve", "--mcp"],
      repoRoot,
    };
  }

  // Run the TypeScript entry point with Bun directly. Node-based runners such as tsx cannot load
  // `bun:sqlite`, so an MCP server started that way exits before the handshake.
  const sourceCliPath = path.resolve(thisDir, "./cli.ts");
  return {
    command: getBunRuntime(),
    args: [sourceCliPath, "serve", "--mcp"],
    repoRoot,
  };
}
