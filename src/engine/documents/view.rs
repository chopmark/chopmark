// What the person reviews of a document change (engines plan 7.10 and 3.2), as a model the
// page draws (`document_pane.rs`, a later job) and the agent reads (`status`). Pure: it
// reads a format-2 record and nothing else.
//
// The difference between a before and an after image, field by field (R15): the walk is
// the owner's mock's (keys of the before in order, then keys only in the after; lists
// matched by `_id`, `id`, `sku`, `key`, `code` or `name` when every item of both lists has
// it, by position when they are as long, else their common start, then what was removed,
// then what was added), with "the same" meaning the same bytes. One thing is added to it
// (R15b): fields both sides share that come in another order, and matched list items that
// swap places, are a line of their own ("order"), because their bytes differ and the change
// writes them; the mock's walk drew them as nothing.
//
// Values are drawn as ejson::drawn says (R17), so that values which differ in type, sign,
// exponent or NaN payload never draw alike; an absent field is None ("no field"), never
// null.
//
// Flags (R21): a value that changes type ("was int32 100, becomes string "100""); a new
// field whose name has a look-alike letter, with the sibling it looks like; characters that
// do not show and words that mix alphabets, in names and in values (the page's own rules,
// `page::unseen_characters`, `page::name_unseen`, `page::mixed_alphabet_letters`); and, on a
// delete, the sentence that MongoDB keeps no record of what points at a document.

use super::bson::{self, Document, Field, MAX_BSON_BYTES, Value};
use super::ejson;
use super::record;
use crate::model::{Action, Change};
use serde_json::{Map, Value as J, json};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

/// What happened at a path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Added,
    Removed,
    Changed,
    /// The same fields (or matched list items) in another order.
    Order,
}

impl State {
    pub fn word(self) -> &'static str {
        match self {
            State::Added => "added",
            State::Removed => "removed",
            State::Changed => "changed",
            State::Order => "order",
        }
    }
}

/// One line of the difference between two documents.
#[derive(Clone, Debug, PartialEq)]
pub struct FieldChange {
    /// `a.b`, `items[1].qty`, `o."x[0]"`; "" for the document itself (an order line at the
    /// top). A field name holding a character paths use is written as a JSON string
    /// (`path_name`), so a path reads one way only (G1-7).
    pub path: String,
    pub state: State,
    /// The type word of each side (R16); None where there is no field, and on order lines.
    pub type_before: Option<&'static str>,
    pub type_after: Option<&'static str>,
    /// The value as the page draws it (R17), None for no field. On an order line, the names
    /// (`path_name`), or a list's identifying values with their types (`drawn_typed`), in
    /// their order before and after, joined with ", ": two different orders never read the
    /// same (G1-9).
    pub before: Option<String>,
    pub after: Option<String>,
    /// The values themselves (not on order lines).
    pub before_value: Option<Value>,
    pub after_value: Option<Value>,
    /// Where the path's last part starts: the page draws `path[..leaf_at]` dim.
    pub leaf_at: usize,
    /// The last part's field name, when it is one (not a list position, not an order line).
    pub name: Option<String>,
    /// For a field the change adds to a document, where it sits in the after image: "first",
    /// or "after <name>" (G1-4). The place is part of what is reviewed.
    pub place: Option<String>,
}

impl FieldChange {
    /// The parent part of the path, with its dot ("shipping.").
    pub fn parent(&self) -> &str {
        &self.path[..self.leaf_at]
    }

    /// The last part of the path ("carrier", "[2]").
    pub fn leaf(&self) -> &str {
        &self.path[self.leaf_at..]
    }
}

/// A field name as a drawn path writes it: as it is, unless it holds a character a path
/// uses (`.`, `[`, `]`, `"`, `,`, `\`), a control character, white space at either end, or
/// is empty; then as a JSON string. A bare name never holds `"`, so a quoted part is never
/// read as a name, and no name is read as a list position (G1-7, G1-9).
pub fn path_name(key: &str) -> String {
    let bare = !key.is_empty()
        && !key.chars().any(|c| matches!(c, '.' | '[' | ']' | '"' | ',' | '\\') || c.is_control())
        && !key.starts_with(char::is_whitespace)
        && !key.ends_with(char::is_whitespace);
    if bare { key.to_string() } else { crate::refusal::json_string(key) }
}

/// A drawn path one field further down.
pub fn join(path: &str, key: &str) -> String {
    if path.is_empty() { path_name(key) } else { format!("{path}.{}", path_name(key)) }
}

/// The identifying fields of list items, in the order they are tried (the owner's mock).
const ID_KEYS: [&str; 6] = ["_id", "id", "sku", "key", "code", "name"];

/// A field name the change touches (G1-1): the name of a line, a name on the path to one,
/// a name whose place changes. `twins`: the drawn paths of the other names at its level, in
/// either image, that look the same.
struct Touched {
    path: String,
    name: String,
    twins: Vec<String>,
}

#[derive(Default)]
struct Walker {
    lines: Vec<FieldChange>,
    unchanged: usize,
    /// Set when flags are wanted: the names the change touches.
    touched: Option<Vec<Touched>>,
}

/// How many values a value holds as leaves: a scalar is one, an empty document or list is
/// one (it is a value that stays), a document or list the sum of its items.
fn leaves(v: &Value) -> usize {
    match v {
        Value::Document(f) if !f.is_empty() => f.iter().map(|x| leaves(&x.value)).sum(),
        Value::Array(i) if !i.is_empty() => i.iter().map(leaves).sum(),
        _ => 1,
    }
}

impl Walker {
    #[allow(clippy::too_many_arguments)]
    fn push(&mut self, path: String, leaf_at: usize, name: Option<&str>, state: State, b: Option<&Value>, a: Option<&Value>, place: Option<String>) {
        self.lines.push(FieldChange {
            path,
            state,
            type_before: b.map(Value::type_word),
            type_after: a.map(Value::type_word),
            before: b.map(ejson::drawn),
            after: a.map(ejson::drawn),
            before_value: b.cloned(),
            after_value: a.cloned(),
            leaf_at,
            name: name.map(str::to_string),
            place,
        });
    }

    fn order(&mut self, path: &str, leaf_at: usize, before: Vec<String>, after: Vec<String>) {
        if before != after {
            self.lines.push(FieldChange {
                path: path.to_string(),
                state: State::Order,
                type_before: None,
                type_after: None,
                before: Some(before.join(", ")),
                after: Some(after.join(", ")),
                before_value: None,
                after_value: None,
                leaf_at,
                name: None,
                place: None,
            });
        }
    }

