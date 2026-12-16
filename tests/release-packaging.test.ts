import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  TARGETS,
  archiveName,
  npmPlatformPackage,
  parseSums,
  scoopManifest,
  withPlatformDependencies,
  writePlatformPackages,
} from "../apps/cli/scripts/release/packaging";

const repoRoot = path.resolve(import.meta.dir, "..");
const sha = (n: number) => n.toString(16).padStart(64, "0");
const sums = Object.fromEntries(TARGETS.map(({ target }, i) => [archiveName(target), sha(i + 1)]));

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openez-release-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("release packaging", () => {
  it("reads sha256sum output, with or without the binary marker", () => {
    expect(
      parseSums(`${sha(1)}  openez-linux-x64.tar.gz\n${sha(2)} *openez-win32-x64.zip\n`),
    ).toEqual({
      "openez-linux-x64.tar.gz": sha(1),
      "openez-win32-x64.zip": sha(2),
    });
  });

  it("writes a Scoop manifest for the Windows archive", () => {
    const manifest = JSON.parse(scoopManifest("1.8.0", sums));
    expect(manifest.version).toBe("1.8.0");
    expect(manifest.bin).toBe("openez.exe");
    expect(manifest.architecture["64bit"]).toEqual({
      url: "https://github.com/asta-nguyen/openez-graph/releases/download/v1.8.0/openez-win32-x64.zip",
      hash: sums["openez-win32-x64.zip"],
    });
    expect(() => scoopManifest("v1.8.0", sums)).toThrow("not semver");
    expect(() => scoopManifest("1.8.0", {})).toThrow("No SHA-256");
  });

  it("writes one npm package per platform with its executable and os/cpu", () => {
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    for (const { target } of TARGETS) {
      const name = `openez-${target}${target.startsWith("win32") ? ".exe" : ""}`;
      fs.writeFileSync(path.join(bin, name), target);
    }
    const dirs = writePlatformPackages("1.8.0", bin, path.join(tmp, "out"));
    expect(dirs).toHaveLength(5);
    const mac = JSON.parse(
      fs.readFileSync(path.join(tmp, "out/cli-darwin-arm64/package.json"), "utf8"),
    );
    expect(mac).toMatchObject({
      name: "@openez-graph/cli-darwin-arm64",
      version: "1.8.0",
      os: ["darwin"],
      cpu: ["arm64"],
      files: ["bin", "README.md"],
    });
    expect(fs.readFileSync(path.join(tmp, "out/cli-darwin-arm64/README.md"), "utf8")).toContain(
      "npm install -g @openez-graph/cli",
    );
    expect(fs.readFileSync(path.join(tmp, "out/cli-darwin-arm64/bin/openez"), "utf8")).toBe(
      "darwin-arm64",
    );
    expect(fs.existsSync(path.join(tmp, "out/cli-win32-x64/bin/openez.exe"))).toBe(true);
  });

  it("adds every platform package to @openez-graph/cli at the release version", () => {
    const cli = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/cli/package.json"), "utf8"));
    expect(cli.name).toBe("@openez-graph/cli");
    expect(cli.bin.openez).toBe("launcher/openez.cjs");
    expect(cli.files).toContain("launcher");
    const prepared = withPlatformDependencies(cli, "1.8.0");
    expect(prepared.version).toBe("1.8.0");
    expect(prepared.optionalDependencies).toEqual(
      Object.fromEntries(TARGETS.map(({ target }) => [npmPlatformPackage(target), "1.8.0"])),
    );
  });
});

describe.skipIf(process.platform === "win32")("npm launcher", () => {
  function install(withPlatformPackage: boolean) {
    const pkg = path.join(tmp, "node_modules/@openez-graph/cli");
    fs.mkdirSync(path.join(pkg, "launcher"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "apps/cli/launcher/openez.cjs"),
      path.join(pkg, "launcher/openez.cjs"),
    );
    if (withPlatformPackage) {
      const platform = path.join(
        tmp,
        `node_modules/@openez-graph/cli-${process.platform}-${process.arch}`,
      );
      fs.mkdirSync(path.join(platform, "bin"), { recursive: true });
      fs.writeFileSync(path.join(platform, "package.json"), "{}");
      fs.writeFileSync(
        path.join(platform, "bin/openez"),
        '#!/bin/sh\necho "standalone $*"\nexit 3\n',
        { mode: 0o755 },
      );
    }
    return path.join(pkg, "launcher/openez.cjs");
  }

  it("runs the platform executable with the arguments and its exit code", () => {
    const launcher = install(true);
    let output = "";
    let status = 0;
    try {
      execFileSync("node", [launcher, "setup", "claude"], { encoding: "utf8" });
    } catch (error: any) {
      output = String(error.stdout);
      status = error.status;
    }
    expect(output.trim()).toBe("standalone setup claude");
    expect(status).toBe(3);
  });

  it("falls back to Bun and the bundled CLI without a platform package", () => {
    const launcher = install(false);
    const fakeBun = path.join(tmp, "fake-bun");
    fs.writeFileSync(fakeBun, '#!/bin/sh\necho "bun $*"\n', { mode: 0o755 });
    const output = execFileSync("node", [launcher, "--version"], {
      encoding: "utf8",
      env: { ...process.env, OPENEZ_BUN: fakeBun },
    });
    expect(output.trim()).toBe(
      `bun ${path.join(tmp, "node_modules/@openez-graph/cli/dist/cli.cjs")} --version`,
    );
  });
});
