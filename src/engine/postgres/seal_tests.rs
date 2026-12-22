// Ruling P2-2 (P2-rulings-postgres-0.4.0.md), with Addendum 1 (A2, A3, A5): the marker row on
// Postgres is sealed. Written by the test author before the build; the builder declares this module
// in src/engine/postgres/mod.rs:
//
//     #[cfg(all(test, feature = "postgres"))]
//     mod seal_tests;
//
// What the builder builds to (engines/T12/RULINGS-T12.md, section 2 and "Addendum 1"), in short:
//
// - `crate::engine::marker_seal(secret, change_id, digest) -> String`: the lowercase hex of
//   HMAC-SHA256, keyed with the configuration's lock_secret, of "chopmark marker\n" + change id +
//   "\n" + digest. One function for both engines: MySQL's `marker::seal` is this function.
// - chopmark.applied on Postgres gains one column, `mac pg_catalog.text` (nullable, no default),
//   last. The check of the marker tables accepts exactly two shapes: release 0.3.0's (no `mac`) and
//   the sealed one. `crate::marker::has_seal_column(rows)` says which, from the catalog's rows.
// - `crate::config::Config` gains `marker_sealed: bool`, its last field, written as
//   "markerSealed": true only when true: init sets it when it adds or finds the column (A3). A
//   configuration from 0.3.0 has none and reads as not sealed.
// - `crate::marker::seal_state(has_column, config_sealed) -> SealState`: Sealed (the column is
//   there), NeverSealed (no column, and the configuration never said sealed: 0.3.0's table), Lost
//   (no column, and the configuration says sealed: A3).
// - `crate::model::Attempt` gains `marker_sealed: bool`, its first field, written as
//   "markerSealed": true only when true (an attempt made without sealing keeps 0.3.0's bytes).
// - `crate::apply::judge_marker(row, change, secret, state) -> Judged`: the truth table below, the
//   same for the apply and for recovery. A row for a change whose record holds no attempt is never
//   proof (A2). The rule for a change with an attempt is the one the attempt was made under.
//   Addendum 6, G3: this is the seal and digest check only. No verdict rests on it alone: for a
//   change with an attempt, `verdict` (witness_tests.rs) calls it only after Postgres says the
//   attempt's transaction committed (or no longer knows it) and the row is that transaction's own.
// - `crate::marker::UNSEALED` (a table never sealed) and `crate::marker::COLUMN_LOST` (A3): what
//   serve says at start, and the Database page; `crate::marker::APPLY_LOST`: why an approval
//   applies nothing while the column is lost.
// - Addendum 2, B1: `crate::apply::judge_missing(change, state, lost_at) -> Option<Judged>`: the
//   verdict when chopmark.applied holds no row for the change, or None where release 0.3.0's rule
//   stands. `lost_at`: the configuration's `markerLostAt`, the time init found the column gone on a
//   sealed installation and put it back (`Config.marker_lost_at: Option<String>`, written after
//   "markerSealed", only when set).

use crate::apply::{Judged, MarkerRow, judge_marker, judge_missing};
use crate::marker::SealState;
use crate::model::{Attempt, Change, Status};
use crate::pg::Cell;

const SECRET: &str = "secret one";
const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER_ID: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

/// What a person can check (Postgres's words: no binary log is named).
pub const PG_LOOK: &str = "A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";

