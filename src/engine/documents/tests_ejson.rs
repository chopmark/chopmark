// Extended JSON: what Chopmark writes for people and the agent, and what it takes from the
// agent (engines plan 7.4 and 7.5; cases MG-U-06, MG-U-25 to MG-U-27 and MG-P-MF02/MF03 of
// conformance/test/mongodb/TESTCASES.md). Written by T3 before the build.
//
// What these must catch: a bare JSON number turned into some BSON type by guess; a string
// that looks like a date or an ObjectId turned into one (the fidelity bug another MongoDB MCP
// server ships, PROBES.md MF02); an integer given in a form that is not its one canonical
// text; a relaxed or legacy form taken as if it were canonical; a type plan 7.1 leaves out let
// in through its wrapper; a `$` key, a dotted key or an empty key let into a stored document;
// two keys of one name in the agent's text, of which a JSON parser silently keeps one; the
// agent's field order lost; a decimal normalised (19.90 is not 19.9); and an output text that
// has more than one form for one document.

use super::tests_kit::*;

/// The refusal of a bare number names the four wrappers (plan 7.4, given there in quotes).
const GIVE_THE_TYPE: &str = "give the type: {\"$numberInt\": \"5\"}, {\"$numberLong\": …}, {\"$numberDouble\": …} or {\"$numberDecimal\": …}";

