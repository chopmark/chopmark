// Chopmark's BSON reader and writer (engines plan 7.5). A document's bytes are the image of
// record: this module reads them exactly, refuses whatever it cannot read exactly, and writes
// what it read back byte for byte.
//
// What the reader checks, before it keeps anything (https://bsonspec.org/spec.html):
//   - the input is no longer than the caller's budget, and the declared length of the
//     document is exactly the input's length (so a length that lies is refused at once,
//     before anything is allocated for it);
//   - every embedded document, array, string, binary and code-with-scope length is checked
//     against the bytes of the document that holds it before the value is read;
//   - every terminator is where its length says it is; a key or a regular expression
//     component ends with its NUL inside its document;
//   - every key, string, symbol, JavaScript text, regular expression and DBPointer
//     namespace is UTF-8;
//   - only the type codes BSON defines are read; a boolean is 0 or 1; an old binary
//     (subtype 02) holds an inner length that agrees with its outer length;
//   - two fields of one name are refused at every level (which one would the server, a
//     driver and the page each believe?);
//   - nesting deeper than the limit is refused before it is read: the top-level document
//     is level 1 and each embedded document, array or scope adds one (ASSUMPTIONS.md, R4);
//     the reader recurses at most that deep, so no input can overflow the stack;
//   - degenerate BSON is refused (ASSUMPTIONS.md, R-dB): an array's keys must be "0", "1",
//     ... in order, and a regular expression's options must be known letters in
//     alphabetical order, each at most once. Every byte string Chopmark reads therefore has
//     one reading, and no two byte strings it reads draw the same.
//
// What it keeps: every value in a form that keeps its exact bytes (a double's bits, a
// decimal128's 16 bytes, an old binary's inner length, a timestamp's 8 bytes). `encode`
// writes the document again from that form, and the tests hold it equal to the input; two
// values are equal (`==`) exactly when their bytes are.
//
// Whether a document may be changed is a separate question (`Document::changeable`, plan
// 7.1): a document holding types the plan leaves out is still read, drawn and named.

use std::collections::HashSet;
use std::fmt;

/// The deepest nesting read: the top-level document is level 1 (engines plan 7.5; R4).
pub const MAX_DEPTH: usize = 100;
/// The largest document MongoDB stores (manual/reference/limits/): 16 MiB.
pub const MAX_BSON_BYTES: usize = 16 * 1024 * 1024;
/// The regular expression options BSON defines (bsonspec.org), in alphabetical order.
const REGEX_OPTIONS: &str = "ilmsux";

/// One field of a document: its name and its value, in the order they were stored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Field {
    pub key: Box<str>,
    pub value: Value,
}

impl Field {
    pub fn new(key: &str, value: Value) -> Field {
        Field { key: key.into(), value }
    }
}

/// A BSON value, kept so that it is written back to exactly the bytes it was read from.
/// Derived equality is therefore equality of bytes: `Double(bits)` compares bits, so -0.0
/// is not 0.0 and two NaN payloads differ; a decimal compares its 16 bytes, so 1.0 is not
/// 1.00; documents compare their fields in order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Value {
    /// 0x01: the double's bits as stored.
    Double(u64),
    /// 0x02.
    String(Box<str>),
    /// 0x03.
    Document(Vec<Field>),
    /// 0x04: the items in order (their keys are "0", "1", ... by the reader's rule).
    Array(Vec<Value>),
    /// 0x05: the subtype and the payload as stored (for subtype 02, the payload begins with
    /// its inner length, which the reader checked).
    Binary { subtype: u8, data: Box<[u8]> },
    /// 0x06 (deprecated).
    Undefined,
    /// 0x07.
    ObjectId([u8; 12]),
    /// 0x08.
    Bool(bool),
    /// 0x09: milliseconds since the epoch.
    Date(i64),
    /// 0x0A.
    Null,
    /// 0x0B.
    Regex { pattern: Box<str>, options: Box<str> },
    /// 0x0C (deprecated).
    DbPointer { namespace: Box<str>, id: [u8; 12] },
    /// 0x0D.
    JavaScript(Box<str>),
    /// 0x0E (deprecated).
    Symbol(Box<str>),
    /// 0x0F (deprecated): the code and its scope.
    CodeWithScope(Box<(Box<str>, Vec<Field>)>),
    /// 0x10.
    Int32(i32),
    /// 0x11: the 8 bytes as a little-endian u64 (increment in the low half, seconds in the
    /// high half).
    Timestamp(u64),
    /// 0x12.
    Int64(i64),
    /// 0x13: the 16 bytes as stored.
    Decimal128([u8; 16]),
    /// 0xFF.
    MinKey,
    /// 0x7F.
    MaxKey,
}

impl Value {
    /// The element's type code.
    pub fn type_code(&self) -> u8 {
        match self {
            Value::Double(_) => 0x01,
            Value::String(_) => 0x02,
            Value::Document(_) => 0x03,
            Value::Array(_) => 0x04,
            Value::Binary { .. } => 0x05,
            Value::Undefined => 0x06,
            Value::ObjectId(_) => 0x07,
            Value::Bool(_) => 0x08,
            Value::Date(_) => 0x09,
            Value::Null => 0x0A,
            Value::Regex { .. } => 0x0B,
            Value::DbPointer { .. } => 0x0C,
            Value::JavaScript(_) => 0x0D,
            Value::Symbol(_) => 0x0E,
            Value::CodeWithScope(_) => 0x0F,
            Value::Int32(_) => 0x10,
            Value::Timestamp(_) => 0x11,
            Value::Int64(_) => 0x12,
            Value::Decimal128(_) => 0x13,
            Value::MinKey => 0xFF,
            Value::MaxKey => 0x7F,
        }
    }

