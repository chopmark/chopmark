// The test kit of the documents family, written by test author T3 before the build (engines
// plan, sections 7 and 8.3). Not compiled until the builder adds, in `engine/documents/mod.rs`:
//
//     #[cfg(test)] mod tests_kit;
//     #[cfg(test)] mod tests_bson;
//     #[cfg(test)] mod tests_ejson;
//     #[cfg(test)] mod tests_change;
//     #[cfg(test)] mod tests_view;
//     #[cfg(test)] mod tests_record;
//     #[cfg(test)] mod tests_pane;
//     #[cfg(test)] mod tests_wire;
//     #[cfg(test)] mod tests_mongo_checks;
//
// Section 1 is the only place that names the builder's functions and types. If the build
// chose other names or signatures, the builder changes them here, and only here, and tells
// T3; the assertions live in the test files and are not changed (plan 8.0). Each function in
// section 1 says what it must do; ASSUMPTIONS.md (group R) says why.
//
// Sections 2 to 5 are the tests' own tools and use nothing of the build: a BSON writer for
// hand-made vectors (from https://bsonspec.org/spec.html), hex and base64, a JSON normaliser
// that keeps key order, and the pinned BSON corpus.

#![allow(dead_code)]

use crate::engine::documents::{bson, change, ejson, view};
use crate::model::{Action, Change};

// =============================================================================================
// 1. The interface the tests assume (ASSUMPTIONS.md, R1 to R30)
// =============================================================================================

/// maxImageBytes's default (plan 7.2, row 12): 4 MiB.
pub const MAX_IMAGE: usize = 4 * 1024 * 1024;
/// maxRows's default on a MongoDB install (plan 7.1; 10.1, item 12).
pub const MAX_DOCUMENTS: u64 = 200;
/// The deepest nesting Chopmark reads (plan 7.5): the top-level document is level 1, and each
/// embedded document or array adds one (ASSUMPTIONS.md, R4).
pub const MAX_DEPTH: usize = 100;

/// R1. `bson::read(bytes, max_bytes)`: checks every rule of plan 7.5 and keeps the bytes.
pub fn read(bytes: &[u8]) -> Result<bson::Document, String> {
    read_max(bytes, MAX_IMAGE)
}

pub fn read_max(bytes: &[u8], max_bytes: usize) -> Result<bson::Document, String> {
    bson::read(bytes, max_bytes).map_err(|e| e.to_string())
}

/// R2. The exact bytes that were read.
pub fn exact(d: &bson::Document) -> Vec<u8> {
    d.as_bytes().to_vec()
}

/// R3. The document written again from what the reader parsed (not a copy of the input).
pub fn encode(d: &bson::Document) -> Vec<u8> {
    d.encode()
}

/// R5. Whether a stored document may be changed (plan 7.1); Err names the path and the reason.
pub fn changeable(d: &bson::Document) -> Result<(), String> {
    d.changeable()
}

/// R6. Canonical Extended JSON v2 of a whole document, compact, keys in document order.
pub fn ejson(d: &bson::Document) -> String {
    ejson::canonical(d)
}

/// R7. Canonical Extended JSON of the document's `_id` value, None when it has none.
pub fn id_text(d: &bson::Document) -> Option<String> {
    ejson::id_text(d)
}

/// R8. A document the agent gives, as JSON text, to BSON bytes, under plan 7.4's rules.
pub fn from_agent(text: &str) -> Result<Vec<u8>, String> {
    ejson::from_agent(text, MAX_IMAGE)
}

/// R9. The agent's propose arguments, as the JSON text the agent sent, to a proposal.
pub fn parse(text: &str) -> Result<Proposal, String> {
    parse_max(text, MAX_DOCUMENTS)
}

pub fn parse_max(text: &str, max_rows: u64) -> Result<Proposal, String> {
    let p = change::parse_proposal(text, max_rows).map_err(|r| r.0)?;
    Ok(Proposal {
        database: p.database.clone(),
        collection: p.collection.clone(),
        reason: p.reason.clone(),
        action: p.action,
        ops: p
            .operations
            .iter()
            .map(|o| Op { id: o.id_text(), set: o.set_paths(), unset: o.unset_paths(), insert: o.insert_bytes().map(<[u8]>::to_vec) })
            .collect(),
        raw: p,
    })
}

pub struct Proposal {
    pub database: String,
    pub collection: String,
    pub reason: String,
    pub action: Action,
    pub ops: Vec<Op>,
    pub raw: change::DocProposal,
}

/// One operation as the tests look at it.
#[derive(Debug, Clone, PartialEq)]
pub struct Op {
    /// The `_id` the operation names, as Canonical Extended JSON (update, delete; an insert
    /// that gives one).
    pub id: Option<String>,
    /// The paths of `set`, in the order the agent gave them.
    pub set: Vec<String>,
    pub unset: Vec<String>,
    /// An insert's document as BSON, exactly as the agent gave it (no `_id` added yet).
    pub insert: Option<Vec<u8>>,
}

/// R10. The agent's operation `i` applied to a before image by Chopmark's own model (plan 7.4),
/// as MongoDB documents it: an existing field keeps its place; new fields go at the end of
/// their document, in the lexicographic order of their names; missing parents are made.
pub fn apply(before: &[u8], p: &Proposal, i: usize) -> Result<Vec<u8>, String> {
    change::apply(before, &p.raw.operations[i])
}

