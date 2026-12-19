// A JSON reader for what the agent sends to the documents family (engines plan 7.4;
// ASSUMPTIONS.md, P1). It exists because `serde_json::Value` (without `preserve_order`)
// sorts every object's keys and keeps the last of two keys of one name without a word:
// for a document, the agent's field order is part of the document, and which of two values
// the agent meant is unknown. This reader keeps keys in the order given and refuses a key
// given twice in one object.
//
// It is strict RFC 8259 JSON and nothing more: no comments, no trailing commas, no single
// quotes, no bare control characters inside strings, no lone surrogates. Numbers are kept
// as the text the agent wrote (the documents family never guesses a type from one). Nesting
// deeper than the caller's limit is refused before it is read, so the reader's recursion is
// bounded by that limit whatever the input.
//
// Integration (plan 2.3): the MCP layer hands the adapter the raw text of `propose` and
// `read` arguments (a `RawValue`), never a `serde_json::Value`.

/// A JSON value with object keys in the order given.
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    /// The number's text, as written (already checked to be a JSON number).
    Number(Box<str>),
    String(String),
    Array(Vec<Json>),
    /// Keys in the order given; no key twice.
    Object(Vec<(String, Json)>),
}

impl Json {
    /// The value of `key` in an object.
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// What kind of JSON value this is, for refusals.
    pub fn kind(&self) -> &'static str {
        match self {
            Json::Null => "null",
            Json::Bool(_) => "a boolean",
            Json::Number(_) => "a number",
            Json::String(_) => "a string",
            Json::Array(_) => "an array",
            Json::Object(_) => "an object",
        }
    }

    /// The value as compact JSON: no white space, keys in order, strings escaped as every
    /// other JSON Chopmark writes, numbers as the agent wrote them.
    pub fn compact(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Number(n) => out.push_str(n),
            Json::String(s) => crate::canonical::write_string(s, out),
            Json::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Json::Object(entries) => {
                out.push('{');
                for (i, (k, v)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    crate::canonical::write_string(k, out);
                    out.push(':');
                    v.write(out);
                }
                out.push('}');
            }
        }
    }
}

/// A path inside the agent's text, as refusals name it: `operations[0].set.qty`.
#[derive(Clone, Debug, Default)]
pub struct Path(Vec<Seg>);

#[derive(Clone, Debug)]
enum Seg {
    Key(String),
    Index(usize),
}

impl Path {
    pub fn text(&self) -> String {
        let mut out = String::new();
        for seg in &self.0 {
            match seg {
                Seg::Key(k) => {
                    if !out.is_empty() {
                        out.push('.');
                    }
                    out.push_str(&shown(k));
                }
                Seg::Index(i) => out.push_str(&format!("[{i}]")),
            }
        }
        out
    }
}

/// A key or text as a refusal shows it: control characters escaped, cut when long.
pub fn shown(text: &str) -> String {
    let mut out = String::new();
    for (i, c) in text.chars().enumerate() {
        if i == 80 {
            out.push('…');
            break;
        }
        if (c as u32) < 0x20 || c == '\u{7f}' {
            out.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// A few names for a refusal: the first five, shown, then how many more.
pub fn some<'a>(names: impl Iterator<Item = &'a str>) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut more = 0usize;
    for n in names {
        if out.len() < 5 {
            out.push(shown(n));
        } else {
            more += 1;
        }
    }
    if more > 0 {
        out.push(format!("and {more} more"));
    }
    out.join(", ")
}

/// Reads one JSON value from the whole text, nested at most `max_depth` levels (an object
/// or array is one level; a scalar at the top is level 0).
pub fn parse(text: &str, max_depth: usize) -> Result<Json, String> {
    let mut p = Parser { b: text.as_bytes(), at: 0, max_depth, path: Path::default() };
    p.ws();
    let v = p.value(0)?;
    p.ws();
    if p.at != p.b.len() {
        return Err(p.err("more text after the JSON value"));
    }
    Ok(v)
}

struct Parser<'a> {
    b: &'a [u8],
    at: usize,
    max_depth: usize,
    path: Path,
}

