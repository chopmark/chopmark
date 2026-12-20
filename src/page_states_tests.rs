// Rulings U1 to U8 of the page states (20 December 2026), with Addendum 1 (V1 to V4): the rule
// where a decision is taken in (U2, V4), shown on the service with the test adapter, and the new
// sentences of the pages. The conformance cases (conformance/test/page-states.test.ts and its
// MySQL twin) read the served pages; these read the service and the drawing functions.

use crate::engine::AnyEngine;
use crate::engine::fake::FakeEngine;
use crate::model::Status;
use crate::service::{ChangeService, Decision, DecidingOff};

fn service_with(engine: FakeEngine) -> ChangeService {
    let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
    std::fs::create_dir_all(&dir).unwrap();
    let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
    ChangeService::new(config, crate::config::Limits::default(), &dir, "http://localhost:7420".into(), AnyEngine::Test(engine)).unwrap()
}

/// A pending change, saved, reviewed on `engine` (the rule holds whatever engine the record names).
fn pending(service: &ChangeService, id: &str, engine: &str) -> crate::model::Change {
    let mut change = crate::store::tests::sample(id, Status::Pending, "2026-12-20T00:00:00.000Z");
    change.engine = Some(engine.into());
    change.digest = crate::model::change_digest(&change);
    service.store.save(&change).unwrap();
    change
}

fn applied() -> crate::engine::ApplyOutcome {
    crate::engine::ApplyOutcome::Applied {
        execution: crate::model::Execution { outcome: "applied".into(), transaction_id: "7".into(), transaction_time: String::new(), row_digests: vec![], learned_from: "commit reply".into() },
        applied_rows: Some(vec![]),
    }
}

