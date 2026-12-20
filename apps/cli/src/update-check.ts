import fs from "node:fs";
import path from "node:path";

import { compareVersions, parseVersion } from "@openez-graph/config";
import { resolveRegistryDbPath } from "@openez-graph/db";

import { packageManagerInstallCommand, type InstallInfo } from "./install-channel";
import { latestVersionFor } from "./upgrade-command";

// ── New-version notice ──
// Tells the user when a newer openez is out and how to get it. It never installs anything:
// updating stays a command the user runs (`openez upgrade`). The latest version is looked up at
// most once a day and kept in ~/.openez/update-check.json; a lookup that fails or takes too long
// counts as "unknown" and is not retried until the next day. OPENEZ_NO_UPDATE_CHECK=1 turns the
// lookup off, and it never runs in CI.

/** Set to 1 (or any value but 0/false) to never look up the latest version. */
export const UPDATE_CHECK_ENV = "OPENEZ_NO_UPDATE_CHECK";

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

const NPM_PACKAGE = "@openez-graph/cli";

/** Environment variables that CI services set; the notice is noise there and nobody reads it. */
const CI_VARIABLES = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "BUILD_NUMBER",
  "RUN_ID",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "TRAVIS",
  "TF_BUILD",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "BITBUCKET_BUILD_NUMBER",
  "CODEBUILD_BUILD_ID",
];

function isSet(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

/** Why the lookup is off in this environment, or null when it may run. */
export function updateCheckDisabledReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isSet(env[UPDATE_CHECK_ENV])) return `${UPDATE_CHECK_ENV} is set`;
  if (isSet(env.NO_UPDATE_NOTIFIER)) return "NO_UPDATE_NOTIFIER is set";
  const ci = CI_VARIABLES.find((name) => isSet(env[name]));
  return ci ? `running in CI (${ci} is set)` : null;
}

/**
 * Whether a version read from npm or GitHub is a plain release number such as `1.11.0`. Anything
 * else (a pre-release, a suffix, a path, an over-long number) is dropped, so a strange answer
 * from the network never reaches the screen or a suggested command.
 */
export function isReleaseVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(value)
  );
}

/** Where the last lookup is kept: next to the registry, so tests and custom homes keep their own. */
export function updateCheckCachePath(registryDbPath = resolveRegistryDbPath()): string {
  return path.join(path.dirname(registryDbPath), "update-check.json");
}

/** Where the latest version is looked up: npm for npm/npx installs, GitHub releases otherwise. */
export type UpdateSource = "npm" | "github";

export function updateSourceFor(install: InstallInfo): UpdateSource {
  return install.channel === "npm" || install.channel === "npx" ? "npm" : "github";
}

/** What to run to update this install, as shown in the notice; null when there is nothing to suggest. */
export function upgradeCommandFor(install: InstallInfo): string | null {
  switch (install.channel) {
    case "npm":
      return `openez upgrade (or ${packageManagerInstallCommand(install.packageManager ?? "npm").join(" ")})`;
    case "scoop":
      return "openez upgrade (or scoop update openez)";
    case "binary":
      return "openez upgrade";
    case "npx":
      return `npx -y ${NPM_PACKAGE}@latest <command>`;
    case "source":
      return null;
  }
}

interface CacheEntry {
  checkedAt: number;
  source: UpdateSource;
  latest: string | null;
}

function readCache(file: string): CacheEntry | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CacheEntry>;
    if (typeof raw.checkedAt !== "number" || (raw.source !== "npm" && raw.source !== "github")) {
      return null;
    }
    return {
      checkedAt: raw.checkedAt,
      source: raw.source,
      latest: isReleaseVersion(raw.latest) ? raw.latest : null,
    };
  } catch {
    return null;
  }
}

