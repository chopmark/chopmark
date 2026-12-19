// The document change model (engines plan 7.4; cases MG-U-07, MG-U-11, MG-U-28 and the
// model's own rules R10 to R14 of conformance/test/mongodb/TESTCASES.md). Written by T3
// before the build.
//
// What these must catch: a proposal that mixes actions or names one document twice; a path
// that reaches into an array by position, uses `$`, touches `_id`, or overlaps another path of
// the same operation (MongoDB would refuse some at the server, after work began; others it
// would take and do something the person did not see); an operator or field Chopmark does not
// support taken silently (`push`, `where`, `upsert`); a limit not applied; a change that
// changes nothing let through (plan 7.2, row 10: a write of identical bytes may take no lock,
// so a concurrent change would not conflict); an after image from the server that differs
// from what was asked in any other place; and an undo that cannot be built from the record.

use super::tests_kit::*;
use crate::model::Action;

const OID: &str = "6566a1b2c3d4e5f601234567";

fn update_text(set: &str, unset: &str) -> String {
    format!(
        r#"{{"collection": "shop.orders", "reason": "Ship order 1.", "operations": [{{"key": {{"_id": {{"$oid": "{OID}"}}}}, "set": {set}, "unset": {unset}}}]}}"#
    )
}

fn ops_text(ops: &[String]) -> String {
    format!(r#"{{"collection": "shop.orders", "reason": "A reason.", "operations": [{}]}}"#, ops.join(","))
}

fn refusal(text: &str) -> String {
    match parse(text) {
        Ok(p) => panic!("accepted: {text}\n{:?}", p.ops),
        Err(e) => e,
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_07_the_three_shapes_of_plan_7_4_are_read() {
    let p = parse(&update_text(r#"{"shipping.carrier": "UPS", "total": {"$numberDecimal": "19.90"}}"#, r#"["promo"]"#)).unwrap();
    assert_eq!((p.database.as_str(), p.collection.as_str(), p.reason.as_str(), p.action), ("shop", "orders", "Ship order 1.", Action::Update));
    assert_eq!(
        p.ops,
        vec![Op {
            id: Some(format!(r#"{{"$oid":"{OID}"}}"#)),
            set: vec!["shipping.carrier".into(), "total".into()],
            unset: vec!["promo".into()],
            insert: None
        }]
    );

    let p =
        parse(r#"{"collection": "shop.orders", "reason": "New order line.", "operations": [{"insert": {"sku": "A1", "qty": {"$numberInt": "2"}}}]}"#).unwrap();
    assert_eq!(p.action, Action::Insert);
    assert_eq!(p.ops[0].insert.as_deref(), Some(doc(&[("sku", st("A1")), ("qty", i32v(2))]).as_slice()));
    assert_eq!(p.ops[0].id, None, "no _id given: Chopmark makes one at the preview");

    let p = parse(&format!(r#"{{"collection": "shop.orders", "reason": "With its own id.", "operations": [{{"insert": {{"_id": "A-1", "sku": "A1"}}}}]}}"#))
        .unwrap();
    assert_eq!(p.ops[0].id.as_deref(), Some("\"A-1\""));

    let p = parse(&format!(r#"{{"collection": "shop.orders", "reason": "Gone.", "operations": [{{"delete": {{"_id": {{"$oid": "{OID}"}}}}}}]}}"#)).unwrap();
    assert_eq!(p.action, Action::Delete);
    assert_eq!(p.ops[0].id.as_deref(), Some(format!(r#"{{"$oid":"{OID}"}}"#).as_str()));

    // A collection's name may hold dots; a database's may not, so the first dot splits.
    let p = parse(&format!(r#"{{"collection": "shop.orders.v2", "reason": "R.", "operations": [{{"delete": {{"_id": "x"}}}}]}}"#)).unwrap();
    assert_eq!((p.database.as_str(), p.collection.as_str()), ("shop", "orders.v2"));

    // set alone, and unset alone, are each an update.
    assert!(parse(&format!(r#"{{"collection": "shop.orders", "reason": "R.", "operations": [{{"key": {{"_id": "x"}}, "set": {{"a": "b"}}}}]}}"#)).is_ok());
    assert!(parse(&format!(r#"{{"collection": "shop.orders", "reason": "R.", "operations": [{{"key": {{"_id": "x"}}, "unset": ["a"]}}]}}"#)).is_ok());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_07_each_malformed_proposal_is_refused_before_anything_runs_naming_what_is_wrong() {
    let key = |id: &str| format!(r#"{{"_id": "{id}"}}"#);
    let upd = |id: &str, set: &str| format!(r#"{{"key": {}, "set": {set}}}"#, key(id));
    let cases: Vec<(String, &str)> = vec![
        // One action per change (plan 7.4).
        (
            ops_text(&[upd("a", r#"{"x": "1"}"#), r#"{"insert": {"x": "1"}}"#.to_string()]),
            "Every operation of one change must be the same action: operation 1 is an update and operation 2 is an insert. Propose them as separate changes.",
        ),
        (ops_text(&[r#"{"insert": {"x": "1"}, "delete": {"_id": "a"}}"#.to_string()]), "Operation 1 mixes the forms"),
        (ops_text(&[format!(r#"{{"key": {}, "set": {{"x": "1"}}, "delete": {}}}"#, key("a"), key("a"))]), "Operation 1 mixes the forms"),
        // A path given twice, or set and unset together.
        (update_text(r#"{"status": "x"}"#, r#"["status"]"#), "status"),
        (update_text(r#"{"note": "x", "note": "y"}"#, "[]"), "note"),
        (update_text(r#"{"a": "x"}"#, r#"["promo", "promo"]"#), "promo"),
        // Paths that overlap: MongoDB refuses them at the server; Chopmark first.
        (update_text(r#"{"ship": {"c": "x"}, "ship.c": "y"}"#, "[]"), "ship.c"),
        (update_text(r#"{"ship.c": "y"}"#, r#"["ship"]"#), "ship"),
        // A numeric segment, `$`, an empty segment.
        (update_text(r#"{"items.0.qty": {"$numberInt": "1"}}"#, "[]"), "items.0.qty"),
        (update_text(r#"{"a.1": "x"}"#, "[]"), "a.1"),
        (update_text(r#"{"items.$.qty": "x"}"#, "[]"), "items.$.qty"),
        (update_text(r#"{"items.$[].qty": "x"}"#, "[]"), "items.$[].qty"),
        (update_text(r#"{"$set": "x"}"#, "[]"), "$set"),
        (update_text(r#"{"a..b": "x"}"#, "[]"), "a..b"),
        (update_text(r#"{".a": "x"}"#, "[]"), ".a"),
        (update_text(r#"{"a.": "x"}"#, "[]"), "a."),
        (update_text(r#"{"": "x"}"#, "[]"), "empty"),
        (update_text(r#"{"a": "x"}"#, r#"["items.2"]"#), "items.2"),
        // `_id` is never set or unset.
        (update_text(r#"{"_id": "x"}"#, "[]"), "_id"),
        (update_text(r#"{"_id.x": "y"}"#, "[]"), "_id.x"),
        (update_text(r#"{"a": "x"}"#, r#"["_id"]"#), "_id"),
        // An unknown field in an operation is refused, not dropped; the owner's design's
        // other operations are named as not in this release (plan 7.1).
        (ops_text(&[format!(r#"{{"key": {}, "set": {{"a": "x"}}, "upsert": true}}"#, key("a"))]), "upsert"),
        (ops_text(&[format!(r#"{{"key": {}, "push": {{"tags": "x"}}}}"#, key("a"))]), "push"),
        (ops_text(&[format!(r#"{{"key": {}, "pull": {{"tags": "x"}}}}"#, key("a"))]), "pull"),
        (ops_text(&[format!(r#"{{"key": {}, "replace": {{"a": "x"}}}}"#, key("a"))]), "replace"),
        (ops_text(&[r#"{"where": {"status": "open"}, "set": {"a": "x"}}"#.to_string()]), "where"),
        (ops_text(&[r#"{"delete_where": {"status": "open"}}"#.to_string()]), "delete_where"),
        (ops_text(&[format!(r#"{{"key": {}, "set": {{"a": "x"}}, "arrayFilters": []}}"#, key("a"))]), "arrayFilters"),
        // An unknown field of the arguments.
        (r#"{"collection": "shop.orders", "reason": "R.", "operations": [{"delete": {"_id": "a"}}], "filter": {}}"#.to_string(), "filter"),
        (r#"{"collection": "shop.orders", "collection": "shop.other", "reason": "R.", "operations": [{"delete": {"_id": "a"}}]}"#.to_string(), "collection"),
        // The key is exactly {"_id": value}.
        (ops_text(&[r#"{"key": {"sku": "A"}, "set": {"a": "x"}}"#.to_string()]), "_id"),
        (ops_text(&[r#"{"key": {"_id": "a", "x": "b"}, "set": {"a": "x"}}"#.to_string()]), "_id"),
        (ops_text(&[r#"{"key": {}, "set": {"a": "x"}}"#.to_string()]), "_id"),
        (ops_text(&[r#"{"delete": {"_id": "a", "x": "b"}}"#.to_string()]), "_id"),
        (ops_text(&[r#"{"key": {"_id": 5}, "set": {"a": "x"}}"#.to_string()]), "$numberInt"),
        // One document once per change.
        (ops_text(&[upd("a", r#"{"x": "1"}"#), upd("a", r#"{"y": "1"}"#)]), "\"a\""),
        (ops_text(&[r#"{"delete": {"_id": "a"}}"#.to_string(), r#"{"delete": {"_id": "a"}}"#.to_string()]), "\"a\""),
        (ops_text(&[r#"{"insert": {"_id": "n"}}"#.to_string(), r#"{"insert": {"_id": "n"}}"#.to_string()]), "\"n\""),
        // An update that changes nothing it could name.
        (ops_text(&[format!(r#"{{"key": {}}}"#, key("a"))]), "set"),
        (ops_text(&[format!(r#"{{"key": {}, "set": {{}}, "unset": []}}"#, key("a"))]), "set"),
        (ops_text(&[format!(r#"{{"key": {}, "unset": "a"}}"#, key("a"))]), "unset"),
        (ops_text(&[format!(r#"{{"key": {}, "unset": [5]}}"#, key("a"))]), "unset"),
        // Values follow ejson's rules: a bare number, a `$` key inside a value.
        (update_text(r#"{"qty": 2}"#, "[]"), "$numberInt"),
        (update_text(r#"{"meta": {"$where": "1"}}"#, "[]"), "$where"),
        (ops_text(&[r#"{"insert": {"stamp": {"$timestamp": {"t": 1, "i": 1}}}}"#.to_string()]), "stamp"),
        // The collection is "database.collection".
        (r#"{"collection": "orders", "reason": "R.", "operations": [{"delete": {"_id": "a"}}]}"#.to_string(), "orders"),
        (r#"{"collection": ".orders", "reason": "R.", "operations": [{"delete": {"_id": "a"}}]}"#.to_string(), ".orders"),
        (r#"{"collection": "shop.", "reason": "R.", "operations": [{"delete": {"_id": "a"}}]}"#.to_string(), "shop."),
        (r#"{"collection": "", "reason": "R.", "operations": [{"delete": {"_id": "a"}}]}"#.to_string(), "collection"),
        (r#"{"collection": 5, "reason": "R.", "operations": [{"delete": {"_id": "a"}}]}"#.to_string(), "collection"),
        // No operations.
        (r#"{"collection": "shop.orders", "reason": "R.", "operations": []}"#.to_string(), "operation"),
        (r#"{"collection": "shop.orders", "reason": "R."}"#.to_string(), "operation"),
    ];
    for (text, names) in cases {
        let why = refusal(&text);
        assert!(why.contains(names), "the refusal of {text} names {names}: {why}");
        assert!(why.len() < 2000, "a refusal is a sentence or two");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_07_the_limits_on_documents_and_on_the_reason() {
    let deletes = |n: usize| ops_text(&(0..n).map(|i| format!(r#"{{"delete": {{"_id": "d{i}"}}}}"#)).collect::<Vec<_>>());
    assert_eq!(parse(&deletes(200)).unwrap().ops.len(), 200);
    assert_eq!(refusal(&deletes(201)), "A change may touch at most 200 documents; this one has 201 operations. Split it into smaller changes.");
    assert!(parse_max(&deletes(3), 2).is_err(), "maxRows from the configuration");
    let with_reason =
        |r: &str| format!(r#"{{"collection": "shop.orders", "reason": {}, "operations": [{{"delete": {{"_id": "a"}}}}]}}"#, crate::refusal::json_string(r));
    assert!(parse(&with_reason(&"x".repeat(500))).is_ok());
    assert_eq!(refusal(&with_reason(&"x".repeat(501))), "The reason is longer than 500 characters; give one sentence.");
    // Characters as JavaScript counts them (UTF-16), as on Postgres: 250 emoji are 500.
    assert!(parse(&with_reason(&"😀".repeat(250))).is_ok());
    assert!(parse(&with_reason(&"😀".repeat(251))).is_err());
    assert_eq!(refusal(&with_reason("  ")), "Give one sentence of reason for the change.");
    assert_eq!(refusal(r#"{"collection": "shop.orders", "operations": [{"delete": {"_id": "a"}}]}"#), "Give one sentence of reason for the change.");
    // An insert over maxImageBytes is refused before anything runs.
    let big = format!(r#"{{"collection": "shop.orders", "reason": "R.", "operations": [{{"insert": {{"s": "{}"}}}}]}}"#, "x".repeat(MAX_IMAGE));
    assert!(parse(&big).is_err());
}

/// A stored order, as the server would return it.
fn order() -> Vec<u8> {
    doc(&[
        ("_id", oid(OID)),
        ("status", st("open")),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin"))])))]))),
        ("total", dec(false, 2000, -2)),
        ("promo", st("X1")),
        ("tags", arr(&[st("a")])),
    ])
}

#[test]
#[ignore = "not built yet"]
fn r10_the_model_applies_set_and_unset_as_mongodb_documents_it() {
    let p = parse(&update_text(
        r#"{"shipping.carrier": "UPS", "total": {"$numberDecimal": "19.90"}, "shipping.tracking": "Z9", "note": "n", "aa": "first", "tags": ["a", "b"], "status": {"$numberInt": "2"}}"#,
        r#"["promo", "missing"]"#,
    ))
    .unwrap();
    let after = apply(&order(), &p, 0).unwrap();
    // Existing fields keep their place (a new type too); new fields go at the end of their
    // document in lexicographic order of their names (MongoDB 5.0 and later; MG-F-03 checks
    // it on the server); an unset of a missing field does nothing.
    assert_eq!(
        hex(&after),
        hex(&doc(&[
            ("_id", oid(OID)),
            ("status", i32v(2)),
            ("shipping", sub(doc(&[("carrier", st("UPS")), ("address", sub(doc(&[("city", st("Dublin"))]))), ("tracking", st("Z9"))]))),
            ("total", dec(false, 1990, -2)),
            ("tags", arr(&[st("a"), st("b")])),
            ("aa", st("first")),
            ("note", st("n")),
        ]))
    );
    // A missing parent is made, as documents.
    let p = parse(&update_text(r#"{"meta.source.kind": "agent"}"#, "[]")).unwrap();
    let expected = doc(&[
        ("_id", oid(OID)),
        ("status", st("open")),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin"))])))]))),
        ("total", dec(false, 2000, -2)),
        ("promo", st("X1")),
        ("tags", arr(&[st("a")])),
        ("meta", sub(doc(&[("source", sub(doc(&[("kind", st("agent"))])))]))),
    ]);
    assert_eq!(hex(&apply(&order(), &p, 0).unwrap()), hex(&expected));
    // A path through a value that is not a document, or through an array, is refused,
    // naming where it stops (MongoDB would refuse it at the server).
    let p = parse(&update_text(r#"{"status.code": "x"}"#, "[]")).unwrap();
    assert!(apply(&order(), &p, 0).unwrap_err().contains("status"));
    let p = parse(&update_text(r#"{"tags.first": "x"}"#, "[]")).unwrap();
    assert!(apply(&order(), &p, 0).unwrap_err().contains("tags"));
    let p = parse(&ops_text(&[format!(r#"{{"key": {{"_id": {{"$oid": "{OID}"}}}}, "unset": ["tags.first"]}}"#)])).unwrap();
    assert!(apply(&order(), &p, 0).unwrap_err().contains("tags"));
}

#[test]
#[ignore = "not built yet"]
fn r11_the_servers_after_image_must_be_the_operation_and_nothing_else() {
    let p = parse(&update_text(r#"{"status": "shipped", "total": {"$numberDecimal": "19.90"}, "carrier": "UPS", "aa": "x"}"#, r#"["promo"]"#)).unwrap();
    let good = apply(&order(), &p, 0).unwrap();
    assert!(confirm(&order(), &p, 0, &good).is_ok());
    let fields = |extra: Vec<(&str, El)>, order_of_new: [&str; 2], status: El, total: El, keep_promo: bool| {
        let mut f: Vec<(&str, El)> = vec![
            ("_id", oid(OID)),
            ("status", status),
            ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin"))])))]))),
            ("total", total),
        ];
        if keep_promo {
            f.push(("promo", st("X1")));
        }
        f.push(("tags", arr(&[st("a")])));
        for name in order_of_new {
            f.push((name, if name == "aa" { st("x") } else { st("UPS") }));
        }
        f.extend(extra);
        doc(&f)
    };
    // The server may put new fields in another order: still exactly what was asked.
    assert!(confirm(&order(), &p, 0, &fields(vec![], ["carrier", "aa"], st("shipped"), dec(false, 1990, -2), false)).is_ok());
    // Anything else is refused, naming the field.
    for (after, names) in [
        (fields(vec![("updatedAt", date(1))], ["aa", "carrier"], st("shipped"), dec(false, 1990, -2), false), "updatedAt"),
        (fields(vec![], ["aa", "carrier"], st("shipped"), dbl(19.9), false), "total"),
        (fields(vec![], ["aa", "carrier"], st("shipped"), dec(false, 199, -1), false), "total"),
        (fields(vec![], ["aa", "carrier"], st("shipped"), dec(false, 1990, -2), true), "promo"),
        (fields(vec![], ["aa", "carrier"], st("closed"), dec(false, 1990, -2), false), "status"),
    ] {
        let why = confirm(&order(), &p, 0, &after).expect_err(names);
        assert!(why.contains(names), "{names}: {why}");
    }
    // A field not asked that moved, or changed inside, or an `_id` that changed.
    let moved = doc(&[
        ("_id", oid(OID)),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin"))])))]))),
        ("status", st("shipped")),
        ("total", dec(false, 1990, -2)),
        ("tags", arr(&[st("a")])),
        ("aa", st("x")),
        ("carrier", st("UPS")),
    ]);
    let why = confirm(&order(), &p, 0, &moved).unwrap_err();
    assert!(why.contains("status") || why.contains("shipping"), "fields that were there keep their order: {why}");
    let inside = doc(&[
        ("_id", oid(OID)),
        ("status", st("shipped")),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Cork"))])))]))),
        ("total", dec(false, 1990, -2)),
        ("tags", arr(&[st("a")])),
        ("aa", st("x")),
        ("carrier", st("UPS")),
    ]);
    assert!(confirm(&order(), &p, 0, &inside).unwrap_err().contains("shipping"));
    let other_id = doc(&[
        ("_id", oid("6566a1b2c3d4e5f601234568")),
        ("status", st("shipped")),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin"))])))]))),
        ("total", dec(false, 1990, -2)),
        ("tags", arr(&[st("a")])),
        ("aa", st("x")),
        ("carrier", st("UPS")),
    ]);
    assert!(confirm(&order(), &p, 0, &other_id).unwrap_err().contains("_id"));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_11_a_document_whose_after_bytes_equal_its_before_bytes_is_refused_naming_its_id() {
    let id = format!(r#"{{"$oid":"{OID}"}}"#);
    let why = nothing_changes(3, &id, &order(), &order()).unwrap_err();
    assert!(why.to_lowercase().contains(&format!("operation 3 changes nothing in the document with _id {id}")), "{why}");
    assert!(nothing_changes(1, &id, &order(), &doc(&[("_id", oid(OID))])).is_ok());
    // A set of the value it already holds (PROBES.md MT02) is such a change.
    let p = parse(&update_text(r#"{"status": "open", "promo": "X1"}"#, r#"["missing"]"#)).unwrap();
    let after = apply(&order(), &p, 0).unwrap();
    assert_eq!(after, order());
    assert!(nothing_changes(1, &id, &order(), &after).is_err());
    // The same value in another type is a change: "1" is not 1.
    let p = parse(&update_text(r#"{"status": {"$numberInt": "1"}}"#, "[]")).unwrap();
    assert_ne!(apply(&order(), &p, 0).unwrap(), order());
}

#[test]
#[ignore = "not built yet"]
fn r12_an_insert_without_id_gets_the_objectid_chopmark_made_first_and_one_with_id_is_kept() {
    let made = unhex(OID).try_into().unwrap();
    let given = doc(&[("sku", st("A1")), ("qty", i32v(2))]);
    assert_eq!(with_new_id(&given, made), doc(&[("_id", oid(OID)), ("sku", st("A1")), ("qty", i32v(2))]));
    let own = doc(&[("sku", st("A1")), ("_id", st("A-1"))]);
    assert_eq!(with_new_id(&own, made), own, "an _id the agent gave is kept where it is; the server moves it first, and the preview shows that");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_28_the_undo_of_each_action_is_built_from_the_record_alone() {
    let before = doc(&[("_id", oid(OID)), ("status", st("open")), ("promo", st("X1")), ("total", dec(false, 2000, -2))]);
    let after = doc(&[("_id", oid(OID)), ("status", st("shipped")), ("total", dec(false, 1990, -2)), ("carrier", st("UPS"))]);
    let id = format!(r#"{{"$oid":"{OID}"}}"#);
    let mut applied = doc_record(
        "00000000-0000-4000-8000-0000000000c1",
        Action::Update,
        &[HandDoc {
            id: id.clone(),
            before: Some(before.clone()),
            after: Some(after.clone()),
            asked: format!(r#"{{"key":{{"_id":{id}}},"set":{{"status":"shipped","total":{{"$numberDecimal":"19.90"}},"carrier":"UPS"}},"unset":["promo"]}}"#),
        }],
    );
    applied.status = crate::model::Status::Applied;
    let undo = parse(&undo_text(&applied).unwrap()).unwrap();
    assert_eq!(undo.action, Action::Update);
    assert_eq!(undo.ops.len(), 1);
    assert_eq!(undo.ops[0].id.as_deref(), Some(id.as_str()));
    let mut set = undo.ops[0].set.clone();
    set.sort();
    assert_eq!(set, vec!["promo", "status", "total"]);
    assert_eq!(undo.ops[0].unset, vec!["carrier"]);
    // Applied to the document as the change left it, the undo gives back every value, but
    // `promo` comes back at the end: the view must say the order differs (R15b).
    let undone = apply(&after, &undo, 0).unwrap();
    let diff = changes(&before, &undone);
    assert_eq!(diff.len(), 1, "{diff:?}");
    assert_eq!((diff[0].path.as_str(), diff[0].state), ("", "order"));

    // Insert: the undo deletes the inserted document by its `_id`.
    let inserted = doc(&[("_id", oid(OID)), ("sku", st("A1"))]);
    let mut ins = doc_record(
        "00000000-0000-4000-8000-0000000000c2",
        Action::Insert,
        &[HandDoc { id: id.clone(), before: None, after: Some(inserted.clone()), asked: r#"{"insert":{"sku":"A1"}}"#.into() }],
    );
    ins.status = crate::model::Status::Applied;
    let undo = parse(&undo_text(&ins).unwrap()).unwrap();
    assert_eq!((undo.action, undo.ops[0].id.as_deref()), (Action::Delete, Some(id.as_str())));

    // Delete: the undo inserts the deleted document whole, `_id` included, byte for byte.
    let mut del = doc_record(
        "00000000-0000-4000-8000-0000000000c3",
        Action::Delete,
        &[HandDoc { id: id.clone(), before: Some(before.clone()), after: None, asked: format!(r#"{{"delete":{{"_id":{id}}}}}"#) }],
    );
    del.status = crate::model::Status::Applied;
    let undo = parse(&undo_text(&del).unwrap()).unwrap();
    assert_eq!(undo.action, Action::Insert);
    assert_eq!(undo.ops[0].insert.as_deref(), Some(before.as_slice()));
}
