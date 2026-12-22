// The format-2 record (engines plan 3.1; cases MG-U-09, MG-U-10 and MG-U-30 of
// conformance/test/mongodb/TESTCASES.md). Written by T3 before the build. Part of what is
// tested here is the refactor's (step R4: `format`, `engine`, `documents`, DIGESTED, the
// store's checks); these tests hold it for a document record in particular.
//
// What these must catch: a document change whose digest does not cover its documents or its
// engine, so a record edited on disk is approved under the old digest; a record that changes
// on disk when it is merely saved again; a Postgres record whose bytes or digest move because
// documents exist; a 0.3.0 binary, or this build, that reads a record it does not understand
// as if it did; a store that counts rows where there are documents; and a record whose bytes
// are not BSON drawn anyway.

use super::tests_kit::*;
use crate::model::{Action, Change, Status, change_digest};

const ID: &str = "00000000-0000-4000-8000-0000000000f1";

fn record() -> Change {
    let id = r#"{"b":{"$numberInt":"1"},"a":{"$numberInt":"2"}}"#;
    let key = || sub(doc(&[("b", i32v(1)), ("a", i32v(2))]));
    doc_record(
        ID,
        Action::Update,
        &[
            HandDoc {
                id: id.into(),
                before: Some(doc(&[("_id", key()), ("status", st("open"))])),
                after: Some(doc(&[("_id", key()), ("status", st("paid"))])),
                asked: format!(r#"{{"key":{{"_id":{id}}},"set":{{"status":"paid"}}}}"#),
            },
            HandDoc {
                id: r#"{"$numberInt":"7"}"#.into(),
                before: Some(doc(&[("_id", i32v(7)), ("status", st("open"))])),
                after: Some(doc(&[("_id", i32v(7)), ("status", st("paid"))])),
                asked: r#"{"key":{"_id":{"$numberInt":"7"}},"set":{"status":"paid"}}"#.into(),
            },
            HandDoc {
                id: r#"{"$numberLong":"7"}"#.into(),
                before: Some(doc(&[("_id", i64v(7)), ("status", st("open"))])),
                after: Some(doc(&[("_id", i64v(7)), ("status", st("paid"))])),
                asked: r#"{"key":{"_id":{"$numberLong":"7"}},"set":{"status":"paid"}}"#.into(),
            },
        ],
    )
}

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("chopmark-unit-docs-{tag}-{}", hex(&crate::util::random_bytes::<6>())));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn documents_mut(c: &mut Change) -> &mut Vec<serde_json::Value> {
    c.documents.as_mut().and_then(serde_json::Value::as_array_mut).expect("documents")
}

