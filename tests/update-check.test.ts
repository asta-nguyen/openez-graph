import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { updateCheckLine } from "../apps/cli/src/doctor-command";
import type { InstallInfo } from "../apps/cli/src/install-channel";
import {
  checkForUpdate,
  formatUpdateNotice,
  isReleaseVersion,
  UPDATE_CHECK_INTERVAL_MS,
  updateCheckCachePath,
  updateCheckDisabledReason,
  upgradeCommandFor,
  wantsUpdateNotice,
  type UpdateSource,
} from "../apps/cli/src/update-check";
import { createWebServer } from "../apps/web/src/server/index";
import { webRequest } from "./helpers/web-request";

const CLI = path.resolve(import.meta.dir, "../apps/cli/src/cli.ts");
const BINARY: InstallInfo = { channel: "binary", location: "/usr/local/bin/openez" };
const NPM: InstallInfo = {
  channel: "npm",
  location: "/usr/lib/node_modules/@openez-graph/cli/dist/cli.cjs",
  packageManager: "npm",
};
const NOW = Date.parse("2026-12-20T12:00:00Z");

let root: string;
let cacheFile: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openez-update-")));
  cacheFile = path.join(root, "update-check.json");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A lookup that answers `version` and counts its calls. */
function fakeLookup(version: string | Error) {
  const calls: UpdateSource[] = [];
  const fetchLatest = async (source: UpdateSource) => {
    calls.push(source);
    if (version instanceof Error) throw version;
    return version;
  };
  return { calls, fetchLatest };
}

function check(
  fetchLatest: (source: UpdateSource, signal: AbortSignal) => Promise<string>,
  overrides: Partial<Parameters<typeof checkForUpdate>[0]> = {},
) {
  return checkForUpdate({
    current: "1.10.0",
    install: BINARY,
    env: {},
    now: NOW,
    cacheFile,
    fetchLatest,
    ...overrides,
  });
}

