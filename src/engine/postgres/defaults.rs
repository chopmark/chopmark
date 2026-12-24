// Which defaults may run in the preview of an insert, and which sequences may feed
// one (design section 23, amendments A1 to A3). Pure logic over what catalog.rs
// read: the column's effective default, its stored expression tree, the sequences
// it depends on and the functions it calls. Nothing here talks to the database.
//
// A default runs only in a preview, and only for a column the agent left out. It
// may run when, as a whole expression, it is
//   - built in and IMMUTABLE throughout (constants, casts, operators, arrays), or
//   - exactly one of now(), transaction_timestamp(), statement_timestamp(),
//     clock_timestamp(), gen_random_uuid(), uuidv4(), uuidv7() with no arguments,
//     matched by identity in pg_catalog (OID below 16384) and by name and argument
//     count, or one of the SQL keywords CURRENT_DATE, CURRENT_TIME,
//     CURRENT_TIMESTAMP, LOCALTIME, LOCALTIMESTAMP (with or without a precision),
//     matched by their parse node; or
//   - an identity column, or exactly nextval of a constant sequence reference, the
//     sequence being owned by the column (a serial), under the sequence rule.
// A sequence may feed a preview only when it is the column's identity sequence, or
// is owned by the column and the default is exactly nextval of it; no other default
// in the database depends on it; it does not CYCLE; and its type is integer or bigint.
// Anything else: the agent must give the column, or the insert is refused. A column
// whose default takes numbers from a sequence, in any form, is never given by the
// agent: a chosen number could collide with a later one. Only an undo of a delete
// gives it, from the deleted row.

use crate::catalog::{CalledFunction, ColumnInfo, SequenceInfo};

/// A node of Postgres's stored expression text (nodeToString), read loosely: only
/// what is needed to see its shape.
#[derive(Clone, Debug, PartialEq)]
pub enum Node {
    Atom(String),
    List(Vec<Node>),
    Bytes,
    Struct { name: String, fields: Vec<(String, Vec<Node>)> },
}

impl Node {
    pub fn name(&self) -> Option<&str> {
        match self {
            Node::Struct { name, .. } => Some(name),
            _ => None,
        }
    }

    /// The first value of a field.
    pub fn field(&self, field: &str) -> Option<&Node> {
        match self {
            Node::Struct { fields, .. } => fields.iter().find(|(f, _)| f == field).and_then(|(_, v)| v.first()),
            _ => None,
        }
    }

    pub fn atom(&self, field: &str) -> Option<&str> {
        match self.field(field)? {
            Node::Atom(a) => Some(a),
            _ => None,
        }
    }

    /// The nodes of a list field (`:args (...)`); `<>` is an empty list.
    pub fn list(&self, field: &str) -> Vec<&Node> {
        match self.field(field) {
            Some(Node::List(items)) => items.iter().collect(),
            _ => Vec::new(),
        }
    }

    /// Every type OID the tree names, in the fields whose names hold "type" (not
    /// "typmod"), as the catalog queries read them (design section 23.17, T1).
    pub fn type_oids(&self, out: &mut Vec<String>) {
        match self {
            Node::Struct { fields, .. } => {
                for (field, values) in fields {
                    if field.contains("type") && !field.contains("typmod")
                        && let [Node::Atom(a)] = &values[..]
                        && a.bytes().all(|b| b.is_ascii_digit())
                        && !out.contains(a)
                    {
                        out.push(a.clone());
                    }
                    for v in values {
                        v.type_oids(out);
                    }
                }
            }
            Node::List(items) => items.iter().for_each(|i| i.type_oids(out)),
            _ => {}
        }
    }

    /// Every node name in the tree, this one included.
    pub fn names(&self, out: &mut Vec<String>) {
        match self {
            Node::Struct { name, fields } => {
                out.push(name.clone());
                for (_, values) in fields {
                    for v in values {
                        v.names(out);
                    }
                }
            }
            Node::List(items) => items.iter().for_each(|i| i.names(out)),
            _ => {}
        }
    }
}

fn tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
        } else if "{}()[]".contains(c) {
            out.push(c.to_string());
            chars.next();
        } else {
            let mut word = String::new();
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() || "{}()[]".contains(c) {
                    break;
                }
                chars.next();
                if c == '\\' {
                    if let Some(next) = chars.next() {
                        word.push(next);
                    }
                } else {
                    word.push(c);
                }
            }
            out.push(word);
        }
    }
    out
}

/// Reads a stored expression tree. None when the text is not one Chopmark can read.
pub fn parse_tree(text: &str) -> Option<Node> {
    let tokens = tokens(text);
    let mut at = 0;
    let node = value(&tokens, &mut at)?;
    (at == tokens.len()).then_some(node)
}

fn value(tokens: &[String], at: &mut usize) -> Option<Node> {
    let token = tokens.get(*at)?.as_str();
    *at += 1;
    match token {
        "{" => {
            let name = tokens.get(*at)?.clone();
            *at += 1;
            let mut fields: Vec<(String, Vec<Node>)> = Vec::new();
            loop {
                match tokens.get(*at)?.as_str() {
                    "}" => {
                        *at += 1;
                        return Some(Node::Struct { name, fields });
                    }
                    f if f.starts_with(':') => {
                        fields.push((f[1..].to_string(), Vec::new()));
                        *at += 1;
                    }
                    _ => {
                        let v = value(tokens, at)?;
                        fields.last_mut()?.1.push(v);
                    }
                }
            }
        }
        "(" => {
            let mut items = Vec::new();
            loop {
                if tokens.get(*at)? == ")" {
                    *at += 1;
                    return Some(Node::List(items));
                }
                items.push(value(tokens, at)?);
            }
        }
        "[" => {
            while tokens.get(*at)? != "]" {
                *at += 1;
            }
            *at += 1;
            Some(Node::Bytes)
        }
        "}" | ")" | "]" => None,
        "<>" => Some(Node::List(Vec::new())),
        atom => Some(Node::Atom(atom.to_string())),
    }
}

