/**
 * Call resolution for the languages added without a dedicated resolver: Zig, PHP, Kotlin,
 * Swift, C and Dart. It only ever links a call to a single workspace symbol and gives up on
 * ambiguity, the same unique-only policy as the Ruby and Java resolvers:
 *
 * 1. Bare calls (`helper()`): a function nested in the caller, then (where a bare name can
 *    reach a member) a member of an enclosing type, then a same-file top-level symbol, then
 *    a unique top-level symbol of the language.
 * 2. Calls through the receiver of the enclosing type (`self.scale()`, `$this->save()`):
 *    a member of that type only.
 * 3. Calls through a type name (`Point.init()`, `Cart::total()`): a member of that type.
 * 4. Calls through a variable or module alias (`p.scale()`, `math.addOne()`): a unique
 *    callable with that name, except for names too common to identify a symbol.
 *
 * Symbol names use `::` between scopes (`Point::init`), as the tree-sitter walker writes them.
 */

export const UNIQUE_RESOLVER_LANGUAGES: ReadonlySet<string> = new Set([
  "zig",
  "php",
  "kotlin",
  "swift",
  "c",
  "dart",
]);

interface LanguageRules {
  /** Receivers that mean "the enclosing type" (`self`, `this`). */
  selfNames: ReadonlySet<string>;
  /** Whether a bare call can name a member of an enclosing type (Kotlin, Swift, Dart). */
  implicitMembers: boolean;
  /** Receivers that always name code outside the workspace (Zig `std`). */
  externalRoots: ReadonlySet<string>;
  /** Languages whose symbols a call may reach (C also calls into C++-parsed headers). */
  targetLanguages: ReadonlySet<string>;
  /**
   * Standard-library functions called bare everywhere (`check`, `print`): a bare call only
   * reaches a workspace function of that name in the same file.
   */
  builtins: ReadonlySet<string>;
}

const RULES: Record<string, LanguageRules> = {
  zig: {
    selfNames: new Set(["self", "Self", "@This()"]),
    implicitMembers: false,
    externalRoots: new Set(["std", "builtin"]),
    targetLanguages: new Set(["zig"]),
    builtins: new Set(),
  },
  php: {
    selfNames: new Set(["this", "self", "static"]),
    implicitMembers: false,
    externalRoots: new Set(["parent"]),
    targetLanguages: new Set(["php"]),
    builtins: new Set([
      "array_map",
      "count",
      "explode",
      "implode",
      "in_array",
      "isset",
      "sprintf",
      "strlen",
    ]),
  },
  kotlin: {
    selfNames: new Set(["this"]),
    implicitMembers: true,
    externalRoots: new Set(["super"]),
    targetLanguages: new Set(["kotlin"]),
    builtins: new Set([
      "TODO",
      "also",
      "apply",
      "arrayOf",
      "assert",
      "buildList",
      "buildMap",
      "buildString",
      "check",
      "checkNotNull",
      "emptyList",
      "emptyMap",
      "error",
      "lazy",
      "let",
      "listOf",
      "mapOf",
      "maxOf",
      "minOf",
      "mutableListOf",
      "mutableMapOf",
      "print",
      "println",
      "repeat",
      "require",
      "requireNotNull",
      "run",
      "setOf",
      "with",
    ]),
  },
  swift: {
    selfNames: new Set(["self", "Self"]),
    implicitMembers: true,
    externalRoots: new Set(["super"]),
    targetLanguages: new Set(["swift"]),
    builtins: new Set([
      "abs",
      "assert",
      "debugPrint",
      "fatalError",
      "max",
      "min",
      "precondition",
      "print",
      "stride",
      "zip",
    ]),
  },
  c: {
    selfNames: new Set(),
    implicitMembers: false,
    externalRoots: new Set(),
    targetLanguages: new Set(["c", "cpp"]),
    builtins: new Set(["free", "malloc", "memcpy", "memset", "printf", "strlen"]),
  },
  dart: {
    selfNames: new Set(["this"]),
    implicitMembers: true,
    externalRoots: new Set(["super"]),
    targetLanguages: new Set(["dart"]),
    builtins: new Set(["identical", "print"]),
  },
};