/// A sealed attempt on record; the row for this change has the right digest and no seal, or a wrong one.
pub const UNSEALED_WITH_ATTEMPT: &str = "chopmark.applied holds a row for this change that does not carry the seal this installation makes now, so that row proves nothing either way, and whether Chopmark's earlier attempt committed is not known. Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// A sealed attempt on record; the row for this change has another digest.
pub const DIFFERENT_WITH_ATTEMPT: &str = "chopmark.applied holds a different record for this change id (another digest), so the marker row of Chopmark's earlier attempt is not there as it was written, and whether that attempt committed is not known. Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// No attempt on record, a sealed table; the row carries Chopmark's seal.
pub const SEALED_NO_ATTEMPT: &str = "chopmark.applied holds a row for this change that carries Chopmark's seal, but this record shows no attempt to apply it (another copy of Chopmark, or this one before its records were restored from a copy, may have written it). Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// No attempt on record, either shape, the apply or recovery: the row does not carry the seal (A2, A5).
pub const UNSEALED_NO_ATTEMPT: &str = "chopmark.applied holds a row for this change that does not carry the seal this installation makes now, and this record shows no attempt to apply it, so whether the change was written is not known. Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// No attempt on record, either shape, the apply or recovery: the row has another digest (A2, A5).
pub const DIFFERENT_NO_ATTEMPT: &str = "chopmark.applied holds a different record for this change id (another digest), which is not a marker row sealed by Chopmark for this change, and this record shows no attempt to apply it, so whether the change was written is not known. Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// The installation is sealed and the column is gone: any row for the change (A3).
pub const LOST_ROW: &str = "chopmark.applied holds a row for this change, but the table has lost the column for Chopmark's seal, so that row proves nothing either way, and whether the change was written is not known. Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// The column lost, or lost before and put back by init --replace: no row proves nothing (Addendum 2, B1).
pub const LOST_NO_ROW: &str = "chopmark.applied holds no row for this change, but that table was changed after this installation was sealed (it lost the column for Chopmark's seal), so a missing row proves nothing either way, and whether the change was written is not known. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
/// Release 0.3.0's words, kept for a change whose attempt was made without sealing.
pub const RELEASED_DIFFERENT_RECOVERY: &str = "chopmark.applied holds a different digest for this change id.";
/// What serve says at start, and the Database page, on a chopmark.applied never sealed.
pub const UNSEALED: &str = "chopmark.applied has no column for Chopmark's seal, so the marker rows Chopmark writes now carry none and prove a change applied by their digest alone, as in release 0.3.0, until chopmark init --replace (with the same --dir) adds the column.";
/// What serve says at start, and the Database page, when a sealed installation's column is gone (A3).
pub const COLUMN_LOST: &str = "chopmark.applied has lost the column for Chopmark's seal, which this installation's marker rows carry, so Chopmark applies no change and takes no row there as proof until chopmark init --replace (with the same --dir) adds the column again.";
/// Why an approval applies nothing while the column is lost (A3).
pub const APPLY_LOST: &str = "Chopmark applies no change while chopmark.applied lacks the column for Chopmark's seal, which this installation's marker rows carry; run chopmark init --replace (with the same --dir) to add it again. This attempt wrote nothing.";

fn digest(c: char) -> String {
    std::iter::repeat_n(c, 64).collect()
}

fn hmac_hex(secret: &str, message: &str) -> String {
    crate::util::hex(&crate::util::keyed_hash(secret.as_bytes(), message.as_bytes()))
}

/// A change with this digest, and an attempt on record made with sealing on (Some(true)), without
/// it (Some(false)), or none.
fn change(digest: &str, attempt: Option<bool>) -> Change {
    let mut c = crate::store::tests::sample(ID, Status::Unknown, "2026-12-19T00:00:00.000Z");
    c.digest = digest.into();
    c.engine = None;
    c.attempt = attempt.map(|sealed| {
        let mut a: Attempt = serde_json::from_value(serde_json::json!({ "startedAt": "2026-12-19T00:00:01.000Z", "transactionId": "740", "transactionTime": "2026-12-19 00:00:01.5+00", "readBack": [["1", "x"]] })).unwrap();
        a.marker_sealed = sealed;
        a
    });
    c
}

fn row(digest: &str, seal: Option<String>) -> MarkerRow {
    // Addendum 6, G2: `xmin`, the row's xmin as text (here the attempt's own transaction).
    MarkerRow { digest: digest.into(), seal, transaction_id: "740".into(), transaction_time: "2026-12-19 00:00:01.5+00".into(), xmin: "740".into() }
}

