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

/// What a rejection leaves in a record, to compare one taken in while deciding is off with one
/// taken in while it is on (ruling R2 of the owner's decisions): everything but the id and times.
fn rejection_shape(c: &crate::model::Change) -> (Status, Option<String>, Option<String>, bool, bool, bool, Vec<Status>, Vec<Option<String>>) {
    (
        c.status,
        c.status_reason.clone(),
        c.reject_message.clone(),
        c.authorisation.is_none(),
        c.attempt.is_none(),
        c.execution.is_none(),
        c.history.iter().map(|h| h.status).collect(),
        c.history.iter().map(|h| h.note.clone()).collect(),
    )
}

#[tokio::test]
async fn u2_v4_a_decision_taken_in_while_deciding_is_off_decides_nothing_makes_no_attempt_and_leaves_the_change_waiting() {
    // Ruling R2 of the owner's decisions (21 December 2026): an approval taken in while deciding
    // is off decides nothing, makes no attempt and leaves the change waiting, as ruling U2 had it;
    // a rejection, which needs no database, is taken in and recorded exactly as at any other time,
    // and sends nothing to the database (until R2 it was answered Off and the change kept waiting).
    let engine = FakeEngine { saves_attempt: true, ..Default::default() };
    let service = service_with(engine);
    let AnyEngine::Test(fake) = service.engine_for_tests() else { panic!("the test adapter") };
    let applies = || fake.applies.load(std::sync::atomic::Ordering::SeqCst);
    let pings = || fake.pings.load(std::sync::atomic::Ordering::SeqCst);
    // The rule sits above the engines (V4): a record of any engine, in either state.
    let engines = [crate::engine::fake::TEST, crate::engine::POSTGRESQL, crate::engine::MYSQL];
    for (n, off) in [DecidingOff::NotReachable, DecidingOff::Refused].into_iter().enumerate() {
        for (m, engine) in engines.into_iter().enumerate() {
            let approve_id = format!("00000000-0000-4000-8000-0000000001{n}{m}");
            let reject_id = format!("00000000-0000-4000-8000-0000000002{n}{m}");
            let reference_id = format!("00000000-0000-4000-8000-0000000003{n}{m}");
            // A rejection taken in while deciding is on: what any rejection records.
            let reference = pending(&service, &reference_id, engine);
            let reference = service.reject(&reference.id, &reference.digest, Some("Not now.".into())).await.unwrap_or_else(|_| panic!("{off:?} on {engine}: a rejection while deciding is on"));
            let a = pending(&service, &approve_id, engine);
            let r = pending(&service, &reject_id, engine);
            let before = on_disk(&service, &approve_id);
            service.set_deciding_off(Some(off.clone()));
            let (tried, pinged) = (applies(), pings());
            match service.approve(&a.id, &a.digest).await {
                Err(Decision::Off(said)) => assert_eq!(said, off),
                other => panic!("{off:?} on {engine}: an approval was taken in: {:?}", other.map(|c| c.status)),
            }
            // No attempt: the engine was not asked to apply, and nothing of the change was saved.
            assert_eq!(applies(), tried, "{off:?} on {engine}: an attempt was made");
            assert_eq!(on_disk(&service, &approve_id), before, "{off:?} on {engine}: the approval's record changed");
            let c = service.store.get(&approve_id).unwrap().unwrap();
            assert_eq!((c.status, c.authorisation.is_none(), c.attempt.is_none(), c.execution.is_none()), (Status::Pending, true, true, true), "{approve_id}");
            // The rejection meanwhile: taken in, recorded as one taken in while deciding is on.
            let done = match service.reject(&r.id, &r.digest, Some("Not now.".into())).await {
                Ok(done) => done,
                Err(Decision::Off(_)) => panic!("{off:?} on {engine}: a rejection was answered \"nothing was decided\" (R2: Reject works while deciding is off)"),
                Err(_) => panic!("{off:?} on {engine}: a rejection was refused"),
            };
            assert_eq!(rejection_shape(&done), rejection_shape(&reference), "{off:?} on {engine}: the rejection's answer");
            assert_eq!(rejection_shape(&service.store.get(&reject_id).unwrap().unwrap()), rejection_shape(&reference), "{off:?} on {engine}: the rejection as saved");
            assert_eq!(on_disk(&service, &reject_id)["status"], on_disk(&service, &reference_id)["status"], "{off:?} on {engine}: on disk");
            // Neither decision sent anything to the database: no apply, no session of any kind.
            assert_eq!((applies(), pings()), (tried, pinged), "{off:?} on {engine}: the engine was asked for something");
            // The approval still waits after the rejection.
            assert_eq!(on_disk(&service, &approve_id), before, "{off:?} on {engine}: the approval's record changed");
            service.set_deciding_off(None);
            if engine != crate::engine::fake::TEST {
                continue;
            }
            // Deciding is on again: the approval is decided as usual, applied once; the rejection stands.
            *fake.outcome.lock().unwrap() = Some(applied());
            let done = service.approve(&a.id, &a.digest).await.unwrap_or_else(|_| panic!("{off:?}: approving after the state"));
            assert_eq!((done.status, applies()), (Status::Applied, tried + 1));
            assert_eq!(rejection_shape(&service.store.get(&r.id).unwrap().unwrap()), rejection_shape(&reference), "{off:?}: the rejection after the state");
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
    // Ruling R2 of the owner's decisions (21 December 2026): Approve is greyed with the bar's
    // sentence as its reason, Reject is live, and the sentence says the person can read and reject
    // and that approving waits; asked for the rejection, the page shows its form (until R2 both
    // buttons were greyed in every mode, and the sentence said that deciding waits).
    let live_reject = "<a class=\"btn lg\" href=\"/s/x/changes/00000000-0000-4000-8000-0000000001d0?decide=reject\" data-act=\"reject\" data-keys=\"R\">Reject <kbd class=\"k1\" aria-hidden=\"true\">R</kbd></a>";
    for mode in [None, Some(crate::detail::Mode::Approve)] {
        for refused in [true, false] {
            let cx = context(refused.then(|| note.clone()), false, mode, None);
            let (pane, _) = crate::detail::detail_pane(&view, &cx);
            assert!(!pane.contains("type=\"password\"") && !pane.contains("/approve\"") && !pane.contains("/reject\""), "{mode:?} {refused}: a decision form");
            // The bar offers no way to the approval (the pane's own address keeps ?decide=approve
            // when it was asked for: that is where the page is, not a way to approve).
            let bar = &pane[pane.find("<div id=\"decide\"").expect("the decision bar")..];
            let bar = &bar[..bar.find("</div></div></div></div>").expect("the bar's end")];
            assert!(!bar.contains("decide=approve") && !pane.contains("data-act=\"approve\""), "{mode:?} {refused}: a way to the approval: {bar}");
            let from = pane.find("id=\"offWhy\">").expect("the off bar") + "id=\"offWhy\">".len();
            let sentence = words(&pane[from..from + pane[from..].find("</span></div>").unwrap()]);
            assert!(sentence.chars().count() <= 160, "{sentence}");
            // Ruling R6: the refused bar's sentence fits one line at 1440 (100 characters with the name).
            assert!(sentence.chars().count() <= 100, "{} characters: {sentence}", sentence.chars().count());
            let act = if refused { "refused" } else { "off" };
            assert!(pane.contains(&format!("<div class=\"decide-actions\">{live_reject}<button class=\"btn lg primary\" type=\"button\" aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"{act}\">Approve 0 rows</button></div>")), "{mode:?} {refused}: {pane}");
            assert!(!pane.contains(&format!("data-act=\"{act}\">Reject")), "{mode:?} {refused}: Reject is greyed");
            if refused {
                assert_eq!(sentence, "app: the server's version changed. You can read and reject; approving waits until you restart serve.");
                assert!(!pane.contains("pooler") && !pane.contains("14.12") && !pane.contains("not reachable"), "the long explanation stands on the Database page");
            } else {
                assert_eq!(sentence, "app is not reachable. You can read and reject; approving waits until it is back.");
            }
        }
    }
    // Asked for the rejection while deciding is off: its form with its passphrase field, as at any
    // other time; no approval form, no off bar.
    for refused in [true, false] {
        let cx = context(refused.then(|| note.clone()), false, Some(crate::detail::Mode::Reject), None);
        let (pane, _) = crate::detail::detail_pane(&view, &cx);
        assert!(pane.contains("<form class=\"decide reject\" data-mode=\"reject\" method=\"post\" action=\"/s/x/changes/00000000-0000-4000-8000-0000000001d0/reject\""), "{refused}: {pane}");
        assert!(pane.contains("<label class=\"one\" for=\"passphrase\">Passphrase to reject</label>") && pane.contains("type=\"password\""), "{refused}: the passphrase field");
        assert!(!pane.contains("/approve\"") && !pane.contains("id=\"offWhy\""), "{refused}: {pane}");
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
    // Ruling R52 of the owner's decisions (Addendum 11) changed the start tag found here (it was
    // `<section class="banner warn" aria-labelledby="errH" role="alert">`): the banner also carries
    // the words the page script speaks on load, in data-say.
    let banner = &pane[pane.find("<section class=\"banner warn\" aria-labelledby=\"errH\" role=\"alert\"").expect("the banner")..];
    let head = &banner[..banner.find('>').unwrap()];
    let say = head.split(" data-say=\"").nth(1).map(|s| &s[..s.find('"').unwrap()]).unwrap_or_else(|| panic!("R52: the banner carries no data-say: {head}"));
    assert!(say.starts_with("Nothing was decided.") && say.contains("Nothing was written"), "R52: {say}");
    let banner = banner_words(&banner[..banner.find("</section>").unwrap()]);
    // Ruling R6 of the owner's decisions (21 December 2026): it also says that nothing was written.
    assert_eq!(banner, "Nothing was decided. app: serve must be started again because the server's version changed. Nothing was written, and the change still waits for you.");
    // Ruling R2: "Nothing was decided" is the answer to an approval only, so the second state is
    // asked with Approve too (it was asked with Reject), and says to approve it later.
    let cx = context(None, false, Some(crate::detail::Mode::Approve), Some(crate::detail::BarError::Off(false)));
    let (pane, _) = crate::detail::detail_pane(&view, &cx);
    let banner = &pane[pane.find("<section class=\"banner warn\" aria-labelledby=\"errH\" role=\"alert\"").expect("the banner")..];
    assert!(banner[..banner.find('>').unwrap()].contains(" data-say=\"Nothing was decided. "), "R52: {}", &banner[..banner.find('>').unwrap()]);
    let banner = banner_words(&banner[..banner.find("</section>").unwrap()]);
    assert_eq!(banner, "Nothing was decided. app is not reachable. Nothing was written, and the change still waits for you; approve it when the database is back.");
    // The page answered so holds no approval form: the passphrase is never asked of it.
    assert!(!pane.contains("type=\"password\"") && !pane.contains("/approve\""), "{pane}");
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
    // Ruling R49 of the owner's decisions (Addendum 11) changed the bar asserted here (it was "<b>Chopmark
    // cannot decide this from the database.</b> A person must look."): a short bold lead and the
    // instruction; the banner's title is not repeated in the bar.
    assert!(pane.contains("<b>Cannot decide.</b> Look at the rows, then record what you found.") && !pane.contains("Checking"), "{pane}");
    let bar = &pane[pane.find("<div id=\"decide\"").expect("the decision bar")..];
    assert!(!bar.contains("<b>Chopmark cannot decide this from the database.</b>"), "R49: the bar repeats the banner's title: {bar}");
    assert!(pane.contains("Chopmark cannot decide this from the database. A person must look</span></li>"), "the Timeline");
    let banner = &pane[pane.find("<section class=\"banner warn\" aria-labelledby=\"bnH\">").unwrap()..];
    let banner = &banner[..banner.find("</section>").unwrap()];
    let own = words(&banner[..banner.find("<div class=\"msgbox\">").unwrap()]);
    assert!(own.chars().count() <= 400 && own.contains("Do not ask the agent to propose it again"), "{} characters: {own}", own.chars().count());
    // Ruling R49: the sentence is body text, a <p> with no class as the banner's first paragraph is
    // (it was <p class="b-sm">, with a Reload link after it); no Reload link.
    let at = banner.find("Do not ask the agent to propose it again, or the change may be made twice.").expect("R49: the sentence");
    let p = banner[..at].rfind("<p").expect("R49: its paragraph");
    assert!(banner[p..].starts_with("<p>") && !banner[p..at].contains("b-sm"), "R49: the sentence is not in a <p> with no class: {}", &banner[p..at]);
    assert!(!banner.contains(">Reload</a>"), "R49: the banner holds a Reload link: {banner}");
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
    // Ruling R2 of the owner's decisions (21 December 2026): only an approval is answered so; a
    // rejection of a change that still waits is taken in as at any other time (it was answered
    // Off too), and a change rejected meanwhile is then answered with what happened to it.
    let service = service_with(FakeEngine { saves_attempt: true, ..Default::default() });
    let AnyEngine::Test(fake) = service.engine_for_tests() else { panic!("the test adapter") };
    let waiting = pending(&service, "00000000-0000-4000-8000-0000000004a0", crate::engine::fake::TEST);
    let applied_one = pending(&service, "00000000-0000-4000-8000-0000000004a1", crate::engine::fake::TEST);
    let rejected_one = pending(&service, "00000000-0000-4000-8000-0000000004a2", crate::engine::fake::TEST);
    *fake.outcome.lock().unwrap() = Some(applied());
    assert_eq!(service.approve(&applied_one.id, &applied_one.digest).await.map(|c| c.status).ok(), Some(Status::Applied));
    service.set_deciding_off(Some(DecidingOff::NotReachable));
    assert!(matches!(service.approve(&waiting.id, &waiting.digest).await, Err(Decision::Off(DecidingOff::NotReachable))));
    assert_eq!(service.reject(&rejected_one.id, &rejected_one.digest, None).await.map(|c| c.status).ok(), Some(Status::Rejected), "R2: a rejection is taken in");
    for (c, status) in [(&applied_one, "applied"), (&rejected_one, "rejected")] {
        match service.approve(&c.id, &c.digest).await {
            Err(Decision::Conflict(said)) => assert_eq!(said, format!("This change is {status}; only a pending change can be approved.")),
            other => panic!("an {status} change was answered {:?}", other.map(|c| c.status)),
        }
    }
    match service.reject(&applied_one.id, &applied_one.digest, None).await {
        Err(Decision::Conflict(said)) => assert_eq!(said, "This change is applied; only a pending change can be rejected."),
        other => panic!("a rejection of an applied change was answered {:?}", other.map(|c| c.status)),
    }
    assert_eq!(fake.applies.load(std::sync::atomic::Ordering::SeqCst), 1, "one attempt in all");
    assert_eq!(service.store.get(&waiting.id).unwrap().unwrap().status, Status::Pending);
    assert_eq!(service.store.get(&rejected_one.id).unwrap().unwrap().status, Status::Rejected);
    assert_eq!(service.store.get(&applied_one.id).unwrap().unwrap().status, Status::Applied);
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
    let banner = &banner[..banner.find("</section>").unwrap()];
    // Ruling R5 of the owner's decisions (21 December 2026): after what to find out, that something
    // changed the role; then how to set both roles up again, with this setup's command to copy.
    let code = banner.find("<div class=\"code\">").expect("the banner gives the command");
    assert_eq!(
        banner_words(&banner[..code]),
        "Chopmark's reading role cannot log in. The database refused the login of chopmark_reader, the role the agent reads as. Until it can log in, the agent cannot read the tables. Approving and rejecting work as before: changes are written as chopmark_writer. Find out what changed for that role: its password, whether it may log in, or the database's rules for logins. Something changed it. Then, to set both roles up again, stop serve and run npx chopmark init --replace: it gives both roles new passwords."
    );
    let block = &banner[code..];
    // Ruling R52 of the owner's decisions (Addendum 11) changed the start tag asserted here (it was
    // `<pre tabindex="0" aria-label="The command for this setup">`): a named region.
    let pre = &block[block.find("<pre").expect("the command block")..];
    let pre_head = &pre[..pre.find('>').unwrap()];
    assert!(pre_head.contains(" role=\"region\"") && pre_head.contains(" aria-label=\"The command for this setup\"") && pre_head.contains(" tabindex=\"0\""), "R52: {pre_head}");
    assert!(block.starts_with("<div class=\"code\"><pre ") && pre[pre.find('>').unwrap() + 1..].starts_with("chopmark init --replace</pre>"), "{block}");
    assert!(block.contains("data-copy=\"chopmark init --replace\" data-copy-label=\"The command for this setup\""), "{block}");
    assert!(page.contains("<div class=\"fact-v warn\"><span class=\"mono\"><span class=\"name\">chopmark_reader</span></span></div>"), "the reader's fact in amber");
    // Ruling R5: the table list says the tables cannot be read until the reading role can log in,
    // and not to reload (it said "Chopmark could not read the tables just now: ... Reload this page").
    assert!(page.contains(&format!("<p class=\"cfg\">{}Chopmark cannot read the tables until its reading role can log in.</p>", crate::app::icon::WARN_SM)), "{page}");
    assert!(!page.contains("Reload this page") && !page.contains("could not read the tables just now"), "{page}");
    // Ruling R5: the status chip names the reading role (it said "Reader cannot log in").
    assert!(page.contains("Reading role cannot log in</span><span>since ") && page.contains(" · you can still decide</span>") && !page.contains("Connected</span>"), "the status line says the state, as for refused sessions");
    assert!(!page.contains("Reader cannot log in"), "{page}");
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
        ("Chopmark refused the read: it calls pg_logical_emit_message, which sends a message to the programs that read the database's change stream. Chopmark rolls every read back, but a rollback does not take such a message back.", "the read calls a function that sends a message"),
        ("Chopmark refused the read: it calls pg_cancel_backend, which stops the statement another session of the same role is running.", "the read calls a function that ends or stops another session"),
        ("Chopmark does not undo this change: its record was changed after it was made, so the values it holds may not be the ones that were there before. Nothing was proposed.", "the change's record was changed after it was made"),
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

// ---- Addendum 8 of the owner's decisions (22 December 2026): R28 to R30, after the audit of the
// close and reject paths (R2-audit-close-and-reject.md, A16-2, A16-3, A16-4, A16-9). These read the
// drawing functions and the view, whose names stay; the conformance cases are close-words.test.ts
// (MySQL) and the R30 cases of both close-unknown files. R27 (A16-1) has no seam here: the test
// adapter gives one fixed recovery outcome, so its cases are close-outage.test.ts on both engines.

/// What a closed change says of recovery (ruling R28).
const NO_LONGER: &str = "Recovery no longer reads this change.";

/// The finding MySQL's recovery writes for a change whose marker row is gone and whose row holds
/// neither value, quoting the row's key, as the auditor's cases had it (A16-3, A16-4).
fn quoting(key: &str) -> String {
    format!(
        "Recovery cannot decide: chopmark.applied holds no marker row for this change, but column v of the row with primary key [\"{key}\"] holds neither its value from before the change nor the value this change writes, so that does not show the change was not applied."
    )
}

const LOOK_MYSQL: &str = "A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not; MySQL's binary log, where it is kept, shows which transactions wrote them.";

/// A MySQL change Chopmark cannot decide, with the pace's own sentences, then `rest`.
fn mysql_cannot(id: &str, rest: &str) -> crate::model::Change {
    let mut change = crate::store::tests::sample(id, Status::Unknown, "2026-12-22T00:00:00.000Z");
    change.engine = Some(crate::engine::MYSQL.into());
    change.status_reason = Some(format!(
        "Unknown. {}: recovery read chopmark.applied (and, where they could decide it, the change's rows) several rounds in a row, and what it read does not show whether the change was written. It looks again less and less often, at most every 5 minutes. {rest}",
        crate::engine::words::CANNOT_DECIDE
    ));
    change.digest = crate::model::change_digest(&change);
    change
}

/// The text of the box of what Chopmark found on a "cannot decide" page.
fn found_box(pane: &str) -> String {
    let at = pane.find("<div class=\"msgbox\"><span>").expect("the box of what Chopmark found") + "<div class=\"msgbox\"><span>".len();
    words(&pane[at..at + pane[at..].find("</span>").unwrap()]).replace("&quot;", "\"").replace("&amp;", "&")
}

#[test]
fn r29_a16_3_text_the_agent_can_choose_never_makes_a_change_cannot_decide_on_either_engine() {
    use crate::engine::words::{CANNOT_DECIDE, cannot_decide};
    // Ruling R29: read from the fixed start of Chopmark's own reason, never from the phrase found
    // anywhere in it. A round's reason that quotes a key holding the phrase is still "Checking".
    let quoted = format!("Unknown. {} {LOOK_MYSQL} Chopmark will try again.", quoting(CANNOT_DECIDE));
    let also = format!("Unknown. Recovery could not connect: Connection terminated unexpectedly ({CANNOT_DECIDE}: chopmark.applied holds no row for this change).");
    for engine in [Some(crate::engine::MYSQL), Some(crate::engine::POSTGRESQL), None] {
        for reason in [&quoted, &also] {
            assert!(!cannot_decide(engine, Some(reason.as_str())), "{engine:?}: {reason}");
        }
    }
    // Chopmark's own forms still say it.
    let mysql_own = mysql_cannot("00000000-0000-4000-8000-0000000005a0", &format!("{} {LOOK_MYSQL}", quoting("plain one")));
    assert!(cannot_decide(Some(crate::engine::MYSQL), mysql_own.status_reason.as_deref()));
    let pg_own = format!("Unknown. {CANNOT_DECIDE}: chopmark.applied holds no row for this change, but Postgres reports the transaction of Chopmark's attempt (7) as committed.");
    assert!(cannot_decide(Some(crate::engine::POSTGRESQL), Some(&pg_own)) && cannot_decide(None, Some(&pg_own)));
    // The page of the "Checking" change: no closing action, the neutral chip.
    let mut checking = crate::store::tests::sample("00000000-0000-4000-8000-0000000005a1", Status::Unknown, "2026-12-22T00:00:00.000Z");
    checking.engine = Some(crate::engine::MYSQL.into());
    checking.status_reason = Some(quoted.clone());
    let service = service_with(FakeEngine::default());
    let view = service.view(&checking);
    assert!(!crate::detail::cannot_decide_view(&view), "{quoted}");
    let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, None, None));
    assert!(!pane.contains("data-act=\"close-"), "a change Chopmark is still settling offers a closing action: {pane}");
    for mode in [crate::model::Recorded::Written, crate::model::Recorded::NotWritten, crate::model::Recorded::Dismissed] {
        let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, Some(crate::detail::Mode::Close(mode)), None));
        assert!(!pane.contains("/close\""), "{mode:?}: the close form of a change Chopmark is still settling");
    }
}

