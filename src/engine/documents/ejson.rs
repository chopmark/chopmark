// Canonical Extended JSON v2 (engines plan 7.4 and 7.5;
// https://github.com/mongodb/specifications/blob/master/source/extended-json/extended-json.md).
//
// Out: the text people and the agent are given for a document, derived from its bytes and
// never compared (plan 7.5: equality is on bytes). One form: no white space, keys in the
// document's order, strings escaped as every other JSON Chopmark writes
// (`canonical::write_string`: quote, backslash, control characters, nothing else), every
// non-string scalar in its canonical wrapper. The specification leaves the text of a double
// open ("a decimal string"); Chopmark writes the shortest text that reads back to the same
// bits, plainly from 1E-4 up to below 1E+16 with at least one digit after the point
// ("1.0", "0.001"), and otherwise as d.dddE+n ("1.2345678921232E+18"), as the BSON corpus
// writes its doubles. A decimal128 is written by the specification's own rule
// (bson-decimal128/decimal128.md, "To String Representation").
//
// In: a document the agent gives, as text (`from_agent`). Narrower than the specification
// on purpose, so that one text gives one byte string and nothing is guessed:
//   - a bare JSON number is refused, with plan 7.4's sentence: its BSON type would be a
//     guess;
//   - $numberInt and $numberLong only in their one canonical text (no sign but "-", no
//     leading zeros, no "-0", no white space); $numberDouble and $numberDecimal only as
//     the canonical text of the value they give, so no text is rounded, clamped or
//     normalised silently (19.90 stays 19.90; "1e3" is refused with "give 1E+3");
//   - NaN and the infinities are refused (R8c);
//   - $date only as {"$numberLong": "<canonical integer>"};
//   - $oid as 24 lower-case hexadecimal digits;
//   - $binary only with subtypes 00 and 04, base64 padded and canonical, 04 of 16 bytes
//     (R8b);
//   - every other wrapper (regular expressions, code, timestamps, MinKey, MaxKey,
//     undefined, symbols, DBPointers, $uuid, the legacy $binary/$type form) is refused:
//     plan 7.1 leaves those types out;
//   - a key that starts with $ outside a wrapper, holds a dot, is empty or holds a NUL is
//     refused, naming it; a key given twice in one object is refused (json.rs);
//   - a wrapper with any other key beside its own is refused;
//   - a string stays a string, whatever it looks like (a date, an ObjectId, "true").
// Depth and size are held as for stored documents: the agent's document is level 1, at
// most MAX_DEPTH levels, at most `max_bytes` bytes of BSON.

use super::bson::{self, Document, Field, MAX_DEPTH, Value};
use super::json::{self, Json};

/// What a bare number's refusal asks for (plan 7.4, its words).
pub const GIVE_THE_TYPE: &str =
    "give the type: {\"$numberInt\": \"5\"}, {\"$numberLong\": …}, {\"$numberDouble\": …} or {\"$numberDecimal\": …}";

/// Canonical Extended JSON of a whole document (R6).
pub fn canonical(d: &Document) -> String {
    let mut out = String::new();
    write_fields(d.fields(), &mut out, Mode::Canonical);
    out
}

/// Canonical Extended JSON of one value.
pub fn value_text(v: &Value) -> String {
    let mut out = String::new();
    write_value(v, &mut out, Mode::Canonical);
    out
}

/// Canonical Extended JSON of the document's `_id`, None when it has none (R7).
pub fn id_text(d: &Document) -> Option<String> {
    d.get("_id").map(value_text)
}

/// How a value is drawn on the page (R17): a string as JSON; an int32, int64, double or
/// decimal128 as the text inside its canonical wrapper (the type word goes beside it);
/// anything else as its Canonical Extended JSON. Where two byte strings would print the
/// same text (a NaN with a payload, a decimal128 stored in a form that is not canonical),
/// the drawn text says so, with the bits, at any depth: "NaN (bits 7ff8000000000012)".
pub fn drawn(v: &Value) -> String {
    match v {
        Value::Int32(i) => i.to_string(),
        Value::Int64(i) => i.to_string(),
        Value::Double(bits) => double_drawn(*bits),
        Value::Decimal128(b) => decimal_drawn(b),
        other => {
            let mut out = String::new();
            write_value(other, &mut out, Mode::Drawn);
            out
        }
    }
}

/// A value as the page draws it inside a list of values, with its type always written: the
/// Canonical Extended JSON form, with the bits of a NaN payload or a non-canonical decimal
/// shown, so that two different values never read alike (int32 1 against int64 1; G1-9).
pub fn drawn_typed(v: &Value) -> String {
    let mut out = String::new();
    write_value(v, &mut out, Mode::Drawn);
    out
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Canonical,
    Drawn,
}

fn write_fields(fields: &[Field], out: &mut String, mode: Mode) {
    out.push('{');
    for (i, f) in fields.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        crate::canonical::write_string(&f.key, out);
        out.push(':');
        write_value(&f.value, out, mode);
    }
    out.push('}');
}

fn wrap(out: &mut String, key: &str, inner: &str) {
    out.push_str("{\"");
    out.push_str(key);
    out.push_str("\":");
    out.push_str(inner);
    out.push('}');
}

