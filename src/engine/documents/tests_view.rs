// The document view model (engines plan 7.10 and 3.2; cases MG-U-05, MG-U-08, MG-U-12, MG-U-13
// and MG-U-29 of conformance/test/mongodb/TESTCASES.md). Written by T3 before the build. The
// markup is tested in tests_pane.rs; this file tests what the markup is drawn from.
//
// What these must catch: a change the person cannot see (a type change drawn as the same
// value, a field order change drawn as nothing, NaN payloads, -0.0, 1.0 against 1.00 drawn
// alike); an absent field drawn as null; an unchanged value counted as changed or the other
// way; list items matched wrongly; a new field whose name only looks like an existing one,
// which in a store with no schema quietly makes a second field; a hidden character in a field
// NAME, which the rows family never had to look for; and a delete that claims a check MongoDB
// cannot give.

use super::tests_kit::*;
use crate::model::Action;

const OID: &str = "6566a1b2c3d4e5f601234567";

fn d(path: &str, state: &'static str, tb: &str, ta: &str, b: &str, a: &str) -> Diff {
    Diff { path: path.into(), state, type_before: tb.into(), type_after: ta.into(), before: b.into(), after: a.into() }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_08_nested_fields_are_listed_by_path_with_their_types_and_only_what_changes() {
    let before = doc(&[
        ("_id", oid(OID)),
        ("status", st("open")),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin")), ("zip", st("D02"))])))]))),
        ("total", dec(false, 2000, -2)),
        ("promo", st("X1")),
        ("qty", i32v(100)),
    ]);
    let after = doc(&[
        ("_id", oid(OID)),
        ("status", st("shipped")),
        ("shipping", sub(doc(&[("carrier", st("UPS")), ("address", sub(doc(&[("city", st("Dublin")), ("zip", st("D02"))]))), ("tracking", st("Z9"))]))),
        ("total", dec(false, 1990, -2)),
        ("qty", st("100")),
        ("note", null()),
    ]);
    assert_eq!(
        changes(&before, &after),
        vec![
            d("status", "changed", "string", "string", "\"open\"", "\"shipped\""),
            d("shipping.carrier", "changed", "string", "string", "\"dhl\"", "\"UPS\""),
            d("shipping.tracking", "added", "", "string", "", "\"Z9\""),
            d("total", "changed", "decimal128", "decimal128", "20.00", "19.90"),
            d("promo", "removed", "string", "", "\"X1\"", ""),
            d("qty", "changed", "int32", "string", "100", "\"100\""),
            d("note", "added", "", "null", "", "null"),
        ]
    );
    // The values that stay: shipping.address.city and .zip; `_id` is the card's own line.
    assert_eq!(unchanged(&before, &after), 2);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_08_list_items_are_matched_by_an_identifying_field_when_every_item_has_one_else_by_position() {
    let item = |sku: &str, qty: i32| sub(doc(&[("sku", st(sku)), ("qty", i32v(qty))]));
    let with = |items: El| doc(&[("_id", oid(OID)), ("items", items)]);
    // B's quantity changes and C goes: matched by sku, C is "items[2] removed", not
    // "items[1] changed, items[2] removed".
    let diff = changes(&with(arr(&[item("A", 1), item("B", 2), item("C", 3)])), &with(arr(&[item("A", 1), item("B", 1)])));
    assert_eq!(
        diff,
        vec![d("items[1].qty", "changed", "int32", "int32", "2", "1"), d("items[2]", "removed", "object", "", r#"{"sku":"C","qty":{"$numberInt":"3"}}"#, "")]
    );
    // An item put first is one addition, the others unchanged (matched by sku, not position).
    let diff = changes(&with(arr(&[item("A", 1), item("B", 2)])), &with(arr(&[item("Z", 9), item("A", 1), item("B", 2)])));
    assert_eq!(diff, vec![d("items[0]", "added", "", "object", "", r#"{"sku":"Z","qty":{"$numberInt":"9"}}"#)]);
    // Matched items that swap places are a change the person sees (R15b): the list's
    // identifying values, drawn, in their order before and after.
    let diff = changes(&with(arr(&[item("A", 1), item("B", 2)])), &with(arr(&[item("B", 2), item("A", 1)])));
    assert_eq!(diff, vec![d("items", "order", "", "", "\"A\", \"B\"", "\"B\", \"A\"")]);
    // `_id` comes first in the list of identifying fields (_id, id, sku, key, code, name).
    let both = |id: i32, sku: &str| sub(doc(&[("_id", i32v(id)), ("sku", st(sku))]));
    let diff = changes(&with(arr(&[both(1, "A"), both(2, "B")])), &with(arr(&[both(1, "X"), both(2, "B")])));
    assert_eq!(diff, vec![d("items[0].sku", "changed", "string", "string", "\"A\"", "\"X\"")]);
    // One item without the field: by position.
    let mixed = |last: El| with(arr(&[item("A", 1), last]));
    let diff = changes(&mixed(sub(doc(&[("qty", i32v(2))]))), &mixed(sub(doc(&[("qty", i32v(3))]))));
    assert_eq!(diff, vec![d("items[1].qty", "changed", "int32", "int32", "2", "3")]);
    // Scalars: by position; an item added at the end.
    let tags = |t: &[&str]| doc(&[("_id", oid(OID)), ("tags", arr(&t.iter().map(|x| st(x)).collect::<Vec<_>>()))]);
    assert_eq!(changes(&tags(&["a", "b"]), &tags(&["a", "b", "c"])), vec![d("tags[2]", "added", "", "string", "", "\"c\"")]);
    assert_eq!(changes(&tags(&["a", "b"]), &tags(&["a", "x"])), vec![d("tags[1]", "changed", "string", "string", "\"b\"", "\"x\"")]);
    // An identifying value matched by its bytes: sku 1 (int32) is not sku "1".
    let diff = changes(&with(arr(&[sub(doc(&[("sku", i32v(1))]))])), &with(arr(&[sub(doc(&[("sku", st("1"))]))])));
    assert_eq!(diff.iter().map(|x| x.state).collect::<Vec<_>>(), vec!["removed", "added"]);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_08_no_field_is_never_null_and_null_is_never_no_field() {
    let base = || vec![("_id", oid(OID))];
    let with = |extra: Vec<(&'static str, El)>| {
        let mut f = base();
        f.extend(extra);
        doc(&f)
    };
    assert_eq!(changes(&with(vec![("a", null())]), &with(vec![])), vec![d("a", "removed", "null", "", "null", "")]);
    assert_eq!(changes(&with(vec![]), &with(vec![("a", null())])), vec![d("a", "added", "", "null", "", "null")]);
    assert_eq!(changes(&with(vec![("a", null())]), &with(vec![("a", st(""))])), vec![d("a", "changed", "null", "string", "null", "\"\"")]);
    assert_eq!(changes(&with(vec![("a", arr(&[]))]), &with(vec![("a", sub(doc(&[])))])), vec![d("a", "changed", "array", "object", "[]", "{}")]);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_08_the_same_fields_in_another_order_are_a_change_the_person_sees() {
    // R15b: one line per document (or embedded document) whose shared fields changed order,
    // path "" for the document itself, the field names in order, joined with ", ".
    let ab = doc(&[("a", i32v(1)), ("b", i32v(2))]);
    let ba = doc(&[("b", i32v(2)), ("a", i32v(1))]);
    assert_eq!(changes(&ab, &ba), vec![d("", "order", "", "", "a, b", "b, a")]);
    let o = |x: &[(&str, El)]| doc(&[("_id", i32v(1)), ("o", sub(doc(x)))]);
    assert_eq!(changes(&o(&[("x", i32v(1)), ("y", i32v(2))]), &o(&[("y", i32v(2)), ("x", i32v(1))])), vec![d("o", "order", "", "", "x, y", "y, x")]);
    // With a change of value too, both are said.
    let diff = changes(&doc(&[("a", i32v(1)), ("b", i32v(2)), ("c", i32v(3))]), &doc(&[("b", i32v(2)), ("a", i32v(9))]));
    assert!(diff.contains(&d("a", "changed", "int32", "int32", "1", "9")), "{diff:?}");
    assert!(diff.contains(&d("c", "removed", "int32", "", "3", "")), "{diff:?}");
    assert!(diff.contains(&d("", "order", "", "", "a, b", "b, a")), "{diff:?}");
    assert_eq!(unchanged(&ab, &ba), 2, "both values stay; only their order moves");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_05_values_that_differ_only_in_type_sign_payload_or_exponent_are_drawn_differently() {
    let uuid = [9u8; 16];
    let pairs: Vec<(&str, El, El)> = vec![
        ("int32 1 / int64 1", i32v(1), i64v(1)),
        ("int32 1 / double 1.0", i32v(1), dbl(1.0)),
        ("int64 1 / decimal 1", i64v(1), dec(false, 1, 0)),
        ("double 1.0 / decimal 1.0", dbl(1.0), dec(false, 10, -1)),
        ("-0.0 / 0.0", dbl(-0.0), dbl(0.0)),
        ("NaN / NaN with a payload", dbl_bits(0x7FF8_0000_0000_0000), dbl_bits(0x7FF8_0000_0000_0012)),
        ("NaN payload 1 / payload 2", dbl_bits(0x7FF8_0000_0000_0001), dbl_bits(0x7FF8_0000_0000_0002)),
        ("decimal 1.0 / 1.00", dec(false, 10, -1), dec(false, 100, -2)),
        ("decimal -0 / 0", dec(true, 0, 0), dec(false, 0, 0)),
        // The Extended JSON specification draws these as the canonical value ("lossy"):
        // a decimal's invalid representation read as 0, and a decimal NaN with a payload.
        ("decimal 0 / an invalid representation of 0", dec(false, 0, 0), (0x13, (0x6c10u128 << 112).to_le_bytes().to_vec())),
        ("decimal NaN / NaN with a payload", (0x13, (0x7C00u128 << 112).to_le_bytes().to_vec()), (0x13, ((0x7E00u128 << 112) | 0x12).to_le_bytes().to_vec())),
        ("date 5 / int64 5", date(5), i64v(5)),
        ("binary 00 / 04", bin(0, &uuid), bin(4, &uuid)),
        ("text 1 / int32 1", st("1"), i32v(1)),
        ("true / int32 1", boolean(true), i32v(1)),
        ("empty text / null", st(""), null()),
        ("ObjectId / its hex as text", oid(OID), st(OID)),
    ];
    for (what, a, b) in pairs {
        let diff = changes(&doc(&[("_id", i32v(1)), ("v", a)]), &doc(&[("_id", i32v(1)), ("v", b)]));
        assert_eq!(diff.len(), 1, "{what}: {diff:?}");
        let x = &diff[0];
        assert_eq!((x.path.as_str(), x.state), ("v", "changed"), "{what}");
        assert_ne!((&x.type_before, &x.before), (&x.type_after, &x.after), "{what}: drawn the same: {x:?}");
        if x.type_before == x.type_after {
            assert_ne!(x.before, x.after, "{what}: same type, so the drawn values must differ");
        }
    }
    // The drawn forms (R17): numbers as the digits inside their canonical wrapper, with the
    // type beside them; strings quoted; anything else as its Canonical Extended JSON.
    let drawn = |el: El| changes(&doc(&[("_id", i32v(1))]), &doc(&[("_id", i32v(1)), ("v", el)]))[0].after.clone();
    assert_eq!(drawn(dbl(-0.0)), "-0.0");
    assert_eq!(drawn(dec(false, 100, -2)), "1.00");
    assert_eq!(drawn(i64v(9_007_199_254_740_993)), "9007199254740993");
    assert_eq!(drawn(st("say \"hi\"")), "\"say \\\"hi\\\"\"");
    assert_eq!(drawn(oid(OID)), format!(r#"{{"$oid":"{OID}"}}"#));
    assert_eq!(drawn(date(0)), r#"{"$date":{"$numberLong":"0"}}"#);
    assert_eq!(drawn(boolean(false)), "false");
    assert!(drawn(dbl_bits(0x7FF8_0000_0000_0012)).starts_with("NaN"), "a NaN with a payload is still called NaN");
    assert_ne!(drawn(dbl_bits(0x7FF8_0000_0000_0012)), drawn(dbl_bits(0x7FF8_0000_0000_0000)));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_05_the_type_words_are_the_owners() {
    // The owner's mock (TYPE_WORD), with int64 and the types plan 7.1 leaves out added (R16).
    let word = |el: El| changes(&doc(&[("_id", i32v(1))]), &doc(&[("_id", i32v(1)), ("v", el)]))[0].type_after.clone();
    for (el, w) in [
        (dbl(1.5), "double"),
        (st("x"), "string"),
        (sub(doc(&[])), "object"),
        (arr(&[]), "array"),
        (bin(0, &[1]), "binary"),
        (oid(OID), "objectId"),
        (boolean(true), "bool"),
        (date(0), "date"),
        (null(), "null"),
        (i32v(1), "int32"),
        (i64v(1), "int64"),
        (dec(false, 1, 0), "decimal128"),
    ] {
        assert_eq!(word(el.clone()), w, "{el:?}");
    }
}

fn update_record(before: Vec<u8>, after: Vec<u8>) -> crate::model::Change {
    doc_record(
        "00000000-0000-4000-8000-0000000000d1",
        Action::Update,
        &[HandDoc {
            id: format!(r#"{{"$oid":"{OID}"}}"#),
            before: Some(before),
            after: Some(after),
            asked: r#"{"key":{"_id":{"$oid":"6566a1b2c3d4e5f601234567"}},"set":{}}"#.into(),
        }],
    )
}

#[test]
#[ignore = "not built yet"]
fn mg_u_12_flags_on_names_and_values() {
    let before = doc(&[("_id", oid(OID)), ("contact", sub(doc(&[("email", st("a@x.io"))]))), ("name", st("Ann")), ("qty", i32v(100)), ("caf\u{e9}", st("x"))]);
    let after = doc(&[
        ("_id", oid(OID)),
        ("contact", sub(doc(&[("email", st("a@x.io")), ("\u{0435}mail", st("b@x.io"))]))),
        ("name", st("\u{0410}nn")),
        ("qty", st("100")),
        ("caf\u{e9}", st("x")),
        ("cafe\u{0301}", st("y")),
        ("note\u{200B}", st("hi")),
        ("memo", st("a\u{202E}b")),
    ]);
    let flags = doc_flags(&update_record(before, after));
    let has = |path: &str, kind: &str, on: &str| flags.iter().find(|f| f.1 == path && f.2 == kind && f.3 == on).map(|f| f.4.clone());
    // A new field whose name has a look-alike letter, beside the plain name (plan 7.10).
    let s = has("contact.\u{0435}mail", "lookalike", "name").unwrap_or_else(|| panic!("{flags:?}"));
    assert!(s.contains("Cyrillic"), "{s}");
    assert!(s.contains("already has contact.email"), "{s}");
    // NFC: "café" written with a combining accent looks like the "café" already there (R21b).
    let s = has("cafe\u{0301}", "lookalike", "name").unwrap_or_else(|| panic!("{flags:?}"));
    assert!(s.contains("already has caf\u{e9}"), "{s}");
    // A value that changes type (plan 7.10's own words).
    let s = has("qty", "type", "value").unwrap_or_else(|| panic!("{flags:?}"));
    assert!(s.contains("was int32 100, becomes string \"100\""), "{s}");
    // The existing flags, over values and over names.
    assert!(has("name", "mixed", "value").is_some(), "{flags:?}");
    assert!(has("note\u{200B}", "unseen", "name").is_some(), "{flags:?}");
    assert!(has("memo", "unseen", "value").is_some(), "{flags:?}");
    // Nothing flagged that should not be.
    assert!(flags.iter().all(|f| f.1 != "caf\u{e9}"), "an unchanged field is not flagged: {flags:?}");
    assert!(flags.iter().all(|f| !(f.1 == "contact.email")), "{flags:?}");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_12_a_look_alike_name_without_a_plain_sibling_is_flagged_without_the_second_sentence_and_a_plain_change_has_no_flag() {
    let flags = doc_flags(&update_record(doc(&[("_id", oid(OID))]), doc(&[("_id", oid(OID)), ("\u{0435}mail", st("b@x.io"))])));
    let f = flags.iter().find(|f| f.2 == "lookalike").unwrap_or_else(|| panic!("{flags:?}"));
    assert!(!f.4.contains("already has"), "{}", f.4);
    let none = doc_flags(&update_record(doc(&[("_id", oid(OID)), ("a", st("x"))]), doc(&[("_id", oid(OID)), ("a", st("y")), ("email", st("z"))])));
    assert!(none.is_empty(), "{none:?}");
    // A type change from or to null is not a type flag: setting a value to null says so in
    // its own line (the owner's mock).
    let to_null = doc_flags(&update_record(doc(&[("_id", oid(OID)), ("a", st("x"))]), doc(&[("_id", oid(OID)), ("a", null())])));
    assert!(to_null.iter().all(|f| f.2 != "type"), "{to_null:?}");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_12_a_delete_says_mongodb_keeps_no_record_of_what_points_at_it_and_inserts_are_flagged_like_values() {
    let gone = doc(&[("_id", oid(OID)), ("sku", st("A1"))]);
    let del = doc_record(
        "00000000-0000-4000-8000-0000000000d2",
        Action::Delete,
        &[HandDoc { id: format!(r#"{{"$oid":"{OID}"}}"#), before: Some(gone), after: None, asked: "{}".into() }],
    );
    let flags = doc_flags(&del);
    let f = flags.iter().find(|f| f.2 == "unchecked").unwrap_or_else(|| panic!("{flags:?}"));
    assert!(
        f.4.contains("MongoDB keeps no record of which documents point at these, so Chopmark cannot tell whether anything still refers to them"),
        "{}",
        f.4
    );
    let new = doc(&[("_id", oid(OID)), ("n\u{0430}me", st("x\u{200B}"))]);
    let ins = doc_record(
        "00000000-0000-4000-8000-0000000000d3",
        Action::Insert,
        &[HandDoc { id: format!(r#"{{"$oid":"{OID}"}}"#), before: None, after: Some(new), asked: "{}".into() }],
    );
    let flags = doc_flags(&ins);
    assert!(flags.iter().any(|f| f.2 == "mixed" && f.3 == "name"), "{flags:?}");
    assert!(flags.iter().any(|f| f.2 == "unseen" && f.3 == "value"), "{flags:?}");
    assert!(flags.iter().all(|f| f.2 != "unchecked"), "only a delete carries the note");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_13_cards_or_a_table_by_the_rule_and_the_title_counts_documents() {
    let one = |i: i32, set: &[(&'static str, El)]| {
        let mut after = vec![("_id", i32v(i)), ("status", st("open")), ("qty", i32v(1))];
        for (k, v) in set {
            for f in after.iter_mut() {
                if f.0 == *k {
                    f.1 = v.clone();
                }
            }
        }
        HandDoc {
            id: format!(r#"{{"$numberInt":"{i}"}}"#),
            before: Some(doc(&[("_id", i32v(i)), ("status", st("open")), ("qty", i32v(1))])),
            after: Some(doc(&after)),
            asked: "{}".into(),
        }
    };
    let single = doc_record("00000000-0000-4000-8000-0000000000e1", Action::Update, &[one(1, &[("status", st("paid"))])]);
    assert_eq!(layout(&single), "cards");
    assert_eq!(title(&single), "Update 1 document in shop.orders");
    let same = doc_record(
        "00000000-0000-4000-8000-0000000000e2",
        Action::Update,
        &[one(1, &[("status", st("paid"))]), one(2, &[("status", st("void"))]), one(3, &[("status", st("paid"))])],
    );
    assert_eq!(layout(&same), "table", "every document changes the same paths");
    assert_eq!(title(&same), "Update 3 documents in shop.orders");
    let differ = doc_record("00000000-0000-4000-8000-0000000000e3", Action::Update, &[one(1, &[("status", st("paid"))]), one(2, &[("qty", i32v(2))])]);
    assert_eq!(layout(&differ), "cards");
    let ins = doc_record(
        "00000000-0000-4000-8000-0000000000e4",
        Action::Insert,
        &[HandDoc { id: "\"a\"".into(), before: None, after: Some(doc(&[("_id", st("a"))])), asked: "{}".into() }],
    );
    assert_eq!(title(&ins), "Insert 1 document into shop.orders");
    let del = doc_record(
        "00000000-0000-4000-8000-0000000000e5",
        Action::Delete,
        &[HandDoc { id: "\"a\"".into(), before: Some(doc(&[("_id", st("a"))])), after: None, asked: "{}".into() }],
    );
    assert_eq!(title(&del), "Delete 1 document from shop.orders");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_29_status_gives_the_agent_each_document_with_what_changes_in_canonical_extended_json() {
    let before = doc(&[("_id", oid(OID)), ("status", st("open")), ("promo", st("X1")), ("o", sub(doc(&[("b", i32v(1)), ("a", i32v(2))]))), ("n", i32v(5))]);
    let after = doc(&[("_id", oid(OID)), ("status", st("shipped")), ("o", sub(doc(&[("b", i32v(1)), ("a", i32v(2))]))), ("n", null())]);
    let got = status_documents(&update_record(before, after));
    let id = format!(r#"{{"$oid":"{OID}"}}"#);
    // R22: values as strings of Canonical Extended JSON (a JSON object would lose its key
    // order in the answer); a side with no field has neither its value nor its type.
    assert_eq!(
        got,
        serde_json::json!([{
            "id": id,
            "changed": [
                { "path": "status", "type_before": "string", "type_after": "string", "before": "\"open\"", "after": "\"shipped\"" },
                { "path": "promo", "type_before": "string", "before": "\"X1\"" },
                { "path": "n", "type_before": "int32", "type_after": "null", "before": "{\"$numberInt\":\"5\"}", "after": "null" }
            ],
            "unchanged_count": 2
        }])
    );
}
