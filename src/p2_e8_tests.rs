// Ruling E8 of the P2 rulings (Addendum 4), audit P2A-9: a time that does not parse never panics,
// and a panic in one change's recovery round does not end recovery. Written by the test author
// before the build; the scripted fault is the test adapter's (`FakeEngine::recover_panics_for`,
// cfg(test) only).

#[test]
fn p2a_9_a_time_that_does_not_parse_never_panics() {
    for text in [
        "2026-12-19T14:14:€Z",
        "2026-12-19T14:1€:00Z",
        "2026-12-1€T14:14:00Z",
        "2026-12-19T14:14:00.€Z",
        "€€€€-12-19T14:14:00Z",
        "2026-12-19T14:14:00.000000000€Z",
        "2026-12-19T14:14:0\u{301}Z",
        "2026-12-19T14:14:00\u{1F600}",
        "２０２６-12-19T14:14:00Z",
    ] {
        let parsed = std::panic::catch_unwind(|| crate::util::ms_from_iso(text));
        match parsed {
            Ok(v) => assert_eq!(v, None, "{text:?} is not a time"),
            Err(_) => panic!("ms_from_iso panicked on {text:?}"),
        }
    }
    assert!(crate::util::ms_from_iso("2026-12-19T14:14:00.123Z").is_some(), "a plain time still parses");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p2a_9_a_panic_in_one_changes_recovery_round_does_not_end_recovery() {
    let _turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let dir = std::env::temp_dir().join(format!("chopmark-unit-p2a9-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
    std::fs::create_dir_all(&dir).unwrap();
    let bad = "00000000-0000-4000-8000-0000000000a1";
    let good = "00000000-0000-4000-8000-0000000000b2";
    let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
    let adapter = crate::engine::fake::FakeEngine { recover_panics_for: Some(bad.into()), recover_applies: true, ..Default::default() };
    let service = std::sync::Arc::new(crate::service::ChangeService::new(config, crate::config::Limits::default(), &dir, "http://localhost:7420".into(), crate::engine::AnyEngine::Test(adapter)).unwrap());
    for id in [bad, good] {
        let change = crate::store::tests::sample(id, crate::model::Status::Unknown, "2026-12-19T00:00:00.000Z");
        service.store.save(&change).unwrap();
    }
    let s = service.clone();
    let first = tokio::spawn(async move { s.recover_unknown().await }).await;
    let s = service.clone();
    let second = tokio::spawn(async move { s.recover_unknown().await }).await;
    std::panic::set_hook(hook);
    assert!(first.is_ok(), "a panic in one change's round ended the recovery round");
    assert!(second.is_ok(), "the next round panicked too");
    let status = |id: &str| service.store.get(id).unwrap().map(|c| c.status);
    assert_eq!(status(good), Some(crate::model::Status::Applied), "the other change was settled in the same round");
    assert_eq!(status(bad), Some(crate::model::Status::Unknown), "the change whose round panicked stays as it was");
    let _ = std::fs::remove_dir_all(&dir);
}