fn quoted(s: &str) -> String {
    let mut out = String::new();
    crate::canonical::write_string(s, &mut out);
    out
}

fn write_value(v: &Value, out: &mut String, mode: Mode) {
    match v {
        Value::Double(bits) => {
            let text = if mode == Mode::Drawn { double_drawn(*bits) } else { double_text(*bits) };
            wrap(out, "$numberDouble", &quoted(&text));
        }
        Value::String(s) => crate::canonical::write_string(s, out),
        Value::Document(fields) => write_fields(fields, out, mode),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out, mode);
            }
            out.push(']');
        }
        Value::Binary { subtype, data } => {
            // An old binary (02) shows its inner data only, as the corpus does.
            let payload: &[u8] = if *subtype == 0x02 && data.len() >= 4 { &data[4..] } else { data };
            out.push_str("{\"$binary\":{\"base64\":");
            out.push_str(&quoted(&crate::util::base64_std(payload)));
            out.push_str(",\"subType\":");
            out.push_str(&quoted(&format!("{subtype:02x}")));
            out.push_str("}}");
        }
        Value::Undefined => out.push_str("{\"$undefined\":true}"),
        Value::ObjectId(id) => wrap(out, "$oid", &quoted(&crate::util::hex(id))),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Date(ms) => wrap(out, "$date", &format!("{{\"$numberLong\":\"{ms}\"}}")),
        Value::Null => out.push_str("null"),
        Value::Regex { pattern, options } => {
            out.push_str("{\"$regularExpression\":{\"pattern\":");
            out.push_str(&quoted(pattern));
            out.push_str(",\"options\":");
            out.push_str(&quoted(options));
            out.push_str("}}");
        }
        Value::DbPointer { namespace, id } => {
            out.push_str("{\"$dbPointer\":{\"$ref\":");
            out.push_str(&quoted(namespace));
            out.push_str(",\"$id\":{\"$oid\":");
            out.push_str(&quoted(&crate::util::hex(id)));
            out.push_str("}}}");
        }
        Value::JavaScript(code) => wrap(out, "$code", &quoted(code)),
        Value::Symbol(s) => wrap(out, "$symbol", &quoted(s)),
        Value::CodeWithScope(cws) => {
            out.push_str("{\"$code\":");
            out.push_str(&quoted(&cws.0));
            out.push_str(",\"$scope\":");
            write_fields(&cws.1, out, mode);
            out.push('}');
        }
        Value::Int32(i) => wrap(out, "$numberInt", &quoted(&i.to_string())),
        Value::Timestamp(t) => {
            let (seconds, increment) = ((t >> 32) as u32, *t as u32);
            out.push_str(&format!("{{\"$timestamp\":{{\"t\":{seconds},\"i\":{increment}}}}}"));
        }
        Value::Int64(i) => wrap(out, "$numberLong", &quoted(&i.to_string())),
        Value::Decimal128(b) => {
            let text = if mode == Mode::Drawn { decimal_drawn(b) } else { decimal_text(b) };
            wrap(out, "$numberDecimal", &quoted(&text));
        }
        Value::MinKey => out.push_str("{\"$minKey\":1}"),
        Value::MaxKey => out.push_str("{\"$maxKey\":1}"),
    }
}

// ---- doubles ----------------------------------------------------------------------------

/// The one NaN whose text is plain "NaN" on the page: the quiet NaN with no payload.
const PLAIN_NAN: u64 = 0x7FF8_0000_0000_0000;

/// A double's canonical text: "NaN", "Infinity", "-Infinity", or the shortest decimal that
/// reads back to the same bits, written as the module's header says.
pub fn double_text(bits: u64) -> String {
    let x = f64::from_bits(bits);
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x < 0.0 { "-Infinity".into() } else { "Infinity".into() };
    }
    // Rust's `{:e}` gives the shortest digits that read back to the same value.
    let sci = format!("{:e}", x.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let mut out = String::new();
    if x.is_sign_negative() {
        out.push('-');
    }
    if (-4..16).contains(&exp) {
        if exp >= 0 {
            let int_len = exp as usize + 1;
            if digits.len() <= int_len {
                out.push_str(&digits);
                out.push_str(&"0".repeat(int_len - digits.len()));
                out.push_str(".0");
            } else {
                out.push_str(&digits[..int_len]);
                out.push('.');
                out.push_str(&digits[int_len..]);
            }
        } else {
            out.push_str("0.");
            out.push_str(&"0".repeat((-exp - 1) as usize));
            out.push_str(&digits);
        }
    } else {
        out.push_str(&digits[..1]);
        out.push('.');
        out.push_str(if digits.len() > 1 { &digits[1..] } else { "0" });
        out.push('E');
        out.push(if exp < 0 { '-' } else { '+' });
        out.push_str(&exp.unsigned_abs().to_string());
    }
    out
}

fn double_drawn(bits: u64) -> String {
    if f64::from_bits(bits).is_nan() && bits != PLAIN_NAN { format!("NaN (bits {bits:016x})") } else { double_text(bits) }
}

// ---- decimal128 -------------------------------------------------------------------------