/// The change as it is on disk, read again.
fn on_disk(service: &ChangeService, id: &str) -> serde_json::Value {
    let path = crate::config::changes_dir(service.store.dir()).join(format!("{id}.json"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[tokio::test]
async fn u2_v4_a_decision_taken_in_while_deciding_is_off_decides_nothing_makes_no_attempt_and_leaves_the_change_waiting() {
    let engine = FakeEngine { saves_attempt: true, ..Default::default() };
    let service = service_with(engine);
    let AnyEngine::Test(fake) = service.engine_for_tests() else { panic!("the test adapter") };
    let applies = || fake.applies.load(std::sync::atomic::Ordering::SeqCst);
    // The rule sits above the engines (V4): a record of any engine, in either state.
    let engines = [crate::engine::fake::TEST, crate::engine::POSTGRESQL, crate::engine::MYSQL];
    for (n, off) in [DecidingOff::NotReachable, DecidingOff::Refused].into_iter().enumerate() {
        for (m, engine) in engines.into_iter().enumerate() {
            let approve_id = format!("00000000-0000-4000-8000-0000000001{n}{m}");
            let reject_id = format!("00000000-0000-4000-8000-0000000002{n}{m}");
            let a = pending(&service, &approve_id, engine);
            let r = pending(&service, &reject_id, engine);
            let before = (on_disk(&service, &approve_id), on_disk(&service, &reject_id));
            service.set_deciding_off(Some(off.clone()));
            let tried = applies();
            match service.approve(&a.id, &a.digest).await {
                Err(Decision::Off(said)) => assert_eq!(said, off),
                other => panic!("{off:?} on {engine}: an approval was taken in: {:?}", other.map(|c| c.status)),
            }
            match service.reject(&r.id, &r.digest, Some("Not now.".into())).await {
                Err(Decision::Off(said)) => assert_eq!(said, off),
                other => panic!("{off:?} on {engine}: a rejection was taken in: {:?}", other.map(|c| c.status)),
            }
            // No attempt: the engine was not asked to apply, and nothing of either change was saved.
            assert_eq!(applies(), tried, "{off:?} on {engine}: an attempt was made");
            assert_eq!((on_disk(&service, &approve_id), on_disk(&service, &reject_id)), before, "{off:?} on {engine}: a record changed");
            for id in [&approve_id, &reject_id] {
                let c = service.store.get(id).unwrap().unwrap();
                assert_eq!((c.status, c.authorisation.is_none(), c.attempt.is_none(), c.reject_message.is_none()), (Status::Pending, true, true, true), "{id}");
            }
            service.set_deciding_off(None);
            if engine != crate::engine::fake::TEST {
                continue;
            }
            // Deciding is on again: the same changes are decided as usual, the approval applied once.
            *fake.outcome.lock().unwrap() = Some(applied());
            let done = service.approve(&a.id, &a.digest).await.unwrap_or_else(|_| panic!("{off:?}: approving after the state"));
            assert_eq!((done.status, applies()), (Status::Applied, tried + 1));
            let done = service.reject(&r.id, &r.digest, None).await.unwrap_or_else(|_| panic!("{off:?}: rejecting after the state"));
            assert_eq!(done.status, Status::Rejected);
            // Ruling X3: a decided change posted again while deciding is off gets the answer it got
            // before ruling U2, which says what happened to it (the web layer draws "Approved
            // elsewhere" from it); never "nothing was decided". Nothing is applied twice.
            service.set_deciding_off(Some(off.clone()));
            for (id, digest, status) in [(&a.id, &a.digest, "applied"), (&r.id, &r.digest, "rejected")] {
                match service.approve(id, digest).await {
                    Err(Decision::Conflict(said)) => assert_eq!(said, format!("This change is {status}; only a pending change can be approved.")),
                    other => panic!("{off:?}: an approval of the {status} change was answered {:?}", other.map(|c| c.status)),
                }
                match service.reject(id, digest, Some("Not now.".into())).await {
                    Err(Decision::Conflict(said)) => assert_eq!(said, format!("This change is {status}; only a pending change can be rejected.")),
                    other => panic!("{off:?}: a rejection of the {status} change was answered {:?}", other.map(|c| c.status)),
                }
            }
            assert_eq!(applies(), tried + 1, "never applied twice");
            assert_eq!(service.store.get(&a.id).unwrap().unwrap().status, Status::Applied);
            assert_eq!(service.store.get(&r.id).unwrap().unwrap().status, Status::Rejected);
            service.set_deciding_off(None);
        }
    }
}

#[tokio::test]
async fn u2_a_database_that_fails_during_an_attempt_is_the_attempts_outcome_as_before() {
    // Deciding is on when the decision comes in; the attempt itself fails: not applied, as before.
    let engine = FakeEngine { saves_attempt: false, ..Default::default() };
    *engine.outcome.lock().unwrap() = Some(crate::engine::ApplyOutcome::NotApplied("Chopmark could not connect to the database: no answer. Nothing was written.".into()));
    let service = service_with(engine);
    let c = pending(&service, "00000000-0000-4000-8000-0000000003c0", crate::engine::fake::TEST);
    let done = service.approve(&c.id, &c.digest).await.unwrap_or_else(|_| panic!("the attempt's outcome"));
    assert_eq!(done.status, Status::NotApplied);
}

fn context(refused: Option<String>, reachable: bool, mode: Option<crate::detail::Mode>, error: Option<crate::detail::BarError>) -> crate::detail::DetailContext<'static> {
    crate::detail::DetailContext {
        root: "/s/x/",
        csrf: "t",
        now_ms: crate::util::now_ms(),
        retention_days: 30,
        recovery_interval_ms: 2000,
        asked: crate::detail::Asked { mode, page: 1, ..crate::detail::Asked::default() },
        error,
        message: String::new(),
        in_history: false,
        list_query: String::new(),
        position: None,
        prev: None,
        next: None,
        fresh: false,
        next_waiting: None,
        reachable,
        refused,
        lock_timeout_ms: 2000,
        dismissed: None,
        rows_estimate: None,
        agent_name: None,
    }
}

/// The words a person reads in a piece of markup.
fn words(html: &str) -> String {
    let mut out = String::new();
    let mut tag = false;
    for c in html.chars() {
        match c {
            '<' => tag = true,
            '>' => tag = false,
            _ if !tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&#39;", "'").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The words of a banner: its heading, then its paragraphs.
fn banner_words(html: &str) -> String {
    words(&html.replace("</h3>", "</h3> ").replace("</p>", "</p> "))
}

#[test]
fn u1_u2_the_decision_bar_while_deciding_is_off_is_a_bold_lead_and_one_sentence_in_every_mode() {
    let change = crate::store::tests::sample("00000000-0000-4000-8000-0000000001d0", Status::Pending, "2026-12-20T00:00:00.000Z");
    let service = service_with(FakeEngine::default());
    let view = service.view(&change);
    let note = crate::pg::version_changed_note(Some("14.12"), 16);
    for mode in [None, Some(crate::detail::Mode::Approve), Some(crate::detail::Mode::Reject)] {
        for refused in [true, false] {
            let cx = context(refused.then(|| note.clone()), false, mode, None);
            let (pane, _) = crate::detail::detail_pane(&view, &cx);
            assert!(!pane.contains("type=\"password\"") && !pane.contains("/approve\"") && !pane.contains("/reject\""), "{mode:?} {refused}: a decision form");
            let from = pane.find("id=\"offWhy\">").expect("the off bar") + "id=\"offWhy\">".len();
            let sentence = words(&pane[from..from + pane[from..].find("</span></div>").unwrap()]);
            assert!(sentence.chars().count() <= 160, "{sentence}");
            if refused {
                assert_eq!(sentence, "app: the server's version changed. You can read this change; deciding waits until serve is started again.");
                assert!(!pane.contains("pooler") && !pane.contains("14.12") && !pane.contains("not reachable"), "the long explanation stands on the Database page");
                assert!(pane.contains("aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"refused\">Reject</button>"));
            } else {
                assert_eq!(sentence, "app is not reachable. You can read this change; deciding waits until it is back.");
                assert!(pane.contains("aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"off\">Reject</button>"));
            }
        }
    }
}

#[test]
fn u2_the_answer_to_a_decision_posted_while_deciding_is_off_says_nothing_was_decided_and_why() {
    let change = crate::store::tests::sample("00000000-0000-4000-8000-0000000001d1", Status::Pending, "2026-12-20T00:00:00.000Z");
    let service = service_with(FakeEngine::default());
    let view = service.view(&change);
    let note = crate::pg::version_changed_note(Some("14.12"), 16);
    let cx = context(Some(note), false, Some(crate::detail::Mode::Approve), Some(crate::detail::BarError::Off(true)));
    let (pane, _) = crate::detail::detail_pane(&view, &cx);
    let banner = &pane[pane.find("<section class=\"banner warn\" aria-labelledby=\"errH\" role=\"alert\">").expect("the banner")..];
    let banner = banner_words(&banner[..banner.find("</section>").unwrap()]);
    assert_eq!(banner, "Nothing was decided. app: serve must be started again because the server's version changed. The change still waits for you.");
    let cx = context(None, false, Some(crate::detail::Mode::Reject), Some(crate::detail::BarError::Off(false)));
    let (pane, _) = crate::detail::detail_pane(&view, &cx);
    let banner = &pane[pane.find("<section class=\"banner warn\" aria-labelledby=\"errH\" role=\"alert\">").expect("the banner")..];
    let banner = banner_words(&banner[..banner.find("</section>").unwrap()]);
    assert_eq!(banner, "Nothing was decided. app is not reachable. The change still waits for you; decide it when the database is back.");
}

#[test]
fn u5_u8_a_not_applied_page_names_its_cause_and_gives_the_message_for_the_agent_with_copy() {
    let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000001e0", Status::NotApplied, "2026-12-20T00:00:00.000Z");
    change.status_reason = Some("The database refused the change: duplicate key value violates unique constraint \"customers_email_key\". Nothing was written.".into());
    let service = service_with(FakeEngine::default());
    let view = service.view(&change);
    let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, None, None));
    assert!(pane.contains("<h3 id=\"bnH\">Not applied. The database refused the change.</h3>"), "{pane}");
    let message = format!("Change {} was not applied. The database refused the change. Nothing was written. Propose it again once what stopped it is fixed, if it is still wanted.", change.id);
    assert!(pane.contains(&format!("<div class=\"msgbox\"><span id=\"tell\">{message}</span><button class=\"btn sm\" type=\"button\" data-copy=\"{message}\" data-copy-label=\"Message for the agent\"")), "{pane}");
    let small = &pane[pane.rfind("<p class=\"b-sm\">").expect("the reason")..];
    assert!(!pane.contains("reason-code") && words(small).starts_with("The database refused the change: duplicate key value"), "Chopmark's reason is not drawn as the agent's: {small}");
    // A reason with no short cause: Chopmark's own words.
    change.status_reason = Some("x".repeat(200));
    let (pane, _) = crate::detail::detail_pane(&service.view(&change), &context(None, true, None, None));
    assert!(pane.contains("<h3 id=\"bnH\">Not applied. Something stopped the write before it committed.</h3>"));
}

#[test]
fn u5_cannot_decide_has_its_chip_its_bar_its_timeline_and_a_short_banner_with_what_chopmark_found_to_copy() {
    let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000001f0", Status::Unknown, "2026-12-20T00:00:00.000Z");
    change.engine = Some(crate::engine::MYSQL.into());
    change.status_reason = Some("Unknown. Chopmark cannot decide this from the database: recovery read chopmark.applied several rounds in a row; the row holds neither its value from before the change nor the value after it.".into());
    let service = service_with(FakeEngine::default());
    let view = service.view(&change);
    let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, None, None));
    assert!(pane.contains(&format!("<span class=\"chip warn\">{}Cannot decide</span>", crate::app::icon::WARN_SM)), "{pane}");
    assert!(pane.contains("<b>Chopmark cannot decide this from the database.</b> A person must look.") && !pane.contains("Checking"), "{pane}");
    assert!(pane.contains("Chopmark cannot decide this from the database. A person must look</span></li>"), "the Timeline");
    let banner = &pane[pane.find("<section class=\"banner warn\" aria-labelledby=\"bnH\">").unwrap()..];
    let banner = &banner[..banner.find("</section>").unwrap()];
    let own = words(&banner[..banner.find("<div class=\"msgbox\">").unwrap()]);
    assert!(own.chars().count() <= 400 && own.contains("Do not ask the agent to propose it again"), "{} characters: {own}", own.chars().count());
    let found = "Recovery read chopmark.applied several rounds in a row; the row holds neither its value from before the change nor the value after it.";
    assert!(banner.contains(&format!("<div class=\"msgbox\"><span>{found}</span><button class=\"btn sm\" type=\"button\" data-copy=\"{found}\" data-copy-label=\"What Chopmark found\"")), "{banner}");
}

#[test]
fn u6_a_mysql_inserts_receipt_offers_no_undo_and_says_why() {
    let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000001f1", Status::Applied, "2026-12-20T00:00:00.000Z");
    change.engine = Some(crate::engine::MYSQL.into());
    change.action = Some(crate::model::Action::Insert);
    change.execution = Some(crate::model::Execution { outcome: "applied".into(), transaction_id: String::new(), transaction_time: "2026-12-20 00:00:01.000000".into(), row_digests: vec![], learned_from: "commit reply".into() });
    let service = service_with(FakeEngine::default());
    let (pane, _) = crate::detail::detail_pane(&service.view(&change), &context(None, true, None, None));
    if pane.contains("class=\"receipt") {
        assert!(!pane.contains("Undo Chopmark change") && !pane.contains("data-copy-label=\"Undo request\""), "{pane}");
        assert!(pane.contains(crate::detail::MYSQL_INSERT_NO_UNDO));
    }
    assert!(crate::detail::MYSQL_INSERT_NO_UNDO.contains("cannot be undone") && crate::detail::MYSQL_INSERT_NO_UNDO.contains("MySQL") && crate::detail::MYSQL_INSERT_NO_UNDO.contains("insert"));
}

#[test]
fn u8_the_agent_page_says_why_a_known_refusal_was_refused_in_chopmarks_own_words_only() {
    let undo = "Rows cannot be deleted from app.customers: Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one. Undoing this insert would delete its rows. Nothing was proposed.";
    assert_eq!(crate::agent::refusal_gist(undo), Some("undoing it would delete rows, and MySQL takes no deletes in this build"));
    // Anything else, a read's error text with values among it: nothing of it is kept.
    assert_eq!(crate::agent::refusal_gist("The database refused the query: column \"secret value\" does not exist"), None);
}

// ---- Addenda 2 to 4: X1 to X4, X6, Y1 ----------------------------------------------------------

#[tokio::test]
async fn x3_while_deciding_is_off_a_change_that_still_waits_is_answered_nothing_was_decided_and_any_other_what_happened_to_it() {
    // Ruling X3 of the page states, above the engines: the service reads the change first, and
    // says "nothing was decided" (Off) only of a change that still waits.
    let service = service_with(FakeEngine { saves_attempt: true, ..Default::default() });
    let AnyEngine::Test(fake) = service.engine_for_tests() else { panic!("the test adapter") };
    let waiting = pending(&service, "00000000-0000-4000-8000-0000000004a0", crate::engine::fake::TEST);
    let applied_one = pending(&service, "00000000-0000-4000-8000-0000000004a1", crate::engine::fake::TEST);
    *fake.outcome.lock().unwrap() = Some(applied());
    assert_eq!(service.approve(&applied_one.id, &applied_one.digest).await.map(|c| c.status).ok(), Some(Status::Applied));
    service.set_deciding_off(Some(DecidingOff::NotReachable));
    assert!(matches!(service.approve(&waiting.id, &waiting.digest).await, Err(Decision::Off(DecidingOff::NotReachable))));
    assert!(matches!(service.reject(&waiting.id, &waiting.digest, None).await, Err(Decision::Off(DecidingOff::NotReachable))));
    match service.approve(&applied_one.id, &applied_one.digest).await {
        Err(Decision::Conflict(said)) => assert_eq!(said, "This change is applied; only a pending change can be approved."),
        other => panic!("an applied change was answered {:?}", other.map(|c| c.status)),
    }
    assert_eq!(fake.applies.load(std::sync::atomic::Ordering::SeqCst), 1, "one attempt in all");
    assert_eq!(service.store.get(&waiting.id).unwrap().unwrap().status, Status::Pending);
}

#[test]
fn x1_y1_only_the_writers_half_of_the_health_check_turns_deciding_off() {
    use crate::app::Health;
    let refused = crate::engine::SessionsRefused { note: "n".into(), server: "s".into() };
    // The writer answers: deciding is on, whatever the reader's half found.
    for reader in [Some(true), Some(false), None] {
        assert_eq!(crate::web::deciding_off(&Health::after(None, Ok(2), reader, 1)), None, "{reader:?}");
    }
    // The writer gets no answer, or its login is refused: not reachable. serve refuses its sessions: refused.
    for reader in [Some(true), Some(false), None] {
        let down = Health::after(None, Err(crate::engine::PingFailed::NoAnswer("x".into())), reader, 1);
        assert_eq!(crate::web::deciding_off(&down), Some(DecidingOff::NotReachable));
        let off = Health::after(None, Err(crate::engine::PingFailed::Refused(refused.clone())), reader, 1);
        assert_eq!(crate::web::deciding_off(&off), Some(DecidingOff::Refused));
        assert!(!down.reader_locked_out() && !off.reader_locked_out(), "the reader's state is said only while the writer answers");
    }
}

#[test]
fn x1_y1_the_postgres_reader_check_says_no_only_for_a_login_the_server_refused() {
    let db = |code: &str| crate::pg::PgError::Db(crate::pg::DbError { severity: "FATAL".into(), code: code.into(), message: "m".into(), detail: None });
    // A wrong password, a role that may not log in or a pg_hba.conf line; no CONNECT; a connection limit.
    for code in ["28P01", "28000", "42501", "53300"] {
        assert!(crate::pg::login_refused(&db(code)), "{code}");
    }
    // A session ended after it logged in (as the reader may end its own), no answer, serve's own refusal.
    for e in [db("57P01"), db("08006"), crate::pg::PgError::Lost("no answer".into()), crate::pg::PgError::Refused("version".into())] {
        assert!(!crate::pg::login_refused(&e), "{e:?}");
    }
}

fn database_view<'a>(db: &'a crate::model::DatabaseIdentity, health: Option<&'a crate::app::Health>, tables: Result<&'a crate::engine::Described, &'a str>, commands: &'a crate::setup::Commands) -> crate::setup::DatabaseView<'a> {
    crate::setup::DatabaseView {
        database: db,
        words: crate::engine::words::words_for(None),
        health,
        tables,
        writer_role: "chopmark_writer",
        reader_role: "chopmark_reader",
        marker_note: None,
        max_rows: 1000,
        max_pending: 25,
        commands,
        now_ms: crate::util::now_ms(),
        lock: "",
    }
}