    /// The type's word, as the page and the agent say it (the owner's mock, with the types
    /// plan 7.1 leaves out added; ASSUMPTIONS.md, R16).
    pub fn type_word(&self) -> &'static str {
        match self {
            Value::Double(_) => "double",
            Value::String(_) => "string",
            Value::Document(_) => "object",
            Value::Array(_) => "array",
            Value::Binary { .. } => "binary",
            Value::Undefined => "undefined",
            Value::ObjectId(_) => "objectId",
            Value::Bool(_) => "bool",
            Value::Date(_) => "date",
            Value::Null => "null",
            Value::Regex { .. } => "regex",
            Value::DbPointer { .. } => "dbPointer",
            Value::JavaScript(_) => "javascript",
            Value::Symbol(_) => "symbol",
            Value::CodeWithScope(_) => "javascriptWithScope",
            Value::Int32(_) => "int32",
            Value::Timestamp(_) => "timestamp",
            Value::Int64(_) => "int64",
            Value::Decimal128(_) => "decimal128",
            Value::MinKey => "minKey",
            Value::MaxKey => "maxKey",
        }
    }

    /// The value's own bytes (without its type code and key), as BSON stores them.
    pub fn write(&self, out: &mut Vec<u8>) {
        match self {
            Value::Double(bits) => out.extend_from_slice(&bits.to_le_bytes()),
            Value::String(s) | Value::JavaScript(s) | Value::Symbol(s) => write_string(s, out),
            Value::Document(fields) => write_fields(fields, out),
            Value::Array(items) => write_array(items, out),
            Value::Binary { subtype, data } => {
                out.extend_from_slice(&(data.len() as i32).to_le_bytes());
                out.push(*subtype);
                out.extend_from_slice(data);
            }
            Value::Undefined | Value::Null | Value::MinKey | Value::MaxKey => {}
            Value::ObjectId(id) => out.extend_from_slice(id),
            Value::Bool(b) => out.push(*b as u8),
            Value::Date(ms) => out.extend_from_slice(&ms.to_le_bytes()),
            Value::Regex { pattern, options } => {
                out.extend_from_slice(pattern.as_bytes());
                out.push(0);
                out.extend_from_slice(options.as_bytes());
                out.push(0);
            }
            Value::DbPointer { namespace, id } => {
                write_string(namespace, out);
                out.extend_from_slice(id);
            }
            Value::CodeWithScope(cws) => {
                let start = out.len();
                out.extend_from_slice(&[0, 0, 0, 0]);
                write_string(&cws.0, out);
                write_fields(&cws.1, out);
                let total = (out.len() - start) as i32;
                out[start..start + 4].copy_from_slice(&total.to_le_bytes());
            }
            Value::Int32(i) => out.extend_from_slice(&i.to_le_bytes()),
            Value::Timestamp(t) => out.extend_from_slice(&t.to_le_bytes()),
            Value::Int64(i) => out.extend_from_slice(&i.to_le_bytes()),
            Value::Decimal128(b) => out.extend_from_slice(b),
        }
    }

    /// How many bytes `write` gives, computed without writing (for budgets).
    pub fn encoded_len(&self) -> usize {
        match self {
            Value::Double(_) | Value::Date(_) | Value::Timestamp(_) | Value::Int64(_) => 8,
            Value::String(s) | Value::JavaScript(s) | Value::Symbol(s) => 4 + s.len() + 1,
            Value::Document(fields) => fields_len(fields),
            Value::Array(items) => array_len(items),
            Value::Binary { data, .. } => 5 + data.len(),
            Value::Undefined | Value::Null | Value::MinKey | Value::MaxKey => 0,
            Value::ObjectId(_) => 12,
            Value::Bool(_) => 1,
            Value::Regex { pattern, options } => pattern.len() + 1 + options.len() + 1,
            Value::DbPointer { namespace, .. } => 4 + namespace.len() + 1 + 12,
            Value::CodeWithScope(cws) => 4 + 4 + cws.0.len() + 1 + fields_len(&cws.1),
            Value::Int32(_) => 4,
            Value::Decimal128(_) => 16,
        }
    }

    /// The value's bytes, with its type code first: two values are the same value exactly
    /// when these are equal.
    pub fn typed_bytes(&self) -> Vec<u8> {
        let mut out = vec![self.type_code()];
        self.write(&mut out);
        out
    }
}

/// A document read from bytes: the bytes exactly as given, and what they hold.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Document {
    bytes: Vec<u8>,
    fields: Vec<Field>,
}

impl Document {
    /// The bytes that were read (R2).
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// The document written again from the fields that were read (R3). Equal to
    /// `as_bytes` for every document `read` accepts.
    pub fn encode(&self) -> Vec<u8> {
        encode_fields(&self.fields)
    }

    /// The fields, in the order they were stored.
    pub fn fields(&self) -> &[Field] {
        &self.fields
    }

    /// The value of a top-level field.
    pub fn get(&self, key: &str) -> Option<&Value> {
        get(&self.fields, key)
    }

    /// Whether Chopmark may change this document (plan 7.1), at any depth (R5): only
    /// double, string, document, array, binary (not subtype 06, encrypted), ObjectId, bool,
    /// date, null, int32, int64 and decimal128; no field name that is empty, starts with
    /// `$` or holds `.`; an `_id` that is not an array. Err names the first place that is
    /// not, as the page writes paths (`o.deep[0].r`), and why.
    pub fn changeable(&self) -> Result<(), String> {
        changeable_fields(&self.fields, "", 1)
    }
}

/// The value of `key` among `fields`.
pub fn get<'a>(fields: &'a [Field], key: &str) -> Option<&'a Value> {
    fields.iter().find(|f| &*f.key == key).map(|f| &f.value)
}

/// A document's bytes from its fields.
pub fn encode_fields(fields: &[Field]) -> Vec<u8> {
    let mut out = Vec::with_capacity(fields_len(fields));
    write_fields(fields, &mut out);
    out
}

/// A document made from fields: written, then read back under `max_bytes` and the depth
/// limit, so it holds exactly what any document read from bytes holds.
pub fn document_of(fields: &[Field], max_bytes: usize) -> Result<Document, ReadError> {
    let len = fields_len(fields);
    if len > max_bytes.min(i32::MAX as usize) {
        return Err(ReadError::new(format!("the document would be {len} bytes, more than the {} allowed", max_bytes.min(i32::MAX as usize)), 0));
    }
    read(&encode_fields(fields), max_bytes)
}