#[test]
fn r29_a16_4_a_key_holding_the_words_of_looking_again_removes_none_of_chopmarks_findings_from_the_box() {
    // Ruling R29: Chopmark's own sentences are removed by exact match of the whole fixed sentence; a
    // sentence that carries data (a key) is never dropped.
    let service = service_with(FakeEngine::default());
    for (n, key) in ["pk keeps looking", "pk less and less often", "pk looks again", "It looks again less and less often, at most every 5 minutes."].into_iter().enumerate() {
        let change = mysql_cannot(&format!("00000000-0000-4000-8000-0000000005b{n}"), &format!("{} {LOOK_MYSQL}", quoting(key)));
        let (pane, _) = crate::detail::detail_pane(&service.view(&change), &context(None, true, None, None));
        let found = found_box(&pane);
        assert!(found.contains(&quoting(key)), "{key}: the box leaves out the finding that quotes the key: {found}");
        assert!(found.contains(LOOK_MYSQL), "{key}: {found}");
        // The pace's own sentence, said by Chopmark and not inside a key, stays out (ruling R6).
        let outside = found.replace(&quoting(key), "");
        assert!(!outside.contains("It looks again less and less often, at most every 5 minutes."), "{key}: {found}");
    }
}

#[test]
fn r28_a16_2_a_closed_change_does_not_say_chopmark_will_try_again_and_says_recovery_no_longer_reads_it() {
    let service = service_with(FakeEngine::default());
    let taken = format!("Recovery cannot decide: the cells this change writes in its rows hold its after values, but chopmark.applied holds no marker row for it: the change may have been written and its marker row taken away since, or someone else may have written the same values. {LOOK_MYSQL} Chopmark will try again.");
    let emptied = format!(
        "Recovery cannot decide: chopmark.applied does not hold the row init put in it to mark it as Chopmark's marker table (the table was emptied, made again or replaced), so its having no row for this change does not show that the change was not applied. {LOOK_MYSQL} If chopmark.applied was emptied or replaced by mistake, putting back its rows as they were just before that lets Chopmark decide. Chopmark will try again."
    );
    for (n, rest) in [taken, emptied].iter().enumerate() {
        for (m, recorded) in [crate::model::Recorded::Written, crate::model::Recorded::NotWritten, crate::model::Recorded::Dismissed].into_iter().enumerate() {
            let mut change = mysql_cannot(&format!("00000000-0000-4000-8000-0000000005c{n}{m}"), rest);
            change.closed = Some(crate::model::Closed { recorded, at: "2026-12-22T01:00:00.000Z".into() });
            let view = service.view(&change);
            let said = view.status_reason.clone().unwrap_or_default();
            let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, None, None));
            let page = words(&pane);
            for (place, text) in [("the agent's status_reason", said.as_str()), ("the page", page.as_str())] {
                for gone in ["Chopmark will try again", "putting back its rows as they were just before that lets Chopmark decide", "looks again less and less often"] {
                    assert!(!text.contains(gone), "{recorded:?}: {place} still says {gone:?}: {text}");
                }
                assert!(text.contains(NO_LONGER), "{recorded:?}: {place} does not say {NO_LONGER:?}: {text}");
            }
            // What recovery found stays, for the person and the agent.
            assert!(said.contains("chopmark.applied"), "{said}");
        }
    }
}

