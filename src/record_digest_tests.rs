// Ruling R6-DIGEST-2: serve computes a change's digest again from its record, so a record that an
// earlier release wrote must give the digest that release stored, or the person would be locked out
// of a waiting change. tests/fixtures/records-0.4.0 holds four that release 0.4.0 wrote: three on
// Postgres (an update, a delete, an insert with a time that the clock filled) and one on MySQL.
// refactor_proof_tests.rs has those of 0.2.0 and 0.3.0. These pass before the round's fixes. A record
// from before 0.1 does not give its stored digest and must keep the words it has today: it is refused
// as previewed under older rules (compatibility.test.ts), and nobody edited it.

use crate::config::changes_dir;
use crate::model::change_digest;
use crate::model::Status;
use crate::store::ChangeStore;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/records-0.4.0");

#[test]
fn r6_digest_2_records_of_release_0_4_0_give_the_digest_they_were_stored_with() {
    let dir = std::env::temp_dir().join(format!("chopmark-unit-digest-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
    std::fs::create_dir_all(changes_dir(&dir)).expect("the folder");
    let mut ids = Vec::new();
    for file in ["update.json", "delete.json", "insert-times.json", "mysql-update.json"] {
        let text = std::fs::read_to_string(format!("{FIXTURES}/{file}")).expect("the fixture");
        let record: serde_json::Value = serde_json::from_str(&text).expect("JSON");
        let id = record["id"].as_str().expect("an id").to_string();
        std::fs::write(changes_dir(&dir).join(format!("{id}.json")), &text).expect("a record");
        ids.push((file, id, record["digest"].as_str().expect("a digest").to_string()));
    }
    let store = ChangeStore::new(&dir).expect("the store");
    for (file, id, digest) in ids {
        let change = store.get(&id).unwrap_or_else(|e| panic!("{file}: {e}")).unwrap_or_else(|| panic!("{file}: not found"));
        assert_eq!(change_digest(&change), digest, "{file}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A service over an empty data directory, whose engine is the test adapter, and that directory.
fn service() -> (crate::service::ChangeService, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("chopmark-unit-digest-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
    std::fs::create_dir_all(&dir).expect("the folder");
    let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
    let service = crate::service::ChangeService::new(config, crate::config::Limits::default(), &dir, "http://localhost:7420".into(), crate::engine::AnyEngine::Test(Default::default())).expect("the service");
    (service, dir)
}

#[tokio::test]
async fn r6_digest_1_a_waiting_change_whose_record_was_edited_can_only_be_rejected() {
    let (service, dir) = service();
    let id = "00000000-0000-4000-8000-0000000000d1";
    let mut change = crate::store::tests::sample(id, Status::Pending, "2026-12-25T00:00:00.000Z");
    assert!(!change.edited());
    change.reason = "Edited.".into();
    assert!(change.edited());
    service.store.save(&change).expect("saved");
    assert!(service.store.summary(id).expect("listed").edited);
    match service.approve(id, &change.digest).await {
        Err(crate::service::Decision::Conflict(said)) => assert_eq!(said, crate::view::RECORD_CHANGED_PENDING),
        other => panic!("approved: {:?}", other.map(|c| c.status)),
    }
    let status = serde_json::to_value(service.status(Some(&serde_json::json!(id))).map_err(|r| r.0).expect("status")).expect("JSON");
    assert_eq!(status["record_changed"], crate::view::RECORD_CHANGED_PENDING);
    assert!(status["next_step"].as_str().expect("text").starts_with("Do not wait for this change: it cannot be approved."), "{status}");
    let rejected = service.reject(id, &change.digest, None).await.map(|c| c.status).ok();
    assert_eq!(rejected, Some(Status::Rejected), "closing it stays possible");
    let status = serde_json::to_value(service.status(Some(&serde_json::json!(id))).map_err(|r| r.0).expect("status")).expect("JSON");
    assert_eq!(status["record_changed"], crate::view::RECORD_CHANGED, "decided: nothing is claimed of what was written");
    std::fs::remove_dir_all(dir).expect("cleaned up");
}

#[tokio::test]
async fn r6_digest_1_an_applied_change_whose_record_was_edited_is_not_undone() {
    let (service, dir) = service();
    let id = "00000000-0000-4000-8000-0000000000d2";
    let mut change = crate::store::tests::sample(id, Status::Applied, "2026-12-25T00:00:00.000Z");
    change.applied_rows = Some(vec![]);
    change.reason = "Edited.".into();
    service.store.save(&change).expect("saved");
    let said = service.propose_undo(Some(&serde_json::json!(id)), Some(&serde_json::json!("Back.")), None).await.err().expect("refused").0;
    assert!(said.starts_with("Chopmark does not undo this change: its record was changed after it was made"), "{said}");
    std::fs::remove_dir_all(dir).expect("cleaned up");
}