function writeCache(file: string, entry: CacheEntry): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(entry)}\n`);
    fs.renameSync(tmp, file);
  } catch {
    // A read-only home only means the lookup runs again next time.
  }
}

export type UpdateStatus =
  /** Turned off by the environment (see `reason`). */
  | { state: "disabled"; reason: string }
  /** A source checkout or a development build: there is no release to compare with. */
  | { state: "unsupported" }
  /** The lookup failed or timed out, today or on the last try. */
  | { state: "unknown" }
  | { state: "current"; latest: string }
  | { state: "outdated"; current: string; latest: string; command: string };

export interface UpdateCheckOptions {
  current: string;
  install: InstallInfo;
  env?: NodeJS.ProcessEnv;
  now?: number;
  cacheFile?: string;
  /** Milliseconds the lookup may take before it counts as failed. */
  timeoutMs?: number;
  /** Looks up the latest version; defaults to the lookup `openez upgrade` uses. */
  fetchLatest?: (source: UpdateSource, signal: AbortSignal) => Promise<string>;
}

function defaultFetchLatest(source: UpdateSource, signal: AbortSignal): Promise<string> {
  return latestVersionFor(
    source === "npm" ? { channel: "npm", location: "" } : { channel: "binary", location: "" },
    { signal },
  );
}

/**
 * Compares the running version with the latest release, looking it up at most once a day.
 * Never throws and never takes much longer than `timeoutMs`.
 */
export async function checkForUpdate(options: UpdateCheckOptions): Promise<UpdateStatus> {
  try {
    const reason = updateCheckDisabledReason(options.env);
    if (reason) return { state: "disabled", reason };
    const command = upgradeCommandFor(options.install);
    if (!command || !parseVersion(options.current) || options.current.startsWith("0.0.0")) {
      return { state: "unsupported" };
    }

    const now = options.now ?? Date.now();
    const source = updateSourceFor(options.install);
    const cacheFile = options.cacheFile ?? updateCheckCachePath();
    const cached = readCache(cacheFile);
    let latest: string | null;
    if (
      cached &&
      cached.source === source &&
      cached.checkedAt <= now &&
      now - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS
    ) {
      latest = cached.latest;
    } else {
      // A failed lookup keeps the last answer and is remembered too, so an offline machine tries
      // once a day, not on every run.
      latest =
        (await lookUp(source, options)) ?? (cached?.source === source ? cached.latest : null);
      writeCache(cacheFile, { checkedAt: now, source, latest });
    }

    if (!latest) return { state: "unknown" };
    if (compareVersions(latest, options.current) > 0) {
      return { state: "outdated", current: options.current, latest, command };
    }
    return { state: "current", latest };
  } catch {
    return { state: "unknown" };
  }
}

async function lookUp(source: UpdateSource, options: UpdateCheckOptions): Promise<string | null> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 1500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    const fetchLatest = options.fetchLatest ?? defaultFetchLatest;
    const found = await Promise.race([
      fetchLatest(source, controller.signal).catch(() => null),
      timeout,
    ]);
    return isReleaseVersion(found) ? found : null;
  } finally {
    clearTimeout(timer);
  }
}

/** The one line the CLI prints, or null when there is nothing to say. */
export function formatUpdateNotice(status: UpdateStatus): string | null {
  if (status.state !== "outdated") return null;
  return `openez ${status.latest} is available (you have ${status.current}). Update: ${status.command}`;
}

/** Commands that never print the notice: servers, agent hooks, and the ones that report it themselves. */
const QUIET_COMMANDS = new Set(["serve", "watch", "hook", "upgrade", "doctor", "help"]);

/**
 * Whether the CLI should look up and print the notice around this command: only for a person at
 * a terminal (stderr is a TTY), never for JSON output, servers or agent hooks.
 */
export function wantsUpdateNotice(
  commandPath: string[],
  options: Record<string, unknown>,
  stderrIsTTY: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!stderrIsTTY) return false;
  if (options.json || options.mcp) return false;
  if (commandPath.length === 0 || QUIET_COMMANDS.has(commandPath[0]!)) return false;
  return updateCheckDisabledReason(env) === null;
}