/// Every seal that is not Chopmark's for (ID, digest a): none, another secret's, another change's
/// (copied from another change's row), another digest's, the right one in capitals, an empty one, 64
/// other hex digits, and the right one with a character added.
fn wrong_seals() -> Vec<(&'static str, Option<String>)> {
    let right = crate::engine::marker_seal(SECRET, ID, &digest('a'));
    vec![
        ("no seal", None),
        ("a seal made with another secret", Some(crate::engine::marker_seal("another installation's secret", ID, &digest('a')))),
        ("the seal copied from another change", Some(crate::engine::marker_seal(SECRET, OTHER_ID, &digest('a')))),
        ("the seal of another digest", Some(crate::engine::marker_seal(SECRET, ID, &digest('b')))),
        ("the right seal in capitals", Some(right.to_uppercase())),
        ("an empty seal", Some(String::new())),
        ("64 other hex digits", Some(digest('0'))),
        ("the right seal and one more character", Some(format!("{right}0"))),
    ]
}

/// The words that must not appear where they are not proven: "applied" (apart from the table's
/// name), "not applied", and "Nothing was written".
fn claims_nothing(said: &str, what: &str) {
    let without_table = said.replace("chopmark.applied", "chopmark.<table>");
    assert!(!without_table.to_lowercase().contains("applied"), "{what}: the sentence speaks of applied: {said}");
    assert!(!said.contains("Nothing was written"), "{what}: the sentence says nothing was written: {said}");
}

fn seal_a() -> Option<String> {
    Some(crate::engine::marker_seal(SECRET, ID, &digest('a')))
}

// ---- the seal ------------------------------------------------------------------------------------

#[test]
fn p2_2_the_seal_is_one_shared_hmac_of_the_change_id_and_digest_under_the_lock_secret() {
    let d = digest('a');
    let seal = crate::engine::marker_seal(SECRET, ID, &d);
    // Node: crypto.createHmac("sha256", "secret one").update("chopmark marker\n" + id + "\n" + "a".repeat(64)).digest("hex").
    assert_eq!(seal, "f46f0c35a2102f4a2b3c98559ea51f802ddf33760b86c5a009541ed22cb2700a");
    assert_eq!(seal, hmac_hex(SECRET, &format!("chopmark marker\n{ID}\n{d}")));
    assert_eq!(seal.len(), 64);
    assert!(seal.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "lowercase hex: {seal}");
    assert_ne!(seal, crate::engine::marker_seal("secret two", ID, &d), "the secret is in the seal");
    assert_ne!(seal, crate::engine::marker_seal(SECRET, OTHER_ID, &d), "the change id is in the seal");
    assert_ne!(seal, crate::engine::marker_seal(SECRET, ID, &digest('b')), "the digest is in the seal");
    assert_ne!(&seal[..16], &hmac_hex(SECRET, &format!("chopmark apply {ID}"))[..16]);
}

#[cfg(feature = "mysql")]
#[test]
fn p2_2_mysql_seals_with_the_same_shared_function() {
    let d = digest('c');
    assert_eq!(crate::engine::mysql::marker::seal(SECRET, ID, &d), crate::engine::marker_seal(SECRET, ID, &d));
}

// ---- the two shapes of chopmark.applied, and the installation's memory of its seal ------------------

/// The catalog's rows for the marker tables as release 0.3.0's init makes them (marker.rs's own
/// fixture, read from a real server).
fn as_made_030() -> Vec<Vec<Cell>> {
    let row = |cells: &[Option<&str>]| cells.iter().map(|c| c.map(str::to_string)).collect::<Vec<Cell>>();
    vec![
        row(&[
            Some("applied"),
            Some("r"),
            Some("p"),
            Some("f"),
            Some("f"),
            Some("heap"),
            None,
            None,
            Some("f"),
            Some("change_id text not null\ndigest text not null\napplied_at timestamp with time zone not null default now()\napprover text not null\nxact_id xid8 not null default pg_current_xact_id()"),
            Some("PRIMARY KEY (change_id)"),
            Some("primary key: CREATE UNIQUE INDEX ON chopmark.applied USING btree (change_id)"),
        ]),
        row(&[
            Some("installation"),
            Some("r"),
            Some("p"),
            Some("f"),
            Some("f"),
            Some("heap"),
            None,
            None,
            Some("f"),
            Some("only_row boolean not null default true\nid text not null\ncreated_at timestamp with time zone not null default now()"),
            Some("CHECK (only_row)\nPRIMARY KEY (only_row)"),
            Some("primary key: CREATE UNIQUE INDEX ON chopmark.installation USING btree (only_row)"),
        ]),
    ]
}

