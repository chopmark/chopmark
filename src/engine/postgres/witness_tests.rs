// Ruling E1 (P2-rulings-postgres-0.4.0.md, Addendum 4; audit P2A-1, high): a seal can be reused,
// so on Postgres "applied" needs witnesses beyond the seal: the status Postgres gives for the
// attempt's transaction, and the marker row with the right seal. Addendum 5 (F1): a rolled-back
// transaction wrote nothing, whatever happened to the marker table. Addendum 6 (G1 to G3; audit
// P2A-17, P2A-18): an error is not an answer; the row must be the attempt's own (its xmin); no
// verdict rests on the seal alone. Written by the test author before the build; the builder
// declares this module in src/engine/postgres/mod.rs:
//
//     #[cfg(all(test, feature = "postgres"))]
//     mod witness_tests;
//
// What the builder builds to (engines/T12/RULINGS-T12.md, "Addendum 4" and "Addendum 6"):
//
// - `crate::apply::TxStatus { Committed, Aborted, InProgress, NotAvailable, Future, CouldNotAsk }`
//   (Debug, Clone, Copy, PartialEq, Eq).
//   `crate::apply::tx_status(answer: Option<&str>) -> TxStatus`: the answer of
//   `pg_catalog.pg_xact_status(xid8)` ("committed", "aborted", "in progress"); NULL, the server's own
//   word that it no longer knows the transaction, is NotAvailable; any other text is CouldNotAsk.
//   `crate::apply::tx_status_after_error(sqlstate: Option<&str>) -> TxStatus`: the status statement
//   failed. SQLSTATE 22023 (the id is in the future: not given out yet) is Future; anything else
//   (cancelled, timed out, refused, a lost connection with no SQLSTATE) is CouldNotAsk.
// - `crate::apply::MarkerRow` gains `xmin: String`, the row's `xmin` as text, read in the same
//   statement as the row. `crate::apply::own_row(xmin, transaction_id) -> bool`: the row was written
//   by the attempt's transaction: the xmin equals the attempt's xid8 modulo 2^32.
// - `crate::apply::Judged` gains `Settling(String)` (unknown, and recovery can still decide) and
//   `CouldNotAsk(String)` (no verdict: nothing is saved, the round ends, recovery asks again).
//   `Judged::Unknown(sentence)` is the other kind: Chopmark cannot decide this from the database;
//   the record's reason is then "Unknown. Chopmark cannot decide this from the database: " + sentence.
// - `crate::apply::verdict(row, change, secret, state, lost_at, attempts) -> Option<Judged>`, the one
//   verdict for the apply and for recovery. `attempts`: each attempt on the record with the status
//   of its transaction, as (transaction id, status); empty when the record holds no attempt. None
//   only where no attempt is on record and there is no row (release 0.3.0's rule).
// - The attempt's transaction id is the existing `attempt.transactionId` (the xid8 that the marker
//   INSERT returned), saved before COMMIT is sent.

use crate::apply::{Judged, MarkerRow, TxStatus, own_row, tx_status, tx_status_after_error, verdict};
use crate::marker::SealState;
use crate::model::{Attempt, Change, Status};

const SECRET: &str = "secret one";
const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const XID: &str = "740";
/// Another transaction: the writer role's, or one that was given the attempt's id after a crash.
const OTHER_XMIN: &str = "812";

pub const PG_LOOK: &str = "A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";

