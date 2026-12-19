// The document pane's markup (engines plan 7.10; cases MG-U-13 and MG-U-14 of
// conformance/test/mongodb/TESTCASES.md), drawn from records made by hand. Written by T3
// before the build. The structural rules are the rows pane's (detail.rs, `assert_structure`),
// restated here because that helper is private to detail.rs's tests.
//
// What these must catch: a field name or value placed in the page unescaped (a field named
// `<script>`, a value with bidirectional controls); a hidden character in a name drawn as
// nothing; a long value cut so that what a decision rests on is gone; a big or deep document
// that breaks the page; `no field` drawn as `null`; the words of the owner's design lost; a
// decision form where there must be none; and markup the page's policy would block.

use super::tests_kit::*;
use crate::detail::Mode;
use crate::model::{Action, Change, Status};

const OID: &str = "6566a1b2c3d4e5f601234567";

/// The text a browser shows: tags removed, the page's entities decoded.
fn text_of(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&#13;", "\r").replace("&amp;", "&")
}

fn has_handler(html: &str) -> bool {
    html.split(" on").skip(1).any(|rest| {
        let n = rest.chars().take_while(|c| c.is_ascii_lowercase()).count();
        n > 0 && rest[n..].starts_with("=\"")
    })
}

/// The rows pane's structural rules (detail.rs), for the document pane.
fn assert_structure(html: &str, what: &str) {
    assert_eq!(html.matches("<h1").count(), 0, "{what}: the page's one h1 is the list's");
    assert_eq!(html.matches("<h2").count(), 1, "{what}: the change's title is the pane's one h2");
    assert!(html.matches("type=\"password\"").count() <= 1, "{what}: at most one passphrase field");
    assert!(!html.to_ascii_lowercase().contains("<script"), "{what}: no script");
    assert!(!html.contains(" style=\""), "{what}: no style attribute");
    assert!(!has_handler(html), "{what}: no event handler attribute");
    assert!(!html.contains("formaction"), "{what}: no second action in a form");
    for form in html.split("<form").skip(1) {
        let form = &form[..form.find("</form>").expect("closed form")];
        assert_eq!(form.matches("<button").count(), 1, "{what}: one button in a form");
    }
    for table in html.split("<table").skip(1) {
        let open = &table[..table.find('>').unwrap()];
        assert!(open.contains("aria-label="), "{what}: a table without a name: {open}");
        let table = &table[..table.find("</table>").unwrap()];
        for th in table.split("<th").skip(1).filter(|th| th.starts_with(' ') || th.starts_with('>')) {
            assert!(th.contains("scope="), "{what}: a header without scope: <th{}", &th[..th.len().min(60)]);
        }
    }
    let mut ids = std::collections::HashSet::new();
    for part in html.split(" id=\"").skip(1) {
        let id = &part[..part.find('"').unwrap()];
        assert!(ids.insert(id.to_string()), "{what}: the id {id} twice");
    }
}

