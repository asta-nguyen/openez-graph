import fs from "node:fs";
import path from "node:path";

import { isStandaloneExecutable } from "@openez-graph/config";

/**
 * How this copy of openez was installed, which decides how `openez upgrade` updates it and how
 * `openez uninstall` says to remove the program:
 *
 * - `npm`: the `@openez-graph/cli` package, installed globally with npm, pnpm or Bun. Its
 *   launcher runs the standalone executable from `@openez-graph/cli-<os>-<cpu>`, or, without one,
 *   the bundled `dist/cli.cjs` with Bun.
 * - `npx`: the same package run from the npx cache, which always fetches the version asked for.
 * - `scoop`: the Scoop manifest from the GitHub release (`scoop install .../openez.json`).
 * - `binary`: the standalone executable that install.sh or install.ps1 put in a folder of its own.
 * - `source`: a checkout of the repository, run with Bun.
 */
export type InstallChannel = "npm" | "npx" | "scoop" | "binary" | "source";

export type PackageManager = "npm" | "pnpm" | "bun";

export interface InstallInfo {
  channel: InstallChannel;
  /** The file that runs: the standalone executable, the bundled cli.cjs or the source cli.ts. */
  location: string;
  /** For npm installs, the package manager that installed the package globally. */
  packageManager?: PackageManager;
}

const NPM_PACKAGE = "@openez-graph/cli";

function normalize(file: string): string {
  return file.replace(/\\/g, "/");
}

/**
 * Works out the channel from where the running file sits. Pure, so tests can pass any path:
 * `standalone` says whether `location` is the standalone executable.
 */
export function detectInstallChannel(location: string, standalone: boolean): InstallInfo {
  const file = normalize(location);
  const lower = file.toLowerCase();

  const inPackage =
    lower.includes("/node_modules/@openez-graph/cli-") ||
    lower.includes("/node_modules/@openez-graph/cli/");
  if (inPackage) {
    if (lower.includes("/_npx/")) return { channel: "npx", location };
    let packageManager: PackageManager = "npm";
    if (lower.includes("/.bun/install/global/")) packageManager = "bun";
    else if (/\/pnpm\/(global|[^/]*\/global)\//.test(lower) || lower.includes("/.pnpm/")) {
      packageManager = "pnpm";
    }
    return { channel: "npm", location, packageManager };
  }

  if (standalone) {
    if (lower.includes("/scoop/apps/openez/")) return { channel: "scoop", location };
    return { channel: "binary", location };
  }
  return { channel: "source", location };
}

/** The running file: the standalone executable, or the script Bun runs (cli.cjs or cli.ts). */
export function currentCliLocation(): string {
  if (isStandaloneExecutable()) return process.execPath;
  const script = process.argv[1] ?? "";
  try {
    return fs.realpathSync(script);
  } catch {
    return path.resolve(script);
  }
}

export function currentInstall(): InstallInfo {
  return detectInstallChannel(currentCliLocation(), isStandaloneExecutable());
}

/** The command that installs `version` (or the latest) through the given npm-style manager. */
export function packageManagerInstallCommand(
  manager: PackageManager,
  version = "latest",
): string[] {
  const spec = `${NPM_PACKAGE}@${version}`;
  if (manager === "pnpm") return ["pnpm", "add", "-g", spec];
  if (manager === "bun") return ["bun", "add", "-g", spec];
  return ["npm", "install", "-g", spec];
}

/** How to remove the openez program itself, as a line for the user to run. */
export function removeProgramHint(info: InstallInfo): string {
  switch (info.channel) {
    case "npm": {
      const manager = info.packageManager ?? "npm";
      const command =
        manager === "npm"
          ? "npm uninstall -g"
          : manager === "pnpm"
            ? "pnpm remove -g"
            : "bun remove -g";
      return `${command} ${NPM_PACKAGE}`;
    }
    case "npx":
      return "nothing to remove: npx runs openez from its cache (npm cache clean --force clears it)";
    case "scoop":
      return "scoop uninstall openez";
    case "binary":
      return process.platform === "win32"
        ? `Remove-Item "${info.location}"`
        : `rm "${info.location}"`;
    case "source":
      return "delete the repository checkout you run openez from";
  }
}
