import { describe, expect, it } from "bun:test";

import { blankPythonTrivia } from "../packages/indexer/src/python-resolver";

describe("blankPythonTrivia", () => {
  it("blanks `#` comments and keeps newlines", () => {
    const source = "x = 1 # note\n# full line\ny = 2";
    expect(blankPythonTrivia(source)).toBe("x = 1       \n           \ny = 2");
    expect(blankPythonTrivia("x = 1 # tail")).toBe("x = 1       ");
  });

  it("blanks r/b/f/u string prefix combinations", () => {
    const source = [
      'a = r"raw"',
      "b = B'bytes'",
      'c = fr"f{1}"',
      "d = u'''u",
      "doc'''",
      "e = Rb'raw bytes'",
      'f = F"f"',
      "g = U'u'",
      'h = rr"double"',
      "i = bR'raw bytes'",
    ].join("\n");
    expect(blankPythonTrivia(source)).toBe(
      [
        "a =       ",
        "b =         ",
        "c =         ",
        "d =      ",
        "      ",
        "e =              ",
        "f =     ",
        "g =     ",
        "h =           ",
        "i =              ",
      ].join("\n"),
    );
  });

  it("does not treat a prefix that is the tail of an identifier as a string", () => {
    const source = [
      'x = bar"ab"',
      'y = br"ok"',
      'r = r"ok"',
      "for r in range(3):",
      "    pass",
      'z = name"literal"',
    ].join("\n");
    expect(blankPythonTrivia(source)).toBe(
      [
        'x = bar"ab"',
        "y =       ",
        "r =      ",
        "for r in range(3):",
        "    pass",
        'z = name"literal"',
      ].join("\n"),
    );
  });

  it("blanks single and triple quoted strings, keeping newlines", () => {
    const source = [
      'a = "double"',
      "b = 'single'",
      'c = """triple',
      `line "q" 'q'"""`,
      "d = '''triple",
      `line "q" 'q' '''`,
    ].join("\n");
    expect(blankPythonTrivia(source)).toBe(
      [
        "a =         ",
        "b =         ",
        "c =          ",
        "               ",
        "d =          ",
        "                ",
      ].join("\n"),
    );
  });

  it("handles escapes in non-raw strings and backslashes in raw strings", () => {
    const source = [
      'a = "a\\"b"',
      "b = 'a\\\\b'",
      'c = "tab\\t"',
      'd = r"raw\\"tail"',
      "e = r'a\\'tail'",
      'f = """a\\"\\"\\"b"""',
    ].join("\n");
    expect(blankPythonTrivia(source)).toBe(
      [
        "a =       ",
        "b =       ",
        "c =        ",
        'd =        tail"',
        "e =      tail'",
        "f =               ",
      ].join("\n"),
    );
  });

  it("stops unterminated single-line strings at the newline and blanks to EOF", () => {
    const source = [
      'a = "oops',
      "next = 1",
      "b = 'oops # not comment",
      "next = 2",
      'c = """eof',
      "still",
      "d = '''one",
      "two",
    ].join("\n");
    expect(blankPythonTrivia(source)).toBe(
      [
        "a =      ",
        "next = 1",
        "b =                    ",
        "next = 2",
        "c =       ",
        "     ",
        "          ",
        "   ",
      ].join("\n"),
    );
  });

  it("blanks an escaped newline in a non-raw string", () => {
    const source = 'a = "a\\\nb"\nnext = 1';
    expect(blankPythonTrivia(source)).toBe("a =       \nnext = 1");
  });

  it("keeps `#` inside string literals from starting a comment", () => {
    const source = ['a = "a # b" # tail', "b = 'x # y'", 'c = r"# raw"', "next = 1"].join("\n");
    expect(blankPythonTrivia(source)).toBe(
      ["a =               ", "b =        ", "c =         ", "next = 1"].join("\n"),
    );
  });
});