fn update() -> Change {
    let before = doc(&[
        ("_id", oid(OID)),
        ("status", st("open")),
        ("shipping", sub(doc(&[("carrier", st("dhl")), ("address", sub(doc(&[("city", st("Dublin")), ("zip", st("D02"))])))]))),
        ("qty", i32v(100)),
        ("promo", st("X1")),
        ("tags", arr(&[st("a")])),
    ]);
    let after = doc(&[
        ("_id", oid(OID)),
        ("status", st("paid")),
        ("shipping", sub(doc(&[("carrier", st("UPS")), ("address", sub(doc(&[("city", st("Dublin")), ("zip", st("D02"))])))]))),
        ("qty", st("100")),
        ("tags", arr(&[st("a")])),
        ("note", null()),
    ]);
    doc_record(
        "00000000-0000-4000-8000-000000000101",
        Action::Update,
        &[HandDoc {
            id: format!(r#"{{"$oid":"{OID}"}}"#),
            before: Some(before),
            after: Some(after),
            asked: format!(
                r#"{{"key":{{"_id":{{"$oid":"{OID}"}}}},"set":{{"status":"paid","shipping.carrier":"UPS","qty":"100","note":null}},"unset":["promo"]}}"#
            ),
        }],
    )
}

#[test]
#[ignore = "not built yet"]
fn mg_u_14_an_update_says_what_the_owners_design_says_field_by_field() {
    let html = pane(&update(), None);
    assert_structure(&html, "update");
    let text = text_of(&html);
    for said in ["Update 1 document in shop.orders", "Fields that change", "Writes only if this document is exactly as the agent read it", "Approve 1 document"]
    {
        assert!(text.contains(said), "says {said:?}");
    }
    // Each changed field: its path, its type, before and after; strings in quotes.
    for said in ["status", "shipping.carrier", "\"dhl\"", "\"UPS\"", "\"open\"", "\"paid\"", "int32", "string"] {
        assert!(text.contains(said), "shows {said:?}");
    }
    // The type change is flagged in the plan's words.
    assert!(text.contains("was int32 100, becomes string \"100\""));
    // `promo` was removed and `note` added: the absent side is the "no field" token, and the
    // field that holds null shows null.
    assert!(text.contains("no field"), "the token for a missing field");
    assert!(html.matches("no field").count() >= 2, "one for promo's after, one for note's before");
    // The parent of a path is drawn apart from its last part (dim and bright).
    assert!(html.contains(">shipping</span>"), "the parent part in its own element");
    // Unchanged values folded into one line that counts them, in a native details element
    // (so it works without the script): shipping.address.city, .zip and tags[0].
    assert!(text.contains("3 other values in this document stay as they are."), "{text}");
    assert!(html.contains("<details") && html.contains("<summary"), "a native details element");
    assert!(text.contains("Show them"));
    // Technical details: the whole documents in Canonical Extended JSON.
    let c = update();
    let docs = c.documents.as_ref().unwrap().as_array().unwrap();
    for side in ["before", "after"] {
        let bytes = crate::util::base64_std_decode(docs[0][side].as_str().unwrap()).unwrap();
        assert!(text.contains(&ejson(&read(&bytes).unwrap())), "the whole {side} document in Technical details");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_14_the_bar_names_documents_in_each_mode() {
    let c = update();
    let approve = pane(&c, Some(Mode::Approve));
    assert_structure(&approve, "approve mode");
    assert!(text_of(&approve).contains("Passphrase to write 1 document"));
    assert!(approve.contains("name=\"digest\"") && approve.contains(&c.digest), "the form carries the digest reviewed");
    let reject = pane(&c, Some(Mode::Reject));
    assert_structure(&reject, "reject mode");
    assert!(reject.contains("name=\"message\""));
    // Three documents: the count everywhere.
    let three = doc_record(
        "00000000-0000-4000-8000-000000000102",
        Action::Update,
        &(1..=3)
            .map(|i| HandDoc {
                id: format!(r#"{{"$numberInt":"{i}"}}"#),
                before: Some(doc(&[("_id", i32v(i)), ("s", st("a"))])),
                after: Some(doc(&[("_id", i32v(i)), ("s", st("b"))])),
                asked: "{}".into(),
            })
            .collect::<Vec<_>>(),
    );
    let text = text_of(&pane(&three, None));
    assert!(text.contains("Update 3 documents in shop.orders") && text.contains("Approve 3 documents"), "{text}");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_14_every_status_and_mode_keeps_the_structure_and_a_decision_form_only_where_one_belongs() {
    for status in [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown] {
        let mut c = update();
        c.status = status;
        c.status_reason = Some("This document changed after the agent proposed this.".into());
        if status != Status::Pending {
            c.history.push(crate::model::HistoryEntry { at: c.created_at.clone(), status, note: None });
        }
        for mode in [None, Some(Mode::Approve), Some(Mode::Reject)] {
            let html = pane(&c, mode);
            let what = format!("{status:?} {mode:?}");
            assert_structure(&html, &what);
            assert_eq!(html.contains("name=\"digest\""), status == Status::Pending && mode.is_some(), "{what}");
        }
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_14_an_insert_says_chopmark_made_its_objectid_and_one_with_its_own_id_does_not() {
    let made = doc(&[("_id", oid(OID)), ("sku", st("A1")), ("qty", i32v(2))]);
    let c = doc_record(
        "00000000-0000-4000-8000-000000000103",
        Action::Insert,
        &[HandDoc {
            id: format!(r#"{{"$oid":"{OID}"}}"#),
            before: None,
            after: Some(made),
            asked: r#"{"insert":{"sku":"A1","qty":{"$numberInt":"2"}}}"#.into(),
        }],
    );
    let html = pane(&c, None);
    assert_structure(&html, "insert");
    let text = text_of(&html);
    for said in ["Insert 1 document into shop.orders", "Filled in by Chopmark", "new ObjectId, made when proposed", "Approve 1 document", "\"A1\"", OID] {
        assert!(text.contains(said), "says {said:?}");
    }
    let own = doc_record(
        "00000000-0000-4000-8000-000000000104",
        Action::Insert,
        &[HandDoc {
            id: "\"A-1\"".into(),
            before: None,
            after: Some(doc(&[("_id", st("A-1")), ("sku", st("A1"))])),
            asked: r#"{"insert":{"_id":"A-1","sku":"A1"}}"#.into(),
        }],
    );
    assert!(!text_of(&pane(&own, None)).contains("new ObjectId, made when proposed"), "the agent gave this _id");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_14_a_delete_shows_the_document_whole_and_says_what_mongodb_cannot_tell() {
    let gone = doc(&[("_id", oid(OID)), ("sku", st("A1")), ("note", st("last one"))]);
    let c = doc_record(
        "00000000-0000-4000-8000-000000000105",
        Action::Delete,
        &[HandDoc { id: format!(r#"{{"$oid":"{OID}"}}"#), before: Some(gone), after: None, asked: "{}".into() }],
    );
    let html = pane(&c, None);
    assert_structure(&html, "delete");
    let text = text_of(&html);
    for said in [
        "Delete 1 document from shop.orders",
        "MongoDB keeps no record of which documents point at these, so Chopmark cannot tell whether anything still refers to them",
        "\"A1\"",
        "\"last one\"",
        "Approve 1 document",
    ] {
        assert!(text.contains(said), "says {said:?}");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_13_hostile_names_and_values_are_escaped_tokenised_and_never_cut_where_a_decision_rests() {
    let long = format!("{}END-OF-THE-5000", "x".repeat(5000 - 15));
    assert_eq!(long.chars().count(), 5000);
    let before = doc(&[("_id", oid(OID)), ("<script>alert(1)</script>", st("a")), ("bidi\u{202E}name", st("a")), ("long", st("short"))]);
    let after = doc(&[
        ("_id", oid(OID)),
        ("<script>alert(1)</script>", st("<img src=x onerror=alert(1)>")),
        ("bidi\u{202E}name", st("x\u{202E}y\u{2066}z")),
        ("long", st(&long)),
    ]);
    let c = doc_record(
        "00000000-0000-4000-8000-000000000106",
        Action::Update,
        &[HandDoc { id: format!(r#"{{"$oid":"{OID}"}}"#), before: Some(before), after: Some(after), asked: "{\"note\":\"</textarea><script>\"}".into() }],
    );
    let html = pane(&c, None);
    assert_structure(&html, "hostile");
    assert!(!html.contains("<script>alert") && !html.contains("<img"), "nothing of the document is markup");
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"), "the field's name, escaped");
    assert!(html.contains("&lt;img src=x onerror=alert(1)&gt;"), "the value, escaped");
    assert!(html.matches("data-u=\"U+202E\"").count() >= 2, "the control in the name and in the value, each a token");
    assert!(html.contains("data-u=\"U+2066\""));
    assert!(html.contains("END-OF-THE-5000"), "a long changed value is reachable whole on the page");
    // The agent's text in the record is escaped too.
    assert!(!html.contains("</textarea><script>"));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_13_three_hundred_fields_and_twenty_levels_are_all_drawn() {
    let names: Vec<String> = (0..300).map(|i| format!("f{i:03}")).collect();
    let fields = |v: &str| {
        let mut f: Vec<(&str, El)> = vec![("_id", oid(OID))];
        f.extend(names.iter().map(|n| (n.as_str(), st(v))));
        doc(&f)
    };
    let wide = doc_record(
        "00000000-0000-4000-8000-000000000107",
        Action::Update,
        &[HandDoc { id: format!(r#"{{"$oid":"{OID}"}}"#), before: Some(fields("a")), after: Some(fields("b")), asked: "{}".into() }],
    );
    let html = pane(&wide, None);
    assert_structure(&html, "300 fields");
    for n in ["f000", "f150", "f299"] {
        assert!(html.contains(n), "{n} is drawn");
    }
    // Twenty levels: the path is drawn whole.
    let deep_doc = |leaf: &str| {
        let mut d = doc(&[("x", st(leaf))]);
        for _ in 0..19 {
            d = doc(&[("a", sub(d))]);
        }
        let inner = top_field(&d, "a").unwrap();
        doc(&[("_id", oid(OID)), ("a", inner)])
    };
    let deep_change = doc_record(
        "00000000-0000-4000-8000-000000000108",
        Action::Update,
        &[HandDoc { id: format!(r#"{{"$oid":"{OID}"}}"#), before: Some(deep_doc("p")), after: Some(deep_doc("q")), asked: "{}".into() }],
    );
    let html = pane(&deep_change, None);
    assert_structure(&html, "20 levels");
    let path = format!("{}x", "a.".repeat(19));
    assert!(text_of(&html).contains(&path), "the path {path}");
}