fn with_columns(extra: &str) -> Vec<Vec<Cell>> {
    let mut rows = as_made_030();
    rows[0][9] = Some(format!("{}{extra}", rows[0][9].clone().unwrap()));
    rows
}

#[test]
fn p2_2_the_marker_table_check_accepts_exactly_two_shapes() {
    let old = as_made_030();
    let sealed = with_columns("\nmac text");
    assert_eq!(crate::marker::differences(&old), vec![], "release 0.3.0's shape is accepted");
    assert_eq!(crate::marker::differences(&sealed), vec![], "the sealed shape is accepted");
    assert!(!crate::marker::has_seal_column(&old));
    assert!(crate::marker::has_seal_column(&sealed));
    for (extra, said) in [
        ("\nmac character varying(64)", "column mac of chopmark.applied is \"character varying(64)\", not \"text\""),
        ("\nmac text not null", "column mac of chopmark.applied is \"text not null\", not \"text\""),
        ("\nmac text default ''::text", "column mac of chopmark.applied is \"text default ''::text\", not \"text\""),
        ("\nmac text collate \"C\"", "column mac of chopmark.applied is \"text collate \"C\"\", not \"text\""),
        ("\nmac bytea", "column mac of chopmark.applied is \"bytea\", not \"text\""),
        ("\nseal text", "chopmark.applied has a column Chopmark did not make: seal"),
        ("\nmac text\nnote text", "chopmark.applied has a column Chopmark did not make: note"),
    ] {
        let rows = with_columns(extra);
        let texts: Vec<String> = crate::marker::differences(&rows).into_iter().map(|d| d.text).collect();
        assert!(texts.iter().any(|t| t == said), "{extra:?}: expected {said:?} in {texts:?}");
        assert!(!crate::marker::has_seal_column(&rows) || extra.starts_with("\nmac text\n"), "{extra:?}: a column of another kind is not the seal column");
    }
    let mut rows = sealed.clone();
    rows[1][9] = Some(format!("{}\nmac text", rows[1][9].clone().unwrap()));
    let texts: Vec<String> = crate::marker::differences(&rows).into_iter().map(|d| d.text).collect();
    assert!(texts.iter().any(|t| t == "chopmark.installation has a column Chopmark did not make: mac"), "{texts:?}");
    let mut rows = sealed;
    rows[0][2] = Some("u".into());
    assert!(crate::marker::differences(&rows).iter().any(|d| d.text.starts_with("chopmark.applied is unlogged")));
}

#[test]
fn a3_the_seal_state_comes_from_the_column_and_the_configuration() {
    assert_eq!(crate::marker::seal_state(true, true), SealState::Sealed);
    assert_eq!(crate::marker::seal_state(true, false), SealState::Sealed, "init records the seal when it finds the column; until then the column decides");
    assert_eq!(crate::marker::seal_state(false, false), SealState::NeverSealed, "the old shape, for an installation never sealed");
    assert_eq!(crate::marker::seal_state(false, true), SealState::Lost, "the old shape, for a sealed installation: the column is gone");
}

#[test]
fn a3_the_configuration_records_that_the_installation_is_sealed_and_a_030_configuration_reads_as_not_sealed() {
    // A configuration as 0.3.0 wrote it has no such field.
    let old = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
    assert!(!old.marker_sealed, "a configuration without the field is not sealed");
    let text = serde_json::to_string_pretty(&old).unwrap();
    assert!(!text.contains("markerSealed"), "a configuration not sealed is written as 0.3.0 wrote it: {text}");
    let mut sealed = old.clone();
    sealed.marker_sealed = true;
    let text = serde_json::to_string_pretty(&sealed).unwrap();
    assert!(text.ends_with(",\n  \"markerSealed\": true\n}"), "the field is the last, and only when true: {text}");
    let back: crate::config::Config = serde_json::from_str(&text).unwrap();
    assert!(back.marker_sealed);
}

