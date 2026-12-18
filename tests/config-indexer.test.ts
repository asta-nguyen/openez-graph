import { describe, expect, it } from "bun:test";

import { indexConfig } from "../packages/indexer/src/languages";

describe("config indexing", () => {
  it("chunks YAML by top-level keys", () => {
    const chunks = indexConfig("service:\n  port: 3000\ndatabase:\n  host: localhost\n", "yaml");

    expect(chunks.map((chunk) => chunk.heading)).toEqual(["service", "database"]);
  });

  it("gives each JSON chunk the lines of its top-level member", () => {
    const json = [
      "{",
      '  "name": "app",',
      '  "scripts": {',
      '    "build": "tsc",',
      '    "odd": "} { , ]"',
      "  },",
      '  "files": [',
      '    "dist"',
      "  ],",
      '  "private": true',
      "}",
    ].join("\n");
    const lines = indexConfig(json, "json").map((chunk) => [
      chunk.heading,
      chunk.metadata?.startLine,
      chunk.metadata?.endLine,
    ]);
    expect(lines).toEqual([
      ["name", 2, 2],
      ["scripts", 3, 6],
      ["files", 7, 9],
      ["private", 10, 10],
    ]);
  });

  it("gives top-level JSON array elements and unparsable files their lines", () => {
    const elements = indexConfig('[\n  1,\n  {"a":\n    [2]}\n]', "json");
    expect(elements.map((chunk) => [chunk.metadata?.startLine, chunk.metadata?.endLine])).toEqual([
      [2, 2],
      [3, 4],
    ]);
    const broken = indexConfig('{"a": 1,\n', "json");
    expect(broken[0].metadata).toMatchObject({ startLine: 1, endLine: 2 });
  });

  it("chunks JSON by top-level keys", () => {
    const chunks = indexConfig('{"service":{"port":3000},"enabled":true}', "json");

    expect(chunks.map((chunk) => chunk.heading)).toEqual(["service", "enabled"]);
  });

  it("marks TOML array tables", () => {
    const chunks = indexConfig('[package]\nname = "app"\n[[bin]]\nname = "cli"\n', "toml");

    expect(chunks.map((chunk) => chunk.heading)).toEqual(["package", "bin"]);
    expect(chunks[1].metadata.arrayTable).toBe(true);
  });
});