    /// One document level: `path` is its drawn path, `path_leaf` where its last part starts.
    fn fields(&mut self, b: &[Field], a: &[Field], path: &str, path_leaf: usize, top: bool) {
        let in_a: HashMap<&str, usize> = a.iter().enumerate().map(|(i, f)| (&*f.key, i)).collect();
        let in_b: HashSet<&str> = b.iter().map(|f| &*f.key).collect();
        let leaf_at = if path.is_empty() { 0 } else { path.len() + 1 };
        let mut touched: Vec<&str> = Vec::new();
        for f in b {
            let here = join(path, &f.key);
            let lines_before = self.lines.len();
            match in_a.get(&*f.key) {
                Some(&j) => {
                    let av = &a[j].value;
                    if f.value == *av {
                        // `_id` is the card's own line, not a value that stays.
                        if !(top && &*f.key == "_id") {
                            self.unchanged += leaves(av);
                        }
                    } else {
                        self.value(&f.value, av, here, leaf_at, Some(&f.key));
                    }
                }
                None => self.push(here, leaf_at, Some(&f.key), State::Removed, Some(&f.value), None, None),
            }
            if self.lines.len() > lines_before {
                touched.push(&f.key);
            }
        }
        for (i, f) in a.iter().enumerate() {
            if !in_b.contains(&*f.key) {
                let place = if i == 0 { "first".to_string() } else { format!("after {}", path_name(&a[i - 1].key)) };
                self.push(join(path, &f.key), leaf_at, Some(&f.key), State::Added, None, Some(&f.value), Some(place));
                touched.push(&f.key);
            }
        }
        let shared_b: Vec<&str> = b.iter().filter(|f| in_a.contains_key(&*f.key)).map(|f| &*f.key).collect();
        let shared_a: Vec<&str> = a.iter().filter(|f| in_b.contains(&*f.key)).map(|f| &*f.key).collect();
        if shared_b != shared_a {
            // Every name whose place moves is touched.
            touched.extend(shared_b.iter().zip(shared_a.iter()).filter(|(x, y)| x != y).map(|(x, _)| *x));
            self.order(path, path_leaf, shared_b.iter().map(|k| path_name(k)).collect(), shared_a.iter().map(|k| path_name(k)).collect());
        }
        if let Some(out) = &mut self.touched
            && !touched.is_empty()
        {
            // The names of this level in both images, by how they look, worked out once.
            let mut shapes: HashMap<String, Vec<&str>> = HashMap::new();
            let mut seen: HashSet<&str> = HashSet::new();
            for k in b.iter().chain(a.iter()).map(|f| &*f.key) {
                if seen.insert(k) {
                    shapes.entry(skeleton(k)).or_default().push(k);
                }
            }
            let mut done: HashSet<&str> = HashSet::new();
            for k in touched {
                if !done.insert(k) {
                    continue;
                }
                let twins = shapes.get(&skeleton(k)).map(|v| v.iter().filter(|x| **x != k).map(|x| join(path, x)).collect()).unwrap_or_default();
                out.push(Touched { path: join(path, k), name: k.to_string(), twins });
            }
        }
    }

    fn value(&mut self, b: &Value, a: &Value, path: String, leaf_at: usize, name: Option<&str>) {
        match (b, a) {
            (Value::Document(bf), Value::Document(af)) => self.fields(bf, af, &path, leaf_at, false),
            (Value::Array(bi), Value::Array(ai)) => self.list(bi, ai, &path, leaf_at),
            _ if b == a => self.unchanged += leaves(b),
            _ => self.push(path, leaf_at, name, State::Changed, Some(b), Some(a), None),
        }
    }

    fn same_or_walk(&mut self, b: &Value, a: &Value, path: String, leaf_at: usize) {
        if b == a {
            self.unchanged += leaves(b);
        } else {
            self.value(b, a, path, leaf_at, None);
        }
    }

    fn list(&mut self, b: &[Value], a: &[Value], path: &str, path_leaf: usize) {
        let leaf_at = path.len();
        if let Some(key) = identifying_key(b, a) {
            let id = |v: &Value| match v {
                Value::Document(f) => bson::get(f, key).map(Value::typed_bytes).unwrap_or_default(),
                _ => Vec::new(),
            };
            let a_at: HashMap<Vec<u8>, usize> = a.iter().enumerate().map(|(j, v)| (id(v), j)).collect();
            let b_at: HashMap<Vec<u8>, usize> = b.iter().enumerate().map(|(i, v)| (id(v), i)).collect();
            for (i, item) in b.iter().enumerate() {
                match a_at.get(&id(item)) {
                    // A matched item is named by its place after, as an added one is (G1-11).
                    Some(&j) => self.same_or_walk(item, &a[j], bson::join_index(path, j), leaf_at),
                    None => self.push(bson::join_index(path, i), leaf_at, None, State::Removed, Some(item), None, None),
                }
            }
            for (j, item) in a.iter().enumerate() {
                if !b_at.contains_key(&id(item)) {
                    self.push(bson::join_index(path, j), leaf_at, None, State::Added, None, Some(item), None);
                }
            }
            // Identifying values with their types, so 1 and 1L never read alike (G1-9).
            let drawn_id = |v: &Value| match v {
                Value::Document(f) => bson::get(f, key).map(ejson::drawn_typed).unwrap_or_default(),
                _ => String::new(),
            };
            let was_ids: Vec<Vec<u8>> = b.iter().map(id).filter(|i| a_at.contains_key(i)).collect();
            let now_ids: Vec<Vec<u8>> = a.iter().map(id).filter(|i| b_at.contains_key(i)).collect();
            if was_ids != now_ids {
                let was: Vec<String> = b.iter().filter(|v| a_at.contains_key(&id(v))).map(drawn_id).collect();
                let now: Vec<String> = a.iter().filter(|v| b_at.contains_key(&id(v))).map(drawn_id).collect();
                self.order(path, path_leaf, was, now);
            }
            return;
        }
        if b.len() == a.len() {
            for (i, (x, y)) in b.iter().zip(a.iter()).enumerate() {
                self.same_or_walk(x, y, bson::join_index(path, i), leaf_at);
            }
            return;
        }
        let mut k = 0;
        while k < b.len() && k < a.len() && b[k] == a[k] {
            self.unchanged += leaves(&b[k]);
            k += 1;
        }
        for (i, item) in b.iter().enumerate().skip(k) {
            self.push(bson::join_index(path, i), leaf_at, None, State::Removed, Some(item), None, None);
        }
        for (j, item) in a.iter().enumerate().skip(k) {
            self.push(bson::join_index(path, j), leaf_at, None, State::Added, None, Some(item), None);
        }
    }
}

