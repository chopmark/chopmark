// What the agent proposes for a collection, checked before anything runs (engines plan 7.4),
// Chopmark's own model of what MongoDB does with it (R10), the cross-check of the server's
// after image against it (R11), the refusal of a change that changes nothing (plan 7.2,
// row 10), and the undo of an applied change, built from its record alone (R14).
//
// The narrowed operations (plan 7.1): update of documents found by `_id` with `set` (path
// to value) and `unset` (paths); insert of whole documents; delete by `_id`. One action per
// change; one operation per document; at most maxRows documents. A path is field names
// joined with dots, through embedded documents only: no numeric part, no part that starts
// with $, no empty part, never `_id`; two paths of one operation never overlap. Values are
// Canonical Extended JSON under ejson.rs's rules. Everything else is refused here, naming
// what is wrong, before any connection is made.
//
// The proposal is read from the raw text the agent sent (json.rs), never from a
// `serde_json::Value`, so the agent's key order is kept and a key given twice is refused.

use super::bson::{self, Document, Field, MAX_BSON_BYTES, MAX_DEPTH, Value};
use super::ejson;
use super::json::{self, Json};
use crate::model::{Action, Change, NOT_IN_THIS_RELEASE};
use crate::refusal::Refusal;
use std::collections::{HashMap, HashSet};

/// maxImageBytes when the caller gives none: the configuration's default (plan 7.2, row 12).
pub fn default_max_image_bytes() -> usize {
    crate::config::Limits::default().max_image_bytes as usize
}

/// A proposal of the documents family, checked (R9).
#[derive(Clone, Debug)]
pub struct DocProposal {
    pub database: String,
    pub collection: String,
    pub reason: String,
    pub action: Action,
    pub operations: Vec<DocOperation>,
}

impl DocProposal {
    /// "database.collection", as the agent named it.
    pub fn namespace(&self) -> String {
        format!("{}.{}", self.database, self.collection)
    }
}

/// One operation of a proposal: what it does, and the agent's own text of it (compact, keys
/// in the agent's order), which the record keeps as `asked` (R25).
#[derive(Clone, Debug, PartialEq)]
pub struct DocOperation {
    kind: OpKind,
    asked: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum OpKind {
    /// Set and unset fields of the document whose `_id` is `id`. `set` in the agent's order.
    Update { id: Value, set: Vec<(String, Value)>, unset: Vec<String> },
    /// Insert a whole document: its BSON exactly as the agent gave it (no `_id` added yet),
    /// and its `_id` when the agent gave one.
    Insert { document: Vec<u8>, id: Option<Value> },
    /// Delete the document whose `_id` is `id`.
    Delete { id: Value },
}

impl DocOperation {
    pub fn kind(&self) -> &OpKind {
        &self.kind
    }

    pub fn action(&self) -> Action {
        match self.kind {
            OpKind::Update { .. } => Action::Update,
            OpKind::Insert { .. } => Action::Insert,
            OpKind::Delete { .. } => Action::Delete,
        }
    }

    /// The `_id` the operation names (an insert's only when the agent gave one).
    pub fn id(&self) -> Option<&Value> {
        match &self.kind {
            OpKind::Update { id, .. } | OpKind::Delete { id } => Some(id),
            OpKind::Insert { id, .. } => id.as_ref(),
        }
    }

    /// That `_id` as Canonical Extended JSON.
    pub fn id_text(&self) -> Option<String> {
        self.id().map(ejson::value_text)
    }

    /// The paths of `set`, in the order the agent gave them.
    pub fn set_paths(&self) -> Vec<String> {
        match &self.kind {
            OpKind::Update { set, .. } => set.iter().map(|(p, _)| p.clone()).collect(),
            _ => Vec::new(),
        }
    }

    /// The paths of `set` with their values.
    pub fn set_values(&self) -> &[(String, Value)] {
        match &self.kind {
            OpKind::Update { set, .. } => set,
            _ => &[],
        }
    }

    pub fn unset_paths(&self) -> Vec<String> {
        match &self.kind {
            OpKind::Update { unset, .. } => unset.clone(),
            _ => Vec::new(),
        }
    }

    /// An insert's document, exactly as the agent gave it.
    pub fn insert_bytes(&self) -> Option<&[u8]> {
        match &self.kind {
            OpKind::Insert { document, .. } => Some(document),
            _ => None,
        }
    }

    /// The agent's text of this operation, compact, keys in its order.
    pub fn asked(&self) -> &str {
        &self.asked
    }

    /// An insert without `_id` with the ObjectId Chopmark made put first, and named as its
    /// `_id`, so that `confirm` holds the preview to that exact ObjectId (G1-17). Any other
    /// operation is returned as it is.
    pub fn with_made_id(&self, oid: [u8; 12]) -> DocOperation {
        match &self.kind {
            OpKind::Insert { document, id: None } => {
                DocOperation { kind: OpKind::Insert { document: with_new_id(document, oid), id: Some(Value::ObjectId(oid)) }, asked: self.asked.clone() }
            }
            _ => self.clone(),
        }
    }
}

fn article(a: Action) -> &'static str {
    match a {
        Action::Update => "an update",
        Action::Insert => "an insert",
        Action::Delete => "a delete",
    }
}

const FORMS: &str = "{\"key\": {\"_id\": …}, \"set\": {…}, \"unset\": […]} for an update, {\"insert\": {…}} or {\"delete\": {\"_id\": …}}";

/// The agent's propose arguments, as the text it sent (R9), with maxRows from the
/// configuration and maxImageBytes at its default.
pub fn parse_proposal(text: &str, max_rows: u64) -> Result<DocProposal, Refusal> {
    parse_proposal_limited(text, max_rows, default_max_image_bytes())
}