#[test]
fn r30_a16_9_the_two_recording_buttons_say_what_they_record() {
    let service = service_with(FakeEngine::default());
    let change = mysql_cannot("00000000-0000-4000-8000-0000000005d0", &format!("{} {LOOK_MYSQL}", quoting("plain one")));
    let view = service.view(&change);
    for (recorded, button) in [(crate::model::Recorded::Written, "Record: it was written"), (crate::model::Recorded::NotWritten, "Record: it was not written")] {
        let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, Some(crate::detail::Mode::Close(recorded)), None));
        let at = pane.find("<button type=\"submit\"").unwrap_or_else(|| panic!("{recorded:?}: no submit button: {pane}"));
        let submit = &pane[at..at + pane[at..].find("</button>").unwrap()];
        // Its words, the keycap (<kbd>) left out.
        let without_key = submit.split("<kbd").next().unwrap_or(submit);
        assert_eq!(words(without_key), button, "{recorded:?}: {submit}");
        assert!(!pane.contains("Record it"), "{recorded:?}");
    }
}

// ---- Addendum 11 of the owner's decisions (four reviews of the new screens, 22 December 2026): R47,
// R48, R52 (the closing forms), R54, R55. The conformance cases are the Addendum 11 cases of both
// close-unknown files; these read the drawing functions.

