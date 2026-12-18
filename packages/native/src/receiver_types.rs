//! Receiver types for Java and C# member calls. `recv.m()` / `this.recv.m()`
//! is rewritten to `Type.m` only when the receiver's declared type is certain
//! from the same file: a field/property, a (primary) constructor or method
//! parameter, a lambda parameter, or a local declared with a type or
//! initialised from `new Type(...)`. Anything that could bind the name
//! differently (an untyped binder, a pattern variable, an inherited member,
//! a partial type, a type parameter) leaves the call unchanged.
//! Mirrors receiver-types.ts.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

#[derive(Clone, Copy, PartialEq)]
pub enum Lang {
    Java,
    CSharp,
}

/// `Some(ty)` = definite type, `None` = bound but type unknown.
type Ty = Option<String>;

#[derive(Clone)]
struct Entry {
    pos: usize,
    definite: bool,
    ty: Ty,
}

/// Per-scope name index: names bound by a block's statements (with their
/// positions) or by a type body's members.
#[derive(Default)]
struct ScopeIndex {
    names: HashMap<String, Vec<Entry>>,
    /// Type bodies: names of non-variable members (C# methods/types).
    others: HashMap<String, ()>,
    /// Type bodies: primary constructor / record parameters.
    params: HashMap<String, Vec<Ty>>,
}

thread_local! {
  static SCOPES: RefCell<HashMap<(usize, usize, usize, u16), ScopeIndex>> =
    RefCell::new(HashMap::new());
  /// Names that may be declared somewhere in the current file.
  static DECLARABLE: RefCell<Option<HashSet<String>>> = RefCell::new(None);
}

/// Drop cached scope indexes. Called once per file parse.
pub fn reset_cache() {
    SCOPES.with(|c| c.borrow_mut().clear());
    DECLARABLE.with(|c| *c.borrow_mut() = None);
}

fn is_ident_start(b: u8) -> bool {
    b == b'_' || b == b'$' || b.is_ascii_alphabetic()
}

fn is_ident_byte(b: u8) -> bool {
    b == b'_' || b == b'$' || b.is_ascii_alphanumeric()
}

/// Every identifier not followed by `.`, `(` or a capitalised word: a
/// superset of the names a file declares (`Store s =`, `s ->`, `s in`). A
/// name outside it (`Math`, `Console`) is never a variable, so its calls
/// skip the scope walk.
/// Mirrors declarableNames in receiver-types.ts.
fn declarable_names(source: &[u8]) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut i = 0;
    while i < source.len() {
        let b = source[i];
        if !is_ident_start(b) || (i > 0 && is_ident_byte(source[i - 1])) {
            i += 1;
            continue;
        }
        let start = i;
        while i < source.len() && is_ident_byte(source[i]) {
            i += 1;
        }
        let mut j = i;
        while j < source.len() && matches!(source[j], b' ' | b'\t' | b'\r' | b'\n') {
            j += 1;
        }
        let next = source.get(j).copied();
        if !matches!(next, Some(b'.') | Some(b'('))
            && !next.map_or(false, |c| c.is_ascii_uppercase())
        {
            out.insert(String::from_utf8_lossy(&source[start..i]).to_string());
        }
    }
    out
}

fn may_be_declared(source: &[u8], name: &str) -> bool {
    DECLARABLE.with(|c| {
        let mut c = c.borrow_mut();
        c.get_or_insert_with(|| declarable_names(source))
            .contains(name)
    })
}

/// Whether `node`'s text contains `name` (cheap pre-check before a scan).
fn mentions(node: &Node, source: &[u8], name: &str) -> bool {
    let hay = &source[node.start_byte()..node.end_byte()];
    let needle = name.as_bytes();
    needle.len() <= hay.len() && hay.windows(needle.len()).any(|w| w == needle)
}

fn text(node: &Node, source: &[u8]) -> String {
    String::from_utf8_lossy(&source[node.start_byte()..node.end_byte()]).to_string()
}

fn named_children<'a>(node: &Node<'a>) -> Vec<Node<'a>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