/// The largest coefficient a decimal128 holds: 10^34 - 1.
const MAX_COEFFICIENT: u128 = 9_999_999_999_999_999_999_999_999_999_999_999;
const EXPONENT_BIAS: i32 = 6176;
const MIN_EXPONENT: i32 = -6176;
const MAX_EXPONENT: i32 = 6111;

/// A decimal128 as the specification reads it.
#[derive(Debug, PartialEq)]
enum Decimal {
    NaN,
    Infinity { negative: bool },
    Finite { negative: bool, coefficient: u128, exponent: i32 },
}

/// Reads a decimal128's 16 bytes: (the value, whether these are the value's canonical
/// bytes). Not canonical: a NaN with a sign, a payload or the signalling bit; an infinity
/// with any other bit set; a coefficient over 10^34 - 1 (the specification reads it as 0).
fn decode_decimal(b: &[u8; 16]) -> (Decimal, bool) {
    let bits = u128::from_le_bytes(*b);
    let negative = bits >> 127 == 1;
    let combination = (bits >> 122) & 0x1F;
    if combination == 0x1F {
        return (Decimal::NaN, bits == 0x7C00u128 << 112);
    }
    if combination == 0x1E {
        return (Decimal::Infinity { negative }, bits & !(1u128 << 127) == 0x7800u128 << 112);
    }
    if (bits >> 125) & 0b11 == 0b11 {
        // The second form: its coefficient is at least 2^113, over the largest, so 0.
        let exponent = ((bits >> 111) & 0x3FFF) as i32 - EXPONENT_BIAS;
        return (Decimal::Finite { negative, coefficient: 0, exponent }, false);
    }
    let exponent = ((bits >> 113) & 0x3FFF) as i32 - EXPONENT_BIAS;
    let coefficient = bits & ((1u128 << 113) - 1);
    if coefficient > MAX_COEFFICIENT {
        return (Decimal::Finite { negative, coefficient: 0, exponent }, false);
    }
    (Decimal::Finite { negative, coefficient, exponent }, true)
}

fn encode_decimal(negative: bool, coefficient: u128, exponent: i32) -> [u8; 16] {
    let bits = ((negative as u128) << 127) | (((exponent + EXPONENT_BIAS) as u128) << 113) | coefficient;
    bits.to_le_bytes()
}

/// A decimal128's canonical text (the specification's "To String Representation").
pub fn decimal_text(b: &[u8; 16]) -> String {
    decimal_string(&decode_decimal(b).0)
}

fn decimal_string(d: &Decimal) -> String {
    match d {
        Decimal::NaN => "NaN".into(),
        Decimal::Infinity { negative: true } => "-Infinity".into(),
        Decimal::Infinity { negative: false } => "Infinity".into(),
        Decimal::Finite { negative, coefficient, exponent } => {
            let digits = coefficient.to_string();
            let adjusted = exponent + (digits.len() as i32 - 1);
            let mut out = String::new();
            if *negative {
                out.push('-');
            }
            if *exponent > 0 || adjusted < -6 {
                out.push_str(&digits[..1]);
                if digits.len() > 1 {
                    out.push('.');
                    out.push_str(&digits[1..]);
                }
                out.push('E');
                out.push(if adjusted < 0 { '-' } else { '+' });
                out.push_str(&adjusted.unsigned_abs().to_string());
            } else if *exponent == 0 {
                out.push_str(&digits);
            } else {
                let point = (-exponent) as usize;
                if digits.len() > point {
                    out.push_str(&digits[..digits.len() - point]);
                    out.push('.');
                    out.push_str(&digits[digits.len() - point..]);
                } else {
                    out.push_str("0.");
                    out.push_str(&"0".repeat(point - digits.len()));
                    out.push_str(&digits);
                }
            }
            out
        }
    }
}

fn decimal_drawn(b: &[u8; 16]) -> String {
    let (d, canonical) = decode_decimal(b);
    let text = decimal_string(&d);
    if canonical { text } else { format!("{text} (stored as bits {:032x}, not the canonical form)", u128::from_le_bytes(*b)) }
}

