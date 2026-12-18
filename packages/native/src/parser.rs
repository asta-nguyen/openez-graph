use napi_derive::napi;
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser};

// ── NAPI output types ──

#[napi(object)]
pub struct NativeSymbol {
    pub name: String,
    pub symbol_type: String,
    pub exported: bool,
    pub start_line: i32,
    pub end_line: i32,
    pub receiver: Option<String>,
    /// Java/C#/C++ callables only: parameters a caller must pass.
    pub param_min: Option<i32>,
    /// Java/C#/C++ callables only: parameters a caller may pass; -1 = varargs.
    pub param_max: Option<i32>,
}

#[napi(object)]
pub struct NativeCallExpression {
    pub caller_name: String,
    pub callee_name: String,
    /// Java/C#/C++ calls with an argument list: number of arguments passed.
    pub arg_count: Option<i32>,
    /// Java/C#/C++ calls: 1-based line of the call, so a call inside one of
    /// several same-named callers (overloads) is attributed to its own one.
    pub line: Option<i32>,
}

#[napi(object)]
pub struct NativeParseResult {
    pub symbols: Vec<NativeSymbol>,
    pub import_paths: Vec<String>,
    pub called_identifiers: Vec<String>,
    pub call_expressions: Vec<NativeCallExpression>,
}

#[napi(object)]
pub struct NativeChunk {
    pub content: String,
    pub start_line: i32,
    pub end_line: i32,
}

#[napi(object)]
pub struct NativeParseAndChunkResult {
    pub symbols: Vec<NativeSymbol>,
    pub import_paths: Vec<String>,
    pub called_identifiers: Vec<String>,
    pub call_expressions: Vec<NativeCallExpression>,
    pub chunks: Vec<NativeChunk>,
}

// ── Language config (ported from configs.ts) ──

#[derive(Clone, Copy, PartialEq, Eq)]
enum ContextKind {
    Class,
    Module,
}

/// One frame of the walker's context stack. `kind` is set only for Ruby
/// class/module contexts so `class << self` and `self.foo` hooks can walk
/// back to the nearest namespace frame.
#[derive(Clone)]
struct ContextFrame {
    name: String,
    /// Byte offset where the context node ends. Context expiry compares on
    /// byte position (not row) so same-line sibling declarations don't leak
    /// the previous sibling's scope.
    /// Byte offset where this context's node ends. Row-only expiry cannot tell
    /// a same-line sibling from a child, so contexts pop on byte position.
    end_byte: usize,
    kind: Option<ContextKind>,
    /// Go method receiver (var_name, type_name) for Type::method qualification.
    receiver: Option<(String, String)>,
}

struct SymbolRule {
    node_type: &'static str,
    symbol_type: &'static str,
    name_field: &'static str,
    establishes_context: bool,
    /// (node, source, name) -> is_exported — mirrors WASM isExported(name,
    /// node); predicates that only need leading text call text_first_n.
    is_exported: fn(&Node, &[u8], &str) -> bool,
    /// For Rust impl_item / Ruby assignment: custom name extraction
    extract_name: Option<fn(&Node, &[u8]) -> Option<String>>,
    /// For Rust impl_item: context name (type name, not full "impl X for Y");
    /// for Ruby singleton_class: nearest class/module frame name.
    extract_context_name: Option<fn(&Node, &[u8], &[ContextFrame]) -> Option<String>>,
    /// For Go method_declaration: receiver field
    receiver_field: Option<&'static str>,
    /// Normalize receiver text (strip parens for Go)
    normalize_receiver: Option<fn(&str) -> String>,
    /// Push a context frame without emitting a symbol or extracting calls
    /// (Ruby `class << self` singleton context).
    context_only: bool,
    /// Context kind carried by frames this rule pushes (Ruby class/module).
    context_kind: Option<ContextKind>,
    /// Dynamic symbol type — C++ function_definition resolves to "method"
    /// (qualified declarator or class context) vs "function".
    symbol_type_fn: Option<fn(&Node, &[u8], &[ContextFrame]) -> &'static str>,
}

type CallExtractFn = fn(&Node, &[u8]) -> Option<String>;

