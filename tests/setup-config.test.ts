import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  ConfigFileError,
  readJsonConfig,
  updateJsonConfig,
  upsertJsonMcpServer,
  writeFileAtomic,
} from "../apps/cli/src/setup-config";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-setup-config-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("creates a new file owner-only and leaves no temp file behind", () => {
    const file = path.join(root, "nested", "config.json");

    writeFileAtomic(file, "{}\n");

    expect(fs.readFileSync(file, "utf-8")).toBe("{}\n");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["config.json"]);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps the mode of an existing file", () => {
    if (process.platform === "win32") return;
    const file = path.join(root, "config.json");
    fs.writeFileSync(file, "{}\n");
    fs.chmodSync(file, 0o644);

    writeFileAtomic(file, '{ "a": 1 }\n');

    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
  });

  it("writes through a symlink instead of replacing it", () => {
    if (process.platform === "win32") return;
    const target = path.join(root, "dotfiles", "config.json");
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, "{}\n");
    const link = path.join(root, "config.json");
    fs.symlinkSync(target, link);

    writeFileAtomic(link, '{ "a": 1 }\n');

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe('{ "a": 1 }\n');
  });
});

describe("updateJsonConfig", () => {
  it("keeps comments and the rest of the file", () => {
    const file = path.join(root, "settings.json");
    const original = [
      "{",
      "  // keep me",
      '  "theme": "dark", /* and me */',
      '  "mcpServers": {',
      '    "other": { "command": "x" },',
      "  },",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(file, original);

    upsertJsonMcpServer(file, "mcpServers", { command: "bun", args: ["serve"] }, "openez");

    const text = fs.readFileSync(file, "utf-8");
    expect(text).toContain("// keep me");
    expect(text).toContain('"theme": "dark", /* and me */');
    const saved = readJsonConfig(file);
    expect(saved.mcpServers.other).toEqual({ command: "x" });
    expect(saved.mcpServers.openez).toEqual({ command: "bun", args: ["serve"] });
  });

  it("does not rewrite a file whose content would not change", () => {
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, '{ "a": 1 }');
    const before = fs.statSync(file).mtimeMs;

    updateJsonConfig(file, (config) => {
      config.a = 1;
    });

    expect(fs.readFileSync(file, "utf-8")).toBe('{ "a": 1 }');
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });

  it("removes keys the update deleted", () => {
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, '{\n  // note\n  "a": 1,\n  "b": { "c": 2, "d": 3 }\n}\n');

    updateJsonConfig(file, (config) => {
      delete config.b.c;
    });

    expect(readJsonConfig(file)).toEqual({ a: 1, b: { d: 3 } });
    expect(fs.readFileSync(file, "utf-8")).toContain("// note");
  });

  it("throws a ConfigFileError and leaves a file it cannot parse alone", () => {
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, "{ broken");

    expect(() => updateJsonConfig(file, () => {})).toThrow(ConfigFileError);
    expect(fs.readFileSync(file, "utf-8")).toBe("{ broken");
  });

  it("refuses a file that holds something other than an object", () => {
    const file = path.join(root, "settings.json");
    fs.writeFileSync(file, "[1, 2]");

    expect(() => readJsonConfig(file)).toThrow("does not hold a JSON object");
  });
});

describe("openez setup error output", () => {
  it("prints a config file error as one line without a stack trace", async () => {
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), "{ broken");

    const child = Bun.spawn(
      [
        Bun.argv[0]!,
        path.resolve(import.meta.dir, "../apps/cli/src/cli.ts"),
        "setup",
        "cursor",
        project,
      ],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home, OPENEZ_DEBUG: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await child.exited;
    const stderr = await new Response(child.stderr).text();

    expect(exitCode).toBe(1);
    expect(stderr.trim().split("\n")).toHaveLength(1);
    expect(stderr).toStartWith("Error: Could not parse");
  });
});