/** Method names so common on library types that a call through a variable says nothing. */
const COMMON_MEMBER_NAMES = new Set([
  "add",
  "addAll",
  "append",
  "apply",
  "clear",
  "close",
  "contains",
  "count",
  "equals",
  "filter",
  "find",
  "first",
  "forEach",
  "get",
  "has",
  "hashCode",
  "init",
  "insert",
  "isEmpty",
  "join",
  "keys",
  "last",
  "length",
  "let",
  "map",
  "pop",
  "print",
  "println",
  "push",
  "put",
  "read",
  "reduce",
  "remove",
  "run",
  "set",
  "size",
  "sort",
  "split",
  "toString",
  "trim",
  "values",
  "write",
]);

const CALLABLE_TYPES = new Set(["function", "method", "constructor", "init"]);
const TYPE_TYPES = new Set([
  "class",
  "struct",
  "enum",
  "union",
  "interface",
  "protocol",
  "object",
  "trait",
  "mixin",
  "extension",
  "typealias",
]);

export interface UniqueResolverSymbol {
  filePath: string;
  language: string;
  name: string;
  symbolType: string;
}

export interface UniqueResolverCall {
  filePath: string;
  language: string;
  callerName: string;
  calleeName: string;
}

export interface UniqueResolverTarget {
  filePath: string;
  symbolName: string;
}

export interface UniqueResolver {
  resolveCall(call: UniqueResolverCall): UniqueResolverTarget | null;
  /**
   * Kotlin `import shop.util.Money`: the file declaring a unique top-level `Money`, preferring
   * files under a `shop/util` directory when several do. Null for anything else.
   */
  resolvePackageImport(specifier: string, language: string): string | null;
}

function lastSegment(name: string): string {
  const index = name.lastIndexOf("::");
  return index < 0 ? name : name.slice(index + 2);
}

/** `A::B::m` → [`A::B::m`, `A::B`, `A`]: the caller first, then each enclosing scope. */
function scopesOf(callerName: string): string[] {
  const scopes: string[] = [];
  let scope = callerName;
  while (scope) {
    scopes.push(scope);
    const index = scope.lastIndexOf("::");
    if (index < 0) break;
    scope = scope.slice(0, index);
  }
  return scopes;
}

/** Split a callee into receiver segments and the called name: `$this->a->b` → [this, a], b. */
export function splitCallee(calleeName: string): { receiver: string[]; name: string } {
  const segments = calleeName
    .replace(/^\$/, "")
    .split(/\.|::|->|\?\.|!\./)
    .map((segment) => segment.replace(/^\$/, "").replace(/[!?]+$/, ""))
    .filter(Boolean);
  const name = segments.pop() ?? "";
  return { receiver: segments, name };
}

