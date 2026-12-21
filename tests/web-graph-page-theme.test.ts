import { describe, expect, test } from "bun:test";
import { GraphPageFrame } from "../apps/web/src/components/graph/GraphPageFrame";

describe("graph page theme", () => {
  test("the graph page scopes the dark theme to itself, so light mode keeps its text readable", () => {
    const element = GraphPageFrame({ children: "Graph view" }) as {
      type: unknown;
      props: { className: string; children: unknown };
    };
    expect(element.type).toBe("div");
    const classes = element.props.className.split(/\s+/);
    // `dark` switches the theme colours (the `.dark` block in globals.css) and `dark:` styles
    // (`@custom-variant dark (&:is(.dark *))`) for everything inside the page.
    expect(classes).toContain("dark");
    expect(classes).toContain("text-foreground");
    expect(element.props.children).toBe("Graph view");
  });
});