/// Not applied: every attempt's transaction rolled back, and no marker row.
pub fn rolled_back(xid: &str) -> String {
    format!("The database rolled this attempt back: Postgres reports its transaction {xid} as aborted, and chopmark.applied holds no row for this change.")
}
/// Still settling: an attempt's transaction is in progress.
pub fn in_progress(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as still in progress, so whether it will commit is not known yet. Chopmark will ask again.")
}
/// Addendum 6, G1. No verdict: the status statement failed (cancelled, timed out, refused, the connection lost).
pub fn could_not_ask(xid: &str) -> String {
    format!("Chopmark could not ask the database what became of the transaction of its attempt ({xid}), so whether the change was written is not known yet. Chopmark will ask again.")
}
/// Addendum 6, G1. Cannot decide: the server has not given out the attempt's transaction id yet.
pub fn future(xid: &str) -> String {
    format!("Postgres has not yet given out the transaction id of Chopmark's attempt ({xid}), so the database is not in the state the attempt ran in (after a crash that lost recent work, a failover or a restore), and whether the change was written is not known. {PG_LOOK}")
}
/// Cannot decide: rolled back, and a row is there.
pub fn aborted_with_row(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as rolled back, but chopmark.applied holds a row for this change, which that transaction did not write. Chopmark left that row as it is. {PG_LOOK}")
}
/// Cannot decide: committed, and no row.
pub fn committed_no_row(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but chopmark.applied holds no row for this change: the row was removed, or that transaction id now names another transaction (after a failover or a restore). {PG_LOOK}")
}
/// Addendum 6, G2. Cannot decide: committed, and the row was written by another transaction.
pub fn committed_other_writer(xid: &str, xmin: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but the row chopmark.applied holds for this change was written by another transaction ({xmin}): the row was written again, or that transaction id now names another transaction (after a crash, a failover or a restore). Chopmark left that row as it is. {PG_LOOK}")
}
/// Cannot decide: committed, the row is the attempt's own, and it does not carry the right seal.
pub fn committed_unsealed(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but the row chopmark.applied holds for this change does not carry the seal this installation makes now: the row was changed, or that transaction id now names another transaction (after a failover or a restore). Chopmark left that row as it is. {PG_LOOK}")
}
/// Cannot decide: committed, and the row has another digest.
pub fn committed_other_digest(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but chopmark.applied holds a different record for this change id (another digest). Chopmark left that row as it is. {PG_LOOK}")
}
/// Addendum 6, G3. Cannot decide: the server no longer knows the transaction, and there is no row.
pub fn not_known_no_row(xid: &str) -> String {
    format!("Postgres no longer knows the transaction of Chopmark's attempt ({xid}) (it is too old), and chopmark.applied holds no row for this change, so whether the change was written is not known. {PG_LOOK}")
}
/// Addendum 6, G3. Cannot decide: the server no longer knows the transaction, and the row is not proof.
pub fn not_known_row(xid: &str) -> String {
    format!("Postgres no longer knows the transaction of Chopmark's attempt ({xid}) (it is too old), and the row chopmark.applied holds for this change does not show that this transaction wrote it for this change (it was written by another transaction, holds another digest, or does not carry the seal this installation makes now), so whether the change was written is not known. Chopmark left that row as it is. {PG_LOOK}")
}
pub const LOST_ROW: &str = "chopmark.applied holds a row for this change, but the table has lost the column for Chopmark's seal, so that row proves nothing either way, and whether the change was written is not known. Chopmark left that row as it is. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
pub const LOST_NO_ROW: &str = "chopmark.applied holds no row for this change, but that table was changed after this installation was sealed (it lost the column for Chopmark's seal), so a missing row proves nothing either way, and whether the change was written is not known. A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";

const ALL_STATUSES: [TxStatus; 6] = [TxStatus::Committed, TxStatus::Aborted, TxStatus::InProgress, TxStatus::NotAvailable, TxStatus::Future, TxStatus::CouldNotAsk];
const ALL_STATES: [SealState; 3] = [SealState::Sealed, SealState::NeverSealed, SealState::Lost];

fn digest(c: char) -> String {
    std::iter::repeat_n(c, 64).collect()
}

fn change(sealed: Option<bool>) -> Change {
    let mut c = crate::store::tests::sample(ID, Status::Unknown, "2026-12-19T00:00:00.000Z");
    c.digest = digest('a');
    c.engine = None;
    c.attempt = sealed.map(|s| {
        let mut a: Attempt = serde_json::from_value(serde_json::json!({ "startedAt": "2026-12-19T00:00:01.000Z", "transactionId": XID, "transactionTime": "2026-12-19 00:00:01.5+00", "readBack": [["1", "x"]] })).unwrap();
        a.marker_sealed = s;
        a
    });
    c
}

fn seal_of(change_id: &str, d: &str) -> String {
    crate::engine::marker_seal(SECRET, change_id, d)
}

/// The attempt's own row, sealed and right: what the apply's transaction wrote.
fn sealed_row() -> MarkerRow {
    MarkerRow { digest: digest('a'), seal: Some(seal_of(ID, &digest('a'))), transaction_id: XID.into(), transaction_time: "2026-12-19 00:00:01.5+00".into(), xmin: XID.into() }
}