/// Parses a finite decimal string exactly (no rounding, no clamping): (negative,
/// coefficient, exponent), or why not.
fn parse_decimal(text: &str) -> Result<(bool, u128, i32), String> {
    let b = text.as_bytes();
    let mut at = 0;
    let negative = match b.first() {
        Some(b'-') => {
            at = 1;
            true
        }
        Some(b'+') => {
            at = 1;
            false
        }
        _ => false,
    };
    let mut digits = String::new();
    let mut frac = 0i64;
    let mut seen_point = false;
    let mut any_digit = false;
    while let Some(c) = b.get(at) {
        match c {
            b'0'..=b'9' => {
                any_digit = true;
                if !(digits.is_empty() && *c == b'0') {
                    digits.push(*c as char);
                }
                if seen_point {
                    frac += 1;
                }
            }
            b'.' if !seen_point => seen_point = true,
            _ => break,
        }
        at += 1;
    }
    if !any_digit {
        return Err("it is not a decimal number".into());
    }
    let mut exp: i64 = 0;
    if matches!(b.get(at), Some(b'e' | b'E')) {
        at += 1;
        let sign = match b.get(at) {
            Some(b'-') => {
                at += 1;
                -1
            }
            Some(b'+') => {
                at += 1;
                1
            }
            _ => 1,
        };
        let start = at;
        while b.get(at).is_some_and(u8::is_ascii_digit) {
            at += 1;
        }
        let exp_digits = &text[start..at];
        if exp_digits.is_empty() || exp_digits.len() > 6 {
            return Err("its exponent is missing or out of range".into());
        }
        exp = sign * exp_digits.parse::<i64>().map_err(|_| "its exponent is not a number".to_string())?;
    }
    if at != b.len() {
        return Err("it is not a decimal number".into());
    }
    if digits.len() > 34 {
        return Err("it has more than the 34 significant digits a decimal128 holds, so it would be rounded".into());
    }
    let coefficient: u128 = if digits.is_empty() { 0 } else { digits.parse().map_err(|_| "it is not a decimal number".to_string())? };
    let exponent = exp - frac;
    if exponent < MIN_EXPONENT as i64 || exponent > MAX_EXPONENT as i64 {
        return Err("its exponent is outside what a decimal128 holds without changing the number".into());
    }
    Ok((negative, coefficient, exponent as i32))
}

// ---- from the agent ---------------------------------------------------------------------

/// A document the agent gives, as JSON text, to BSON bytes (R8; plan 7.4).
pub fn from_agent(text: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    // Wrappers add at most two JSON levels below the deepest document ($date's).
    let j = json::parse(text, MAX_DEPTH + 2).map_err(|e| depth_words(e))?;
    let fields = document_from_agent(&j, "", 1)?;
    finish(&fields, max_bytes)
}

fn depth_words(e: String) -> String {
    if e.contains("nested deeper than") { format!("The document is nested deeper than {MAX_DEPTH} levels; Chopmark does not take it.") } else { e }
}

/// The fields as BSON, held to `max_bytes` before they are written, and read back.
pub(crate) fn finish(fields: &[Field], max_bytes: usize) -> Result<Vec<u8>, String> {
    let d = bson::document_of(fields, max_bytes).map_err(|e| {
        if e.what().contains("more than") {
            format!("The document is larger than the {max_bytes} bytes Chopmark takes (maxImageBytes).")
        } else {
            format!("The document is {e}.")
        }
    })?;
    Ok(d.as_bytes().to_vec())
}

/// A JSON object the agent gave as a document at `path`, at nesting level `depth`.
pub(crate) fn document_from_agent(j: &Json, path: &str, depth: usize) -> Result<Vec<Field>, String> {
    let entries = match j {
        Json::Object(entries) => entries,
        other => {
            let place = if path.is_empty() { "The document".to_string() } else { path.to_string() };
            return Err(format!("{place} must be a JSON object, not {}.", other.kind()));
        }
    };
    if depth > MAX_DEPTH {
        return Err(format!("{path}: the document is nested deeper than {MAX_DEPTH} levels; Chopmark does not take it."));
    }
    let mut fields = Vec::with_capacity(entries.len());
    for (key, value) in entries {
        let here = bson::join_key(path, &json::shown(key));
        check_key(key, &here)?;
        let v = value_from_agent(value, &here, depth)?;
        if depth == 1 && key == "_id" && matches!(v, Value::Array(_)) {
            return Err("_id: an array, which MongoDB does not allow as an _id.".into());
        }
        fields.push(Field::new(key, v));
    }
    Ok(fields)
}

/// A field name the agent gives for a stored document: not empty, no NUL, no dot, not
/// starting with $.
fn check_key(key: &str, here: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err(format!("{}: a field name that is empty, which no path can name; give the field a name.", if here.is_empty() { "the document" } else { here }));
    }
    if key.contains('\0') {
        return Err(format!("{here}: the field name {} holds a NUL character, which a BSON field name cannot hold.", json::shown(key)));
    }
    if key.starts_with('$') {
        return Err(format!(
            "{here}: the field name {} starts with $. Chopmark takes $ only in a value's type wrapper ({{\"$numberInt\": \"5\"}}, {{\"$date\": …}}, …), never as a field name, and has no operators here.",
            json::shown(key)
        ));
    }
    if key.contains('.') {
        return Err(format!("{here}: the field name {} holds a dot. Give nested fields as nested objects: {{\"a\": {{\"b\": …}}}}.", json::shown(key)));
    }
    Ok(())
}

