import { describe, expect, it } from "bun:test";

import { codeSearchText } from "../packages/indexer/src/languages";

// Previous implementation, kept as the reference the early-stop version must match.
function oldCodeSearchText(text: string): string {
  const terms = text.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?=[A-Z][a-z]|\b)/g) ?? [];
  const unique = new Set<string>();
  for (let i = 0; i < terms.length && unique.size < 256; i++) {
    const term = terms[i].toLowerCase();
    if (term.length > 1) unique.add(term);
  }
  return Array.from(unique).join(" ");
}

describe("codeSearchText", () => {
  const inputs: Array<[string, string]> = [
    ["empty", ""],
    ["camelCase", "getUserById parseHTMLDocument XMLHttpRequest HTTPResponse"],
    ["ALLCAPS runs", "const MAX_RETRY_COUNT = 10; API_URL HTMLParser ABC"],
    ["digits and short terms", "x = a1 + b2 + 3 + 12ab + v2.0 + a_b_c + x"],
    ["unicode and punctuation", "héllo wörld 日本語 foo—bar (baz); qux"],
    [
      "more than 256 unique",
      Array.from({ length: 400 }, (_, i) => `term${i} alphaBeta${i}`).join(" "),
    ],
    [
      "large input",
      Array.from(
        { length: 2000 },
        (_, i) => `function computeValue${i}(inputData${i}) { return inputData${i} * ${i}; }`,
      ).join("\n"),
    ],
  ];

  for (const [name, input] of inputs) {
    it(`matches the old implementation on ${name}`, () => {
      expect(codeSearchText(input)).toBe(oldCodeSearchText(input));
    });
  }

  it("stops at 256 unique terms in first-seen order", () => {
    const input = Array.from({ length: 300 }, (_, i) => `item${i}`).join(" ");
    const result = codeSearchText(input);
    expect(result).toBe(oldCodeSearchText(input));
    expect(result.split(" ")).toHaveLength(256);
    expect(result.startsWith("item0 item1 ")).toBe(true);
  });
});