/// A row written by the attempt's own transaction (xmin = XID).
fn row(digest_of: char, seal: Option<String>) -> MarkerRow {
    MarkerRow { digest: digest(digest_of), seal, transaction_id: XID.into(), transaction_time: "2026-12-19 00:00:01.5+00".into(), xmin: XID.into() }
}

/// The same row, written by another transaction. `xact_id` and `applied_at` are what the writer
/// role chose to put there: the attempt's own values, so only `xmin` tells.
fn by_other(mut r: MarkerRow) -> MarkerRow {
    r.xmin = OTHER_XMIN.into();
    r
}

fn one(status: TxStatus) -> Vec<(String, TxStatus)> {
    vec![(XID.to_string(), status)]
}

/// Every row of the attempt's own transaction that is not this change's sealed marker row.
fn own_not_proof() -> Vec<(&'static str, MarkerRow)> {
    vec![
        ("no seal", row('a', None)),
        ("the seal of another change", row('a', Some(seal_of("7c9e6679-7425-40de-944b-e07fc1f90ae7", &digest('a'))))),
        ("another secret's seal", row('a', Some(crate::engine::marker_seal("another secret", ID, &digest('a'))))),
        ("64 other digits", row('a', Some(digest('0')))),
    ]
}

fn says_nothing_false(said: &str, what: &str) {
    let without_table = said.replace("chopmark.applied", "chopmark.<table>");
    assert!(!without_table.contains("applied"), "{what}: {said}");
    for never in ["Nothing was written", "did not answer", "There is nothing to do", "status will settle it"] {
        assert!(!said.contains(never), "{what}: {never:?} in {said}");
    }
}

#[test]
fn e1_g1_the_status_postgres_gives_is_read_as_its_own_answer_and_an_error_is_never_not_available() {
    assert_eq!(tx_status(Some("committed")), TxStatus::Committed);
    assert_eq!(tx_status(Some("aborted")), TxStatus::Aborted);
    assert_eq!(tx_status(Some("in progress")), TxStatus::InProgress);
    // Only NULL, the server's own word that it no longer knows the transaction, is "not available".
    assert_eq!(tx_status(None), TxStatus::NotAvailable);
    for other in [Some(""), Some("Committed"), Some("unknown"), Some("committed ")] {
        assert_eq!(tx_status(other), TxStatus::CouldNotAsk, "{other:?}");
    }
    // G1: an id the server has not given out yet (22023, "is in the future") is its own case.
    assert_eq!(tx_status_after_error(Some("22023")), TxStatus::Future);
    // Cancelled, timed out, refused, the connection or the server gone, anything else: Chopmark could not ask.
    for sqlstate in [Some("57014"), Some("42501"), Some("25P02"), Some("57P01"), Some("08006"), Some("40001"), Some("XX000"), None] {
        assert_eq!(tx_status_after_error(sqlstate), TxStatus::CouldNotAsk, "{sqlstate:?}");
    }
}

#[test]
fn g2_a_row_is_the_attempts_own_only_when_its_xmin_is_the_attempts_transaction() {
    assert!(own_row("740", "740"));
    // xmin is 32 bits; the attempt's id is an xid8 (its epoch above): the low 32 bits must match.
    assert!(own_row("740", &(4_294_967_296u64 + 740).to_string()));
    for (xmin, id) in [("741", "740"), ("812", "740"), ("", "740"), ("740", ""), ("abc", "740"), ("740", "x"), ("4294968036", "4294968036")] {
        assert!(!own_row(xmin, id), "xmin {xmin:?}, attempt {id:?}");
    }
}

#[test]
fn e1_g2_applied_needs_a_committed_transaction_its_own_row_and_the_right_seal() {
    assert_eq!(verdict(Some(&sealed_row()), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)), Some(Judged::Applied));
    // An attempt made without sealing (0.3.0's, or before init --replace): the row's digest is its witness, the row its own.
    assert_eq!(verdict(Some(&row('a', None)), &change(Some(false)), SECRET, SealState::NeverSealed, None, &one(TxStatus::Committed)), Some(Judged::Applied));
    assert_eq!(verdict(Some(&row('a', None)), &change(Some(false)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)), Some(Judged::Applied));
    // G2: the same rows written by another transaction (the auditor's crash case: the id given out again).
    assert_eq!(
        verdict(Some(&by_other(sealed_row())), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)),
        Some(Judged::Unknown(committed_other_writer(XID, OTHER_XMIN)))
    );
    assert_eq!(
        verdict(Some(&by_other(row('a', None))), &change(Some(false)), SECRET, SealState::NeverSealed, None, &one(TxStatus::Committed)),
        Some(Judged::Unknown(committed_other_writer(XID, OTHER_XMIN)))
    );
}