#[test]
fn p2_2_and_a3_serves_sentences_name_the_step() {
    assert_eq!(crate::marker::UNSEALED, UNSEALED);
    assert_eq!(crate::marker::COLUMN_LOST, COLUMN_LOST);
    assert_eq!(crate::marker::APPLY_LOST, APPLY_LOST);
    for said in [UNSEALED, COLUMN_LOST] {
        assert!(said.contains("chopmark init --replace"));
        assert_eq!(said.matches(". ").count(), 0, "one sentence: {said}");
    }
    assert!(APPLY_LOST.contains("chopmark init --replace") && !APPLY_LOST.contains("Nothing was written"));
}

// ---- the record says how its attempt was made ----------------------------------------------------------

#[test]
fn p2_2_the_attempt_on_record_says_whether_its_marker_was_sealed_and_an_unsealed_one_keeps_030s_bytes() {
    let old = r#"{"startedAt":"2026-12-12T00:00:01.000Z","transactionId":"740","transactionTime":"2026-12-12 00:00:01.5+00","readBack":[["1","x"]]}"#;
    let a: Attempt = serde_json::from_str(old).unwrap();
    assert!(!a.marker_sealed);
    assert_eq!(serde_json::to_string(&a).unwrap(), old, "an attempt made without sealing is written as 0.3.0 wrote it");
    let mut sealed = a.clone();
    sealed.marker_sealed = true;
    let text = serde_json::to_string(&sealed).unwrap();
    assert_eq!(text, format!("{{\"markerSealed\":true,{}", &old[1..]), "the field comes first, and only when true");
    let back: Attempt = serde_json::from_str(&text).unwrap();
    assert!(back.marker_sealed);
}

// ---- the truth table --------------------------------------------------------------------------------

#[test]
fn p2_2_a_sealed_attempt_and_its_sealed_row_is_applied() {
    for state in [SealState::Sealed, SealState::NeverSealed] {
        assert_eq!(judge_marker(&row(&digest('a'), seal_a()), &change(&digest('a'), Some(true)), SECRET, state), Judged::Applied, "{state:?}");
    }
}

#[test]
fn p2_2_a_sealed_attempt_and_a_row_without_chopmarks_seal_is_unknown_never_applied_or_not_applied() {
    for (what, seal) in wrong_seals() {
        for state in [SealState::Sealed, SealState::NeverSealed] {
            let judged = judge_marker(&row(&digest('a'), seal.clone()), &change(&digest('a'), Some(true)), SECRET, state);
            let Judged::Unknown(said) = judged else { panic!("{what}, {state:?}: {judged:?}") };
            assert_eq!(said, UNSEALED_WITH_ATTEMPT, "{what}");
            assert!(said.contains("a row for this change that does not carry the seal this installation makes now"), "what was seen, true also where a seal was taken away");
            claims_nothing(&said, what);
        }
    }
}

#[test]
fn p2_2_a_sealed_attempt_and_a_row_with_another_digest_is_unknown() {
    for seal in [None, seal_a(), Some(crate::engine::marker_seal(SECRET, ID, &digest('b')))] {
        for state in [SealState::Sealed, SealState::NeverSealed] {
            let judged = judge_marker(&row(&digest('b'), seal.clone()), &change(&digest('a'), Some(true)), SECRET, state);
            assert_eq!(judged, Judged::Unknown(DIFFERENT_WITH_ATTEMPT.into()), "seal {seal:?}");
            if let Judged::Unknown(said) = judged {
                claims_nothing(&said, "another digest");
            }
        }
    }
}