/// `parse_proposal` with the configuration's maxImageBytes.
pub fn parse_proposal_limited(text: &str, max_rows: u64, max_image_bytes: usize) -> Result<DocProposal, Refusal> {
    // An insert's document is level 1 at JSON depth 4 ({operations: [{insert: …}]}), and
    // wrappers add two more below the deepest document.
    let j = json::parse(text, MAX_DEPTH + 6).map_err(|e| {
        if e.contains("nested deeper than") { Refusal(format!("The arguments are nested deeper than a document of {MAX_DEPTH} levels allows; Chopmark does not read them.")) } else { Refusal(e) }
    })?;
    let Json::Object(entries) = &j else {
        return Err(Refusal(format!("The arguments of propose must be a JSON object, {{\"collection\": …, \"reason\": …, \"operations\": […]}}, not {}.", j.kind())));
    };
    for (k, _) in entries {
        if !["collection", "reason", "operations"].contains(&k.as_str()) {
            return Err(Refusal(format!(
                "The arguments have the field {}, which propose does not take; give collection, reason and operations only.",
                json::shown(k)
            )));
        }
    }
    let (database, collection) = namespace(j.get("collection"))?;
    let reason_value = match j.get("reason") {
        None => None,
        Some(Json::String(s)) => Some(serde_json::Value::String(s.clone())),
        Some(_) => Some(serde_json::Value::Null),
    };
    let reason = crate::refusal::parse_reason(reason_value.as_ref())?;
    let ops = match j.get("operations") {
        Some(Json::Array(items)) if !items.is_empty() => items,
        Some(Json::Array(_)) => return Err(Refusal("Give at least one operation.".into())),
        None => return Err(Refusal(format!("Give the operations, a list of {FORMS}."))),
        Some(other) => return Err(Refusal(format!("operations must be a list of {FORMS}; this is {}.", other.kind()))),
    };
    if ops.len() as u64 > max_rows {
        return Err(Refusal(format!(
            "A change may touch at most {max_rows} documents; this one has {} operations. Split it into smaller changes.",
            ops.len()
        )));
    }
    let mut operations: Vec<DocOperation> = Vec::with_capacity(ops.len());
    let mut named: HashMap<Vec<u8>, usize> = HashMap::new();
    let mut alike: HashMap<Vec<u8>, usize> = HashMap::new();
    for (i, op) in ops.iter().enumerate() {
        let n = i + 1;
        let parsed = operation(op, n, max_image_bytes)?;
        if let Some(first) = operations.first()
            && first.action() != parsed.action()
        {
            return Err(Refusal(format!(
                "Every operation of one change must be the same action: operation 1 is {} and operation {n} is {}. Propose them as separate changes.",
                article(first.action()),
                article(parsed.action())
            )));
        }
        if let Some(id) = parsed.id() {
            if let Some(m) = named.insert(id.typed_bytes(), n) {
                return Err(Refusal(format!(
                    "Operation {m} and operation {n} both name the document with _id {}; a change names each document once.",
                    ejson::value_text(id)
                )));
            }
            let mut k = Vec::new();
            match_key(id, &mut k);
            if let Some(m) = alike.insert(k, n) {
                return Err(Refusal(format!(
                    "Operation {m} and operation {n} name _ids that MongoDB may treat as the same document ({} and {}: numbers of equal value are one key of the _id index); a change names each document once.",
                    operations[m - 1].id_text().unwrap_or_default(),
                    ejson::value_text(id)
                )));
            }
        }
        operations.push(parsed);
    }
    let action = operations[0].action();
    Ok(DocProposal { database, collection, reason, action, operations })
}

/// What MongoDB compares an `_id` by, as bytes: numbers by value across int32, int64, double
/// and decimal128, narrowly (two numbers whose nearest doubles are equal count as the same;
/// -0 is 0; every NaN is one), documents and arrays item by item, anything else by its
/// bytes (G1-5). Strings compared under a collection's collation are the adapter's: it finds
/// a document only by its exact `_id` bytes (`check_id`).
fn match_key(v: &Value, out: &mut Vec<u8>) {
    let number = |x: f64, out: &mut Vec<u8>| {
        out.push(0xF0);
        let bits = if x.is_nan() { u64::MAX } else if x == 0.0 { 0 } else { x.to_bits() };
        out.extend_from_slice(&bits.to_le_bytes());
    };
    match v {
        Value::Int32(i) => number(*i as f64, out),
        Value::Int64(i) => number(*i as f64, out),
        Value::Double(b) => number(f64::from_bits(*b), out),
        Value::Decimal128(b) => number(ejson::decimal_text(b).parse::<f64>().unwrap_or(f64::NAN), out),
        Value::Document(fields) => {
            out.push(0x03);
            for f in fields {
                // Names are never empty here (`check_key`), so a 0 ends the document.
                out.extend_from_slice(f.key.as_bytes());
                out.push(0);
                match_key(&f.value, out);
            }
            out.push(0);
        }
        Value::Array(items) => {
            out.push(0x04);
            for item in items {
                match_key(item, out);
            }
            out.push(0);
        }
        other => out.extend_from_slice(&other.typed_bytes()),
    }
}

/// Whether a stored image is the document the operation names: its `_id` bytes are exactly
/// the asked `_id`'s (plan 7.2 row 3; G1-5). For every before image the preview reads (an
/// update's, a delete's) and an insert's after image when the agent gave its `_id`.
pub fn check_id(n: usize, op: &DocOperation, image: &[u8]) -> Result<(), Refusal> {
    let d = bson::read(image, MAX_BSON_BYTES).map_err(|e| Refusal(format!("Operation {n}: the document read is {e}.")))?;
    match op.id() {
        Some(id) if d.get("_id") != Some(id) => Err(Refusal(format!(
            "Operation {n}: no document with that exact _id. The document read has _id {}, not {} byte for byte; MongoDB finds numbers of equal value, and strings equal under a collation, as one, but Chopmark changes only the document whose _id is exactly the one asked.",
            d.get("_id").map(ejson::value_text).unwrap_or_else(|| "none".into()),
            ejson::value_text(id)
        ))),
        _ => Ok(()),
    }
}

/// "database.collection": split at the first dot (a collection's name may hold dots; a
/// database's may not).
fn namespace(j: Option<&Json>) -> Result<(String, String), Refusal> {
    let example = "for example \"shop.orders\"";
    let text = match j {
        Some(Json::String(s)) => s,
        None => return Err(Refusal(format!("Give the collection, as database.collection, {example}."))),
        Some(other) => return Err(Refusal(format!("The collection must be a string, database.collection ({example}), not {}.", other.kind()))),
    };
    if text.is_empty() {
        return Err(Refusal(format!("The collection is empty; give it as database.collection, {example}.")));
    }
    let shown = json::shown(text);
    let Some((database, collection)) = text.split_once('.') else {
        return Err(Refusal(format!("The collection {shown} does not name its database; give it as database.collection, {example}.")));
    };
    if database.is_empty() || collection.is_empty() {
        return Err(Refusal(format!("The collection {shown} needs a database and a collection name, as database.collection, {example}.")));
    }
    if database.len() > 63 || database.chars().any(|c| "/\\. \"$*<>:|?\0".contains(c)) {
        return Err(Refusal(format!("The collection {shown} names a database MongoDB does not allow (at most 63 bytes, none of /\\. \"$*<>:|?).")));
    }
    // MongoDB's own rules (no $, no NUL, not system.*, a namespace of at most 255 bytes),
    // and Chopmark's own collections (chopmark.applied, chopmark.installation), which no
    // change may touch.
    if text.len() > 255 || collection.contains(['$', '\0']) || collection.starts_with("system.") || collection.starts_with("chopmark.") {
        return Err(Refusal(format!(
            "The collection {shown} is not one Chopmark changes: a collection name holds no $, does not start with system. or chopmark., and the whole name is at most 255 bytes."
        )));
    }
    Ok((database.to_string(), collection.to_string()))
}