/// OIDs of built-in types, as Postgres fixes them.
const REGCLASS: &str = "2205";
const INT4: &str = "23";
const INT8: &str = "20";
/// date, time, timetz, timestamp, timestamptz: the types the SQL time keywords return.
const TIME_TYPES: [&str; 5] = ["1082", "1083", "1266", "1114", "1184"];

/// The functions that may run alone as a default, with no arguments (A2).
const LISTED: [&str; 7] = ["now", "transaction_timestamp", "statement_timestamp", "clock_timestamp", "gen_random_uuid", "uuidv4", "uuidv7"];

/// What fills a column that an insert leaves out, as the review shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filled {
    /// No default: the column is null.
    Null,
    /// A default that is built in and immutable throughout: the same value every time.
    Constant,
    /// One of the time functions or keywords: the time when the change was proposed.
    Time,
    /// A random uuid made when the change was proposed.
    Uuid,
    /// A number from the column's own sequence, taken when the change was proposed.
    Sequence,
    /// A generated column, computed from the row.
    Generated,
}

impl Filled {
    pub fn as_str(self) -> &'static str {
        match self {
            Filled::Null => "null",
            Filled::Constant => "default",
            Filled::Time => "time",
            Filled::Uuid => "uuid",
            Filled::Sequence => "sequence",
            Filled::Generated => "generated",
        }
    }
}

/// The judgement of one column for an insert.
#[derive(Clone, Debug, PartialEq)]
pub struct Judged {
    /// Left out by the agent, the column is filled so; or Err(why the default may not
    /// run in a preview), and the agent must give the column.
    pub when_left_out: Result<Filled, String>,
    /// Err(why) when the agent may not give the column: it takes numbers from a sequence.
    pub agent_may_give: Result<(), String>,
    /// The sequence the column takes numbers from, when it is exactly an identity column
    /// or nextval of one sequence that does not cycle: before such a column is given a
    /// value (by an undo of a delete, or at apply), the sequence must stand at or past it.
    pub sequence: Option<SequenceInfo>,
    /// Err(why) when no value can be inserted in this column safely by an undo either.
    pub undo_may_give: Result<(), String>,
    /// The default is provably null: none, or a constant null.
    pub proven_null: bool,
}

fn sequence_name(seq: &SequenceInfo) -> String {
    format!("{}.{}", crate::sql::quote_shown(&seq.schema), crate::sql::quote_shown(&seq.name))
}

/// Why a sequence may not feed a preview, or None when it may (A3). `own_exact` says the
/// column is its identity column, or owns it and its default is exactly nextval of it.
fn sequence_refusal(seq: &SequenceInfo, own_exact: bool) -> Option<String> {
    let name = sequence_name(seq);
    if !own_exact {
        return Some(format!(
            "its default takes numbers from the sequence {name}, which is not the column's own identity sequence or a sequence it owns and calls exactly with nextval"
        ));
    }
    if seq.other_defaults > 0 {
        return Some(format!(
            "its sequence {name} is used by another default in the database, so its numbers, and where it stands, tell about rows Chopmark was not given"
        ));
    }
    if seq.cycle {
        return Some(format!("its sequence {name} can CYCLE, so a number it hands out can come round again"));
    }
    if seq.type_oid != INT4 && seq.type_oid != INT8 {
        return Some(format!("its sequence {name} is not of type integer or bigint"));
    }
    None
}

fn call<'a>(column: &'a ColumnInfo, node: &Node, field: &str) -> Option<&'a CalledFunction> {
    let oid = node.atom(field)?;
    column.default.calls.iter().find(|c| c.oid == oid)
}

/// Strips no-op relabelling (and a domain coercion to the column's own type, whose
/// checks run on the column anyway).
fn unwrap<'a>(column: &ColumnInfo, mut node: &'a Node) -> &'a Node {
    loop {
        match node.name() {
            Some("RELABELTYPE") => match node.field("arg") {
                Some(inner) => node = inner,
                None => return node,
            },
            Some("COERCETODOMAIN") if node.atom("resulttype") == Some(column.type_oid.as_str()) => match node.field("arg") {
                Some(inner) => node = inner,
                None => return node,
            },
            _ => return node,
        }
    }
}

/// nextval(<a constant regclass>), possibly inside the implicit cast Postgres adds to
/// fit the column's type (int4(int8) for a serial).
fn is_exact_nextval(column: &ColumnInfo, tree: &Node) -> bool {
    let mut node = unwrap(column, tree);
    if node.name() == Some("FUNCEXPR")
        && node.atom("funcformat") == Some("2")
        && let Some(cast) = call(column, node, "funcid")
        && cast.built_in
        && cast.volatility == "i"
        && cast.name != "nextval"
        && let [inner] = node.list("args")[..]
    {
        node = inner;
    }
    let Some(f) = (node.name() == Some("FUNCEXPR")).then(|| call(column, node, "funcid")).flatten() else { return false };
    if !(f.built_in && f.name == "nextval" && f.arguments == 1) {
        return false;
    }
    matches!(node.list("args")[..], [arg] if arg.name() == Some("CONST") && arg.atom("consttype") == Some(REGCLASS) && arg.atom("constisnull") == Some("false"))
}