/// R11. Whether the after image the server produced in the preview is the agent's operation
/// and nothing else (ASSUMPTIONS.md, R11): the fields that are in both images keep their
/// order; every field not asked keeps its bytes; every set path holds exactly the asked
/// bytes; every unset path is gone; nothing else appears or goes. A new field may be
/// anywhere (the server places it). Err names the field.
pub fn confirm(before: &[u8], p: &Proposal, i: usize, after: &[u8]) -> Result<(), String> {
    change::confirm(before, &p.raw.operations[i], after)
}

/// R12. An insert's document with the ObjectId Chopmark made put first (plan 7.4), when the
/// agent gave no `_id`; unchanged when it gave one.
pub fn with_new_id(insert: &[u8], oid: [u8; 12]) -> Vec<u8> {
    change::with_new_id(insert, oid)
}

/// R13. The refusal of a document whose after image equals its before image (plan 7.2, row
/// 10): operation `n` (1-based), the document's `_id` text, and its two images.
pub fn nothing_changes(n: usize, id: &str, before: &[u8], after: &[u8]) -> Result<(), String> {
    change::check_images(n, id, Some(before), Some(after)).map_err(|r| r.0)
}

/// R14. The operations that undo an applied document change, as the JSON text of the
/// agent's propose arguments (plan 2.3, `undo_proposal`; built from the record alone).
pub fn undo_text(original: &Change) -> Result<String, String> {
    change::undo_arguments(original).map_err(|r| r.0)
}

/// R15. One line of the difference between two documents (plan 7.10, MG-U-08).
#[derive(Debug, Clone, PartialEq)]
pub struct Diff {
    pub path: String,
    /// "added", "removed", "changed", or "order" (the same fields in another order).
    pub state: &'static str,
    /// The type word of each side, "" for no field (ASSUMPTIONS.md, R16).
    pub type_before: String,
    pub type_after: String,
    /// The value as the page draws it (ASSUMPTIONS.md, R17), "" for no field.
    pub before: String,
    pub after: String,
}

pub fn changes(before: &[u8], after: &[u8]) -> Vec<Diff> {
    let (b, a) = (read(before).expect("before reads"), read(after).expect("after reads"));
    view::field_changes(&b, &a)
        .into_iter()
        .map(|c| Diff {
            path: c.path.clone(),
            state: c.state.word(),
            type_before: c.type_before.unwrap_or("").to_string(),
            type_after: c.type_after.unwrap_or("").to_string(),
            before: c.before.clone().unwrap_or_default(),
            after: c.after.clone().unwrap_or_default(),
        })
        .collect()
}

/// R18. How many values of the document do not change (the folded line of plan 7.10).
pub fn unchanged(before: &[u8], after: &[u8]) -> usize {
    view::unchanged_count(&read(before).unwrap(), &read(after).unwrap())
}

/// R19. The document view of a record: "cards" or "table" (plan 7.10's rule).
pub fn layout(change: &Change) -> String {
    view::document_view(change).expect("the record draws").layout().to_string()
}

/// R20. The change's title as the page and the Inbox say it.
pub fn title(change: &Change) -> String {
    view::document_view(change).expect("the record draws").title()
}

/// R21. The flags of a document change: (document index, path, kind, "name" or "value",
/// sentence). Kinds: "type", "lookalike", "unseen", "mixed", "unchecked".
pub fn doc_flags(change: &Change) -> Vec<(usize, String, String, String, String)> {
    view::flags(change).into_iter().map(|f| (f.document, f.path.clone(), f.kind.to_string(), f.on.to_string(), f.sentence.clone())).collect()
}

/// R20b. Whether a record can be drawn at all: Err (never a panic) when its documents are
/// not what a preview writes (bytes that are not BSON, base64 that is not base64).
pub fn draws(change: &Change) -> Result<(), String> {
    view::document_view(change).map(|_| ())
}

/// R22. What `status` gives the agent for the documents (plan 3.2).
pub fn status_documents(change: &Change) -> serde_json::Value {
    view::agent_documents(change)
}

/// R23. The document change pane (plan 7.10): markup, and what the live region says.
pub fn pane(change: &Change, mode: Option<crate::detail::Mode>) -> String {
    crate::document_pane::document_pane(change, &context(mode)).0
}

pub fn context(mode: Option<crate::detail::Mode>) -> crate::detail::DetailContext<'static> {
    crate::detail::DetailContext {
        root: "../",
        csrf: "tok\"en",
        now_ms: crate::util::now_ms(),
        retention_days: 30,
        recovery_interval_ms: 2000,
        asked: crate::detail::Asked { mode, page: 1, ..Default::default() },
        error: None,
        message: String::new(),
        in_history: false,
        list_query: String::new(),
        position: Some((1, 1)),
        prev: None,
        next: None,
        fresh: false,
        next_waiting: None,
        reachable: true,
        lock_timeout_ms: 3000,
        dismissed: None,
        rows_estimate: None,
        agent_name: None,
    }
}

/// R24. One document of a record by hand: its `_id` text, its images, and what the agent
/// asked (the JSON text of its operation). The record's form is plan 3.1's, read as
/// ASSUMPTIONS.md R25 says: `id` a string of Canonical Extended JSON, `before` and `after`
/// standard base64 of the exact bytes (absent, not null, when there is none), `asked` a string.
pub struct HandDoc {
    pub id: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
    pub asked: String,
}