#[test]
#[ignore = "not built yet"]
fn mg_u_09_the_digest_covers_the_documents_byte_for_byte_and_the_engine() {
    let c = record();
    assert_eq!(c.digest, change_digest(&c));
    let differs = |what: &str, edit: &dyn Fn(&mut Change)| {
        let mut x = record();
        edit(&mut x);
        assert_ne!(change_digest(&x), c.digest, "{what} is digested");
    };
    differs("the engine", &|x| x.engine = None);
    differs("another engine", &|x| x.engine = Some("mysql".into()));
    differs("the format", &|x| x.format = 1);
    differs("one byte of a stored before image", &|x| {
        let before = documents_mut(x)[1]["before"].as_str().unwrap().to_string();
        let mut bytes = crate::util::base64_std_decode(&before).unwrap();
        let last = bytes.len() - 2;
        bytes[last] ^= 0x01;
        documents_mut(x)[1]["before"] = serde_json::Value::String(b64(&bytes));
    });
    differs("one byte of an after image", &|x| {
        let after = documents_mut(x)[2]["after"].as_str().unwrap().to_string();
        let mut bytes = crate::util::base64_std_decode(&after).unwrap();
        bytes[8] ^= 0x01;
        documents_mut(x)[2]["after"] = serde_json::Value::String(b64(&bytes));
    });
    differs("what was asked", &|x| {
        documents_mut(x)[0]["asked"] =
            serde_json::Value::String(r#"{"key":{"_id":{"b":{"$numberInt":"1"},"a":{"$numberInt":"2"}}},"set":{"status":"pai"}}"#.into())
    });
    differs("a document's id", &|x| documents_mut(x)[1]["id"] = serde_json::Value::String(r#"{"$numberInt":"8"}"#.into()));
    differs("the order of the documents", &|x| documents_mut(x).swap(1, 2));
    differs("a document dropped", &|x| {
        documents_mut(x).pop();
    });
    differs("the collection", &|x| x.table.name = "order".into());
    differs("the replica set", &|x| x.database.system_identifier = Some("rs1".into()));
    // What happens after the review is not digested, as for rows.
    let mut later = record();
    later.status = Status::Approved;
    later.history.push(crate::model::HistoryEntry { at: later.created_at.clone(), status: Status::Approved, note: None });
    assert_eq!(change_digest(&later), c.digest);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_09_a_record_saved_loaded_and_saved_again_keeps_every_byte() {
    let dir = temp_dir("save");
    let store = crate::store::ChangeStore::new(&dir).unwrap();
    let c = record();
    store.save(&c).unwrap();
    let path = dir.join("changes").join(format!("{ID}.json"));
    let first = std::fs::read(&path).unwrap();
    let loaded = store.get(ID).unwrap().expect("found");
    assert_eq!(loaded.documents, c.documents);
    assert_eq!(change_digest(&loaded), c.digest, "the digest of the loaded record");
    store.save(&loaded).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), first, "saved again: the same bytes");
    // A status change touches only what it changes.
    let mut approved = loaded.clone();
    approved.status = Status::Approved;
    store.save(&approved).unwrap();
    let again = store.get(ID).unwrap().unwrap();
    assert_eq!(again.documents, c.documents);
    assert_eq!(change_digest(&again), c.digest);
    // The file: format 2, the engine, the documents, and none of a rows record's fields;
    // the `_id` whose fields are {b, a} kept in that order, as text.
    let json: serde_json::Value = serde_json::from_slice(&first).unwrap();
    assert_eq!(json["format"], 2);
    assert_eq!(json["engine"], "mongodb");
    for absent in ["rows", "columns", "primaryKey"] {
        assert!(json.get(absent).is_none(), "{absent} is not written in a document record");
    }
    let text = String::from_utf8(first).unwrap();
    assert!(text.contains(r#"{\"b\":{\"$numberInt\":\"1\"},\"a\":{\"$numberInt\":\"2\"}}"#), "the id keeps its field order");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_09_release_0_3_0_cannot_read_a_document_record_and_a_postgres_record_is_as_0_3_0_wrote_it() {
    // 0.3.0's Change required rows, columns and primaryKey (plan 3.1): its loader fails on a
    // document record, the safe failure.
    #[derive(serde::Deserialize)]
    #[allow(dead_code)]
    struct ReleaseThreeRequired {
        rows: Vec<serde_json::Value>,
        columns: Vec<serde_json::Value>,
        #[serde(rename = "primaryKey")]
        primary_key: Vec<String>,
    }
    let dir = temp_dir("old");
    let store = crate::store::ChangeStore::new(&dir).unwrap();
    store.save(&record()).unwrap();
    let text = std::fs::read_to_string(dir.join("changes").join(format!("{ID}.json"))).unwrap();
    assert!(serde_json::from_str::<ReleaseThreeRequired>(&text).is_err());
    let _ = std::fs::remove_dir_all(&dir);
    // A Postgres record has neither field, and its digest is over the fields 0.3.0 digested.
    let pg = crate::store::tests::sample("00000000-0000-4000-8000-0000000000f2", Status::Pending, "2026-12-18T00:00:00.000Z");
    let value = serde_json::to_value(&pg).unwrap();
    assert!(value.get("engine").is_none() && value.get("documents").is_none());
    let release_three: [&str; 17] = [
        "format",
        "id",
        "kind",
        "undoOf",
        "createdAt",
        "database",
        "table",
        "reason",
        "shape",
        "columns",
        "primaryKey",
        "action",
        "undoNote",
        "undoSummary",
        "utcTimes",
        "operations",
        "rows",
    ];
    let mut content = serde_json::Map::new();
    for name in release_three {
        if let Some(v) = value.get(name) {
            content.insert(name.into(), v.clone());
        }
    }
    assert_eq!(change_digest(&pg), crate::canonical::digest_of(&serde_json::Value::Object(content)));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_10_the_store_counts_documents_lists_a_document_change_and_refuses_records_it_cannot_read() {
    let dir = temp_dir("store");
    {
        let first = crate::store::ChangeStore::new(&dir).unwrap();
        let mut flagged = record();
        // A pending change with a new field whose name has a look-alike letter: the Inbox counts it.
        documents_mut(&mut flagged)[1]["after"] =
            serde_json::Value::String(b64(&doc(&[("_id", i32v(7)), ("status", st("open")), ("st\u{0430}tus", st("paid"))])));
        flagged.digest = change_digest(&flagged);
        first.save(&flagged).unwrap();
    }
    let good = serde_json::to_value(record()).unwrap();
    let bad = |id: &str, edit: &dyn Fn(&mut serde_json::Map<String, serde_json::Value>)| {
        let mut v = good.clone();
        let m = v.as_object_mut().unwrap();
        m.insert("id".into(), id.into());
        for k in ["rows", "columns", "primaryKey"] {
            m.remove(k);
        }
        edit(m);
        std::fs::write(dir.join("changes").join(format!("{id}.json")), serde_json::to_string_pretty(&v).unwrap()).unwrap();
    };
    let no_documents = "00000000-0000-4000-8000-0000000000f3";
    let no_engine = "00000000-0000-4000-8000-0000000000f4";
    let with_rows = "00000000-0000-4000-8000-0000000000f5";
    let format_3 = "00000000-0000-4000-8000-0000000000f6";
    bad(no_documents, &|m| {
        m.remove("documents");
    });
    bad(no_engine, &|m| {
        m.remove("engine");
    });
    bad(with_rows, &|m| {
        m.insert("rows".into(), serde_json::json!([]));
    });
    bad(format_3, &|m| {
        m.insert("format".into(), 3.into());
    });
    let store = crate::store::ChangeStore::new(&dir).unwrap();
    for (id, why) in [(no_documents, "documents"), (no_engine, "engine"), (with_rows, "rows"), (format_3, "newer version")] {
        let got = store.get(id);
        assert!(got.is_err(), "{id}: read although {why}");
        assert!(got.unwrap_err().contains(why), "{id}: the reason names {why}");
    }
    let summary = store.summary(ID).expect("the good record is listed");
    assert_eq!(summary.row_count, 3, "three documents");
    assert_eq!(summary.engine.as_deref(), Some("mongodb"));
    assert!(summary.flags.is_some_and(|f| f.flags >= 1), "the Inbox counts the document change's flags: {:?}", summary.flags);
    let (a, b, _) = store.inbox(crate::util::now_ms()).unwrap();
    let listed: Vec<String> = a.iter().chain(b.iter()).map(|s| s.id.clone()).collect();
    assert!(listed.contains(&ID.to_string()), "{listed:?}");
    for id in [no_documents, no_engine, with_rows, format_3] {
        assert!(!listed.contains(&id.to_string()), "{id} is never listed as a change to decide");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[ignore = "not built yet"]
fn mg_u_09_a_record_whose_images_are_not_bson_is_not_drawn_and_nothing_panics() {
    for (what, value) in [
        ("not base64", "!!!".to_string()),
        ("not BSON", b64(b"\x05\x00\x00\x00\x01")),
        (
            "a lying length",
            b64(&{
                let mut b = doc(&[("_id", i32v(7)), ("status", st("open"))]);
                b[0] = 0xff;
                b
            }),
        ),
    ] {
        let mut c = record();
        documents_mut(&mut c)[1]["before"] = serde_json::Value::String(value);
        let outcome = std::panic::catch_unwind(|| draws(&c));
        assert!(matches!(outcome, Ok(Err(_))), "{what}: refused, not drawn and not a panic");
    }
}

#[tokio::test]
#[ignore = "not built yet"]
async fn mg_u_30_a_mongodb_record_on_a_postgres_install_is_stale_before_anything_connects_and_still_draws() {
    // Plan 3.1, "Engine mismatch", for a document record: never applied, undone or recovered
    // on an install of another engine; still listed and drawn by any build.
    use crate::engine::{AnyEngine, ApplyOutcome, RecoveryOutcome};
    let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable&connect_timeout=5");
    let engine = AnyEngine::open(&config, &crate::config::Limits::default()).unwrap();
    let mut c = record();
    c.status = Status::Approved;
    let mut saved = false;
    let mut save = |_: crate::model::Attempt| -> Result<(), String> {
        saved = true;
        Ok(())
    };
    match engine.apply(&c, "tests", &mut save).await {
        ApplyOutcome::Stale(why, None) => {
            assert_eq!(why, "This change was reviewed on a MongoDB database; this install is set up for PostgreSQL. Nothing was written.")
        }
        _ => panic!("not stale"),
    }
    assert!(!saved);
    assert!(matches!(engine.recover(&c).await, RecoveryOutcome::Unknown(why) if why.contains("reviewed on a MongoDB database")));
    assert!(engine.undo_proposal(&c, "Undo.".into()).is_err());
    let summary = crate::store::ChangeSummary::of(&c, 0);
    assert_eq!(summary.row_count, 3);
    let _ = crate::view::change_view(&c, String::new());
}