/// The wrappers Chopmark takes from the agent, by their one key.
const TAKEN: [&str; 7] = ["$oid", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$date", "$binary"];

/// The wrappers of types plan 7.1 leaves out (or of forms that are not canonical), by a key
/// that names them, and the type's name.
const LEFT_OUT: [(&str, &str); 13] = [
    ("$regularExpression", "a regular expression"),
    ("$regex", "a regular expression (legacy form)"),
    ("$options", "a regular expression (legacy form)"),
    ("$code", "JavaScript code"),
    ("$scope", "JavaScript code with scope"),
    ("$timestamp", "a timestamp"),
    ("$minKey", "MinKey"),
    ("$maxKey", "MaxKey"),
    ("$undefined", "undefined"),
    ("$symbol", "a symbol"),
    ("$dbPointer", "a DBPointer"),
    ("$uuid", "a UUID in the relaxed $uuid form (give {\"$binary\": {\"base64\": …, \"subType\": \"04\"}})"),
    ("$type", "a binary value in the legacy {$binary, $type} form"),
];

/// One JSON value the agent gave, at `path`, inside a document at level `depth`.
pub(crate) fn value_from_agent(j: &Json, path: &str, depth: usize) -> Result<Value, String> {
    match j {
        Json::Null => Ok(Value::Null),
        Json::Bool(b) => Ok(Value::Bool(*b)),
        Json::String(s) => Ok(Value::String(s.as_str().into())),
        Json::Number(n) => Err(format!(
            "{path}: the bare number {} is not taken, because its BSON type would be a guess; {GIVE_THE_TYPE}.",
            json::shown(n)
        )),
        Json::Array(items) => {
            if depth + 1 > MAX_DEPTH {
                return Err(format!("{path}: the document is nested deeper than {MAX_DEPTH} levels; Chopmark does not take it."));
            }
            let mut out = Vec::with_capacity(items.len());
            for (i, item) in items.iter().enumerate() {
                out.push(value_from_agent(item, &bson::join_index(path, i), depth + 1)?);
            }
            Ok(Value::Array(out))
        }
        Json::Object(entries) => {
            if entries.iter().any(|(k, _)| k.starts_with('$')) {
                wrapper(entries, path)
            } else {
                if depth + 1 > MAX_DEPTH {
                    return Err(format!("{path}: the document is nested deeper than {MAX_DEPTH} levels; Chopmark does not take it."));
                }
                Ok(Value::Document(document_from_agent(j, path, depth + 1)?))
            }
        }
    }
}

/// An object holding a key that starts with $: one of the wrappers Chopmark takes, alone,
/// or a refusal that names what it is.
fn wrapper(entries: &[(String, Json)], path: &str) -> Result<Value, String> {
    if let [(key, inner)] = entries
        && TAKEN.contains(&key.as_str())
    {
        return taken(key, inner, path);
    }
    for (key, _) in entries {
        if TAKEN.contains(&key.as_str()) {
            let others = json::some(entries.iter().filter(|(k, _)| k != key).map(|(k, _)| k.as_str()));
            return Err(format!("{path}: {{\"{key}\": …}} must be the only key of its object; this one also has {others}."));
        }
    }
    for (key, _) in entries {
        if let Some((_, what)) = LEFT_OUT.iter().find(|(k, _)| k == key) {
            return Err(format!("{path}: {what} ({key}), which Chopmark does not write: plan 7.1 leaves this type out of the changes it makes."));
        }
    }
    let key = entries.iter().map(|(k, _)| k).find(|k| k.starts_with('$')).map(|k| json::shown(k)).unwrap_or_default();
    Err(format!(
        "{path}: {key} is not a type wrapper Chopmark takes, and a field name may not start with $. Values are Canonical Extended JSON: a string, true, false, null, an object, an array, or {{\"$numberInt\": \"5\"}}, {{\"$numberLong\": …}}, {{\"$numberDouble\": …}}, {{\"$numberDecimal\": …}}, {{\"$date\": {{\"$numberLong\": …}}}}, {{\"$oid\": …}}, {{\"$binary\": …}}."
    ))
}

fn text_of<'a>(inner: &'a Json, key: &str, path: &str) -> Result<&'a str, String> {
    match inner {
        Json::String(s) => Ok(s),
        other => Err(format!("{path}: {{\"{key}\": …}} takes a string, not {}.", other.kind())),
    }
}

fn canonical_int<T: std::str::FromStr + ToString>(text: &str) -> Option<T> {
    let n: T = text.parse().ok()?;
    (n.to_string() == text).then_some(n)
}