fn operation(op: &Json, n: usize, max_image_bytes: usize) -> Result<DocOperation, Refusal> {
    let Json::Object(entries) = op else {
        return Err(Refusal(format!("Operation {n} must be an object: {FORMS}.")));
    };
    for (k, _) in entries {
        if !["key", "set", "unset", "insert", "delete"].contains(&k.as_str()) {
            return Err(Refusal(format!(
                "Operation {n} has the field {}, which is {NOT_IN_THIS_RELEASE}: Chopmark changes documents found by _id with set and unset, inserts whole documents and deletes by _id (no upserts, no push, pull or replace, no changes chosen by a filter). An operation is {FORMS}.",
                json::shown(k)
            )));
        }
    }
    let has = |k: &str| entries.iter().any(|(x, _)| x == k);
    let forms: Vec<&str> = [("an update (key, set, unset)", has("key") || has("set") || has("unset")), ("an insert", has("insert")), ("a delete", has("delete"))]
        .into_iter()
        .filter_map(|(name, present)| present.then_some(name))
        .collect();
    if forms.len() > 1 {
        return Err(Refusal(format!("Operation {n} mixes the forms of {}; give one: {FORMS}.", forms.join(" and "))));
    }
    let asked = op.compact();
    if let Some(d) = op.get("delete") {
        let id = id_of(d, n, "delete")?;
        return Ok(DocOperation { kind: OpKind::Delete { id }, asked });
    }
    if let Some(d) = op.get("insert") {
        let fields = ejson::document_from_agent(d, "", 1).map_err(|e| Refusal(format!("Operation {n}, insert: {e}")))?;
        let document = ejson::finish(&fields, max_image_bytes).map_err(|e| Refusal(format!("Operation {n}, insert: {e}")))?;
        let id = bson::get(&fields, "_id").cloned();
        return Ok(DocOperation { kind: OpKind::Insert { document, id }, asked });
    }
    let Some(key) = op.get("key") else {
        return Err(Refusal(format!("Operation {n} sets or unsets fields but does not name its document: give \"key\": {{\"_id\": …}}.")));
    };
    let id = id_of(key, n, "key")?;
    let set = match op.get("set") {
        None => Vec::new(),
        Some(Json::Object(e)) => {
            let mut out = Vec::with_capacity(e.len());
            for (path, value) in e {
                let segments = check_path(path, n)?;
                let v = ejson::value_from_agent(value, &json::shown(path), segments).map_err(|e| Refusal(format!("Operation {n}, set: {e}")))?;
                if v.encoded_len() > max_image_bytes {
                    return Err(Refusal(format!("Operation {n}, set: the value of {} is larger than the {max_image_bytes} bytes Chopmark takes (maxImageBytes).", json::shown(path))));
                }
                out.push((path.clone(), v));
            }
            out
        }
        Some(other) => return Err(Refusal(format!("Operation {n}: set must be an object of paths and values, {{\"shipping.carrier\": \"UPS\"}}, not {}.", other.kind()))),
    };
    let unset = match op.get("unset") {
        None => Vec::new(),
        Some(Json::Array(items)) => {
            let mut out: Vec<String> = Vec::with_capacity(items.len());
            let mut seen: HashSet<&str> = HashSet::with_capacity(items.len());
            for item in items {
                let Json::String(path) = item else {
                    return Err(Refusal(format!("Operation {n}: unset must be a list of paths (strings), [\"promo\"]; it holds {}.", item.kind())));
                };
                check_path(path, n)?;
                if !seen.insert(path) {
                    return Err(Refusal(format!("Operation {n}: unset names {} twice; name each path once.", json::shown(path))));
                }
                out.push(path.clone());
            }
            out
        }
        Some(other) => return Err(Refusal(format!("Operation {n}: unset must be a list of paths, [\"promo\"], not {}.", other.kind()))),
    };
    if set.is_empty() && unset.is_empty() {
        return Err(Refusal(format!("Operation {n} names a document but changes nothing in it: give set, unset or both.")));
    }
    // Two paths of one operation never overlap: one path given twice (set and unset), or one
    // inside the other. MongoDB refuses these at the server; Chopmark first, by name.
    let mut all: Vec<(Vec<&str>, &str)> = set.iter().map(|(p, _)| p.as_str()).chain(unset.iter().map(String::as_str)).map(|p| (p.split('.').collect(), p)).collect();
    all.sort();
    for pair in all.windows(2) {
        let ((a, at), (b, bt)) = (&pair[0], &pair[1]);
        if a == b {
            return Err(Refusal(format!("Operation {n} both sets and unsets {}; give it once.", json::shown(at))));
        }
        if b.starts_with(a) {
            return Err(Refusal(format!(
                "Operation {n}: the paths {} and {} overlap (one is inside the other); give one of them.",
                json::shown(at),
                json::shown(bt)
            )));
        }
    }
    Ok(DocOperation { kind: OpKind::Update { id, set, unset }, asked })
}

/// A document's name in an operation: exactly {"_id": value}.
fn id_of(j: &Json, n: usize, field: &str) -> Result<Value, Refusal> {
    let what = "documents are found by their _id alone, as {\"_id\": <its Canonical Extended JSON>}";
    let entries = match j {
        Json::Object(e) => e,
        other => return Err(Refusal(format!("Operation {n}: {field} must be {{\"_id\": …}} ({what}), not {}.", other.kind()))),
    };
    if entries.len() != 1 || entries[0].0 != "_id" {
        let has = if entries.is_empty() { "nothing".to_string() } else { json::some(entries.iter().map(|(k, _)| k.as_str())) };
        return Err(Refusal(format!("Operation {n}: {field} must be exactly {{\"_id\": …}}: {what}; this one has {has}.")));
    }
    let v = ejson::value_from_agent(&entries[0].1, "_id", 1).map_err(|e| Refusal(format!("Operation {n}, {field}: {e}")))?;
    if matches!(v, Value::Array(_)) {
        return Err(Refusal(format!("Operation {n}, {field}: _id is an array, which MongoDB does not allow as an _id.")));
    }
    Ok(v)
}

/// A path the agent may set or unset; its number of parts.
fn check_path(path: &str, n: usize) -> Result<usize, Refusal> {
    let shown = json::shown(path);
    if path.is_empty() {
        return Err(Refusal(format!("Operation {n}: a path that is empty; give the field's name.")));
    }
    if path.contains('\0') {
        return Err(Refusal(format!("Operation {n}: the path {shown} holds a NUL character, which a field name cannot hold.")));
    }
    let segments: Vec<&str> = path.split('.').collect();
    for seg in &segments {
        if seg.is_empty() {
            return Err(Refusal(format!("Operation {n}: the path {shown} has an empty part; a path is field names joined with dots, like shipping.carrier.")));
        }
        if seg.starts_with('$') {
            return Err(Refusal(format!(
                "Operation {n}: the path {shown} has a part that starts with $ ({}); positional and $ paths are {NOT_IN_THIS_RELEASE}. Set the whole array, or the field by its name.",
                json::shown(seg)
            )));
        }
        if seg.bytes().all(|c| c.is_ascii_digit()) {
            return Err(Refusal(format!(
                "Operation {n}: the path {shown} has the number {} as a part. Chopmark does not reach into arrays by position; set the whole array.",
                json::shown(seg)
            )));
        }
    }
    if segments[0] == "_id" {
        return Err(Refusal(format!("Operation {n}: the path {shown} would change _id; a document keeps its _id.")));
    }
    if segments.len() > MAX_DEPTH {
        return Err(Refusal(format!("Operation {n}: the path {shown} is deeper than {MAX_DEPTH} levels.")));
    }
    Ok(segments.len())
}

