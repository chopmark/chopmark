// Ruling R6-DIGEST-2: serve computes a change's digest again from its record, so a record that an
// earlier release wrote must give the digest that release stored, or the person would be locked out
// of a waiting change. tests/fixtures/records-0.4.0 holds four that release 0.4.0 wrote: three on
// Postgres (an update, a delete, an insert with a time that the clock filled) and one on MySQL.
// refactor_proof_tests.rs has those of 0.2.0 and 0.3.0. These pass before the round's fixes. A record
// from before 0.1 does not give its stored digest and must keep the words it has today: it is refused
// as previewed under older rules (compatibility.test.ts), and nobody edited it.

use crate::config::changes_dir;
use crate::model::change_digest;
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