const ACTS: [(crate::model::Recorded, &str, &str, &str); 3] = [
    (crate::model::Recorded::Written, "A person recorded that it was written", "The agent is told that it was written and not to propose it again.", "btn lg primary"),
    (crate::model::Recorded::NotWritten, "A person recorded that it was not written", "The agent is told that it was not written, and to propose it again only if you ask.", "btn lg danger"),
    (crate::model::Recorded::Dismissed, "A person dismissed it without recording whether it was written", "The agent is told not to propose it again and to ask you what you want.", "btn lg"),
];

#[test]
fn r47_a_closed_changes_banner_says_the_act_and_its_date_what_chopmark_knows_and_what_the_agent_is_told() {
    let service = service_with(FakeEngine::default());
    let at = "2026-12-22T01:00:00.000Z";
    let when = crate::app::full_time(at);
    for (m, (recorded, lead, told, _)) in ACTS.into_iter().enumerate() {
        let mut change = mysql_cannot(&format!("00000000-0000-4000-8000-0000000005e{m}"), &format!("{} {LOOK_MYSQL}", quoting("plain one")));
        change.closed = Some(crate::model::Closed { recorded, at: at.into() });
        let (pane, _) = crate::detail::detail_pane(&service.view(&change), &context(None, true, None, None));
        let banner = &pane[pane.find("<section class=\"banner").expect("the banner")..];
        let banner = &banner[..banner.find("</section>").unwrap()];
        let own = banner_words(&banner[..banner.find("<p class=\"msg-l\">").unwrap_or(banner.len())]);
        let want = format!("{lead} on {when}. Chopmark could not decide this from the database, so it has no receipt and counts as neither applied nor not applied. {told}");
        assert!(own.starts_with(&want), "{recorded:?}: the banner says {own:?}, not {want:?} first");
        // The sentence of what the agent is told is true to its next step.
        let next = crate::view::closed_next_step(recorded);
        match recorded {
            crate::model::Recorded::Written => assert!(next.starts_with("Do not propose this change again") && next.contains("recorded that it was written"), "{next}"),
            crate::model::Recorded::NotWritten => assert!(next.contains("recorded that it was not written") && next.contains("Propose it again only if the person asks for it"), "{next}"),
            crate::model::Recorded::Dismissed => assert!(next.starts_with("Do not propose this change again") && next.contains("Ask the person what they want"), "{next}"),
        }
        // The Timeline's last entry has the banner's subject.
        let tl = &pane[pane.rfind("<span class=\"tl-x\">").expect("the Timeline")..];
        let tl = words(&tl[..tl.find("</span></li>").unwrap()]);
        assert_eq!(tl.trim_end_matches('.'), lead, "{recorded:?}: the Timeline");
        assert!(!pane.contains("<b>You</b> recorded") && !pane.contains("<b>You</b> closed"), "{recorded:?}");
    }
}