#[test]
fn e1_f1_not_applied_when_every_attempt_rolled_back_and_there_is_no_row() {
    // Addendum 5, F1: in every seal state, also with the seal column lost or put back.
    for sealed in [true, false] {
        for state in ALL_STATES {
            for lost_at in [None, Some("2026-12-19T00:00:05.000Z")] {
                let judged = verdict(None, &change(Some(sealed)), SECRET, state, lost_at, &one(TxStatus::Aborted));
                assert_eq!(judged, Some(Judged::NotApplied(rolled_back(XID))), "sealed {sealed}, {state:?}, lost at {lost_at:?}");
            }
        }
    }
    assert!(rolled_back(XID).contains("The database rolled this attempt back"));
    assert!(!rolled_back(XID).contains("Nothing was written"));
}

#[test]
fn e1_the_audits_live_case_a_reused_seal_beside_a_rolled_back_attempt_is_never_applied() {
    // P2A-1: COMMIT never reached the server (Postgres rolls the transaction back), and the writer
    // role inserted a row with the seal read from the server's log: the right seal, the right digest.
    for r in [by_other(sealed_row()), sealed_row()] {
        assert_eq!(verdict(Some(&r), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Aborted)), Some(Judged::Unknown(aborted_with_row(XID))));
    }
    for (what, r) in own_not_proof() {
        assert_eq!(verdict(Some(&by_other(r)), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Aborted)), Some(Judged::Unknown(aborted_with_row(XID))), "{what}");
    }
    assert_eq!(verdict(Some(&by_other(row('b', None))), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Aborted)), Some(Judged::Unknown(aborted_with_row(XID))), "another digest");
    says_nothing_false(&aborted_with_row(XID), "aborted with a row");
}

#[test]
fn e1_g2_a_committed_attempt_without_its_own_sealed_row_cannot_be_decided() {
    assert_eq!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)), Some(Judged::Unknown(committed_no_row(XID))), "the row removed");
    // A row written by another transaction, whatever it holds (G2): the row was written again.
    for (what, r) in own_not_proof().into_iter().chain([("the right seal", sealed_row()), ("another digest", row('b', Some(seal_of(ID, &digest('b')))))]) {
        assert_eq!(
            verdict(Some(&by_other(r)), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)),
            Some(Judged::Unknown(committed_other_writer(XID, OTHER_XMIN))),
            "{what}, written by another transaction"
        );
    }
    // The attempt's own row without the right seal (the column dropped and added back, an earlier secret).
    for (what, r) in own_not_proof() {
        assert_eq!(verdict(Some(&r), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)), Some(Judged::Unknown(committed_unsealed(XID))), "{what}");
    }
    assert_eq!(verdict(Some(&row('b', Some(seal_of(ID, &digest('b'))))), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::Committed)), Some(Judged::Unknown(committed_other_digest(XID))));
    assert_eq!(verdict(None, &change(Some(false)), SECRET, SealState::NeverSealed, None, &one(TxStatus::Committed)), Some(Judged::Unknown(committed_no_row(XID))), "an unsealed attempt, the row removed");
    for said in [committed_no_row(XID), committed_unsealed(XID), committed_other_digest(XID), committed_other_writer(XID, OTHER_XMIN)] {
        says_nothing_false(&said, "committed, no proof");
        assert!(said.contains("does not carry the seal this installation makes now") || !said.contains("seal"), "P2A-12: {said}");
    }
}

#[test]
fn e1_a_transaction_in_progress_is_still_settling() {
    for row in [None, Some(sealed_row()), Some(by_other(sealed_row()))] {
        let judged = verdict(row.as_ref(), &change(Some(true)), SECRET, SealState::Sealed, None, &one(TxStatus::InProgress));
        assert_eq!(judged, Some(Judged::Settling(in_progress(XID))));
    }
}

