import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "bun:test";

import { registerEmbeddedAssets } from "../packages/config/src/embedded";
import { findChangelogPath } from "../apps/web/src/server/index";

const KEY = "__OPENEZ_EMBEDDED__";
const repoChangelog = path.resolve(import.meta.dir, "..", "CHANGELOG.md");
const originalCwd = process.cwd();
let tempDir: string | undefined;

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[KEY];
  process.chdir(originalCwd);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe("dashboard changelog", () => {
  it("serves the CHANGELOG.md embedded in a standalone executable", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-changelog-"));
    const embedded = path.join(tempDir, "embedded-CHANGELOG.md");
    fs.writeFileSync(embedded, "# Changelog\n\n## [9.9.9] - 2099-01-01\n");
    registerEmbeddedAssets({ version: "9.9.9", files: { "CHANGELOG.md": embedded } });

    expect(findChangelogPath()).toBe(embedded);
  });

  it("uses the repository changelog from source, never one in the current directory", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-changelog-cwd-"));
    fs.writeFileSync(path.join(tempDir, "CHANGELOG.md"), "# Someone else's project\n");
    process.chdir(tempDir);

    expect(findChangelogPath()).toBe(repoChangelog);
  });
});