describe("new-version check", () => {
  test("is off with OPENEZ_NO_UPDATE_CHECK, NO_UPDATE_NOTIFIER or in CI", () => {
    expect(updateCheckDisabledReason({})).toBeNull();
    expect(updateCheckDisabledReason({ OPENEZ_NO_UPDATE_CHECK: "1" })).toContain(
      "OPENEZ_NO_UPDATE_CHECK",
    );
    expect(updateCheckDisabledReason({ OPENEZ_NO_UPDATE_CHECK: "0" })).toBeNull();
    expect(updateCheckDisabledReason({ NO_UPDATE_NOTIFIER: "1" })).toContain("NO_UPDATE_NOTIFIER");
    expect(updateCheckDisabledReason({ CI: "true" })).toContain("CI");
    expect(updateCheckDisabledReason({ CI: "false" })).toBeNull();
    expect(updateCheckDisabledReason({ GITHUB_ACTIONS: "true" })).toContain("GITHUB_ACTIONS");
  });

  test("accepts only plain release numbers from the network", () => {
    expect(isReleaseVersion("1.11.0")).toBe(true);
    expect(isReleaseVersion("0.0.1")).toBe(true);
    for (const bad of [
      "1.11.0-rc.1",
      "1.0.0-x&calc",
      "1.0.0+../../x",
      "v1.11.0",
      "01.2.3",
      " 1.2.3",
      "1.2.3\n",
      "1234567.0.0",
      "1.2",
      "",
      null,
      42,
    ]) {
      expect(isReleaseVersion(bad)).toBe(false);
    }
  });

  test("suggests the upgrade command for each install channel", () => {
    expect(upgradeCommandFor(BINARY)).toBe("openez upgrade");
    expect(upgradeCommandFor(NPM)).toBe(
      "openez upgrade (or npm install -g @openez-graph/cli@latest)",
    );
    expect(upgradeCommandFor({ ...NPM, packageManager: "pnpm" })).toContain(
      "pnpm add -g @openez-graph/cli@latest",
    );
    expect(upgradeCommandFor({ channel: "scoop", location: "x" })).toBe(
      "openez upgrade (or scoop update openez)",
    );
    expect(upgradeCommandFor({ channel: "npx", location: "x" })).toContain(
      "npx -y @openez-graph/cli@latest",
    );
    expect(upgradeCommandFor({ channel: "source", location: "x" })).toBeNull();
  });

  test("reports a newer release with the command to run", async () => {
    const { fetchLatest } = fakeLookup("1.11.0");
    const status = await check(fetchLatest);
    expect(status).toEqual({
      state: "outdated",
      current: "1.10.0",
      latest: "1.11.0",
      command: "openez upgrade",
    });
    expect(formatUpdateNotice(status)).toBe(
      "openez 1.11.0 is available (you have 1.10.0). Update: openez upgrade",
    );
  });

  test("says nothing when up to date or ahead", async () => {
    expect(await check(fakeLookup("1.10.0").fetchLatest)).toEqual({
      state: "current",
      latest: "1.10.0",
    });
    fs.rmSync(cacheFile, { force: true });
    const ahead = await check(fakeLookup("1.10.0").fetchLatest, { current: "1.11.0-rc.1" });
    expect(ahead.state).toBe("current");
    expect(formatUpdateNotice(ahead)).toBeNull();
  });

  test("looks up at most once a day, and per source", async () => {
    const lookup = fakeLookup("1.11.0");
    await check(lookup.fetchLatest);
    await check(lookup.fetchLatest, { now: NOW + UPDATE_CHECK_INTERVAL_MS - 1 });
    expect(lookup.calls).toEqual(["github"]);
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).toMatchObject({
      latest: "1.11.0",
      source: "github",
    });

    // npm installs read the npm registry, so a GitHub answer in the cache does not count.
    await check(lookup.fetchLatest, { install: NPM });
    expect(lookup.calls).toEqual(["github", "npm"]);

    await check(lookup.fetchLatest, { install: NPM, now: NOW + UPDATE_CHECK_INTERVAL_MS });
    expect(lookup.calls).toEqual(["github", "npm", "npm"]);
  });

  test("a failed or strange lookup is unknown and not retried the same day", async () => {
    const failing = fakeLookup(new Error("offline"));
    expect(await check(failing.fetchLatest)).toEqual({ state: "unknown" });
    expect(await check(failing.fetchLatest, { now: NOW + 60_000 })).toEqual({ state: "unknown" });
    expect(failing.calls.length).toBe(1);

    fs.rmSync(cacheFile);
    expect(await check(fakeLookup("1.11.0; rm -rf /").fetchLatest)).toEqual({ state: "unknown" });
  });

  test("a failed lookup keeps the last answer from the day before", async () => {
    await check(fakeLookup("1.11.0").fetchLatest);
    const tomorrow = NOW + UPDATE_CHECK_INTERVAL_MS;
    const failing = fakeLookup(new Error("offline"));
    expect((await check(failing.fetchLatest, { now: tomorrow })).state).toBe("outdated");
    expect(failing.calls.length).toBe(1);
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8")).checkedAt).toBe(tomorrow);
  });

  test("a slow lookup is given up after the timeout and aborted", async () => {
    let aborted = false;
    const started = Date.now();
    const status = await check(
      (_source, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          setTimeout(() => resolve("9.9.9"), 5_000).unref();
        }),
      { timeoutMs: 50 },
    );
    expect(status).toEqual({ state: "unknown" });
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("ignores a broken cache file, and a version in it that is not a release", async () => {
    fs.writeFileSync(cacheFile, "{not json");
    const lookup = fakeLookup("1.11.0");
    expect((await check(lookup.fetchLatest)).state).toBe("outdated");
    expect(lookup.calls.length).toBe(1);

    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ checkedAt: NOW, source: "github", latest: "2.0.0&calc" }),
    );
    expect(await check(lookup.fetchLatest)).toEqual({ state: "unknown" });
  });

  test("does not look anything up when off, in a source checkout or a dev build", async () => {
    const lookup = fakeLookup("1.11.0");
    expect(await check(lookup.fetchLatest, { env: { CI: "1" } })).toMatchObject({
      state: "disabled",
    });
    expect(
      await check(lookup.fetchLatest, { install: { channel: "source", location: "cli.ts" } }),
    ).toEqual({ state: "unsupported" });
    expect(await check(lookup.fetchLatest, { current: "0.0.0-compiled" })).toEqual({
      state: "unsupported",
    });
    expect(lookup.calls).toEqual([]);
    expect(fs.existsSync(cacheFile)).toBe(false);
  });

  test("keeps the cache next to the registry", () => {
    expect(updateCheckCachePath(path.join(root, "reg", "registry.sqlite"))).toBe(
      path.join(root, "reg", "update-check.json"),
    );
  });

  test("the CLI prints it only for a person at a terminal, never for JSON, servers or hooks", () => {
    expect(wantsUpdateNotice(["list"], {}, true, {})).toBe(true);
    expect(wantsUpdateNotice(["setup", "claude"], {}, true, {})).toBe(true);
    expect(wantsUpdateNotice(["list"], {}, false, {})).toBe(false);
    expect(wantsUpdateNotice(["list"], {}, undefined, {})).toBe(false);
    expect(wantsUpdateNotice(["query"], { json: true }, true, {})).toBe(false);
    for (const command of ["serve", "watch", "hook", "upgrade", "doctor"]) {
      expect(wantsUpdateNotice([command], {}, true, {})).toBe(false);
    }
    expect(wantsUpdateNotice(["list"], {}, true, { OPENEZ_NO_UPDATE_CHECK: "1" })).toBe(false);
  });

  test("doctor shows a newer release as a warning with the command", () => {
    expect(
      updateCheckLine({
        state: "outdated",
        current: "1.10.0",
        latest: "1.11.0",
        command: "openez upgrade",
      }),
    ).toMatchObject({ level: "warn", fix: "openez upgrade" });
    expect(updateCheckLine({ state: "current", latest: "1.10.0" })).toMatchObject({ level: "ok" });
    expect(updateCheckLine({ state: "unknown" })).toMatchObject({ level: "info" });
    expect(updateCheckLine({ state: "disabled", reason: "x" })).toMatchObject({ level: "info" });
    expect(updateCheckLine({ state: "unsupported" })).toBeNull();
  });

  test("a command run without a terminal prints no notice and looks nothing up", () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      AI_MEMORY_REGISTRY_DB_PATH: path.join(root, "registry.sqlite"),
    };
    for (const name of ["CI", "GITHUB_ACTIONS", "OPENEZ_NO_UPDATE_CHECK"]) delete env[name];
    const result = spawnSync(process.execPath, [CLI, "list"], { cwd: root, encoding: "utf8", env });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("is available");
    expect(fs.existsSync(cacheFile)).toBe(false);
  });
});

describe("GET /api/update", () => {
  test("returns the notice from the CLI's check, or null", async () => {
    const notice = { current: "1.10.0", latest: "1.11.0", command: "openez upgrade" };
    const withNotice = createWebServer({ updateNotice: async () => notice });
    expect(await (await webRequest(withNotice, "/api/update")).json()).toEqual({ notice });

    const failing = createWebServer({
      updateNotice: async () => {
        throw new Error("offline");
      },
    });
    expect(await (await webRequest(failing, "/api/update")).json()).toEqual({ notice: null });

    expect(await (await webRequest(createWebServer(), "/api/update")).json()).toEqual({
      notice: null,
    });
  });

  test("needs the page token like every API route", async () => {
    const app = createWebServer({ updateNotice: async () => null });
    const response = await webRequest(app, "/api/update", {
      headers: { "X-Openez-Token": "wrong" },
    });
    expect(response.status).toBe(403);
  });
});