struct LanguageConfig {
    symbol_rules: Vec<SymbolRule>,
    import_node_types: Vec<&'static str>,
    call_node_type: &'static str,
    call_function_field: &'static str,
    call_ignores: HashSet<&'static str>,
    normalize_call_name: fn(&str) -> String,
    context_node_types: Vec<&'static str>,
    /// WASM parity mode: callExpressions are attributed to the symbol node
    /// whose subtree contains the call (skipping nested symbol ranges),
    /// matching extractCallsInNode in parse.ts. When false, calls encountered
    /// during DFS attribute to the innermost context frame.
    per_symbol_calls: bool,
    /// (call_node, source, raw callee, normalized callee, context stack) ->
    /// qualified callee name override (Ruby self.foo -> C::foo).
    qualify_call: Option<fn(&Node, &[u8], &str, &str, &[ContextFrame]) -> Option<String>>,
    /// When true, call_expressions keep the qualified callee name
    /// (`pkg.func`, `self.m`) while called_identifiers record the last
    /// segment; ignores apply to the raw and last-segment forms. Python only.
    keep_qualified_calls: bool,
    /// `.h` C++ headers only: any syntax error rejects the whole parse so the
    /// document falls back to generic chunks with no graph records.
    error_fails_parse: bool,
    /// Blank C# conditional-compilation directive lines (`#if`/`#elif`/`#else`/
    /// `#endif`) before parsing — identical to the WASM preprocess so native
    /// and WASM agree. Offsets preserved: directive text becomes spaces.
    blank_directives: bool,
    /// Optional override for callee extraction when the call node's callee is
    /// not a single field (Java method_invocation: `name` + `object`/`super`).
    call_extract: Option<CallExtractFn>,
    /// Languages that record call arity and callable parameter counts
    /// (Java, C#, C++); None everywhere else.
    arity: Option<ArityLang>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArityLang {
    Java,
    CSharp,
    Cpp,
}

// ── Exported checks ──

fn always_false(_node: &Node, _source: &[u8], _name: &str) -> bool {
    false
}

fn always_true(_node: &Node, _source: &[u8], _name: &str) -> bool {
    true
}

fn python_exported(_node: &Node, _source: &[u8], name: &str) -> bool {
    !name.starts_with('_')
}

fn go_exported(_node: &Node, _source: &[u8], name: &str) -> bool {
    name.chars()
        .next()
        .map(|c| c.is_ascii_uppercase())
        .unwrap_or(false)
}

fn rust_pub_check(node: &Node, source: &[u8], _name: &str) -> bool {
    text_first_n(node, source, 20).starts_with("pub ")
}

// ── Rust impl_item name extraction ──

fn rust_impl_name(node: &Node, source: &[u8]) -> Option<String> {
    let type_node = node.child_by_field_name("type")?;
    let type_name = text_of(&type_node, source);
    if let Some(trait_node) = node.child_by_field_name("trait") {
        let trait_name = text_of(&trait_node, source);
        return Some(format!("impl {} for {}", trait_name, type_name));
    }
    Some(format!("impl {}", type_name))
}

fn rust_impl_context_name(node: &Node, source: &[u8], _stack: &[ContextFrame]) -> Option<String> {
    node.child_by_field_name("type")
        .map(|n| text_of(&n, source))
}

// ── Go receiver normalization ──

fn go_normalize_receiver(text: &str) -> String {
    text.trim_matches(|c| c == '(' || c == ')')
        .trim()
        .to_string()
}

/// Extract the receiver variable name from Go receiver text.
/// `(f Foo)` → `f`, `(b *Bar)` → `b`
fn go_receiver_name(text: &str) -> Option<String> {
    let inner = text.trim_matches(|c| c == '(' || c == ')').trim();
    let parts: Vec<&str> = inner.split_whitespace().collect();
    parts.first().map(|s| s.to_string())
}

/// Extract the receiver type name from Go receiver text.
/// `(f Foo)` → `Foo`, `(b *Bar)` → `Bar`, `(s []byte)` → `byte`
fn go_receiver_type(text: &str) -> Option<String> {
    let inner = text.trim_matches(|c| c == '(' || c == ')').trim();
    let parts: Vec<&str> = inner.split_whitespace().collect();
    let type_part = parts.last()?;
    // Strip pointer marker: *Bar → Bar
    let cleaned = type_part.trim_start_matches('*');
    // Strip slice/brackets: []byte → byte
    let cleaned = cleaned.trim_start_matches("[]");
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

// ── Call name normalization ──

/// Python keeps the qualified dotted callee (`pkg.func`, `self.m`) —
/// keep_qualified_calls records the last segment as the called identifier.
fn python_normalize_call(value: &str) -> String {
    value.to_string()
}

/// Go call names keep their package selector (`pkg.Func`) for graph-level
/// import resolution; only generic instantiation `[T]` is stripped.
fn go_normalize_call(value: &str) -> String {
    value.split('[').next().unwrap_or(value).to_string()
}

/// Last `::`/`.`-separated segment of a normalized Rust call path.
/// `crate::util::run` → `run`, `x.run` → `run`.
fn last_rust_call_segment(value: &str) -> &str {
    value
        .rsplit(|c| c == ':' || c == '.')
        .find(|s| !s.is_empty())
        .unwrap_or(value)
}

/// Preserve the qualified Rust call path (`crate::util::run`, `x.run`,
/// `Self::new`) with whitespace removed and turbofish arguments stripped
/// (`parse::<u8>` → `parse`). Returns "" when the callee is not a plain
/// identifier path (`iter().map`, `[1].iter`) — those never resolve.
/// keep_qualified_calls records the last segment as the called identifier.
fn normalize_rust_call(value: &str) -> String {
    let stripped: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = stripped.as_bytes();
    let mut result = String::with_capacity(bytes.len());
    let mut depth: i32 = 0;
    let mut i = 0;
    while i < bytes.len() {
        if depth == 0
            && i + 2 < bytes.len()
            && bytes[i] == b':'
            && bytes[i + 1] == b':'
            && bytes[i + 2] == b'<'
        {
            depth = 1;
            i += 3;
            continue;
        }
        if depth > 0 {
            match bytes[i] {
                b'<' => depth += 1,
                b'>' => depth -= 1,
                _ => {}
            }
            i += 1;
            continue;
        }
        result.push(bytes[i] as char);
        i += 1;
    }
    // Valid callees are identifier paths joined by :: or . (\w+(::\w+)*(\.\w+)*).
    let valid = !result.is_empty()
        && result.split("::").flat_map(|p| p.split('.')).all(|part| {
            !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        });
    if valid {
        return result;
    }
    // A method called on an expression that is not a plain path
    // (`foo().bar`, `x?.bar`) becomes `_.bar`: only the method name can place it.
    match result.rfind('.') {
        Some(dot) if dot > 0 => {
            let method = &result[dot + 1..];
            let starts_ok = method
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
            if starts_ok
                && method
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                format!("_.{method}")
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

// ── Config builders ──

fn python_config() -> LanguageConfig {
    let mut call_ignores = HashSet::new();
    for s in [
        "if",
        "for",
        "while",
        "with",
        "return",
        "yield",
        "print",
        "len",
        "range",
        "str",
        "int",
        "float",
        "list",
        "dict",
        "set",
        "tuple",
        "bool",
        "isinstance",
        "issubclass",
        "super",
        "self",
        "cls",
        "type",
        "abs",
        "min",
        "max",
        "sum",
        "sorted",
        "enumerate",
        "zip",
        "map",
        "filter",
        "open",
        "input",
        "format",
        "getattr",
        "setattr",
        "hasattr",
        "delattr",
        "property",
        "staticmethod",
        "classmethod",
        "abstractmethod",
    ] {
        call_ignores.insert(s);
    }

    LanguageConfig {
        symbol_rules: vec![
            SymbolRule {
                node_type: "function_definition",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: python_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "class_definition",
                symbol_type: "class",
                name_field: "name",
                establishes_context: true,
                is_exported: python_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
        ],
        import_node_types: vec!["import_statement", "import_from_statement"],
        call_node_type: "call",
        call_function_field: "function",
        call_ignores,
        normalize_call_name: python_normalize_call,
        context_node_types: vec!["function_definition", "class_definition"],
        per_symbol_calls: false,
        qualify_call: None,
        keep_qualified_calls: true,
        error_fails_parse: false,
        blank_directives: false,
        call_extract: None,
        arity: None,
    }
}

fn go_config() -> LanguageConfig {
    let mut call_ignores = HashSet::new();
    for s in [
        "if", "for", "switch", "select", "case", "go", "defer", "return", "make", "len", "cap",
        "append", "copy", "delete", "panic", "recover", "new", "print", "println", "close",
        "complex", "real", "imag", "min", "max", "clear", "string", "int", "int8", "int16",
        "int32", "int64", "uint", "float32", "float64", "bool", "byte", "rune", "error",
    ] {
        call_ignores.insert(s);
    }

    LanguageConfig {
        symbol_rules: vec![
            SymbolRule {
                node_type: "function_declaration",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: go_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "method_declaration",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: go_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: Some("receiver"),
                normalize_receiver: Some(go_normalize_receiver),
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "type_spec",
                symbol_type: "type",
                name_field: "name",
                establishes_context: false,
                is_exported: go_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
        ],
        import_node_types: vec!["import_declaration"],
        call_node_type: "call_expression",
        call_function_field: "function",
        call_ignores,
        normalize_call_name: go_normalize_call,
        context_node_types: vec!["function_declaration", "method_declaration"],
        per_symbol_calls: false,
        qualify_call: None,
        keep_qualified_calls: false,
        error_fails_parse: false,
        blank_directives: false,
        call_extract: None,
        arity: None,
    }
}

fn rust_config() -> LanguageConfig {
    let mut call_ignores = HashSet::new();
    for s in [
        "if", "while", "for", "loop", "match", "return", "let", "as", "in", "println", "print",
        "eprintln", "eprint", "format", "vec", "Box", "Some", "None", "Ok", "Err", "String", "str",
        "Vec", "Option", "Result", "self", "Self", "true", "false",
    ] {
        call_ignores.insert(s);
    }

    LanguageConfig {
        symbol_rules: vec![
            SymbolRule {
                node_type: "function_item",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "struct_item",
                symbol_type: "struct",
                name_field: "name",
                establishes_context: false,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "enum_item",
                symbol_type: "enum",
                name_field: "name",
                establishes_context: false,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "trait_item",
                symbol_type: "trait",
                name_field: "name",
                establishes_context: true,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "impl_item",
                symbol_type: "impl",
                name_field: "type",
                establishes_context: true,
                is_exported: always_false,
                extract_name: Some(rust_impl_name),
                extract_context_name: Some(rust_impl_context_name),
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "type_item",
                symbol_type: "type",
                name_field: "name",
                establishes_context: false,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "const_item",
                symbol_type: "const",
                name_field: "name",
                establishes_context: false,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "static_item",
                symbol_type: "const",
                name_field: "name",
                establishes_context: false,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "mod_item",
                symbol_type: "module",
                name_field: "name",
                establishes_context: false,
                is_exported: rust_pub_check,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
        ],
        import_node_types: vec!["use_declaration"],
        call_node_type: "call_expression",
        call_function_field: "function",
        call_ignores,
        normalize_call_name: normalize_rust_call,
        context_node_types: vec!["function_item", "trait_item", "impl_item"],
        per_symbol_calls: false,
        qualify_call: None,
        keep_qualified_calls: true,
        error_fails_parse: false,
        blank_directives: false,
        call_extract: None,
        arity: None,
    }
}

// ── Ruby config (ported from rubyConfig in configs.ts) ──

fn ruby_exported(_node: &Node, _source: &[u8], name: &str) -> bool {
    name.chars()
        .next()
        .map(|c| c.is_ascii_uppercase())
        .unwrap_or(false)
}

/// JS: value.split(/[.::]/).filter(Boolean).pop() ?? value — the regex char
/// class splits on every '.' or ':' character.
fn normalize_ruby_call(value: &str) -> String {
    value
        .split(|c| c == '.' || c == ':')
        .filter(|s| !s.is_empty())
        .last()
        .unwrap_or(value)
        .to_string()
}

/// `x = lambda {}` / `x = proc {}` / `x = Proc.new {}` → the left-hand name.
fn ruby_assignment_name(node: &Node, source: &[u8]) -> Option<String> {
    let right = node.child_by_field_name("right")?;
    let left_name = || {
        node.child_by_field_name("left")
            .map(|n| text_of(&n, source))
    };
    match right.kind() {
        "lambda" => left_name(),
        "call" => {
            let method = right
                .child_by_field_name("method")
                .map(|m| text_of(&m, source));
            if matches!(method.as_deref(), Some("proc") | Some("lambda")) {
                return left_name();
            }
            let receiver = right
                .child_by_field_name("receiver")
                .map(|r| text_of(&r, source));
            if receiver.as_deref() == Some("Proc") && method.as_deref() == Some("new") {
                return left_name();
            }
            None
        }
        _ => None,
    }
}

/// `class << self` — context name is the nearest enclosing class/module frame.
fn ruby_singleton_context_name(
    _node: &Node,
    _source: &[u8],
    stack: &[ContextFrame],
) -> Option<String> {
    for frame in stack.iter().rev() {
        if matches!(
            frame.kind,
            Some(ContextKind::Class) | Some(ContextKind::Module)
        ) {
            return Some(frame.name.clone());
        }
    }
    None
}

/// `self.foo` inside a class/module context → `ClassName::foo`.
/// Constant receivers keep the scope-qualified name: `Invoice.build` →
/// `Invoice::build`, `Billing::Invoice.build` → `Billing::Invoice::build`.
/// Ordinary receivers (locals, ivars, expressions, `&.`) can never resolve —
/// returns `""` so the caller suppresses the call entirely.
fn ruby_qualify_call(
    call_node: &Node,
    source: &[u8],
    _callee_raw: &str,
    normalized: &str,
    stack: &[ContextFrame],
) -> Option<String> {
    let receiver = call_node.child_by_field_name("receiver")?;
    if text_of(&receiver, source) == "self" {
        for frame in stack.iter().rev() {
            if matches!(
                frame.kind,
                Some(ContextKind::Class) | Some(ContextKind::Module)
            ) {
                return Some(format!("{}::{}", frame.name, normalized));
            }
        }
        return None;
    }
    if receiver.kind() == "constant" || receiver.kind() == "scope_resolution" {
        return Some(format!("{}::{}", text_of(&receiver, source), normalized));
    }
    Some(String::new())
}

// ── Ruby receiver types and bare calls ──
//
// `@x.m` / `x.m` / `T.new.m` link to `T::m` only when the receiver's type is
// certain from the file: every binding of `@x` in its class (or of local `x`
// in its method) is `T.new`, and every other use is a plain read. A bare
// identifier is a call only when its name is never bound in the method.
// Scopes are walked once top-down (no per-node `parent()` lookups) and
// cached per parse.

/// Per-parse Ruby caches keyed by scope node start byte.
#[derive(Default)]
struct RubyCallCache {
    locals: HashMap<usize, RubyLocals>,
    ivars: HashMap<usize, HashMap<String, String>>,
}

#[derive(Default)]
struct RubyLocals {
    /// Start bytes of identifiers that are bare method calls.
    bare_calls: HashSet<usize>,
    /// Local name -> (type, [(visible start, visible end, assignment end)]).
    typed: HashMap<String, (String, Vec<(usize, usize, usize)>)>,
}

struct RubyScope<'a> {
    method: Node<'a>,
    /// Enclosing class of an instance method (not module or singleton).
    class: Option<Node<'a>>,
}

enum RubyRole {
    Read,
    Neutral,
    Bind(Option<String>),
    Other,
}

const RUBY_SCOPE_KINDS: [&str; 6] = [
    "method",
    "singleton_method",
    "class",
    "module",
    "singleton_class",
    "program",
];

fn ruby_nearest_scope<'a>(node: &Node<'a>) -> Option<Node<'a>> {
    let mut current = node.parent();
    while let Some(n) = current {
        if RUBY_SCOPE_KINDS.contains(&n.kind()) {
            return Some(n);
        }
        current = n.parent();
    }
    None
}

/// Method scope for a Ruby symbol: the method itself, or the method that
/// encloses a lambda assignment. Class/module symbols have none.
fn ruby_scope_method<'a>(symbol_node: &Node<'a>) -> Option<RubyScope<'a>> {
    let method = match symbol_node.kind() {
        "method" | "singleton_method" => *symbol_node,
        "assignment" => ruby_nearest_scope(symbol_node)
            .filter(|n| n.kind() == "method" || n.kind() == "singleton_method")?,
        _ => return None,
    };
    let class = if method.kind() == "method" {
        ruby_nearest_scope(&method).filter(|n| n.kind() == "class")
    } else {
        None
    };
    Some(RubyScope { method, class })
}

/// `T.new(...)` / `A::T.new` → `T` as written.
fn ruby_new_type(node: &Node, source: &[u8]) -> Option<String> {
    if node.kind() != "call" {
        return None;
    }
    let method = node.child_by_field_name("method")?;
    if text_of(&method, source) != "new" {
        return None;
    }
    let receiver = node.child_by_field_name("receiver")?;
    match receiver.kind() {
        "constant" | "scope_resolution" => Some(text_of(&receiver, source)),
        _ => None,
    }
}

/// How an identifier or instance variable is used, from its parent and the
/// field it sits in.
fn ruby_role(parent: &Node, field: Option<&str>, source: &[u8]) -> RubyRole {
    match (parent.kind(), field) {
        ("call", Some("receiver")) => RubyRole::Read,
        ("call", Some("method")) => RubyRole::Neutral,
        ("method" | "singleton_method", Some("name")) => RubyRole::Neutral,
        ("assignment", Some("left")) => RubyRole::Bind(
            parent
                .child_by_field_name("right")
                .and_then(|r| ruby_new_type(&r, source)),
        ),
        ("operator_assignment", Some("left")) => {
            let or_assign = (0..parent.child_count())
                .filter_map(|i| parent.child(i))
                .any(|c| c.kind() == "||=");
            RubyRole::Bind(if or_assign {
                parent
                    .child_by_field_name("right")
                    .and_then(|r| ruby_new_type(&r, source))
            } else {
                None
            })
        }
        ("assignment" | "operator_assignment", Some("right")) => RubyRole::Read,
        ("unary", _) => {
            if parent
                .child(0)
                .map(|c| c.kind() == "defined?")
                .unwrap_or(false)
            {
                RubyRole::Neutral
            } else {
                RubyRole::Read
            }
        }
        ("pair", Some("value")) => RubyRole::Read,
        (
            "body_statement"
            | "block_body"
            | "then"
            | "else"
            | "do"
            | "begin"
            | "ensure"
            | "parenthesized_statements"
            | "argument_list"
            | "right_assignment_list"
            | "binary"
            | "interpolation"
            | "array"
            | "element_reference"
            | "if"
            | "unless"
            | "while"
            | "until"
            | "elsif"
            | "if_modifier"
            | "unless_modifier"
            | "while_modifier"
            | "until_modifier"
            | "conditional"
            | "case",
            _,
        ) => RubyRole::Read,
        _ => RubyRole::Other,
    }
}

/// Visit the named descendants of `root` with their parent, field name and
/// innermost block/lambda range (else `root`'s range). `skip` prunes a
/// subtree; its root is not visited.
fn ruby_walk<'a>(
    root: &Node<'a>,
    skip: impl Fn(&Node) -> bool,
    mut visit: impl FnMut(&Node<'a>, &Node<'a>, Option<&'static str>, (usize, usize)),
) {
    let mut stack: Vec<(Node<'a>, (usize, usize))> =
        vec![(*root, (root.start_byte(), root.end_byte()))];
    while let Some((parent, range)) = stack.pop() {
        let child_range = if parent.id() != root.id()
            && matches!(parent.kind(), "block" | "do_block" | "lambda")
        {
            (parent.start_byte(), parent.end_byte())
        } else {
            range
        };
        let mut cursor = parent.walk();
        if !cursor.goto_first_child() {
            continue;
        }
        loop {
            let child = cursor.node();
            if child.is_named() && !skip(&child) {
                visit(&child, &parent, cursor.field_name(), child_range);
                stack.push((child, child_range));
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
}

fn ruby_is_implicit_name(name: &str) -> bool {
    // `it`/`_1` are implicit block parameters; `__FILE__`-style keywords.
    let keyword = name.len() > 4
        && name.starts_with("__")
        && name.ends_with("__")
        && name[2..name.len() - 2]
            .chars()
            .all(|c| c.is_ascii_uppercase());
    name == "it"
        || keyword
        || (name.starts_with('_') && name[1..].chars().all(|c| c.is_ascii_digit()))
}

#[derive(Default)]
struct RubyNameUses {
    disqualified: bool,
    binds: Vec<(Option<String>, (usize, usize, usize))>,
    reads: Vec<usize>,
}

fn ruby_locals(method: &Node, source: &[u8]) -> RubyLocals {
    let mut seen: HashMap<&[u8], RubyNameUses> = HashMap::new();
    ruby_walk(
        method,
        |_| false,
        |node, parent, field, (start, end)| {
            if node.kind() != "identifier" {
                return;
            }
            let entry = seen
                .entry(&source[node.start_byte()..node.end_byte()])
                .or_default();
            match ruby_role(parent, field, source) {
                RubyRole::Read => entry.reads.push(node.start_byte()),
                RubyRole::Neutral => {}
                RubyRole::Bind(ty) => entry.binds.push((ty, (start, end, parent.end_byte()))),
                RubyRole::Other => entry.disqualified = true,
            }
        },
    );
    let mut locals = RubyLocals::default();
    for (raw, uses) in seen {
        if uses.disqualified {
            continue;
        }
        let name = String::from_utf8_lossy(raw).into_owned();
        if uses.binds.is_empty() {
            if !ruby_is_implicit_name(&name) {
                locals.bare_calls.extend(uses.reads);
            }
            continue;
        }
        if let Some(ty) = uses.binds[0].0.clone() {
            if uses
                .binds
                .iter()
                .all(|(t, _)| t.as_deref() == Some(ty.as_str()))
            {
                let ranges = uses.binds.into_iter().map(|(_, r)| r).collect();
                locals.typed.insert(name, (ty, ranges));
            }
        }
    }
    locals
}

/// `@x` -> `T` when every binding of `@x` in the class is `T.new` and no
/// writer is exposed. Nested classes and singleton scopes are skipped.
fn ruby_ivars(class: &Node, source: &[u8]) -> HashMap<String, String> {
    let mut seen: HashMap<String, (bool, Option<String>)> = HashMap::new();
    let mut writers: HashSet<String> = HashSet::new();
    let mut dynamic = false;
    let skip = |n: &Node| {
        matches!(
            n.kind(),
            "class" | "module" | "singleton_class" | "singleton_method"
        )
    };
    ruby_walk(class, skip, |node, parent, field, _| match node.kind() {
        "instance_variable" => {
            let entry = seen.entry(text_of(node, source)).or_insert((false, None));
            match ruby_role(parent, field, source) {
                RubyRole::Read | RubyRole::Neutral => {}
                RubyRole::Bind(Some(ty)) => match &entry.1 {
                    Some(prev) if *prev != ty => entry.0 = true,
                    _ => entry.1 = Some(ty),
                },
                RubyRole::Bind(None) | RubyRole::Other => entry.0 = true,
            }
        }
        "call" => {
            let method = node
                .child_by_field_name("method")
                .map(|m| text_of(&m, source))
                .unwrap_or_default();
            match method.as_str() {
                "attr_writer" | "attr_accessor" => {
                    if let Some(args) = node.child_by_field_name("arguments") {
                        for i in 0..args.named_child_count() {
                            if let Some(a) = args.named_child(i) {
                                let text = text_of(&a, source);
                                writers.insert(format!(
                                    "@{}",
                                    text.trim_start_matches(':').trim_matches('"')
                                ));
                            }
                        }
                    }
                }
                "instance_variable_set"
                | "instance_variable_get"
                | "instance_eval"
                | "instance_exec" => dynamic = true,
                _ => {}
            }
        }
        _ => {}
    });
    if dynamic {
        return HashMap::new();
    }
    seen.into_iter()
        .filter_map(|(name, (disqualified, ty))| {
            if disqualified || writers.contains(&name) {
                None
            } else {
                ty.map(|t| (name, t))
            }
        })
        .collect()
}

fn ruby_scope_locals<'c>(
    scope: &RubyScope,
    source: &[u8],
    cache: &'c mut RubyCallCache,
) -> &'c RubyLocals {
    cache
        .locals
        .entry(scope.method.start_byte())
        .or_insert_with(|| ruby_locals(&scope.method, source))
}

/// `T::m` for a call whose receiver type is certain, else None.
fn ruby_typed_call(
    call: &Node,
    scope: Option<&RubyScope>,
    source: &[u8],
    cache: &mut RubyCallCache,
) -> Option<String> {
    let method = call.child_by_field_name("method")?;
    if method.kind() != "identifier" {
        return None;
    }
    let receiver = call.child_by_field_name("receiver")?;
    let ty = match receiver.kind() {
        "instance_variable" => {
            let class = scope?.class.as_ref()?;
            let ivars = cache
                .ivars
                .entry(class.start_byte())
                .or_insert_with(|| ruby_ivars(class, source));
            ivars.get(&text_of(&receiver, source))?.clone()
        }
        "identifier" => {
            let locals = ruby_scope_locals(scope?, source, cache);
            let (ty, ranges) = locals.typed.get(&text_of(&receiver, source))?;
            let at = receiver.start_byte();
            if !ranges
                .iter()
                .any(|(s, e, a)| at >= *a && at >= *s && at < *e)
            {
                return None;
            }
            ty.clone()
        }
        "call" => ruby_new_type(&receiver, source)?,
        _ => return None,
    };
    Some(format!("{}::{}", ty, text_of(&method, source)))
}

/// Whether a bare identifier is a method call (`check`): never bound in its
/// method and used in a plain read position.
fn ruby_bare_call(
    ident: &Node,
    scope: &RubyScope,
    source: &[u8],
    cache: &mut RubyCallCache,
) -> bool {
    ruby_scope_locals(scope, source, cache)
        .bare_calls
        .contains(&ident.start_byte())
}

fn ruby_config() -> LanguageConfig {
    let call_ignores: HashSet<&str> = [
        "if",
        "unless",
        "while",
        "until",
        "for",
        "return",
        "yield",
        "break",
        "next",
        "redo",
        "retry",
        "puts",
        "pp",
        "p",
        "print",
        "raise",
        "require",
        "require_relative",
        "load",
        "autoload",
        "attr_accessor",
        "attr_reader",
        "attr_writer",
        "include",
        "extend",
        "define_method",
        "lambda",
        "proc",
        "send",
        "public_send",
        "method_missing",
        "eval",
        "const_get",
        "respond_to",
        "respond_to?",
        "super",
        "self",
        "nil",
        "true",
        "false",
        "new",
        "Array",
        "Hash",
        "String",
        "Integer",
        "Float",
        "Symbol",
    ]
    .iter()
    .copied()
    .collect();

    LanguageConfig {
        symbol_rules: vec![
            SymbolRule {
                node_type: "class",
                symbol_type: "class",
                name_field: "name",
                establishes_context: true,
                is_exported: ruby_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: Some(ContextKind::Class),
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "module",
                symbol_type: "module",
                name_field: "name",
                establishes_context: true,
                is_exported: ruby_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: Some(ContextKind::Module),
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "method",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: always_false,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "singleton_method",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: always_false,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "singleton_class",
                symbol_type: "class",
                name_field: "name",
                establishes_context: false,
                is_exported: always_false,
                extract_name: None,
                extract_context_name: Some(ruby_singleton_context_name),
                receiver_field: None,
                normalize_receiver: None,
                context_only: true,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "assignment",
                symbol_type: "lambda",
                name_field: "name",
                establishes_context: false,
                is_exported: always_false,
                extract_name: Some(ruby_assignment_name),
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
        ],
        import_node_types: vec!["call"],
        call_node_type: "call",
        call_function_field: "method",
        call_ignores,
        normalize_call_name: normalize_ruby_call,
        context_node_types: vec!["class", "module", "method", "singleton_method"],
        per_symbol_calls: true,
        qualify_call: Some(ruby_qualify_call),
        keep_qualified_calls: false,
        error_fails_parse: false,
        blank_directives: false,
        call_extract: None,
        arity: None,
    }
}

// ── C++ config (ported from cppConfig in configs.ts) ──

/// Strip `<...>` template argument lists, depth-aware. A `<` that begins
/// an operator-name token (`operator<`, `operator<<`, `operator<=`,
/// `operator<=>`, `operator<<=`, …) is kept together with the rest of the
/// operator symbol run — only `<` that cannot be part of an operator name
/// opens a template-argument group.
fn strip_cpp_template_args(text: &str) -> String {
    const OP_SYMS: &[u8] = b"+-*/%^&|~!=<>,";
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut depth: i32 = 0;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if depth > 0 {
            if b == b'<' {
                depth += 1;
            } else if b == b'>' {
                depth -= 1;
            }
            i += 1;
            continue;
        }
        if b == b'<' {
            let operator_tail = out.ends_with("operator")
                && (out.len() == "operator".len()
                    || !matches!(out.as_bytes()[out.len() - "operator".len() - 1],
              c if c.is_ascii_alphanumeric() || c == b'_'));
            if operator_tail {
                out.push(b as char);
                i += 1;
                while i < bytes.len() && OP_SYMS.contains(&bytes[i]) {
                    out.push(bytes[i] as char);
                    i += 1;
                }
                continue;
            }
            depth += 1;
            i += 1;
            continue;
        }
        out.push(b as char);
        i += 1;
    }
    out
}

/// Descend a declarator chain to its function_declarator. Pointer and
/// reference layers unwrap; anything else yields None so non-function
/// declarations emit no symbol.
fn cpp_function_declarator<'a>(node: &Node<'a>) -> Option<Node<'a>> {
    let mut cur = node.child_by_field_name("declarator");
    while let Some(c) = cur {
        match c.kind() {
            "function_declarator" => return Some(c),
            "pointer_declarator" | "reference_declarator" => {
                cur = c.child_by_field_name("declarator");
            }
            _ => return None,
        }
    }
    None
}

/// Name text of a function_declarator's declarator field — identifier,
/// field_identifier, qualified_identifier, destructor_name, operator_name,
/// or template_function — with whitespace and template args stripped.
fn cpp_function_name(node: &Node, source: &[u8]) -> Option<String> {
    let declarator = cpp_function_declarator(node)?;
    let name_node = declarator.child_by_field_name("declarator")?;
    let raw = if name_node.kind() == "template_function" {
        name_node
            .child_by_field_name("name")
            .map(|n| text_of(&n, source))
            .unwrap_or_else(|| text_of(&name_node, source))
    } else {
        text_of(&name_node, source)
    };
    let no_ws: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    let stripped = strip_cpp_template_args(&no_ws);
    if stripped.is_empty() {
        None
    } else {
        Some(stripped)
    }
}

/// class/struct/union/enum specifier name — only when a `body` exists, so
/// elaborated type uses (`class Foo *p`) and forward declarations emit no
/// symbol.
fn cpp_type_name(node: &Node, source: &[u8]) -> Option<String> {
    node.child_by_field_name("body")?;
    node.child_by_field_name("name")
        .map(|n| text_of(&n, source))
}

/// namespace_definition name — anonymous namespaces emit no symbol/context;
/// `namespace a::b` qualified names keep all segments.
fn cpp_namespace_name(node: &Node, source: &[u8]) -> Option<String> {
    let name_node = node.child_by_field_name("name")?;
    let cleaned: String = text_of(&name_node, source)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// function_definition -> "method" when the declarator is qualified (`A::m`)
/// or it sits directly inside a class/struct/union context; else "function".
fn cpp_function_type(node: &Node, _source: &[u8], stack: &[ContextFrame]) -> &'static str {
    let qualified = cpp_function_declarator(node)
        .and_then(|d| d.child_by_field_name("declarator"))
        .map(|n| n.kind() == "qualified_identifier")
        .unwrap_or(false);
    if qualified {
        return "method";
    }
    match stack.last().and_then(|f| f.kind) {
        Some(ContextKind::Class) => "method",
        _ => "function",
    }
}

/// Normalize a call-expression function child: strip whitespace and
/// template args, convert `->` to `.`, keep only simple identifier paths
/// (`f`, `a::b::f`, `::f`, `obj.f`, `this.f`, `~A`, `A::operator==`).
/// Anything else returns "" and is dropped.
fn normalize_cpp_call(value: &str) -> String {
    let no_ws: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    let stripped = strip_cpp_template_args(&no_ws);
    let text = stripped.replace("->", ".");
    if text.is_empty() {
        return String::new();
    }
    let scope_parts: Vec<&str> = text.split("::").collect();
    let leading_global = scope_parts.first() == Some(&"");
    let parts: &[&str] = if leading_global {
        &scope_parts[1..]
    } else {
        &scope_parts[..]
    };
    if parts.is_empty() {
        return String::new();
    }
    for part in parts {
        for seg in part.split('.') {
            if seg.is_empty() {
                return String::new();
            }
            if seg.starts_with("operator") && seg.len() > 8 {
                continue;
            }
            if !seg
                .chars()
                .all(|c| c == '_' || c == '~' || c.is_alphanumeric())
            {
                return String::new();
            }
        }
    }
    text
}

fn cpp_symbol_rules() -> Vec<SymbolRule> {
    vec![
        SymbolRule {
            node_type: "namespace_definition",
            symbol_type: "namespace",
            name_field: "name",
            establishes_context: true,
            is_exported: always_true,
            extract_name: Some(cpp_namespace_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: Some(ContextKind::Module),
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "class_specifier",
            symbol_type: "class",
            name_field: "name",
            establishes_context: true,
            is_exported: always_true,
            extract_name: Some(cpp_type_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: Some(ContextKind::Class),
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "struct_specifier",
            symbol_type: "struct",
            name_field: "name",
            establishes_context: true,
            is_exported: always_true,
            extract_name: Some(cpp_type_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: Some(ContextKind::Class),
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "union_specifier",
            symbol_type: "union",
            name_field: "name",
            establishes_context: true,
            is_exported: always_true,
            extract_name: Some(cpp_type_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: Some(ContextKind::Class),
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "enum_specifier",
            symbol_type: "enum",
            name_field: "name",
            establishes_context: true,
            is_exported: always_true,
            extract_name: Some(cpp_type_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: None,
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "alias_declaration",
            symbol_type: "type",
            name_field: "name",
            establishes_context: false,
            is_exported: always_true,
            extract_name: None,
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: None,
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "type_definition",
            symbol_type: "type",
            name_field: "declarator",
            establishes_context: false,
            is_exported: always_true,
            extract_name: None,
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: None,
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "function_definition",
            symbol_type: "function",
            name_field: "name",
            establishes_context: true,
            is_exported: always_true,
            extract_name: Some(cpp_function_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: None,
            symbol_type_fn: Some(cpp_function_type),
        },
        SymbolRule {
            node_type: "declaration",
            symbol_type: "declaration",
            name_field: "name",
            establishes_context: false,
            is_exported: always_true,
            extract_name: Some(cpp_function_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: None,
            symbol_type_fn: None,
        },
        SymbolRule {
            node_type: "field_declaration",
            symbol_type: "declaration",
            name_field: "name",
            establishes_context: false,
            is_exported: always_true,
            extract_name: Some(cpp_function_name),
            extract_context_name: None,
            receiver_field: None,
            normalize_receiver: None,
            context_only: false,
            context_kind: None,
            symbol_type_fn: None,
        },
    ]
}

fn cpp_config(error_fails_parse: bool) -> LanguageConfig {
    let mut call_ignores = HashSet::new();
    for s in [
        "if",
        "for",
        "while",
        "switch",
        "return",
        "sizeof",
        "alignof",
        "decltype",
        "typeid",
        "noexcept",
        "static_cast",
        "dynamic_cast",
        "reinterpret_cast",
        "const_cast",
        "new",
        "delete",
        "throw",
        "static_assert",
        "catch",
        "int",
        "char",
        "short",
        "long",
        "float",
        "double",
        "bool",
        "void",
        "unsigned",
        "signed",
        "const",
        "volatile",
        "auto",
        "size_t",
        "nullptr",
        "true",
        "false",
        "this",
    ] {
        call_ignores.insert(s);
    }

    LanguageConfig {
        symbol_rules: cpp_symbol_rules(),
        import_node_types: vec!["preproc_include"],
        call_node_type: "call_expression",
        call_function_field: "function",
        call_ignores,
        normalize_call_name: normalize_cpp_call,
        context_node_types: vec![
            "namespace_definition",
            "class_specifier",
            "struct_specifier",
            "union_specifier",
            "enum_specifier",
            "function_definition",
        ],
        per_symbol_calls: true,
        qualify_call: None,
        keep_qualified_calls: true,
        error_fails_parse,
        blank_directives: false,
        call_extract: None,
        arity: Some(ArityLang::Cpp),
    }
}

// ── Helpers ──

fn get_node_name(node: &Node, field: &str, source: &[u8]) -> Option<String> {
    if let Some(name_node) = node.child_by_field_name(field) {
        return Some(text_of(&name_node, source));
    }
    // Fallback: first named child of type "identifier"
    for i in 0..node.named_child_count() {
        if let Some(child) = node.named_child(i) {
            if child.kind() == "identifier" {
                return Some(text_of(&child, source));
            }
        }
    }
    None
}

fn text_of(node: &Node, source: &[u8]) -> String {
    let start = node.start_byte();
    let end = node.end_byte();
    String::from_utf8_lossy(&source[start..end]).to_string()
}

fn text_first_n(node: &Node, source: &[u8], n: usize) -> String {
    let start = node.start_byte();
    let end = (node.end_byte()).min(start + n);
    String::from_utf8_lossy(&source[start..end]).to_string()
}

// ── Import extraction ──

fn extract_imports(node: &Node, source: &[u8], language: &str) -> Vec<String> {
    let mut paths = Vec::new();

    match language {
        "python" => {
            if node.kind() == "import_statement" {
                let cursor = node.walk();
                for i in 0..node.named_child_count() {
                    if let Some(child) = node.named_child(i) {
                        match child.kind() {
                            "dotted_name" => paths.push(text_of(&child, source)),
                            "aliased_import" => {
                                if let Some(name_node) = child.child_by_field_name("name") {
                                    paths.push(text_of(&name_node, source));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                let _ = cursor;
            } else if node.kind() == "import_from_statement" {
                let module_path = node
                    .child_by_field_name("module_name")
                    .map(|n| text_of(&n, source))
                    .unwrap_or_default();
                if !module_path.is_empty() {
                    paths.push(module_path.clone());
                }

                let module_start = node
                    .child_by_field_name("module_name")
                    .map(|n| n.start_byte())
                    .unwrap_or(0);
                let module_end = node
                    .child_by_field_name("module_name")
                    .map(|n| n.end_byte())
                    .unwrap_or(0);

                // Relative imports: module_path already ends in dots (`from . import x`
                // gives `.`) — joining with another dot would corrupt the level count.
                let join = |name: &str| {
                    if module_path.ends_with('.') {
                        format!("{}{}", module_path, name)
                    } else {
                        format!("{}.{}", module_path, name)
                    }
                };
                for i in 0..node.named_child_count() {
                    if let Some(child) = node.named_child(i) {
                        if child.start_byte() == module_start && child.end_byte() == module_end {
                            continue;
                        }
                        match child.kind() {
                            "dotted_name" => {
                                if !module_path.is_empty() {
                                    paths.push(join(&text_of(&child, source)));
                                }
                            }
                            "aliased_import" => {
                                if let Some(name_node) = child.child_by_field_name("name") {
                                    if !module_path.is_empty() {
                                        paths.push(join(&text_of(&name_node, source)));
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        "go" => {
            // import_declaration > import_spec_list > import_spec (path field)
            // Or single: import "fmt"
            let mut found_specs = false;

            // Walk all descendants
            let mut stack = vec![*node];
            while let Some(n) = stack.pop() {
                if n.kind() == "import_spec" {
                    found_specs = true;
                    if let Some(path_node) = n.child_by_field_name("path") {
                        let text = text_of(&path_node, source);
                        let cleaned = text.trim_matches('"');
                        if !cleaned.is_empty() {
                            paths.push(cleaned.to_string());
                        }
                    }
                }
                // Push children
                for i in (0..n.child_count()).rev() {
                    if let Some(child) = n.child(i) {
                        stack.push(child);
                    }
                }
            }

            if !found_specs {
                // Handle single import without import_spec (e.g. import "fmt")
                let mut stack2 = vec![*node];
                while let Some(n) = stack2.pop() {
                    if n.kind() == "interpreted_string_literal" {
                        let text = text_of(&n, source);
                        let cleaned = text.trim_matches('"');
                        if !cleaned.is_empty() {
                            paths.push(cleaned.to_string());
                        }
                    }
                    for i in (0..n.child_count()).rev() {
                        if let Some(child) = n.child(i) {
                            stack2.push(child);
                        }
                    }
                }
            }
        }
        "rust" => {
            // use_declaration — argument field contains the use tree
            let target = node.child_by_field_name("argument").unwrap_or(*node);
            let text = text_of(&target, source);
            let cleaned = text.trim_end_matches(';').trim();
            if !cleaned.is_empty() {
                paths.push(cleaned.to_string());
            }
        }
        "cpp" | "cpp-header" => {
            // Quoted `#include "..."` paths only — system_lib_string and macro
            // paths produce no import edge (extractCppImports).
            if node.kind() == "preproc_include" {
                if let Some(path_node) = node.child_by_field_name("path") {
                    if path_node.kind() == "string_literal" {
                        let text = text_of(&path_node, source);
                        let cleaned = text.trim_matches('"');
                        if !cleaned.is_empty() {
                            paths.push(cleaned.to_string());
                        }
                    }
                }
            }
        }
        "csharp" => {
            // Full directive text, verbatim — the resolver parses the
            // global/alias/static modifiers out of it. A directive inside a
            // `declaration_list` belongs to its enclosing block `namespace`, and
            // one following a file-scoped namespace belongs to it; those carry
            // the enclosing declaration's scope as
            // `<qualified-name>@<decl-start-line>\0<verbatim>` (with a `#<ordinal>`
            // suffix when earlier declarations share that name and line) so the
            // resolver can apply the using inside exactly the block that declared
            // it.
            // Mirrors extractCSharpImports in configs.ts.
            if node.kind() == "using_directive" {
                let mut scope: Option<String> = None;
                if node.parent().map(|p| p.kind()) == Some("declaration_list") {
                    // The declaration_list must be a namespace body — a directive
                    // inside any other body keeps the old drop.
                    let owner = node.parent().and_then(|p| p.parent());
                    if owner.map(|o| o.kind()) != Some("namespace_declaration") {
                        return paths;
                    }
                    let ns_node = owner.unwrap();
                    scope = csharp_scope_key(&ns_node, source);
                } else if node.parent().map(|p| p.kind()) == Some("compilation_unit") {
                    let mut sib = node.prev_named_sibling();
                    while let Some(s) = sib {
                        if s.kind() == "file_scoped_namespace_declaration" {
                            scope = csharp_scope_key(&s, source);
                            break;
                        }
                        sib = s.prev_named_sibling();
                    }
                }
                match scope {
                    Some(s) => paths.push(format!("{}\0{}", s, text_of(&node, source))),
                    None => paths.push(text_of(&node, source)),
                }
            }
        }
        "ruby" => {
            // Only require_relative produces import edges — require (gem), load,
            // and autoload do not resolve to local files (extractRubyImports).
            if node.kind() == "call" {
                let is_require_relative = node
                    .child_by_field_name("method")
                    .map(|m| text_of(&m, source) == "require_relative")
                    .unwrap_or(false);
                if is_require_relative {
                    if let Some(args) = node.child_by_field_name("arguments") {
                        let mut string_node: Option<Node> = None;
                        for i in 0..args.named_child_count() {
                            if let Some(c) = args.named_child(i) {
                                if c.kind() == "string" || c.kind() == "argument_list" {
                                    string_node = Some(c);
                                    break;
                                }
                            }
                        }
                        let target = string_node.and_then(|sn| {
                            if sn.kind() == "string" {
                                Some(sn)
                            } else {
                                (0..sn.named_child_count()).find_map(|i| {
                                    sn.named_child(i).filter(|c| c.kind() == "string")
                                })
                            }
                        });
                        if let Some(t) = target {
                            // JS: text.replace(/^['"]|['"]$/g, "") — strip at most one
                            // leading and one trailing quote character.
                            let text = text_of(&t, source);
                            let bytes = text.as_bytes();
                            let start =
                                if !bytes.is_empty() && (bytes[0] == b'\'' || bytes[0] == b'"') {
                                    1
                                } else {
                                    0
                                };
                            let end = if bytes.len() > start
                                && (bytes[bytes.len() - 1] == b'\''
                                    || bytes[bytes.len() - 1] == b'"')
                            {
                                bytes.len() - 1
                            } else {
                                bytes.len()
                            };
                            let stripped = &text[start..end];
                            if !stripped.is_empty() {
                                paths.push(stripped.to_string());
                            }
                        }
                    }
                }
            }
        }
        "java" => {
            // `import static app.Util.format;` → "static app.Util.format"
            let text = text_of(node, source);
            let spec = text
                .strip_prefix("import")
                .unwrap_or(text.as_str())
                .trim_end_matches(';')
                .trim();
            let collapsed = spec.split_whitespace().collect::<Vec<_>>().join(" ");
            if !collapsed.is_empty() {
                paths.push(collapsed);
            }
        }
        _ => {}
    }

    paths
}

// ── Main walk ──

fn walk_tree(
    root: Node,
    config: &LanguageConfig,
    source: &[u8],
    language: &str,
) -> NativeParseResult {
    // Total line count for file-scoped-namespace EOF spans (csharp) —
    // source.split('\n').length parity: count of \n + 1.
    let total_lines = source.iter().filter(|&&b| b == b'\n').count() + 1;
    let mut symbols: Vec<NativeSymbol> = Vec::new();
    let mut import_paths: Vec<String> = Vec::new();
    let mut called_identifiers: HashSet<String> = HashSet::new();
    let mut call_expressions: Vec<NativeCallExpression> = Vec::new();

    // Context stack for nested symbol naming.
    // Carries optional receiver (var_name, type_name) for Go methods so calls
    // through the receiver variable can be qualified as Type::method, plus an
    // optional ContextKind for Ruby class/module frames.
    let mut context_stack: Vec<ContextFrame> = Vec::new();
    // Ruby-only: receiver types and bare-call names per method/class.
    let mut ruby_cache = RubyCallCache::default();

    // Build lookup maps
    let symbol_rule_map: Vec<(&str, &SymbolRule)> = config
        .symbol_rules
        .iter()
        .map(|r| (r.node_type, r))
        .collect();
    let import_type_set: HashSet<&str> = config.import_node_types.iter().copied().collect();
    let context_type_set: HashSet<&str> = config.context_node_types.iter().copied().collect();

    // DFS with explicit stack
    let mut stack: Vec<Node> = vec![root];

    while let Some(node) = stack.pop() {
        let start_row = node.start_position().row + 1; // 1-based
        let mut end_row = node.end_position().row + 1;
        // A file-scoped `namespace Foo;` covers the rest of the file even though
        // the grammar node ends at the semicolon (configs.ts eofSpanNodeTypes).
        if language == "csharp" && node.kind() == "file_scoped_namespace_declaration" {
            end_row = total_lines;
        }

        // Pop expired contexts by byte position so same-line siblings do not
        // inherit the preceding declaration's scope.
        while let Some(frame) = context_stack.last() {
            if node.start_byte() >= frame.end_byte {
                context_stack.pop();
            } else {
                break;
            }
        }

        let node_kind = node.kind();

        // Check for import
        if import_type_set.contains(node_kind) {
            let paths = extract_imports(&node, source, language);
            import_paths.extend(paths);
        }

        // Check for Python decorated_definition — extract decorator call edges
        // linking the inner function/class to each decorator name.
        if node_kind == "decorated_definition" {
            // Find the inner definition (function_definition or class_definition)
            let mut inner_name: Option<String> = None;
            for i in 0..node.named_child_count() {
                if let Some(child) = node.named_child(i) {
                    let child_kind = child.kind();
                    if child_kind == "function_definition" || child_kind == "class_definition" {
                        if let Some(name_node) = child.child_by_field_name("name") {
                            let raw_name = text_of(&name_node, source);
                            let parent_name = context_stack.last().map(|f| f.name.clone());
                            inner_name = Some(
                                parent_name
                                    .map(|p| format!("{}::{}", p, raw_name))
                                    .unwrap_or(raw_name),
                            );
                        }
                        break;
                    }
                }
            }

            // Extract decorator names and create call edges
            if let Some(ref def_name) = inner_name {
                for i in 0..node.named_child_count() {
                    if let Some(child) = node.named_child(i) {
                        if child.kind() != "decorator" {
                            continue;
                        }
                        // Decorator contains an expression: identifier, attribute, or call
                        if let Some(expr) = child.named_child(0) {
                            let dec_name = match expr.kind() {
                                "call" => {
                                    // @app.route("/api") → extract function name
                                    if let Some(func_node) = expr.child_by_field_name("function") {
                                        let raw = text_of(&func_node, source);
                                        let normalized = (config.normalize_call_name)(&raw);
                                        Some(normalized)
                                    } else {
                                        None
                                    }
                                }
                                _ => {
                                    // @lru_cache or @app.route → normalize the expression text
                                    let raw = text_of(&expr, source);
                                    let normalized = (config.normalize_call_name)(&raw);
                                    Some(normalized)
                                }
                            };
                            if let Some(dec) = dec_name {
                                let dec_id = if config.keep_qualified_calls {
                                    last_rust_call_segment(&dec).to_string()
                                } else {
                                    dec.clone()
                                };
                                if !dec.is_empty()
                                    && !config.call_ignores.contains(dec.as_str())
                                    && !config.call_ignores.contains(dec_id.as_str())
                                    && dec != *def_name
                                {
                                    called_identifiers.insert(dec_id);
                                    call_expressions.push(NativeCallExpression {
                                        caller_name: def_name.clone(),
                                        callee_name: dec,
                                        arg_count: None,
                                        line: None,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        // Go const/var specs: each identifier in the spec's identifier_list is a
        // package-level symbol. Specs inside a function body (non-empty context
        // stack) and the blank identifier are not graph symbols.
        if language == "go" && (node_kind == "const_spec" || node_kind == "var_spec") {
            if context_stack.is_empty() {
                // `name` maps to every identifier in the (hidden) identifier_list.
                let mut cursor = node.walk();
                for ident in node.children_by_field_name("name", &mut cursor) {
                    if ident.kind() != "identifier" {
                        continue;
                    }
                    let name = text_of(&ident, source);
                    if name == "_" {
                        continue;
                    }
                    let sym_type = if node_kind == "const_spec" {
                        "const"
                    } else {
                        "var"
                    };
                    symbols.push(NativeSymbol {
                        exported: go_exported(&node, source, &name),
                        name,
                        symbol_type: sym_type.to_string(),
                        start_line: start_row as i32,
                        end_line: end_row as i32,
                        receiver: None,
                        param_min: None,
                        param_max: None,
                    });
                }
            }
        } else if language == "java"
            && (node_kind == "field_declaration" || node_kind == "constant_declaration")
        {
            // Java field/constant declarations emit one symbol per declarator,
            // qualified by the enclosing context (Owner::member).
            let parent_name = context_stack.last().map(|f| f.name.clone());
            for i in 0..node.named_child_count() {
                if let Some(d) = node.named_child(i) {
                    if d.kind() != "variable_declarator" {
                        continue;
                    }
                    if let Some(name_node) = d.child_by_field_name("name") {
                        let name = text_of(&name_node, source);
                        symbols.push(NativeSymbol {
                            exported: java_node_exported(&node, source),
                            name: parent_name
                                .as_ref()
                                .map(|p| format!("{}::{}", p, name))
                                .unwrap_or(name),
                            symbol_type: "field".to_string(),
                            start_line: start_row as i32,
                            end_line: end_row as i32,
                            receiver: None,
                            param_min: None,
                            param_max: None,
                        });
                    }
                }
            }
        } else if let Some((_, rule)) = symbol_rule_map.iter().find(|(t, _)| *t == node_kind) {
            if rule.context_only {
                // Context-only rules (Ruby `class << self`) push a plain context
                // frame when extractContextName resolves — no symbol, no calls.
                if let Some(extract_ctx) = rule.extract_context_name {
                    if let Some(context_name) = extract_ctx(&node, source, &context_stack) {
                        context_stack.push(ContextFrame {
                            name: context_name,
                            end_byte: node.end_byte(),
                            kind: rule.context_kind,
                            receiver: None,
                        });
                    }
                }
            } else {
                let name = if let Some(extract) = rule.extract_name {
                    extract(&node, source)
                } else {
                    get_node_name(&node, rule.name_field, source)
                };

                if let Some(name) = name {
                    let parent_name = context_stack.last().map(|f| f.name.clone());

                    // Extract receiver info for Go methods
                    let receiver_raw = rule.receiver_field.and_then(|field| {
                        node.child_by_field_name(field).map(|r| text_of(&r, source))
                    });
                    let receiver_type = receiver_raw.as_deref().and_then(go_receiver_type);
                    let receiver_var = receiver_raw.as_deref().and_then(go_receiver_name);

                    // Qualify method name with receiver type: Save → Foo::Save
                    // This prevents same-named methods on different types from colliding.
                    let full_name = if let Some(ref rt) = receiver_type {
                        format!("{}::{}", rt, name)
                    } else {
                        parent_name
                            .map(|p| format!("{}::{}", p, name))
                            .unwrap_or_else(|| name.clone())
                    };

                    let exported = (rule.is_exported)(&node, source, &name);

                    let receiver = receiver_raw
                        .as_deref()
                        .map(|raw| {
                            if let Some(normalize) = rule.normalize_receiver {
                                normalize(raw)
                            } else {
                                raw.to_string()
                            }
                        })
                        .or_else(|| {
                            if language == "csharp" {
                                csharp_enclosing_scope(&node, source)
                            } else {
                                None
                            }
                        });

                    let sym_type = rule
                        .symbol_type_fn
                        .map(|f| f(&node, source, &context_stack))
                        .unwrap_or(rule.symbol_type);
                    let (param_min, param_max) = symbol_arity(config.arity, &node, source);
                    symbols.push(NativeSymbol {
                        name: full_name.clone(),
                        symbol_type: sym_type.to_string(),
                        exported,
                        start_line: start_row as i32,
                        end_line: end_row as i32,
                        receiver,
                        param_min,
                        param_max,
                    });

                    // Push context if this node establishes one.
                    // The context stack top is the innermost symbol — calls encountered
                    // while this is on top belong to this symbol.
                    // Java enum constants only scope a constant-specific class body —
                    // a bodiless constant must not leak a frame into same-line siblings.
                    let is_context = (rule.establishes_context
                        || context_type_set.contains(node_kind))
                        && !(language == "java"
                            && node_kind == "enum_constant"
                            && node.child_by_field_name("body").is_none());
                    let context_name: Option<String> = if is_context {
                        Some(
                            rule.extract_context_name
                                .and_then(|extract_ctx| extract_ctx(&node, source, &context_stack))
                                .unwrap_or_else(|| full_name.clone()),
                        )
                    } else {
                        None
                    };

                    // WASM extractCallsInNode parity for configs that opt in (Ruby):
                    // attribute the call descendants of this symbol's subtree to it,
                    // skipping nested symbol ranges. Go/Python/Rust keep DFS-frame
                    // attribution in the call branch below.
                    if config.per_symbol_calls {
                        let call_context: Vec<ContextFrame> =
                            if context_name.is_some() && rule.context_kind.is_some() {
                                let mut v = context_stack.clone();
                                v.push(ContextFrame {
                                    name: context_name.clone().unwrap(),
                                    end_byte: node.end_byte(),
                                    kind: rule.context_kind,
                                    receiver: None,
                                });
                                v
                            } else {
                                context_stack.clone()
                            };
                        extract_calls_in_node(
                            &node,
                            config,
                            &full_name,
                            &mut called_identifiers,
                            &mut call_expressions,
                            &call_context,
                            source,
                            if language == "ruby" {
                                Some(&mut ruby_cache)
                            } else {
                                None
                            },
                        );
                    }

                    if is_context {
                        // Carry receiver (var, type) so calls through the receiver variable
                        // can be qualified as Type::method.
                        let ctx_receiver = receiver_type.as_ref().and_then(|rt| {
                            receiver_var.as_ref().map(|rv| (rv.clone(), rt.clone()))
                        });
                        context_stack.push(ContextFrame {
                            name: context_name.unwrap_or_else(|| full_name.clone()),
                            end_byte: node.end_byte(),
                            kind: rule.context_kind,
                            receiver: ctx_receiver,
                        });
                    }
                }
            }
        } else if node_kind == config.call_node_type
            || (language == "go" && node_kind == "type_conversion_expression")
        {
            // Call node — assign to current context (innermost symbol). A Go
            // type_conversion_expression only counts as a call when its type is a
            // generic instantiation (Map[int](x) → callee Map); real conversions
            // like int(x) keep producing no call.
            let callee_opt: Option<String> = if let Some(extract) = config.call_extract {
                extract(&node, source)
            } else {
                let func_node = if node_kind == "type_conversion_expression" {
                    node.child_by_field_name("type")
                        .filter(|t| t.kind() == "generic_type")
                } else {
                    node.child_by_field_name(config.call_function_field)
                };
                func_node.map(|f| text_of(&f, source))
            };
            if let Some(callee_raw) = callee_opt {
                let normalized = (config.normalize_call_name)(&callee_raw);

                // Qualify calls through the receiver variable: f.Validate() → Foo::Validate
                // This matches the TS parser behavior and prevents call edges from
                // targeting the wrong same-named method on a different type.
                let qualified_callee = if let Some((rv, rt)) =
                    context_stack.last().and_then(|f| f.receiver.as_ref())
                {
                    if callee_raw.starts_with(&format!("{}.", rv))
                        && !callee_raw[rv.len() + 1..].contains('.')
                    {
                        // Only a direct receiver call qualifies: g.Close() on receiver
                        // g *G is G::Close. A field chain (g.f.Close()) names another
                        // value whose type the resolver works out.
                        let method = normalized.rsplit('.').next().unwrap_or(&normalized);
                        format!("{}::{}", rt, method)
                    } else {
                        normalized.clone()
                    }
                } else {
                    normalized.clone()
                };

                // Last path segment of the normalized callee; splits on '.' and ':'
                // so Rust `crate::util::run` records `run` as the called identifier.
                let last_segment = || last_rust_call_segment(&normalized);
                if !normalized.is_empty()
                    && !config.call_ignores.contains(callee_raw.as_str())
                    && !config.call_ignores.contains(normalized.as_str())
                    && (!config.keep_qualified_calls
                        || !config.call_ignores.contains(last_segment()))
                {
                    // Qualified callees (Python pkg.func/self.m) keep the qualifier in
                    // call_expressions; called_identifiers record the last segment only.
                    called_identifiers.insert(if config.keep_qualified_calls {
                        last_segment().to_string()
                    } else {
                        qualified_callee.clone()
                    });
                    // per_symbol_calls configs (Ruby) attribute edges in
                    // extract_calls_in_node — this DFS branch tracks identifiers only,
                    // matching parse.ts's walkTree.
                    if !config.per_symbol_calls {
                        if let Some(caller) = context_stack.last().map(|f| f.name.clone()) {
                            call_expressions.push(NativeCallExpression {
                                caller_name: caller,
                                callee_name: qualified_callee,
                                arg_count: call_arg_count(config.arity, &node),
                                line: config.arity.map(|_| node.start_position().row as i32 + 1),
                            });
                        }
                    }
                }
            }
        }

        // Push children in reverse order for DFS left-to-right
        let child_count = node.named_child_count();
        for i in (0..child_count).rev() {
            if let Some(child) = node.named_child(i) {
                stack.push(child);
            }
        }
    }

    // WASM parse.ts wraps importPaths in `new Set` — dedupe here the same way
    // (first-occurrence order preserved) so native/WASM agree on repeats.
    let mut seen_imports: HashSet<String> = HashSet::new();
    import_paths.retain(|p| seen_imports.insert(p.clone()));

    NativeParseResult {
        symbols,
        import_paths,
        called_identifiers: called_identifiers.into_iter().collect(),
        call_expressions,
    }
}

/// Pre-order (document-order) descendants of `node` whose kind is in `kinds`,
/// mirroring web-tree-sitter's descendantsOfType for named node kinds.
fn collect_descendants<'a>(node: &Node<'a>, kinds: &HashSet<&str>) -> Vec<Node<'a>> {
    let mut out = Vec::new();
    let mut stack: Vec<Node<'a>> = Vec::new();
    for i in (0..node.named_child_count()).rev() {
        if let Some(c) = node.named_child(i) {
            stack.push(c);
        }
    }
    while let Some(n) = stack.pop() {
        if kinds.contains(n.kind()) {
            out.push(n);
        }
        for i in (0..n.named_child_count()).rev() {
            if let Some(c) = n.named_child(i) {
                stack.push(c);
            }
        }
    }
    out
}

/// Port of extractCallsInNode in parse.ts: attribute every call descendant of
/// `symbol_node` to `caller_name`, skipping calls inside nested symbol ranges
/// (contextOnly nodes always count as boundaries; other rules count when they
/// produce a symbol name). Used only by per_symbol_calls configs — Ruby —
/// where Go receiverInfo / keepQualifiedCallee have no equivalents.
fn extract_calls_in_node(
    symbol_node: &Node,
    config: &LanguageConfig,
    caller_name: &str,
    called_identifiers: &mut HashSet<String>,
    call_expressions: &mut Vec<NativeCallExpression>,
    context_stack: &[ContextFrame],
    source: &[u8],
    mut ruby: Option<&mut RubyCallCache>,
) {
    let rule_kinds: HashSet<&str> = config.symbol_rules.iter().map(|r| r.node_type).collect();
    let rule_map: HashMap<&str, &SymbolRule> = config
        .symbol_rules
        .iter()
        .map(|r| (r.node_type, r))
        .collect();

    let nested_ranges: Vec<(usize, usize)> = collect_descendants(symbol_node, &rule_kinds)
        .into_iter()
        .filter(|n| {
            if n.start_byte() == symbol_node.start_byte() && n.end_byte() == symbol_node.end_byte()
            {
                return false;
            }
            let rule = match rule_map.get(n.kind()) {
                Some(r) => *r,
                None => return false,
            };
            if rule.context_only {
                return true;
            }
            match rule.extract_name {
                Some(extract) => extract(n, source).is_some(),
                None => get_node_name(n, rule.name_field, source).is_some(),
            }
        })
        .map(|n| (n.start_byte(), n.end_byte()))
        .collect();

    // Ruby: the method whose locals are in scope (a lambda symbol sees its
    // enclosing method's locals) and that method's class.
    let ruby_scope = ruby.as_ref().and_then(|_| ruby_scope_method(symbol_node));
    let mut call_kinds: HashSet<&str> = [config.call_node_type].into_iter().collect();
    if ruby_scope.is_some() {
        call_kinds.insert("identifier");
    }
    for call_node in collect_descendants(symbol_node, &call_kinds) {
        let inside_nested = nested_ranges
            .iter()
            .any(|(s, e)| call_node.start_byte() >= *s && call_node.end_byte() <= *e);
        if inside_nested {
            continue;
        }
        // Ruby: a typed receiver (`@x`, a local, `T.new`) names `T::m`; a bare
        // identifier that is never bound in its method is a call.
        let mut typed_callee: Option<String> = None;
        if let Some(cache) = ruby.as_deref_mut() {
            if call_node.kind() == "identifier" {
                let scope = ruby_scope
                    .as_ref()
                    .expect("identifiers are collected only with a scope");
                if !ruby_bare_call(&call_node, scope, source, cache) {
                    continue;
                }
            } else {
                typed_callee = ruby_typed_call(&call_node, ruby_scope.as_ref(), source, cache);
            }
        }
        let callee_raw: String = if call_node.kind() == "identifier" {
            text_of(&call_node, source)
        } else if let Some(extract) = config.call_extract {
            match extract(&call_node, source) {
                Some(c) => c,
                None => continue,
            }
        } else {
            match call_node.child_by_field_name(config.call_function_field) {
                Some(f) => text_of(&f, source),
                None => continue,
            }
        };
        let normalized = (config.normalize_call_name)(&callee_raw);
        let final_callee = typed_callee
            .or_else(|| {
                config
                    .qualify_call
                    .and_then(|f| f(&call_node, source, &callee_raw, &normalized, context_stack))
            })
            .unwrap_or_else(|| normalized.clone());
        let call_identifier = if config.keep_qualified_calls {
            last_rust_call_segment(&final_callee)
        } else {
            final_callee.as_str()
        };

        // keepQualifiedCallee parity with parse.ts: the call-ignore list also
        // applies to the last-segment form, and called_identifiers record it.
        if normalized.is_empty()
            || final_callee.is_empty()
            || config.call_ignores.contains(callee_raw.as_str())
            || config.call_ignores.contains(normalized.as_str())
            || (config.keep_qualified_calls && config.call_ignores.contains(call_identifier))
        {
            continue;
        }
        called_identifiers.insert(call_identifier.to_string());
        call_expressions.push(NativeCallExpression {
            caller_name: caller_name.to_string(),
            callee_name: final_callee,
            arg_count: call_arg_count(config.arity, &call_node),
            line: config
                .arity
                .map(|_| call_node.start_position().row as i32 + 1),
        });
    }
}

// ── Arity (Java, C#, C++) ──
// Parity with the WASM parser: see specs/arity.md. Other languages never
// set paramMin/paramMax/argCount.

fn is_comment_kind(kind: &str) -> bool {
    matches!(kind, "comment" | "line_comment" | "block_comment")
}

/// Fold (required, optional, unbounded) counts into (paramMin, paramMax).
fn arity_pair(min: i32, max: i32, unbounded: bool) -> (Option<i32>, Option<i32>) {
    (Some(min), Some(if unbounded { -1 } else { max }))
}

/// (paramMin, paramMax) of a callable symbol node; (None, None) for
/// non-callables, other languages, or when no parameter list is found.
fn symbol_arity(lang: Option<ArityLang>, node: &Node, source: &[u8]) -> (Option<i32>, Option<i32>) {
    match lang {
        Some(ArityLang::Java) => match node.kind() {
            "method_declaration" | "constructor_declaration" => java_param_arity(node),
            _ => (None, None),
        },
        Some(ArityLang::CSharp) => match node.kind() {
            "method_declaration"
            | "constructor_declaration"
            | "local_function_statement"
            | "operator_declaration"
            | "conversion_operator_declaration"
            | "destructor_declaration"
            | "delegate_declaration" => csharp_param_arity(node, source),
            _ => (None, None),
        },
        Some(ArityLang::Cpp) => match node.kind() {
            "function_definition" | "declaration" | "field_declaration" => {
                cpp_param_arity(node, source)
            }
            _ => (None, None),
        },
        None => (None, None),
    }
}

fn java_param_arity(node: &Node) -> (Option<i32>, Option<i32>) {
    let Some(params) = node.child_by_field_name("parameters") else {
        return (None, None);
    };
    let (mut min, mut max, mut unbounded) = (0, 0, false);
    for i in 0..params.named_child_count() {
        let Some(c) = params.named_child(i) else {
            continue;
        };
        match c.kind() {
            "formal_parameter" => {
                min += 1;
                max += 1;
            }
            "spread_parameter" => unbounded = true,
            _ => {}
        }
    }
    arity_pair(min, max, unbounded)
}

fn csharp_param_arity(node: &Node, source: &[u8]) -> (Option<i32>, Option<i32>) {
    let Some(params) = node.child_by_field_name("parameters") else {
        return (None, None);
    };
    let (mut min, mut max, mut unbounded, mut extension) = (0, 0, false, false);
    let mut cursor = params.walk();
    for c in params.children(&mut cursor) {
        // tree-sitter-c-sharp 0.23 inlines `params T[] xs` (hidden
        // _parameter_array) into the parameter_list: a bare `params` token.
        if c.kind() == "params" {
            unbounded = true;
            continue;
        }
        if c.kind() != "parameter" {
            continue;
        }
        let (mut is_params, mut has_default, mut is_this) = (false, false, false);
        let mut pc = c.walk();
        for gc in c.children(&mut pc) {
            match gc.kind() {
                "modifier" => match gc.utf8_text(source).unwrap_or("") {
                    "params" => is_params = true,
                    "this" => is_this = true,
                    _ => {}
                },
                "params" => is_params = true,
                "=" | "equals_value_clause" => has_default = true,
                _ => {}
            }
        }
        if is_this {
            extension = true;
        }
        if is_params {
            unbounded = true;
        } else if has_default {
            max += 1;
        } else {
            min += 1;
            max += 1;
        }
    }
    if extension {
        min = (min - 1).max(0);
    }
    arity_pair(min, max, unbounded)
}

/// The symbol's own function_declarator: follow the `declarator` chain
/// through pointer, reference and attributed declarators only.
fn cpp_own_function_declarator<'a>(node: &Node<'a>) -> Option<Node<'a>> {
    let mut cur = node.child_by_field_name("declarator");
    while let Some(c) = cur {
        match c.kind() {
            "function_declarator" => return Some(c),
            "pointer_declarator" => cur = c.child_by_field_name("declarator"),
            "reference_declarator" | "attributed_declarator" => {
                // Neither has a `declarator` field: take the inner declarator,
                // skipping attributes.
                let mut next = None;
                for i in 0..c.named_child_count() {
                    if let Some(gc) = c.named_child(i) {
                        if !matches!(gc.kind(), "attribute_declaration" | "attribute_specifier")
                            && !is_comment_kind(gc.kind())
                        {
                            next = Some(gc);
                            break;
                        }
                    }
                }
                cur = next;
            }
            _ => return None,
        }
    }
    None
}

fn cpp_param_arity(node: &Node, source: &[u8]) -> (Option<i32>, Option<i32>) {
    let Some(params) =
        cpp_own_function_declarator(node).and_then(|d| d.child_by_field_name("parameters"))
    else {
        return (None, None);
    };
    let mut named: Vec<Node> = Vec::new();
    let mut unbounded = false;
    let mut cursor = params.walk();
    for c in params.children(&mut cursor) {
        if !c.is_named() {
            if c.kind() == "..." {
                unbounded = true;
            }
            continue;
        }
        if !is_comment_kind(c.kind()) {
            named.push(c);
        }
    }
    // `(void)` declares no parameters.
    if named.len() == 1 && named[0].kind() == "parameter_declaration" {
        let p = named[0];
        let void_type = p
            .child_by_field_name("type")
            .map(|t| t.kind() == "primitive_type" && t.utf8_text(source).unwrap_or("") == "void")
            .unwrap_or(false);
        if void_type && p.child_by_field_name("declarator").is_none() {
            return arity_pair(0, 0, unbounded);
        }
    }
    let (mut min, mut max) = (0, 0);
    for c in named {
        match c.kind() {
            "parameter_declaration" => {
                min += 1;
                max += 1;
            }
            "optional_parameter_declaration" => max += 1,
            "variadic_parameter_declaration" | "variadic_parameter" => unbounded = true,
            _ => {}
        }
    }
    arity_pair(min, max, unbounded)
}

/// argCount of a Java/C#/C++ call node with an argument list; None otherwise.
fn call_arg_count(lang: Option<ArityLang>, call_node: &Node) -> Option<i32> {
    let expected = match lang? {
        ArityLang::Java => "method_invocation",
        ArityLang::CSharp => "invocation_expression",
        ArityLang::Cpp => "call_expression",
    };
    if call_node.kind() != expected {
        return None;
    }
    let args = call_node.child_by_field_name("arguments")?;
    if args.kind() != "argument_list" {
        return None;
    }
    let mut n = 0;
    for i in 0..args.named_child_count() {
        if let Some(c) = args.named_child(i) {
            let counts = match lang? {
                ArityLang::CSharp => c.kind() == "argument",
                _ => !is_comment_kind(c.kind()),
            };
            if counts {
                n += 1;
            }
        }
    }
    Some(n)
}

// ── C# config (ported from csharpConfig in configs.ts) ──

/// `public` modifier inside the node's first 20 bytes — matches
/// csharpExported in configs.ts.
fn csharp_exported(node: &Node, source: &[u8], _name: &str) -> bool {
    // Accessibility is carried by `modifier` child nodes — an attribute
    // argument containing the word "public" cannot fake the modifier.
    // Mirrors csharpExported in configs.ts.
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "modifier" && child.utf8_text(source).unwrap_or("") == "public" {
            return true;
        }
    }
    false
}

/// Fully qualified namespace name — walking ancestor namespace declarations
/// through node.parent() gives the true nesting (`A.B` for `namespace B`
/// inside `namespace A`, `B` for a same-line sibling), which line ranges
/// alone cannot recover. Mirrors csharpNamespaceName in configs.ts.
fn csharp_ns_name(node: &Node, source: &[u8]) -> Option<String> {
    let name = node
        .child_by_field_name("name")?
        .utf8_text(source)
        .ok()?
        .to_string();
    let mut parts = vec![name];
    let mut p = node.parent();
    while let Some(par) = p {
        if par.kind() == "namespace_declaration"
            || par.kind() == "file_scoped_namespace_declaration"
        {
            if let Some(n) = par.child_by_field_name("name") {
                if let Ok(t) = n.utf8_text(source) {
                    parts.insert(0, t.to_string());
                }
            }
        }
        p = par.parent();
    }
    Some(parts.join("."))
}

/// Ordinal of `owner` among the namespace declarations that share its
/// qualified name and start row. Sibling blocks on one line
/// (`namespace N {} namespace N {}`) would otherwise emit identical
/// `N@line` scope keys; the suffix `#k` keeps them distinct. Same-named
/// declarations on one row are never nested (a nested declaration's
/// qualified name includes its ancestors), so document order is byte order.
/// The resolver recomputes this ordinal from symbol emission order.
/// Mirrors csharpDeclOrdinal in configs.ts.
fn csharp_decl_ordinal(owner: &Node, source: &[u8], qualified: &str) -> usize {
    let mut root = *owner;
    while let Some(p) = root.parent() {
        root = p;
    }
    let owner_row = owner.start_position().row;
    let owner_start = owner.start_byte();
    let mut ordinal = 0usize;
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if (n.kind() == "namespace_declaration" || n.kind() == "file_scoped_namespace_declaration")
            && n.start_byte() < owner_start
            && n.start_position().row == owner_row
            && csharp_ns_name(&n, source).as_deref() == Some(qualified)
        {
            ordinal += 1;
        }
        let mut cursor = n.walk();
        for child in n.named_children(&mut cursor) {
            stack.push(child);
        }
    }
    ordinal
}

/// Scope key of a namespace declaration: `<qualified-name>@<decl-start-
/// line>` plus `#<ordinal>` when earlier declarations share that name and
/// line. Shared by using-directive scopes and symbol receivers.
/// Mirrors csharpScopeKey in configs.ts.
fn csharp_scope_key(ns_node: &Node, source: &[u8]) -> Option<String> {
    let qual = csharp_ns_name(ns_node, source)?;
    let base = format!("{}@{}", qual, ns_node.start_position().row + 1);
    let ord = csharp_decl_ordinal(ns_node, source, &qual);
    Some(if ord > 0 {
        format!("{}#{}", base, ord)
    } else {
        base
    })
}

/// Scope key of the innermost namespace declaration enclosing `node` —
/// serialized as each C# symbol's `receiver` so the resolver rebuilds true
/// lexical ancestry where line ranges cannot (same-line nesting vs same-
/// line siblings). Members of a file-scoped namespace are comp-unit
/// siblings of the declaration node, so at compilation-unit level the
/// scope belongs to the nearest preceding file-scoped declaration.
/// Mirrors csharpEnclosingScope in configs.ts.
fn csharp_enclosing_scope(node: &Node, source: &[u8]) -> Option<String> {
    let mut inner = *node;
    let mut cur = node.parent();
    while let Some(parent) = cur {
        if parent.kind() == "namespace_declaration"
            || parent.kind() == "file_scoped_namespace_declaration"
        {
            return csharp_scope_key(&parent, source);
        }
        if parent.kind() == "compilation_unit" {
            let mut sib = inner.prev_named_sibling();
            while let Some(s) = sib {
                if s.kind() == "file_scoped_namespace_declaration" {
                    return csharp_scope_key(&s, source);
                }
                sib = s.prev_named_sibling();
            }
            return None;
        }
        inner = parent;
        cur = parent.parent();
    }
    None
}

/// `static` modifier → internal `static_method` so `using static` binds
/// only genuinely static members. Mirrors csharpMethodType in configs.ts.
fn csharp_method_type(node: &Node, source: &[u8], _stack: &[ContextFrame]) -> &'static str {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "modifier" && child.utf8_text(source).unwrap_or("") == "static" {
            return "static_method";
        }
    }
    "method"
}

/// Field names come from `variable_declarator` nodes, but only when the
/// declarator sits inside `field_declaration` — local `var`/`using`
/// declarators inside methods share the node type and are never members.
fn csharp_field_name(node: &Node, source: &[u8]) -> Option<String> {
    let parent = node.parent()?;
    if parent.kind() != "variable_declaration" {
        return None;
    }
    if parent.parent()?.kind() != "field_declaration" {
        return None;
    }
    node.child_by_field_name("name")
        .map(|n| text_of(&n, source))
}

/// Keep the qualified dotted callee (`Ns.Type.M`, `this.M`, `Alias.M`) for
/// the resolver; strip generic type arguments (`M<T>` → `M`, `X.M<Dict<K,V>>`
/// → `X.M`). Returns "" when the callee is not a plain identifier path
/// (`x?.M`, `(expr).M`, `Foo().M` never resolve). Port of
/// normalizeCSharpCallName in configs.ts.
fn normalize_csharp_call(value: &str) -> String {
    let stripped: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    let mut out = String::with_capacity(stripped.len());
    let mut depth: i32 = 0;
    for ch in stripped.chars() {
        match ch {
            '<' => depth += 1,
            '>' => {
                if depth > 0 {
                    depth -= 1;
                }
            }
            _ => {
                if depth == 0 {
                    out.push(ch);
                }
            }
        }
    }
    let global_prefix = if out.starts_with("global::") {
        "global::"
    } else {
        ""
    };
    let dotted = &out[global_prefix.len()..];
    let valid = !dotted.is_empty()
        && dotted.split('.').all(|seg| {
            let mut chars = seg.chars();
            match chars.next() {
                None => false,
                Some(first) => {
                    (first.is_ascii_alphabetic() || first == '_')
                        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
                }
            }
        });
    if valid {
        format!("{}{}", global_prefix, dotted)
    } else {
        String::new()
    }
}

/// `_store.Save()` / `this._store.Save()` → `Store.Save` when the
/// receiver's declared type is certain (receiver_types.rs).
fn csharp_qualify_call(
    call_node: &Node,
    source: &[u8],
    _callee_raw: &str,
    normalized: &str,
    _stack: &[ContextFrame],
) -> Option<String> {
    crate::receiver_types::typed_receiver_call(
        crate::receiver_types::Lang::CSharp,
        call_node,
        source,
        normalized,
    )
}

fn csharp_config() -> LanguageConfig {
    crate::receiver_types::reset_cache();
    let call_ignores: HashSet<&str> = [
        "if",
        "for",
        "foreach",
        "while",
        "switch",
        "catch",
        "using",
        "lock",
        "fixed",
        "return",
        "throw",
        "goto",
        "checked",
        "unchecked",
        "sizeof",
        "typeof",
        "nameof",
        "default",
        "new",
        "delegate",
        "stackalloc",
    ]
    .iter()
    .copied()
    .collect();

    let rule = |node_type: &'static str, symbol_type: &'static str, ctx: bool| SymbolRule {
        node_type,
        symbol_type,
        name_field: "name",
        establishes_context: ctx,
        is_exported: csharp_exported,
        extract_name: None,
        extract_context_name: None,
        receiver_field: None,
        normalize_receiver: None,
        context_only: false,
        context_kind: None,
        symbol_type_fn: None,
    };

    let mut symbol_rules = vec![
        SymbolRule {
            extract_name: Some(csharp_ns_name),
            ..rule("file_scoped_namespace_declaration", "namespace", false)
        },
        SymbolRule {
            extract_name: Some(csharp_ns_name),
            ..rule("namespace_declaration", "namespace", false)
        },
        rule("class_declaration", "class", true),
        rule("struct_declaration", "struct", true),
        rule("interface_declaration", "interface", true),
        rule("record_declaration", "record", true),
        rule("enum_declaration", "enum", true),
        rule("delegate_declaration", "delegate", false),
        SymbolRule {
            symbol_type_fn: Some(csharp_method_type),
            ..rule("method_declaration", "method", true)
        },
        rule("constructor_declaration", "constructor", true),
        rule("destructor_declaration", "destructor", true),
        rule("property_declaration", "property", false),
        rule("enum_member_declaration", "field", false),
    ];
    symbol_rules.push(SymbolRule {
        node_type: "variable_declarator",
        symbol_type: "field",
        name_field: "name",
        establishes_context: false,
        is_exported: csharp_exported,
        extract_name: Some(csharp_field_name),
        extract_context_name: None,
        receiver_field: None,
        normalize_receiver: None,
        context_only: false,
        context_kind: None,
        symbol_type_fn: None,
    });

    LanguageConfig {
        symbol_rules,
        import_node_types: vec!["using_directive"],
        call_node_type: "invocation_expression",
        call_function_field: "function",
        call_ignores,
        normalize_call_name: normalize_csharp_call,
        context_node_types: vec![
            "class_declaration",
            "struct_declaration",
            "interface_declaration",
            "record_declaration",
            "enum_declaration",
            "method_declaration",
            "constructor_declaration",
            "destructor_declaration",
        ],
        per_symbol_calls: true,
        qualify_call: Some(csharp_qualify_call),
        keep_qualified_calls: true,
        error_fails_parse: false,
        blank_directives: true,
        call_extract: None,
        arity: Some(ArityLang::CSharp),
    }
}

/// Blank C# conditional-compilation directive lines (`#if`/`#elif`/`#else`/
/// `#endif`) before parsing, keeping both bodies and every byte offset —
/// identical to blankCSharpDirectives in languages.ts. Only `#if`-family
/// directive lines are blanked; `#region`/`#pragma`/etc. parse fine already.
fn blank_csharp_directives(source: &str) -> String {
    if !source.contains('#') {
        return source.to_string();
    }
    let mut out = String::with_capacity(source.len());
    for line in source.split_inclusive('\n') {
        let (body, nl) = match line.strip_suffix('\n') {
            Some(b) => (b, true),
            None => (line, false),
        };
        let trimmed = body.trim_start_matches([' ', '\t']);
        let indent_len = body.len() - trimmed.len();
        let is_directive = trimmed
            .strip_prefix('#')
            .map(|rest| rest.trim_start_matches([' ', '\t']))
            .map(|rest| {
                ["if", "elif", "else", "endif"].iter().any(|kw| {
                    rest.strip_prefix(kw).map_or(false, |after| {
                        after
                            .chars()
                            .next()
                            .map_or(true, |c| !(c.is_ascii_alphanumeric() || c == '_'))
                    })
                })
            })
            .unwrap_or(false);
        if is_directive {
            out.push_str(&body[..indent_len]);
            out.extend(std::iter::repeat(' ').take(body.len() - indent_len));
        } else {
            out.push_str(body);
        }
        if nl {
            out.push('\n');
        }
    }
    out
}

// ── Java ──

/// `public` modifier token on the declaration's `modifiers` child → exported.
/// Only the actual keyword token counts — annotation contents such as
/// `@Doc("public API")` must not mark a declaration exported.
/// `package_declaration` and `enum_constant` are always exported.
fn java_node_exported(node: &Node, _source: &[u8]) -> bool {
    match node.kind() {
        "package_declaration" | "enum_constant" => return true,
        _ => {}
    }
    for i in 0..node.named_child_count() {
        if let Some(c) = node.named_child(i) {
            if c.kind() != "modifiers" {
                continue;
            }
            for j in 0..c.child_count() {
                if let Some(m) = c.child(j) {
                    if m.kind() == "public" {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn java_exported(node: &Node, source: &[u8], _name: &str) -> bool {
    java_node_exported(node, source)
}

/// `static` modifier token → internal `static_function` so `import static`
/// binds only genuinely static members. Mirrors javaMethodType in configs.ts.
fn java_method_type(node: &Node, _source: &[u8], _stack: &[ContextFrame]) -> &'static str {
    for i in 0..node.named_child_count() {
        if let Some(c) = node.named_child(i) {
            if c.kind() != "modifiers" {
                continue;
            }
            for j in 0..c.child_count() {
                if let Some(m) = c.child(j) {
                    if m.kind() == "static" {
                        return "static_function";
                    }
                }
            }
        }
    }
    "function"
}

fn java_package_name(node: &Node, source: &[u8]) -> Option<String> {
    for i in 0..node.named_child_count() {
        if let Some(c) = node.named_child(i) {
            if c.kind() == "scoped_identifier" || c.kind() == "identifier" {
                return Some(text_of(&c, source));
            }
        }
    }
    None
}

/// `new X() { ... }` pushes an `<anonymous>` context only when a class body
/// is present; plain `new X()` pushes nothing.
fn java_object_context(node: &Node, _source: &[u8], stack: &[ContextFrame]) -> Option<String> {
    for i in 0..node.named_child_count() {
        if let Some(c) = node.named_child(i) {
            if c.kind() == "class_body" {
                return Some(match stack.last() {
                    Some(f) => format!("{}::<anonymous>", f.name),
                    None => "<anonymous>".to_string(),
                });
            }
        }
    }
    None
}

/// `obj.m()` → `obj.m`; `this.m()`/`super.m()`/`x.super.m()` keep their
/// receivers; `m()` → `m`.
fn java_call_name(call_node: &Node, source: &[u8]) -> Option<String> {
    let name_node = call_node.child_by_field_name("name")?;
    let name = text_of(&name_node, source);
    let obj = call_node.child_by_field_name("object");
    let mut receiver = obj.map(|o| text_of(&o, source));
    for i in 0..call_node.child_count() {
        if let Some(c) = call_node.child(i) {
            if c.kind() == "super" && obj.map(|o| o.id()) != Some(c.id()) {
                receiver = Some(match receiver {
                    Some(r) => format!("{}.super", r),
                    None => "super".to_string(),
                });
            }
        }
    }
    Some(match receiver {
        Some(r) => format!("{}.{}", r, name),
        None => name,
    })
}

fn java_is_qualified_name(v: &str) -> bool {
    if v.is_empty() {
        return false;
    }
    v.split('.').all(|seg| {
        let mut chars = seg.chars();
        match chars.next() {
            Some(c) if c == '_' || c == '$' || c.is_ascii_alphabetic() => {}
            _ => return false,
        }
        chars.all(|c| c == '_' || c == '$' || c.is_ascii_alphanumeric())
    })
}

fn normalize_java_call(value: &str) -> String {
    let v: String = value.split_whitespace().collect();
    if java_is_qualified_name(&v) {
        v
    } else {
        String::new()
    }
}

/// Anonymous-class suppression: a bare or `this.` callee whose innermost
/// enclosing type-body belongs to `object_creation_expression` or
/// `enum_constant` may come from the supertype → suppress (returns Some("")).
fn java_qualify_call(
    call_node: &Node,
    source: &[u8],
    _callee_raw: &str,
    normalized: &str,
    _stack: &[ContextFrame],
) -> Option<String> {
    if let Some(typed) = crate::receiver_types::typed_receiver_call(
        crate::receiver_types::Lang::Java,
        call_node,
        source,
        normalized,
    ) {
        return Some(typed);
    }
    const BODY_TYPES: [&str; 5] = [
        "class_body",
        "interface_body",
        "enum_body",
        "enum_body_declarations",
        "annotation_type_body",
    ];
    if normalized.is_empty() || !normalized.starts_with("this.") && normalized.contains('.') {
        return None;
    }
    let mut parent = call_node.parent();
    while let Some(node) = parent {
        if BODY_TYPES.contains(&node.kind()) {
            if node.kind() == "class_body" {
                if let Some(owner) = node.parent() {
                    if owner.kind() == "object_creation_expression"
                        || owner.kind() == "enum_constant"
                    {
                        return Some(String::new());
                    }
                }
            }
            break;
        }
        parent = node.parent();
    }
    None
}

fn java_config() -> LanguageConfig {
    crate::receiver_types::reset_cache();
    LanguageConfig {
        symbol_rules: vec![
            SymbolRule {
                node_type: "package_declaration",
                symbol_type: "package",
                name_field: "name",
                establishes_context: false,
                is_exported: java_exported,
                extract_name: Some(java_package_name),
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "class_declaration",
                symbol_type: "class",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "interface_declaration",
                symbol_type: "interface",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "enum_declaration",
                symbol_type: "enum",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "record_declaration",
                symbol_type: "record",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "enum_constant",
                symbol_type: "const",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "method_declaration",
                symbol_type: "function",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: Some(java_method_type),
            },
            SymbolRule {
                node_type: "constructor_declaration",
                symbol_type: "constructor",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "compact_constructor_declaration",
                symbol_type: "constructor",
                name_field: "name",
                establishes_context: true,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: None,
                receiver_field: None,
                normalize_receiver: None,
                context_only: false,
                context_kind: None,
                symbol_type_fn: None,
            },
            SymbolRule {
                node_type: "object_creation_expression",
                symbol_type: "anonymous",
                name_field: "name",
                establishes_context: false,
                is_exported: java_exported,
                extract_name: None,
                extract_context_name: Some(java_object_context),
                receiver_field: None,
                normalize_receiver: None,
                context_only: true,
                context_kind: None,
                symbol_type_fn: None,
            },
        ],
        import_node_types: vec!["import_declaration"],
        call_node_type: "method_invocation",
        call_function_field: "name",
        call_ignores: [
            "if",
            "for",
            "while",
            "switch",
            "catch",
            "return",
            "throw",
            "new",
            "super",
            "this",
            "assert",
            "synchronized",
            "try",
            "do",
            "else",
            "case",
            "instanceof",
            "null",
            "true",
            "false",
            "void",
            "break",
            "continue",
            "default",
            "finally",
            "package",
            "import",
        ]
        .into_iter()
        .collect(),
        normalize_call_name: normalize_java_call,
        context_node_types: vec![
            "class_declaration",
            "interface_declaration",
            "enum_declaration",
            "record_declaration",
            "enum_constant",
            "method_declaration",
            "constructor_declaration",
            "compact_constructor_declaration",
        ],
        per_symbol_calls: true,
        qualify_call: Some(java_qualify_call),
        keep_qualified_calls: true,
        error_fails_parse: false,
        blank_directives: false,
        call_extract: Some(java_call_name),
        arity: Some(ArityLang::Java),
    }
}

// ── Language detection from config ──

fn get_config(language: &str) -> Option<LanguageConfig> {
    match language {
        "python" => Some(python_config()),
        "go" => Some(go_config()),
        "rust" => Some(rust_config()),
        "ruby" => Some(ruby_config()),
        "cpp" => Some(cpp_config(false)),
        // `.h` strict header mode: any syntax error rejects the parse so the
        // file falls back to generic chunks with no graph records.
        "cpp-header" => Some(cpp_config(true)),
        "csharp" => Some(csharp_config()),
        "java" => Some(java_config()),
        _ => None,
    }
}

fn get_language_fn(language: &str) -> Option<tree_sitter::Language> {
    match language {
        "python" => Some(tree_sitter_python::LANGUAGE.into()),
        "go" => Some(tree_sitter_go::LANGUAGE.into()),
        "rust" => Some(tree_sitter_rust::LANGUAGE.into()),
        "ruby" => Some(tree_sitter_ruby::LANGUAGE.into()),
        "cpp" | "cpp-header" => Some(tree_sitter_cpp::LANGUAGE.into()),
        "csharp" => Some(tree_sitter_c_sharp::LANGUAGE.into()),
        "java" => Some(tree_sitter_java::LANGUAGE.into()),
        _ => None,
    }
}

// ── Parser cache (thread-local) ──

use rayon::prelude::*;
use std::cell::RefCell;

thread_local! {
  static PARSER_CACHE: RefCell<std::collections::HashMap<String, Parser>> = RefCell::new(std::collections::HashMap::new());
}

#[napi(object)]
pub struct ParseBatchItem {
    pub language: String,
    pub content: String,
}

// ── Public NAPI functions ──

#[napi]
pub fn parse_code_native(language: String, content: String) -> Option<NativeParseResult> {
    let config = get_config(&language)?;
    let lang = get_language_fn(&language)?;

    let owned;
    let source: &[u8] = if config.blank_directives {
        owned = blank_csharp_directives(&content);
        owned.as_bytes()
    } else {
        content.as_bytes()
    };
    let tree = PARSER_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        let parser = cache.entry(language.clone()).or_insert_with(|| {
            let mut p = Parser::new();
            p.set_language(&lang).ok();
            p
        });
        parser.parse(source, None)
    })?;

    if config.error_fails_parse && tree.root_node().has_error() {
        return None;
    }

    let source = content.as_bytes();
    let result = walk_tree(tree.root_node(), &config, source, &language);

    if result.symbols.is_empty() && result.import_paths.is_empty() {
        return None;
    }

    Some(result)
}

/// Batch parse — parses all files in parallel using rayon.
/// Returns results in the same order as input. null entries = parse failed/empty.
#[napi]
pub fn parse_code_batch(items: Vec<ParseBatchItem>) -> Vec<Option<NativeParseResult>> {
    items
        .par_iter()
        .map(|item| {
            let config = match get_config(&item.language) {
                Some(c) => c,
                None => return None,
            };
            let lang = match get_language_fn(&item.language) {
                Some(l) => l,
                None => return None,
            };

            let owned;
            let source: &[u8] = if config.blank_directives {
                owned = blank_csharp_directives(&item.content);
                owned.as_bytes()
            } else {
                item.content.as_bytes()
            };
            // Each rayon thread gets its own parser via thread_local
            let tree = PARSER_CACHE.with(|cache| {
                let mut cache = cache.borrow_mut();
                let parser = cache.entry(item.language.clone()).or_insert_with(|| {
                    let mut p = Parser::new();
                    p.set_language(&lang).ok();
                    p
                });
                parser.parse(source, None)
            })?;

            if config.error_fails_parse && tree.root_node().has_error() {
                return None;
            }

            let source = item.content.as_bytes();
            let result = walk_tree(tree.root_node(), &config, source, &item.language);

            if result.symbols.is_empty() && result.import_paths.is_empty() {
                return None;
            }

            Some(result)
        })
        .collect()
}

/// Batch parse + chunk — parses all files in parallel and creates 80-line chunks.
/// Returns results in the same order as input. null entries = parse failed/empty.
/// During indexing, only chunks are needed — symbols/calls are extracted lazily during graph build.
#[napi]
pub fn parse_and_chunk_batch(items: Vec<ParseBatchItem>) -> Vec<Option<NativeParseAndChunkResult>> {
    items
        .par_iter()
        .map(|item| {
            // Build 80-line chunks — no AST parse needed for indexing
            let lines: Vec<&str> = item.content.split('\n').collect();
            let mut chunks: Vec<NativeChunk> = Vec::new();
            let mut ci = 0;
            while ci < lines.len() {
                let end = std::cmp::min(ci + 80, lines.len());
                let slice = lines[ci..end].join("\n");
                let trimmed = slice.trim();
                if !trimmed.is_empty() {
                    chunks.push(NativeChunk {
                        content: trimmed.to_string(),
                        start_line: (ci + 1) as i32,
                        end_line: end as i32,
                    });
                }
                ci += 80;
            }

            if chunks.is_empty() {
                return None;
            }

            Some(NativeParseAndChunkResult {
                symbols: Vec::new(),
                import_paths: Vec::new(),
                called_identifiers: Vec::new(),
                call_expressions: Vec::new(),
                chunks,
            })
        })
        .collect()
}