#[test]
fn a2_a_row_for_a_change_with_no_attempt_on_record_is_never_proof_in_either_shape() {
    // Ruling A2: in the sealed shape and in the old one, for the apply and for recovery (one
    // function for both), the change is unknown and the sentence says what was seen. This closes
    // the forged row for a pending change (release 0.3.0: "applied", and nothing written).
    let sealed_row = judge_marker(&row(&digest('a'), seal_a()), &change(&digest('a'), None), SECRET, SealState::Sealed);
    assert_eq!(sealed_row, Judged::Unknown(SEALED_NO_ATTEMPT.into()));
    for (what, seal) in wrong_seals() {
        let judged = judge_marker(&row(&digest('a'), seal), &change(&digest('a'), None), SECRET, SealState::Sealed);
        assert_eq!(judged, Judged::Unknown(UNSEALED_NO_ATTEMPT.into()), "sealed shape, {what}");
    }
    assert_eq!(judge_marker(&row(&digest('a'), None), &change(&digest('a'), None), SECRET, SealState::NeverSealed), Judged::Unknown(UNSEALED_NO_ATTEMPT.into()), "old shape, the change's digest");
    for state in [SealState::Sealed, SealState::NeverSealed] {
        for seal in [None, seal_a()] {
            assert_eq!(judge_marker(&row(&digest('b'), seal.clone()), &change(&digest('a'), None), SECRET, state), Judged::Unknown(DIFFERENT_NO_ATTEMPT.into()), "{state:?}, another digest, seal {seal:?}");
        }
    }
    for said in [SEALED_NO_ATTEMPT, UNSEALED_NO_ATTEMPT, DIFFERENT_NO_ATTEMPT] {
        claims_nothing(said, "no attempt on record");
        assert!(said.contains("this record shows no attempt"), "{said}");
    }
}

#[test]
fn a3_a_sealed_installation_whose_column_is_gone_takes_no_row_as_proof() {
    // Ruling A3: every unsettled change with a row there is unknown, whatever its attempt says.
    for attempt in [Some(true), Some(false), None] {
        for (what, r) in [("the change's digest", row(&digest('a'), None)), ("another digest", row(&digest('b'), None))] {
            let judged = judge_marker(&r, &change(&digest('a'), attempt), SECRET, SealState::Lost);
            assert_eq!(judged, Judged::Unknown(LOST_ROW.into()), "attempt {attempt:?}, {what}");
        }
    }
    claims_nothing(LOST_ROW, "the column lost");
}

#[test]
fn p2_2_an_attempt_made_without_sealing_keeps_the_released_rule_also_after_init_replace() {
    for state in [SealState::NeverSealed, SealState::Sealed] {
        for seal in [None, Some(digest('0')), seal_a()] {
            assert_eq!(judge_marker(&row(&digest('a'), seal.clone()), &change(&digest('a'), Some(false)), SECRET, state), Judged::Applied, "{state:?}, seal {seal:?}");
        }
        assert_eq!(judge_marker(&row(&digest('b'), None), &change(&digest('a'), Some(false)), SECRET, state), Judged::Unknown(RELEASED_DIFFERENT_RECOVERY.into()));
    }
}

#[test]
fn p2_2_the_seal_is_compared_with_the_secret_of_this_installation_only() {
    let other = Some(crate::engine::marker_seal("another installation's secret", ID, &digest('a')));
    assert!(matches!(judge_marker(&row(&digest('a'), other.clone()), &change(&digest('a'), Some(true)), SECRET, SealState::Sealed), Judged::Unknown(_)));
    assert!(matches!(judge_marker(&row(&digest('a'), other), &change(&digest('a'), None), SECRET, SealState::Sealed), Judged::Unknown(_)));
}

