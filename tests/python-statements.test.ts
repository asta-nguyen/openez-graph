import { describe, expect, it } from "bun:test";

import {
  blankPythonTrivia,
  pythonLogicalStatements,
} from "../packages/indexer/src/python-resolver";

describe("pythonLogicalStatements", () => {
  it("splits on semicolons, joins bracket and backslash continuations", () => {
    const source = "import a, \\\n    b\nx = (1,\n     2); y = 3\n\nfrom m import (\n    c,\n)\n";
    expect(pythonLogicalStatements(blankPythonTrivia(source))).toEqual([
      { text: "import a,      b", startLine: 1 },
      { text: "x = (1,\n     2)", startLine: 3 },
      { text: " y = 3", startLine: 4 },
      { text: "from m import (\n    c,\n)", startLine: 6 },
    ]);
  });

  it("handles a very long expression in linear time", () => {
    const body = Array.from({ length: 20_000 }, (_, index) => `    "key${index}": ${index},`);
    const source = ["data = {", ...body, "}", "done = True"].join("\n");
    const started = performance.now();
    const statements = pythonLogicalStatements(blankPythonTrivia(source));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(statements).toHaveLength(2);
    expect(statements[1]).toEqual({ text: "done = True", startLine: 20_003 });
  });
});