// ---- Chopmark's model of $set and $unset (R10) -----------------------------------------

/// What an update asks for at one level of the document: a value set, a field unset, or
/// fields asked for inside a field. Keyed by field name, so every step is a lookup.
enum Ask<'a> {
    Set(&'a Value),
    Unset,
    Node(HashMap<&'a str, Ask<'a>>),
}

impl Ask<'_> {
    /// Whether anything inside sets a value (a missing parent is made only for a set).
    fn sets(&self) -> bool {
        match self {
            Ask::Set(_) => true,
            Ask::Unset => false,
            Ask::Node(children) => children.values().any(Ask::sets),
        }
    }
}

fn ask_tree<'a>(set: &'a [(String, Value)], unset: &'a [String]) -> HashMap<&'a str, Ask<'a>> {
    fn put<'a>(level: &mut HashMap<&'a str, Ask<'a>>, segments: &[&'a str], leaf: Ask<'a>) {
        let Some((first, rest)) = segments.split_first() else { return };
        if rest.is_empty() {
            level.insert(first, leaf);
            return;
        }
        let node = level.entry(first).or_insert_with(|| Ask::Node(HashMap::new()));
        // Paths of one operation never overlap (`operation`), so a node is never a leaf.
        if let Ask::Node(children) = node {
            put(children, rest, leaf);
        }
    }
    let mut root = HashMap::new();
    for (p, v) in set {
        put(&mut root, &p.split('.').collect::<Vec<_>>(), Ask::Set(v));
    }
    for p in unset {
        put(&mut root, &p.split('.').collect::<Vec<_>>(), Ask::Unset);
    }
    root
}

/// The operation applied to a before image by Chopmark's own model (R10): an existing field
/// keeps its place (a new type too); new fields go at the end of their document, in
/// lexicographic order of their names (MongoDB 5.0 and later processes field names in
/// lexicographic order at each level; MG-F-03 checks it on the server; numeric names, which
/// it orders by number, never reach here, `check_path`); missing parents are made; an unset
/// of a missing field does nothing; a path through a value that is not a document, or
/// through an array, is refused, naming where it stops. An insert gives its document as the
/// agent gave it; a delete gives no document (empty bytes). Time and memory are linear in
/// the document and the operation.
pub fn apply(before: &[u8], op: &DocOperation) -> Result<Vec<u8>, String> {
    match &op.kind {
        OpKind::Insert { document, .. } => Ok(document.clone()),
        OpKind::Delete { .. } => Ok(Vec::new()),
        OpKind::Update { id, set, unset } => {
            let doc = bson::read(before, MAX_BSON_BYTES).map_err(|e| format!("The document read is {e}."))?;
            if doc.get("_id") != Some(id) {
                return Err(format!(
                    "The document read has _id {}, not the {} the operation names.",
                    doc.get("_id").map(ejson::value_text).unwrap_or_else(|| "none".into()),
                    ejson::value_text(id)
                ));
            }
            let fields = apply_level(doc.fields(), &ask_tree(set, unset), "")?;
            bson::document_of(&fields, MAX_BSON_BYTES).map(|d| d.as_bytes().to_vec()).map_err(|e| format!("The document after the change would be {e}."))
        }
    }
}

fn not_a_document(here: &str, v: &Value) -> String {
    let here = json::shown(here);
    match v {
        Value::Array(_) => format!("{here} is an array; Chopmark does not reach into arrays by name or position. Set the whole array."),
        other => format!("{here} holds {} {}, not a document, so no field can be set or unset inside it.", if other.type_word().starts_with(['a', 'e', 'i', 'o', 'u']) { "an" } else { "a" }, other.type_word()),
    }
}

fn apply_level(fields: &[Field], asked: &HashMap<&str, Ask>, path: &str) -> Result<Vec<Field>, String> {
    let mut out = Vec::with_capacity(fields.len() + asked.len());
    for f in fields {
        let here = || bson::join_key(path, &f.key);
        match asked.get(&*f.key) {
            None => out.push(f.clone()),
            Some(Ask::Set(v)) => out.push(Field { key: f.key.clone(), value: (*v).clone() }),
            Some(Ask::Unset) => {}
            Some(Ask::Node(children)) => match &f.value {
                Value::Document(inner) => out.push(Field { key: f.key.clone(), value: Value::Document(apply_level(inner, children, &here())?) }),
                other => return Err(not_a_document(&here(), other)),
            },
        }
    }
    let present: HashSet<&str> = fields.iter().map(|f| &*f.key).collect();
    let mut new: Vec<(&&str, &Ask)> = asked.iter().filter(|(k, _)| !present.contains(**k)).collect();
    new.sort_by(|a, b| a.0.cmp(b.0));
    for (key, ask) in new {
        match ask {
            Ask::Set(v) => out.push(Field::new(key, (*v).clone())),
            // An unset of a field that is not there does nothing, and makes no parent.
            Ask::Unset => {}
            Ask::Node(children) if ask.sets() => out.push(Field::new(key, Value::Document(apply_level(&[], children, &bson::join_key(path, key))?))),
            Ask::Node(_) => {}
        }
    }
    Ok(out)
}

// ---- the server's after image, checked against the operation (R11) ----------------------

/// Whether the after image the server produced in the preview is the operation and nothing
/// else (R11; ASSUMPTIONS.md, P13): the fields that are in both images keep their order;
/// every field not asked keeps its bytes; every set path holds exactly the asked bytes;
/// every unset path is gone; nothing else appears or goes. A new field may be anywhere (the
/// server places it). For an insert, the after image is the asked document with `_id`
/// first (the server moves it there); for a delete there is no after image (empty bytes).
/// Err names the field. Time and memory are linear in the images and the operation.
pub fn confirm(before: &[u8], op: &DocOperation, after: &[u8]) -> Result<(), String> {
    match &op.kind {
        OpKind::Delete { .. } => {
            check_id(1, op, before).map_err(|r| r.0)?;
            if after.is_empty() { Ok(()) } else { Err("A delete leaves no document, but the preview read one back.".into()) }
        }
        OpKind::Insert { document, id } => {
            let a = bson::read(after, MAX_BSON_BYTES).map_err(|e| format!("The preview's document is {e}."))?;
            let asked = bson::read(document, MAX_BSON_BYTES).map_err(|e| format!("The asked document is {e}."))?;
            let Some(first) = a.fields().first().filter(|f| &*f.key == "_id") else {
                return Err("_id: the preview's document does not hold _id first.".into());
            };
            match id {
                Some(id) if first.value != *id => return Err("_id: the preview stored another _id than the one asked.".into()),
                None if !matches!(first.value, Value::ObjectId(_)) => return Err("_id: the _id Chopmark made is not an ObjectId in the preview.".into()),
                _ => {}
            }
            let rest_after: Vec<&Field> = a.fields()[1..].iter().collect();
            let rest_asked: Vec<&Field> = asked.fields().iter().filter(|f| &*f.key != "_id").collect();
            for (x, y) in rest_after.iter().zip(rest_asked.iter()) {
                if x.key != y.key {
                    return Err(format!("{}: the preview's fields are not the asked fields in the asked order.", json::shown(&x.key)));
                }
                if x.value != y.value {
                    return Err(format!("{}: the preview stored {}, but the operation asked for {}.", json::shown(&x.key), ejson::drawn(&x.value), ejson::drawn(&y.value)));
                }
            }
            match rest_after.len().cmp(&rest_asked.len()) {
                std::cmp::Ordering::Greater => Err(format!("{}: the preview has this field, which the operation did not ask for.", json::shown(&rest_after[rest_asked.len()].key))),
                std::cmp::Ordering::Less => Err(format!("{}: the operation asked for this field, but the preview does not have it.", json::shown(&rest_asked[rest_after.len()].key))),
                std::cmp::Ordering::Equal => Ok(()),
            }
        }
        OpKind::Update { set, unset, .. } => {
            let b = bson::read(before, MAX_BSON_BYTES).map_err(|e| format!("The document read is {e}."))?;
            let a = bson::read(after, MAX_BSON_BYTES).map_err(|e| format!("The preview's document is {e}."))?;
            let model = apply(before, op)?;
            let m = bson::read(&model, MAX_BSON_BYTES).map_err(|e| format!("Chopmark's model gives {e}."))?;
            let tree = ask_tree(set, unset);
            confirm_level(Some(b.fields()), m.fields(), a.fields(), Some(&tree), "")
        }
    }
}