export function createUniqueResolver(symbols: UniqueResolverSymbol[]): UniqueResolver {
  const byName = new Map<string, UniqueResolverSymbol[]>();
  const byLast = new Map<string, UniqueResolverSymbol[]>();
  const typeNames = new Map<string, Set<string>>();
  for (const symbol of symbols) {
    if (symbol.symbolType === "test") continue;
    if (symbol.symbolType === "extension") {
      // A Swift extension names a type declared elsewhere: it is never a call target itself,
      // but its name still marks a type receiver (`String.slug()`).
      const names = typeNames.get(symbol.language) ?? new Set<string>();
      names.add(lastSegment(symbol.name));
      typeNames.set(symbol.language, names);
      continue;
    }
    const list = byName.get(symbol.name) ?? [];
    list.push(symbol);
    byName.set(symbol.name, list);
    const last = lastSegment(symbol.name);
    const lastList = byLast.get(last) ?? [];
    lastList.push(symbol);
    byLast.set(last, lastList);
    if (TYPE_TYPES.has(symbol.symbolType)) {
      const names = typeNames.get(symbol.language) ?? new Set<string>();
      names.add(last);
      typeNames.set(symbol.language, names);
    }
  }

  const unique = (candidates: UniqueResolverSymbol[]): UniqueResolverSymbol | null => {
    const distinct = new Map(candidates.map((c) => [`${c.filePath}\0${c.name}`, c]));
    return distinct.size === 1 ? [...distinct.values()][0] : null;
  };

  /** Symbols named exactly `name`, in the same file when there are any there. */
  const exact = (
    name: string,
    call: UniqueResolverCall,
    rules: LanguageRules,
    filter: (symbol: UniqueResolverSymbol) => boolean = () => true,
  ): UniqueResolverSymbol | null => {
    const all = (byName.get(name) ?? []).filter(
      (s) => rules.targetLanguages.has(s.language) && filter(s),
    );
    const local = all.filter((s) => s.filePath === call.filePath);
    return local.length > 0 ? unique(local) : unique(all);
  };

  const isCallable = (s: UniqueResolverSymbol) =>
    CALLABLE_TYPES.has(s.symbolType) || TYPE_TYPES.has(s.symbolType);

  const isKnownType = (name: string, rules: LanguageRules) =>
    [...rules.targetLanguages].some((language) => typeNames.get(language)?.has(name));

  const toTarget = (symbol: UniqueResolverSymbol | null): UniqueResolverTarget | null =>
    symbol ? { filePath: symbol.filePath, symbolName: symbol.name } : null;

  return {
    resolvePackageImport(specifier, language) {
      const segments = specifier.split(".").filter(Boolean);
      const name = segments.pop();
      if (!name) return null;
      const declaring = new Set(
        (byName.get(name) ?? [])
          .filter((s) => s.language === language && isCallable(s))
          .map((s) => s.filePath),
      );
      if (declaring.size === 1) return [...declaring][0];
      const packageDir = `/${segments.join("/")}/`;
      const matching = [...declaring].filter((file) => `/${file}`.includes(packageDir));
      return segments.length > 0 && matching.length === 1 ? matching[0] : null;
    },

    resolveCall(call) {
      const rules = RULES[call.language];
      if (!rules) return null;
      const { receiver, name } = splitCallee(call.calleeName);
      if (!name) return null;
      const scopes = call.callerName ? scopesOf(call.callerName) : [];

      if (receiver.length === 0) {
        // A function nested in the caller, then members of enclosing types where a bare
        // name reaches them.
        for (const [index, scope] of scopes.entries()) {
          if (index > 0 && !rules.implicitMembers) break;
          const found = exact(`${scope}::${name}`, call, rules, isCallable);
          if (found) return toTarget(found);
        }
        if (rules.builtins.has(name)) {
          return toTarget(
            exact(name, call, rules, (s) => isCallable(s) && s.filePath === call.filePath),
          );
        }
        return toTarget(exact(name, call, rules, isCallable));
      }

      const root = receiver[0];
      if (rules.externalRoots.has(root)) return null;

      if (receiver.length === 1 && rules.selfNames.has(root)) {
        // The receiver is the enclosing type: only its members qualify.
        for (const scope of scopes.slice(1)) {
          const found = exact(`${scope}::${name}`, call, rules, isCallable);
          if (found) return toTarget(found);
        }
        return null;
      }

      const typeName = receiver[receiver.length - 1];
      if (isKnownType(typeName, rules)) {
        const members = (byLast.get(name) ?? []).filter(
          (s) =>
            rules.targetLanguages.has(s.language) &&
            isCallable(s) &&
            (s.name === `${typeName}::${name}` || s.name.endsWith(`::${typeName}::${name}`)),
        );
        return toTarget(unique(members));
      }

      if (COMMON_MEMBER_NAMES.has(name)) return null;
      const candidates = (byLast.get(name) ?? []).filter(
        (s) => rules.targetLanguages.has(s.language) && CALLABLE_TYPES.has(s.symbolType),
      );
      return toTarget(unique(candidates));
    },
  };
}