#[test]
fn g1_an_error_from_the_status_statement_gives_no_verdict_in_any_state() {
    for state in ALL_STATES {
        for lost_at in [None, Some("2026-12-19T00:00:05.000Z")] {
            for row in [None, Some(sealed_row()), Some(by_other(sealed_row())), Some(row('a', None))] {
                for sealed in [true, false] {
                    let judged = verdict(row.as_ref(), &change(Some(sealed)), SECRET, state, lost_at, &one(TxStatus::CouldNotAsk));
                    assert_eq!(judged, Some(Judged::CouldNotAsk(could_not_ask(XID))), "{state:?}, lost at {lost_at:?}, row {row:?}, sealed {sealed}");
                }
            }
        }
    }
    assert!(!could_not_ask(XID).contains("cannot decide") && !could_not_ask(XID).contains("Nothing was written"));
}

#[test]
fn g1_an_id_the_server_has_not_given_out_yet_cannot_be_decided() {
    for state in ALL_STATES {
        for row in [None, Some(sealed_row()), Some(by_other(sealed_row()))] {
            let judged = verdict(row.as_ref(), &change(Some(true)), SECRET, state, None, &one(TxStatus::Future));
            assert_eq!(judged, Some(Judged::Unknown(future(XID))), "{state:?}, row {row:?}");
        }
    }
    says_nothing_false(&future(XID), "an id in the future");
}

#[test]
fn g3_when_the_server_no_longer_knows_the_transaction_applied_still_needs_its_own_row_and_the_right_seal() {
    let na = one(TxStatus::NotAvailable);
    assert_eq!(verdict(Some(&sealed_row()), &change(Some(true)), SECRET, SealState::Sealed, None, &na), Some(Judged::Applied));
    assert_eq!(verdict(Some(&row('a', None)), &change(Some(false)), SECRET, SealState::NeverSealed, None, &na), Some(Judged::Applied), "an unsealed attempt, its own row and digest");
    assert_eq!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, None, &na), Some(Judged::Unknown(not_known_no_row(XID))), "no row");
    assert_eq!(verdict(None, &change(Some(false)), SECRET, SealState::NeverSealed, None, &na), Some(Judged::Unknown(not_known_no_row(XID))), "no row, an unsealed attempt");
    for (what, r) in own_not_proof().into_iter().map(|(w, r)| (w, by_other(r))).chain(own_not_proof()).chain([("the right seal, another transaction", by_other(sealed_row())), ("another digest", row('b', Some(seal_of(ID, &digest('b')))))]) {
        assert_eq!(verdict(Some(&r), &change(Some(true)), SECRET, SealState::Sealed, None, &na), Some(Judged::Unknown(not_known_row(XID))), "{what}");
    }
    assert_eq!(verdict(Some(&by_other(row('a', None))), &change(Some(false)), SECRET, SealState::NeverSealed, None, &na), Some(Judged::Unknown(not_known_row(XID))), "an unsealed attempt, a row of another transaction");
    for said in [not_known_no_row(XID), not_known_row(XID)] {
        says_nothing_false(&said, "not available");
    }
}