/// One of the listed functions alone, or a time keyword alone (A2, second bullet); or a
/// time function or keyword inside at most three casts to a date or time type (design
/// section 23.15, R9): each a FUNCEXPR written as a cast (explicit or implicit), built in,
/// in pg_catalog, not volatile, returning a date or time type, with the inner expression
/// as its first argument and only built-in constants after it (a precision). Chopmark
/// fixes the session's time zone, and apply stores the reviewed text, so such a cast
/// cannot change what is stored. The uuid functions are allowed only alone.
fn listed(column: &ColumnInfo, tree: &Node) -> Option<Filled> {
    let mut node = unwrap(column, tree);
    for depth in 0..=3 {
        match alone(column, node) {
            Some(Filled::Time) => return Some(Filled::Time),
            Some(other) if depth == 0 => return Some(other),
            _ => {}
        }
        if depth == 3 {
            return None;
        }
        let f = (node.name() == Some("FUNCEXPR")).then(|| call(column, node, "funcid")).flatten()?;
        let is_cast = matches!(node.atom("funcformat"), Some("1") | Some("2"));
        let ok = is_cast && f.built_in && f.schema == "pg_catalog" && f.volatility != "v" && TIME_TYPES.contains(&node.atom("funcresulttype")?);
        let args = node.list("args");
        let (first, rest) = args.split_first()?;
        let constants = rest.iter().all(|a| {
            a.name() == Some("CONST") && a.atom("consttype").and_then(|t| t.parse::<u32>().ok()).is_some_and(|t| t < 16384)
        });
        if !ok || !constants {
            return None;
        }
        node = unwrap(column, first);
    }
    None
}

/// Whether the column's time default gives a date or time without a time zone (date, time,
/// timestamp), so that the session's time zone, UTC in Chopmark's sessions, decides the
/// text stored (design section 23.16, S7).
pub fn time_without_zone(column: &ColumnInfo) -> bool {
    if judge(column).when_left_out != Ok(Filled::Time) {
        return false;
    }
    let Some(tree) = parse_tree(&column.default.tree) else { return false };
    let node = unwrap(column, &tree);
    let result = match node.name() {
        Some("FUNCEXPR") => node.atom("funcresulttype"),
        Some("SQLVALUEFUNCTION") => node.atom("type"),
        _ => None,
    };
    matches!(result, Some("1082") | Some("1083") | Some("1114"))
}

fn alone(column: &ColumnInfo, node: &Node) -> Option<Filled> {
    match node.name()? {
        "FUNCEXPR" => {
            let f = call(column, node, "funcid")?;
            let ok = f.built_in && f.schema == "pg_catalog" && f.arguments == 0 && node.list("args").is_empty() && LISTED.contains(&f.name.as_str());
            ok.then(|| if f.name.starts_with("uuid") || f.name == "gen_random_uuid" { Filled::Uuid } else { Filled::Time })
        }
        "SQLVALUEFUNCTION" => {
            let op: u32 = node.atom("op")?.parse().ok()?;
            let ty = node.atom("type")?;
            (op <= 8 && TIME_TYPES.contains(&ty)).then_some(Filled::Time)
        }
        _ => None,
    }
}

/// The nodes an expression that is immutable throughout may hold: none of them runs
/// code other than the functions named in it. JSONISPREDICATE is IS JSON, which only parses the
/// value of its argument (design section 31.6); every other SQL/JSON node is refused.
const PLAIN_NODES: [&str; 6] = ["CONST", "FUNCEXPR", "OPEXPR", "RELABELTYPE", "ARRAYEXPR", "JSONISPREDICATE"];

/// Built in and IMMUTABLE throughout (A2, first bullet), or why not.
fn immutable_throughout(column: &ColumnInfo, tree: &Node) -> Result<(), String> {
    let mut names = Vec::new();
    tree.names(&mut names);
    if let Some(odd) = names.iter().find(|n| !PLAIN_NODES.contains(&n.as_str()) && n.as_str() != "COERCETODOMAIN") {
        return Err(format!("its default holds an expression of a kind Chopmark does not run in a preview ({odd})"));
    }
    // A domain coercion is plain only to the column's own type, whose checks run anyway.
    if names.iter().any(|n| n == "COERCETODOMAIN") && !coerces_only_to(column, tree) {
        return Err("its default converts a value to another domain, whose checks Chopmark has not judged".into());
    }
    // Named in this order: a function not built in; one that is not immutable and not on
    // the list (the cast around now(), say); then a listed one that is not alone.
    let calls = &column.default.calls;
    if let Some(f) = calls.iter().find(|f| !f.built_in) {
        return Err(format!("its default calls {}, which is not built into Postgres", f.signature));
    }
    if let Some(f) = calls.iter().find(|f| f.name == "satisfies_hash_partition") {
        return Err(format!("its default calls {}, which runs the hash functions of the table it is given, and they can be a user's", f.signature));
    }
    let mutable = |f: &&CalledFunction| f.volatility != "i";
    if let Some(f) = calls.iter().filter(mutable).find(|f| !LISTED.contains(&f.name.as_str())).or_else(|| calls.iter().find(mutable)) {
        return Err(format!("its default calls {}, which is not immutable and is not one of the time or uuid functions Chopmark runs alone", f.signature));
    }
    Ok(())
}

fn coerces_only_to(column: &ColumnInfo, node: &Node) -> bool {
    match node {
        Node::Struct { name, fields } => {
            (name != "COERCETODOMAIN" || node.atom("resulttype") == Some(column.type_oid.as_str()))
                && fields.iter().all(|(_, vs)| vs.iter().all(|v| coerces_only_to(column, v)))
        }
        Node::List(items) => items.iter().all(|i| coerces_only_to(column, i)),
        _ => true,
    }
}

fn is_null_constant(column: &ColumnInfo, tree: &Node) -> bool {
    let node = unwrap(column, tree);
    node.name() == Some("CONST") && node.atom("constisnull") == Some("true")
}

