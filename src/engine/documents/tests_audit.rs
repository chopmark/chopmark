// The findings of audit G1 (reports/Chopmark engines refactor 2026-12-18/audit/
// G1-mongodb-core.md), each as the auditor's proof of concept turned round: the test asserts
// what must hold, and failed on the code the audit read. Written by B4 in the fix round.

use super::bson::{self, Document, Field, MAX_BSON_BYTES, Value};
use super::tests_kit::{HandDoc, doc_record};
use super::{change, ejson, view};
use crate::model::{Action, Change};

fn f(k: &str, v: Value) -> Field {
    Field::new(k, v)
}
fn s(x: &str) -> Value {
    Value::String(x.into())
}
fn enc(fields: Vec<Field>) -> Vec<u8> {
    bson::encode_fields(&fields)
}
fn rd(b: &[u8]) -> Document {
    bson::read(b, MAX_BSON_BYTES).unwrap()
}
const OID: [u8; 12] = [0x65, 0x66, 0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x01, 0x23, 0x45, 0x67];
fn id() -> Value {
    Value::ObjectId(OID)
}
fn id_text() -> String {
    ejson::value_text(&id())
}
fn record(action: Action, docs: Vec<(Value, Option<Vec<u8>>, Option<Vec<u8>>, String)>) -> Change {
    let hand: Vec<HandDoc> = docs.into_iter().map(|(i, b, a, asked)| HandDoc { id: ejson::value_text(&i), before: b, after: a, asked }).collect();
    doc_record("00000000-0000-4000-8000-00000000a301", action, &hand)
}
fn update(before: Vec<u8>, after: Vec<u8>, asked: &str) -> Change {
    record(Action::Update, vec![(id(), Some(before), Some(after), asked.to_string())])
}
/// The auditor's texts write \uXXXX as %uXXXX inside raw strings.
fn j(text: &str) -> String {
    text.replace("%u", "\\u")
}
fn proposal(ops: &str) -> change::DocProposal {
    change::parse_proposal(&j(&format!(r#"{{"collection":"shop.orders","reason":"R.","operations":[{ops}]}}"#)), 200).unwrap_or_else(|e| panic!("{}", e.0))
}
fn key() -> String {
    format!(r#""key":{{"_id":{}}}"#, id_text())
}
/// Propose, model, cross-check and record an update, as the adapter will.
fn flow(before: &[u8], set_unset: &str) -> (Change, Vec<u8>) {
    let p = proposal(&format!("{{{},{set_unset}}}", key()));
    let op = &p.operations[0];
    let after = change::apply(before, op).unwrap_or_else(|e| panic!("{e}"));
    change::confirm(before, op, &after).unwrap_or_else(|e| panic!("{e}"));
    (update(before.to_vec(), after.clone(), op.asked()), after)
}
fn kinds(c: &Change) -> Vec<(String, &'static str, &'static str)> {
    view::flags(c).into_iter().map(|x| (x.path, x.kind, x.on)).collect()
}

// ---- G1-1: every name the change touches is checked, and look-alike twins both ways --------

#[test]
fn g1_1_names_of_changed_and_removed_fields_are_flagged() {
    let hidden = "pri\u{200B}ce";
    let cyrillic = "\u{0440}rice";
    let before = enc(vec![f("_id", id()), f("price", s("10")), f(hidden, s("10")), f(cyrillic, s("10")), f("note\u{202E}", s("x"))]);
    let (rec, _) = flow(&before, r#""set":{"pri%u200bce":"0","%u0440rice":"0"},"unset":["note%u202e"]"#);
    let k = kinds(&rec);
    assert!(k.iter().any(|(p, kind, on)| p.contains("pri\u{200B}ce") && *kind == "unseen" && *on == "name"), "{k:?}");
    assert!(k.iter().any(|(p, kind, on)| p.contains("\u{0440}rice") && *kind == "mixed" && *on == "name"), "{k:?}");
    assert!(k.iter().any(|(p, kind, on)| p.contains("note\u{202E}") && *kind == "unseen" && *on == "name"), "{k:?}");
    // Each of the two changed names looks like `price`, which the document also has.
    let twins = view::flags(&rec).into_iter().filter(|x| x.kind == "lookalike" && x.on == "name").count();
    assert!(twins >= 2, "{k:?}");
    // A plain new name beside an existing look-alike one: the twin is named.
    let before = enc(vec![f("_id", id()), f(cyrillic, s("10"))]);
    let (rec, _) = flow(&before, r#""set":{"price":"0"}"#);
    let fl = view::flags(&rec);
    assert!(fl.iter().any(|x| x.kind == "lookalike" && x.path == "price" && x.sentence.contains("\u{0440}rice")), "{fl:?}");
    // Unsetting `role` beside `rоle`: the reviewer is told the document has both.
    let before = enc(vec![f("_id", id()), f("role", s("user")), f("r\u{043E}le", s("admin"))]);
    let (rec, _) = flow(&before, r#""unset":["role"]"#);
    let fl = view::flags(&rec);
    assert!(fl.iter().any(|x| x.kind == "lookalike" && x.path == "role" && x.sentence.contains("r\u{043E}le")), "{fl:?}");
}

#[test]
fn g1_1_a_name_on_the_path_to_a_change_is_checked() {
    let before = enc(vec![f("_id", id()), f("o\u{200B}", Value::Document(vec![f("x", s("1"))]))]);
    let (rec, _) = flow(&before, r#""set":{"o%u200b.x":"2"}"#);
    assert!(kinds(&rec).iter().any(|(p, kind, on)| p == "o\u{200B}" && *kind == "unseen" && *on == "name"), "{:?}", kinds(&rec));
}

// ---- G1-2: flags in time linear in the text -----------------------------------------------

fn all_unseen(limit: usize) -> String {
    crate::unicode_tables::UNSEEN
        .iter()
        .flat_map(|&(a, b)| a..=b)
        .filter_map(char::from_u32)
        .filter(|c| *c != '\0' && *c != '\t' && *c != '\n')
        .take(limit)
        .collect()
}

#[test]
fn g1_2_a_value_of_every_hidden_character_is_flagged_in_linear_time_with_a_short_sentence() {
    let text = all_unseen(usize::MAX);
    assert!(text.chars().count() > 100_000);
    let ins = enc(vec![f("_id", id()), f("v", s(&text)), f(&format!("{}{}", &text[..4000], " ".repeat(20_000)), Value::Null)]);
    let rec = record(Action::Insert, vec![(id(), None, Some(ins), "{}".into())]);
    let started = std::time::Instant::now();
    let fl = view::flags(&rec);
    // Quadratic work over 141,756 distinct characters took 44 s in debug; linear takes well
    // under a second. The bound is loose so that a loaded machine does not fail it.
    assert!(started.elapsed() < std::time::Duration::from_secs(10), "{:?}", started.elapsed());
    let unseen = fl.iter().find(|x| x.kind == "unseen" && x.on == "value").expect("flagged");
    assert!(unseen.sentence.len() < 1000 && unseen.sentence.contains("more"), "{}", &unseen.sentence[..200.min(unseen.sentence.len())]);
}

// ---- G1-4: where a new field sits is shown, and held ------------------------------------------

#[test]
fn g1_4_a_new_field_must_be_appended_and_its_place_is_in_the_lines() {
    let before = enc(vec![f("_id", id()), f("a", s("x")), f("o", Value::Document(vec![f("p", s("1"))]))]);
    let p = proposal(&format!(r#"{{{},"set":{{"n":"new","o.q":"2"}}}}"#, key()));
    let op = &p.operations[0];
    let model = change::apply(&before, op).unwrap();
    let elsewhere = enc(vec![f("_id", id()), f("n", s("new")), f("a", s("x")), f("o", Value::Document(vec![f("q", s("2")), f("p", s("1"))]))]);
    assert!(change::confirm(&before, op, &model).is_ok());
    assert!(change::confirm(&before, op, &elsewhere).is_err(), "a new field placed before an existing one is refused");
    // Two after images that both pass (new fields appended, in either order) draw differently.
    let swapped = enc(vec![f("_id", id()), f("a", s("x")), f("o", Value::Document(vec![f("p", s("1")), f("q", s("2"))])), f("m", s("m")), f("n", s("new"))]);
    let p2 = proposal(&format!(r#"{{{},"set":{{"n":"new","m":"m","o.q":"2"}}}}"#, key()));
    let swapped_back = enc(vec![f("_id", id()), f("a", s("x")), f("o", Value::Document(vec![f("p", s("1")), f("q", s("2"))])), f("n", s("new")), f("m", s("m"))]);
    assert!(change::confirm(&before, &p2.operations[0], &swapped).is_ok());
    assert!(change::confirm(&before, &p2.operations[0], &swapped_back).is_ok());
    assert_ne!(view::field_changes(&rd(&before), &rd(&swapped)), view::field_changes(&rd(&before), &rd(&swapped_back)));
    assert_ne!(view::agent_documents(&update(before.clone(), swapped, "{}")), view::agent_documents(&update(before, swapped_back, "{}")));
}

// ---- G1-5: `_id` on exact bytes; one document named once ------------------------------------

#[test]
fn g1_5_a_delete_is_confirmed_only_for_the_exact_id_bytes() {
    let stored = enc(vec![f("_id", Value::Double(1f64.to_bits())), f("x", s("a"))]);
    let del = proposal(r#"{"delete":{"_id":{"$numberInt":"1"}}}"#);
    assert!(change::confirm(&stored, &del.operations[0], &[]).is_err());
    let stored = enc(vec![f("_id", s("ABC"))]);
    let del = proposal(r#"{"delete":{"_id":"abc"}}"#);
    assert!(change::confirm(&stored, &del.operations[0], &[]).is_err());
    let same = enc(vec![f("_id", s("abc"))]);
    assert!(change::confirm(&same, &del.operations[0], &[]).is_ok());
}

#[test]
fn g1_5_ids_mongodb_treats_as_one_document_are_refused_in_one_change() {
    let text = |ops: &str| change::parse_proposal(&format!(r#"{{"collection":"shop.orders","reason":"R.","operations":[{ops}]}}"#), 200);
    for pair in [
        (r#"{"$numberInt":"1"}"#, r#"{"$numberLong":"1"}"#),
        (r#"{"$numberInt":"1"}"#, r#"{"$numberDouble":"1.0"}"#),
        (r#"{"$numberDecimal":"1"}"#, r#"{"$numberDecimal":"1.0"}"#),
        (r#"{"$numberDouble":"0.0"}"#, r#"{"$numberDouble":"-0.0"}"#),
        (r#"{"$numberDouble":"0.0"}"#, r#"{"$numberDecimal":"-0"}"#),
        (r#"{"a":{"$numberInt":"1"}}"#, r#"{"a":{"$numberDouble":"1.0"}}"#),
    ] {
        let e = text(&format!(r#"{{"delete":{{"_id":{}}}}},{{"delete":{{"_id":{}}}}}"#, pair.0, pair.1)).unwrap_err().0;
        assert!(e.contains("same document"), "{pair:?}: {e}");
    }
    assert!(text(r#"{"delete":{"_id":{"$numberInt":"1"}}},{"delete":{"_id":{"$numberInt":"2"}}},{"delete":{"_id":"1"}}"#).is_ok());
}

// ---- G1-6: undo writes back exactly the bytes of the record, or says it cannot ------------

#[test]
fn g1_6_undo_refuses_rather_than_restore_other_bytes() {
    let bad = Value::Decimal128(((6176u128 << 113) | 10u128.pow(34)).to_le_bytes());
    let before = enc(vec![f("_id", Value::Int32(1)), f("o", Value::Document(vec![f("d", bad.clone()), f("x", s("a"))]))]);
    let p = proposal(r#"{"key":{"_id":{"$numberInt":"1"}},"set":{"o.x":"b"}}"#);
    let after = change::apply(&before, &p.operations[0]).unwrap();
    let mut rec = record(Action::Update, vec![(Value::Int32(1), Some(before.clone()), Some(after), p.operations[0].asked().into())]);
    rec.status = crate::model::Status::Applied;
    assert!(change::undo_arguments(&rec).unwrap_err().0.contains("exactly"));
    let gone = enc(vec![f("_id", Value::Int32(2)), f("d", bad)]);
    let mut del = record(Action::Delete, vec![(Value::Int32(2), Some(gone), None, "{}".into())]);
    del.status = crate::model::Status::Applied;
    assert!(change::undo_arguments(&del).unwrap_err().0.contains("exactly"));
}

// ---- G1-7, G1-9, G1-11: paths and order lines that read one way only -----------------------

#[test]
fn g1_7_a_field_named_like_a_list_item_draws_differently_from_the_item() {
    let before = enc(vec![f("_id", id()), f("x", Value::Array(vec![s("a")])), f("x[0]", s("a"))]);
    let (r1, _) = flow(&before, r#""set":{"x[0]":"b"}"#);
    let (r2, _) = flow(&before, r#""set":{"x":["b"]}"#);
    let p1 = view::document_view(&r1).unwrap().documents[0].changes[0].path.clone();
    let p2 = view::document_view(&r2).unwrap().documents[0].changes[0].path.clone();
    assert_ne!(p1, p2);
    assert_eq!(p2, "x[0]");
}

#[test]
fn g1_9_an_order_line_always_reads_differently_before_and_after() {
    let b = enc(vec![f("_id", id()), f("a", s("1")), f("a, a", s("2"))]);
    let a = enc(vec![f("_id", id()), f("a, a", s("2")), f("a", s("1"))]);
    let lines = view::field_changes(&rd(&b), &rd(&a));
    assert_eq!(lines[0].state, view::State::Order);
    assert_ne!(lines[0].before, lines[0].after, "{:?}", lines[0]);
    // Identifying values of one drawing but different types.
    let item = |v: Value| Value::Document(vec![f("_id", v)]);
    let b = enc(vec![f("_id", id()), f("l", Value::Array(vec![item(Value::Int32(1)), item(Value::Int64(1))]))]);
    let a = enc(vec![f("_id", id()), f("l", Value::Array(vec![item(Value::Int64(1)), item(Value::Int32(1))]))]);
    let lines = view::field_changes(&rd(&b), &rd(&a));
    assert_eq!(lines.len(), 1);
    assert_ne!(lines[0].before, lines[0].after, "{:?}", lines[0]);
}

#[test]
fn g1_11_list_lines_name_items_by_their_place_after() {
    let item = |i: i32, q: i32| Value::Document(vec![f("_id", Value::Int32(i)), f("q", Value::Int32(q))]);
    let b = rd(&enc(vec![f("_id", id()), f("l", Value::Array(vec![item(1, 1)]))]));
    let a = rd(&enc(vec![f("_id", id()), f("l", Value::Array(vec![item(2, 0), item(1, 5)]))]));
    let lines: Vec<(String, &str)> = view::field_changes(&b, &a).into_iter().map(|l| (l.path, l.state.word())).collect();
    assert!(lines.contains(&("l[1].q".to_string(), "changed")) && lines.contains(&("l[0]".to_string(), "added")), "{lines:?}");
}

// ---- G1-8, G1-10: look-alike letters ----------------------------------------------------------

#[test]
fn g1_8_the_letters_icu_lists_are_look_alikes() {
    let before = enc(vec![f("_id", id()), f("row", s("1")), f("score", s("1"))]);
    let (rec, _) = flow(&before, r#""set":{"%u0433%u03c3%u0461":"2"}"#);
    assert!(view::flags(&rec).iter().any(|x| x.kind == "lookalike" && x.sentence.contains("row")), "{:?}", view::flags(&rec));
    let (rec, _) = flow(&before, r#""set":{"%u0455%u0441%u043e%u0433%u0435":"2"}"#);
    assert!(view::flags(&rec).iter().any(|x| x.kind == "lookalike" && x.sentence.contains("already has score")), "{:?}", view::flags(&rec));
}

#[test]
fn g1_10_a_value_rewritten_to_a_form_that_looks_the_same_is_flagged() {
    let before = enc(vec![f("_id", id()), f("name", s("Jos\u{e9}")), f("code", s("ope")), f("mail", s("a@example.com"))]);
    let (rec, _) = flow(&before, r#""set":{"name":"Jose%u0301","code":"%u043e%u0440%u0435","mail":"a@%uff45xample.com"}"#);
    let k = kinds(&rec);
    for path in ["name", "code", "mail"] {
        assert!(k.iter().any(|(p, kind, on)| p == path && *kind == "lookalike" && *on == "value"), "{path}: {k:?}");
    }
}

// ---- notes ----------------------------------------------------------------------------------

#[test]
fn g1_13_a_record_of_a_document_chopmark_does_not_change_does_not_draw() {
    let d = enc(vec![f("_id", Value::Int32(1)), f("o", Value::Document(vec![f("$numberInt", s("5"))]))]);
    let r = record(Action::Delete, vec![(Value::Int32(1), Some(d), None, "{}".into())]);
    assert!(view::document_view(&r).is_err());
}

#[test]
fn g1_15_a_table_only_when_every_cell_is_the_same_kind_of_change() {
    let i = |n: i32| Value::Int32(n);
    let docs = vec![
        (i(1), Some(enc(vec![f("_id", i(1)), f("x", s("a"))])), Some(enc(vec![f("_id", i(1)), f("x", s("b"))])), "{}".to_string()),
        (i(2), Some(enc(vec![f("_id", i(2)), f("x", s("a"))])), Some(enc(vec![f("_id", i(2))])), "{}".to_string()),
        (i(4), Some(enc(vec![f("_id", i(4)), f("x", Value::Int32(2))])), Some(enc(vec![f("_id", i(4)), f("x", Value::Int64(2))])), "{}".to_string()),
    ];
    assert_eq!(view::document_view(&record(Action::Update, docs)).unwrap().layout(), "cards");
}

#[test]
fn g1_16_a_type_change_in_a_list_of_new_length_is_flagged() {
    let before = enc(vec![f("_id", id()), f("l", Value::Array(vec![Value::Int32(1)]))]);
    let (rec, _) = flow(&before, r#""set":{"l":[{"$numberLong":"1"},"x"]}"#);
    assert!(view::flags(&rec).iter().any(|x| x.kind == "type" && x.path == "l[0]"), "{:?}", view::flags(&rec));
}

#[test]
fn g1_18_a_field_of_the_deepest_document_can_be_named() {
    let path = vec!["a"; bson::MAX_DEPTH].join(".");
    assert!(proposal(&format!(r#"{{{},"set":{{"{path}":"x"}}}}"#, key())).operations.len() == 1);
}

// ---- G1-3: a budget per change, refused with a sentence, the work bounded by it -----------

/// A wide document, as the auditor's: 4 MiB of small fields "fNNNNNN": int32.
fn wide(id: i32) -> Vec<u8> {
    // Each field is 1 + 7 + 1 + 4 = 13 bytes: about 322,000 fit in 4 MiB.
    let n = ((4 << 20) - 64) / 13;
    let fields: Vec<Field> = std::iter::once(f("_id", Value::Int32(id))).chain((0..n).map(|i| f(&format!("f{i:06}"), Value::Int32(0)))).collect();
    bson::encode_fields(&fields)
}

#[test]
fn g1_3_a_change_over_the_review_budget_is_refused_before_any_document_is_parsed() {
    let w = wide(1);
    // Counting stops at the budget: the work is bounded by it, not by the document.
    let e = bson::count_values(&w, MAX_BSON_BYTES, view::MAX_CHANGE_VALUES).unwrap_err();
    assert!(e.what().starts_with("more than 100000 values"), "{e}");
    assert_eq!(bson::count_values(&w, MAX_BSON_BYTES, usize::MAX).unwrap() > view::MAX_CHANGE_VALUES, true);
    // One wide document changed in one field: over the values budget.
    let mut after = rd(&w).fields().to_vec();
    after[1].value = Value::Int32(1);
    let rec = record(Action::Update, vec![(Value::Int32(1), Some(w.clone()), Some(bson::encode_fields(&after)), "{}".into())]);
    let e = view::document_view(&rec).unwrap_err();
    assert!(e.contains("more than the 100000 values Chopmark draws for one review"), "{e}");
    assert!(view::flags(&rec).is_empty() && view::agent_documents(&rec)[0]["error"].as_str().unwrap().contains("Split it"));
    // Five wide documents: over the bytes budget, refused before any is read.
    let docs: Vec<_> = (1..=5).map(|i| (Value::Int32(i), None, Some(wide(i)), "{}".to_string())).collect();
    let e = view::document_view(&record(Action::Insert, docs)).unwrap_err();
    assert!(e.contains("more than the 16777216 Chopmark reviews in one change"), "{e}");
    // Within the budget, a change draws.
    let small: Vec<Field> = (0..1000).map(|i| f(&format!("k{i}"), Value::Int32(i))).chain([f("_id", Value::Int32(9))]).collect();
    assert!(view::check_budget([bson::encode_fields(&small).as_slice()]).is_ok());
}

// ---- G1-5, G1-17: the exact _id ---------------------------------------------------------------

#[test]
fn g1_5_check_id_holds_every_image_to_the_asked_id_bytes() {
    let p = proposal(r#"{"key":{"_id":{"$numberInt":"1"}},"set":{"x":"b"}}"#);
    let op = &p.operations[0];
    assert!(change::check_id(1, op, &enc(vec![f("_id", Value::Int32(1))])).is_ok());
    let e = change::check_id(1, op, &enc(vec![f("_id", Value::Int64(1))])).unwrap_err().0;
    assert!(e.contains("no document with that exact _id"), "{e}");
}

#[test]
fn g1_17_an_insert_is_held_to_the_object_id_chopmark_made() {
    let p = proposal(r#"{"insert":{"sku":"A"}}"#);
    let made = p.operations[0].with_made_id([7; 12]);
    assert_eq!(made.id_text().as_deref(), Some(r#"{"$oid":"070707070707070707070707"}"#));
    let ours = change::with_new_id(p.operations[0].insert_bytes().unwrap(), [7; 12]);
    let other = change::with_new_id(p.operations[0].insert_bytes().unwrap(), [8; 12]);
    assert!(change::confirm(&[], &made, &ours).is_ok());
    assert!(change::confirm(&[], &made, &other).is_err());
}

// ---- G1-19: the deepest document, on a small stack ------------------------------------------

#[test]
fn g1_19_the_deepest_document_runs_through_every_step_on_a_1_mib_stack() {
    std::thread::Builder::new()
        .stack_size(1024 * 1024)
        .spawn(|| {
            let deep = format!("{}\"x\"{}", "{\"a\": ".repeat(99), "}".repeat(99));
            let ins = change::parse_proposal(&format!(r#"{{"collection":"shop.orders","reason":"R.","operations":[{{"insert":{deep}}}]}}"#), 200).unwrap();
            let doc = change::with_new_id(ins.operations[0].insert_bytes().unwrap(), OID);
            let d = rd(&doc);
            assert!(d.changeable().is_ok());
            let _ = ejson::canonical(&d);
            let path = vec!["a"; 99].join(".");
            let (rec, after) = flow(&doc, &format!(r#""set":{{"{path}":"y"}}"#));
            let _ = view::flags(&rec);
            let _ = view::agent_documents(&rec);
            assert_eq!(view::document_view(&rec).unwrap().documents[0].changes.len(), 1);
            let mut applied = update(doc.clone(), after, "{}");
            applied.status = crate::model::Status::Applied;
            assert!(change::undo_arguments(&applied).is_ok());
        })
        .unwrap()
        .join()
        .unwrap();
}
