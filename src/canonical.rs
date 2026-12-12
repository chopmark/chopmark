// Canonical JSON (interface section 10): the text JavaScript's
// `JSON.stringify` gives for a value whose object keys were sorted at every
// level. Digests are SHA-256 over this text, so it must match that definition
// byte for byte, including two JavaScript details:
//   - keys are sorted by UTF-16 code units, not by UTF-8 bytes;
//   - keys that are array indices ("0", "7", "42", up to 4294967294) come
//     first, in numeric order, because that is how JavaScript orders an
//     object's own properties.

use serde_json::Value;
use std::cmp::Ordering;

pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_value(value, &mut out);
    out
}

pub fn digest_of(value: &Value) -> String {
    crate::util::sha256_hex(&canonical_json(value))
}

fn write_value(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        // Chopmark's records hold only whole numbers, which both languages print the same way.
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => write_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| key_order(a, b));
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(key, out);
                out.push(':');
                write_value(&map[key.as_str()], out);
            }
            out.push('}');
        }
    }
}

/// JSON.stringify's string escaping: quote, backslash and control characters only.
pub fn write_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn array_index(key: &str) -> Option<u64> {
    if key.is_empty() || key.len() > 10 || !key.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if key.len() > 1 && key.starts_with('0') {
        return None;
    }
    let n: u64 = key.parse().ok()?;
    (n <= 4_294_967_294).then_some(n)
}

fn key_order(a: &str, b: &str) -> Ordering {
    match (array_index(a), array_index(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Expected texts were produced by Node: JSON.stringify(sortKeys(value)).
    #[test]
    fn matches_javascript_for_mixed_keys_and_escapes() {
        let v = json!({"b":1,"a":[null,"x\u{0001}\n\t\"\\/",true,false,{"z":1,"y":"é😀"}],"10":"ten","9":"nine","01":"zero-one","a b":2});
        assert_eq!(
            canonical_json(&v),
            "{\"9\":\"nine\",\"10\":\"ten\",\"01\":\"zero-one\",\"a\":[null,\"x\\u0001\\n\\t\\\"\\\\/\",true,false,{\"y\":\"é😀\",\"z\":1}],\"a b\":2,\"b\":1}"
        );
    }

    #[test]
    fn leaves_line_separators_and_delete_unescaped() {
        let v = json!(["\u{2028}\u{2029}\u{7f}\u{0}\u{1f}"]);
        assert_eq!(canonical_json(&v), "[\"\u{2028}\u{2029}\u{7f}\\u0000\\u001f\"]");
    }

    #[test]
    fn sorts_keys_by_utf16_code_units() {
        let v = json!({"\u{ffff}":1,"😀":2,"é":3});
        assert_eq!(canonical_json(&v), "{\"é\":3,\"😀\":2,\"\u{ffff}\":1}");
    }

    #[test]
    fn array_index_keys_stop_below_two_to_the_32_minus_one() {
        let v = json!({"4294967294":1,"4294967295":2,"-1":3});
        assert_eq!(canonical_json(&v), "{\"4294967294\":1,\"-1\":3,\"4294967295\":2}");
    }

    #[test]
    fn row_digest_matches_the_prototype() {
        let v = json!(["42", "Grace", "pro", "2026-01-01 00:00:00+00"]);
        assert_eq!(digest_of(&v), "8a4e46503e6f3ac5ca3c6f64154942359689f041e5a433911952141289a485e0");
    }
}
