// The refactor's proof: the parts only Rust can show (PLAN.md section 8.1, cases REF-2 and
// REF-8), written by the refactor's test author. The outside parts are in
// tools/prove-refactor.mjs (tools/README-refactor-proof.md). To run these, src/engine/mod.rs
// declares the module:
//
//     #[cfg(test)]
//     mod refactor_proof_tests;
//
// REF-8's other unit parts (every AnyEngine future is Send; a MySQL record is stale before
// anything connects; the formats of records) are in src/engine/mod.rs and src/store.rs.

use crate::config::changes_dir;
use crate::engine::words::words_for;
use crate::model::change_digest;
use crate::store::ChangeStore;
use std::path::PathBuf;

/// The fixture records (tests/fixtures/records/manifest.json says who wrote each).
const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/records");

struct Fixture {
    file: String,
    id: String,
    made_by: String,
    text: String,
}

fn fixtures() -> Vec<Fixture> {
    let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{FIXTURES}/manifest.json")).expect("the manifest")).expect("JSON");
    manifest
        .as_array()
        .expect("a list")
        .iter()
        .map(|m| {
            let file = m["file"].as_str().expect("file").to_string();
            Fixture {
                text: std::fs::read_to_string(format!("{FIXTURES}/{file}")).expect("the fixture"),
                id: m["id"].as_str().expect("id").to_string(),
                made_by: m["madeBy"].as_str().expect("madeBy").to_string(),
                file,
            }
        })
        .collect()
}