#[test]
fn r48_r52_r54_the_closing_steps_dismiss_is_one_verb_each_form_says_it_is_recording_and_the_submits_take_their_weight() {
    let service = service_with(FakeEngine::default());
    let change = mysql_cannot("00000000-0000-4000-8000-0000000005f0", &format!("{} {LOOK_MYSQL}", quoting("plain one")));
    let view = service.view(&change);
    for (recorded, _, _, class) in ACTS {
        let (pane, _) = crate::detail::detail_pane(&view, &context(None, true, Some(crate::detail::Mode::Close(recorded)), None));
        let form = &pane[pane.find("<form class=\"decide").expect("the close form")..];
        let form = &form[..form.find("</form>").unwrap()];
        let head = &form[..form.find('>').unwrap()];
        // Ruling R52: the same "working" feedback as an approval.
        assert!(head.contains(" data-writing=\"Recording…\"") && head.contains(" data-say-writing=\"Recording.\""), "{recorded:?}: {head}");
        // Ruling R54: the submit's weight.
        let at = form.find("<button").expect("the submit");
        let button = &form[at..at + form[at..].find('>').unwrap()];
        assert!(button.contains("type=\"submit\"") && button.contains(&format!("class=\"{class}\"")), "{recorded:?}: {button}");
        assert!(!pane.contains("Close it"), "{recorded:?}: R48");
        if recorded == crate::model::Recorded::Dismissed {
            // Ruling R48: its button reads "Dismiss"; its step says what dismissing does and what the agent is told.
            let submit = &form[at..at + form[at..].find("</button>").unwrap()];
            assert_eq!(words(submit.split("<kbd").next().unwrap_or(submit)), "Dismiss", "{submit}");
            let before = words(&form[..form.find("type=\"password\"").unwrap()]);
            for said in ["Dismissing closes it without recording whether it was written.", "The agent is told not to propose it again and to ask you what you want.", "Passphrase to dismiss it"] {
                assert!(before.contains(said), "R48: the Dismiss step does not say {said:?}: {before}");
            }
        }
    }
    // Ruling R48: what is said after a dismissal.
    assert!(crate::detail::closed_say(crate::model::Recorded::Dismissed).starts_with("Dismissed."), "{}", crate::detail::closed_say(crate::model::Recorded::Dismissed));
}

#[test]
fn r55_a_closed_changes_chip_is_the_neutral_chip_and_reads_cannot_decide() {
    let service = service_with(FakeEngine::default());
    let mut change = mysql_cannot("00000000-0000-4000-8000-0000000005f1", &format!("{} {LOOK_MYSQL}", quoting("plain one")));
    change.closed = Some(crate::model::Closed { recorded: crate::model::Recorded::Written, at: "2026-12-22T01:00:00.000Z".into() });
    let (pane, _) = crate::detail::detail_pane(&service.view(&change), &context(None, true, None, None));
    let meta = &pane[pane.find("<div class=\"d-meta\"").expect("the status line")..];
    let meta = &meta[..meta.find("</div>").unwrap()];
    let chip = &meta[meta.find("<span class=\"chip").expect("the chip")..];
    assert!(chip.starts_with("<span class=\"chip\">"), "R55: {chip}");
    assert!(words(&chip[..chip.find("</span>").unwrap()]).ends_with("Cannot decide"), "{chip}");
}