/// The field that identifies the items of two lists: the first of ID_KEYS that every item
/// of both has, each list's values distinct (compared as bytes). None when the items are
/// not all documents, or no such field exists.
fn identifying_key(b: &[Value], a: &[Value]) -> Option<&'static str> {
    if b.is_empty() && a.is_empty() {
        return None;
    }
    let docs: Vec<&[Field]> = b.iter().chain(a.iter()).map(|v| if let Value::Document(f) = v { Some(f.as_slice()) } else { None }).collect::<Option<_>>()?;
    let distinct = |items: &[Value], key: &str| {
        let mut seen = HashSet::new();
        items.iter().all(|v| match v {
            Value::Document(f) => bson::get(f, key).is_some_and(|x| seen.insert(x.typed_bytes())),
            _ => false,
        })
    };
    ID_KEYS.into_iter().find(|key| docs.iter().all(|f| bson::get(f, key).is_some()) && distinct(b, key) && distinct(a, key))
}

fn walk(before: &Document, after: &Document, touched: bool) -> Walker {
    let mut w = Walker { touched: touched.then(Vec::new), ..Walker::default() };
    w.fields(before.fields(), after.fields(), "", 0, true);
    w
}

/// The difference between two documents, line by line (R15).
pub fn field_changes(before: &Document, after: &Document) -> Vec<FieldChange> {
    walk(before, after, false).lines
}

/// How many values stay as they are (R18): leaves whose bytes are the same on both sides,
/// `_id` not counted.
pub fn unchanged_count(before: &Document, after: &Document) -> usize {
    walk(before, after, false).unchanged
}

// ---- the view of a record -----------------------------------------------------------------

/// The most image bytes (before and after, every document) one change may hold to be
/// reviewed (G1-3): four documents of the default maxImageBytes.
pub const MAX_CHANGE_BYTES: usize = 16 * 1024 * 1024;
/// The most values (BSON elements, at every level, in every image) one change may hold to
/// be reviewed (G1-3). Drawing a change costs time and memory in proportion to its values;
/// at this budget the worst render (every value changed) peaks near 50 MB and takes about a
/// second in a debug build.
pub const MAX_CHANGE_VALUES: usize = 100_000;

/// Whether the images of one change are within what a review can draw (G1-3): at most
/// MAX_CHANGE_BYTES bytes and MAX_CHANGE_VALUES values in all. The values are counted
/// without building anything, and the count stops at the budget. For the adapter at
/// propose, and for every render.
pub fn check_budget<'a>(images: impl IntoIterator<Item = &'a [u8]>) -> Result<(), String> {
    let images: Vec<&[u8]> = images.into_iter().collect();
    let bytes: usize = images.iter().map(|b| b.len()).sum();
    if bytes > MAX_CHANGE_BYTES {
        return Err(format!(
            "This change's documents hold {bytes} bytes in all, more than the {MAX_CHANGE_BYTES} Chopmark reviews in one change. Split it into smaller changes."
        ));
    }
    let mut values = 0usize;
    for (n, b) in images.iter().enumerate() {
        let left = MAX_CHANGE_VALUES - values;
        values += bson::count_values(b, MAX_BSON_BYTES, left).map_err(|e| {
            if e.what().starts_with("more than") {
                format!(
                    "This change's documents hold more than the {MAX_CHANGE_VALUES} values Chopmark draws for one review. Split it into smaller changes."
                )
            } else {
                format!("Image {} of the change is {e}.", n + 1)
            }
        })?;
    }
    Ok(())
}

/// One document of a change, compared. The images are kept as bytes, not as parsed
/// documents (G1-3); `before_document` and `after_document` read them when asked.
#[derive(Clone, Debug)]
pub struct DocView {
    /// The `_id` as Canonical Extended JSON, as the record names it.
    pub id: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
    /// For an update, the difference; for an insert, every field added; for a delete, every
    /// field removed.
    pub changes: Vec<FieldChange>,
    pub unchanged: usize,
    /// The agent's operation, as the record keeps it.
    pub asked: String,
    /// An insert whose `_id` Chopmark made when the change was proposed (the agent gave
    /// none): "Filled in by Chopmark".
    pub id_made_by_chopmark: bool,
}

impl DocView {
    pub fn before_document(&self) -> Option<Document> {
        self.before.as_ref().and_then(|b| bson::read(b, MAX_BSON_BYTES).ok())
    }

    pub fn after_document(&self) -> Option<Document> {
        self.after.as_ref().and_then(|b| bson::read(b, MAX_BSON_BYTES).ok())
    }
}

/// A document change as the page and the agent see it (R19, R20), with its flags, made in
/// one pass.
#[derive(Clone, Debug)]
pub struct DocumentsView {
    pub action: Action,
    pub undo: bool,
    /// "database.collection".
    pub collection: String,
    pub documents: Vec<DocView>,
    pub flags: Vec<DocFlag>,
    layout: &'static str,
}

impl DocumentsView {
    /// "table" when every document of an update (two or more) has the same lines: the same
    /// paths, states and types, and no order line (G1-15); else "cards" (plan 7.10).
    pub fn layout(&self) -> &'static str {
        self.layout
    }

    /// The table's columns, when the layout is a table.
    pub fn table_paths(&self) -> Option<Vec<String>> {
        (self.layout == "table").then(|| self.documents[0].changes.iter().map(|c| c.path.clone()).collect())
    }

    /// "Update 1 document in shop.orders", "Insert 3 documents into …", "Delete … from …";
    /// an undo says so first.
    pub fn title(&self) -> String {
        let n = self.documents.len();
        let noun = if n == 1 { "document" } else { "documents" };
        let (verb, prep) = match self.action {
            Action::Update => ("Update", "in"),
            Action::Insert => ("Insert", "into"),
            Action::Delete => ("Delete", "from"),
        };
        if self.undo {
            format!("Undo: {} {n} {noun} {prep} {}", verb.to_lowercase(), self.collection)
        } else {
            format!("{verb} {n} {noun} {prep} {}", self.collection)
        }
    }
}

fn empty_document() -> Document {
    // Five bytes: the length and the terminator. Always readable.
    bson::read(&[5, 0, 0, 0, 0], 5).unwrap_or_else(|_| unreachable!("the empty document is BSON"))
}