/// Every type the default's tree names must be built in (OID below 16384) and not a
/// pseudo-type or record, or be one of the column's own types (design section 23.15, R1):
/// a built-in function over a value of another type (a range, an array, a row) can call
/// that type's own comparison, which can be a user's. Why not, or None.
fn type_refusal(column: &ColumnInfo) -> Option<String> {
    let bad = column.default.types.iter().find(|t| !t.own && (!t.built_in || t.pseudo))?;
    Some(if t_is_pseudo(bad) {
        format!("its default holds a value of the pseudo-type {}, whose operations Chopmark cannot judge", bad.name)
    } else {
        format!("its default holds a value of the type {}, which is not built into Postgres; a function over it can run that type's own code", bad.name)
    })
}

/// Why a default that computes over a type that is not built in may not run, or None
/// (design section 23.17, T1).
fn computed_over_own_type(column: &ColumnInfo, tree: &Node) -> Option<String> {
    let inner = unwrap(column, tree);
    if inner.name() == Some("CONST") {
        return None;
    }
    let mut named = Vec::new();
    inner.type_oids(&mut named);
    let not_built_in = |oid: &String| oid.parse::<u32>().map_or(true, |o| o >= 16384);
    let oid = named.iter().find(|o| not_built_in(o))?;
    let name = column.default.types.iter().find(|t| t.oid == *oid).map_or_else(|| format!("with OID {oid}"), |t| t.name.clone());
    Some(format!(
        "its default computes a value of the type {name}, which is not built into Postgres; only a constant of such a type runs in a preview (a function over it can reach that type's own code)"
    ))
}

/// Why a default that computes over a type an added operator family can serve may not run, or
/// None (design section 31.7). A single constant and the listed time and uuid functions compare
/// nothing, and are let through before this.
fn served_by_added_family(column: &ColumnInfo, tree: &Node) -> Option<String> {
    if unwrap(column, tree).name() == Some("CONST") {
        return None;
    }
    let t = column.default.types.iter().find(|t| !t.class.is_empty())?;
    Some(format!(
        "its default computes a value of the type {}, which Postgres can compare, itself or a part of it, with the operator family {}, which is not built into Postgres or has a member that is not; a function over it can run that family's code",
        t.name, t.class
    ))
}

fn t_is_pseudo(t: &crate::catalog::TypeInTree) -> bool {
    t.built_in && t.pseudo
}