impl Parser<'_> {
    fn err(&self, what: &str) -> String {
        format!("The text is not JSON Chopmark reads: {what}, at byte {}.", self.at)
    }

    fn ws(&mut self) {
        while let Some(c) = self.b.get(self.at) {
            if matches!(c, b' ' | b'\t' | b'\n' | b'\r') {
                self.at += 1;
            } else {
                break;
            }
        }
    }

    fn value(&mut self, depth: usize) -> Result<Json, String> {
        match self.b.get(self.at) {
            None => Err(self.err("the text ends where a value should be")),
            Some(b'{') => self.object(depth + 1),
            Some(b'[') => self.array(depth + 1),
            Some(b'"') => Ok(Json::String(self.string()?)),
            Some(b't') => self.literal("true", Json::Bool(true)),
            Some(b'f') => self.literal("false", Json::Bool(false)),
            Some(b'n') => self.literal("null", Json::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(_) => Err(self.err("a character that does not begin a JSON value")),
        }
    }

    fn deeper(&self, depth: usize) -> Result<(), String> {
        if depth > self.max_depth { Err(format!("The text is nested deeper than {} levels; Chopmark does not read it.", self.max_depth)) } else { Ok(()) }
    }

    fn literal(&mut self, word: &str, v: Json) -> Result<Json, String> {
        if self.b[self.at..].starts_with(word.as_bytes()) {
            self.at += word.len();
            Ok(v)
        } else {
            Err(self.err("a word that is not true, false or null"))
        }
    }

    fn object(&mut self, depth: usize) -> Result<Json, String> {
        self.deeper(depth)?;
        self.at += 1;
        let mut entries: Vec<(String, Json)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        self.ws();
        if self.b.get(self.at) == Some(&b'}') {
            self.at += 1;
            return Ok(Json::Object(entries));
        }
        loop {
            self.ws();
            if self.b.get(self.at) != Some(&b'"') {
                return Err(self.err("an object key that is not a string"));
            }
            let key = self.string()?;
            if !seen.insert(key.clone()) {
                let place = self.path.text();
                let place = if place.is_empty() { String::new() } else { format!("{place}: ") };
                return Err(format!(
                    "{place}the key \"{}\" is given twice in one object. Which of the two was meant cannot be known; give each key once.",
                    shown(&key)
                ));
            }
            self.ws();
            if self.b.get(self.at) != Some(&b':') {
                return Err(self.err("a key without a colon after it"));
            }
            self.at += 1;
            self.ws();
            self.path.0.push(Seg::Key(key.clone()));
            let v = self.value(depth)?;
            self.path.0.pop();
            entries.push((key, v));
            self.ws();
            match self.b.get(self.at) {
                Some(b',') => self.at += 1,
                Some(b'}') => {
                    self.at += 1;
                    return Ok(Json::Object(entries));
                }
                _ => return Err(self.err("an object that does not go on with a comma or end with }")),
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<Json, String> {
        self.deeper(depth)?;
        self.at += 1;
        let mut items = Vec::new();
        self.ws();
        if self.b.get(self.at) == Some(&b']') {
            self.at += 1;
            return Ok(Json::Array(items));
        }
        loop {
            self.ws();
            self.path.0.push(Seg::Index(items.len()));
            let v = self.value(depth)?;
            self.path.0.pop();
            items.push(v);
            self.ws();
            match self.b.get(self.at) {
                Some(b',') => self.at += 1,
                Some(b']') => {
                    self.at += 1;
                    return Ok(Json::Array(items));
                }
                _ => return Err(self.err("an array that does not go on with a comma or end with ]")),
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, String> {
        let digits = self.b.get(self.at..self.at + 4).ok_or_else(|| self.err("a \\u escape cut short"))?;
        let mut n = 0u32;
        for d in digits {
            let v = (*d as char).to_digit(16).ok_or_else(|| self.err("a \\u escape that is not four hexadecimal digits"))?;
            n = n * 16 + v;
        }
        self.at += 4;
        Ok(n)
    }

    fn string(&mut self) -> Result<String, String> {
        self.at += 1;
        let mut out = String::new();
        loop {
            // Copy the run of plain bytes at once; the input is UTF-8 already.
            let start = self.at;
            while let Some(c) = self.b.get(self.at) {
                if *c == b'"' || *c == b'\\' || *c < 0x20 {
                    break;
                }
                self.at += 1;
            }
            // Runs stop only at ASCII bytes, so they are whole UTF-8 sequences.
            out.push_str(std::str::from_utf8(&self.b[start..self.at]).map_err(|_| self.err("text that is not UTF-8"))?);
            match self.b.get(self.at) {
                None => return Err(self.err("a string that does not end")),
                Some(b'"') => {
                    self.at += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.at += 1;
                    let e = *self.b.get(self.at).ok_or_else(|| self.err("an escape cut short"))?;
                    self.at += 1;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hi = self.hex4()?;
                            let c = if (0xD800..0xDC00).contains(&hi) {
                                if self.b.get(self.at..self.at + 2) != Some(b"\\u") {
                                    return Err(self.err("half of a surrogate pair (a \\u escape that is not a character on its own)"));
                                }
                                self.at += 2;
                                let lo = self.hex4()?;
                                if !(0xDC00..0xE000).contains(&lo) {
                                    return Err(self.err("half of a surrogate pair (a \\u escape that is not a character on its own)"));
                                }
                                0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00)
                            } else if (0xDC00..0xE000).contains(&hi) {
                                return Err(self.err("half of a surrogate pair (a \\u escape that is not a character on its own)"));
                            } else {
                                hi
                            };
                            out.push(char::from_u32(c).ok_or_else(|| self.err("a \\u escape that is not a character"))?);
                        }
                        _ => return Err(self.err("an escape JSON does not define")),
                    }
                }
                Some(_) => return Err(self.err("a control character inside a string (JSON needs it escaped)")),
            }
        }
    }

    fn number(&mut self) -> Result<Json, String> {
        let start = self.at;
        let b = self.b;
        let digits = |at: &mut usize| {
            let s = *at;
            while b.get(*at).is_some_and(u8::is_ascii_digit) {
                *at += 1;
            }
            *at - s
        };
        if b.get(self.at) == Some(&b'-') {
            self.at += 1;
        }
        match b.get(self.at) {
            Some(b'0') => self.at += 1,
            Some(b'1'..=b'9') => {
                digits(&mut self.at);
            }
            _ => return Err(self.err("a number without digits")),
        }
        if b.get(self.at) == Some(&b'.') {
            self.at += 1;
            if digits(&mut self.at) == 0 {
                return Err(self.err("a number with no digits after its decimal point"));
            }
        }
        if matches!(b.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(b.get(self.at), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if digits(&mut self.at) == 0 {
                return Err(self.err("a number with no digits in its exponent"));
            }
        }
        // ASCII only, so the slice is text.
        Ok(Json::Number(String::from_utf8_lossy(&b[start..self.at]).into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_keep_their_order_and_a_key_twice_is_refused_naming_where() {
        let v = parse(r#"{"z": 1, "a": {"y": [true, null], "b": "x"}}"#, 10).unwrap();
        assert_eq!(v.compact(), r#"{"z":1,"a":{"y":[true,null],"b":"x"}}"#);
        let e = parse(r#"{"o": [{"k": 1, "k": 2}]}"#, 10).unwrap_err();
        assert!(e.starts_with("o[0]: the key \"k\" is given twice"), "{e}");
        // Two spellings of one key are one key.
        assert!(parse(r#"{"a": 1, "\u0061": 2}"#, 10).unwrap_err().contains("twice"));
    }

    #[test]
    fn each_refusal_of_text_that_is_not_json() {
        for (text, says) in [
            ("", "ends where a value should be"),
            ("{\"a\": 1,}", "object key that is not a string"),
            ("[1,]", "does not begin a JSON value"),
            ("{'a': 1}", "object key that is not a string"),
            ("{\"a\" 1}", "without a colon"),
            ("{\"a\": 1 \"b\": 2}", "does not go on with a comma"),
            ("[1 2]", "array that does not go on"),
            ("\"abc", "does not end"),
            ("\"a\u{1}b\"", "control character"),
            ("\"\\x\"", "escape JSON does not define"),
            ("\"\\u12\"", "escape cut short"),
            ("\"\\u12zz\"", "four hexadecimal digits"),
            ("\"\\ud800\"", "surrogate"),
            ("\"\\udc00x\"", "surrogate"),
            ("\"\\ud800\\u0041\"", "surrogate"),
            ("01", "more text after"),
            ("-", "number without digits"),
            ("1.", "after its decimal point"),
            ("1e+", "in its exponent"),
            ("tru", "not true, false or null"),
            ("nul", "not true, false or null"),
            ("{} {}", "more text after"),
            ("\u{feff}{}", "does not begin a JSON value"),
            ("+1", "does not begin"),
        ] {
            let e = parse(text, 10).expect_err(text);
            assert!(e.contains(says), "{text:?}: {e}");
        }
    }

    #[test]
    fn escapes_and_numbers_are_read_as_written() {
        let v = parse(r#"["\"\\\/\b\f\n\r\t\u00e9\ud83d\ude00", -0, 1.5e-3, 10E+2]"#, 10).unwrap();
        let Json::Array(items) = v else { panic!() };
        assert_eq!(items[0], Json::String("\"\\/\u{8}\u{c}\n\r\té😀".into()));
        assert_eq!(items[1], Json::Number("-0".into()));
        assert_eq!(items[2], Json::Number("1.5e-3".into()));
        assert_eq!(items[3], Json::Number("10E+2".into()));
    }

    #[test]
    fn nesting_is_refused_past_the_limit_without_recursing_further() {
        let nest = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
        assert!(parse(&nest(10), 10).is_ok());
        assert!(parse(&nest(11), 10).unwrap_err().contains("deeper than 10"));
        assert!(parse(&nest(1_000_000), 10).is_err(), "a million levels: refused, no stack overflow");
    }

    #[test]
    fn fuzz_random_text_never_panics() {
        let alphabet: &[&str] = &["{", "}", "[", "]", ",", ":", "\"", "\\", "u", "d8", "00", "1", "-", ".", "e", " ", "true", "null", "é", "a"];
        let mut x: u64 = 0xDEAD_BEEF_CAFE_F00D;
        let mut ok = 0;
        let mut next = || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for _ in 0..30_000 {
            let mut s = String::new();
            for _ in 0..(next() % 8) {
                s.push_str(alphabet[(next() % alphabet.len() as u64) as usize]);
            }
            if let Ok(v) = parse(&s, 8) {
                ok += 1;
                // What was read is written back to text that reads the same.
                assert_eq!(parse(&v.compact(), 8).unwrap(), v, "{s}");
            }
        }
        assert!(ok > 0);
    }
}