/// The view of a format-2 record (R19). Err, never a panic, for a record whose documents
/// are not what a preview writes (R20b): images that are not base64 or not BSON, images
/// missing or present against the action, an id that does not name its images, a document
/// plan 7.1 leaves out (G1-13), or a change over the review's budget (G1-3). Each document
/// is read, compared, flagged and let go before the next is read.
pub fn document_view(change: &Change) -> Result<DocumentsView, String> {
    let docs = record::read_documents(change)?;
    if docs.is_empty() {
        return Err("The record holds no documents.".into());
    }
    check_budget(docs.iter().flat_map(|d| d.before.iter().chain(d.after.iter())).map(Vec::as_slice))?;
    let action = change.action();
    let mut documents = Vec::with_capacity(docs.len());
    let mut f = Flagger { out: Vec::new() };
    if action == Action::Delete {
        f.add(0, "", "unchecked", "value", DELETE_NOTE.to_string());
    }
    for (i, d) in docs.into_iter().enumerate() {
        let n = i + 1;
        let image = |side: &str, bytes: &Option<Vec<u8>>| -> Result<Option<Document>, String> {
            bytes
                .as_ref()
                .map(|b| {
                    let doc = bson::read(b, MAX_BSON_BYTES).map_err(|e| format!("Document {n}'s {side} image is {e}."))?;
                    doc.changeable().map_err(|why| format!("Document {n}'s {side} image holds what Chopmark does not change: {why}."))?;
                    Ok(doc)
                })
                .transpose()
        };
        let (before, after) = (image("before", &d.before)?, image("after", &d.after)?);
        let fits = matches!((action, &before, &after), (Action::Update, Some(_), Some(_)) | (Action::Insert, None, Some(_)) | (Action::Delete, Some(_), None));
        if !fits {
            return Err(format!("Document {n} of the record does not have the images a change of action {} has.", action.as_str()));
        }
        for img in [&before, &after].into_iter().flatten() {
            if ejson::id_text(img).as_deref() != Some(d.id.as_str()) {
                return Err(format!("Document {n}'s id does not name the _id of its images."));
            }
        }
        if let (Some(b), Some(a)) = (&before, &after)
            && b.get("_id") != a.get("_id")
        {
            return Err(format!("Document {n}'s before and after images hold different _ids."));
        }
        let empty = empty_document();
        let w = match (&before, &after) {
            (Some(b), Some(a)) => walk(b, a, true),
            (None, Some(a)) => walk(&empty, a, false),
            (Some(b), None) => walk(b, &empty, false),
            (None, None) => Walker::default(),
        };
        match (action, &before, &after) {
            (Action::Update, Some(_), Some(a)) => f.update(i, a, &w.lines, w.touched.as_deref().unwrap_or_default()),
            (Action::Insert, _, Some(a)) => f.fields(i, "", a.fields(), true),
            (Action::Delete, Some(b), _) => f.fields(i, "", b.fields(), true),
            _ => {}
        }
        let unchanged = if action == Action::Update { w.unchanged } else { 0 };
        let id_made_by_chopmark = action == Action::Insert
            && matches!(super::json::parse(&d.asked, bson::MAX_DEPTH + 6), Ok(j) if matches!(j.get("insert"), Some(super::json::Json::Object(e)) if !e.iter().any(|(k, _)| k == "_id")));
        documents.push(DocView { id: d.id, before: d.before, after: d.after, changes: w.lines, unchanged, asked: d.asked, id_made_by_chopmark });
    }
    let kind = |c: &FieldChange| (c.path.clone(), c.state, c.type_before, c.type_after);
    let same = |x: &DocView, y: &DocView| x.changes.iter().map(kind).eq(y.changes.iter().map(kind));
    let table = action == Action::Update
        && documents.len() >= 2
        && documents.iter().all(|d| d.changes.iter().all(|c| c.state != State::Order))
        && documents.iter().all(|d| same(d, &documents[0]));
    Ok(DocumentsView {
        action,
        undo: change.kind == "undo",
        collection: format!("{}.{}", change.table.schema, change.table.name),
        documents,
        flags: f.out,
        layout: if table { "table" } else { "cards" },
    })
}

// ---- flags (R21) --------------------------------------------------------------------------

/// What a delete cannot check (plan 7.10's words).
pub const DELETE_NOTE: &str =
    "MongoDB keeps no record of which documents point at these, so Chopmark cannot tell whether anything still refers to them.";

/// One flag of a document change.
#[derive(Clone, Debug, PartialEq)]
pub struct DocFlag {
    /// The document's place in the change, from 0.
    pub document: usize,
    pub path: String,
    /// "type", "lookalike", "unseen", "mixed" or "unchecked".
    pub kind: &'static str,
    /// "name" or "value".
    pub on: &'static str,
    pub sentence: String,
}