/// R25. A format-2 record made by hand, as the preview would make it, digest computed.
pub fn doc_record(id: &str, action: Action, docs: &[HandDoc]) -> Change {
    let mut c = crate::store::tests::sample(id, crate::model::Status::Pending, "2026-12-18T00:00:00.000Z");
    c.format = 2;
    c.engine = Some(crate::engine::MONGODB.into());
    c.action = Some(action);
    c.table = crate::model::TableName { schema: "shop".into(), name: "orders".into() };
    c.database = crate::model::DatabaseIdentity {
        label: "shop on 127.0.0.1:27201".into(),
        host: "127.0.0.1".into(),
        port: "27201".into(),
        database: "shop".into(),
        database_oid: String::new(),
        system_identifier: Some("rs0".into()),
        server_version: "8.0.4".into(),
        installation_id: Some("00000000-0000-4000-8000-0000000000ee".into()),
    };
    c.shape = crate::model::Shape::of(&serde_json::json!({"uuid": "00112233-4455-6677-8899-aabbccddeeff", "type": "collection", "options": {}, "indexes": [{"key": {"_id": 1}, "name": "_id_"}]})).unwrap();
    c.columns = vec![];
    c.primary_key = vec![];
    c.rows = vec![];
    c.operations = vec![];
    c.reason = "Ship order 1 with UPS.".into();
    let list: Vec<serde_json::Value> = docs
        .iter()
        .map(|d| {
            let mut m = serde_json::Map::new();
            m.insert("id".into(), serde_json::Value::String(d.id.clone()));
            if let Some(b) = &d.before {
                m.insert("before".into(), serde_json::Value::String(b64(b)));
            }
            if let Some(a) = &d.after {
                m.insert("after".into(), serde_json::Value::String(b64(a)));
            }
            m.insert("asked".into(), serde_json::Value::String(d.asked.clone()));
            serde_json::Value::Object(m)
        })
        .collect();
    c.documents = Some(serde_json::Value::Array(list));
    c.history = vec![crate::model::HistoryEntry { at: c.created_at.clone(), status: crate::model::Status::Pending, note: Some("proposed".into()) }];
    c.digest = crate::model::change_digest(&c);
    c
}

// =============================================================================================
// 2. A BSON writer for hand-made vectors (bsonspec.org), independent of the build
// =============================================================================================

/// An element: its type byte and its value's bytes.
pub type El = (u8, Vec<u8>);

fn framed(body: Vec<u8>) -> Vec<u8> {
    let mut out = ((body.len() + 5) as i32).to_le_bytes().to_vec();
    out.extend(body);
    out.push(0);
    out
}

/// A document of fields in the order given.
pub fn doc(fields: &[(&str, El)]) -> Vec<u8> {
    let mut body = Vec::new();
    for (k, (t, v)) in fields {
        body.push(*t);
        body.extend_from_slice(k.as_bytes());
        body.push(0);
        body.extend_from_slice(v);
    }
    framed(body)
}

/// A document whose keys are raw bytes (invalid UTF-8, for example).
pub fn raw_doc(fields: &[(&[u8], El)]) -> Vec<u8> {
    let mut body = Vec::new();
    for (k, (t, v)) in fields {
        body.push(*t);
        body.extend_from_slice(k);
        body.push(0);
        body.extend_from_slice(v);
    }
    framed(body)
}

fn string_bytes(s: &[u8]) -> Vec<u8> {
    let mut v = ((s.len() + 1) as i32).to_le_bytes().to_vec();
    v.extend_from_slice(s);
    v.push(0);
    v
}

fn cstring(s: &str) -> Vec<u8> {
    let mut v = s.as_bytes().to_vec();
    v.push(0);
    v
}

