/**
 * References in an Angular template, inline (`template: "..."`) or in its
 * `templateUrl` file: bare calls in bindings and interpolations
 * (`(click)="addItem()"`, `[title]="label()"`, `{{ total() }}`,
 * `*ngIf="isOpen()"`, `@if (isOpen()) {`), which name members of the
 * component, and custom element tags (`<app-cart>`), which name another
 * component by its selector. Offsets are relative to `template`.
 */
export interface AngularTemplateReference {
  kind: "call" | "tag";
  name: string;
  start: number;
}

// Words before `(` that are template syntax or JavaScript, not a member call.
const IGNORED_CALLS = new Set(
  "if for switch case while function return typeof new track let of as".split(" "),
);
const CALL = /([A-Za-z_$][\w$]*)\s*\(/g;

/** `<app-cart …>` and other tags with a dash: custom elements, so components. */
const CUSTOM_TAG = /<([a-z][a-z0-9]*-[a-z0-9-]*)(?=[\s/>])/g;

/** The selector names a template tag can match: element selectors only. */
export function elementSelectors(selector: string): string[] {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter((part) => /^[a-z][a-z0-9]*-[a-z0-9-]*$/.test(part));
}

function addCalls(
  expression: string,
  offset: number,
  references: AngularTemplateReference[],
): void {
  for (const match of expression.matchAll(CALL)) {
    // `item.save(` and `list?.at(` call a member of a value; `a.b(` is not a
    // bare component member.
    const before = expression.slice(0, match.index).trimEnd();
    if (before.endsWith(".")) continue;
    const name = match[1]!;
    if (IGNORED_CALLS.has(name)) continue;
    references.push({ kind: "call", name, start: offset + match.index });
  }
}

export function angularTemplateReferences(template: string): AngularTemplateReference[] {
  const references: AngularTemplateReference[] = [];
  const markup = template.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, " "));

  // Event, property, two-way and structural bindings.
  const bindingRegex =
    /\s(\([\w.:-]+\)|\[\(?[\w.@-]+\)?\]|\*[\w-]+|on-[\w-]+|bind-[\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const binding of markup.matchAll(bindingRegex)) {
    const expression = binding[2] ?? binding[3] ?? "";
    const offset = binding.index + binding[0].length - expression.length - 1;
    addCalls(expression, offset, references);
  }
  // Interpolations.
  for (const interpolation of markup.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    addCalls(interpolation[1]!, interpolation.index + 2, references);
  }
  // Control flow blocks: `@if (cond())`, `@for (x of items(); track id(x))`, `@switch (v())`.
  for (const block of markup.matchAll(
    /@(?:if|else if|for|switch|case|defer)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g,
  )) {
    const expression = block[1]!;
    addCalls(expression, block.index + block[0].indexOf(expression), references);
  }
  for (const tag of markup.matchAll(CUSTOM_TAG)) {
    references.push({ kind: "tag", name: tag[1]!, start: tag.index + 1 });
  }
  return references;
}
