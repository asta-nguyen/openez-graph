import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, test } from "bun:test";

import {
  createIgnoreMatcher,
  lastMatch,
  literalTail,
  parseIgnoreLines,
  type IgnoreRule,
} from "../packages/indexer/src/ignore-rules";

// The indexer's own picomatch, the reference each rule's test is compared with.
const picomatch = createRequire(path.resolve(import.meta.dir, "../packages/indexer/package.json"))(
  "picomatch",
) as (glob: string, options: object) => (input: string) => boolean;

/** The forward scan that lastMatch replaces: every rule is tried and the last match wins. */
function forwardMatch(rules: IgnoreRule[], relativePath: string, isDir: boolean) {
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

const GLOBS = [
  "**/*.pem",
  "**/.env",
  "**/.env.*",
  "**/id_rsa",
  "**/docker-compose*.yml",
  "**/kubeconfig.{yaml,yml,json}",
  "**/config/database.yml",
  "config/master.key",
  "src/a[1].ts",
  "docs/**",
  "**/*~",
  "**/build",
  "**/*.\u00e9",
];

const PATHS = [
  ".env",
  "a/.env",
  "a/.ENV",
  "a/x.env",
  ".env.local",
  "certs/server.pem",
  "certs/server.PEM",
  "certs/server.pem/",
  ".pem",
  "id_rsa",
  "keys/ID_RSA",
  "keys/id_rsa.pub",
  "docker-compose.yml",
  "ops/docker-compose.prod.yml",
  "kubeconfig.yml",
  "config/database.yml",
  "app/config/database.yml",
  "config/master.key",
  "src/a[1].ts",
  "src/a1.ts",
  "docs",
  "docs/guide.md",
  "notes.txt~",
  "build",
  "src/build",
  "src/index.ts",
  "\u0130.ENV",
  "notes/foo.\u00e9",
  "notes/foo.\u00c9",
];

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
`;

describe("ignore rules", () => {
  test("literalTail keeps only text every match ends with", () => {
    expect(literalTail("**/*.pem")).toBe(".pem");
    expect(literalTail("**/.env")).toBe(".env");
    expect(literalTail("**/config/database.yml")).toBe("config/database.yml");
    expect(literalTail("config/master.key")).toBe("config/master.key");
    expect(literalTail("**/.env.*")).toBe("");
    expect(literalTail("**/kubeconfig.{yaml,yml,json}")).toBe("");
    expect(literalTail("docs/**")).toBe("");
  });

  for (const nocase of [false, true]) {
    test(`the end-of-path check never changes a glob's result (nocase: ${nocase})`, () => {
      for (const glob of GLOBS) {
        // parseIgnoreLines turns a line without "/" into `**/line` and keeps any other line as is.
        const rest = glob.slice(3);
        const line = glob.startsWith("**/") && !rest.includes("/") ? rest : glob;
        const [rule] = parseIgnoreLines(line, "", { nocase });
        const isMatch = picomatch(glob, { dot: true, nocase, nonegate: true });
        const isSelf = glob.endsWith("/**")
          ? picomatch(glob.slice(0, -3), { dot: true, nocase, nonegate: true })
          : null;
        for (const p of PATHS) {
          const expected = isMatch(p) && !(isSelf && isSelf(p));
          expect([glob, p, rule!.test(p)]).toEqual([glob, p, expected]);
        }
      }
    });

    test(`lastMatch gives the same result as the forward scan (nocase: ${nocase})`, () => {
      for (const base of ["", "pkg"]) {
        const rules = parseIgnoreLines(RULES, base, { nocase });
        for (const raw of [...PATHS, "app.log", "package.json", "data.json", "docs/keep.md"]) {
          const relativePath = base ? `${base}/${raw}` : raw;
          for (const isDir of [false, true]) {
            expect([relativePath, isDir, lastMatch(rules, relativePath, isDir)]).toEqual([
              relativePath,
              isDir,
              forwardMatch(rules, relativePath, isDir),
            ]);
          }
        }
      }
    });
  }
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

describe("escaped ~", () => {
  test("\\~ is a skip pattern for a name that starts with ~", () => {
    const rules = parseIgnoreLines("\\~$*\n");
    expect(lastMatch(rules, "docs/~$report.md", false)).toBe(true);
    expect(lastMatch(rules, "docs/report.md", false)).toBe(undefined);
  });
});