fn taken(key: &str, inner: &Json, path: &str) -> Result<Value, String> {
    match key {
        "$numberInt" => {
            let t = text_of(inner, key, path)?;
            canonical_int::<i32>(t).map(Value::Int32).ok_or_else(|| {
                format!("{path}: {} is not an int32 in its one canonical form (digits, a \"-\" for a negative number, no leading zeros, from -2147483648 to 2147483647).", json::shown(t))
            })
        }
        "$numberLong" => {
            let t = text_of(inner, key, path)?;
            canonical_int::<i64>(t).map(Value::Int64).ok_or_else(|| {
                format!("{path}: {} is not an int64 in its one canonical form (digits, a \"-\" for a negative number, no leading zeros, from -9223372036854775808 to 9223372036854775807).", json::shown(t))
            })
        }
        "$numberDouble" => {
            let t = text_of(inner, key, path)?;
            if matches!(t, "NaN" | "Infinity" | "-Infinity") {
                return Err(format!("{path}: {t} is not taken: Chopmark writes only finite numbers."));
            }
            let x: f64 = t.parse().map_err(|_| format!("{path}: {} is not a double.", json::shown(t)))?;
            if !x.is_finite() {
                return Err(format!("{path}: {} is not taken: Chopmark writes only finite numbers.", json::shown(t)));
            }
            let canonical = double_text(x.to_bits());
            if canonical != t {
                return Err(format!(
                    "{path}: the double {} is not written in its one canonical form: the double it gives is written {canonical}. Give {canonical}, or a $numberDecimal for an exact decimal.",
                    json::shown(t)
                ));
            }
            Ok(Value::Double(x.to_bits()))
        }
        "$numberDecimal" => {
            let t = text_of(inner, key, path)?;
            if matches!(t.trim_start_matches(['-', '+']).to_ascii_lowercase().as_str(), "nan" | "inf" | "infinity" | "snan") {
                return Err(format!("{path}: {} is not taken: Chopmark writes only finite numbers.", json::shown(t)));
            }
            let (negative, coefficient, exponent) =
                parse_decimal(t).map_err(|why| format!("{path}: {} is not a decimal128 Chopmark takes: {why}.", json::shown(t)))?;
            let bytes = encode_decimal(negative, coefficient, exponent);
            let canonical = decimal_text(&bytes);
            if canonical != t {
                return Err(format!(
                    "{path}: the decimal {} is not written in its one canonical form; give {canonical} (the same number, with the same digits).",
                    json::shown(t)
                ));
            }
            Ok(Value::Decimal128(bytes))
        }
        "$date" => {
            let ms = match inner {
                Json::Object(e) if e.len() == 1 && e[0].0 == "$numberLong" => match &e[0].1 {
                    Json::String(t) => canonical_int::<i64>(t),
                    _ => None,
                },
                _ => None,
            };
            ms.map(Value::Date).ok_or_else(|| {
                format!("{path}: a date is taken only in its canonical form, {{\"$date\": {{\"$numberLong\": \"<milliseconds since 1970, as a canonical int64>\"}}}}.")
            })
        }
        "$oid" => {
            let t = text_of(inner, key, path)?;
            let ok = t.len() == 24 && t.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
            if !ok {
                return Err(format!("{path}: {} is not an ObjectId: give 24 lower-case hexadecimal digits.", json::shown(t)));
            }
            let mut id = [0u8; 12];
            for (i, pair) in t.as_bytes().chunks(2).enumerate() {
                let hi = (pair[0] as char).to_digit(16).unwrap_or(0);
                let lo = (pair[1] as char).to_digit(16).unwrap_or(0);
                id[i] = (hi * 16 + lo) as u8;
            }
            Ok(Value::ObjectId(id))
        }
        "$binary" => binary(inner, path),
        _ => Err(format!("{path}: {key} is not taken.")),
    }
}

fn binary(inner: &Json, path: &str) -> Result<Value, String> {
    let form = "{\"$binary\": {\"base64\": \"<padded base64>\", \"subType\": \"00\" or \"04\"}}";
    let Json::Object(e) = inner else {
        return Err(format!("{path}: a binary value is taken only as {form}."));
    };
    let mut keys: Vec<&str> = e.iter().map(|(k, _)| k.as_str()).collect();
    keys.sort_unstable();
    if keys != ["base64", "subType"] {
        return Err(format!("{path}: a binary value is taken only as {form}, with exactly those two keys."));
    }
    let (Some(Json::String(b64)), Some(Json::String(sub))) = (inner.get("base64"), inner.get("subType")) else {
        return Err(format!("{path}: a binary value is taken only as {form}: both are strings."));
    };
    let subtype = match sub.as_str() {
        "00" => 0x00u8,
        "04" => 0x04u8,
        other => {
            return Err(format!(
                "{path}: binary subtype {} is not taken; Chopmark writes only subtypes 00 (generic) and 04 (UUID) (plan 7.1).",
                json::shown(other)
            ));
        }
    };
    let data = crate::util::base64_std_decode(b64)
        .filter(|d| crate::util::base64_std(d) == *b64)
        .ok_or_else(|| format!("{path}: {} is not base64 in its canonical form (padded with =, no stray bits).", json::shown(b64)))?;
    if subtype == 0x04 && data.len() != 16 {
        return Err(format!("{path}: a UUID (subtype 04) is 16 bytes; this one is {}.", data.len()));
    }
    Ok(Value::Binary { subtype, data: data.into() })
}

#[cfg(test)]
mod tests {
    // Chopmark's own checks beyond the test author's (tests_ejson.rs): the printers against
    // values worked out from the specifications, one test per refusal, and bounded fuzzing.
    use super::*;
    use crate::engine::documents::bson::tests::Rng;

    fn refused(text: &str, says: &str) {
        match from_agent(text, bson::MAX_BSON_BYTES) {
            Ok(b) => panic!("accepted {text}: {b:02x?}"),
            Err(e) => assert!(e.contains(says), "{text}: {e} does not say {says:?}"),
        }
    }