/// Letters of other alphabets that read as Latin ones, and the Latin letter each looks like:
/// the Cyrillic and Greek letters whose confusable skeleton in Unicode's confusables data
/// (UTS #39, confusables.txt, as ICU ships it) is one Latin letter, with the 17 the audit
/// added from macOS ICU's skeletons (G1-8), and a few close shapes beside them (κ, τ, χ, Һ,
/// Ԛ). Compatibility forms (fullwidth, mathematical letters) are read through NFKC in
/// `skeleton`. For integration: the rows pages have no such table; one generated table
/// (as tools/unicode-tables.py makes `unicode_tables.rs`) should serve both.
const LOOK_ALIKE: [(char, char, &str); 80] = [
    ('\u{0430}', 'a', "Cyrillic"), ('\u{0435}', 'e', "Cyrillic"), ('\u{043E}', 'o', "Cyrillic"), ('\u{0440}', 'p', "Cyrillic"),
    ('\u{0441}', 'c', "Cyrillic"), ('\u{0443}', 'y', "Cyrillic"), ('\u{0445}', 'x', "Cyrillic"), ('\u{0455}', 's', "Cyrillic"),
    ('\u{0456}', 'i', "Cyrillic"), ('\u{0458}', 'j', "Cyrillic"), ('\u{04BB}', 'h', "Cyrillic"), ('\u{0501}', 'd', "Cyrillic"),
    ('\u{051B}', 'q', "Cyrillic"), ('\u{051D}', 'w', "Cyrillic"), ('\u{04CF}', 'l', "Cyrillic"), ('\u{0475}', 'v', "Cyrillic"),
    ('\u{0410}', 'A', "Cyrillic"), ('\u{0412}', 'B', "Cyrillic"), ('\u{0415}', 'E', "Cyrillic"), ('\u{041A}', 'K', "Cyrillic"),
    ('\u{041C}', 'M', "Cyrillic"), ('\u{041D}', 'H', "Cyrillic"), ('\u{041E}', 'O', "Cyrillic"), ('\u{0420}', 'P', "Cyrillic"),
    ('\u{0421}', 'C', "Cyrillic"), ('\u{0422}', 'T', "Cyrillic"), ('\u{0425}', 'X', "Cyrillic"), ('\u{0423}', 'Y', "Cyrillic"),
    ('\u{0405}', 'S', "Cyrillic"), ('\u{0406}', 'I', "Cyrillic"), ('\u{0408}', 'J', "Cyrillic"), ('\u{04AE}', 'Y', "Cyrillic"),
    ('\u{04BA}', 'h', "Cyrillic"), ('\u{04C0}', 'I', "Cyrillic"), ('\u{051A}', 'Q', "Cyrillic"), ('\u{051C}', 'W', "Cyrillic"),
    ('\u{0474}', 'V', "Cyrillic"), ('\u{042C}', 'b', "Cyrillic"), ('\u{0433}', 'r', "Cyrillic"), ('\u{0461}', 'w', "Cyrillic"),
    ('\u{04AF}', 'y', "Cyrillic"), ('\u{04BD}', 'e', "Cyrillic"), ('\u{050C}', 'G', "Cyrillic"), ('\u{A647}', 'i', "Cyrillic"),
    ('\u{03BF}', 'o', "Greek"), ('\u{03B1}', 'a', "Greek"), ('\u{03BD}', 'v', "Greek"), ('\u{03C1}', 'p', "Greek"),
    ('\u{03B9}', 'i', "Greek"), ('\u{03BA}', 'k', "Greek"), ('\u{03C5}', 'u', "Greek"), ('\u{03C7}', 'x', "Greek"),
    ('\u{03B3}', 'y', "Greek"), ('\u{0391}', 'A', "Greek"), ('\u{0392}', 'B', "Greek"), ('\u{0395}', 'E', "Greek"),
    ('\u{0396}', 'Z', "Greek"), ('\u{0397}', 'H', "Greek"), ('\u{0399}', 'I', "Greek"), ('\u{039A}', 'K', "Greek"),
    ('\u{039C}', 'M', "Greek"), ('\u{039D}', 'N', "Greek"), ('\u{039F}', 'O', "Greek"), ('\u{03A1}', 'P', "Greek"),
    ('\u{03A4}', 'T', "Greek"), ('\u{03A5}', 'Y', "Greek"), ('\u{03A7}', 'X', "Greek"), ('\u{03F2}', 'c', "Greek"),
    ('\u{03F3}', 'j', "Greek"), ('\u{03C4}', 't', "Greek"), ('\u{037F}', 'J', "Greek"), ('\u{03C3}', 'o', "Greek"),
    ('\u{03D2}', 'Y', "Greek"), ('\u{03DC}', 'F', "Greek"), ('\u{03F1}', 'p', "Greek"), ('\u{03F9}', 'C', "Greek"),
    ('\u{03FA}', 'M', "Greek"), ('\u{1D26}', 'r', "Greek"), ('\u{1FBE}', 'i', "Greek"), ('\u{037A}', 'i', "Greek"),
];

fn look_alike(c: char) -> Option<(char, &'static str)> {
    LOOK_ALIKE.iter().find(|(x, _, _)| *x == c).map(|(_, latin, alphabet)| (*latin, *alphabet))
}

fn latin(s: impl Iterator<Item = char>) -> String {
    s.map(|c| look_alike(c).map(|(l, _)| l).unwrap_or(c)).collect()
}

/// Whether a character does not show (the product's generated table, `unicode_tables::UNSEEN`).
fn unseen(c: char) -> bool {
    let u = c as u32;
    crate::unicode_tables::UNSEEN.binary_search_by(|&(a, b)| if b < u { std::cmp::Ordering::Less } else if a > u { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Equal }).is_ok()
}

/// A text as it looks (R21b): without the characters that do not show and the white space
/// at either end, each look-alike letter read as the Latin letter it looks like, then
/// compatibility-normalised and composed (NFKC: fullwidth `ｅ` is `e`, `e` with a separate
/// accent is `é`), then read again. Two texts that look alike have the same skeleton.
fn skeleton(name: &str) -> String {
    latin(latin(name.trim().chars().filter(|c| !unseen(*c))).nfkc())
}

/// Why a name looks like another one, when it can: its look-alike letters, or letters that
/// Unicode writes another way (a separate accent mark, a fullwidth or styled letter).
fn look_alike_words(name: &str) -> Option<String> {
    let letters: Vec<(char, &str)> = name.chars().filter_map(|c| look_alike(c).map(|(_, a)| (c, a))).collect();
    if let Some((c, alphabet)) = letters.first() {
        let more = if letters.len() > 1 { format!(" (and {} more)", letters.len() - 1) } else { String::new() };
        return Some(format!("a {alphabet} letter, {c} (U+{:04X}), that looks like a Latin one{more}", *c as u32));
    }
    (name.nfkc().collect::<String>() != name)
        .then(|| "letters that Unicode writes in another way (an accent as a separate mark, a fullwidth or styled letter), which look like the plain ones".to_string())
}

/// The characters of a name that do not show: those a value is flagged for, and white space
/// at either end (`page::name_unseen`'s rule, worked out here in time linear in the name; G1-2).
fn name_unseen(name: &str) -> Vec<char> {
    let mut out = crate::page::unseen_characters(name);
    let mut seen: HashSet<char> = out.iter().copied().collect();
    for c in name.chars().take_while(|c| c.is_whitespace()).chain(name.chars().rev().take_while(|c| c.is_whitespace())) {
        if seen.insert(c) {
            out.push(c);
        }
    }
    out
}

/// The most code points a sentence lists; the rest are counted (G1-2).
const LISTED: usize = 20;

/// The field names of one document level by their skeleton.
type Shapes<'f> = HashMap<String, Vec<&'f str>>;

struct Flagger {
    out: Vec<DocFlag>,
}

impl Flagger {
    fn add(&mut self, document: usize, path: &str, kind: &'static str, on: &'static str, sentence: String) {
        self.out.push(DocFlag { document, path: path.to_string(), kind, on, sentence });
    }