#[test]
fn a5_every_state_that_stays_unknown_on_postgres_where_mysql_can_say_not_applied_has_its_sentence() {
    // Ruling A5: where MySQL's recovery says "not applied" from the rows (a record with no attempt,
    // beside a row that is not Chopmark's proof, the rows at their values from before the change),
    // Postgres's says "unknown" with a true sentence. Each state with its exact sentence
    // (RULINGS-T12.md, Addendum 1, A5).
    let states: [(&str, MarkerRow, SealState, &str); 3] = [
        ("a row without Chopmark's seal, the sealed shape", row(&digest('a'), None), SealState::Sealed, UNSEALED_NO_ATTEMPT),
        ("a row with the change's digest, the old shape", row(&digest('a'), None), SealState::NeverSealed, UNSEALED_NO_ATTEMPT),
        ("a row with another digest", row(&digest('b'), None), SealState::Sealed, DIFFERENT_NO_ATTEMPT),
    ];
    for (what, r, state, said) in states {
        assert_eq!(judge_marker(&r, &change(&digest('a'), None), SECRET, state), Judged::Unknown(said.into()), "{what}");
    }
}

// ---- Addendum 2, B1: with the column lost, the absence of a row proves nothing --------------------------

fn started_at(c: &mut Change, at: &str) {
    if let Some(a) = c.attempt.as_mut() {
        a.started_at = at.into();
    }
}

#[test]
fn b1_with_the_column_lost_a_missing_row_proves_nothing() {
    for attempt in [Some(true), Some(false), None] {
        // The marker rule, which `verdict` keeps where the status of the attempt's transaction is
        // committed or not available; rolled back is "not applied" (Addendum 5, F1; witness_tests).
        let judged = judge_missing(&change(&digest('a'), attempt), SealState::Lost, None);
        assert_eq!(judged, Some(Judged::Unknown(LOST_NO_ROW.into())), "attempt {attempt:?}: never \"not applied\", never \"Nothing was written\"");
    }
    claims_nothing(LOST_NO_ROW, "no row, the column lost");
    assert!(LOST_NO_ROW.contains("changed after this installation was sealed"), "the ruling's words for what was seen");
}

#[test]
fn b1_after_init_replace_puts_the_column_back_a_missing_row_for_an_attempt_made_before_the_loss_stays_unknown() {
    let lost_at = "2026-12-19T00:00:05.000Z";
    for sealed in [true, false] {
        let mut before = change(&digest('a'), Some(sealed));
        started_at(&mut before, "2026-12-19T00:00:01.000Z");
        assert_eq!(judge_missing(&before, SealState::Sealed, Some(lost_at)), Some(Judged::Unknown(LOST_NO_ROW.into())), "an attempt made before the loss (sealed {sealed})");
        let mut after = change(&digest('a'), Some(sealed));
        started_at(&mut after, "2026-12-19T00:00:09.000Z");
        assert_eq!(judge_missing(&after, SealState::Sealed, Some(lost_at)), None, "an attempt made after the column was put back: release 0.3.0's rule (sealed {sealed})");
    }
    // A change with no attempt, and every change of an installation that never lost its column: as before.
    assert_eq!(judge_missing(&change(&digest('a'), None), SealState::Sealed, Some(lost_at)), None);
    for attempt in [Some(true), Some(false), None] {
        assert_eq!(judge_missing(&change(&digest('a'), attempt), SealState::Sealed, None), None);
        assert_eq!(judge_missing(&change(&digest('a'), attempt), SealState::NeverSealed, None), None);
    }
}

#[test]
fn b1_the_configuration_records_when_init_put_the_lost_column_back() {
    let mut config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
    assert_eq!(config.marker_lost_at, None, "a configuration without the field never lost its column");
    config.marker_sealed = true;
    assert!(!serde_json::to_string_pretty(&config).unwrap().contains("markerLostAt"));
    config.marker_lost_at = Some("2026-12-19T00:00:05.000Z".into());
    let text = serde_json::to_string_pretty(&config).unwrap();
    assert!(text.ends_with(",\n  \"markerSealed\": true,\n  \"markerLostAt\": \"2026-12-19T00:00:05.000Z\"\n}"), "after markerSealed, only when set: {text}");
    let back: crate::config::Config = serde_json::from_str(&text).unwrap();
    assert_eq!(back.marker_lost_at.as_deref(), Some("2026-12-19T00:00:05.000Z"));
}
