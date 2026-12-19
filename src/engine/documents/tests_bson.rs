// The BSON reader and writer (engines plan 7.5; cases MG-U-01 to MG-U-05 and MG-U-21 to
// MG-U-24 of conformance/test/mongodb/TESTCASES.md). Written by T3 before the build. The
// builder removes `#[ignore = "not built yet"]` from each test as the part it tests is built;
// tests marked "owner decision" need the BSON corpus, which is not in the repository.
//
// What these must catch: a reader that trusts a declared length; a string, key or document
// without its terminator; text that is not UTF-8; a type code it does not know; a boolean
// that is neither 0 nor 1; two fields of one name (which one would the server, a driver and
// the page each believe?); nesting that blows the stack; a document over the byte budget;
// a reader or writer that normalises anything (field order, NaN payloads, -0.0, decimal
// exponents, binary subtypes, degenerate arrays), so that the bytes compared at apply are not
// the bytes the person reviewed; and a change allowed on a document plan 7.1 leaves out.

use super::tests_kit::*;

/// Every BSON type, one value each: the element, its Canonical Extended JSON (compact, as R6
/// assumes), and whether a document holding it may be changed (plan 7.1).
fn every_type() -> Vec<(&'static str, El, &'static str, bool)> {
    let uuid = unhex("73ffd26444b34c6990e8e7d1dfc035d4");
    vec![
        ("double 1.0", dbl(1.0), r#"{"$numberDouble":"1.0"}"#, true),
        ("double -1.0", dbl(-1.0), r#"{"$numberDouble":"-1.0"}"#, true),
        ("double -0.0", dbl(-0.0), r#"{"$numberDouble":"-0.0"}"#, true),
        ("double 0.0", dbl(0.0), r#"{"$numberDouble":"0.0"}"#, true),
        ("double 1.0001220703125", dbl(1.0001220703125), r#"{"$numberDouble":"1.0001220703125"}"#, true),
        ("double 1.2345678921232E+18", dbl(1.2345678921232e18), r#"{"$numberDouble":"1.2345678921232E+18"}"#, true),
        ("double NaN", dbl_bits(0x7FF8_0000_0000_0000), r#"{"$numberDouble":"NaN"}"#, true),
        ("double NaN with a payload", dbl_bits(0x7FF8_0000_0000_0012), r#"{"$numberDouble":"NaN"}"#, true),
        ("double Infinity", dbl(f64::INFINITY), r#"{"$numberDouble":"Infinity"}"#, true),
        ("double -Infinity", dbl(f64::NEG_INFINITY), r#"{"$numberDouble":"-Infinity"}"#, true),
        ("string", st("héllo"), r#""héllo""#, true),
        ("string that needs escapes", st("a\"b\\c\n\u{1}\u{2028}"), "\"a\\\"b\\\\c\\n\\u0001\u{2028}\"", true),
        ("string with a NUL inside", st("a\u{0}b"), r#""a\u0000b""#, true),
        ("empty string", st(""), r#""""#, true),
        ("document", sub(doc(&[("k", st("v")), ("j", i32v(2))])), r#"{"k":"v","j":{"$numberInt":"2"}}"#, true),
        ("empty document", sub(doc(&[])), "{}", true),
        ("array", arr(&[i32v(1), st("x")]), r#"[{"$numberInt":"1"},"x"]"#, true),
        ("empty array", arr(&[]), "[]", true),
        ("binary 00", bin(0, &[0xff, 0xff]), r#"{"$binary":{"base64":"//8=","subType":"00"}}"#, true),
        ("binary 04", bin(4, &uuid), r#"{"$binary":{"base64":"c//SZESzTGmQ6OfR38A11A==","subType":"04"}}"#, true),
        ("binary 02 (old)", bin(2, &[2, 0, 0, 0, 0xff, 0xff]), r#"{"$binary":{"base64":"//8=","subType":"02"}}"#, true),
        ("binary 80", bin(0x80, &[0xff, 0xff]), r#"{"$binary":{"base64":"//8=","subType":"80"}}"#, true),
        ("binary 06 (encrypted)", bin(6, &[1, 2, 3]), r#"{"$binary":{"base64":"AQID","subType":"06"}}"#, false),
        ("undefined", undefined(), r#"{"$undefined":true}"#, false),
        ("ObjectId", oid("6566a1b2c3d4e5f601234567"), r#"{"$oid":"6566a1b2c3d4e5f601234567"}"#, true),
        ("true", boolean(true), "true", true),
        ("false", boolean(false), "false", true),
        ("date", date(1_356_351_330_501), r#"{"$date":{"$numberLong":"1356351330501"}}"#, true),
        ("date before 1970", date(-1), r#"{"$date":{"$numberLong":"-1"}}"#, true),
        ("null", null(), "null", true),
        ("regex", regex("^a", "i"), r#"{"$regularExpression":{"pattern":"^a","options":"i"}}"#, false),
        ("DBPointer", dbpointer("db.c", "56e1fc72e0c917e9c4714161"), r#"{"$dbPointer":{"$ref":"db.c","$id":{"$oid":"56e1fc72e0c917e9c4714161"}}}"#, false),
        ("JavaScript", js("x"), r#"{"$code":"x"}"#, false),
        ("symbol", symbol("s"), r#"{"$symbol":"s"}"#, false),
        ("code with scope", code_w_scope("x", doc(&[("k", i32v(1))])), r#"{"$code":"x","$scope":{"k":{"$numberInt":"1"}}}"#, false),
        ("int32 min", i32v(i32::MIN), r#"{"$numberInt":"-2147483648"}"#, true),
        ("int32 max", i32v(i32::MAX), r#"{"$numberInt":"2147483647"}"#, true),
        ("timestamp", ts(1, 2), r#"{"$timestamp":{"t":1,"i":2}}"#, false),
        ("timestamp high bits", ts(4_294_967_295, 4_000_000_000), r#"{"$timestamp":{"t":4294967295,"i":4000000000}}"#, false),
        ("int64 max", i64v(i64::MAX), r#"{"$numberLong":"9223372036854775807"}"#, true),
        ("int64 min", i64v(i64::MIN), r#"{"$numberLong":"-9223372036854775808"}"#, true),
        ("decimal 19.90", dec(false, 1990, -2), r#"{"$numberDecimal":"19.90"}"#, true),
        ("decimal 1.0", dec(false, 10, -1), r#"{"$numberDecimal":"1.0"}"#, true),
        ("decimal 1.00", dec(false, 100, -2), r#"{"$numberDecimal":"1.00"}"#, true),
        ("decimal 1", dec(false, 1, 0), r#"{"$numberDecimal":"1"}"#, true),
        ("decimal -0", dec(true, 0, 0), r#"{"$numberDecimal":"-0"}"#, true),
        ("decimal 1E+3", dec(false, 1, 3), r#"{"$numberDecimal":"1E+3"}"#, true),
        ("decimal NaN", (0x13, (0x7C00u128 << 112).to_le_bytes().to_vec()), r#"{"$numberDecimal":"NaN"}"#, true),
        ("decimal Infinity", (0x13, (0x7800u128 << 112).to_le_bytes().to_vec()), r#"{"$numberDecimal":"Infinity"}"#, true),
        ("decimal -Infinity", (0x13, (0xF800u128 << 112).to_le_bytes().to_vec()), r#"{"$numberDecimal":"-Infinity"}"#, true),
        // An invalid representation, read as 0 by the specification ("lossy"): kept as it is.
        ("decimal invalid representation", (0x13, (0x6c10u128 << 112).to_le_bytes().to_vec()), r#"{"$numberDecimal":"0"}"#, true),
        ("MinKey", minkey(), r#"{"$minKey":1}"#, false),
        ("MaxKey", maxkey(), r#"{"$maxKey":1}"#, false),
    ]
}

#[test]
#[ignore = "not built yet"]
fn mg_u_01_every_type_reads_writes_back_byte_for_byte_and_draws_its_canonical_extended_json() {
    for (what, el, ejson_value, may_change) in every_type() {
        let bytes = doc(&[("_id", i32v(1)), ("fld", el)]);
        let d = read(&bytes).unwrap_or_else(|e| panic!("{what}: refused: {e}"));
        assert_eq!(exact(&d), bytes, "{what}: the bytes are kept exactly");
        assert_eq!(encode(&d), bytes, "{what}: written again, byte for byte");
        assert_eq!(ejson(&d), format!("{{\"_id\":{{\"$numberInt\":\"1\"}},\"fld\":{ejson_value}}}"), "{what}: Canonical Extended JSON");
        assert!(norm_json(&ejson(&d)).is_ok(), "{what}: the text is JSON");
        match changeable(&d) {
            Ok(()) => assert!(may_change, "{what}: plan 7.1 leaves it out, but it may be changed"),
            Err(why) => {
                assert!(!may_change, "{what}: refused although plan 7.1 allows it: {why}");
                assert!(why.contains("fld"), "{what}: the refusal names the field: {why}");
            }
        }
        assert_eq!(changeable(&d).is_ok(), oracle_changeable(&bytes).is_ok(), "{what}: the build and the kit's reading of 7.1 agree");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_01_a_document_holding_every_type_at_once_reads_and_draws_in_order() {
    let fields: Vec<(String, El, &str)> = every_type().into_iter().enumerate().map(|(i, (_, el, j, _))| (format!("f{i}"), el, j)).collect();
    let refs: Vec<(&str, El)> = fields.iter().map(|(k, el, _)| (k.as_str(), el.clone())).collect();
    let bytes = doc(&refs);
    let d = read(&bytes).expect("reads");
    assert_eq!(encode(&d), bytes);
    let expected = format!("{{{}}}", fields.iter().map(|(k, _, j)| format!("\"{k}\":{j}")).collect::<Vec<_>>().join(","));
    assert_eq!(ejson(&d), expected);
    assert!(changeable(&d).is_err(), "it holds types plan 7.1 leaves out");
}

#[test]
#[ignore = "skipped: owner decision (the BSON corpus is CC BY-NC-SA 3.0 US and is not in the repository; TESTCASES.md, 'The BSON corpus')"]
fn mg_u_01_corpus_every_valid_document_reads_writes_back_and_draws_its_canonical_extended_json() {
    let mut cases = 0;
    for (file, data) in corpus() {
        for case in data["valid"].as_array().into_iter().flatten() {
            let what = format!("{file}: {}", case["description"].as_str().unwrap());
            let cb = unhex(case["canonical_bson"].as_str().unwrap());
            let d = read(&cb).unwrap_or_else(|e| panic!("{what}: refused: {e}"));
            assert_eq!(exact(&d), cb, "{what}: the bytes kept");
            assert_eq!(encode(&d), cb, "{what}: written again");
            let cej = case["canonical_extjson"].as_str().unwrap();
            assert_eq!(norm_json(&ejson(&d)).unwrap(), norm_json(cej).unwrap(), "{what}: Canonical Extended JSON");
            // MG-U-01: a document of a type plan 7.1 leaves out is read and drawn, and marked
            // as one that cannot be changed.
            assert_eq!(changeable(&d).is_ok(), oracle_changeable(&cb).is_ok(), "{what}: may it be changed? The build says {:?}", changeable(&d));
            // R-dB: degenerate BSON (array keys out of order, regex options not sorted) is
            // refused, so that no two byte strings are ever drawn the same.
            if let Some(db) = case.get("degenerate_bson").and_then(|v| v.as_str()) {
                assert!(read(&unhex(db)).is_err(), "{what}: degenerate BSON is refused");
            }
            cases += 1;
        }
    }
    assert!(cases > 700, "the whole corpus was read ({cases} cases)");
}

#[test]
#[ignore = "skipped: owner decision (the BSON corpus is CC BY-NC-SA 3.0 US and is not in the repository; TESTCASES.md, 'The BSON corpus')"]
fn mg_u_02_corpus_every_decode_error_is_refused_cleanly() {
    let mut cases = 0;
    for (file, data) in corpus() {
        for case in data["decodeErrors"].as_array().into_iter().flatten() {
            let what = format!("{file}: {}", case["description"].as_str().unwrap());
            let bytes = unhex(case["bson"].as_str().unwrap());
            let result = std::panic::catch_unwind(|| read(&bytes));
            match result {
                Ok(Err(e)) => assert!(!e.is_empty(), "{what}: a refusal says why"),
                Ok(Ok(_)) => panic!("{what}: read"),
                Err(_) => panic!("{what}: the reader panicked"),
            }
            cases += 1;
        }
    }
    assert!(cases >= 70, "every decode error was tried ({cases})");
}

/// The duplicate-key vector of the corpus specification's prose test 2.2: {"foo": 1, "foo": 2}.
const DUPLICATE_FOO: &str = "1700000010666f6f000100000010666f6f000200000000";

#[test]
#[ignore = "not built yet"]
fn mg_u_03_two_fields_of_one_name_are_refused_at_the_top_at_depth_50_and_inside_an_array() {
    assert!(read(&unhex(DUPLICATE_FOO)).is_err(), "the corpus specification's own vector");
    assert!(read(&doc(&[("_id", i32v(1)), ("a", i32v(1)), ("a", i32v(1))])).is_err(), "the same value twice is still two fields");
    // Depth 50: 49 documents around one that holds `k` twice.
    let mut inner = doc(&[("k", i32v(1)), ("k", st("1"))]);
    for _ in 1..50 {
        inner = doc(&[("a", sub(inner))]);
    }
    assert!(read(&inner).is_err(), "a duplicate at depth 50");
    let in_array = doc(&[("_id", i32v(1)), ("items", arr(&[sub(doc(&[("sku", st("A")), ("sku", st("B"))]))]))]);
    assert!(read(&in_array).is_err(), "a duplicate inside a document in an array");
    // The same name at different levels is two different fields.
    assert!(read(&doc(&[("a", sub(doc(&[("a", i32v(1))])))])).is_ok());
    // `_id` twice: which one would the server match?
    assert!(read(&doc(&[("_id", i32v(1)), ("_id", i32v(2))])).is_err());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_04_depth_100_is_read_and_101_is_refused_for_documents_and_arrays_and_far_deeper_input_does_not_crash() {
    for arrays in [false, true] {
        let ok = nested(MAX_DEPTH, arrays);
        let d = read(&ok).unwrap_or_else(|e| panic!("depth 100 (arrays: {arrays}): {e}"));
        assert_eq!(encode(&d), ok);
        assert!(changeable(&d).is_ok(), "depth 100 may be changed (arrays: {arrays})");
        assert!(read(&nested(MAX_DEPTH + 1, arrays)).is_err(), "depth 101 (arrays: {arrays})");
    }
    // A reader that recurses before it counts would overflow the stack here.
    for levels in [1_000, 10_000, 200_000] {
        let bytes = deep(levels);
        assert!(read(&bytes).is_err(), "{levels} levels");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_21_a_document_over_the_byte_budget_is_refused_and_one_at_the_budget_is_read() {
    let sized = |n: usize| doc(&[("s", st(&"x".repeat(n - 13)))]);
    assert_eq!(sized(1000).len(), 1000);
    assert!(read_max(&sized(1000), 1000).is_ok());
    assert!(read_max(&sized(1001), 1000).is_err());
    // The default budget, maxImageBytes, 4 MiB (plan 7.2, row 12).
    assert!(read(&sized(MAX_IMAGE)).is_ok());
    assert!(read(&sized(MAX_IMAGE + 1)).is_err());
    // A declared length far over the budget, on a short input, is refused at once.
    let mut lying = sized(100);
    lying[..4].copy_from_slice(&i32::MAX.to_le_bytes());
    let started = std::time::Instant::now();
    assert!(read(&lying).is_err());
    assert!(started.elapsed() < std::time::Duration::from_millis(200));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_02_lengths_that_lie_are_refused() {
    let base = doc(&[("a", st("bc")), ("n", i32v(7))]);
    assert!(read(&base).is_ok());
    let with_len = |len: i32| {
        let mut b = base.clone();
        b[..4].copy_from_slice(&len.to_le_bytes());
        b
    };
    let n = base.len() as i32;
    for len in [n + 1, n - 1, 0, 1, 4, 5, -1, i32::MIN, i32::MAX] {
        assert!(read(&with_len(len)).is_err(), "declared {len}, {n} bytes");
    }
    // Every shorter input.
    for k in 0..base.len() {
        assert!(read(&base[..k]).is_err(), "the first {k} bytes");
    }
    // Bytes after the document.
    let mut longer = base.clone();
    longer.push(0);
    assert!(read(&longer).is_err(), "a byte after the document");
    // The terminator.
    let mut no_end = base.clone();
    *no_end.last_mut().unwrap() = 1;
    assert!(read(&no_end).is_err(), "the last byte is not 0");
    // The string's own length, at bytes 7 to 10: 0, negative, past the end, too short (the
    // byte where its NUL should be is "c"), too long (it eats the next element's type).
    for len in [0i32, -1, 100, 2, 4] {
        let mut b = base.clone();
        b[7..11].copy_from_slice(&len.to_le_bytes());
        assert!(read(&b).is_err(), "string length {len}");
    }
    // A string whose NUL is replaced.
    let mut b = base.clone();
    b[13] = b'd';
    assert!(read(&b).is_err(), "a string without its NUL");
    // Binary: its length negative and past the end; subtype 02's inner length wrong.
    let bin_doc = doc(&[("b", bin(0, &[1, 2, 3]))]);
    for len in [-1i32, 100, 4] {
        let mut b = bin_doc.clone();
        b[7..11].copy_from_slice(&len.to_le_bytes());
        assert!(read(&b).is_err(), "binary length {len}");
    }
    for inner in [3i32, 1, -1] {
        let mut payload = inner.to_le_bytes().to_vec();
        payload.extend([0xff, 0xff]);
        assert!(read(&doc(&[("b", bin(2, &payload))])).is_err(), "old binary inner length {inner}");
    }
    // An embedded document longer or shorter than its place.
    let outer = doc(&[("o", sub(doc(&[("x", i32v(1))]))), ("y", i32v(2))]);
    for delta in [1i32, -1, 100] {
        let mut b = outer.clone();
        let inner_len = i32::from_le_bytes([b[7], b[8], b[9], b[10]]);
        b[7..11].copy_from_slice(&(inner_len + delta).to_le_bytes());
        assert!(read(&b).is_err(), "embedded length off by {delta}");
    }
    // Code with scope whose total length disagrees with its parts.
    let cws = doc(&[("w", code_w_scope("x", doc(&[("k", i32v(1))])))]);
    for delta in [1i32, -1, -20] {
        let mut b = cws.clone();
        let total = i32::from_le_bytes([b[7], b[8], b[9], b[10]]);
        b[7..11].copy_from_slice(&(total + delta).to_le_bytes());
        assert!(read(&b).is_err(), "code with scope off by {delta}");
    }
    // A DBPointer whose namespace length is wrong.
    let ptr = doc(&[("p", dbpointer("db.c", "56e1fc72e0c917e9c4714161"))]);
    let mut b = ptr.clone();
    b[7..11].copy_from_slice(&20i32.to_le_bytes());
    assert!(read(&b).is_err(), "DBPointer namespace length");
    // A key that never ends, and a regular expression whose options never end.
    let mut key = vec![0x10];
    key.extend(b"abcdef");
    let mut framed_key = ((key.len() + 5) as i32).to_le_bytes().to_vec();
    framed_key.extend(&key);
    framed_key.push(0);
    assert!(read(&framed_key).is_err(), "a key without its NUL");
    let mut re = doc(&[("r", regex("ab", "i"))]);
    let at = re.len() - 2;
    re[at] = b'm';
    assert!(read(&re).is_err(), "regex options without their NUL");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_02_text_that_is_not_utf8_is_refused_in_every_place_text_can_be() {
    let bad: [&[u8]; 7] = [b"\xc0\xaf", b"\xed\xa0\x80", b"\xf5\x80\x80\x80", b"\x80", b"a\xe2\x82", b"\xf4\x90\x80\x80", b"\xff"];
    for b in bad {
        let what = hex(b);
        assert!(read(&doc(&[("s", st_bytes(b))])).is_err(), "string value {what}");
        assert!(read(&raw_doc(&[(b, i32v(1))])).is_err(), "key {what}");
        assert!(read(&doc(&[("o", sub(raw_doc(&[(b, i32v(1))])))])).is_err(), "nested key {what}");
        assert!(read(&doc(&[("y", (0x0E, st_bytes(b).1))])).is_err(), "symbol {what}");
        assert!(read(&doc(&[("j", (0x0D, st_bytes(b).1))])).is_err(), "JavaScript {what}");
        let mut pattern = b.to_vec();
        pattern.push(0);
        pattern.push(0);
        assert!(read(&doc(&[("r", (0x0B, pattern))])).is_err(), "regex pattern {what}");
        let mut options = vec![b'a', 0];
        options.extend(b);
        options.push(0);
        assert!(read(&doc(&[("r", (0x0B, options))])).is_err(), "regex options {what}");
        let mut ptr = st_bytes(b).1;
        ptr.extend([0u8; 12]);
        assert!(read(&doc(&[("p", (0x0C, ptr))])).is_err(), "DBPointer namespace {what}");
        let code = st_bytes(b).1;
        let scope = doc(&[]);
        let mut cws = ((4 + code.len() + scope.len()) as i32).to_le_bytes().to_vec();
        cws.extend(code);
        cws.extend(scope);
        assert!(read(&doc(&[("w", (0x0F, cws))])).is_err(), "code with scope {what}");
    }
    // Valid text of every length is read: one, two, three and four bytes.
    assert!(read(&doc(&[("s", st("a é ☆ 😀"))])).is_ok());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_02_a_type_code_bson_does_not_define_is_refused_and_so_is_a_boolean_that_is_not_0_or_1() {
    let known: [u8; 21] = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F, 0x10, 0x11, 0x12, 0x13, 0x7F, 0xFF];
    for t in 0x14u8..=0xFE {
        if known.contains(&t) {
            continue;
        }
        let mut body = vec![t, b'a', 0];
        body.extend([0u8; 8]);
        let mut bytes = ((body.len() + 5) as i32).to_le_bytes().to_vec();
        bytes.extend(body);
        bytes.push(0);
        assert!(read(&bytes).is_err(), "type {t:#04x}");
    }
    for b in [2u8, 0xFF, 0x80] {
        assert!(read(&doc(&[("b", bool_byte(b))])).is_err(), "boolean byte {b}");
    }
    assert!(read(&unhex("0D000000107800000100000000")).is_err(), "a NUL in a key (the corpus's vector)");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_02_any_one_byte_changed_never_panics_and_what_is_read_is_exactly_what_was_given() {
    let base = doc(&[
        ("_id", oid("6566a1b2c3d4e5f601234567")),
        ("s", st("héllo")),
        ("o", sub(doc(&[("k", arr(&[i32v(1), dbl(2.5), dec(false, 1990, -2)]))]))),
        ("b", bin(4, &[7; 16])),
        ("r", regex("a", "i")),
        ("w", code_w_scope("x", doc(&[("k", i64v(1))]))),
        ("t", boolean(true)),
    ]);
    for at in 0..base.len() {
        let orig = base[at];
        for v in [0x00, 0x01, 0x7F, 0x80, 0xFF, orig ^ 0x01, orig ^ 0x80] {
            if v == orig {
                continue;
            }
            let mut m = base.clone();
            m[at] = v;
            let outcome = std::panic::catch_unwind(|| read(&m).map(|d| (exact(&d), encode(&d))));
            match outcome {
                Err(_) => panic!("byte {at} set to {v:#04x}: the reader panicked"),
                Ok(Ok((kept, written))) => {
                    assert_eq!(kept, m, "byte {at} = {v:#04x}: what was read is what was given");
                    assert_eq!(written, m, "byte {at} = {v:#04x}: written again exactly");
                }
                Ok(Err(_)) => {}
            }
        }
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_22_degenerate_bson_is_refused_so_that_no_two_byte_strings_draw_the_same() {
    // Arrays: their keys must be "0", "1", ... in order (bsonspec.org). The corpus calls these
    // "degenerate" and a driver may read them; Chopmark refuses them (ASSUMPTIONS.md, R-dB).
    for keys in [vec!["1", "0"], vec![""], vec!["0", "0"], vec!["0", "2"], vec!["00"], vec!["a"]] {
        let items: Vec<(&str, El)> = keys.iter().map(|k| (*k, i32v(1))).collect();
        assert!(read(&doc(&[("a", arr_keys(&items))])).is_err(), "array keys {keys:?}");
    }
    assert!(read(&doc(&[("a", arr_keys(&[("0", i32v(1)), ("1", i32v(2))]))])).is_ok());
    // Regular expression options must be in alphabetical order (bsonspec.org).
    assert!(read(&doc(&[("r", regex("a", "mi"))])).is_err());
    assert!(read(&doc(&[("r", regex("a", "im"))])).is_ok());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_23_what_plan_7_1_leaves_out_is_refused_by_name_and_place_at_any_depth() {
    let refused = |bytes: Vec<u8>, path: &str| {
        let d = read(&bytes).unwrap_or_else(|e| panic!("{path}: it must still be readable: {e}"));
        let why = changeable(&d).expect_err(path);
        assert!(why.contains(path), "the refusal names {path}: {why}");
        assert!(oracle_changeable(&bytes).is_err());
    };
    refused(doc(&[("_id", i32v(1)), ("o", sub(doc(&[("deep", arr(&[sub(doc(&[("r", regex("a", ""))]))]))])))]), "o.deep[0].r");
    refused(doc(&[("_id", i32v(1)), ("items", arr(&[i32v(1), bin(6, &[1])]))]), "items[1]");
    refused(doc(&[("_id", i32v(1)), ("a.b", i32v(1))]), "a.b");
    refused(doc(&[("_id", i32v(1)), ("$x", i32v(1))]), "$x");
    refused(doc(&[("_id", i32v(1)), ("o", sub(doc(&[("$y", i32v(1))])))]), "o.$y");
    refused(doc(&[("_id", i32v(1)), ("o", sub(doc(&[("x.y", i32v(1))])))]), "o.x.y");
    refused(doc(&[("_id", i32v(1)), ("t", ts(1, 1))]), "t");
    refused(doc(&[("_id", arr(&[i32v(1)])), ("x", i32v(1))]), "_id");
    // The empty name (ASSUMPTIONS.md, R5): no path can name it.
    let empty = doc(&[("_id", i32v(1)), ("", i32v(1))]);
    assert!(changeable(&read(&empty).unwrap()).is_err());
    // What 7.1 allows, at depth, is allowed.
    let fine = doc(&[
        ("_id", oid("6566a1b2c3d4e5f601234567")),
        ("o", sub(doc(&[("k", arr(&[sub(doc(&[("d", dec(false, 5, -1)), ("u", bin(4, &[0; 16])), ("t", date(0)), ("n", null())]))]))]))),
    ]);
    assert!(changeable(&read(&fine).unwrap()).is_ok());
    assert!(oracle_changeable(&fine).is_ok());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_24_an_id_of_every_type_is_read_and_named_by_its_canonical_extended_json() {
    for (what, el, ejson_value, may_change) in every_type() {
        let is_array = el.0 == 0x04;
        let bytes = doc(&[("_id", el), ("x", i32v(1))]);
        let d = read(&bytes).unwrap_or_else(|e| panic!("_id {what}: {e}"));
        assert_eq!(id_text(&d).as_deref(), Some(ejson_value), "_id {what}");
        assert_eq!(changeable(&d).is_ok(), may_change && !is_array, "_id {what}: {:?}", changeable(&d));
    }
    // An `_id` that is a document keeps its field order: {b, a} is not {a, b}.
    let ba = doc(&[("_id", sub(doc(&[("b", i32v(1)), ("a", i32v(2))]))), ("x", i32v(1))]);
    assert_eq!(id_text(&read(&ba).unwrap()).as_deref(), Some(r#"{"b":{"$numberInt":"1"},"a":{"$numberInt":"2"}}"#));
    assert_eq!(id_text(&read(&doc(&[("x", i32v(1))])).unwrap()), None, "no _id");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_05_documents_that_differ_only_in_type_order_sign_payload_or_absence_are_different_bytes_and_different_text() {
    let uuid = [9u8; 16];
    let pairs: Vec<(&str, Vec<u8>, Vec<u8>)> = vec![
        ("field order", doc(&[("a", i32v(1)), ("b", i32v(2))]), doc(&[("b", i32v(2)), ("a", i32v(1))])),
        ("_id moved", doc(&[("_id", i32v(1)), ("a", i32v(2))]), doc(&[("a", i32v(2)), ("_id", i32v(1))])),
        ("nested order", doc(&[("o", sub(doc(&[("x", i32v(1)), ("y", i32v(2))])))]), doc(&[("o", sub(doc(&[("y", i32v(2)), ("x", i32v(1))])))])),
        ("int32 1 / int64 1", doc(&[("v", i32v(1))]), doc(&[("v", i64v(1))])),
        ("int32 1 / double 1.0", doc(&[("v", i32v(1))]), doc(&[("v", dbl(1.0))])),
        ("int32 1 / decimal 1", doc(&[("v", i32v(1))]), doc(&[("v", dec(false, 1, 0))])),
        ("int64 1 / double 1.0", doc(&[("v", i64v(1))]), doc(&[("v", dbl(1.0))])),
        ("int64 1 / decimal 1", doc(&[("v", i64v(1))]), doc(&[("v", dec(false, 1, 0))])),
        ("double 1.0 / decimal 1.0", doc(&[("v", dbl(1.0))]), doc(&[("v", dec(false, 10, -1))])),
        ("-0.0 / 0.0", doc(&[("v", dbl(-0.0))]), doc(&[("v", dbl(0.0))])),
        ("decimal 1.0 / 1.00", doc(&[("v", dec(false, 10, -1))]), doc(&[("v", dec(false, 100, -2))])),
        ("decimal -0 / 0", doc(&[("v", dec(true, 0, 0))]), doc(&[("v", dec(false, 0, 0))])),
        ("date 0 / date 1", doc(&[("v", date(0))]), doc(&[("v", date(1))])),
        ("date 5 / int64 5", doc(&[("v", date(5))]), doc(&[("v", i64v(5))])),
        ("binary 00 / 04, the same bytes", doc(&[("v", bin(0, &uuid))]), doc(&[("v", bin(4, &uuid))])),
        ("regex options", doc(&[("v", regex("a", "i"))]), doc(&[("v", regex("a", "im"))])),
        ("MinKey / MaxKey", doc(&[("v", minkey())]), doc(&[("v", maxkey())])),
        ("no field / null", doc(&[("a", i32v(1))]), doc(&[("a", i32v(1)), ("b", null())])),
        ("empty array / empty document", doc(&[("v", arr(&[]))]), doc(&[("v", sub(doc(&[])))])),
        ("empty text / null", doc(&[("v", st(""))]), doc(&[("v", null())])),
        ("text 1 / int32 1", doc(&[("v", st("1"))]), doc(&[("v", i32v(1))])),
        ("true / int32 1", doc(&[("v", boolean(true))]), doc(&[("v", i32v(1))])),
        ("text / symbol", doc(&[("v", st("a"))]), doc(&[("v", symbol("a"))])),
        ("text / JavaScript", doc(&[("v", st("x"))]), doc(&[("v", js("x"))])),
        ("array order", doc(&[("v", arr(&[i32v(1), i32v(2)]))]), doc(&[("v", arr(&[i32v(2), i32v(1)]))])),
        ("ObjectId / its hex as text", doc(&[("v", oid("6566a1b2c3d4e5f601234567"))]), doc(&[("v", st("6566a1b2c3d4e5f601234567"))])),
    ];
    for (what, a, b) in &pairs {
        assert_ne!(a, b, "{what}: the vectors differ");
        let (da, db) = (read(a).unwrap(), read(b).unwrap());
        assert_ne!(exact(&da), exact(&db), "{what}: kept bytes differ");
        assert_ne!(ejson(&da), ejson(&db), "{what}: the text differs");
    }
    // The one pair the Extended JSON specification draws the same: NaN with and without a
    // payload ("lossy"). Their bytes differ; the page must still draw them differently
    // (tests_view.rs, MG-U-05).
    let (n1, n2) = (doc(&[("v", dbl_bits(0x7FF8_0000_0000_0000))]), doc(&[("v", dbl_bits(0x7FF8_0000_0000_0012))]));
    assert_ne!(exact(&read(&n1).unwrap()), exact(&read(&n2).unwrap()));
    assert_eq!(ejson(&read(&n1).unwrap()), ejson(&read(&n2).unwrap()), "the specification collapses NaN payloads");
}