fn is_ident(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c == '_' || c == '$' || c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|c| c == '_' || c == '$' || c.is_ascii_alphanumeric())
}

/// Strip generic arguments and whitespace; keep a valid dotted name only.
fn clean_type(raw: &str) -> Ty {
    let mut out = String::new();
    let mut depth = 0i32;
    for ch in raw.chars() {
        match ch {
            '<' => depth += 1,
            '>' => depth -= 1,
            c if depth == 0 && !c.is_whitespace() => out.push(c),
            _ => {}
        }
    }
    let (prefix, body) = match out.strip_prefix("global::") {
        Some(rest) => ("global::", rest.to_string()),
        None => ("", out.clone()),
    };
    if body.is_empty() || !body.split('.').all(is_ident) {
        return None;
    }
    Some(format!("{}{}", prefix, body))
}

// ── Type names ──

fn java_type(node: Option<Node>, declarator: Option<Node>, source: &[u8]) -> Ty {
    let node = node?;
    match node.kind() {
        "type_identifier" => {
            let t = text(&node, source);
            if t == "var" {
                let value = declarator?.child_by_field_name("value")?;
                if value.kind() != "object_creation_expression" {
                    return None;
                }
                // An anonymous class body makes the value a subclass with its own methods.
                if named_children(&value)
                    .iter()
                    .any(|c| c.kind() == "class_body")
                {
                    return None;
                }
                return java_type(value.child_by_field_name("type"), None, source);
            }
            clean_type(&t)
        }
        "scoped_type_identifier" => clean_type(&text(&node, source)),
        "generic_type" => java_type(node.named_child(0), None, source),
        _ => None,
    }
}

const CSHARP_NON_TYPES: [&str; 4] = ["var", "dynamic", "nint", "nuint"];

fn csharp_type(node: Option<Node>, declarator: Option<Node>, source: &[u8]) -> Ty {
    let node = node?;
    match node.kind() {
        "identifier" => {
            let t = text(&node, source);
            if CSHARP_NON_TYPES.contains(&t.as_str()) {
                None
            } else {
                clean_type(&t)
            }
        }
        "qualified_name" => clean_type(&text(&node, source)),
        "alias_qualified_name" => {
            let t = text(&node, source);
            if t.starts_with("global::") {
                clean_type(&t)
            } else {
                None
            }
        }
        "generic_name" => named_children(&node)
            .into_iter()
            .find(|c| c.kind() == "identifier")
            .and_then(|c| clean_type(&text(&c, source))),
        "nullable_type" => csharp_type(
            node.child_by_field_name("type")
                .or_else(|| node.named_child(0)),
            None,
            source,
        ),
        "implicit_type" => {
            let value = named_children(&declarator?)
                .into_iter()
                .find(|c| c.kind() == "object_creation_expression")?;
            csharp_type(value.child_by_field_name("type"), None, source)
        }
        _ => None,
    }
}

// ── Binders ──