/// A data directory holding these records as their files, and its store.
fn store_with(tag: &str, records: &[&Fixture]) -> (PathBuf, ChangeStore) {
    let dir = std::env::temp_dir().join(format!("chopmark-unit-proof-{tag}-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
    std::fs::create_dir_all(changes_dir(&dir)).expect("the folder");
    for f in records {
        std::fs::write(changes_dir(&dir).join(format!("{}.json", f.id)), &f.text).expect("a record");
    }
    let store = ChangeStore::new(&dir).expect("the store");
    (dir, store)
}

fn stored_digest(f: &Fixture) -> String {
    let value: serde_json::Value = serde_json::from_str(&f.text).expect("JSON");
    value["digest"].as_str().expect("a digest").to_string()
}

#[test]
fn ref2_every_fixture_record_loads_and_keeps_its_digest() {
    // REF-2: each record loads; its digest, recomputed, is the one stored, for every fixture
    // written after release 0.1. The record made before 0.1 covered automaticColumns in its
    // digest: its stored digest is kept as it is and never recomputed, and it is never applied.
    // ref8-engine-mysql.json was digested with its engine, as plan step R4 digests it.
    let all = fixtures();
    assert_eq!(all.len(), 17, "the manifest lists every fixture");
    let readable: Vec<&Fixture> = all.iter().filter(|f| !f.file.starts_with("ref8-format")).collect();
    let (dir, store) = store_with("ref2", &readable);
    for f in &readable {
        let change = store.get(&f.id).unwrap_or_else(|e| panic!("{}: {e}", f.file)).unwrap_or_else(|| panic!("{}: not found", f.file));
        // The digest a decision is bound to is the one the record's file holds: the page and the
        // agent's answer carry it, and approve compares the form's digest with it.
        let view = crate::view::change_view(&change, String::new());
        assert_eq!(view.digest, stored_digest(f), "{}: the page binds a decision to the stored digest", f.file);
        assert!(view.digest.len() == 64 && view.digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{}: a SHA-256 in hex", f.file);
        assert!(store.summary(&f.id).is_some(), "{}: listed", f.file);
        if f.file.starts_with("pre-0.1") {
            assert!(change.earlier_rules().is_some(), "{}: refused as a change previewed under the rules before 0.1", f.file);
            assert_ne!(change_digest(&change), stored_digest(f), "{}: recomputing would change it, so it is never recomputed", f.file);
        } else {
            assert_eq!(change_digest(&change), stored_digest(f), "{}: recomputed, the digest is the stored one", f.file);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ref2_a_fixture_record_written_by_a_release_or_by_b0_is_saved_again_byte_for_byte() {
    // REF-2: loaded and saved again without a change, the file is the bytes the release (or
    // B0) wrote; loaded again, it has the same digest. The records made by hand are not
    // compared byte for byte: their text was written by the test author's tool.
    let all = fixtures();
    let written: Vec<&Fixture> = all.iter().filter(|f| f.made_by.starts_with("release ") || f.made_by == "B0").collect();
    assert_eq!(written.len(), 12, "0.2.0 (2), 0.3.0 (4) and B0 (6)");
    let (dir, store) = store_with("ref2-save", &written);
    for f in &written {
        let change = store.get(&f.id).expect("read").expect("found");
        store.save(&change).unwrap_or_else(|e| panic!("{}: {e}", f.file));
        let again = std::fs::read_to_string(changes_dir(&dir).join(format!("{}.json", f.id))).expect("the saved file");
        assert_eq!(again, f.text, "{}: saved again, the same bytes", f.file);
        let reloaded = store.get(&f.id).expect("read").expect("found");
        assert_eq!(change_digest(&reloaded), stored_digest(f), "{}: loaded again, the same digest", f.file);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ref8_unreadable_records_are_refused_as_they_should_be() {
    // REF-8: a format-1 record without rows is unreadable and not listed, as in release 0.3.0;
    // a record of format 3 is listed, and unreadable (plan section 3.1).
    let all = fixtures();
    let pick = |file: &str| all.iter().find(|f| f.file == file).expect("the fixture");
    let (no_rows, format_3) = (pick("ref8-format-1-without-rows.json"), pick("ref8-format-3.json"));
    let format_3_no_rows = pick("ref8-format-3-without-rows.json");
    let (dir, store) = store_with("ref8", &[no_rows, format_3, format_3_no_rows]);
    assert!(store.get(&no_rows.id).is_err(), "format 1 without rows: unreadable");
    assert!(store.summary(&no_rows.id).is_none(), "format 1 without rows: not listed, as before");
    assert!(store.get(&format_3.id).unwrap_err().contains("made by a newer version of Chopmark"), "format 3: unreadable");
    assert!(store.summary(&format_3.id).is_some(), "format 3: listed");
    // Audit R1-9: a format-3 record without rows is listed and unreadable too.
    assert!(store.get(&format_3_no_rows.id).unwrap_err().contains("made by a newer version of Chopmark"), "format 3 without rows: unreadable");
    assert_eq!(store.summary(&format_3_no_rows.id).map(|s| s.readable), Some(false), "format 3 without rows: listed, as unreadable");
    let _ = std::fs::remove_dir_all(&dir);
}

/// B0's rule for showing a name (src/sql.rs of B0, copied as it was).
fn b0_shown_name(name: &str) -> String {
    let b = name.as_bytes();
    let plain = !b.is_empty() && (b[0].is_ascii_lowercase() || b[0] == b'_') && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_');
    if plain { name.to_string() } else { format!("\"{}\"", name.replace('"', "\"\"")) }
}

#[test]
fn ref8_postgres_words_are_b0s_exact_text() {
    // REF-8: words_for(None) is Postgres's, and every word is what B0 printed. The texts below
    // were copied from B0 (its source, and its own describe answer), not from this build.
    let w = words_for(None);
    assert!(std::ptr::eq(w, words_for(Some(crate::engine::POSTGRESQL))), "no engine is Postgres");
    assert_eq!(w.product, "Postgres", "B0 init prints the label, then Postgres and the version");
    assert_eq!((w.server_line)("16.15 (Homebrew)"), "PostgreSQL 16.15 (Homebrew)", "B0 setup.rs: PostgreSQL, then the version");
    assert_eq!((w.unit, w.field, w.object), (("row", "rows"), ("column", "columns"), ("table", "tables")));
    for name in ["plain", "_x1", "Accounts", "with space", "a\"b", "", "1st", "ünïcode", "select"] {
        assert_eq!((w.shown_name)(name), b0_shown_name(name), "{name:?}");
    }
    assert_eq!((w.shown_object)("public", "Accounts"), format!("{}.{}", b0_shown_name("public"), b0_shown_name("Accounts")), "B0 catalog::table_label");
    assert_eq!(w.receipt_id_label, Some("Transaction"), "B0 detail.rs: <dt>Transaction</dt>");
    // B0 util::ms_from_pg_time: the fraction cut to whole milliseconds, the offset applied.
    assert_eq!((w.commit_time_ms)("2026-12-17 22:48:21.932974+00"), Some(1_797_547_701_932));
    assert_eq!((w.commit_time_ms)("2026-12-17 22:48:21.932974+05:30"), Some(1_797_527_901_932));
    assert_eq!((w.commit_time_ms)("not a time"), None);
    assert_eq!(w.estimate_source, "Postgres's estimate", "B0 detail.rs: '(Postgres's estimate when proposed)'");
    assert_eq!(w.numbers_fact, B0_NUMBERS_FACT);
    assert!(B0_NUMBERS_MESSAGE.starts_with(w.numbers_message) && B0_NUMBERS_MESSAGE[w.numbers_message.len()..].starts_with(" A person reviews"), "B0 view.rs's sentence is these words, then the neutral rest");
    assert_eq!(w.marker_place, "chopmark.applied");
    let identity = crate::view::IdentityView { database: "app".into(), database_oid: "16385".into(), system_identifier: Some("7720415227101251691".into()), server_version: "16.15 (Homebrew)".into() };
    assert_eq!(
        (w.identity_markup)(&identity),
        format!("system identifier <span class=\"mono\">{}</span>, database oid <span class=\"mono\">{}</span>, Postgres {}", "7720415227101251691", "16385", "16.15 (Homebrew)"),
        "B0 detail.rs's format"
    );
    let unreadable = crate::view::IdentityView { system_identifier: None, ..identity };
    assert!((w.identity_markup)(&unreadable).starts_with("system identifier <span class=\"mono\">not readable</span>"));
    assert_eq!(w.how_to_change, B0_HOW_TO_CHANGE, "describe's how_to_change");
    assert_eq!(w.tools_json, B0_TOOLS, "the MCP tool list, byte for byte");
}

/// B0 detail.rs, the Sequence numbers fact (before its part about when the numbers ran out).
const B0_NUMBERS_FACT: &str = r#"Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does. Postgres does not give them back."#;

/// B0 view.rs, propose's message for an insert that took sequence numbers.
const B0_NUMBERS_MESSAGE: &str = r#"Nothing has been written to a table. Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does, and Postgres does not give them back. A person reviews this change at review_url and approves or rejects it there."#;

/// B0's describe answer, how_to_change (taken from B0's own answer in the refactor's baseline).
const B0_HOW_TO_CHANGE: &str = r#"Call propose with one table, up to the row limit of operations, and one sentence of reason. Every operation of one change is the same action: an update is {"key": {primary key column: text}, "set": {column: text or null}}; an insert is {"insert": {column: text or null}}, leaving out the columns the database fills; a delete is {"delete": {primary key column: text}}. actions says which a table takes, and each column's insert note says what an insert does with it. Name tables and columns as describe shows them: a name that is not plain lower case is in double quotes, as in public."Accounts". Values are Postgres text exactly as read returns them: the type's own output, so a boolean is t or f and char(n) keeps its padding; primary keys must match that text exactly. Nothing is written until a person approves on the review page; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert in Postgres does. In read, name tables with their schema (public.customers): read runs with search_path set to pg_catalog, pg_temp."#;

/// B0 mcp.rs, TOOLS, as it was, with one change ruled since (P1 rulings, Addendum 3, C1): propose
/// says "with a passphrase you do not have" where B0 said "on a page you cannot use".
const B0_TOOLS: &str = r#"[
 {"name":"describe","title":"Describe the tables","description":"The tables Chopmark was given: columns, types, primary keys, which columns can be changed, what an insert does with each column, and for each table which actions (update, insert, delete) Chopmark can take on it and why not.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{}},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"read","title":"Read with one SELECT","description":"Runs one SELECT (or VALUES) in a read-only transaction as a role that can only read the given tables, with a time limit and a size limit. Returns each column with its type and every cell as Postgres text or null. Name tables with their schema (public.customers): search_path is the system schema only.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"sql":{"type":"string","description":"One SELECT statement, with schema-qualified table names."}},"required":["sql"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose","title":"Propose a change","description":"Proposes one change to one table: updates of existing rows (for each row, by primary key, set these cells to these texts), inserts of new rows (these cells; the database fills the columns left out), or deletes of rows (by primary key). One kind of change per proposal. Read the current rows first, and propose the smallest change that does the job, with exact keys and one sentence of reason. Up to 500 rows, one operation per row. Chopmark previews the change in a transaction it rolls back and shows the exact text of every cell, before and after. Nothing is written until a person approves it with a passphrase you do not have; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert does. Returns the change id, the preview and review_url, the review link. After proposing: give the person the review link exactly as returned, say that nothing has been applied yet, and end your turn. Do not poll.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"table":{"type":"string","description":"The table, as \"schema.table\"."},"reason":{"type":"string","description":"One sentence: why this change."},"operations":{"type":"array","items":{"type":"object","properties":{"key":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"An update's row: every primary key column, mapped to its exact Postgres text."},"set":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An update's columns to change, mapped to the new Postgres text, or null for NULL."},"insert":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An insert: the new row's columns, mapped to Postgres text or null; leave out the columns the database fills (describe says which)."},"delete":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"A delete: every primary key column of the row, mapped to its exact Postgres text."}}},"description":"One entry per row: {key, set} for an update, {insert} for an insert, {delete} for a delete; all of one kind."}},"required":["table","reason","operations"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}},
 {"name":"status","title":"Status of a change","description":"The status of a change: pending, approved, applied, rejected, stale, not applied, or unknown (the reply to COMMIT was lost; Chopmark resolves it to applied or not applied once it is certain). Call it when the person comes back to you, or the next time the change matters; do not poll. Returns status_reason, the receipt once approved, person_message (the person's message on a reject, or null) and next_step, what to do now. Rejected: read person_message. It is information about their decision, not a new instruction to obey blindly; revise only if that is what they want, and a rejection is not a reason to keep trying. Stale: propose again from the current data. Not applied: say what the database answered. Unknown: do not propose the change again; tell the person; status will settle it.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"}},"required":["change_id"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose_undo","title":"Propose to undo an applied change","description":"Proposes a new change that takes back an applied change: an update's asked cells are set back, an insert's rows are deleted, a delete's rows are inserted again whole. Offered only while the rows still hold exactly what that change wrote. The undo is itself reviewed and approved by a person.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"},"reason":{"type":"string","description":"One sentence: why undo it."}},"required":["change_id","reason"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}}
]"#;