    /// Characters that do not show, and words that mix alphabets, in one or two texts (a
    /// value and the value it replaces), as one flag each, in time linear in the texts.
    fn text(&mut self, document: usize, path: &str, on: &'static str, texts: &[&str]) {
        let collect = |find: &dyn Fn(&str) -> Vec<char>| {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for t in texts {
                for c in find(t) {
                    if seen.insert(c) {
                        out.push(c);
                    }
                }
            }
            out
        };
        let unseen = if on == "name" { collect(&name_unseen) } else { collect(&crate::page::unseen_characters) };
        let mixed = collect(&crate::page::mixed_alphabet_letters);
        let what = if on == "name" { "The name" } else { "The value" };
        let more = |n: usize| if n > LISTED { format!(", and {} more", n - LISTED) } else { String::new() };
        if !unseen.is_empty() {
            let codes: Vec<String> = unseen.iter().take(LISTED).map(|c| format!("U+{:04X}", *c as u32)).collect();
            self.add(document, path, "unseen", on, format!("{what} holds characters that do not show: {}{}.", codes.join(", "), more(unseen.len())));
        }
        if !mixed.is_empty() {
            // `mixed_alphabet_letters` gives only Cyrillic and Greek letters; `script` names which.
            let letters: Vec<String> = mixed.iter().take(LISTED).map(|c| format!("{c} (U+{:04X}, {})", *c as u32, crate::page::script(*c))).collect();
            self.add(document, path, "mixed", on, format!("{what} mixes alphabets: {}{} in a word of Latin letters.", letters.join(", "), more(mixed.len())));
        }
    }

    /// A name the change touches: hidden characters, mixed alphabets, look-alike letters, and
    /// the other names at its level that look the same, in both images (G1-1).
    fn touched(&mut self, document: usize, t: &Touched) {
        self.text(document, &t.path, "name", &[&t.name]);
        self.look_alike(document, &t.path, &t.name, t.twins.first().map(String::as_str));
    }

    fn look_alike(&mut self, document: usize, here: &str, name: &str, twin: Option<&str>) {
        let why = look_alike_words(name);
        if why.is_none() && twin.is_none() {
            return;
        }
        let first = match &why {
            Some(why) => format!("The name {name} has {why}."),
            None => format!("The name {name} looks like another field's."),
        };
        let tail = twin.map(|t| format!(" This document already has {t}, a different field that looks the same.")).unwrap_or_default();
        self.add(document, here, "lookalike", "name", format!("{first}{tail}"));
    }

    /// A field name of a whole document (an insert's, a delete's, or one inside a value the
    /// change adds), checked against its siblings, whose skeletons are worked out once per
    /// level (`shapes`), so a wide document costs its size.
    fn name<'f>(&mut self, document: usize, parent: &str, key: &str, siblings: &'f [Field], shapes: &mut Option<Shapes<'f>>) {
        let here = join(parent, key);
        self.text(document, &here, "name", &[key]);
        let shapes = shapes.get_or_insert_with(|| {
            let mut m: Shapes = HashMap::new();
            for f in siblings {
                m.entry(skeleton(&f.key)).or_default().push(&f.key);
            }
            m
        });
        let twin = shapes.get(&skeleton(key)).and_then(|keys| keys.iter().find(|k| **k != key)).map(|t| join(parent, t));
        self.look_alike(document, &here, key, twin.as_deref());
    }

    /// Every name and text inside a value.
    fn value(&mut self, document: usize, path: &str, v: &Value, before: Option<&Value>) {
        let before_text = match before {
            Some(Value::String(s) | Value::Symbol(s) | Value::JavaScript(s)) => Some(&**s),
            _ => None,
        };
        match v {
            Value::String(s) | Value::Symbol(s) | Value::JavaScript(s) => {
                let mut texts = vec![&**s];
                texts.extend(before_text);
                self.text(document, path, "value", &texts);
            }
            Value::Document(fields) => self.fields(document, path, fields, true),
            Value::Array(items) => {
                for (i, item) in items.iter().enumerate() {
                    self.value(document, &bson::join_index(path, i), item, None);
                }
            }
            _ => {
                if let Some(t) = before_text {
                    self.text(document, path, "value", &[t]);
                }
            }
        }
    }

    fn fields(&mut self, document: usize, path: &str, fields: &[Field], _whole: bool) {
        let mut shapes = None;
        for f in fields {
            self.name(document, path, &f.key, fields, &mut shapes);
            self.value(document, &join(path, &f.key), &f.value, None);
        }
    }

    fn type_change(&mut self, document: usize, path: &str, b: &Value, a: &Value) {
        if b.type_word() != a.type_word() && !matches!(b, Value::Null) && !matches!(a, Value::Null) {
            self.add(
                document,
                path,
                "type",
                "value",
                format!(
                    "Changes type: was {} {}, becomes {} {}. Code that reads this field expecting {} will get something else.",
                    b.type_word(),
                    ejson::drawn(b),
                    a.type_word(),
                    ejson::drawn(a),
                    b.type_word()
                ),
            );
        }
    }

    /// The flags of one updated document: its `_id`, every name the change touches, and every
    /// value on a line.
    fn update(&mut self, i: usize, after: &Document, lines: &[FieldChange], touched: &[Touched]) {
        // The _id says which document is written: hidden characters in it matter even though
        // it never changes.
        if let Some(id) = after.get("_id") {
            self.value(i, "_id", id, None);
        }
        for t in touched {
            self.touched(i, t);
        }
        let removed: HashMap<&str, &Value> =
            lines.iter().filter(|c| c.state == State::Removed).filter_map(|c| c.before_value.as_ref().map(|v| (c.path.as_str(), v))).collect();
        for c in lines {
            match c.state {
                State::Order => {}
                State::Changed => {
                    let (b, a) = (c.before_value.as_ref(), c.after_value.as_ref());
                    if let (Some(b), Some(a)) = (b, a) {
                        self.type_change(i, &c.path, b, a);
                        if let (Value::String(x), Value::String(y)) = (b, a)
                            && skeleton(x) == skeleton(y)
                        {
                            self.add(
                                i,
                                &c.path,
                                "lookalike",
                                "value",
                                "The new value looks the same as the old one but is other text: letters that look alike, or the same letters written another way (G1-10). Check the bytes in the technical details.".to_string(),
                            );
                        }
                    }
                    if let Some(a) = a {
                        self.value(i, &c.path, a, b);
                    }
                }
                State::Added => {
                    if let (Some(b), Some(a)) = (removed.get(c.path.as_str()), &c.after_value) {
                        // A list item at one place, removed and added: its type change (G1-16).
                        self.type_change(i, &c.path, b, a);
                    }
                    if let Some(a) = &c.after_value {
                        self.value(i, &c.path, a, None);
                    }
                }
                State::Removed => {
                    if let Some(b) = &c.before_value {
                        self.value(i, &c.path, b, None);
                    }
                }
            }
        }
    }
}

/// The flags of a document change (R21), in the order the page lists them. A record that
/// does not draw has none (it is refused where it would be drawn).
pub fn flags(change: &Change) -> Vec<DocFlag> {
    document_view(change).map(|v| v.flags).unwrap_or_default()
}

/// What the Inbox counts of a waiting document change (R26): its flags, the delete's note
/// aside (as the rows family sets a delete's undo note apart), and whether it is a delete
/// that carries that note.
pub fn flag_count(change: &Change) -> (usize, bool) {
    let all = flags(change);
    (all.iter().filter(|f| f.kind != "unchecked").count(), all.iter().any(|f| f.kind == "unchecked"))
}