/// Judges one column for an insert (A1 to A3).
pub fn judge(column: &ColumnInfo) -> Judged {
    let d = &column.default;
    let mut out = Judged { when_left_out: Ok(Filled::Null), agent_may_give: Ok(()), sequence: None, undo_may_give: Ok(()), proven_null: false };
    if column.generated {
        out.when_left_out = Ok(Filled::Generated);
        return out;
    }
    let takes_numbers = |why: String| format!("it takes numbers from a sequence ({why}); a number chosen by hand could collide with a later one");
    if d.source == "identity" || !d.sequences.is_empty() || d.calls.iter().any(|f| f.built_in && ["nextval", "setval", "currval"].contains(&f.name.as_str())) {
        // A sequence-backed column: never given by the agent.
        let seq = d.sequences.first().cloned();
        let tree = parse_tree(&d.tree);
        let exact = d.source == "identity" || (d.source == "column" && d.sequences.len() == 1 && tree.as_ref().is_some_and(|t| is_exact_nextval(column, t)));
        let own = match &seq {
            Some(s) if d.source == "identity" => s.owned_by_column == "i",
            Some(s) => exact && s.owned_by_column == "a",
            None => false,
        };
        let label = match &seq {
            Some(s) if d.source == "identity" => format!("it is an identity column, with the sequence {}", sequence_name(s)),
            Some(s) => format!("its default calls nextval of {}", sequence_name(s)),
            None => "its default calls a sequence function Chopmark cannot tie to one sequence".to_string(),
        };
        out.agent_may_give = Err(takes_numbers(label));
        out.when_left_out = match &seq {
            None => Err("its default calls a sequence function with no sequence Chopmark can name".into()),
            Some(s) if d.sequences.len() > 1 => Err(format!("its default depends on more than one sequence ({} and more)", sequence_name(s))),
            Some(s) => match sequence_refusal(s, own) {
                Some(why) => Err(why),
                None => Ok(Filled::Sequence),
            },
        };
        // Where the sequence stands is read only for a sequence that passes the same rule as a
        // preview (design section 23.15, R2): otherwise its position would tell about rows
        // Chopmark was not given. Init grants nothing on any other.
        match &seq {
            Some(s) if exact && d.sequences.len() == 1 && !s.increment.is_empty() => match sequence_refusal(s, own) {
                None => out.sequence = Some(s.clone()),
                Some(why) => out.undo_may_give = Err(why),
            },
            Some(s) if s.cycle => {
                out.undo_may_give =
                    Err(format!("its sequence {} can CYCLE, so Chopmark cannot tell whether it will hand out the same number again", sequence_name(s)))
            }
            _ => out.undo_may_give = Err("its default takes numbers from a sequence in a form Chopmark cannot compare a value with".into()),
        }
        // A number Chopmark did not draw itself (an undo of a delete gives one back) is
        // trusted only with a sequence that caches one number: pg_sequence_last_value counts
        // the numbers another session holds in its cache and has not handed out yet
        // (design section 23.15, R3).
        if let Some(s) = &out.sequence
            && s.cache != "1"
        {
            out.undo_may_give = Err(format!(
                "its sequence {} caches {} numbers at a time in each session, so a number another session holds and has not used yet can be this one; Chopmark gives a number back only to a sequence that caches 1",
                sequence_name(s),
                if s.cache.is_empty() { "an unknown count of" } else { &s.cache }
            ));
        }
        return out;
    }
    if d.source.is_empty() {
        out.proven_null = true;
        return out;
    }
    if d.text_only {
        out.when_left_out = Err("its type's default is kept only as text, which Chopmark does not judge".into());
        return out;
    }
    let Some(tree) = parse_tree(&d.tree) else {
        out.when_left_out = Err("Chopmark could not read its stored default expression".into());
        return out;
    };
    if is_null_constant(column, &tree) {
        out.proven_null = true;
        return out;
    }
    if let Some(why) = type_refusal(column) {
        out.when_left_out = Err(why);
        return out;
    }
    // A value of a type that is not built in (the column's own: an enum, a domain, an array
    // of one) runs only as a single constant, once the coercion to the column's own domain
    // is unwrapped. A built-in function over such a value can reach the type's own code
    // through Postgres's type cache, which looks up the type's default operator classes
    // (design section 23.17, T1).
    if let Some(why) = computed_over_own_type(column, &tree) {
        out.when_left_out = Err(why);
        return out;
    }
    if let Some(filled) = listed(column, &tree) {
        out.when_left_out = Ok(filled);
        return out;
    }
    if let Some(why) = served_by_added_family(column, &tree) {
        out.when_left_out = Err(why);
        return out;
    }
    out.when_left_out = immutable_throughout(column, &tree).map(|()| Filled::Constant);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{DefaultInfo, TypeSupport};
    use crate::sql::Ident;

    fn column(type_oid: &str, source: &str, tree: &str, calls: Vec<CalledFunction>, sequences: Vec<SequenceInfo>) -> ColumnInfo {
        ColumnInfo {
            name: Ident::from_catalog("c".into()),
            type_oid: type_oid.into(),
            type_name: "t".into(),
            not_null: false,
            generated: false,
            support: TypeSupport { supported: true, reason: None },
            identity: if source == "identity" { "a".into() } else { String::new() },
            default: DefaultInfo { source: source.into(), tree: tree.into(), text_only: false, sequences, calls, types: vec![], versions: String::new() },
        }
    }

    fn f(oid: &str, name: &str, arguments: u32, volatility: &str) -> CalledFunction {
        CalledFunction {
            oid: oid.into(),
            signature: format!("pg_catalog.{name}()"),
            schema: "pg_catalog".into(),
            name: name.into(),
            arguments,
            volatility: volatility.into(),
            built_in: true,
        }
    }

    fn seq(owned: &str, type_oid: &str) -> SequenceInfo {
        SequenceInfo {
            oid: "16400".into(),
            schema: "public".into(),
            name: "t_id_seq".into(),
            owned_by_column: owned.into(),
            type_oid: type_oid.into(),
            increment: "1".into(),
            cycle: false,
            other_defaults: 0,
            cache: "1".into(),
        }
    }

    // Trees as Postgres 16 stores them (read from a real cluster).
    const SERIAL: &str = "{FUNCEXPR :funcid 480 :funcresulttype 23 :funcretset false :funcvariadic false :funcformat 2 :funccollid 0 :inputcollid 0 :args ({FUNCEXPR :funcid 1574 :funcresulttype 20 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args ({CONST :consttype 2205 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location -1 :constvalue 4 [ 7 64 0 0 0 0 0 0 ]}) :location -1}) :location -1}";
    const BIGSERIAL: &str = "{FUNCEXPR :funcid 1574 :funcresulttype 20 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args ({CONST :consttype 2205 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location -1 :constvalue 4 [ 8 64 0 0 0 0 0 0 ]}) :location -1}";
    const NOW: &str =
        "{FUNCEXPR :funcid 1299 :funcresulttype 1184 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args <> :location 206}";
    const TS_NOW: &str = "{FUNCEXPR :funcid 2027 :funcresulttype 1114 :funcretset false :funcvariadic false :funcformat 2 :funccollid 0 :inputcollid 0 :args ({FUNCEXPR :funcid 1299 :funcresulttype 1184 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args <> :location 174}) :location -1}";
    const CURRENT_TIMESTAMP_0: &str = "{RELABELTYPE :arg {SQLVALUEFUNCTION :op 4 :type 1184 :typmod 0 :location 239} :resulttype 1184 :resulttypmod -1 :resultcollid 0 :relabelformat 2 :location -1}";
    const CURRENT_USER: &str = "{FUNCEXPR :funcid 406 :funcresulttype 25 :funcretset false :funcvariadic false :funcformat 2 :funccollid 950 :inputcollid 950 :args ({SQLVALUEFUNCTION :op 10 :type 19 :typmod -1 :location 523}) :location -1}";
    const ZERO: &str = "{FUNCEXPR :funcid 481 :funcresulttype 20 :funcretset false :funcvariadic false :funcformat 2 :funccollid 0 :inputcollid 0 :args ({CONST :consttype 23 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location 350 :constvalue 4 [ 0 0 0 0 0 0 0 0 ]}) :location -1}";
    const TEXT_X: &str =
        "{CONST :consttype 25 :consttypmod -1 :constcollid 100 :constlen -1 :constbyval false :constisnull false :location 402 :constvalue 5 [ 20 0 0 0 120 ]}";
    const TOMORROW: &str = "{OPEXPR :opno 1327 :opfuncid 1189 :opresulttype 1184 :opretset false :opcollid 0 :inputcollid 0 :args ({FUNCEXPR :funcid 1299 :funcresulttype 1184 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args <> :location 568} {CONST :consttype 1186 :consttypmod -1 :constcollid 0 :constlen 16 :constbyval false :constisnull false :location 585 :constvalue 16 [ 0 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0 ]}) :location 574}";
    const DOMAIN_5: &str = "{COERCETODOMAIN :arg {CONST :consttype 23 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location 51 :constvalue 4 [ 5 0 0 0 0 0 0 0 ]} :resulttype 16442 :resulttypmod -1 :resultcollid 0 :coercionformat 2 :location -1}";
    const NULL_CONST: &str =
        "{CONST :consttype 25 :consttypmod -1 :constcollid 100 :constlen -1 :constbyval false :constisnull true :location 9 :constvalue <>}";

    #[test]
    fn the_stored_tree_is_read_with_its_fields_lists_and_bytes() {
        let tree = parse_tree(SERIAL).unwrap();
        assert_eq!(tree.name(), Some("FUNCEXPR"));
        assert_eq!(tree.atom("funcid"), Some("480"));
        let inner = tree.list("args")[0];
        assert_eq!(inner.atom("funcid"), Some("1574"));
        assert_eq!(inner.list("args")[0].atom("consttype"), Some("2205"));
        let mut names = Vec::new();
        tree.names(&mut names);
        assert_eq!(names, ["FUNCEXPR", "FUNCEXPR", "CONST"]);
        assert!(parse_tree("{FUNCEXPR :funcid 1").is_none(), "an unfinished tree is not read");
        assert!(parse_tree("{A :x 1} trailing").is_none());
        // A backslash escapes the next character in a stored string.
        assert_eq!(parse_tree(r"{A :s a\ b\{c}").unwrap().atom("s"), Some("a b{c"));
    }

    #[test]
    fn a_column_with_no_default_or_a_constant_null_is_proven_null() {
        let none = judge(&column("25", "", "", vec![], vec![]));
        assert!(none.proven_null && none.when_left_out == Ok(Filled::Null) && none.agent_may_give.is_ok());
        assert!(judge(&column("25", "column", NULL_CONST, vec![], vec![])).proven_null);
        assert!(!judge(&column("25", "column", TEXT_X, vec![], vec![])).proven_null);
    }

    #[test]
    fn constants_and_immutable_casts_run() {
        assert_eq!(judge(&column("25", "column", TEXT_X, vec![], vec![])).when_left_out, Ok(Filled::Constant));
        assert_eq!(judge(&column("20", "column", ZERO, vec![f("481", "int8", 1, "i")], vec![])).when_left_out, Ok(Filled::Constant));
        // A domain coercion to the column's own type is plain; to another domain it is not.
        assert_eq!(judge(&column("16442", "column", DOMAIN_5, vec![], vec![])).when_left_out, Ok(Filled::Constant));
        assert!(judge(&column("23", "column", DOMAIN_5, vec![], vec![])).when_left_out.is_err());
    }

    #[test]
    fn the_listed_time_and_uuid_functions_run_alone_and_nothing_else_that_is_not_immutable() {
        assert_eq!(judge(&column("1184", "column", NOW, vec![f("1299", "now", 0, "s")], vec![])).when_left_out, Ok(Filled::Time));
        assert_eq!(judge(&column("1184", "column", CURRENT_TIMESTAMP_0, vec![], vec![])).when_left_out, Ok(Filled::Time));
        let uuid = "{FUNCEXPR :funcid 3432 :funcresulttype 2950 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args <> :location 448}";
        assert_eq!(judge(&column("2950", "column", uuid, vec![f("3432", "gen_random_uuid", 0, "v")], vec![])).when_left_out, Ok(Filled::Uuid));
        // A cast to a date or time type around now() runs (design section 23.15, R9);
        // arithmetic on it does not.
        let ts_now = column("1114", "column", TS_NOW, vec![f("2027", "timestamp", 1, "s"), f("1299", "now", 0, "s")], vec![]);
        let wrapped = judge(&ts_now);
        assert_eq!(wrapped.when_left_out, Ok(Filled::Time));
        // Without a zone, the time is the session's, UTC (design section 23.16, S7); with
        // one, it is an instant.
        assert!(time_without_zone(&ts_now));
        assert!(!time_without_zone(&column("1184", "column", NOW, vec![f("1299", "now", 0, "s")], vec![])));
        assert!(!time_without_zone(&column("1184", "column", CURRENT_TIMESTAMP_0, vec![], vec![])));
        assert!(
            judge(&column("1184", "column", TOMORROW, vec![f("1299", "now", 0, "s"), f("1189", "timestamptz_pl_interval", 2, "s")], vec![]))
                .when_left_out
                .is_err()
        );
        // current_user hands the agent server state.
        let user = judge(&column("25", "column", CURRENT_USER, vec![f("406", "text", 1, "i")], vec![]));
        assert!(user.when_left_out.unwrap_err().contains("SQLVALUEFUNCTION"));
        // A function of the same name outside pg_catalog is not the built-in one.
        let mut fake = f("16500", "now", 0, "s");
        fake.schema = "public".into();
        fake.built_in = false;
        assert!(
            judge(&column("1184", "column", &NOW.replace("1299", "16500"), vec![fake], vec![])).when_left_out.unwrap_err().contains("not built into Postgres")
        );
        // pg_backend_pid() is not on the list.
        let pid = NOW.replace("1299", "2026");
        assert!(judge(&column("23", "column", &pid, vec![f("2026", "pg_backend_pid", 0, "s")], vec![])).when_left_out.is_err());
    }

    #[test]
    fn a_serial_and_an_identity_column_may_feed_a_preview_and_are_never_given_by_the_agent() {
        let serial = judge(&column("23", "column", SERIAL, vec![f("480", "int4", 1, "i"), f("1574", "nextval", 1, "v")], vec![seq("a", "20")]));
        assert_eq!(serial.when_left_out, Ok(Filled::Sequence));
        assert!(serial.agent_may_give.is_err());
        assert!(serial.sequence.is_some() && serial.undo_may_give.is_ok());
        let big = judge(&column("20", "column", BIGSERIAL, vec![f("1574", "nextval", 1, "v")], vec![seq("a", "20")]));
        assert_eq!(big.when_left_out, Ok(Filled::Sequence));
        let identity = judge(&column("20", "identity", "", vec![], vec![seq("i", "20")]));
        assert_eq!(identity.when_left_out, Ok(Filled::Sequence));
        assert!(identity.agent_may_give.unwrap_err().contains("identity column"));
    }

    #[test]
    fn a_shared_cycling_small_or_foreign_sequence_does_not_feed_a_preview() {
        let calls = || vec![f("1574", "nextval", 1, "v")];
        let mut shared = seq("a", "20");
        shared.other_defaults = 1;
        assert!(judge(&column("20", "column", BIGSERIAL, calls(), vec![shared])).when_left_out.unwrap_err().contains("used by another default"));
        let mut cycling = seq("a", "20");
        cycling.cycle = true;
        let judged = judge(&column("20", "column", BIGSERIAL, calls(), vec![cycling]));
        assert!(judged.when_left_out.unwrap_err().contains("CYCLE"));
        assert!(judged.undo_may_give.is_err() && judged.sequence.is_none());
        assert!(judge(&column("20", "column", BIGSERIAL, calls(), vec![seq("a", "21")])).when_left_out.unwrap_err().contains("integer or bigint"));
        // Not owned by the column: refused for the preview, and not read for an undo either
        // (design section 23.15, R2).
        let foreign = judge(&column("20", "column", BIGSERIAL, calls(), vec![seq("", "20")]));
        assert!(foreign.when_left_out.is_err() && foreign.agent_may_give.is_err());
        assert!(foreign.sequence.is_none() && foreign.undo_may_give.is_err());
        let mut shared = seq("a", "20");
        shared.other_defaults = 2;
        let shared = judge(&column("20", "column", BIGSERIAL, calls(), vec![shared]));
        assert!(shared.sequence.is_none());
        assert!(shared.undo_may_give.unwrap_err().contains("used by another default"));
        // nextval in another shape: never given by the agent, never left to the database.
        let shaped = TOMORROW.replace("1189", "1574");
        let odd = judge(&column("20", "column", &shaped, calls(), vec![seq("a", "20")]));
        assert!(odd.when_left_out.is_err() && odd.agent_may_give.is_err() && odd.sequence.is_none());
        // nextval of a name given as text depends on no sequence: refused.
        let late = judge(&column("20", "column", BIGSERIAL, calls(), vec![]));
        assert!(late.when_left_out.is_err() && late.agent_may_give.is_err());
    }

    #[test]
    fn a_sequence_that_caches_more_than_one_number_is_read_for_its_own_numbers_only() {
        // Design section 23.15, R3.
        let mut cached = seq("a", "20");
        cached.cache = "10".into();
        let judged = judge(&column("20", "column", BIGSERIAL, vec![f("1574", "nextval", 1, "v")], vec![cached]));
        assert_eq!(judged.when_left_out, Ok(Filled::Sequence), "a preview's own number is not affected");
        assert!(judged.sequence.is_some(), "apply still reads where it stands for the preview's number");
        assert!(judged.undo_may_give.unwrap_err().contains("caches 10 numbers at a time"));
    }

    #[test]
    fn every_type_in_a_default_must_be_built_in_or_the_columns_own() {
        // Design section 23.15, R1: '[1,2)'::user_range = '[1,3)'::user_range, a built-in
        // range_eq over a user range whose subtype comparison is a user's.
        use crate::catalog::TypeInTree;
        let tree = "{OPEXPR :opno 3882 :opfuncid 3855 :opresulttype 16 :opretset false :opcollid 0 :inputcollid 0 :args ({CONST :consttype 16500 :consttypmod -1 :constcollid 0 :constlen -1 :constbyval false :constisnull false :location 1 :constvalue 8 [ 0 0 0 0 0 0 0 0 ]} {CONST :consttype 16500 :consttypmod -1 :constcollid 0 :constlen -1 :constbyval false :constisnull false :location 2 :constvalue 8 [ 0 0 0 0 0 0 0 0 ]}) :location 3}";
        let ty = |oid: &str, name: &str, built_in: bool, pseudo: bool, own: bool| TypeInTree { oid: oid.into(), name: name.into(), built_in, pseudo, own, class: String::new() };
        let mut c = column("16", "column", tree, vec![f("3855", "range_eq", 2, "i")], vec![]);
        c.default.types = vec![ty("16", "boolean", true, false, true), ty("16500", "public.user_range", false, false, false)];
        assert!(judge(&c).when_left_out.unwrap_err().starts_with("its default holds a value of the type public.user_range, which is not built into Postgres"));
        c.default.types[1] = ty("2249", "record", true, true, false);
        assert!(judge(&c).when_left_out.unwrap_err().contains("pseudo-type record"));
        // The column's own type (an enum, a domain and its base) that is not built in runs
        // only as a single constant (design section 23.17, T1): a built-in function over it
        // can reach the type's own code through the type cache.
        c.default.types[1] = ty("16500", "public.mood", false, false, true);
        assert!(judge(&c).when_left_out.unwrap_err().starts_with("its default computes a value of the type public.mood, which is not built into Postgres"));
        let constant = "{CONST :consttype 16500 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location 1 :constvalue 4 [ 1 0 0 0 0 0 0 0 ]}";
        let mut own = column("16500", "column", constant, vec![], vec![]);
        own.default.types = vec![ty("16500", "public.mood", false, false, true)];
        assert_eq!(judge(&own).when_left_out, Ok(Filled::Constant));
        // A built-in type that an added operator family can serve: the same.
        let json = TypeInTree { class: "public.json_ops".into(), ..ty("114", "json", true, false, true) };
        let over_json = tree.replace("16500", "114");
        let mut c = column("16", "column", &over_json, vec![f("3855", "range_eq", 2, "i")], vec![]);
        c.default.types = vec![ty("16", "boolean", true, false, true), json.clone()];
        let why = judge(&c).when_left_out.unwrap_err();
        assert!(why.starts_with("its default computes a value of the type json,") && why.contains("with the operator family public.json_ops, which is not built into Postgres"), "{why}");
        own.default.types = vec![json];
        assert_eq!(judge(&own).when_left_out, Ok(Filled::Constant));
        // Immutable and built in, and still refused (design section 31.5).
        let call = "{FUNCEXPR :funcid 5028 :funcresulttype 16 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args <> :location 1}";
        let hash = column("16", "column", call, vec![f("5028", "satisfies_hash_partition", 4, "i")], vec![]);
        assert!(judge(&hash).when_left_out.unwrap_err().contains("runs the hash functions of the table it is given"));
        // A SQL/JSON expression is no node a preview runs.
        let built = column("114", "column", "{JSONCONSTRUCTOREXPR :type 1 :args <> :func <> :coercion <> :location 1}", vec![], vec![]);
        assert!(judge(&built).when_left_out.unwrap_err().contains("(JSONCONSTRUCTOREXPR)"));
        // But IS JSON is, as 16, 17 and 18 store it; what is inside its argument is still judged.
        let is_json = |argument: &str, calls: Vec<CalledFunction>| {
            judge(&column("16", "column", &format!("{{JSONISPREDICATE :expr {argument} :format <> :item_type 1 :unique_keys false :location 1}}"), calls, vec![])).when_left_out
        };
        let text = "{CONST :consttype 25 :consttypmod -1 :constcollid 100 :constlen -1 :constbyval false :constisnull false :location 1 :constvalue 6 [ 24 0 0 0 123 125 ]}";
        assert_eq!(is_json(text, vec![]), Ok(Filled::Constant));
        for inside in ["JSONCONSTRUCTOREXPR", "JSONVALUEEXPR", "JSONEXPR", "JSONFORMAT", "JSONISPREDICATEX"] {
            assert!(is_json(&format!("{{{inside} :a {text} :location 1}}"), vec![]).unwrap_err().contains(&format!("({inside})")), "{inside}");
        }
        assert!(is_json(&format!("{{COERCETODOMAIN :arg {text} :resulttype 16500 :location 1}}"), vec![]).is_err());
        let call = format!("{{FUNCEXPR :funcid 16600 :funcresulttype 25 :args ({text}) :location 1}}");
        let made = CalledFunction { built_in: false, ..f("16600", "made_text", 1, "i") };
        assert!(is_json(&call, vec![made]).unwrap_err().contains("which is not built into Postgres"));
        // Text that looks like a node, as Postgres escapes it, is no node.
        let like = r"{JSONISPREDICATE :expr {PARAM :name \{JSONEXPR\ :op\ 1\} :location 1} :location 1}";
        let mut names = Vec::new();
        parse_tree(like).expect("read").names(&mut names);
        assert_eq!(names, ["JSONISPREDICATE", "PARAM"]);
    }

    #[test]
    fn up_to_three_casts_to_a_time_type_around_a_time_function_run_and_nothing_else_around_it() {
        // Design section 23.15, R9: timestamp(3) DEFAULT now() is two casts.
        let inner = "{FUNCEXPR :funcid 1299 :funcresulttype 1184 :funcretset false :funcvariadic false :funcformat 0 :funccollid 0 :inputcollid 0 :args <> :location 1}";
        let cast = |funcid: &str, result: &str, arg: &str, extra: &str| {
            format!("{{FUNCEXPR :funcid {funcid} :funcresulttype {result} :funcretset false :funcvariadic false :funcformat 2 :funccollid 0 :inputcollid 0 :args ({arg}{extra}) :location -1}}")
        };
        let typmod = " {CONST :consttype 23 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location -1 :constvalue 4 [ 3 0 0 0 0 0 0 0 ]}";
        let two = cast("1961", "1114", &cast("2027", "1114", inner, ""), typmod);
        let calls = vec![f("1299", "now", 0, "s"), f("2027", "timestamp", 1, "s"), f("1961", "timestamp", 2, "i")];
        assert_eq!(judge(&column("1114", "column", &two, calls.clone(), vec![])).when_left_out, Ok(Filled::Time));
        // Four casts are too many.
        let four = cast("1961", "1114", &cast("1961", "1114", &two, typmod), typmod);
        assert!(judge(&column("1114", "column", &four, calls.clone(), vec![])).when_left_out.is_err());
        // A cast to text is not a time type; a call written as a call is not a cast.
        let to_text = cast("2027", "25", inner, "");
        assert!(judge(&column("25", "column", &to_text, calls.clone(), vec![])).when_left_out.is_err());
        let called = cast("2027", "1114", inner, "").replace(":funcformat 2", ":funcformat 0");
        assert!(judge(&column("1114", "column", &called, calls.clone(), vec![])).when_left_out.is_err());
        // A uuid function only alone.
        let uuid = cast("2027", "1114", &inner.replace("1299", "3432"), "");
        let uuid_calls = vec![f("3432", "gen_random_uuid", 0, "v"), f("2027", "timestamp", 1, "s")];
        assert!(judge(&column("1114", "column", &uuid, uuid_calls, vec![])).when_left_out.is_err());
    }

    #[test]
    fn a_domain_default_that_takes_a_sequence_is_not_the_columns_own() {
        let domain = judge(&column("16386", "domain", BIGSERIAL, vec![f("1574", "nextval", 1, "v")], vec![seq("", "20")]));
        assert!(domain.when_left_out.is_err());
        assert!(domain.agent_may_give.is_err());
    }

    #[test]
    fn a_generated_column_is_computed_and_a_text_only_default_is_not_judged() {
        let mut generated = column("23", "", "", vec![], vec![]);
        generated.generated = true;
        assert_eq!(judge(&generated).when_left_out, Ok(Filled::Generated));
        let mut text = column("23", "domain", "", vec![], vec![]);
        text.default.text_only = true;
        assert!(judge(&text).when_left_out.is_err());
    }
}
