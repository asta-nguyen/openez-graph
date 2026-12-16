import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "bun:test";

import { registerEmbeddedAssets } from "../packages/config/src/embedded";
import { resolveBundledFile } from "../packages/db/src/sqlite/workspace-db";
import { loadNativeBinding, resetNativeBindingCache } from "../packages/indexer/src/native-binding";
import { resolveCliInvocation } from "../apps/cli/src/resolve-cli";

// A standalone executable (apps/cli/scripts/build-binary.ts) registers its embedded files before
// the CLI loads. These tests stand in for that registration.
afterEach(() => {
  delete (globalThis as Record<string, unknown>).__OPENEZ_EMBEDDED__;
  resetNativeBindingCache();
});

describe("standalone executable", () => {
  it("has agents launch the executable itself as the MCP server", () => {
    registerEmbeddedAssets({ version: "9.9.9", files: {} });

    const invocation = resolveCliInvocation();
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.args).toEqual(["serve", "--mcp"]);
  });

  it("copies SQLite templates from the embedded files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-embedded-"));
    try {
      const template = path.join(dir, "embedded-template.sqlite");
      fs.writeFileSync(template, "");
      registerEmbeddedAssets({ version: "9.9.9", files: { "template.sqlite": template } });
      expect(resolveBundledFile("template.sqlite")).toBe(template);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads the embedded native addon before looking in node_modules", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-embedded-"));
    try {
      const addon = path.join(dir, "fake-native.cjs");
      fs.writeFileSync(addon, "module.exports = { embedded: true };");
      registerEmbeddedAssets({ version: "9.9.9", files: { "openez-native.node": addon } });
      resetNativeBindingCache();
      expect(loadNativeBinding()).toEqual({ embedded: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
