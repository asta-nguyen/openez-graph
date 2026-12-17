import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import viteConfig from "../apps/web/vite.config";
import { isLoopbackDevHost, writeDevTokenFile } from "../apps/web/src/server/dev-token";

describe("isLoopbackDevHost", () => {
  it("treats Vite's default and loopback names as loopback", () => {
    for (const host of [undefined, "localhost", "127.0.0.1", "127.0.0.2", "::1", "[::1]"]) {
      expect(isLoopbackDevHost(host)).toBe(true);
    }
  });

  it("treats --host and network addresses as exposed", () => {
    for (const host of [true, false, "0.0.0.0", "::", "192.168.1.10", "example.local", ""]) {
      expect(isLoopbackDevHost(host)).toBe(false);
    }
  });
});

describe.skipIf(process.platform === "win32")("writeDevTokenFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-dev-token-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates the file readable only by the owner", () => {
    const file = path.join(dir, "nested", ".openez-dev-token");
    writeDevTokenFile(file, "a".repeat(64));
    expect(fs.readFileSync(file, "utf-8")).toBe("a".repeat(64));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("replaces an existing world-readable file with a private one", () => {
    const file = path.join(dir, ".openez-dev-token");
    fs.writeFileSync(file, "old", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    writeDevTokenFile(file, "b".repeat(64));
    expect(fs.readFileSync(file, "utf-8")).toBe("b".repeat(64));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("replaces a symlink instead of writing through it", () => {
    const target = path.join(dir, "target");
    fs.writeFileSync(target, "untouched");
    const file = path.join(dir, ".openez-dev-token");
    fs.symlinkSync(target, file);
    writeDevTokenFile(file, "c".repeat(64));
    expect(fs.readFileSync(target, "utf-8")).toBe("untouched");
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe("c".repeat(64));
  });
});

describe("Vite dev server", () => {
  it("never serves the dev token file and keeps Vite's default denied files", () => {
    const deny = (viteConfig as { server?: { fs?: { deny?: string[] } } }).server?.fs?.deny ?? [];
    expect(deny).toEqual(
      expect.arrayContaining([
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/.openez-dev-token",
        "**/.openez/**",
      ]),
    );
  });
});
