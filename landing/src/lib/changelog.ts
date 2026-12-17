// Reads the repository's CHANGELOG.md at build time and splits it into releases for /changelog.
// Only the Markdown the changelog uses is understood: `###` headings, paragraphs, `-` lists
// (nested by two spaces), and inline code, bold and links. Everything renders as React text,
// so nothing in the file is injected as HTML.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] };

export type ListItem = { content: Inline[]; children: ListItem[] };

export type Block =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; content: Inline[] }
  | { kind: "list"; items: ListItem[] };

export type Release = {
  version: string;
  /** `YYYY-MM-DD`, or null when the heading has no date */
  date: string | null;
  /** GitHub compare link from the changelog's reference definitions, when it names two versions */
  compareUrl: string | null;
  blocks: Block[];
};

// next build runs in landing/, so the changelog is one folder up
const CHANGELOG_PATH = join(process.cwd(), "..", "CHANGELOG.md");

const RELEASE_HEADING = /^## \[([^\]]+)\](?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*$/;
const REFERENCE = /^\[([^\]]+)\]:\s+(\S+)\s*$/;
const LIST_ITEM = /^( *)- (.*)$/;

export function readReleases(path = CHANGELOG_PATH): Release[] {
  // The landing can be built without the rest of the repository; the page then lists nothing.
  // /changelog is prerendered, so the file is read during the build only; the ignore comments
  // stop the bundler from copying the whole project into the server output to serve this read.
  if (!existsSync(/*turbopackIgnore: true*/ path)) return [];
  return parseChangelog(readFileSync(/*turbopackIgnore: true*/ path, "utf8"));
}

export function parseChangelog(markdown: string): Release[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const references = new Map<string, string>();
  for (const line of lines) {
    const match = REFERENCE.exec(line);
    if (match) references.set(match[1]!, match[2]!);
  }

  const releases: Release[] = [];
  let current: { release: Release; lines: string[] } | null = null;
  const finish = () => {
    if (current) current.release.blocks = parseBlocks(current.lines);
  };

  for (const line of lines) {
    const heading = RELEASE_HEADING.exec(line);
    if (heading) {
      finish();
      const version = heading[1]!;
      const release: Release = {
        version,
        date: heading[2] ?? null,
        compareUrl: compareUrl(references.get(version)),
        blocks: [],
      };
      current = { release, lines: [] };
      // Unreleased changes are not out yet, so the page only lists versions people can install.
      if (version.toLowerCase() !== "unreleased") releases.push(release);
      continue;
    }
    if (current && !REFERENCE.test(line)) current.lines.push(line);
  }
  finish();
  return releases;
}

// Links that end in `...HEAD` were written before the version was tagged and point at moving code.
function compareUrl(url: string | undefined): string | null {
  if (!url || !url.startsWith("https://github.com/") || url.endsWith("...HEAD")) return null;
  return url;
}

function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  // Each entry is a list item and the indent of its dash; nested items attach to the last one
  // with a smaller indent.
  let list: { items: ListItem[]; stack: { indent: number; item: ListItem }[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: "paragraph", content: parseInline(paragraph.join(" ")) });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push({ kind: "list", items: list.items });
      list = null;
    }
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    if (line.startsWith("### ")) {
      flushParagraph();
      flushList();
      blocks.push({ kind: "heading", text: line.slice(4).trim() });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flushParagraph();
      const indent = item[1]!.length;
      const entry: ListItem = { content: parseInline(item[2]!), children: [] };
      list ??= { items: [], stack: [] };
      while (list.stack.length > 0 && list.stack[list.stack.length - 1]!.indent >= indent) {
        list.stack.pop();
      }
      const parent = list.stack[list.stack.length - 1];
      (parent ? parent.item.children : list.items).push(entry);
      list.stack.push({ indent, item: entry });
      continue;
    }
    // An indented line under a list item continues that item's text.
    if (list && /^\s/.test(line) && list.stack.length > 0) {
      const last = list.stack[list.stack.length - 1]!.item;
      last.content.push({ kind: "text", text: " " }, ...parseInline(line.trim()));
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  return blocks;
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) {
      out.push({ kind: "text", text: buffer });
      buffer = "";
    }
  };

  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i) {
        flush();
        out.push({ kind: "code", text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (char === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ kind: "strong", children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (char === "[") {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/.exec(text.slice(i));
      if (link) {
        flush();
        out.push({ kind: "link", href: link[2]!, children: parseInline(link[1]!) });
        i += link[0].length;
        continue;
      }
    }
    buffer += char;
    i++;
  }
  flush();
  return out;
}

/** Anchor id for a version, such as `v1-9-0` */
export function releaseId(version: string): string {
  return `v${version.replace(/[^0-9A-Za-z]+/g, "-")}`;
}
