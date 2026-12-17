import { describe, expect, test } from "bun:test";
import path from "node:path";
import { parseChangelog, parseInline, readReleases, releaseId } from "../landing/src/lib/changelog";

const sample = `# Changelog

## [Unreleased]

- Not out yet.

## [1.2.0] - 2026-12-17

Run \`openez reindex <path>\` after upgrading.

### Added

- **Fast scan** — skips \`node_modules\`.
  - nested item
    continued line
- Plain item with a [link](https://example.com/x).

### Fixed

- One fix.

## [1.1.0] - 2026-12-01

- Older.

[Unreleased]: https://github.com/o/r/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/o/r/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/o/r/compare/fbcad4f...HEAD
`;

describe("landing changelog parser", () => {
  test("splits releases, drops Unreleased and keeps dates and compare links", () => {
    const releases = parseChangelog(sample);
    expect(releases.map((r) => [r.version, r.date, r.compareUrl])).toEqual([
      ["1.2.0", "2026-12-17", "https://github.com/o/r/compare/v1.1.0...v1.2.0"],
      ["1.1.0", "2026-12-01", null],
    ]);
  });

  test("parses paragraphs, headings and nested lists", () => {
    const [release] = parseChangelog(sample);
    expect(release!.blocks.map((b) => b.kind)).toEqual([
      "paragraph",
      "heading",
      "list",
      "heading",
      "list",
    ]);
    const list = release!.blocks[2];
    if (list?.kind !== "list") throw new Error("expected list");
    expect(list.items).toHaveLength(2);
    expect(list.items[0]!.children).toHaveLength(1);
    expect(list.items[0]!.children[0]!.content).toEqual([
      { kind: "text", text: "nested item" },
      { kind: "text", text: " " },
      { kind: "text", text: "continued line" },
    ]);
  });

  test("parses inline code, bold and links without treating text as HTML", () => {
    expect(parseInline("a `<b>` **bold `x`** [l](https://e.com) <i>")).toEqual([
      { kind: "text", text: "a " },
      { kind: "code", text: "<b>" },
      { kind: "text", text: " " },
      {
        kind: "strong",
        children: [
          { kind: "text", text: "bold " },
          { kind: "code", text: "x" },
        ],
      },
      { kind: "text", text: " " },
      { kind: "link", href: "https://e.com", children: [{ kind: "text", text: "l" }] },
      { kind: "text", text: " <i>" },
    ]);
    expect(parseInline("[js](javascript:alert(1))")).toEqual([
      { kind: "text", text: "[js](javascript:alert(1))" },
    ]);
  });

  test("reads the repository changelog and returns nothing when it is missing", () => {
    const releases = readReleases(path.resolve(import.meta.dir, "../CHANGELOG.md"));
    expect(releases.length).toBeGreaterThan(10);
    expect(releases.every((r) => r.version !== "Unreleased" && r.blocks.length > 0)).toBe(true);
    expect(new Set(releases.map((r) => releaseId(r.version))).size).toBe(releases.length);
    expect(readReleases(path.resolve(import.meta.dir, "missing-changelog.md"))).toEqual([]);
  });

  test("makes anchor ids from versions", () => {
    expect(releaseId("1.9.0")).toBe("v1-9-0");
  });
});