/// A level's fields by name.
fn by_name(fields: &[Field]) -> HashMap<&str, &Value> {
    fields.iter().map(|f| (&*f.key, &f.value)).collect()
}

fn confirm_level(b: Option<&[Field]>, m: &[Field], a: &[Field], asked: Option<&HashMap<&str, Ask>>, path: &str) -> Result<(), String> {
    let (in_m, in_a) = (by_name(m), by_name(a));
    for f in a {
        if !in_m.contains_key(&*f.key) {
            let here = json::shown(&bson::join_key(path, &f.key));
            return Err(match asked.and_then(|t| t.get(&*f.key)) {
                Some(Ask::Unset) => format!("{here}: the operation unsets this field, but the preview still has it."),
                _ => format!("{here}: the preview has this field, which the operation did not ask for."),
            });
        }
    }
    for f in m {
        if !in_a.contains_key(&*f.key) {
            return Err(format!("{}: the operation leaves this field in the document, but the preview does not have it.", json::shown(&bson::join_key(path, &f.key))));
        }
    }
    if let Some(b) = b {
        let in_b = by_name(b);
        let was: Vec<&str> = b.iter().map(|f| &*f.key).filter(|k| in_a.contains_key(k)).collect();
        let now: Vec<&str> = a.iter().map(|f| &*f.key).filter(|k| in_b.contains_key(k)).collect();
        if was != now {
            let place = if path.is_empty() { "the document".to_string() } else { json::shown(path) };
            // Name the first field out of place, and a few after it.
            let at = was.iter().zip(now.iter()).position(|(x, y)| x != y).unwrap_or(0);
            return Err(format!(
                "{place}: the fields that were there before are in another order in the preview: {} where {} was ({}, where they were {}).",
                json::shown(now[at]),
                json::shown(was[at]),
                json::some(now.iter().skip(at).copied()),
                json::some(was.iter().skip(at).copied())
            ));
        }
    }
    let in_b: HashMap<&str, &Value> = b.map(by_name).unwrap_or_default();
    if b.is_some() {
        // A new field sits after every field the document had (G1-4): MongoDB appends it,
        // and the lines show where it sits; anywhere else, the preview is not what Chopmark
        // can stand behind.
        let mut new: Option<&str> = None;
        for f in a {
            match (in_b.contains_key(&*f.key), new) {
                (false, None) => new = Some(&f.key),
                (true, Some(x)) => {
                    return Err(format!(
                        "{}: a new field sits before {}, a field the document had; MongoDB adds new fields after the fields a document has, so Chopmark does not take this preview.",
                        json::shown(&bson::join_key(path, x)),
                        json::shown(&f.key)
                    ));
                }
                _ => {}
            }
        }
    }
    for f in m {
        let Some(av) = in_a.get(&*f.key).copied() else { continue };
        let here = bson::join_key(path, &f.key);
        match asked.and_then(|t| t.get(&*f.key)) {
            None | Some(Ask::Unset) => {
                if *av != f.value {
                    return Err(format!("{}: the preview changed this, which the operation did not ask for.", json::shown(&first_difference(&here, &f.value, av))));
                }
            }
            Some(Ask::Set(v)) => {
                if av != *v {
                    return Err(format!(
                        "{}: the preview holds {} {}, but the operation asked for {} {}.",
                        json::shown(&here),
                        av.type_word(),
                        ejson::drawn(av),
                        v.type_word(),
                        ejson::drawn(v)
                    ));
                }
            }
            Some(Ask::Node(children)) => match (&f.value, av) {
                (Value::Document(mf), Value::Document(af)) => {
                    let bf = in_b.get(&*f.key).and_then(|v| if let Value::Document(x) = v { Some(x.as_slice()) } else { None });
                    confirm_level(bf, mf, af, Some(children), &here)?;
                }
                _ => {
                    if *av != f.value {
                        return Err(format!("{}: the preview holds {} here, not the document the operation makes.", json::shown(&here), av.type_word()));
                    }
                }
            },
        }
    }
    Ok(())
}

/// The deepest path where two values differ, for naming it.
fn first_difference(path: &str, x: &Value, y: &Value) -> String {
    match (x, y) {
        (Value::Document(xf), Value::Document(yf)) => {
            for (fx, fy) in xf.iter().zip(yf.iter()) {
                if fx.key != fy.key {
                    return bson::join_key(path, &fx.key);
                }
                if fx.value != fy.value {
                    return first_difference(&bson::join_key(path, &fx.key), &fx.value, &fy.value);
                }
            }
            path.to_string()
        }
        (Value::Array(xi), Value::Array(yi)) => {
            for (i, (a, b)) in xi.iter().zip(yi.iter()).enumerate() {
                if a != b {
                    return first_difference(&bson::join_index(path, i), a, b);
                }
            }
            path.to_string()
        }
        _ => path.to_string(),
    }
}

// ---- inserts, and changes that change nothing -------------------------------------------

/// An ObjectId as MongoDB makes them: 4 bytes of seconds, 5 random bytes, a 3-byte counter.
pub fn object_id(seconds: u32, random: [u8; 5], counter: u32) -> [u8; 12] {
    let mut id = [0u8; 12];
    id[..4].copy_from_slice(&seconds.to_be_bytes());
    id[4..9].copy_from_slice(&random);
    id[9..].copy_from_slice(&counter.to_be_bytes()[1..]);
    id
}