#[test]
fn x2_the_database_page_and_the_first_run_say_the_reader_cannot_log_in_and_that_deciding_works() {
    let health = crate::app::Health::after(None, Ok(2), Some(false), crate::util::now_ms());
    let db = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable").database;
    let commands = crate::setup::Commands { init: "chopmark init".into(), connect: "chopmark init --client claude --replace".into(), change: "chopmark init --replace".into(), asks_tables: false };
    let page = crate::setup::database_page(&database_view(&db, Some(&health), Err(crate::web::READER_TABLES), &commands));
    let banner = &page[page.find("<section class=\"banner warn\" aria-labelledby=\"rdH\">").expect("the banner")..];
    let banner = banner_words(&banner[..banner.find("</section>").unwrap()]);
    assert_eq!(
        banner,
        "Chopmark's reading role cannot log in. The database refused the login of chopmark_reader, the role the agent reads as. Until it can log in, the agent cannot read the tables. Approving and rejecting work as before: changes are written as chopmark_writer. Find out what changed for that role: its password, whether it may log in, or the database's rules for logins."
    );
    assert!(page.contains("<div class=\"fact-v warn\"><span class=\"mono\"><span class=\"name\">chopmark_reader</span></span></div>"), "the reader's fact in amber");
    assert!(page.contains("Chopmark could not read the tables just now: Chopmark&#39;s reading role cannot log in. Reload this page to try again."), "{page}");
    assert!(page.contains("Reader cannot log in</span><span>since ") && page.contains(" · you can still decide</span>") && !page.contains("Connected</span>"), "the status line says the state, as for refused sessions");
    let meta = &page[page.find("<div class=\"d-meta\">").unwrap()..];
    assert!(words(&meta[..meta.find("</div>").unwrap()]).chars().count() <= 80, "one short line beside the chip");
    assert!(!page.contains("not reachable") && !page.contains("Restart serve"), "{page}");
    // The reader logs in: no banner, the fact as before.
    let fine = crate::app::Health::after(None, Ok(2), Some(true), crate::util::now_ms());
    let page = crate::setup::database_page(&database_view(&db, Some(&fine), Err("x"), &commands));
    assert!(!page.contains("rdH") && page.contains("<div class=\"fact-v\"><span class=\"mono\"><span class=\"name\">chopmark_reader</span></span></div>"));
    // The first run: an agent connected now could not read.
    let shell = crate::app::Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: crate::app::Place::Inbox, health: Some(health), ends: None, agent: crate::app::AgentSide::default(), try_href: None };
    let first = crate::setup::first_run_split(&shell, "http://localhost:7420/mcp", &commands);
    assert!(first.contains("<span><span class=\"mono\"><span class=\"v\">app</span></span>: Chopmark's reading role cannot log in</span>") && !first.contains("is connected"), "{first}");
}