    #[test]
    fn doubles_are_written_shortest_and_plainly_in_the_middle_range() {
        for (x, text) in [
            (0.0001, "0.0001"),
            (0.00001, "1.0E-5"),
            (1e15, "1000000000000000.0"),
            (1e16, "1.0E+16"),
            (123.456, "123.456"),
            (-2.5e-300, "-2.5E-300"),
            (5e-324, "5.0E-324"),
            (f64::MAX, "1.7976931348623157E+308"),
            (0.1, "0.1"),
        ] {
            assert_eq!(double_text(f64::to_bits(x)), text, "{x}");
        }
        assert_eq!(double_text(0xFFF8_0000_0000_0000), "NaN");
        assert_eq!(drawn(&Value::Double(0xFFF8_0000_0000_0000)), "NaN (bits fff8000000000000)");
    }

    #[test]
    fn decimals_are_written_by_the_specifications_rule() {
        let d = |negative, coefficient, exponent| decimal_text(&encode_decimal(negative, coefficient, exponent));
        assert_eq!(d(false, 0, 0), "0");
        assert_eq!(d(true, 0, 0), "-0");
        assert_eq!(d(false, 0, -6), "0.000000");
        assert_eq!(d(false, 0, -7), "0E-7");
        assert_eq!(d(false, 0, 3), "0E+3");
        assert_eq!(d(false, 123, -9), "1.23E-7");
        assert_eq!(d(false, 123, -8), "0.00000123");
        assert_eq!(d(false, 1, 6111), "1E+6111");
        assert_eq!(d(false, MAX_COEFFICIENT, MAX_EXPONENT), "9.999999999999999999999999999999999E+6144");
        assert_eq!(d(true, 1, MIN_EXPONENT), "-1E-6176");
        // An infinity with a stray bit reads as infinity but is not the canonical bytes.
        let mut inf = (0x7800u128 << 112 | 1).to_le_bytes();
        assert_eq!(decimal_text(&inf), "Infinity");
        assert!(decimal_drawn(&inf).starts_with("Infinity (stored as bits"));
        inf = (0xF800u128 << 112).to_le_bytes();
        assert_eq!(decimal_drawn(&inf), "-Infinity");
    }

    #[test]
    fn every_canonical_decimal_text_reads_back_to_its_bytes() {
        let mut r = Rng(0x5EED_0000_0000_0001);
        for _ in 0..20_000 {
            let coefficient = match r.below(4) {
                0 => r.next() as u128 % 1000,
                1 => (r.next() as u128) << 40 | r.next() as u128,
                2 => MAX_COEFFICIENT - (r.next() as u128 % 1000),
                _ => (r.next() as u128 | (r.next() as u128) << 64) % (MAX_COEFFICIENT + 1),
            };
            let exponent = match r.below(3) {
                0 => r.below(13) as i32 - 6,
                1 => MIN_EXPONENT + r.below(40) as i32,
                _ => MIN_EXPONENT + r.below((MAX_EXPONENT - MIN_EXPONENT + 1) as usize) as i32,
            };
            let negative = r.below(2) == 1;
            let bytes = encode_decimal(negative, coefficient, exponent);
            let text = decimal_text(&bytes);
            let got = from_agent(&format!("{{\"d\":{{\"$numberDecimal\":\"{text}\"}}}}"), 1000).unwrap_or_else(|e| panic!("{text}: {e}"));
            assert_eq!(&got[7..23], &bytes, "{text}");
        }
    }

    #[test]
    fn every_canonical_double_text_reads_back_to_its_bits() {
        let mut r = Rng(0x5EED_0000_0000_0002);
        for _ in 0..20_000 {
            let bits = match r.below(3) {
                0 => r.next(),
                1 => f64::to_bits((r.next() % 100_000) as f64 / 1000.0),
                _ => f64::to_bits(-((r.next() % 1_000_000) as f64)),
            };
            let x = f64::from_bits(bits);
            if !x.is_finite() {
                continue;
            }
            let text = double_text(bits);
            let got = from_agent(&format!("{{\"x\":{{\"$numberDouble\":\"{text}\"}}}}"), 1000).unwrap_or_else(|e| panic!("{text}: {e}"));
            assert_eq!(&got[7..15], &bits.to_le_bytes(), "{text}");
        }
    }

