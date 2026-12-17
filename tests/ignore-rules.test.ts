import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, test } from "bun:test";

import {
  compileIgnoreRules,
  createIgnoreMatcher,
  parseIgnoreLines,
  type IgnoreRule,
} from "../packages/indexer/src/ignore-rules";

/** The rule-by-rule evaluation that compileIgnoreRules replaces: the last matching rule wins. */
function referenceMatch(rules: IgnoreRule[], relativePath: string, isDir: boolean) {
  let result: boolean | undefined;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let rel = relativePath;
    if (rule.base) {
      if (!relativePath.startsWith(`${rule.base}/`)) continue;
      rel = relativePath.slice(rule.base.length + 1);
    }
    if (rule.test(rel)) result = !rule.negate;
  }
  return result;
}

function groupedMatch(rules: IgnoreRule[], relativePath: string, isDir: boolean) {
  const groups = compileIgnoreRules(rules);
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index]!;
    if (group.dirOnly && !isDir) continue;
    let rel = relativePath;
    if (group.base) {
      if (!relativePath.startsWith(`${group.base}/`)) continue;
      rel = relativePath.slice(group.base.length + 1);
    }
    if (group.test(rel)) return !group.negate;
  }
  return undefined;
}

const RULES = `
*.log
*.pem
.env
.env.*
!.env.example
build/
/out
docs/**
!docs/keep.md
*.{json,yml}
!package.json
src/a[1].ts
**/fixtures/*.snap
cache/
!cache/
`;

const PATHS = [
  "app.log",
  "src/app.log",
  "certs/server.PEM",
  "certs/server.pem",
  ".env",
  "config/.env.local",
  "config/.env.example",
  "build",
  "src/build",
  "out",
  "src/out",
  "docs",
  "docs/guide.md",
  "docs/keep.md",
  "data.json",
  "package.json",
  "web/package.json",
  "ci.yml",
  "src/a[1].ts",
  "src/a1.ts",
  "test/fixtures/x.snap",
  "test/fixtures/deep/x.snap",
  "cache",
  "src/index.ts",
];

describe("compileIgnoreRules", () => {
  for (const nocase of [false, true]) {
    test(`gives the same result as rule-by-rule matching (nocase: ${nocase})`, () => {
      for (const base of ["", "pkg"]) {
        const rules = parseIgnoreLines(RULES, base, { nocase });
        for (const raw of PATHS) {
          const relativePath = base ? `${base}/${raw}` : raw;
          for (const isDir of [false, true]) {
            expect([relativePath, isDir, groupedMatch(rules, relativePath, isDir)]).toEqual([
              relativePath,
              isDir,
              referenceMatch(rules, relativePath, isDir),
            ]);
          }
        }
      }
    });
  }

  test("merges neighbouring rules and keeps rules without a compiled glob apart", () => {
    const rules: IgnoreRule[] = [
      ...parseIgnoreLines("*.log\n*.tmp\n!keep.log\ndocs/**\n*.bak"),
      { negate: false, dirOnly: false, base: "", test: (p) => p.endsWith(".secret") },
    ];
    // *.log + *.tmp | !keep.log | docs/** | *.bak | the function rule
    expect(compileIgnoreRules(rules)).toHaveLength(5);
    expect(groupedMatch(rules, "a/b.tmp", false)).toBe(true);
    expect(groupedMatch(rules, "keep.log", false)).toBe(false);
    expect(groupedMatch(rules, "x.secret", false)).toBe(true);
  });
});

describe("createIgnoreMatcher with nested .gitignore files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-ignore-rules-"));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  test("applies the root, nested and built-in rules like before", () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\ngenerated/\n");
    fs.mkdirSync(path.join(root, "pkg"));
    fs.writeFileSync(path.join(root, "pkg", ".gitignore"), "!important.log\n*.tmp\n");
    const isIgnored = createIgnoreMatcher({
      rootPath: root,
      defaults: parseIgnoreLines(".env\n.env.*\n!.env.example", "", { nocase: true }),
      openez: parseIgnoreLines("!.env.local\n"),
    });
    expect(isIgnored("app.log")).toBe(true);
    expect(isIgnored("pkg/important.log")).toBe(false);
    expect(isIgnored("pkg/other.log")).toBe(true);
    expect(isIgnored("pkg/x.tmp")).toBe(true);
    expect(isIgnored("x.tmp")).toBe(false);
    expect(isIgnored("generated/a.ts")).toBe(true);
    expect(isIgnored("src/.ENV")).toBe(true);
    expect(isIgnored(".env.example")).toBe(false);
    expect(isIgnored(".env.local")).toBe(false);
    expect(isIgnored("src/index.ts")).toBe(false);
  });
});