pub fn dbl(x: f64) -> El {
    (0x01, x.to_le_bytes().to_vec())
}
pub fn dbl_bits(bits: u64) -> El {
    (0x01, bits.to_le_bytes().to_vec())
}
pub fn st(s: &str) -> El {
    (0x02, string_bytes(s.as_bytes()))
}
pub fn st_bytes(b: &[u8]) -> El {
    (0x02, string_bytes(b))
}
pub fn sub(d: Vec<u8>) -> El {
    (0x03, d)
}
/// An array with the keys "0", "1", ... in order.
pub fn arr(items: &[El]) -> El {
    let keys: Vec<String> = (0..items.len()).map(|i| i.to_string()).collect();
    let fields: Vec<(&str, El)> = keys.iter().map(String::as_str).zip(items.iter().cloned()).collect();
    (0x04, doc(&fields))
}
/// An array whose keys are given (degenerate arrays).
pub fn arr_keys(items: &[(&str, El)]) -> El {
    (0x04, doc(items))
}
pub fn bin(subtype: u8, b: &[u8]) -> El {
    let mut v = (b.len() as i32).to_le_bytes().to_vec();
    v.push(subtype);
    v.extend_from_slice(b);
    (0x05, v)
}
pub fn undefined() -> El {
    (0x06, vec![])
}
pub fn oid(hex24: &str) -> El {
    let b = unhex(hex24);
    assert_eq!(b.len(), 12);
    (0x07, b)
}
pub fn boolean(b: bool) -> El {
    (0x08, vec![b as u8])
}
pub fn bool_byte(b: u8) -> El {
    (0x08, vec![b])
}
pub fn date(ms: i64) -> El {
    (0x09, ms.to_le_bytes().to_vec())
}
pub fn null() -> El {
    (0x0A, vec![])
}
pub fn regex(pattern: &str, options: &str) -> El {
    let mut v = cstring(pattern);
    v.extend(cstring(options));
    (0x0B, v)
}
pub fn dbpointer(ns: &str, oid_hex: &str) -> El {
    let mut v = string_bytes(ns.as_bytes());
    v.extend(unhex(oid_hex));
    (0x0C, v)
}
pub fn js(code: &str) -> El {
    (0x0D, string_bytes(code.as_bytes()))
}
pub fn symbol(s: &str) -> El {
    (0x0E, string_bytes(s.as_bytes()))
}
pub fn code_w_scope(code: &str, scope: Vec<u8>) -> El {
    let s = string_bytes(code.as_bytes());
    let mut v = ((4 + s.len() + scope.len()) as i32).to_le_bytes().to_vec();
    v.extend(s);
    v.extend(scope);
    (0x0F, v)
}
pub fn i32v(x: i32) -> El {
    (0x10, x.to_le_bytes().to_vec())
}
/// A timestamp: the increment's 4 bytes, then the seconds' 4 bytes (little-endian u64).
pub fn ts(t: u32, i: u32) -> El {
    let mut v = i.to_le_bytes().to_vec();
    v.extend(t.to_le_bytes());
    (0x11, v)
}
pub fn i64v(x: i64) -> El {
    (0x12, x.to_le_bytes().to_vec())
}
/// A decimal128 in the binary integer form: coefficient below 2^113, exponent from -6176 to 6111.
pub fn dec(negative: bool, coefficient: u128, exponent: i32) -> El {
    assert!(coefficient < (1u128 << 113) && (-6176..=6111).contains(&exponent));
    let bits = ((negative as u128) << 127) | (((exponent + 6176) as u128) << 113) | coefficient;
    (0x13, bits.to_le_bytes().to_vec())
}
pub fn minkey() -> El {
    (0xFF, vec![])
}
pub fn maxkey() -> El {
    (0x7F, vec![])
}

/// A document nested `depth` levels deep in all (the top-level document is level 1), the
/// innermost holding {x: 1}. `arrays`: the levels below the top are arrays instead.
pub fn nested(depth: usize, arrays: bool) -> Vec<u8> {
    assert!(depth >= 1);
    let mut inner = doc(&[("x", i32v(1))]);
    for _ in 1..depth {
        inner = if arrays { doc(&[("a", (0x04, rekey_as_array(&inner)))]) } else { doc(&[("a", sub(inner))]) };
    }
    inner
}

/// The same document with its keys renamed "0", "1", ... (to make an array of its values).
fn rekey_as_array(d: &[u8]) -> Vec<u8> {
    // A one-field document {k: v} becomes {"0": v}.
    let t = d[4];
    let key_end = d[5..].iter().position(|b| *b == 0).unwrap() + 5;
    let value = &d[key_end + 1..d.len() - 1];
    let mut body = vec![t, b'0', 0];
    body.extend_from_slice(value);
    framed(body)
}

/// A chain of `levels` documents, each {a: <the next>}, the last {x: 1}, written directly
/// (no copying), for inputs far deeper than any reader may go.
pub fn deep(levels: usize) -> Vec<u8> {
    let inner = doc(&[("x", i32v(1))]);
    let mut out = Vec::with_capacity(inner.len() + 8 * levels);
    for k in 0..levels.saturating_sub(1) {
        let len = (inner.len() + 8 * (levels - 1 - k)) as i32;
        out.extend(len.to_le_bytes());
        out.extend([0x03, b'a', 0]);
    }
    // Each header holds the length of the document that starts there: 12 bytes for {x: 1},
    // and 8 more (length, type, "a", NUL, the terminator) for each level around it.
    out.extend(&inner);
    out.extend(std::iter::repeat_n(0u8, levels.saturating_sub(1)));
    out
}

/// The value bytes of the field `key` at the top of a document this kit wrote (for checks).
pub fn top_field(d: &[u8], key: &str) -> Option<El> {
    let mut at = 4;
    while at < d.len() - 1 {
        let t = d[at];
        let k_end = d[at + 1..].iter().position(|b| *b == 0)? + at + 1;
        let k = &d[at + 1..k_end];
        let v_start = k_end + 1;
        let len = value_len(t, &d[v_start..])?;
        if k == key.as_bytes() {
            return Some((t, d[v_start..v_start + len].to_vec()));
        }
        at = v_start + len;
    }
    None
}

fn le_i32(b: &[u8]) -> usize {
    i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize
}

fn value_len(t: u8, v: &[u8]) -> Option<usize> {
    Some(match t {
        0x01 | 0x09 | 0x11 | 0x12 => 8,
        0x02 | 0x0D | 0x0E => 4 + le_i32(v),
        0x03 | 0x04 | 0x0F => le_i32(v),
        0x05 => 5 + le_i32(v),
        0x06 | 0x0A | 0x7F | 0xFF => 0,
        0x07 => 12,
        0x08 => 1,
        0x0B => {
            let p = v.iter().position(|b| *b == 0)? + 1;
            p + v[p..].iter().position(|b| *b == 0)? + 1
        }
        0x0C => 4 + le_i32(v) + 12,
        0x10 => 4,
        0x13 => 16,
        _ => return None,
    })
}

/// Every key of a document at every level (array keys included), with its path, read by
/// this kit's own walker. Only for bytes the kit trusts (its own vectors, the corpus's valid
/// documents).
pub fn all_keys(d: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    keys_in(d, "", true, &mut out);
    out
}