fn write_string(s: &str, out: &mut Vec<u8>) {
    out.extend_from_slice(&((s.len() + 1) as i32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
    out.push(0);
}

fn write_fields(fields: &[Field], out: &mut Vec<u8>) {
    let start = out.len();
    out.extend_from_slice(&[0, 0, 0, 0]);
    for f in fields {
        out.push(f.value.type_code());
        out.extend_from_slice(f.key.as_bytes());
        out.push(0);
        f.value.write(out);
    }
    out.push(0);
    let len = (out.len() - start) as i32;
    out[start..start + 4].copy_from_slice(&len.to_le_bytes());
}

fn write_array(items: &[Value], out: &mut Vec<u8>) {
    let start = out.len();
    out.extend_from_slice(&[0, 0, 0, 0]);
    for (i, v) in items.iter().enumerate() {
        out.push(v.type_code());
        out.extend_from_slice(i.to_string().as_bytes());
        out.push(0);
        v.write(out);
    }
    out.push(0);
    let len = (out.len() - start) as i32;
    out[start..start + 4].copy_from_slice(&len.to_le_bytes());
}

fn fields_len(fields: &[Field]) -> usize {
    5 + fields.iter().map(|f| 1 + f.key.len() + 1 + f.value.encoded_len()).sum::<usize>()
}

fn array_len(items: &[Value]) -> usize {
    5 + items.iter().enumerate().map(|(i, v)| 1 + decimal_digits(i) + 1 + v.encoded_len()).sum::<usize>()
}

fn decimal_digits(mut n: usize) -> usize {
    let mut d = 1;
    while n >= 10 {
        n /= 10;
        d += 1;
    }
    d
}

// ---- reading ---------------------------------------------------------------------------

/// Why bytes were not read: what was wrong, where (the byte offset), and in which field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadError {
    what: String,
    at: usize,
    /// The field names from the innermost outwards, as the error came up.
    path: Vec<String>,
}

impl ReadError {
    fn new(what: impl Into<String>, at: usize) -> ReadError {
        ReadError { what: what.into(), at, path: Vec::new() }
    }

    fn within(mut self, segment: String) -> ReadError {
        self.path.push(segment);
        self
    }

    /// What was wrong, without where.
    pub fn what(&self) -> &str {
        &self.what
    }

    /// The field it was found in, as the page writes paths ("" at the top).
    pub fn path(&self) -> String {
        let mut out = String::new();
        for seg in self.path.iter().rev() {
            if seg.starts_with('[') || out.is_empty() {
                out.push_str(seg);
            } else {
                out.push('.');
                out.push_str(seg);
            }
        }
        out
    }
}

impl fmt::Display for ReadError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let path = self.path();
        if path.is_empty() {
            write!(f, "not BSON Chopmark can read exactly: {} (at byte {})", self.what, self.at)
        } else {
            write!(f, "not BSON Chopmark can read exactly: {} (at byte {}, in {})", self.what, self.at, path)
        }
    }
}

impl std::error::Error for ReadError {}

/// Reads one document of at most `max_bytes` bytes, nested at most MAX_DEPTH levels (R1).
pub fn read(bytes: &[u8], max_bytes: usize) -> Result<Document, ReadError> {
    read_with(bytes, max_bytes, MAX_DEPTH)
}

/// `read` with another depth limit: for replies from the server, whose own wrapping
/// documents hold stored documents a few levels down.
pub fn read_with(bytes: &[u8], max_bytes: usize, max_depth: usize) -> Result<Document, ReadError> {
    let fields = walk(bytes, max_bytes, max_depth, true)?;
    Ok(Document { bytes: bytes.to_vec(), fields })
}

/// Every check of `read_with`, keeping nothing: for a reply from the server, which the wire
/// client checks whole before it hands any part of it on. Memory stays at the path being
/// read, whatever the input.
pub fn check_with(bytes: &[u8], max_bytes: usize, max_depth: usize) -> Result<(), ReadError> {
    walk(bytes, max_bytes, max_depth, false).map(|_| ())
}

/// How many values (elements, at every level) a document holds, after every check of
/// `read`, keeping nothing; refused ("more than …") as soon as the count passes `limit`, so
/// the work is bounded by the limit as well as by the bytes (G1-3).
pub fn count_values(bytes: &[u8], max_bytes: usize, limit: usize) -> Result<usize, ReadError> {
    let reader = Reader { bytes, max_depth: MAX_DEPTH, keep: false, counted: std::cell::Cell::new(0), limit };
    check_envelope(bytes, max_bytes)?;
    reader.document(0, bytes.len(), 1)?;
    Ok(reader.counted.get())
}

fn check_envelope(bytes: &[u8], max_bytes: usize) -> Result<(), ReadError> {
    let budget = max_bytes.min(i32::MAX as usize);
    if bytes.len() > budget {
        return Err(ReadError::new(format!("{} bytes, more than the {budget} allowed", bytes.len()), 0));
    }
    if bytes.len() < 5 {
        return Err(ReadError::new(format!("{} bytes, fewer than the 5 of the smallest document", bytes.len()), 0));
    }
    let declared = le_i32(bytes, 0);
    if declared < 5 || declared as usize != bytes.len() {
        return Err(ReadError::new(format!("the document says it is {declared} bytes long, but it is {}", bytes.len()), 0));
    }
    Ok(())
}

fn walk(bytes: &[u8], max_bytes: usize, max_depth: usize, keep: bool) -> Result<Vec<Field>, ReadError> {
    check_envelope(bytes, max_bytes)?;
    let reader = Reader { bytes, max_depth, keep, counted: std::cell::Cell::new(0), limit: usize::MAX };
    reader.document(0, bytes.len(), 1)
}