    #[test]
    fn each_refusal_of_a_value_names_what_to_give() {
        refused(r#"{"d": {"$numberDecimal": "1e3"}}"#, "give 1E+3");
        refused(r#"{"d": {"$numberDecimal": "+1"}}"#, "give 1 ");
        refused(r#"{"d": {"$numberDecimal": "0.0000001"}}"#, "give 1E-7");
        refused(r#"{"d": {"$numberDecimal": "12345678901234567890123456789012345"}}"#, "34 significant digits");
        refused(r#"{"d": {"$numberDecimal": "1E+6112"}}"#, "outside what a decimal128 holds");
        refused(r#"{"d": {"$numberDecimal": "1E+9999999"}}"#, "out of range");
        refused(r#"{"d": {"$numberDecimal": "-NaN"}}"#, "only finite numbers");
        refused(r#"{"d": {"$numberDecimal": "1.2.3"}}"#, "not a decimal number");
        refused(r#"{"x": {"$numberDouble": "1e3"}}"#, "Give 1000.0");
        refused(r#"{"x": {"$numberDouble": "0.10000000000000001"}}"#, "Give 0.1");
        refused(r#"{"x": {"$numberDouble": "inf"}}"#, "only finite numbers");
        refused(r#"{"x": {"$numberDouble": "abc"}}"#, "is not a double");
        refused(r#"{"i": {"$numberInt": "5", "$numberLong": "5"}}"#, "must be the only key");
        refused(r#"{"o": {"$oid": "6566A1B2C3D4E5F601234567"}}"#, "lower-case");
        refused(r#"{"b": {"$binary": {"base64": "//8=", "subType": "00", "x": "y"}}}"#, "exactly those two keys");
        refused(r#"{"b": {"$binary": "//8="}}"#, "taken only as");
        refused(r#"{"b": {"$binary": {"base64": 5, "subType": "00"}}}"#, "both are strings");
        refused(r#"{"$oid": "6566a1b2c3d4e5f601234567"}"#, "starts with $");
        refused(r#"{"a": {"$scope": {}}}"#, "JavaScript code with scope");
        refused(r#"{"_id": ["a"]}"#, "_id: an array");
        refused(r#"{"a": 5}"#, "the bare number 5");
        refused("[]", "must be a JSON object, not an array");
        // Keys in a binary wrapper may come in either order: they are two distinct keys.
        assert!(from_agent(r#"{"b": {"$binary": {"subType": "00", "base64": "//8="}}}"#, 100).is_ok());
    }

    /// Random documents of every type the agent may write: bytes to canonical text to bytes,
    /// equal (the round trip the specification promises for canonical, non-lossy values).
    #[test]
    fn fuzz_writable_documents_go_to_canonical_text_and_back_to_the_same_bytes() {
        fn value(r: &mut Rng, depth: usize) -> Value {
            match r.below(if depth >= 5 { 11 } else { 13 }) {
                0 => Value::String(["", "a", "é\u{0}☆", "\"\\\n", "\u{2028}"][r.below(5)].into()),
                1 => Value::Int32(r.next() as i32),
                2 => Value::Int64(r.next() as i64),
                3 => {
                    let x = f64::from_bits(r.next());
                    Value::Double(if x.is_finite() { x.to_bits() } else { 0x8000_0000_0000_0000 })
                }
                4 => {
                    let c = (r.next() as u128 | (r.next() as u128) << 64) % (MAX_COEFFICIENT + 1);
                    Value::Decimal128(encode_decimal(r.below(2) == 1, c, MIN_EXPONENT + r.below(12288) as i32))
                }
                5 => Value::Date(r.next() as i64),
                6 => Value::ObjectId([r.next() as u8; 12]),
                7 => Value::Binary { subtype: 0, data: vec![r.next() as u8; r.below(9)].into() },
                8 => Value::Binary { subtype: 4, data: vec![r.next() as u8; 16].into() },
                9 => Value::Bool(r.below(2) == 0),
                10 => Value::Null,
                11 => Value::Document((0..r.below(4)).map(|i| Field::new(["x", "_id", "y z", "é"][i], value(r, depth + 1))).collect()),
                _ => Value::Array((0..r.below(4)).map(|_| value(r, depth + 1)).collect()),
            }
        }
        let mut r = Rng(0x7E57_0000_0000_0003);
        for _ in 0..5_000 {
            let fields: Vec<Field> = (0..r.below(6)).map(|i| Field::new(&format!("f{i}"), value(&mut r, 1))).collect();
            let bytes = bson::encode_fields(&fields);
            let d = bson::read(&bytes, bson::MAX_BSON_BYTES).unwrap();
            let text = canonical(&d);
            assert_eq!(from_agent(&text, bson::MAX_BSON_BYTES).unwrap_or_else(|e| panic!("{text}: {e}")), bytes, "{text}");
        }
    }

    #[test]
    fn fuzz_random_extended_json_ends_in_bytes_or_a_refusal_and_bytes_read_back_to_the_same_text() {
        let pieces: &[&str] = &[
            "{", "}", "[", "]", ",", ":", "\"a\"", "\"b\"", "\"_id\"", "\"$numberInt\"", "\"$numberDecimal\"", "\"$date\"", "\"$numberLong\"", "\"$oid\"",
            "\"1\"", "\"-0\"", "\"1.0\"", "\"19.90\"", "\"6566a1b2c3d4e5f601234567\"", "true", "null", "5", "\"x.y\"", "\"$x\"", "{}", "[]",
        ];
        let mut r = Rng(0xF0F0_1234_5678_9ABC);
        let (mut ok, mut tries) = (0, 0);
        for _ in 0..60_000 {
            let mut s = String::from("{\"k\":");
            for _ in 0..r.below(16) {
                s.push_str(pieces[r.below(pieces.len())]);
            }
            s.push('}');
            tries += 1;
            if let Ok(bytes) = from_agent(&s, 10_000) {
                ok += 1;
                let d = bson::read(&bytes, 10_000).expect("what from_agent gives is BSON");
                assert!(d.changeable().is_ok(), "{s}: only changeable documents come from the agent");
                // The canonical text of what was taken is taken again as the same bytes.
                assert_eq!(from_agent(&canonical(&d), 10_000).unwrap(), bytes, "{s}");
            }
        }
        assert!(ok > 50, "{ok} of {tries} taken");
    }
}