fn keys_in(d: &[u8], path: &str, is_doc: bool, out: &mut Vec<String>) {
    let mut at = 4;
    while at < d.len() - 1 {
        let t = d[at];
        let k_end = d[at + 1..].iter().position(|b| *b == 0).unwrap() + at + 1;
        let key = String::from_utf8_lossy(&d[at + 1..k_end]).to_string();
        let len = value_len(t, &d[k_end + 1..]).unwrap();
        let here = if !is_doc {
            format!("{path}[{key}]")
        } else if path.is_empty() {
            key.clone()
        } else {
            format!("{path}.{key}")
        };
        out.push(here.clone());
        if t == 0x03 || t == 0x04 {
            keys_in(&d[k_end + 1..k_end + 1 + len], &here, t == 0x03, out);
        }
        at = k_end + 1 + len;
    }
}

/// An independent reading of plan 7.1 over bytes the kit trusts: Ok when a stored document
/// may be changed. Types: double, string, document, array, binary (not subtype 6, encrypted),
/// ObjectId, bool, date, null, int32, int64, decimal128. Field names: not empty, not starting
/// with `$`, without `.` (the empty name: ASSUMPTIONS.md, R5). An `_id` that is an array is
/// refused. Depth at most MAX_DEPTH. The tests compare the build's `changeable` with this.
pub fn oracle_changeable(d: &[u8]) -> Result<(), String> {
    oracle_walk(d, "", 1, true)
}

fn oracle_walk(d: &[u8], path: &str, depth: usize, is_doc: bool) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(format!("{path}: deeper than {MAX_DEPTH}"));
    }
    let mut at = 4;
    while at < d.len() - 1 {
        let t = d[at];
        let k_end = d[at + 1..].iter().position(|b| *b == 0).unwrap() + at + 1;
        let key = std::str::from_utf8(&d[at + 1..k_end]).map_err(|_| "a key that is not UTF-8".to_string())?;
        let v = &d[k_end + 1..];
        let len = value_len(t, v).ok_or_else(|| format!("type {t:#04x}"))?;
        let here = if !is_doc {
            format!("{path}[{key}]")
        } else if path.is_empty() {
            key.to_string()
        } else {
            format!("{path}.{key}")
        };
        if is_doc && (key.is_empty() || key.starts_with('$') || key.contains('.')) {
            return Err(format!("{here}: its name"));
        }
        match t {
            0x01 | 0x02 | 0x07 | 0x08 | 0x09 | 0x0A | 0x10 | 0x12 | 0x13 => {}
            0x05 if v[4] == 6 => return Err(format!("{here}: an encrypted value")),
            0x05 => {}
            0x03 => oracle_walk(&v[..len], &here, depth + 1, true)?,
            0x04 if is_doc && depth == 1 && key == "_id" => return Err("_id: an array".into()),
            0x04 => oracle_walk(&v[..len], &here, depth + 1, false)?,
            _ => return Err(format!("{here}: type {t:#04x}")),
        }
        at = k_end + 1 + len;
    }
    Ok(())
}

// =============================================================================================
// 3. Hex and base64
// =============================================================================================