struct Reader<'a> {
    bytes: &'a [u8],
    max_depth: usize,
    /// Whether to keep what is read (false: check only).
    keep: bool,
    /// Values read so far, and the most taken (`count_values`).
    counted: std::cell::Cell<usize>,
    limit: usize,
}

fn le_i32(b: &[u8], at: usize) -> i32 {
    i32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

fn arr<const N: usize>(b: &[u8], at: usize) -> [u8; N] {
    let mut out = [0u8; N];
    out.copy_from_slice(&b[at..at + N]);
    out
}

/// A key as an error names it: escaped, and cut when long.
fn shown_key(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let mut out = String::new();
    for (i, c) in text.chars().enumerate() {
        if i == 64 {
            out.push('…');
            break;
        }
        if c.is_control() || c == '\u{fffd}' {
            out.push_str(&format!("\\u{{{:x}}}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

impl<'a> Reader<'a> {
    /// The document whose length was checked to be `end - start`, at nesting level `depth`.
    fn document(&self, start: usize, end: usize, depth: usize) -> Result<Vec<Field>, ReadError> {
        let mut fields = Vec::new();
        let mut seen: HashSet<&'a [u8]> = HashSet::new();
        self.elements(start, end, depth, false, |key, value| {
            if !seen.insert(key) {
                return Err(format!("the field {} appears twice", shown_key(key)));
            }
            if self.keep {
                // The key was checked to be UTF-8 before this is called.
                let key = std::str::from_utf8(key).unwrap_or_default();
                fields.push(Field { key: key.into(), value });
            }
            Ok(())
        })?;
        Ok(fields)
    }

    fn array(&self, start: usize, end: usize, depth: usize) -> Result<Vec<Value>, ReadError> {
        let mut items = Vec::new();
        let mut count = 0usize;
        self.elements(start, end, depth, true, |key, value| {
            if key != count.to_string().as_bytes() {
                return Err(format!("an array whose item {count} has the key {}, not {count} (array keys are 0, 1, … in order)", shown_key(key)));
            }
            count += 1;
            if self.keep {
                items.push(value);
            }
            Ok(())
        })?;
        Ok(items)
    }

    /// Walks the elements of the document at `start..end`, handing each key and value to
    /// `keep`. The length at `start` was already checked to be `end - start`.
    fn elements(
        &self,
        start: usize,
        end: usize,
        depth: usize,
        is_array: bool,
        mut keep: impl FnMut(&'a [u8], Value) -> Result<(), String>,
    ) -> Result<(), ReadError> {
        let b: &'a [u8] = self.bytes;
        // The byte where the terminator must be; every element ends at or before it.
        let stop = end - 1;
        if b[stop] != 0 {
            return Err(ReadError::new("a document that does not end with its terminator (0x00)", stop));
        }
        let mut pos = start + 4;
        let mut index = 0usize;
        while pos < stop {
            let type_at = pos;
            let t = b[pos];
            pos += 1;
            if t == 0 {
                return Err(ReadError::new("a document whose terminator comes before its declared end", type_at));
            }
            let key_end = match b[pos..stop].iter().position(|c| *c == 0) {
                Some(n) => pos + n,
                None => return Err(ReadError::new("a field name that does not end inside its document", pos)),
            };
            let key = &b[pos..key_end];
            let segment = || if is_array { format!("[{index}]") } else { shown_key(key) };
            if std::str::from_utf8(key).is_err() {
                return Err(ReadError::new("a field name that is not UTF-8", pos).within(segment()));
            }
            pos = key_end + 1;
            self.counted.set(self.counted.get() + 1);
            if self.counted.get() > self.limit {
                return Err(ReadError::new(format!("more than {} values", self.limit), type_at));
            }
            let (value, next) = self.value(t, pos, stop, depth).map_err(|e| e.within(segment()))?;
            keep(key, value).map_err(|what| ReadError::new(what, type_at).within(segment()))?;
            pos = next;
            index += 1;
        }
        Ok(())
    }

    /// A length-prefixed string at `pos`, ending at or before `limit`: (text, end).
    fn string(&self, pos: usize, limit: usize, what: &str) -> Result<(Box<str>, usize), ReadError> {
        let b = self.bytes;
        if limit < pos + 4 {
            return Err(ReadError::new(format!("{what} cut short"), pos));
        }
        let n = le_i32(b, pos);
        if n < 1 {
            return Err(ReadError::new(format!("{what} whose length is {n}"), pos));
        }
        let end = pos.checked_add(4 + n as usize).filter(|e| *e <= limit);
        let Some(end) = end else {
            return Err(ReadError::new(format!("{what} whose length ({n}) runs past its document"), pos));
        };
        if b[end - 1] != 0 {
            return Err(ReadError::new(format!("{what} that does not end with NUL where its length says"), end - 1));
        }
        match std::str::from_utf8(&b[pos + 4..end - 1]) {
            Ok(s) => Ok((s.into(), end)),
            Err(_) => Err(ReadError::new(format!("{what} that is not UTF-8"), pos + 4)),
        }
    }

    /// A NUL-terminated string at `pos`, ending before `limit`: (text, end).
    fn cstring(&self, pos: usize, limit: usize, what: &str) -> Result<(Box<str>, usize), ReadError> {
        let b = self.bytes;
        let Some(n) = b[pos.min(limit)..limit].iter().position(|c| *c == 0) else {
            return Err(ReadError::new(format!("{what} that does not end inside its document"), pos));
        };
        match std::str::from_utf8(&b[pos..pos + n]) {
            Ok(s) => Ok((s.into(), pos + n + 1)),
            Err(_) => Err(ReadError::new(format!("{what} that is not UTF-8"), pos)),
        }
    }

    /// A length-prefixed embedded document at `pos`, ending at or before `limit`: its
    /// length after checks.
    fn embedded_len(&self, pos: usize, limit: usize, what: &str, depth: usize) -> Result<usize, ReadError> {
        if limit < pos + 4 {
            return Err(ReadError::new(format!("{what} cut short"), pos));
        }
        let n = le_i32(self.bytes, pos);
        if n < 5 {
            return Err(ReadError::new(format!("{what} whose length is {n}"), pos));
        }
        if pos + n as usize > limit {
            return Err(ReadError::new(format!("{what} whose length ({n}) runs past the document that holds it"), pos));
        }
        if depth + 1 > self.max_depth {
            return Err(ReadError::new(format!("nesting deeper than {} levels", self.max_depth), pos));
        }
        Ok(n as usize)
    }

    fn fixed(&self, pos: usize, limit: usize, n: usize, what: &str) -> Result<usize, ReadError> {
        if limit < pos + n { Err(ReadError::new(format!("{what} cut short"), pos)) } else { Ok(pos + n) }
    }

    /// The value of type `t` at `pos`, which must end at or before `limit`: (value, end).
    /// Only the types that hold documents are read here, so that this function's frame, which
    /// sits on the stack once per level, stays small (G1-19); every other type is `leaf`'s.
    fn value(&self, t: u8, pos: usize, limit: usize, depth: usize) -> Result<(Value, usize), ReadError> {
        match t {
            0x03 => {
                let n = self.embedded_len(pos, limit, "an embedded document", depth)?;
                Ok((Value::Document(self.document(pos, pos + n, depth + 1)?), pos + n))
            }
            0x04 => {
                let n = self.embedded_len(pos, limit, "an array", depth)?;
                Ok((Value::Array(self.array(pos, pos + n, depth + 1)?), pos + n))
            }
            _ => self.leaf(t, pos, limit, depth),
        }
    }

    #[inline(never)]
    fn leaf(&self, t: u8, pos: usize, limit: usize, depth: usize) -> Result<(Value, usize), ReadError> {
        let b = self.bytes;
        Ok(match t {
            0x01 => {
                let end = self.fixed(pos, limit, 8, "a double")?;
                (Value::Double(u64::from_le_bytes(arr(b, pos))), end)
            }
            0x02 => {
                let (s, end) = self.string(pos, limit, "a string")?;
                (Value::String(s), end)
            }
            0x03 => {
                let n = self.embedded_len(pos, limit, "an embedded document", depth)?;
                (Value::Document(self.document(pos, pos + n, depth + 1)?), pos + n)
            }
            0x04 => {
                let n = self.embedded_len(pos, limit, "an array", depth)?;
                (Value::Array(self.array(pos, pos + n, depth + 1)?), pos + n)
            }
            0x05 => {
                if limit < pos + 5 {
                    return Err(ReadError::new("a binary value cut short", pos));
                }
                let n = le_i32(b, pos);
                if n < 0 {
                    return Err(ReadError::new(format!("a binary value whose length is {n}"), pos));
                }
                let end = pos + 5 + n as usize;
                if end > limit {
                    return Err(ReadError::new(format!("a binary value whose length ({n}) runs past its document"), pos));
                }
                let subtype = b[pos + 4];
                let data = &b[pos + 5..end];
                if subtype == 0x02 && (data.len() < 4 || le_i32(data, 0) != n - 4) {
                    return Err(ReadError::new("an old binary value (subtype 02) whose inner length disagrees with its length", pos));
                }
                (Value::Binary { subtype, data: data.into() }, end)
            }
            0x06 => (Value::Undefined, pos),
            0x07 => {
                let end = self.fixed(pos, limit, 12, "an ObjectId")?;
                (Value::ObjectId(arr(b, pos)), end)
            }
            0x08 => {
                let end = self.fixed(pos, limit, 1, "a boolean")?;
                match b[pos] {
                    0 => (Value::Bool(false), end),
                    1 => (Value::Bool(true), end),
                    other => return Err(ReadError::new(format!("a boolean whose byte is {other}, not 0 or 1"), pos)),
                }
            }
            0x09 => {
                let end = self.fixed(pos, limit, 8, "a date")?;
                (Value::Date(i64::from_le_bytes(arr(b, pos))), end)
            }
            0x0A => (Value::Null, pos),
            0x0B => {
                let (pattern, at) = self.cstring(pos, limit, "a regular expression's pattern")?;
                let (options, end) = self.cstring(at, limit, "a regular expression's options")?;
                let mut last = None;
                for c in options.chars() {
                    if !REGEX_OPTIONS.contains(c) {
                        return Err(ReadError::new(format!("a regular expression option {:?} that BSON does not define", c), at));
                    }
                    if last.is_some_and(|l| l >= c) {
                        return Err(ReadError::new("regular expression options that are not in alphabetical order, each once", at));
                    }
                    last = Some(c);
                }
                (Value::Regex { pattern, options }, end)
            }
            0x0C => {
                let (namespace, at) = self.string(pos, limit, "a DBPointer's namespace")?;
                let end = self.fixed(at, limit, 12, "a DBPointer's ObjectId")?;
                (Value::DbPointer { namespace, id: arr(b, at) }, end)
            }
            0x0D => {
                let (s, end) = self.string(pos, limit, "a JavaScript value")?;
                (Value::JavaScript(s), end)
            }
            0x0E => {
                let (s, end) = self.string(pos, limit, "a symbol")?;
                (Value::Symbol(s), end)
            }
            0x0F => {
                if limit < pos + 4 {
                    return Err(ReadError::new("code with scope cut short", pos));
                }
                let total = le_i32(b, pos);
                // Its own length, a string of at least one byte, a document of at least five.
                if total < 14 {
                    return Err(ReadError::new(format!("code with scope whose length is {total}"), pos));
                }
                let end = pos + total as usize;
                if end > limit {
                    return Err(ReadError::new(format!("code with scope whose length ({total}) runs past its document"), pos));
                }
                let (code, at) = self.string(pos + 4, end, "code with scope's code")?;
                let n = self.embedded_len(at, end, "code with scope's scope", depth)?;
                if at + n != end {
                    return Err(ReadError::new("code with scope whose parts do not add up to its length", pos));
                }
                let scope = self.document(at, end, depth + 1)?;
                (Value::CodeWithScope(Box::new((code, scope))), end)
            }
            0x10 => {
                let end = self.fixed(pos, limit, 4, "an int32")?;
                (Value::Int32(le_i32(b, pos)), end)
            }
            0x11 => {
                let end = self.fixed(pos, limit, 8, "a timestamp")?;
                (Value::Timestamp(u64::from_le_bytes(arr(b, pos))), end)
            }
            0x12 => {
                let end = self.fixed(pos, limit, 8, "an int64")?;
                (Value::Int64(i64::from_le_bytes(arr(b, pos))), end)
            }
            0x13 => {
                let end = self.fixed(pos, limit, 16, "a decimal128")?;
                (Value::Decimal128(arr(b, pos)), end)
            }
            0xFF => (Value::MinKey, pos),
            0x7F => (Value::MaxKey, pos),
            other => return Err(ReadError::new(format!("the type code 0x{other:02X}, which BSON does not define"), pos - 1)),
        })
    }
}

// ---- what plan 7.1 lets Chopmark change -------------------------------------------------

/// A path as the page writes it: `a.b` for a field of a document, `a[0]` for an item.
pub fn join_key(parent: &str, key: &str) -> String {
    if parent.is_empty() { key.to_string() } else { format!("{parent}.{key}") }
}

pub fn join_index(parent: &str, index: usize) -> String {
    format!("{parent}[{index}]")
}

fn changeable_fields(fields: &[Field], path: &str, depth: usize) -> Result<(), String> {
    for f in fields {
        let here = join_key(path, &f.key);
        if f.key.is_empty() {
            let place = if path.is_empty() { "at the top of the document".to_string() } else { format!("in {path}") };
            return Err(format!("a field with an empty name {place}: no path can name it, so Chopmark cannot change this document"));
        }
        if f.key.starts_with('$') {
            return Err(format!("{here}: a field name that starts with $, which Chopmark does not change"));
        }
        if f.key.contains('.') {
            return Err(format!("{here}: a field name that holds a dot, which no path can name exactly, so Chopmark does not change it"));
        }
        if depth == 1 && &*f.key == "_id" && matches!(f.value, Value::Array(_)) {
            return Err("_id: an array, which MongoDB does not allow as an _id".to_string());
        }
        changeable_value(&f.value, &here, depth)?;
    }
    Ok(())
}

fn changeable_value(v: &Value, here: &str, depth: usize) -> Result<(), String> {
    match v {
        Value::Double(_)
        | Value::String(_)
        | Value::ObjectId(_)
        | Value::Bool(_)
        | Value::Date(_)
        | Value::Null
        | Value::Int32(_)
        | Value::Int64(_)
        | Value::Decimal128(_) => Ok(()),
        Value::Binary { subtype: 0x06, .. } => {
            Err(format!("{here}: an encrypted value (binary subtype 06), which Chopmark cannot show or compare as the person would read it"))
        }
        Value::Binary { .. } => Ok(()),
        Value::Document(fields) => changeable_fields(fields, here, depth + 1),
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                changeable_value(item, &join_index(here, i), depth + 1)?;
            }
            Ok(())
        }
        other => Err(format!("{here}: a value of type {}, which Chopmark does not change in this release", other.type_word())),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    // Chopmark's own checks of the reader, beyond the test author's (tests_bson.rs): one test
    // per refusal, and bounded fuzzing (random documents written and read back; random and
    // mutated bytes that must end in a value or a refusal, never a panic).
    use super::*;

    fn doc(fields: Vec<Field>) -> Vec<u8> {
        encode_fields(&fields)
    }

    fn f(k: &str, v: Value) -> Field {
        Field::new(k, v)
    }

    fn refused(bytes: &[u8], says: &str) {
        match read(bytes, MAX_BSON_BYTES) {
            Ok(_) => panic!("read: {bytes:02x?}"),
            Err(e) => assert!(e.to_string().contains(says), "{e} does not say {says:?}"),
        }
    }

    #[test]
    fn each_refusal_says_what_was_wrong() {
        refused(&[], "fewer than the 5");
        refused(&[5, 0, 0, 0], "fewer than the 5");
        refused(&[6, 0, 0, 0, 0], "says it is 6 bytes long, but it is 5");
        refused(&[5, 0, 0, 0, 1], "terminator");
        refused(&[7, 0, 0, 0, 0x0A, 0x41, 0], "field name that does not end");
        refused(&[8, 0, 0, 0, 0x0A, b'a', 0, 0][..7], "says it is 8");
        // A double where only its key fits: cut short, never a read past the end.
        refused(&[7, 0, 0, 0, 0x01, 0, 0], "a double cut short");
        refused(&doc(vec![f("a", Value::Null), f("a", Value::Null)]), "the field a appears twice");
        let mut b = doc(vec![f("a", Value::Bool(true))]);
        b[7] = 2;
        refused(&b, "boolean whose byte is 2");
        let mut b = doc(vec![f("a", Value::Null)]);
        b[4] = 0x14;
        refused(&b, "type code 0x14");
        let mut b = doc(vec![f("a", Value::String("xy".into()))]);
        b[7..11].copy_from_slice(&(-1i32).to_le_bytes());
        refused(&b, "a string whose length is -1");
        b[7..11].copy_from_slice(&255i32.to_le_bytes());
        refused(&b, "a string whose length (255) runs past its document");
        let mut b = doc(vec![f("é", Value::Null)]);
        b[5] = 0xff;
        refused(&b, "field name that is not UTF-8");
        let mut b = doc(vec![f("a", Value::String("é".into()))]);
        b[11] = 0xff;
        refused(&b, "a string that is not UTF-8");
        refused(&doc(vec![f("r", Value::Regex { pattern: "a".into(), options: "q".into() })]), "option 'q'");
        refused(&doc(vec![f("r", Value::Regex { pattern: "a".into(), options: "ii".into() })]), "alphabetical order, each once");
        let binary = doc(vec![f("b", Value::Binary { subtype: 2, data: vec![9, 0, 0, 0, 1].into() })]);
        refused(&binary, "inner length disagrees");
        let mut deep = doc(vec![f("x", Value::Null)]);
        for _ in 0..MAX_DEPTH {
            deep = doc(vec![f("a", read_raw_doc(&deep))]);
        }
        refused(&deep, "deeper than 100");
        assert!(read(&deep, MAX_BSON_BYTES).unwrap_err().path().starts_with("a.a.a"), "the error names where");
        let items = doc(vec![f("a", Value::Array(vec![Value::Null, Value::Null]))]);
        let mut swapped = items.clone();
        swapped[12] = b'1';
        refused(&swapped, "has the key 1, not 0");
        let mut cws = doc(vec![f("w", Value::CodeWithScope(Box::new(("x".into(), vec![]))))]);
        cws[7] = 13;
        refused(&cws, "code with scope whose length is 13");
        // The scope's own length says less than the code-with-scope's length leaves for it.
        let mut cws = doc(vec![f("w", Value::CodeWithScope(Box::new(("x".into(), vec![f("k", Value::Null)]))))]);
        let total = i32::from_le_bytes([cws[7], cws[8], cws[9], cws[10]]);
        cws[7..11].copy_from_slice(&(total - 1).to_le_bytes());
        refused(&cws, "");
        // A terminator inside a document, before its end.
        let mut early = doc(vec![f("a", Value::Null), f("b", Value::Null)]);
        early[7] = 0;
        refused(&early, "terminator comes before its declared end");
        // An embedded document whose length runs past the one that holds it.
        let mut past = doc(vec![f("o", Value::Document(vec![f("x", Value::Null)])), f("y", Value::Null)]);
        past[7] = 40;
        refused(&past, "runs past the document that holds it");
        // A binary value whose length is negative, or runs past.
        let mut bin = doc(vec![f("b", Value::Binary { subtype: 0, data: vec![1, 2].into() })]);
        bin[7..11].copy_from_slice(&(-2i32).to_le_bytes());
        refused(&bin, "binary value whose length is -2");
        bin[7..11].copy_from_slice(&50i32.to_le_bytes());
        refused(&bin, "binary value whose length (50) runs past");
        // A DBPointer whose ObjectId is cut short.
        let ptr = doc(vec![f("p", Value::DbPointer { namespace: "d.c".into(), id: [1; 12] })]);
        let mut short = ptr[..ptr.len() - 5].to_vec();
        short.push(0);
        let n = short.len() as i32;
        short[..4].copy_from_slice(&n.to_le_bytes());
        refused(&short, "DBPointer's ObjectId cut short");
    }

    /// A document's bytes as a Value, through the reader (the bytes are trusted here).
    fn read_raw_doc(bytes: &[u8]) -> Value {
        Value::Document(read_with(bytes, MAX_BSON_BYTES, 10_000).unwrap().fields)
    }

    #[test]
    fn the_budget_is_held_before_anything_is_read() {
        let b = doc(vec![f("s", Value::String("x".repeat(100).into()))]);
        assert!(read(&b, b.len()).is_ok());
        let e = read(&b, b.len() - 1).unwrap_err();
        assert!(e.to_string().contains("more than the"), "{e}");
        // A budget over i32::MAX is held to it.
        assert!(read(&b, usize::MAX).is_ok());
    }

    #[test]
    fn document_of_reads_back_what_it_wrote_and_refuses_over_the_budget() {
        let fields = vec![f("_id", Value::Int32(1)), f("s", Value::String("x".repeat(50).into()))];
        let d = document_of(&fields, 1000).unwrap();
        assert_eq!(d.fields(), &fields[..]);
        assert!(document_of(&fields, 20).is_err());
        assert!(document_of(&[f("a", Value::Null), f("a", Value::Null)], 1000).is_err(), "a duplicate is refused here too");
    }

    #[test]
    fn encoded_len_is_the_length_written() {
        for v in sample_values() {
            let mut out = Vec::new();
            v.write(&mut out);
            assert_eq!(out.len(), v.encoded_len(), "{v:?}");
        }
    }

    fn sample_values() -> Vec<Value> {
        vec![
            Value::Double(1.5f64.to_bits()),
            Value::String("é".into()),
            Value::Document(vec![f("a", Value::Int32(1))]),
            Value::Array((0..12).map(|i| Value::Int64(i)).collect()),
            Value::Binary { subtype: 2, data: vec![1, 0, 0, 0, 7].into() },
            Value::Undefined,
            Value::ObjectId([3; 12]),
            Value::Bool(true),
            Value::Date(-5),
            Value::Null,
            Value::Regex { pattern: "^a".into(), options: "im".into() },
            Value::DbPointer { namespace: "db.c".into(), id: [1; 12] },
            Value::JavaScript("x".into()),
            Value::Symbol("s".into()),
            Value::CodeWithScope(Box::new(("c".into(), vec![f("k", Value::Null)]))),
            Value::Int32(-1),
            Value::Timestamp(7),
            Value::Int64(i64::MIN),
            Value::Decimal128([9; 16]),
            Value::MinKey,
            Value::MaxKey,
        ]
    }

    /// A small deterministic generator (xorshift), so fuzz runs are repeatable.
    pub(crate) struct Rng(pub u64);
    impl Rng {
        pub(crate) fn next(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }
        pub(crate) fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    fn random_value(r: &mut Rng, depth: usize) -> Value {
        let pick = if depth > 4 { r.below(19) } else { r.below(21) };
        match pick {
            0 => Value::Double(r.next()),
            1 => Value::String(["", "a", "é☆😀", "a\u{0}b", "\u{202e}x"][r.below(5)].into()),
            2 => Value::Binary { subtype: [0u8, 4, 0x80, 6, 9][r.below(5)], data: vec![r.next() as u8; r.below(20)].into() },
            3 => Value::Undefined,
            4 => Value::ObjectId([r.next() as u8; 12]),
            5 => Value::Bool(r.below(2) == 1),
            6 => Value::Date(r.next() as i64),
            7 => Value::Null,
            8 => Value::Regex { pattern: "a.*".into(), options: ["", "i", "imx", "su"][r.below(4)].into() },
            9 => Value::DbPointer { namespace: "d.c".into(), id: [r.next() as u8; 12] },
            10 => Value::JavaScript("f()".into()),
            11 => Value::Symbol("s".into()),
            12 => Value::Int32(r.next() as i32),
            13 => Value::Timestamp(r.next()),
            14 => Value::Int64(r.next() as i64),
            15 => Value::Decimal128((r.next() as u128 | ((r.next() as u128) << 64)).to_le_bytes()),
            16 => Value::MinKey,
            17 => Value::MaxKey,
            18 => {
                let n = r.below(4);
                Value::Binary { subtype: 2, data: [(n as i32).to_le_bytes().to_vec(), vec![1; n]].concat().into() }
            }
            19 => Value::Document((0..r.below(5)).map(|i| f(&format!("k{i}"), random_value(r, depth + 1))).collect()),
            _ => {
                if r.below(2) == 0 {
                    Value::Array((0..r.below(5)).map(|_| random_value(r, depth + 1)).collect())
                } else {
                    Value::CodeWithScope(Box::new(("c".into(), (0..r.below(3)).map(|i| f(&format!("v{i}"), random_value(r, depth + 1))).collect())))
                }
            }
        }
    }

    #[test]
    fn fuzz_random_documents_are_read_back_exactly() {
        let mut r = Rng(0x9E37_79B9_7F4A_7C15);
        for _ in 0..3_000 {
            let fields: Vec<Field> = (0..r.below(8)).map(|i| f(&format!("f{i}"), random_value(&mut r, 1))).collect();
            let bytes = encode_fields(&fields);
            let d = read(&bytes, MAX_BSON_BYTES).unwrap_or_else(|e| panic!("{e}: {fields:?}"));
            assert_eq!(d.fields(), &fields[..]);
            assert_eq!(d.encode(), bytes);
        }
    }

    #[test]
    fn fuzz_mutated_and_random_bytes_end_in_a_value_or_a_refusal() {
        let mut r = Rng(0x1234_5678_9ABC_DEF1);
        let mut read_ok = 0usize;
        let mut tries = 0usize;
        for _ in 0..400 {
            let fields: Vec<Field> = (0..1 + r.below(6)).map(|i| f(&format!("f{i}"), random_value(&mut r, 1))).collect();
            let base = encode_fields(&fields);
            for _ in 0..40 {
                let mut m = base.clone();
                for _ in 0..1 + r.below(3) {
                    let at = r.below(m.len());
                    m[at] = r.next() as u8;
                }
                if r.below(10) == 0 {
                    let cut = r.below(m.len());
                    m.truncate(cut);
                }
                tries += 1;
                if let Ok(d) = read(&m, MAX_BSON_BYTES) {
                    read_ok += 1;
                    assert_eq!(d.as_bytes(), &m[..]);
                    assert_eq!(d.encode(), m, "what is read is written back exactly");
                }
            }
        }
        for _ in 0..20_000 {
            let n = r.below(64);
            let mut m: Vec<u8> = (0..n).map(|_| r.next() as u8).collect();
            if n >= 5 {
                m[..4].copy_from_slice(&(n as i32).to_le_bytes());
                m[n - 1] = 0;
            }
            tries += 1;
            if let Ok(d) = read(&m, MAX_BSON_BYTES) {
                read_ok += 1;
                assert_eq!(d.encode(), m);
            }
        }
        assert!(tries == 36_000 && read_ok > 0, "{read_ok} of {tries} read");
    }

    #[test]
    fn changeable_names_the_place_and_the_reason() {
        let d = read(&doc(vec![f("_id", Value::Int32(1)), f("o", Value::Document(vec![f("", Value::Null)]))]), 1000).unwrap();
        assert!(d.changeable().unwrap_err().contains("in o"));
        let d = read(&doc(vec![f("a", Value::Array(vec![Value::Null, Value::Symbol("s".into())]))]), 1000).unwrap();
        assert_eq!(d.changeable().unwrap_err(), "a[1]: a value of type symbol, which Chopmark does not change in this release");
        // An _id array deeper down is an ordinary array.
        let d = read(&doc(vec![f("o", Value::Document(vec![f("_id", Value::Array(vec![]))]))]), 1000).unwrap();
        assert!(d.changeable().is_ok());
    }

    #[test]
    fn a_reply_may_be_read_deeper_than_a_stored_document() {
        let mut deep = doc(vec![f("x", Value::Null)]);
        for _ in 0..MAX_DEPTH + 2 {
            deep = doc(vec![f("a", read_raw_doc(&deep))]);
        }
        assert!(read(&deep, MAX_BSON_BYTES).is_err());
        assert!(read_with(&deep, MAX_BSON_BYTES, MAX_DEPTH + 8).is_ok());
        assert!(check_with(&deep, MAX_BSON_BYTES, MAX_DEPTH + 8).is_ok());
        assert!(check_with(&deep, MAX_BSON_BYTES, MAX_DEPTH).is_err());
    }

    #[test]
    fn checking_only_refuses_exactly_what_reading_refuses() {
        let mut r = Rng(0x0C4E_C4ED_0000_0001);
        for _ in 0..300 {
            let fields: Vec<Field> = (0..1 + r.below(6)).map(|i| f(&format!("f{i}"), random_value(&mut r, 1))).collect();
            let base = encode_fields(&fields);
            for _ in 0..30 {
                let mut m = base.clone();
                let at = r.below(m.len());
                m[at] = r.next() as u8;
                assert_eq!(read(&m, MAX_BSON_BYTES).map(|_| ()), check_with(&m, MAX_BSON_BYTES, MAX_DEPTH), "{m:02x?}");
            }
        }
    }
}