#[test]
fn x6_every_kind_of_refusal_serve_makes_has_its_short_reason_and_the_databases_own_text_has_none() {
    use crate::agent::refusal_gist as gist;
    // The ten refused calls of the refactor proof's Agent page (REF-4), as their answers said them.
    let captured = [
        ("The database refused the query: syntax error at or near \"DELETE\" (SQLSTATE 42601).", None),
        ("The database refused the query: syntax error at or near \"SELEC\" (SQLSTATE 42601).", None),
        ("Table \"public.nope\" was not given to Chopmark. Use describe to see the tables it was given.", Some("the table was not given to Chopmark")),
        ("Operation 1: public.customers has no column \"nope\".", Some("a column the table does not have")),
        ("Operation 1: \"name\" is not a primary key column of public.customers. The primary key is (id).", Some("the key did not match the table's primary key")),
        ("Give at least one operation.", Some("no operation was given")),
        ("Table public.audited is not supported: trigger \"audited_touch\" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release.", Some("the table does not take this change in this build")),
        ("No row of public.customers has exactly the primary key text [\"9\"]. Give keys as the text Postgres shows for them.", Some("no row has that key")),
        ("No such change.", Some("no change has that id")),
        ("Only an applied change can be undone; this one is pending.", Some("only an applied change can be undone")),
    ];
    for (said, expected) in captured {
        assert_eq!(gist(said), expected, "{said}");
    }
    // Each kind, from the words serve uses (one example each).
    let kinds = [
        ("Chopmark is already doing 4 things in the database for the agent, the most it does at once. Try again when one has finished.", "Chopmark was already doing as much for the agent as it does at once"),
        ("25 changes are waiting for review, the most Chopmark keeps. A person must approve or reject one before the agent proposes another.", "as many changes are waiting as Chopmark keeps"),
        ("The changes waiting for review would hold 9 bytes with this one (3 bytes), more than the limit of 8 bytes. A person must approve or reject some first, or the agent can split this change.", "the changes waiting would hold more bytes than Chopmark keeps"),
        ("Insert previews have taken 9 numbers from sequences in the last hour, and this one would take 2 more, past the limit of 10 (maxSequenceValuesPerHour): Postgres does not give a sequence's numbers back when a preview rolls back. Try again in 3 minutes. Nothing was proposed.", "previews took as many sequence numbers this hour as they may"),
        ("Give the change id.", "no change id was given"),
        ("Rows cannot be deleted from app.t: Deletes are not possible on MySQL in this release. Undoing this insert would delete its rows. Nothing was proposed.", "undoing it would delete rows, and MySQL takes no deletes in this build"),
        ("Rows cannot be deleted from app.t: Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one. Nothing was proposed.", "MySQL takes no deletes in this build"),
        ("Chopmark does not hold the rows as this change wrote them, so it cannot check that they are still true.", "Chopmark does not hold the rows as the change wrote them"),
        ("The change's record holds a table shape Chopmark cannot read (x).", "the change's record cannot be read for an undo"),
        ("This change was reviewed on a MySQL database; this install is set up for Postgres. Nothing was proposed.", "the change was reviewed on another kind of database"),
        ("Stale: the row with primary key [\"1\"] changed since the change was applied: column \"v\" was a and is now b.", "the table changed since the change was applied"),
        (&crate::refusal::parse_reason(None).unwrap_err().0, "the reason was missing or too long"),
        (&crate::engine::rows::too_many_values(20_001), "the change was larger than one change may be"),
        ("Every operation of one change must be the same action: operation 1 is update and operation 2 is insert. Propose them as separate changes.", "the operations mixed actions"),
        ("Operation 2 names the column \"v\" twice.", "an operation was not in the form Chopmark takes"),
        ("Name the table as \"schema.table\".", "the table's name did not name exactly one table"),
        ("Operation 1: \"V\" is the name of the column \"V\" and how Chopmark shows the column v; Chopmark will not guess which one is meant.", "a column's name did not name exactly one column"),
        ("Operation 1: column \"g\" is generated by the database and cannot be set.", "a column cannot take a value that way"),
        ("init did not grant Chopmark's writer role DELETE on public.notes (the table did not support it when init ran, or --actions left it out), so it may not delete from public.notes. To grant it, run chopmark init --replace (with the same --dir). Nothing was proposed.", "init did not grant Chopmark's writer what the change needs"),
        ("Chopmark's roles can now reach more than the tables they were given, so Chopmark refuses: x.", "Chopmark's roles can reach more than init gave them"),
        ("Chopmark will not read its marker tables: x. Nothing was proposed.", "Chopmark's marker tables are not as init made them"),
        ("The preview reached app, which is not the database Chopmark was set up for (app): x. Nothing was proposed.", "the database is not the one Chopmark was set up for"),
        (&format!("{}. Nothing was proposed.", crate::catalog::standby_sentence("app")), "the database is a standby"),
        ("Chopmark will not preview a change here: x. Nothing was proposed.", "Chopmark will not preview a change on this server as it is now"),
        ("The target rows are locked by another session. Try again shortly.", "the rows were locked by another session"),
        ("The table changed while the preview ran: x. Nothing was proposed; try again.", "the table or its rows changed during the preview"),
        ("The before and after images of this change are more than the limit of 10 bytes. Split the change.", "the change's rows were larger than Chopmark keeps"),
        ("The row with primary key [\"1\"] could not be read back after the update.", "the preview did not pass Chopmark's checks"),
        ("Chopmark refused the read: it calls an advisory lock function (pg_advisory_... or pg_try_advisory_...). Chopmark takes advisory locks to apply changes; read does not take them.", "the read calls an advisory lock function"),
        ("Give one SELECT statement.", "the read was not of a form Chopmark takes"),
        ("Chopmark could not connect to the database: password authentication failed for user \"r\" (SQLSTATE 28P01)", "Chopmark could not connect to the database"),
        ("The read did not finish within its time limit of 5000 ms (readTimeoutMs). Chopmark cancelled it and closed the connection.", "the read ran past its time limit"),
        ("Chopmark refused the read: its read-only transaction could not be started (x).", "the read's transaction could not be started"),
        ("Chopmark refused the read: the query changed the setting TimeZone.", "a session setting was not the one Chopmark sets"),
        ("The read was refused: MySQL sent a packet of more than the 100 bytes Chopmark accepts here. Chopmark closed the connection without reading it.", "the read's answer was larger than Chopmark takes"),
    ];
    for (said, expected) in kinds {
        assert_eq!(gist(said), Some(expected), "{said}");
    }
    // The database's own text: the page does not repeat it, and says the agent's answer said why.
    for said in ["The preview failed: deadlock detected", "The read failed: x", "The query failed: x", "Could not read the catalogs: x", "The database refused the change in the preview: x"] {
        assert_eq!(gist(said), None, "{said}");
    }
    // The agent's own words, quoted in a refusal, never name a kind.
    assert_eq!(gist("Table \"Chopmark is already doing\" was not given to Chopmark. Use describe to see the tables it was given."), Some("the table was not given to Chopmark"));
    // Short words of Chopmark's own: no full stop, one line on the Agent page.
    for (_, short) in crate::agent::LEAD_KINDS.iter().chain(crate::agent::KINDS.iter()).chain(crate::agent::LATE_KINDS.iter()) {
        assert!(short.chars().count() <= 72 && !short.ends_with('.') && !short.contains('"'), "{short}");
    }
}