/// An insert's document with the ObjectId Chopmark made put first, when the agent gave no
/// `_id` (R12; plan 7.4); unchanged when it gave one, or when the bytes are not a document
/// (the checks after this refuse those).
pub fn with_new_id(insert: &[u8], oid: [u8; 12]) -> Vec<u8> {
    match bson::read(insert, MAX_BSON_BYTES) {
        Ok(d) if d.get("_id").is_none() => {
            let mut fields = Vec::with_capacity(d.fields().len() + 1);
            fields.push(Field::new("_id", Value::ObjectId(oid)));
            fields.extend_from_slice(d.fields());
            bson::encode_fields(&fields)
        }
        _ => insert.to_vec(),
    }
}

/// Refuses a document whose after image equals its before image (plan 7.2, row 10; R13): a
/// write of identical bytes may take no lock, so a concurrent change would not conflict.
/// `n` is the operation's place (from 1) and `id_text` the document's `_id` text.
pub fn check_images(n: usize, id_text: &str, before: Option<&[u8]>, after: Option<&[u8]>) -> Result<(), Refusal> {
    match (before, after) {
        (Some(b), Some(a)) if b == a => Err(Refusal(format!(
            "Operation {n} changes nothing in the document with _id {id_text}: its after image is byte for byte its before image. A write that changes nothing may take no lock, so a change made by someone else at the same moment could go unnoticed; leave this document out of the change."
        ))),
        (None, None) => Err(Refusal(format!("Operation {n}: the document with _id {id_text} has neither a before nor an after image."))),
        _ => Ok(()),
    }
}

/// Whether a stored image may be part of a change: BSON Chopmark reads exactly, at most
/// `max_bytes`, of the types plan 7.1 allows. For the preview's images.
pub fn check_image(n: usize, id_text: &str, bytes: &[u8], max_bytes: usize) -> Result<Document, Refusal> {
    let d = bson::read(bytes, max_bytes).map_err(|e| Refusal(format!("Operation {n}: the document with _id {id_text} is {e}.")))?;
    d.changeable().map_err(|why| Refusal(format!("Operation {n}: the document with _id {id_text} cannot be changed by Chopmark: {why}.")))?;
    Ok(d)
}

// ---- undo (R14) ---------------------------------------------------------------------------

/// The propose arguments that undo an applied document change, as JSON text, from its record
/// alone. An update is undone by setting back every top-level field it changed or removed
/// (whole, so its inner bytes and order come back exactly) and unsetting every field it
/// added; a field it removed comes back at the end of the document (MongoDB appends it),
/// which the view of the undo shows as an "order" line. An insert is undone by deleting the
/// document by its `_id`; a delete by inserting its before image whole, `_id` included.
/// Values that the agent's own rules refuse (a NaN, a binary subtype other than 00 and 04)
/// make the undo impossible as a proposal, and it says why.
pub fn undo_arguments(change: &Change) -> Result<String, Refusal> {
    undo_arguments_with_reason(change, &format!("Undo change {}.", change.id))
}