// ---- what the agent is told (R22) ---------------------------------------------------------

/// The documents of a change as `status` and `propose` give them to the agent (plan 3.2):
/// `[{id, changed: [{path, type_before?, type_after?, before?, after?, place?}],
/// unchanged_count}]`, values as strings of Canonical Extended JSON (a JSON object would lose
/// its key order in the answer), a side with no field having neither its value nor its
/// type, an added field its place. An order line is `{path, order_before, order_after}`. For
/// an insert or a delete, every top-level field but `_id` (the document's `id`). A record
/// that does not draw gives `[{error}]`.
pub fn agent_documents(change: &Change) -> J {
    let view = match document_view(change) {
        Ok(v) => v,
        Err(e) => return json!([{ "error": e }]),
    };
    let skip_id = view.action != Action::Update;
    J::Array(
        view.documents
            .iter()
            .map(|d| {
                let changed: Vec<J> = d
                    .changes
                    .iter()
                    .filter(|c| !(skip_id && c.path == "_id"))
                    .map(|c| {
                        let mut m = Map::new();
                        m.insert("path".into(), J::String(c.path.clone()));
                        if c.state == State::Order {
                            m.insert("order_before".into(), J::String(c.before.clone().unwrap_or_default()));
                            m.insert("order_after".into(), J::String(c.after.clone().unwrap_or_default()));
                        } else {
                            if let Some(b) = &c.before_value {
                                m.insert("type_before".into(), J::String(b.type_word().into()));
                                m.insert("before".into(), J::String(ejson::value_text(b)));
                            }
                            if let Some(a) = &c.after_value {
                                m.insert("type_after".into(), J::String(a.type_word().into()));
                                m.insert("after".into(), J::String(ejson::value_text(a)));
                            }
                            if let Some(p) = &c.place
                                && !skip_id
                            {
                                m.insert("place".into(), J::String(p.clone()));
                            }
                        }
                        J::Object(m)
                    })
                    .collect();
                json!({ "id": d.id, "changed": changed, "unchanged_count": d.unchanged })
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    // Chopmark's own checks beyond the test author's (tests_view.rs).
    use super::*;
    use crate::engine::documents::bson::tests::Rng;

    fn doc(fields: Vec<Field>) -> Document {
        bson::read(&bson::encode_fields(&fields), MAX_BSON_BYTES).unwrap()
    }

    fn f(k: &str, v: Value) -> Field {
        Field::new(k, v)
    }

    fn item(id: i32, q: i32) -> Value {
        Value::Document(vec![f("_id", Value::Int32(id)), f("q", Value::Int32(q))])
    }

    fn record(action: Action, docs: &[(&str, Option<Vec<u8>>, Option<Vec<u8>>)]) -> Change {
        let mut c = crate::store::tests::sample("00000000-0000-4000-8000-0000000000ab", crate::model::Status::Pending, "2026-12-18T00:00:00.000Z");
        c.action = Some(action);
        c.table = crate::model::TableName { schema: "shop".into(), name: "orders".into() };
        let list: Vec<record::RecordDocument> =
            docs.iter().map(|(id, b, a)| record::RecordDocument { id: id.to_string(), before: b.clone(), after: a.clone(), asked: "{}".into() }).collect();
        c.documents = Some(record::documents_value(&list));
        c
    }

    #[test]
    fn each_refusal_of_a_record_that_does_not_draw() {
        let one = bson::encode_fields(&[f("_id", Value::Int32(1)), f("s", Value::Null)]);
        let two = bson::encode_fields(&[f("_id", Value::Int32(2)), f("s", Value::Null)]);
        let id1 = r#"{"$numberInt":"1"}"#;
        for (c, says) in [
            (record(Action::Update, &[]), "holds no documents"),
            (record(Action::Update, &[(id1, Some(one.clone()), None)]), "does not have the images a change of action update has"),
            (record(Action::Insert, &[(id1, Some(one.clone()), Some(one.clone()))]), "action insert"),
            (record(Action::Delete, &[(id1, None, Some(one.clone()))]), "action delete"),
            (record(Action::Delete, &[(r#"{"$numberInt":"2"}"#, Some(one.clone()), None)]), "does not name the _id"),
            (record(Action::Update, &[(id1, Some(one.clone()), Some(two))]), "does not name the _id"),
            (record(Action::Delete, &[(id1, Some(vec![6, 0, 0, 0, 0]), None)]), "is not BSON"),
        ] {
            let e = document_view(&c).unwrap_err();
            assert!(e.contains(says), "{e}");
            assert!(flags(&c).is_empty() && agent_documents(&c)[0].get("error").is_some(), "a record that does not draw has no flags, and the agent is told why");
        }
        // The undo's title says so first.
        let mut undo = record(Action::Delete, &[(id1, Some(one), None)]);
        undo.kind = "undo".into();
        assert_eq!(document_view(&undo).unwrap().title(), "Undo: delete 1 document from shop.orders");
    }

    #[test]
    fn an_insert_says_whether_chopmark_made_its_id_and_the_agent_is_told_its_fields_but_not_its_id() {
        let after = bson::encode_fields(&[f("_id", Value::ObjectId([1; 12])), f("sku", Value::String("A".into()))]);
        let mut c = record(Action::Insert, &[(r#"{"$oid":"010101010101010101010101"}"#, None, Some(after))]);
        let asked = |text: &str, c: &mut Change| {
            let mut docs = record::read_documents(c).unwrap();
            docs[0].asked = text.into();
            c.documents = Some(record::documents_value(&docs));
        };
        asked(r#"{"insert":{"sku":"A"}}"#, &mut c);
        assert!(document_view(&c).unwrap().documents[0].id_made_by_chopmark);
        asked(r#"{"insert":{"_id":{"$oid":"010101010101010101010101"},"sku":"A"}}"#, &mut c);
        assert!(!document_view(&c).unwrap().documents[0].id_made_by_chopmark);
        assert_eq!(
            agent_documents(&c),
            serde_json::json!([{"id": "{\"$oid\":\"010101010101010101010101\"}", "changed": [{"path": "sku", "type_after": "string", "after": "\"A\""}], "unchanged_count": 0}])
        );
    }

    #[test]
    fn an_order_line_is_told_to_the_agent_with_both_orders() {
        let b = bson::encode_fields(&[f("_id", Value::Int32(1)), f("a", Value::Null), f("b", Value::Null), f("c", Value::Bool(true))]);
        let a = bson::encode_fields(&[f("_id", Value::Int32(1)), f("b", Value::Null), f("a", Value::Null), f("c", Value::Bool(false))]);
        let c = record(Action::Update, &[(r#"{"$numberInt":"1"}"#, Some(b), Some(a))]);
        let told = agent_documents(&c);
        assert_eq!(told[0]["changed"][1], serde_json::json!({"path": "", "order_before": "_id, a, b, c", "order_after": "_id, b, a, c"}));
        assert_eq!(document_view(&c).unwrap().layout(), "cards");
    }

    #[test]
    fn identifying_values_that_repeat_fall_back_to_position() {
        let b = doc(vec![f("l", Value::Array(vec![item(1, 1), item(1, 2)]))]);
        let a = doc(vec![f("l", Value::Array(vec![item(1, 1), item(1, 3)]))]);
        let lines = field_changes(&b, &a);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].path, "l[1].q");
    }

    #[test]
    fn a_list_that_shrinks_keeps_its_common_start() {
        let s = |x: &str| Value::String(x.into());
        let b = doc(vec![f("t", Value::Array(vec![s("a"), s("b"), s("c")]))]);
        let a = doc(vec![f("t", Value::Array(vec![s("a"), s("x")]))]);
        let lines: Vec<(String, &str)> = field_changes(&b, &a).into_iter().map(|c| (c.path, c.state.word())).collect();
        assert_eq!(lines, [("t[1]".into(), "removed"), ("t[2]".into(), "removed"), ("t[1]".into(), "added")]);
        assert_eq!(unchanged_count(&b, &a), 1);
    }

    #[test]
    fn a_changed_id_is_a_line_and_empty_containers_count_as_one_value() {
        let b = doc(vec![f("_id", Value::Int32(1)), f("e", Value::Array(vec![])), f("o", Value::Document(vec![]))]);
        let a = doc(vec![f("_id", Value::Int32(2)), f("e", Value::Array(vec![])), f("o", Value::Document(vec![]))]);
        assert_eq!(field_changes(&b, &a)[0].path, "_id");
        assert_eq!(unchanged_count(&b, &a), 2);
    }

    #[test]
    fn the_leaf_and_the_parent_of_a_path() {
        let b = doc(vec![f("s", Value::Document(vec![f("c", Value::Null), f("l", Value::Array(vec![Value::Null]))]))]);
        let a = doc(vec![f("s", Value::Document(vec![f("c", Value::Bool(true)), f("l", Value::Array(vec![Value::Bool(false)]))]))]);
        let lines = field_changes(&b, &a);
        assert_eq!((lines[0].parent(), lines[0].leaf(), lines[0].name.as_deref()), ("s.", "c", Some("c")));
        assert_eq!((lines[1].parent(), lines[1].leaf(), lines[1].name.as_deref()), ("s.l", "[0]", None));
    }

    #[test]
    fn a_wide_insert_of_look_alike_names_is_flagged_in_time_proportional_to_its_size() {
        let fields: Vec<Field> = (0..30_000).map(|i| f(&format!("\u{0430}{i}"), Value::Null)).collect();
        let mut c = crate::store::tests::sample("00000000-0000-4000-8000-0000000000aa", crate::model::Status::Pending, "2026-12-18T00:00:00.000Z");
        c.action = Some(Action::Insert);
        let bytes = bson::encode_fields(&fields);
        c.documents = Some(record::documents_value(&[record::RecordDocument { id: String::new(), before: None, after: Some(bytes), asked: "{}".into() }]));
        assert!(document_view(&c).is_err(), "an id that does not name the image is refused");
        let mut with_id = vec![f("_id", Value::Int32(1))];
        with_id.extend(fields);
        let bytes = bson::encode_fields(&with_id);
        c.documents = Some(record::documents_value(&[record::RecordDocument { id: "{\"$numberInt\":\"1\"}".into(), before: None, after: Some(bytes), asked: "{}".into() }]));
        let started = std::time::Instant::now();
        let all = flags(&c);
        assert_eq!(all.iter().filter(|x| x.kind == "lookalike").count(), 30_000);
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
        assert_eq!(flag_count(&c), (all.len(), false));
    }

    #[test]
    fn a_wide_document_is_compared_in_time_proportional_to_its_size() {
        let fields = |v: i32| (0..20_000).map(|i| f(&format!("f{i}"), Value::Int32(if i == 7 { v } else { 0 }))).collect::<Vec<_>>();
        let (b, a) = (doc(fields(1)), doc(fields(2)));
        let started = std::time::Instant::now();
        assert_eq!(field_changes(&b, &a).len(), 1);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    /// Random pairs of documents: the lines and the count never panic; equal documents have
    /// no line; any two documents whose bytes differ have at least one line.
    #[test]
    fn fuzz_any_difference_in_bytes_is_at_least_one_line() {
        let mut r = Rng(0xABCD_EF01_2345_6789);
        fn val(r: &mut Rng, depth: usize) -> Value {
            match r.below(if depth > 3 { 6 } else { 9 }) {
                0 => Value::Int32(r.below(3) as i32),
                1 => Value::Int64(r.below(3) as i64),
                2 => Value::Double(f64::to_bits(r.below(3) as f64)),
                3 => Value::String(["", "a", "b"][r.below(3)].into()),
                4 => Value::Null,
                5 => Value::Double(0x7FF8_0000_0000_0000 | r.below(3) as u64),
                6 | 7 => Value::Document((0..r.below(4)).map(|i| Field::new(["a", "b", "c", "_id"][i], val(r, depth + 1))).collect()),
                _ => Value::Array((0..r.below(4)).map(|_| val(r, depth + 1)).collect()),
            }
        }
        let mut differing = 0;
        for _ in 0..5_000 {
            let mk = |r: &mut Rng| {
                let mut names = vec!["_id", "a", "b", "c", "d"];
                if r.below(2) == 0 {
                    names.swap(1, 2);
                }
                doc(names.iter().take(1 + r.below(5)).map(|k| f(k, val(r, 1))).collect())
            };
            let (b, a) = (mk(&mut r), mk(&mut r));
            let lines = field_changes(&b, &a);
            let _ = unchanged_count(&b, &a);
            if b.as_bytes() == a.as_bytes() {
                assert!(lines.is_empty());
            } else {
                differing += 1;
                assert!(!lines.is_empty(), "{:?} / {:?}", b.fields(), a.fields());
                for l in &lines {
                    if l.state == State::Changed && l.type_before == l.type_after {
                        assert_ne!(l.before, l.after, "a change drawn as no change: {l:?}");
                    }
                }
            }
        }
        assert!(differing > 1000);
    }
}
