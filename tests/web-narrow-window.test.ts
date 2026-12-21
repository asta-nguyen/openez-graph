import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { SidebarTrigger } from "@openez-graph/ui";
import { MobileNavBar } from "../apps/web/src/components/sidebar";

type El = { type: unknown; props: { className?: string; children?: unknown } };

function walk(node: unknown, visit: (el: El) => void): void {
  if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const el = node as El;
  visit(el);
  walk(el.props.children, visit);
}

describe("dashboard on a narrow window", () => {
  test("a bar with a button that opens the sidebar drawer shows only below the md breakpoint", () => {
    const bar = MobileNavBar() as El;
    expect(bar.props.className?.split(/\s+/)).toContain("md:hidden");
    const types: unknown[] = [];
    walk(bar, (el) => types.push(el.type));
    expect(types).toContain(SidebarTrigger);
  });

  test("the root layout puts the bar above the page", () => {
    const root = fs.readFileSync(
      path.join(import.meta.dir, "../apps/web/src/routes/__root.tsx"),
      "utf8",
    );
    expect(root.indexOf("<MobileNavBar />")).toBeGreaterThan(-1);
    expect(root.indexOf("<MobileNavBar />")).toBeLessThan(root.indexOf("<main"));
  });

  test("a one-column grid can shrink below a wide table's width", () => {
    const css = fs.readFileSync(path.join(import.meta.dir, "../apps/web/src/globals.css"), "utf8");
    const narrow = css.slice(css.indexOf("@media (max-width: 960px)"));
    const rule = narrow.match(/\.grid\.cols-2\s*\{([^}]*)\}/);
    expect(rule?.[1]).toContain("grid-template-columns: minmax(0, 1fr)");
  });
});