pub fn unhex(text: &str) -> Vec<u8> {
    let t: Vec<u8> = text.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    assert!(t.len() % 2 == 0, "odd hex: {text}");
    t.chunks(2).map(|p| u8::from_str_radix(std::str::from_utf8(p).unwrap(), 16).expect("hex")).collect()
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn b64(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in b.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(A[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

// =============================================================================================
// 4. JSON that keeps key order: a normaliser for comparing Extended JSON texts
// =============================================================================================

/// The JSON text with insignificant white space removed, every string written again with one
/// escaping rule (quote, backslash and control characters only, as `canonical::write_string`),
/// numbers as written, keys in the order given (duplicates kept). Two texts that are equal
/// after this hold the same JSON, keys in the same order. Err for text that is not JSON.
pub fn norm_json(text: &str) -> Result<String, String> {
    let chars: Vec<char> = text.chars().collect();
    let mut at = 0;
    let mut out = String::new();
    json_value(&chars, &mut at, &mut out, 0)?;
    skip_ws(&chars, &mut at);
    if at != chars.len() {
        return Err(format!("text after the JSON value at {at}"));
    }
    Ok(out)
}

/// The keys of every object in a JSON text, in order, each with its path ("a.b"), for
/// checking order and duplicates.
pub fn json_keys(text: &str) -> Result<Vec<String>, String> {
    let n = norm_json(text)?;
    let chars: Vec<char> = n.chars().collect();
    let mut keys = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    let mut at = 0;
    collect_keys(&chars, &mut at, &mut stack, &mut keys)?;
    Ok(keys)
}

fn collect_keys(c: &[char], at: &mut usize, stack: &mut Vec<String>, keys: &mut Vec<String>) -> Result<(), String> {
    match c.get(*at) {
        Some('{') => {
            *at += 1;
            if c.get(*at) == Some(&'}') {
                *at += 1;
                return Ok(());
            }
            loop {
                let mut k = String::new();
                json_string(c, at, &mut k)?;
                let key: String = norm_json(&k).map_err(|e| e)?;
                let key = key[1..key.len() - 1].to_string();
                stack.push(key);
                keys.push(stack.join("."));
                *at += 1; // ':'
                collect_keys(c, at, stack, keys)?;
                stack.pop();
                match c.get(*at) {
                    Some(',') => *at += 1,
                    Some('}') => {
                        *at += 1;
                        return Ok(());
                    }
                    _ => return Err("bad object".into()),
                }
            }
        }
        Some('[') => {
            *at += 1;
            if c.get(*at) == Some(&']') {
                *at += 1;
                return Ok(());
            }
            loop {
                collect_keys(c, at, stack, keys)?;
                match c.get(*at) {
                    Some(',') => *at += 1,
                    Some(']') => {
                        *at += 1;
                        return Ok(());
                    }
                    _ => return Err("bad array".into()),
                }
            }
        }
        Some('"') => {
            let mut s = String::new();
            json_string(c, at, &mut s)
        }
        _ => {
            while let Some(ch) = c.get(*at) {
                if matches!(ch, ',' | '}' | ']') {
                    break;
                }
                *at += 1;
            }
            Ok(())
        }
    }
}

fn skip_ws(c: &[char], at: &mut usize) {
    while matches!(c.get(*at), Some(' ' | '\t' | '\n' | '\r')) {
        *at += 1;
    }
}

fn json_value(c: &[char], at: &mut usize, out: &mut String, depth: usize) -> Result<(), String> {
    if depth > 400 {
        return Err("too deep".into());
    }
    skip_ws(c, at);
    match c.get(*at) {
        Some('{') => {
            *at += 1;
            out.push('{');
            skip_ws(c, at);
            if c.get(*at) == Some(&'}') {
                *at += 1;
                out.push('}');
                return Ok(());
            }
            loop {
                skip_ws(c, at);
                let mut raw = String::new();
                json_string(c, at, &mut raw)?;
                out.push_str(&restring(&raw)?);
                skip_ws(c, at);
                if c.get(*at) != Some(&':') {
                    return Err(format!("expected : at {at}"));
                }
                *at += 1;
                out.push(':');
                json_value(c, at, out, depth + 1)?;
                skip_ws(c, at);
                match c.get(*at) {
                    Some(',') => {
                        *at += 1;
                        out.push(',');
                    }
                    Some('}') => {
                        *at += 1;
                        out.push('}');
                        return Ok(());
                    }
                    _ => return Err(format!("expected , or }} at {at}")),
                }
            }
        }
        Some('[') => {
            *at += 1;
            out.push('[');
            skip_ws(c, at);
            if c.get(*at) == Some(&']') {
                *at += 1;
                out.push(']');
                return Ok(());
            }
            loop {
                json_value(c, at, out, depth + 1)?;
                skip_ws(c, at);
                match c.get(*at) {
                    Some(',') => {
                        *at += 1;
                        out.push(',');
                    }
                    Some(']') => {
                        *at += 1;
                        out.push(']');
                        return Ok(());
                    }
                    _ => return Err(format!("expected , or ] at {at}")),
                }
            }
        }
        Some('"') => {
            let mut raw = String::new();
            json_string(c, at, &mut raw)?;
            out.push_str(&restring(&raw)?);
            Ok(())
        }
        Some(_) => {
            let start = *at;
            while let Some(ch) = c.get(*at) {
                if matches!(ch, ',' | '}' | ']' | ' ' | '\t' | '\n' | '\r') {
                    break;
                }
                *at += 1;
            }
            let token: String = c[start..*at].iter().collect();
            let ok = matches!(token.as_str(), "true" | "false" | "null")
                || (!token.is_empty() && token.chars().all(|ch| ch.is_ascii_digit() || matches!(ch, '-' | '+' | '.' | 'e' | 'E')));
            if !ok {
                return Err(format!("not JSON: {token}"));
            }
            out.push_str(&token);
            Ok(())
        }
        None => Err("end of text".into()),
    }
}

/// Copies one JSON string token, quotes and escapes as written, into `raw`.
fn json_string(c: &[char], at: &mut usize, raw: &mut String) -> Result<(), String> {
    if c.get(*at) != Some(&'"') {
        return Err(format!("expected a string at {at}"));
    }
    raw.push('"');
    *at += 1;
    loop {
        match c.get(*at) {
            None => return Err("unterminated string".into()),
            Some('"') => {
                raw.push('"');
                *at += 1;
                return Ok(());
            }
            Some('\\') => {
                raw.push('\\');
                raw.push(*c.get(*at + 1).ok_or("bad escape")?);
                *at += 2;
            }
            Some(ch) => {
                raw.push(*ch);
                *at += 1;
            }
        }
    }
}

/// A JSON string token, decoded and written again with one escaping rule.
fn restring(raw: &str) -> Result<String, String> {
    let inner: Vec<char> = raw[1..raw.len() - 1].chars().collect();
    let mut units: Vec<u16> = Vec::new();
    let mut i = 0;
    while i < inner.len() {
        if inner[i] == '\\' {
            let e = inner.get(i + 1).ok_or("bad escape")?;
            match e {
                '"' => units.push('"' as u16),
                '\\' => units.push('\\' as u16),
                '/' => units.push('/' as u16),
                'b' => units.push(8),
                'f' => units.push(12),
                'n' => units.push(10),
                'r' => units.push(13),
                't' => units.push(9),
                'u' => {
                    let h: String = inner.get(i + 2..i + 6).ok_or("short \\u")?.iter().collect();
                    units.push(u16::from_str_radix(&h, 16).map_err(|_| "bad \\u")?);
                    i += 4;
                }
                _ => return Err(format!("bad escape \\{e}")),
            }
            i += 2;
        } else {
            let mut buf = [0u16; 2];
            units.extend_from_slice(inner[i].encode_utf16(&mut buf));
            i += 1;
        }
    }
    let s = String::from_utf16(&units).map_err(|_| "a lone surrogate".to_string())?;
    let mut out = String::new();
    crate::canonical::write_string(&s, &mut out);
    Ok(out)
}

// =============================================================================================
// 5. The BSON corpus (mongodb/specifications, source/bson-corpus/tests), pinned
// =============================================================================================

/// The commit the corpus was taken from, and the SHA-256 of each file. The corpus is NOT in
/// this repository: the specifications repository is licensed CC BY-NC-SA 3.0 US (its
/// README, "Licensing"), so putting it here is the owner's decision (TESTCASES.md). The
/// corpus tests read it from the folder named by CHOPMARK_TEST_BSON_CORPUS, and refuse any
/// file whose digest is not the pinned one.
pub const CORPUS_COMMIT: &str = "49d9ac24315a5d4b3d0ab367bdc42b4374dd5e6d";
pub const CORPUS_FILES: [(&str, &str); 31] = [
    ("array.json", "273a145c9ae42f58a969294fbb53981be207519705e8fc1214b807dcea98fc2b"),
    ("binary.json", "5cf98c884941932383010b224a56697a5c8f23299e93a2c5e4aa617e5425f8c9"),
    ("boolean.json", "da5a463244c2f5b30569ebf7dc0b50d15271835154b8ab6adddb3aa9d5ebb50d"),
    ("code.json", "41c26833f13de715aca52e87f8ff351e2ba589a9fee7ed6c9e51a1d28dc36032"),
    ("code_w_scope.json", "4654bb83fa01d0352e3d133030445c48185c51721683c854c6a553076ecbb608"),
    ("datetime.json", "c6b5b6cd5f1e8cf9cf8b8a496d0ef38fd1f0100da8147e59a41e3e91c6f06fc5"),
    ("dbpointer.json", "f97f9a05bd6c205c2735a40c0e242264efb1b98a67b8ee97b793be6ab83a783a"),
    ("dbref.json", "d25fae36d7870720710a2beadc3a13cec2cfcfa94ee32cf16e1fe852ee13a5cd"),
    ("decimal128-1.json", "204ce730a93b8c027cfb2adcff031c79bc48a372ae28d96eca587a525953da51"),
    ("decimal128-2.json", "6b7704af989d9198901ec7b4d037b420e9a686474e6f4c12e2b74beeee8b5791"),
    ("decimal128-3.json", "ee2ee29e68b3d8d99a372e80fab460b8e9c6861f8c535d7e8f00d623065dfa63"),
    ("decimal128-4.json", "7a3530d9958d71a1d15c4f9d010a83c76e2c52d1a3e8c2d45485ac8ce71ea935"),
    ("decimal128-5.json", "2915547d8e49bb27ed9ed4fef4afebddd096b1a352eb3c9a4b235ba4ed08fcd3"),
    ("decimal128-6.json", "627ade03fbb7e6ac3de62223717ce1acccfb62ac94f00df8b4283d72031e94c3"),
    ("decimal128-7.json", "fd1ab3de129be9c0ee1b2725da6d52874713f5a7840ede00d35763bbb64bbb2a"),
    ("document.json", "d295ce1fe4e936a08a5f01795fdffce39523d03b5120d1d6f8ed9d77e69f1035"),
    ("double.json", "f0bd130dbb89c3aa900033ab34401d5b055dabfcf534485488f478c97ef11c05"),
    ("int32.json", "4bf28eefa0cb2accd2fc3d1ae4a3778c14c4c6f9442683bbabeb38805d88eed5"),
    ("int64.json", "224d6332371cbb8ff3a1efc612419bf2de6db9cdb27397b8e58c56c2d2170f5c"),
    ("maxkey.json", "6c3aaccf108151fec849cf6fec69b94bc6b989cf894f45cb992e2d76d8acac91"),
    ("minkey.json", "521c1c3537f4104a2b0b514f5632ea3cebdb04802d2b442f3d9b8eb9ef687e04"),
    ("multi-type-deprecated.json", "4eb97ebae4590a7938eb51574859107a06f7b326c5c04d222fe9aa8f0b6fff86"),
    ("multi-type.json", "aebbd0074ed09830b38d40bb59c077d8abd9f3fea120958139e54573b3a03ae3"),
    ("null.json", "5399ec5216532ea420ee5f57acd12e58392c61e143ab28c0ec40ab11d5c0da3b"),
    ("oid.json", "94291575cc7c1f1338ced7d9e99ac0ed6e2c1a917a2ca2d559cbee131bbea45d"),
    ("regex.json", "39148147cbda9567e9210f2c2e0ee2e6037fd1f6acf109cc0b084cfff3be2728"),
    ("string.json", "5960c8a3ef1ca48d1f2b73186bef97c43992abd453edeed3239e2db56f2ca170"),
    ("symbol.json", "a39ddc6371c4011d14eb32a957b9be5dcfdfa550262092a5872aa56ff5720ab7"),
    ("timestamp.json", "c5ddf31a02ea2e317d7cfe61537a338959d9562ff20349d1327b1900c816c145"),
    ("top.json", "56a1c5ce73ccd30dd4fef636deafc47f18924da3c7e6fffff15448415b28b7ed"),
    ("undefined.json", "e07c68fae11a191825750de247867aa915997353573a0868b11ae3a3e9908570"),
];

/// Every corpus file, parsed, after its digest is checked. Panics, saying what to do, when
/// the folder is not given or a file is missing or different.
pub fn corpus() -> Vec<(&'static str, serde_json::Value)> {
    let dir = std::env::var("CHOPMARK_TEST_BSON_CORPUS").unwrap_or_else(|_| {
        panic!("Set CHOPMARK_TEST_BSON_CORPUS to a folder holding the BSON corpus of mongodb/specifications at commit {CORPUS_COMMIT} (TESTCASES.md, 'The BSON corpus').")
    });
    CORPUS_FILES
        .iter()
        .map(|(name, sha)| {
            let path = std::path::Path::new(&dir).join(name);
            let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            assert_eq!(hex(&crate::util::sha256(&bytes)), *sha, "{name} is not the file of commit {CORPUS_COMMIT}");
            (*name, serde_json::from_slice(&bytes).expect("corpus JSON"))
        })
        .collect()
}

/// The types plan 7.1 lets a document hold when it is to be changed, by the corpus's
/// `bson_type` (binary only for some subtypes; see tests_bson.rs).
pub const CHANGEABLE_TYPES: [&str; 13] = ["0x01", "0x02", "0x03", "0x04", "0x05", "0x07", "0x08", "0x09", "0x0A", "0x10", "0x12", "0x13", "0x00"];

#[cfg(test)]
mod kit_self_checks {
    // The kit's own tools, checked against values worked out by hand from the specifications.
    // These need nothing of the build and run as soon as the module is wired in.
    use super::*;

    #[test]
    fn the_kit_writes_bson_as_the_specification_and_the_corpus_do() {
        // {"a": 1} as int32: 0C000000 10 6100 01000000 00 (int32.json writes the same shape).
        assert_eq!(hex(&doc(&[("a", i32v(1))])), "0c0000001061000100000000");
        // double.json, "+1.0": 10000000016400000000000000F03F00
        assert_eq!(hex(&doc(&[("d", dbl(1.0))])), "10000000016400000000000000f03f00");
        // decimal128-1.json writes "1" as 18000000136400 01000000000000000000000000004030 00.
        assert_eq!(hex(&doc(&[("d", dec(false, 1, 0))])), "180000001364000100000000000000000000000000403000");
        // timestamp.json: {"$timestamp": {"t": 123456789, "i": 42}} is 100000001161002A00000015CD5B0700.
        assert_eq!(hex(&doc(&[("a", ts(123_456_789, 42))])), "100000001161002a00000015cd5b0700");
        // string.json, "Single character": 0E00000002610002000000620000
        assert_eq!(hex(&doc(&[("a", st("b"))])), "0e00000002610002000000620000");
        // array.json, "Single Element Array": 140000000461000C0000001030000A0000000000
        assert_eq!(hex(&doc(&[("a", arr(&[i32v(10)]))])), "140000000461000c0000001030000a0000000000");
        // binary.json, "subtype 0x00": 0F0000000578000200000000FFFF00
        assert_eq!(hex(&doc(&[("x", bin(0, &[0xff, 0xff]))])), "0f0000000578000200000000ffff00");
        assert_eq!(nested(3, false), doc(&[("a", sub(doc(&[("a", sub(doc(&[("x", i32v(1))])))])))]));
        assert_eq!(deep(3), nested(3, false));
        assert_eq!(deep(1), doc(&[("x", i32v(1))]));
        assert_eq!(nested(2, true), doc(&[("a", arr(&[i32v(1)]))]));
        assert_eq!(all_keys(&doc(&[("o", sub(doc(&[("k", arr(&[i32v(1)]))])))])), vec!["o", "o.k", "o.k[0]"]);
        assert!(oracle_changeable(&doc(&[("_id", i32v(1)), ("o", sub(doc(&[("r", regex("a", ""))])))])).is_err());
        assert!(oracle_changeable(&doc(&[("_id", i32v(1)), ("o", sub(doc(&[("k", arr(&[bin(4, &[0; 16])]))])))])).is_ok());
        assert_eq!(top_field(&doc(&[("a", st("b")), ("c", i64v(7))]), "c"), Some(i64v(7)));
    }

    #[test]
    fn the_normaliser_keeps_order_and_reads_escapes() {
        assert_eq!(norm_json("{ \"b\" : 1 , \"a\" : [ true , null ] }").unwrap(), "{\"b\":1,\"a\":[true,null]}");
        assert_eq!(norm_json("{\"a\":\"\\u00e9\\u0001\\/\"}").unwrap(), "{\"a\":\"é\\u0001/\"}");
        assert_eq!(norm_json("{\"a\":\"\\ud83d\\ude00\"}").unwrap(), "{\"a\":\"😀\"}");
        assert!(norm_json("{\"a\":\"\\ud800\"}").is_err(), "a lone surrogate is not text");
        assert!(norm_json("{\"a\":1} x").is_err());
        assert_eq!(json_keys("{\"b\":{\"y\":1,\"x\":2},\"a\":[{\"z\":1}],\"b\":3}").unwrap(), vec!["b", "b.y", "b.x", "a", "a.z", "b"]);
        assert_eq!(b64(b"\xff\xff"), "//8=");
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"abc"), "YWJj");
    }
}