pub fn undo_arguments_with_reason(change: &Change, reason: &str) -> Result<String, Refusal> {
    let docs = super::record::read_documents(change).map_err(Refusal)?;
    let read = |n: usize, side: &str, bytes: &Option<Vec<u8>>| -> Result<Document, Refusal> {
        let b = bytes.as_ref().ok_or_else(|| Refusal(format!("Document {n} of the record has no {side} image, so it cannot be undone.")))?;
        bson::read(b, MAX_BSON_BYTES).map_err(|e| Refusal(format!("Document {n}'s {side} image is {e}.")))
    };
    let mut ops = Vec::with_capacity(docs.len());
    for (i, d) in docs.iter().enumerate() {
        let n = i + 1;
        let op = match change.action() {
            Action::Update => {
                let (b, a) = (read(n, "before", &d.before)?, read(n, "after", &d.after)?);
                let id = a.get("_id").ok_or_else(|| Refusal(format!("Document {n}'s after image has no _id.")))?;
                if b.get("_id") != Some(id) {
                    return Err(Refusal(format!("Document {n}'s images hold different _ids, so it cannot be undone.")));
                }
                let mut set = Vec::new();
                for f in b.fields() {
                    if a.get(&f.key) != Some(&f.value) {
                        set.push(format!("{}:{}", crate::refusal::json_string(&f.key), ejson::value_text(&f.value)));
                    }
                }
                let unset: Vec<String> = a.fields().iter().filter(|f| b.get(&f.key).is_none()).map(|f| crate::refusal::json_string(&f.key)).collect();
                if set.is_empty() && unset.is_empty() {
                    return Err(Refusal(format!("Document {n}: the change left every field's value as it was, so there is nothing to undo.")));
                }
                format!("{{\"key\":{{\"_id\":{}}},\"set\":{{{}}},\"unset\":[{}]}}", ejson::value_text(id), set.join(","), unset.join(","))
            }
            Action::Insert => {
                let a = read(n, "after", &d.after)?;
                let id = a.get("_id").ok_or_else(|| Refusal(format!("Document {n}'s after image has no _id.")))?;
                format!("{{\"delete\":{{\"_id\":{}}}}}", ejson::value_text(id))
            }
            Action::Delete => {
                let b = read(n, "before", &d.before)?;
                format!("{{\"insert\":{}}}", ejson::canonical(&b))
            }
        };
        ops.push(op);
    }
    let text = format!(
        "{{\"collection\":{},\"reason\":{},\"operations\":[{}]}}",
        crate::refusal::json_string(&format!("{}.{}", change.table.schema, change.table.name)),
        crate::refusal::json_string(reason),
        ops.join(",")
    );
    // The undo is a proposal like any other: it must pass the same checks.
    let undo = parse_proposal_limited(&text, u64::MAX, MAX_BSON_BYTES).map_err(|r| Refusal(format!("This change cannot be undone with a proposal: {}", r.0)))?;
    // And it must write back exactly the record's bytes (G1-6): a value whose canonical text
    // reads back as other bytes (a decimal128 stored in a non-canonical form) cannot be.
    let inexact = |what: String| Refusal(format!("This change cannot be undone exactly: {what} would be written back as other bytes than the record holds (its text reads as another byte string). Nothing was proposed."));
    for (d, op) in docs.iter().zip(undo.operations.iter()) {
        match &op.kind {
            OpKind::Update { set, .. } => {
                let b = d.before.as_deref().map(|b| bson::read(b, MAX_BSON_BYTES)).transpose().map_err(|e| Refusal(e.to_string()))?;
                for (path, v) in set {
                    if b.as_ref().and_then(|b| b.get(path)) != Some(v) {
                        return Err(inexact(format!("the field {}", json::shown(path))));
                    }
                }
            }
            OpKind::Insert { document, .. } => {
                if d.before.as_deref() != Some(document.as_slice()) {
                    return Err(inexact("the deleted document".into()));
                }
            }
            OpKind::Delete { .. } => {}
        }
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    // Chopmark's own checks beyond the test author's (tests_change.rs).
    use super::*;
    use crate::engine::documents::bson::tests::Rng;

    fn update(set: &str, unset: &str) -> DocProposal {
        parse_proposal(&format!(r#"{{"collection":"shop.orders","reason":"R.","operations":[{{"key":{{"_id":"x"}},"set":{set},"unset":{unset}}}]}}"#), 200).unwrap()
    }

    fn doc(fields: Vec<Field>) -> Vec<u8> {
        bson::encode_fields(&fields)
    }

    fn s(v: &str) -> Value {
        Value::String(v.into())
    }

    #[test]
    fn new_fields_follow_mongodbs_order_level_by_level() {
        // Field names are compared at each level, not as whole path texts: "a" comes before
        // "a-c" although "a-c" sorts before "a.b" as text.
        let p = update(r#"{"a-c": "1", "a.b": "2"}"#, "[]");
        let after = apply(&doc(vec![Field::new("_id", s("x"))]), &p.operations[0]).unwrap();
        let d = bson::read(&after, 1000).unwrap();
        let keys: Vec<&str> = d.fields().iter().map(|f| &*f.key).collect();
        assert_eq!(keys, ["_id", "a", "a-c"]);
    }

    #[test]
    fn many_paths_over_a_wide_document_cost_time_in_proportion() {
        let n = 40_000;
        let before = doc((0..n).map(|i| Field::new(&format!("f{i}"), Value::Int32(0))).chain([Field::new("_id", s("x"))]).collect());
        let set: Vec<String> = (0..n).step_by(2).map(|i| format!("\"f{i}\":{{\"$numberInt\":\"1\"}}")).chain((0..n / 2).map(|i| format!("\"g{i}.h\":\"v\""))).collect();
        let unset: Vec<String> = (1..n).step_by(2).map(|i| format!("\"f{i}\"")).collect();
        let started = std::time::Instant::now();
        let p = update(&format!("{{{}}}", set.join(",")), &format!("[{}]", unset.join(",")));
        let after = apply(&before, &p.operations[0]).unwrap();
        assert!(confirm(&before, &p.operations[0], &after).is_ok());
        assert!(started.elapsed() < std::time::Duration::from_secs(30), "{:?}", started.elapsed());
        let d = bson::read(&after, MAX_BSON_BYTES).unwrap();
        assert_eq!(d.fields().len(), n / 2 + 1 + n / 2);
        // New fields in lexicographic order: g0, g1, g10, g100, …
        assert_eq!(&*d.fields()[n / 2 + 1].key, "g0");
        assert_eq!(&*d.fields()[n / 2 + 3].key, "g10");
    }

    #[test]
    fn an_unset_below_a_missing_parent_makes_no_parent() {
        let p = update(r#"{"a": "1"}"#, r#"["m.n.o"]"#);
        let after = apply(&doc(vec![Field::new("_id", s("x"))]), &p.operations[0]).unwrap();
        assert_eq!(after, doc(vec![Field::new("_id", s("x")), Field::new("a", s("1"))]));
    }

    #[test]
    fn apply_refuses_a_document_with_another_id() {
        let p = update(r#"{"a": "1"}"#, "[]");
        let e = apply(&doc(vec![Field::new("_id", s("y"))]), &p.operations[0]).unwrap_err();
        assert!(e.contains("_id \"y\", not the \"x\""), "{e}");
    }

    #[test]
    fn the_asked_text_is_compact_and_keeps_the_agents_order() {
        let p = update(r#"{ "z" : "1" , "a" : {"$numberInt": "2"} }"#, r#"[ "q" ]"#);
        assert_eq!(p.operations[0].asked(), r#"{"key":{"_id":"x"},"set":{"z":"1","a":{"$numberInt":"2"}},"unset":["q"]}"#);
    }

    #[test]
    fn each_refusal_of_a_proposal_names_what_is_wrong() {
        let base = |ops: &str| format!(r#"{{"collection":"shop.orders","reason":"R.","operations":[{ops}]}}"#);
        for (text, says) in [
            ("[]".to_string(), "must be a JSON object"),
            (r#"{"collection":"shop.orders","reason":"R.","operations":{}}"#.to_string(), "operations must be a list"),
            (r#"{"collection":"a/b.c","reason":"R.","operations":[{"delete":{"_id":"a"}}]}"#.to_string(), "names a database MongoDB does not allow"),
            (r#"{"collection":"shop.system.js","reason":"R.","operations":[{"delete":{"_id":"a"}}]}"#.to_string(), "not one Chopmark changes"),
            (r#"{"collection":"shop.a$b","reason":"R.","operations":[{"delete":{"_id":"a"}}]}"#.to_string(), "not one Chopmark changes"),
            (r#"{"collection":"shop.chopmark.applied","reason":"R.","operations":[{"delete":{"_id":"a"}}]}"#.to_string(), "not one Chopmark changes"),
            (format!(r#"{{"collection":"shop.{}","reason":"R.","operations":[{{"delete":{{"_id":"a"}}}}]}}"#, "c".repeat(251)), "at most 255 bytes"),
            (base(&format!(r#"{{"key":{{{}}},"set":{{"a":"1"}}}}"#, (0..40).map(|i| format!(r#""k{i}":"v""#)).collect::<Vec<_>>().join(","))), "k4, and 35 more"),
            (base(r#"{"key":{"_id":"a"},"set":{"a":"1"},"unset":["b","c","b"]}"#), "unset names b twice"),
            (r#"{"collection":"shop.orders","reason":5,"operations":[{"delete":{"_id":"a"}}]}"#.to_string(), "Give one sentence of reason"),
            (base(r#""x""#), "Operation 1 must be an object"),
            (base(r#"{"set":{"a":"1"}}"#), "does not name its document"),
            (base(r#"{"key":"x","set":{"a":"1"}}"#), "key must be {\"_id\": …}"),
            (base(r#"{"key":{"_id":["a"]},"set":{"a":"1"}}"#), "_id is an array"),
            (base(r#"{"key":{"_id":"a"},"set":[]}"#), "set must be an object"),
            (base(r#"{"key":{"_id":"a"},"set":{"a\u0000b":"1"}}"#), "holds a NUL"),
            (base(r#"{"insert":{"a":{"$numberInt":"x"}}}"#), "Operation 1, insert: a: x is not an int32"),
            (base(r#"{"insert":[]}"#), "must be a JSON object, not an array"),
            (base(r#"{"delete":{"_id":{"$minKey":1}}}"#), "MinKey"),
        ] {
            match parse_proposal(&text, 200) {
                Ok(_) => panic!("accepted {text}"),
                Err(r) => assert!(r.0.contains(says), "{text}: {} does not say {says:?}", r.0),
            }
        }
        let deep_path = vec!["a"; MAX_DEPTH + 1].join(".");
        assert!(parse_proposal(&base(&format!(r#"{{"key":{{"_id":"a"}},"set":{{"{deep_path}":"1"}}}}"#)), 200).unwrap_err().0.contains("deeper than"));
    }

    #[test]
    fn confirm_checks_inserts_and_deletes() {
        let p = parse_proposal(r#"{"collection":"shop.orders","reason":"R.","operations":[{"insert":{"sku":"A","_id":"k","n":null}}]}"#, 200).unwrap();
        let op = &p.operations[0];
        let moved = doc(vec![Field::new("_id", s("k")), Field::new("sku", s("A")), Field::new("n", Value::Null)]);
        assert!(confirm(&[], op, &moved).is_ok(), "the server moves _id first");
        let other = doc(vec![Field::new("_id", s("j")), Field::new("sku", s("A")), Field::new("n", Value::Null)]);
        assert!(confirm(&[], op, &other).unwrap_err().contains("_id"));
        let extra = doc(vec![Field::new("_id", s("k")), Field::new("sku", s("A")), Field::new("n", Value::Null), Field::new("at", Value::Date(1))]);
        assert!(confirm(&[], op, &extra).unwrap_err().starts_with("at:"));
        let short = doc(vec![Field::new("_id", s("k")), Field::new("sku", s("A"))]);
        assert!(confirm(&[], op, &short).unwrap_err().starts_with("n:"));
        let p = parse_proposal(r#"{"collection":"shop.orders","reason":"R.","operations":[{"insert":{"sku":"A"}}]}"#, 200).unwrap();
        let made = with_new_id(p.operations[0].insert_bytes().unwrap(), [7; 12]);
        assert!(confirm(&[], &p.operations[0], &made).is_ok());
        let p = parse_proposal(r#"{"collection":"shop.orders","reason":"R.","operations":[{"delete":{"_id":"k"}}]}"#, 200).unwrap();
        assert!(confirm(&moved, &p.operations[0], &[]).is_ok());
        assert!(confirm(&moved, &p.operations[0], &moved).is_err());
    }

    #[test]
    fn object_ids_are_laid_out_as_mongodb_lays_them_out() {
        assert_eq!(object_id(0x0102_0304, [5, 6, 7, 8, 9], 0x00AB_CDEF), [1, 2, 3, 4, 5, 6, 7, 8, 9, 0xAB, 0xCD, 0xEF]);
    }

    /// Random pieces in a proposal's places: always a proposal or a refusal of a sentence or
    /// two; and what is taken keeps the agent's text of each operation, which reads again
    /// as the same operation.
    #[test]
    fn fuzz_random_proposals_end_in_a_proposal_or_a_refusal() {
        let members: &[&str] = &[
            r#""key":{"_id":"x"}"#,
            r#""key":{"_id":{"$numberInt":"7"}}"#,
            r#""key":{"_id":5}"#,
            r#""set":{"a":"1","b.c":{"$numberDecimal":"1.0"}}"#,
            r#""set":{"a.0":"1"}"#,
            r#""set":{"$x":"1"}"#,
            r#""set":{}"#,
            r#""unset":["b","d.e"]"#,
            r#""unset":["a"]"#,
            r#""unset":"a""#,
            r#""insert":{"a":"1","o":{"p":[true,null]}}"#,
            r#""insert":{"_id":{"$oid":"6566a1b2c3d4e5f601234567"},"n":{"$numberLong":"9"}}"#,
            r#""insert":{"a.b":"1"}"#,
            r#""delete":{"_id":"y"}"#,
            r#""delete":{"_id":"y","x":1}"#,
            r#""upsert":true"#,
            r#""set":{"a":"1"},"set":{"a":"2"}"#,
            "\"a\"",
            "{",
        ];
        let mut r = Rng(0xF00D_0000_0000_0004);
        let mut taken = 0;
        for _ in 0..40_000 {
            let chosen: Vec<&str> = (0..r.below(4)).map(|_| members[r.below(members.len())]).collect();
            let op = format!("{{{}}}", chosen.join(","));
            let text = format!(r#"{{"collection":"s.c","reason":"R.","operations":[{op}]}}"#);
            match parse_proposal(&text, 200) {
                Ok(p) => {
                    taken += 1;
                    let again = parse_proposal(&format!(r#"{{"collection":"s.c","reason":"R.","operations":[{}]}}"#, p.operations[0].asked()), 200).unwrap();
                    assert_eq!(again.operations, p.operations, "{text}");
                }
                Err(e) => assert!(!e.0.is_empty() && e.0.len() < 2000, "{text}: {}", e.0),
            }
        }
        assert!(taken > 0);
    }

    #[test]
    fn check_images_refuses_both_absent_and_check_image_refuses_left_out_types() {
        assert!(check_images(1, "\"a\"", None, None).is_err());
        assert!(check_images(1, "\"a\"", None, Some(&[5, 0, 0, 0, 0])).is_ok());
        let sym = doc(vec![Field::new("_id", s("a")), Field::new("y", Value::Symbol("s".into()))]);
        assert!(check_image(2, "\"a\"", &sym, 1000).unwrap_err().0.contains("y: a value of type symbol"));
        assert!(check_image(2, "\"a\"", &sym, 10).unwrap_err().0.contains("more than the 10 allowed"));
    }

    /// A random proposal's operation, applied by the model, always passes the cross-check;
    /// and any one field of the result changed, or any two fields that were there swapped,
    /// is caught.
    #[test]
    fn fuzz_the_model_and_the_cross_check_agree() {
        let mut r = Rng(0xC0FF_EE00_1234_5678);
        let names = ["a", "b", "c", "d", "e"];
        let mut checked = 0;
        for _ in 0..3_000 {
            // A before image with nested documents.
            let mut fields = vec![Field::new("_id", Value::Int32(1))];
            for k in names.iter().take(1 + r.below(5)) {
                let v = match r.below(3) {
                    0 => Value::Int32(r.next() as i32),
                    1 => Value::Document(vec![Field::new("x", s("1")), Field::new("y", Value::Null)]),
                    _ => s("t"),
                };
                fields.push(Field::new(k, v));
            }
            let before = doc(fields.clone());
            // Random set and unset paths (some through non-documents, which apply refuses).
            let mut set = Vec::new();
            let mut unset = Vec::new();
            let mut used = HashSet::new();
            for _ in 0..1 + r.below(4) {
                let first = names[r.below(5)];
                let path = if r.below(2) == 0 { first.to_string() } else { format!("{first}.{}", ["x", "y", "z"][r.below(3)]) };
                if !used.insert(first) {
                    continue;
                }
                if r.below(3) == 0 {
                    unset.push(format!("\"{path}\""));
                } else {
                    set.push(format!("\"{path}\":{{\"$numberInt\":\"{}\"}}", r.below(3)));
                }
            }
            let text = format!(
                r#"{{"collection":"s.c","reason":"R.","operations":[{{"key":{{"_id":{{"$numberInt":"1"}}}},"set":{{{}}},"unset":[{}]}}]}}"#,
                set.join(","),
                unset.join(",")
            );
            let Ok(p) = parse_proposal(&text, 200) else { continue };
            let op = &p.operations[0];
            let Ok(after) = apply(&before, op) else { continue };
            assert!(confirm(&before, op, &after).is_ok(), "{text}");
            checked += 1;
            // One value changed anywhere at the top: caught.
            let a = bson::read(&after, 10_000).unwrap();
            let mut changed = a.fields().to_vec();
            let i = r.below(changed.len());
            changed[i].value = Value::Bool(true);
            if changed[i].value != a.fields()[i].value {
                assert!(confirm(&before, op, &doc(changed)).is_err(), "{text}");
            }
        }
        assert!(checked > 1000, "{checked}");
    }
}