#[test]
fn g3_no_status_and_no_state_gives_applied_on_the_seal_alone() {
    // Every status, every seal state, with and without the column's loss on record, sealed and
    // unsealed attempts, every row: applied only with committed (or no longer known), the row the
    // attempt's own, and its seal right (its digest for an attempt made without sealing), and the
    // column not lost.
    let rows = || {
        let mut v: Vec<(&'static str, Option<MarkerRow>)> = vec![("no row", None), ("own, sealed, right", Some(sealed_row())), ("other, sealed, right", Some(by_other(sealed_row()))), ("own, other digest", Some(row('b', Some(seal_of(ID, &digest('b'))))))];
        for (w, r) in own_not_proof() {
            v.push((w, Some(r.clone())));
            v.push((w, Some(by_other(r))));
        }
        v
    };
    for status in ALL_STATUSES {
        for state in ALL_STATES {
            for lost_at in [None, Some("2026-12-19T00:00:05.000Z")] {
                for sealed in [true, false] {
                    for (what, r) in rows() {
                        let judged = verdict(r.as_ref(), &change(Some(sealed)), SECRET, state, lost_at, &one(status));
                        let own = r.as_ref().is_some_and(|r| own_row(&r.xmin, XID));
                        let right = r.as_ref().is_some_and(|r| r.digest == digest('a') && (!sealed || r.seal.as_deref() == Some(seal_of(ID, &digest('a')).as_str())));
                        let may = matches!(status, TxStatus::Committed | TxStatus::NotAvailable) && state != SealState::Lost && own && right;
                        if judged == Some(Judged::Applied) {
                            assert!(may, "applied without every witness: {status:?}, {state:?}, lost at {lost_at:?}, sealed {sealed}, {what}");
                        }
                        if may && lost_at.is_none() {
                            assert_eq!(judged, Some(Judged::Applied), "{status:?}, {state:?}, sealed {sealed}, {what}");
                        }
                    }
                }
            }
        }
    }
    // No attempt on record: no row is ever proof (A2), whatever it holds.
    for state in ALL_STATES {
        for (what, r) in rows() {
            assert_ne!(verdict(r.as_ref(), &change(None), SECRET, state, None, &[]), Some(Judged::Applied), "no attempt, {state:?}, {what}");
        }
    }
}

#[test]
fn e1_several_attempts_on_one_record() {
    let both = |a: TxStatus, b: TxStatus| vec![("738".to_string(), a), (XID.to_string(), b)];
    // One committed: it decides, with its own id in the words, and the row must be its own.
    assert_eq!(verdict(Some(&sealed_row()), &change(Some(true)), SECRET, SealState::Sealed, None, &both(TxStatus::Aborted, TxStatus::Committed)), Some(Judged::Applied));
    assert_eq!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, None, &both(TxStatus::Aborted, TxStatus::Committed)), Some(Judged::Unknown(committed_no_row(XID))));
    // Every one rolled back and no row: not applied.
    assert!(matches!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, None, &both(TxStatus::Aborted, TxStatus::Aborted)), Some(Judged::NotApplied(_))));
    // One in progress: still settling, whatever the other says.
    assert!(matches!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, None, &both(TxStatus::Aborted, TxStatus::InProgress)), Some(Judged::Settling(_))));
    // One could not be asked: no verdict.
    assert!(matches!(verdict(Some(&sealed_row()), &change(Some(true)), SECRET, SealState::Sealed, None, &both(TxStatus::Committed, TxStatus::CouldNotAsk)), Some(Judged::CouldNotAsk(_))));
    // One rolled back and one no longer known, no row: cannot decide (G3).
    assert!(matches!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, None, &both(TxStatus::Aborted, TxStatus::NotAvailable)), Some(Judged::Unknown(_))));
}

#[test]
fn e1_the_seal_lost_keeps_ruling_b1_where_the_status_is_committed_or_not_available_and_a_change_with_no_attempt_keeps_a2() {
    // State Lost (B1): a row proves nothing (in progress still settles; an error gives no verdict;
    // an id not given out yet is its own case).
    for status in [TxStatus::Committed, TxStatus::Aborted, TxStatus::NotAvailable] {
        assert_eq!(verdict(Some(&row('a', None)), &change(Some(true)), SECRET, SealState::Lost, None, &one(status)), Some(Judged::Unknown(LOST_ROW.into())), "{status:?}");
    }
    // No row (Addendum 5, F1): B1's unknown stays only where the status is committed or not available;
    // rolled back is "not applied" (e1_f1_not_applied_when_every_attempt_rolled_back_and_there_is_no_row).
    for status in [TxStatus::Committed, TxStatus::NotAvailable] {
        assert_eq!(verdict(None, &change(Some(true)), SECRET, SealState::Lost, None, &one(status)), Some(Judged::Unknown(LOST_NO_ROW.into())), "{status:?}");
        // After the column is put back: no row for an attempt made before the loss stays unknown.
        assert_eq!(verdict(None, &change(Some(true)), SECRET, SealState::Sealed, Some("2026-12-19T00:00:05.000Z"), &one(status)), Some(Judged::Unknown(LOST_NO_ROW.into())), "after the repair, {status:?}");
    }
    assert!(matches!(verdict(None, &change(Some(true)), SECRET, SealState::Lost, None, &one(TxStatus::InProgress)), Some(Judged::Settling(_))));
    // No attempt on record: no status to ask; A2's sentences, as before (a sealed row is not proof).
    assert!(matches!(verdict(Some(&sealed_row()), &change(None), SECRET, SealState::Sealed, None, &[]), Some(Judged::Unknown(s)) if s.contains("carries Chopmark's seal, but this record shows no attempt")));
    assert_eq!(verdict(None, &change(None), SECRET, SealState::Sealed, None, &[]), None, "no attempt and no row: release 0.3.0's rule");
}