fn refused(text: &str) -> String {
    match from_agent(text) {
        Ok(bytes) => panic!("accepted {text} as {}", hex(&bytes)),
        Err(e) => e,
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_a_bare_number_is_refused_with_the_sentence_that_asks_for_the_type() {
    for (text, path) in [
        (r#"{"qty": 2}"#, "qty"),
        (r#"{"price": 19.9}"#, "price"),
        (r#"{"o": {"n": -0}}"#, "o.n"),
        (r#"{"big": 1e300}"#, "big"),
        (r#"{"items": [{"sku": "A", "qty": 1}]}"#, "items[0].qty"),
        (r#"{"tags": ["a", 3]}"#, "tags[1]"),
    ] {
        let why = refused(text);
        assert!(why.contains(GIVE_THE_TYPE), "{text}: {why}");
        assert!(why.contains(path), "{text}: the refusal names {path}: {why}");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_a_number_given_with_its_type_is_stored_with_exactly_that_type_and_value() {
    let bytes = from_agent(r#"{"a": {"$numberInt": "5"}, "b": {"$numberLong": "5"}, "c": {"$numberDouble": "5.0"}, "d": {"$numberDecimal": "5"}}"#).unwrap();
    assert_eq!(bytes, doc(&[("a", i32v(5)), ("b", i64v(5)), ("c", dbl(5.0)), ("d", dec(false, 5, 0))]));
    // Decimals keep their exponent: 19.90 is not 19.9, 1.0 is not 1.00, -0 keeps its sign.
    for (text, el) in [
        ("19.90", dec(false, 1990, -2)),
        ("19.9", dec(false, 199, -1)),
        ("1.0", dec(false, 10, -1)),
        ("1.00", dec(false, 100, -2)),
        ("-0", dec(true, 0, 0)),
        ("1E+3", dec(false, 1, 3)),
        ("0.001", dec(false, 1, -3)),
        ("1234567890.12345678901234567890", dec(false, 123_456_789_012_345_678_901_234_567_890, -20)),
    ] {
        let got = from_agent(&format!(r#"{{"d": {{"$numberDecimal": "{text}"}}}}"#)).unwrap_or_else(|e| panic!("{text}: {e}"));
        assert_eq!(got, doc(&[("d", el)]), "decimal {text}");
    }
    // Doubles: the sign of zero is kept.
    for (text, x) in [("1.0", 1.0f64), ("-1.0", -1.0), ("0.0", 0.0), ("1.0001220703125", 1.0001220703125), ("1.2345678921232E+18", 1.2345678921232e18)] {
        let got = from_agent(&format!(r#"{{"x": {{"$numberDouble": "{text}"}}}}"#)).unwrap_or_else(|e| panic!("{text}: {e}"));
        assert_eq!(got, doc(&[("x", dbl(x))]), "double {text}");
    }
    let neg_zero = from_agent(r#"{"x": {"$numberDouble": "-0.0"}}"#).unwrap();
    assert_eq!(neg_zero, doc(&[("x", dbl_bits(0x8000_0000_0000_0000))]), "-0.0 keeps its sign bit");
    // The extremes of the integers.
    assert_eq!(from_agent(r#"{"i": {"$numberInt": "-2147483648"}}"#).unwrap(), doc(&[("i", i32v(i32::MIN))]));
    assert_eq!(from_agent(r#"{"i": {"$numberLong": "-9223372036854775808"}}"#).unwrap(), doc(&[("i", i64v(i64::MIN))]));
    assert_eq!(from_agent(r#"{"i": {"$numberLong": "9007199254740993"}}"#).unwrap(), doc(&[("i", i64v(9_007_199_254_740_993))]), "beyond 2^53, to the digit");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_an_integer_that_is_out_of_range_or_not_in_its_one_canonical_form_is_refused() {
    for v in ["2147483648", "-2147483649", "05", "+5", " 5", "5 ", "5.0", "", "-0", "0x5", "1e2", "٥"] {
        refused(&format!(r#"{{"i": {{"$numberInt": "{v}"}}}}"#));
    }
    for v in ["9223372036854775808", "-9223372036854775809", "007", "-0", "+1", "1.0", ""] {
        refused(&format!(r#"{{"i": {{"$numberLong": "{v}"}}}}"#));
    }
    // The wrapper's value must be a string.
    refused(r#"{"i": {"$numberInt": 5}}"#);
    refused(r#"{"i": {"$numberLong": 5}}"#);
    refused(r#"{"i": {"$numberDouble": 5.0}}"#);
    refused(r#"{"i": {"$numberDecimal": 5}}"#);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_a_non_finite_number_is_refused_for_writing() {
    // ASSUMPTIONS.md, R8c: NaN and the infinities are not taken from the agent (narrow).
    for w in [
        r#"{"$numberDouble": "NaN"}"#,
        r#"{"$numberDouble": "Infinity"}"#,
        r#"{"$numberDouble": "-Infinity"}"#,
        r#"{"$numberDecimal": "NaN"}"#,
        r#"{"$numberDecimal": "Infinity"}"#,
    ] {
        refused(&format!(r#"{{"x": {w}}}"#));
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_dates_only_in_the_canonical_form() {
    assert_eq!(from_agent(r#"{"at": {"$date": {"$numberLong": "1356351330501"}}}"#).unwrap(), doc(&[("at", date(1_356_351_330_501))]));
    assert_eq!(from_agent(r#"{"at": {"$date": {"$numberLong": "-284643869501"}}}"#).unwrap(), doc(&[("at", date(-284_643_869_501))]));
    for w in [
        r#"{"$date": "2025-01-01T00:00:00Z"}"#,
        r#"{"$date": "2025-01-01T00:00:00.000Z"}"#,
        r#"{"$date": 42}"#,
        r#"{"$date": {"$numberLong": "01"}}"#,
        r#"{"$date": {"$numberLong": "1"}, "x": "y"}"#,
        r#"{"$date": {"$numberInt": "1"}}"#,
    ] {
        refused(&format!(r#"{{"at": {w}}}"#));
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_types_plan_7_1_leaves_out_are_refused_for_writing() {
    for w in [
        r#"{"$regularExpression": {"pattern": "a", "options": ""}}"#,
        r#"{"$regex": "a", "$options": "i"}"#,
        r#"{"$code": "function(){}"}"#,
        r#"{"$code": "x", "$scope": {}}"#,
        r#"{"$timestamp": {"t": 1, "i": 1}}"#,
        r#"{"$minKey": 1}"#,
        r#"{"$maxKey": 1}"#,
        r#"{"$undefined": true}"#,
        r#"{"$symbol": "s"}"#,
        r#"{"$dbPointer": {"$ref": "c", "$id": {"$oid": "56e1fc72e0c917e9c4714161"}}}"#,
        r#"{"$binary": {"base64": "AQID", "subType": "06"}}"#,
        r#"{"$binary": {"base64": "//8=", "subType": "80"}}"#,
        // Only subtypes 00 and 04 are taken (ASSUMPTIONS.md, R8b).
        r#"{"$binary": {"base64": "//8=", "subType": "01"}}"#,
        r#"{"$binary": {"base64": "AgAAAP//", "subType": "02"}}"#,
        r#"{"$binary": {"base64": "c//SZESzTGmQ6OfR38A11A==", "subType": "03"}}"#,
        r#"{"$binary": {"base64": "c//SZESzTGmQ6OfR38A11A==", "subType": "05"}}"#,
        r#"{"$binary": {"base64": "c//SZESzTGmQ6OfR38A11A==", "subType": "07"}}"#,
        r#"{"$binary": {"base64": "c//SZESzTGmQ6OfR38A11A==", "subType": "08"}}"#,
        r#"{"$binary": {"base64": "JwAAAP5CAADgQA==", "subType": "09"}}"#,
        // Legacy and relaxed spellings are not the canonical form.
        r#"{"$binary": "//8=", "$type": "00"}"#,
        r#"{"$uuid": "73ffd264-44b3-4c69-90e8-e7d1dfc035d4"}"#,
        r#"{"$oid": 42}"#,
        r#"{"$oid": "56e1fc72e0c917e9c471416"}"#,
        r#"{"$oid": "56e1fc72e0c917e9c471416g"}"#,
        r#"{"$oid": "56e1fc72e0c917e9c4714161", "x": "y"}"#,
        // A UUID is 16 bytes; base64 that is not canonical is refused.
        r#"{"$binary": {"base64": "AQID", "subType": "04"}}"#,
        r#"{"$binary": {"base64": "//8", "subType": "00"}}"#,
        r#"{"$binary": {"base64": "//9=", "subType": "00"}}"#,
        r#"{"$binary": {"base64": "//8=", "subType": 0}}"#,
        r#"{"$binary": {"base64": "//8="}}"#,
    ] {
        refused(&format!(r#"{{"v": {w}}}"#));
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_accepted_wrappers_give_exactly_their_bytes() {
    let uuid = unhex("73ffd26444b34c6990e8e7d1dfc035d4");
    let got = from_agent(
        r#"{"_id": {"$oid": "6566a1b2c3d4e5f601234567"}, "b0": {"$binary": {"base64": "//8=", "subType": "00"}}, "b4": {"$binary": {"base64": "c//SZESzTGmQ6OfR38A11A==", "subType": "04"}}, "empty": {"$binary": {"base64": "", "subType": "00"}}}"#,
    )
    .unwrap();
    assert_eq!(got, doc(&[("_id", oid("6566a1b2c3d4e5f601234567")), ("b0", bin(0, &[0xff, 0xff])), ("b4", bin(4, &uuid)), ("empty", bin(0, &[]))]));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_keys_that_start_with_dollar_hold_a_dot_or_are_empty_are_refused_by_name() {
    for (text, name) in [
        (r#"{"$set": {"a": "x"}}"#, "$set"),
        (r#"{"a": {"$x": "1"}}"#, "$x"),
        (r#"{"a": {"$numberInteger": "5"}}"#, "$numberInteger"),
        (r#"{"amount": {"$numberInt": "5", "x": "y"}}"#, "amount"),
        (r#"{"a.b": "c"}"#, "a.b"),
        (r#"{"o": {"x.y": "c"}}"#, "x.y"),
        (r#"{"items": [{"k.v": "1"}]}"#, "k.v"),
        (r#"{"": "x"}"#, "empty"),
        ("{\"key\\u0000x\": \"x\"}", "key"),
        (r#"{"a": {"$where": "1"}}"#, "$where"),
    ] {
        let why = refused(text);
        assert!(why.contains(name), "{text}: the refusal names {name}: {why}");
    }
    // `_id` inside an embedded document is an ordinary field.
    assert!(from_agent(r#"{"o": {"_id": "x"}}"#).is_ok());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_two_keys_of_one_name_in_the_agents_text_are_refused() {
    // A JSON parser keeps one of them without a word; which one the agent meant is unknown.
    for text in [
        r#"{"a": "x", "a": "y"}"#,
        r#"{"o": {"k": "1", "k": "1"}}"#,
        r#"{"a": {"$numberInt": "1", "$numberInt": "2"}}"#,
        r#"{"items": [{"sku": "A", "sku": "B"}]}"#,
    ] {
        let why = refused(text);
        assert!(why.contains("twice") || why.contains("more than once") || why.contains("duplicate"), "{text}: {why}");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_the_agents_field_order_is_kept_exactly() {
    let got = from_agent(r#"{"z": "1", "a": "2", "m": {"y": "3", "b": "4"}, "_id": {"$oid": "6566a1b2c3d4e5f601234567"}}"#).unwrap();
    assert_eq!(got, doc(&[("z", st("1")), ("a", st("2")), ("m", sub(doc(&[("y", st("3")), ("b", st("4"))]))), ("_id", oid("6566a1b2c3d4e5f601234567"))]));
}

#[test]
#[ignore = "not built yet"]
fn mg_p_mf02_mf03_a_string_stays_a_string_whatever_it_looks_like() {
    let oid_hex = "0123456789abcdef01234567";
    let text = format!(
        r#"{{"note": "2025-01-01T00:00:00Z", "ref": "{oid_hex}", "refId": "{oid_hex}", "customerId": "{oid_hex}", "t": "true", "n": "null", "k": "12", "d": "1.10", "u": "73ffd264-44b3-4c69-90e8-e7d1dfc035d4"}}"#
    );
    let got = from_agent(&text).unwrap();
    assert_eq!(
        got,
        doc(&[
            ("note", st("2025-01-01T00:00:00Z")),
            ("ref", st(oid_hex)),
            ("refId", st(oid_hex)),
            ("customerId", st(oid_hex)),
            ("t", st("true")),
            ("n", st("null")),
            ("k", st("12")),
            ("d", st("1.10")),
            ("u", st("73ffd264-44b3-4c69-90e8-e7d1dfc035d4")),
        ])
    );
    // And true, false and null are taken as they are.
    assert_eq!(from_agent(r#"{"t": true, "f": false, "n": null}"#).unwrap(), doc(&[("t", boolean(true)), ("f", boolean(false)), ("n", null())]));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_06_text_and_shape_rules() {
    assert_eq!(from_agent(r#"{"s": "a\u0000b"}"#).unwrap(), doc(&[("s", st("a\u{0}b"))]), "a NUL inside a value is kept");
    assert_eq!(from_agent(r#"{"s": "😀 é"}"#).unwrap(), doc(&[("s", st("😀 é"))]));
    refused(r#"{"s": "\ud800"}"#);
    refused(r#"{"s": "\udc00x"}"#);
    assert_eq!(from_agent("{}").unwrap(), doc(&[]));
    assert_eq!(from_agent(r#"{"a": [], "o": {}}"#).unwrap(), doc(&[("a", arr(&[])), ("o", sub(doc(&[])))]));
    for text in ["[]", "\"x\"", "null", "{\"a\": \"x\"} {}", "{\"a\": }", "{'a': 'x'}", "{\"a\": \"x\",}", ""] {
        refused(text);
    }
    // Depth: the agent's document counts as level 1.
    let nest = |levels: usize| format!("{}\"x\"{}", "{\"a\": ".repeat(levels), "}".repeat(levels));
    assert!(from_agent(&nest(MAX_DEPTH)).is_ok(), "depth 100");
    refused(&nest(MAX_DEPTH + 1));
    refused(&nest(100_000));
    // Size: a document over maxImageBytes is refused.
    let big = format!(r#"{{"s": "{}"}}"#, "x".repeat(MAX_IMAGE));
    refused(&big);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_25_the_text_for_people_and_the_agent_has_one_form_compact_with_one_escaping_rule() {
    // R6: no white space outside strings; keys in document order; strings escaped as every
    // other JSON Chopmark writes (quote, backslash, control characters; nothing else).
    let d = read(&doc(&[
        ("_id", oid("6566a1b2c3d4e5f601234567")),
        ("q\"k", st("v\\")),
        ("line\nbreak", st("tab\there")),
        ("bidi\u{202E}", st("\u{2028}\u{200B}é😀")),
        ("n", sub(doc(&[("z", i32v(1)), ("a", arr(&[null(), boolean(false)]))]))),
    ]))
    .unwrap();
    let text = ejson(&d);
    assert_eq!(
        text,
        "{\"_id\":{\"$oid\":\"6566a1b2c3d4e5f601234567\"},\"q\\\"k\":\"v\\\\\",\"line\\nbreak\":\"tab\\there\",\"bidi\u{202E}\":\"\u{2028}\u{200B}é😀\",\"n\":{\"z\":{\"$numberInt\":\"1\"},\"a\":[null,false]}}"
    );
    assert_eq!(norm_json(&text).unwrap(), text, "already in its one form");
    assert_eq!(
        json_keys(&text).unwrap(),
        vec!["_id", "_id.$oid", "q\"k", "line\nbreak", "bidi\u{202E}", "n", "n.z", "n.z.$numberInt", "n.a"]
            .iter()
            .map(|k| crate::refusal::json_string(k)[1..crate::refusal::json_string(k).len() - 1].to_string())
            .collect::<Vec<_>>()
    );
}

#[test]
#[ignore = "not built yet"]
fn mg_u_25_what_the_agent_gives_in_canonical_form_comes_back_in_the_same_text() {
    for text in [
        r#"{"_id":{"$oid":"6566a1b2c3d4e5f601234567"},"sku":"A1","qty":{"$numberInt":"2"},"price":{"$numberDecimal":"19.90"},"at":{"$date":{"$numberLong":"0"}},"tags":["a","b"],"ship":{"carrier":"UPS","w":{"$numberDouble":"1.5"}},"n":null,"ok":true,"big":{"$numberLong":"9007199254740993"},"u":{"$binary":{"base64":"c//SZESzTGmQ6OfR38A11A==","subType":"04"}}}"#,
    ] {
        let bytes = from_agent(text).unwrap();
        assert_eq!(ejson(&read(&bytes).unwrap()), text);
    }
}

/// Corpus files whose valid documents the agent may give (plan 7.1 and 7.4), and the cases
/// of them that are out for writing (non-finite numbers; binary subtypes other than 00, 04).
fn writable_case(file: &str, description: &str, cej: &str) -> bool {
    let files = [
        "int32.json",
        "int64.json",
        "string.json",
        "boolean.json",
        "null.json",
        "oid.json",
        "datetime.json",
        "double.json",
        "array.json",
        "document.json",
        "binary.json",
        "decimal128-1.json",
        "decimal128-2.json",
        "decimal128-3.json",
        "decimal128-4.json",
        "decimal128-5.json",
    ];
    if !files.contains(&file) || cej.contains("NaN") || cej.contains("Infinity") {
        return false;
    }
    if file == "binary.json" {
        return description.starts_with("subtype 0x00") || description.starts_with("subtype 0x04");
    }
    true
}

#[test]
#[ignore = "skipped: owner decision (the BSON corpus is CC BY-NC-SA 3.0 US and is not in the repository; TESTCASES.md, 'The BSON corpus')"]
fn mg_u_27_corpus_canonical_extended_json_the_agent_may_give_becomes_exactly_the_canonical_bytes() {
    let mut given = 0;
    for (file, data) in corpus() {
        for case in data["valid"].as_array().into_iter().flatten() {
            let what = format!("{file}: {}", case["description"].as_str().unwrap());
            let cb = unhex(case["canonical_bson"].as_str().unwrap());
            let cej = case["canonical_extjson"].as_str().unwrap();
            if case.get("lossy").is_some() {
                // Bytes Extended JSON cannot show exactly (a NaN payload, a decimal's invalid
                // representation): the text names another value's canonical bytes.
                continue;
            }
            if writable_case(file, case["description"].as_str().unwrap(), cej) && oracle_changeable(&cb).is_ok() {
                assert_eq!(hex(&from_agent(cej).unwrap_or_else(|e| panic!("{what}: {e}"))), hex(&cb), "{what}");
                given += 1;
            } else {
                // Out for writing (a type, a subtype, a non-finite number, or a key plan 7.4
                // refuses): refused, never taken some other way.
                assert!(from_agent(cej).is_err(), "{what}: out for writing, but accepted");
            }
            // A relaxed form that is not the canonical one (bare numbers, relaxed dates) is refused.
            if let Some(rej) = case.get("relaxed_extjson").and_then(|v| v.as_str())
                && norm_json(rej).unwrap() != norm_json(cej).unwrap()
            {
                assert!(from_agent(rej).is_err(), "{what}: the relaxed form {rej} was accepted");
            }
        }
        for case in data["parseErrors"].as_array().into_iter().flatten() {
            let what = format!("{file}: {}", case["description"].as_str().unwrap());
            let s = case["string"].as_str().unwrap();
            let text =
                if data["bson_type"] == "0x13" { format!("{{\"d\": {{\"$numberDecimal\": {}}}}}", crate::refusal::json_string(s)) } else { s.to_string() };
            assert!(from_agent(&text).is_err(), "{what}: parsed");
        }
    }
    assert!(given > 400, "most valid cases were given ({given})");
}