/// Names bound by a Java `formal_parameters` / lambda parameter node.
fn java_params(params: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    match params.kind() {
        "identifier" => out.push((text(params, source), None)),
        "inferred_parameters" => {
            for c in named_children(params) {
                if c.kind() == "identifier" {
                    out.push((text(&c, source), None));
                }
            }
        }
        "formal_parameters" => {
            for p in named_children(params) {
                match p.kind() {
                    "formal_parameter" => {
                        if let Some(n) = p.child_by_field_name("name") {
                            let ty = if p.child_by_field_name("dimensions").is_some() {
                                None
                            } else {
                                java_type(p.child_by_field_name("type"), None, source)
                            };
                            out.push((text(&n, source), ty));
                        }
                    }
                    "spread_parameter" => {
                        for c in named_children(&p) {
                            if c.kind() == "variable_declarator" {
                                if let Some(n) = c.child_by_field_name("name") {
                                    out.push((text(&n, source), None));
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// Declarators of a Java `local_variable_declaration` / `field_declaration`.
fn java_declarators(decl: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    let ty_node = decl.child_by_field_name("type");
    for d in named_children(decl) {
        if d.kind() != "variable_declarator" {
            continue;
        }
        if let Some(n) = d.child_by_field_name("name") {
            let ty = if d.child_by_field_name("dimensions").is_some() {
                None
            } else {
                java_type(ty_node, Some(d), source)
            };
            out.push((text(&n, source), ty));
        }
    }
}

/// C# `parameter_list` / `bracketed_parameter_list` / `implicit_parameter`.
fn csharp_params(params: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    match params.kind() {
        "implicit_parameter" | "identifier" => out.push((text(params, source), None)),
        "parameter_list" | "bracketed_parameter_list" => {
            // `params T[] xs` sits directly in the list, without a `parameter`.
            let mut cursor = params.walk();
            for n in params.children_by_field_name("name", &mut cursor) {
                out.push((text(&n, source), None));
            }
            for p in named_children(params) {
                if p.kind() != "parameter" {
                    continue;
                }
                if let Some(n) = p.child_by_field_name("name") {
                    let ty = csharp_type(p.child_by_field_name("type"), None, source);
                    out.push((text(&n, source), ty));
                }
            }
        }
        _ => {}
    }
}

/// Declarators of a C# `variable_declaration`.
fn csharp_declarators(decl: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    let ty_node = decl.child_by_field_name("type");
    for d in named_children(decl) {
        if d.kind() != "variable_declarator" {
            continue;
        }
        match d.child_by_field_name("name") {
            Some(n) => out.push((text(&n, source), csharp_type(ty_node, Some(d), source))),
            None => {
                // `var (a, b) = t;`
                for c in named_children(&d) {
                    if c.kind() == "tuple_pattern" {
                        collect_identifiers(&c, source, out);
                    }
                }
            }
        }
    }
}

fn collect_identifiers(node: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    if node.kind() == "identifier" {
        out.push((text(node, source), None));
        return;
    }
    for c in named_children(node) {
        collect_identifiers(&c, source, out);
    }
}

/// Subtrees that never leak bindings to the following code.
fn is_closed_scope(lang: Lang, kind: &str) -> bool {
    match lang {
        Lang::Java => matches!(
            kind,
            "block" | "lambda_expression" | "class_body" | "switch_block" | "class_declaration"
        ),
        Lang::CSharp => matches!(
            kind,
            "block"
                | "lambda_expression"
                | "anonymous_method_expression"
                | "local_function_statement"
                | "switch_body"
        ),
    }
}

/// Binders introduced by one pattern-like node.
fn pattern_binder(lang: Lang, node: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    match (lang, node.kind()) {
        (Lang::Java, "instanceof_expression") => {
            if let Some(n) = node.child_by_field_name("name") {
                let ty = java_type(node.child_by_field_name("right"), None, source);
                out.push((text(&n, source), ty));
            }
        }
        (Lang::Java, "type_pattern" | "record_pattern_component") => {
            let kids = named_children(node);
            let ty = kids.first().and_then(|t| java_type(Some(*t), None, source));
            if let Some(n) = kids.iter().rev().find(|c| c.kind() == "identifier") {
                out.push((text(n, source), if kids.len() == 2 { ty } else { None }));
            }
        }
        (Lang::CSharp, "declaration_expression" | "declaration_pattern" | "recursive_pattern") => {
            if let Some(n) = node.child_by_field_name("name") {
                let ty = csharp_type(node.child_by_field_name("type"), None, source);
                out.push((text(&n, source), ty));
            }
        }
        (
            Lang::CSharp,
            "var_pattern"
            | "tuple_pattern"
            | "parenthesized_variable_designation"
            | "from_clause"
            | "let_clause"
            | "join_clause"
            | "join_into_clause"
            | "query_continuation",
        ) => {
            for c in named_children(node) {
                if c.kind() == "identifier" {
                    out.push((text(&c, source), None));
                }
            }
        }
        _ => {}
    }
}

/// Pattern / expression variables anywhere in `node` (outside closed
/// scopes). These may or may not be in scope at a later call, so they only
/// ever veto a type.
fn pattern_binders(lang: Lang, node: &Node, source: &[u8], out: &mut Vec<(String, Ty)>) {
    // Java patterns only follow `instanceof` or `case`.
    if lang == Lang::Java
        && !mentions(node, source, "instanceof")
        && !mentions(node, source, "case")
    {
        return;
    }
    pattern_binder(lang, node, source, out);
    let mut cursor = node.walk();
    if !cursor.goto_first_child() {
        return;
    }
    loop {
        let n = cursor.node();
        if n.is_named() && !is_closed_scope(lang, n.kind()) {
            pattern_binder(lang, &n, source, out);
            if cursor.goto_first_child() {
                continue;
            }
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() || cursor.node().id() == node.id() {
                return;
            }
        }
    }
}

// ── Scope indexes ──

fn with_index<R>(
    node: &Node,
    source: &[u8],
    build: impl FnOnce() -> ScopeIndex,
    use_index: impl FnOnce(&ScopeIndex) -> R,
) -> R {
    let key = (
        source.as_ptr() as usize,
        node.start_byte(),
        node.end_byte(),
        node.kind_id(),
    );
    SCOPES.with(|cell| {
        if let Some(idx) = cell.borrow().get(&key) {
            return use_index(idx);
        }
        let idx = build();
        let r = use_index(&idx);
        cell.borrow_mut().insert(key, idx);
        r
    })
}

fn add(idx: &mut ScopeIndex, pos: usize, definite: bool, binds: Vec<(String, Ty)>) {
    for (name, ty) in binds {
        idx.names
            .entry(name)
            .or_default()
            .push(Entry { pos, definite, ty });
    }
}

/// Statements of a block-like scope; switch blocks flatten their groups.
fn block_statements<'a>(lang: Lang, block: &Node<'a>) -> Vec<Node<'a>> {
    let group = match lang {
        Lang::Java => "switch_block_statement_group",
        Lang::CSharp => "switch_section",
    };
    let mut out = Vec::new();
    for c in named_children(block) {
        if c.kind() == group {
            out.extend(named_children(&c));
        } else {
            out.push(c);
        }
    }
    out
}

fn build_block(lang: Lang, block: &Node, source: &[u8]) -> ScopeIndex {
    let mut idx = ScopeIndex::default();
    for stmt in block_statements(lang, block) {
        let pos = stmt.start_byte();
        let mut defs = Vec::new();
        match (lang, stmt.kind()) {
            (Lang::Java, "local_variable_declaration") => {
                java_declarators(&stmt, source, &mut defs)
            }
            (Lang::CSharp, "local_declaration_statement") => {
                for c in named_children(&stmt) {
                    if c.kind() == "variable_declaration" {
                        csharp_declarators(&c, source, &mut defs);
                    }
                }
            }
            _ => {}
        }
        add(&mut idx, pos, true, defs);
        if !is_closed_scope(lang, stmt.kind()) {
            let mut maybe = Vec::new();
            pattern_binders(lang, &stmt, source, &mut maybe);
            add(&mut idx, pos, false, maybe);
        }
    }
    idx
}

/// Look `name` up among the statements before `before` in a block scope.
/// `later_maybe`: later declarations may also be in scope (they only veto).
fn block_lookup(
    lang: Lang,
    block: &Node,
    source: &[u8],
    name: &str,
    before: usize,
    later_maybe: bool,
    maybe: &mut Vec<Ty>,
) -> Option<Ty> {
    with_index(
        block,
        source,
        || build_block(lang, block, source),
        |idx| {
            let entries = idx.names.get(name)?;
            let mut best: Option<&Entry> = None;
            for e in entries {
                if e.pos >= before {
                    // A local function may use a local declared after it.
                    if later_maybe {
                        maybe.push(e.ty.clone());
                    }
                    continue;
                }
                if e.definite {
                    if best.map_or(true, |b| e.pos > b.pos) {
                        best = Some(e);
                    }
                } else {
                    maybe.push(e.ty.clone());
                }
            }
            best.map(|b| b.ty.clone())
        },
    )
}

fn java_body_owner<'a>(body: &Node<'a>) -> Option<Node<'a>> {
    body.parent()
}

fn build_java_type_body(body: &Node, source: &[u8]) -> ScopeIndex {
    let mut idx = ScopeIndex::default();
    let mut member_lists = vec![*body];
    if body.kind() == "enum_body" {
        for c in named_children(body) {
            match c.kind() {
                "enum_constant" => {
                    if let Some(n) = c.child_by_field_name("name") {
                        add(&mut idx, 0, true, vec![(text(&n, source), None)]);
                    }
                }
                "enum_body_declarations" => member_lists.push(c),
                _ => {}
            }
        }
    }
    for list in member_lists {
        for m in named_children(&list) {
            if m.kind() == "field_declaration" || m.kind() == "constant_declaration" {
                let mut defs = Vec::new();
                java_declarators(&m, source, &mut defs);
                add(&mut idx, 0, true, defs);
            }
        }
    }
    if let Some(owner) = java_body_owner(body) {
        if owner.kind() == "record_declaration" {
            if let Some(params) = owner.child_by_field_name("parameters") {
                let mut defs = Vec::new();
                java_params(&params, source, &mut defs);
                add(&mut idx, 0, true, defs);
            }
        }
    }
    idx
}

fn build_csharp_type_body(body: &Node, source: &[u8]) -> ScopeIndex {
    let mut idx = ScopeIndex::default();
    for m in named_children(body) {
        let mut defs = Vec::new();
        match m.kind() {
            "field_declaration" | "event_field_declaration" => {
                for c in named_children(&m) {
                    if c.kind() == "variable_declaration" {
                        csharp_declarators(&c, source, &mut defs);
                    }
                }
            }
            "property_declaration" => {
                if let Some(n) = m.child_by_field_name("name") {
                    defs.push((
                        text(&n, source),
                        csharp_type(m.child_by_field_name("type"), None, source),
                    ));
                }
            }
            _ => {
                if let Some(n) = m.child_by_field_name("name") {
                    idx.others.insert(text(&n, source), ());
                }
            }
        }
        add(&mut idx, 0, true, defs);
    }
    if let Some(owner) = body.parent() {
        for c in named_children(&owner) {
            if c.kind() == "parameter_list" {
                let mut defs = Vec::new();
                csharp_params(&c, source, &mut defs);
                for (n, t) in defs {
                    idx.params.entry(n).or_default().push(t);
                }
            }
        }
    }
    idx
}

/// One agreed type out of several bindings, or `None`.
fn agree(types: &[Ty]) -> Ty {
    let first = types.first()?.clone()?;
    if types.iter().all(|t| t.as_deref() == Some(first.as_str())) {
        Some(first)
    } else {
        None
    }
}

/// Look `name` up in a type body. `Some(ty)` stops the walk; `None`
/// continues outward (only for a type that can inherit nothing).
fn type_body_lookup(
    lang: Lang,
    body: &Node,
    source: &[u8],
    name: &str,
    this_only: bool,
) -> Option<Ty> {
    let owner = body.parent()?;
    let (types, other) = match lang {
        Lang::Java => with_index(
            body,
            source,
            || build_java_type_body(body, source),
            |idx| {
                let types: Vec<Ty> = idx
                    .names
                    .get(name)
                    .map(|v| v.iter().map(|e| e.ty.clone()).collect())
                    .unwrap_or_default();
                (types, false)
            },
        ),
        Lang::CSharp => with_index(
            body,
            source,
            || build_csharp_type_body(body, source),
            |idx| {
                let mut types: Vec<Ty> = idx
                    .names
                    .get(name)
                    .map(|v| v.iter().map(|e| e.ty.clone()).collect())
                    .unwrap_or_default();
                // `this.x` reaches record parameters (properties), never a class's
                // primary constructor parameters.
                if !this_only || owner.kind() == "record_declaration" {
                    if let Some(p) = idx.params.get(name) {
                        types.extend(p.iter().cloned());
                    }
                }
                (types, idx.others.contains_key(name))
            },
        ),
    };
    if other {
        return Some(None);
    }
    if !types.is_empty() {
        return Some(agree(&types));
    }
    if this_only {
        return Some(None);
    }
    let inherits = match lang {
        Lang::Java => {
            matches!(owner.kind(), "object_creation_expression" | "enum_constant")
                || named_children(&owner).iter().any(|c| {
                    matches!(
                        c.kind(),
                        "superclass" | "super_interfaces" | "extends_interfaces"
                    )
                })
        }
        Lang::CSharp => {
            owner.kind() == "interface_declaration"
                || named_children(&owner).iter().any(|c| {
                    c.kind() == "base_list"
                        || (c.kind() == "modifier" && text(c, source) == "partial")
                })
        }
    };
    if inherits {
        Some(None)
    } else {
        None
    }
}

// ── Walk ──

/// Declarations that can introduce type parameters.
fn declares_type_params(lang: Lang, kind: &str) -> bool {
    match lang {
        Lang::Java => matches!(
            kind,
            "class_declaration"
                | "interface_declaration"
                | "record_declaration"
                | "method_declaration"
                | "constructor_declaration"
        ),
        Lang::CSharp => matches!(
            kind,
            "class_declaration"
                | "struct_declaration"
                | "interface_declaration"
                | "record_declaration"
                | "record_struct_declaration"
                | "method_declaration"
                | "local_function_statement"
                | "delegate_declaration"
        ),
    }
}

fn type_params(lang: Lang, node: &Node, source: &[u8], out: &mut Vec<String>) {
    if !declares_type_params(lang, node.kind()) {
        return;
    }
    let list = match lang {
        Lang::Java => "type_parameters",
        Lang::CSharp => "type_parameter_list",
    };
    for c in named_children(node) {
        if c.kind() != list {
            continue;
        }
        for p in named_children(&c) {
            let ident = if p.kind() == "type_parameter" {
                named_children(&p)
                    .into_iter()
                    .find(|x| x.kind() == "type_identifier" || x.kind() == "identifier")
                    .map(|x| text(&x, source))
                    .or_else(|| p.child_by_field_name("name").map(|x| text(&x, source)))
            } else {
                None
            };
            if let Some(t) = ident {
                out.push(t);
            }
        }
    }
}

fn bound_in(binds: Vec<(String, Ty)>, name: &str) -> Option<Ty> {
    let hits: Vec<Ty> = binds
        .into_iter()
        .filter(|(n, _)| n == name)
        .map(|(_, t)| t)
        .collect();
    if hits.is_empty() {
        None
    } else {
        Some(agree(&hits))
    }
}

/// One step outward from `child` to `parent`. `Some(ty)` stops the walk.
fn java_step(
    parent: &Node,
    child: &Node,
    source: &[u8],
    name: &str,
    this_only: bool,
    maybe: &mut Vec<Ty>,
) -> Option<Ty> {
    let kind = parent.kind();
    match kind {
        "class_body" | "interface_body" | "annotation_type_body" | "enum_body" => {
            return type_body_lookup(Lang::Java, parent, source, name, this_only);
        }
        _ => {}
    }
    if this_only {
        return None;
    }
    let mut binds = Vec::new();
    match kind {
        "enum_body_declarations" => return None,
        "block" | "constructor_body" | "switch_block_statement_group" | "switch_block" => {
            return block_lookup(
                Lang::Java,
                parent,
                source,
                name,
                child.start_byte(),
                false,
                maybe,
            );
        }
        "lambda_expression" | "method_declaration" | "constructor_declaration" => {
            if let Some(p) = parent.child_by_field_name("parameters") {
                if p.id() != child.id() {
                    java_params(&p, source, &mut binds);
                }
            }
        }
        "compact_constructor_declaration" | "program" => return None,
        "for_statement" => {
            let mut cursor = parent.walk();
            for init in parent.children_by_field_name("init", &mut cursor) {
                if init.kind() == "local_variable_declaration" {
                    java_declarators(&init, source, &mut binds);
                }
            }
        }
        "enhanced_for_statement" => {
            if parent.child_by_field_name("body").map(|b| b.id()) == Some(child.id()) {
                if let Some(n) = parent.child_by_field_name("name") {
                    let ty = if parent.child_by_field_name("dimensions").is_some() {
                        None
                    } else {
                        java_type(parent.child_by_field_name("type"), None, source)
                    };
                    binds.push((text(&n, source), ty));
                }
            }
        }
        "try_with_resources_statement" => {
            // Resources are in scope in the try block only, not in catch/finally.
            let in_try = !matches!(child.kind(), "catch_clause" | "finally_clause");
            if let Some(spec) = parent.child_by_field_name("resources").filter(|_| in_try) {
                for r in named_children(&spec) {
                    if let Some(n) = r.child_by_field_name("name") {
                        binds.push((
                            text(&n, source),
                            java_type(r.child_by_field_name("type"), Some(r), source),
                        ));
                    }
                }
            }
        }
        "catch_clause" => {
            for c in named_children(parent) {
                if c.kind() != "catch_formal_parameter" {
                    continue;
                }
                if let Some(n) = c.child_by_field_name("name") {
                    let ty = named_children(&c)
                        .into_iter()
                        .find(|x| x.kind() == "catch_type")
                        .and_then(|ct| {
                            let kids = named_children(&ct);
                            if kids.len() == 1 {
                                java_type(Some(kids[0]), None, source)
                            } else {
                                None
                            }
                        });
                    binds.push((text(&n, source), ty));
                }
            }
        }
        "class_declaration"
        | "interface_declaration"
        | "enum_declaration"
        | "record_declaration"
        | "annotation_type_declaration"
        | "object_creation_expression"
        | "enum_constant" => {
            return None;
        }
        _ => {
            scan_preceding(Lang::Java, parent, child, source, name, maybe);
            return None;
        }
    }
    scan_preceding(Lang::Java, parent, child, source, name, maybe);
    bound_in(binds, name)
}

fn csharp_step(
    parent: &Node,
    child: &Node,
    source: &[u8],
    name: &str,
    this_only: bool,
    later_maybe: bool,
    maybe: &mut Vec<Ty>,
) -> Option<Ty> {
    let kind = parent.kind();
    match kind {
        "declaration_list" => {
            let owner = parent.parent()?;
            if owner.kind() == "namespace_declaration" {
                return Some(None);
            }
            return type_body_lookup(Lang::CSharp, parent, source, name, this_only);
        }
        "enum_member_declaration_list"
        | "compilation_unit"
        | "file_scoped_namespace_declaration"
        | "namespace_declaration" => return Some(None),
        _ => {}
    }
    if this_only {
        return None;
    }
    let mut binds = Vec::new();
    match kind {
        "block" | "switch_section" | "switch_body" => {
            return block_lookup(
                Lang::CSharp,
                parent,
                source,
                name,
                child.start_byte(),
                later_maybe,
                maybe,
            );
        }
        "lambda_expression"
        | "anonymous_method_expression"
        | "method_declaration"
        | "constructor_declaration"
        | "local_function_statement"
        | "operator_declaration"
        | "conversion_operator_declaration"
        | "indexer_declaration"
        | "destructor_declaration" => {
            for c in named_children(parent) {
                if c.id() == child.id() {
                    continue;
                }
                if matches!(
                    c.kind(),
                    "parameter_list" | "bracketed_parameter_list" | "implicit_parameter"
                ) {
                    csharp_params(&c, source, &mut binds);
                }
            }
        }
        "accessor_declaration" => {
            if name == "value" {
                return Some(None);
            }
            return None;
        }
        "for_statement" | "using_statement" | "fixed_statement" => {
            for c in named_children(parent) {
                if c.kind() == "variable_declaration" && c.id() != child.id() {
                    csharp_declarators(&c, source, &mut binds);
                }
            }
        }
        "foreach_statement" => {
            if parent.child_by_field_name("body").map(|b| b.id()) == Some(child.id()) {
                if let Some(left) = parent.child_by_field_name("left") {
                    if left.kind() == "identifier" {
                        binds.push((
                            text(&left, source),
                            csharp_type(parent.child_by_field_name("type"), None, source),
                        ));
                    } else {
                        collect_identifiers(&left, source, &mut binds);
                    }
                }
            }
        }
        "catch_clause" => {
            for c in named_children(parent) {
                if c.kind() != "catch_declaration" {
                    continue;
                }
                if let Some(n) = c.child_by_field_name("name") {
                    binds.push((
                        text(&n, source),
                        csharp_type(c.child_by_field_name("type"), None, source),
                    ));
                }
            }
        }
        "class_declaration"
        | "struct_declaration"
        | "interface_declaration"
        | "record_declaration"
        | "record_struct_declaration" => return None,
        _ => {
            scan_preceding(Lang::CSharp, parent, child, source, name, maybe);
            return None;
        }
    }
    scan_preceding(Lang::CSharp, parent, child, source, name, maybe);
    bound_in(binds, name)
}

fn build_siblings(lang: Lang, parent: &Node, source: &[u8]) -> ScopeIndex {
    let mut idx = ScopeIndex::default();
    for sib in named_children(parent) {
        if is_closed_scope(lang, sib.kind()) {
            continue;
        }
        let mut found = Vec::new();
        pattern_binders(lang, &sib, source, &mut found);
        add(&mut idx, sib.start_byte(), false, found);
    }
    idx
}

/// Pattern binders in the siblings before `child` (conditions, earlier
/// operands and arguments). Wide parents are indexed once.
fn scan_preceding(
    lang: Lang,
    parent: &Node,
    child: &Node,
    source: &[u8],
    name: &str,
    maybe: &mut Vec<Ty>,
) {
    let before = child.start_byte();
    if parent.named_child_count() > 16 {
        with_index(
            parent,
            source,
            || build_siblings(lang, parent, source),
            |idx| {
                for e in idx.names.get(name).into_iter().flatten() {
                    if e.pos < before {
                        maybe.push(e.ty.clone());
                    }
                }
            },
        );
        return;
    }
    for sib in named_children(parent) {
        if sib.start_byte() >= before {
            break;
        }
        if is_closed_scope(lang, sib.kind()) || !mentions(&sib, source, name) {
            continue;
        }
        let mut found = Vec::new();
        pattern_binders(lang, &sib, source, &mut found);
        for (n, t) in found {
            if n == name {
                maybe.push(t);
            }
        }
    }
}

/// Declared type of the receiver `name` at `call`, or `None`.
fn receiver_type(lang: Lang, call: &Node, source: &[u8], name: &str, this_only: bool) -> Ty {
    let mut params: Vec<String> = Vec::new();
    let mut maybe: Vec<Ty> = Vec::new();
    let mut found: Option<Ty> = None;
    let mut in_local_fn = false;
    let mut child = *call;
    while let Some(parent) = child.parent() {
        type_params(lang, &parent, source, &mut params);
        if found.is_none() {
            found = match lang {
                Lang::Java => java_step(&parent, &child, source, name, this_only, &mut maybe),
                Lang::CSharp => csharp_step(
                    &parent,
                    &child,
                    source,
                    name,
                    this_only,
                    in_local_fn,
                    &mut maybe,
                ),
            };
        }
        if parent.kind() == "local_function_statement" {
            in_local_fn = true;
        }
        child = parent;
    }
    let ty = found??;
    let head = ty
        .trim_start_matches("global::")
        .split('.')
        .next()
        .unwrap_or("");
    if params.iter().any(|p| p == head) {
        return None;
    }
    if maybe.iter().any(|m| m.as_deref() != Some(ty.as_str())) {
        return None;
    }
    Some(ty)
}

/// `recv.m` / `this.recv.m` → `Type.m` when the receiver type is certain.
pub fn typed_receiver_call(
    lang: Lang,
    call: &Node,
    source: &[u8],
    normalized: &str,
) -> Option<String> {
    let parts: Vec<&str> = normalized.split('.').collect();
    let (recv, member, this_only) = match parts.as_slice() {
        [r, m] => (*r, *m, false),
        ["this", r, m] => (*r, *m, true),
        _ => return None,
    };
    if matches!(recv, "this" | "super" | "base") || !is_ident(recv) || !is_ident(member) {
        return None;
    }
    if !may_be_declared(source, recv) {
        return None;
    }
    let ty = receiver_type(lang, call, source, recv, this_only)?;
    Some(format!("{}.{}", ty, member))
}
