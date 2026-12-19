// A test adapter (unit tests only): scripted answers, so the core's own checks can be tested
// without a database. It is never compiled into the program.

use super::{ApplyOutcome, Described, Engine, Family, PreviewOptions, Promise, ProposalInput, ReadAnswer, RecoveryOutcome, StartReport, Work};
use crate::config::{Config, Limits};
use crate::model::{Attempt, Change, TableName};
use crate::refusal::Refusal;
use serde_json::Value;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

/// The engine id of the test adapter's records.
pub const TEST: &str = "test";

#[derive(Default)]
pub struct FakeEngine {
    /// What the next preview returns.
    pub preview: Mutex<Option<Result<Change, Refusal>>>,
    /// What the next apply returns.
    pub outcome: Mutex<Option<ApplyOutcome>>,
    /// Whether apply calls `save_attempt` before it returns its outcome.
    pub saves_attempt: bool,
    /// How many applies reached this adapter.
    pub applies: AtomicUsize,
    /// describe, read, preview and undo_proposal panic (the tests of rulings E6 and P1-1).
    pub panics: bool,
    /// The engine id the adapter reports; None: TEST. Ruling P1-1's tests give Postgres's, so
    /// that the core and the MCP layer take the install for a Postgres one.
    pub reports: Option<&'static str>,
}

/// Unit tests only: held by each test that changes the process's panic hook (MySQL's R4-2 test,
/// ruling B7's test), so that two of them never swap hooks under each other.
#[allow(dead_code)]
pub static PANIC_HOOK_TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Unit tests only (ruling P1-1, seam S1 of the test author's rulings): a change record that
/// holds this text makes `ChangeStore::get` panic when it reads it, under `cfg(test)` only, so
/// that a test can make the status tool panic. Nothing of it is in the program.
pub const PANICS_WHEN_READ: &str = "chopmark unit test: the store panics when it reads this record (ruling P1-1)";

impl Engine for FakeEngine {
    fn open(_config: &Config, _limits: &Limits) -> Result<FakeEngine, String> {
        Ok(FakeEngine::default())
    }

    fn id(&self) -> &'static str {
        self.reports.unwrap_or(TEST)
    }

    fn family(&self) -> Family {
        Family::Rows
    }

    fn promise(&self) -> Promise {
        Promise::EveryRowShown
    }

    async fn check_at_start(&self, _config: &Config) -> Result<StartReport, crate::term::Refusal> {
        Err("The test adapter does not start.".into())
    }

    async fn ping(&self, _timeout: Duration) -> Result<Duration, String> {
        Ok(Duration::ZERO)
    }

    async fn describe(&self, _work: Work<'_>, _cancel_when_dropped: bool) -> Result<Described, Refusal> {
        tokio::task::yield_now().await;
        assert!(!self.panics, "a scripted fault in describe");
        Err(Refusal("The test adapter does not describe.".into()))
    }

    async fn read(&self, _work: Work<'_>, _request: &Value) -> Result<ReadAnswer, Refusal> {
        tokio::task::yield_now().await;
        assert!(!self.panics, "a scripted fault in read");
        Err(Refusal("The test adapter does not read.".into()))
    }

    fn parse_proposal(&self, args: &Value, limits: &Limits) -> Result<ProposalInput, Refusal> {
        super::rows::parse_input(args.get("table"), args.get("reason"), args.get("operations"), limits).map(ProposalInput::from)
    }

    async fn preview(&self, _work: Work<'_>, _input: ProposalInput, _options: PreviewOptions, _numbers: &(dyn Fn(u64) -> Result<(), String> + Sync)) -> Result<Change, Refusal> {
        tokio::task::yield_now().await;
        assert!(!self.panics, "a scripted fault in preview");
        self.preview.lock().unwrap().take().unwrap_or_else(|| Err(Refusal("No preview was scripted.".into())))
    }

    fn undo_proposal(&self, _original: &Change, _reason: String) -> Result<(ProposalInput, PreviewOptions), Refusal> {
        assert!(!self.panics, "a scripted fault in undo_proposal");
        Err(Refusal("The test adapter does not undo.".into()))
    }

    async fn apply(&self, _change: &Change, _approver: &str, save_attempt: &mut (dyn FnMut(Attempt) -> Result<(), String> + Send)) -> ApplyOutcome {
        self.applies.fetch_add(1, Ordering::SeqCst);
        if self.saves_attempt
            && let Err(e) = save_attempt(Attempt { started_at: crate::util::now_iso(), transaction_id: Some("1".into()), transaction_time: Some(String::new()), read_back: Some(Vec::new()) })
        {
            return ApplyOutcome::NotApplied(e);
        }
        self.outcome.lock().unwrap().take().unwrap_or_else(|| ApplyOutcome::NotApplied("No outcome was scripted.".into()))
    }

    async fn recover(&self, _change: &Change) -> RecoveryOutcome {
        RecoveryOutcome::Unknown("The test adapter does not recover.".into())
    }

    async fn size_estimate(&self, _object: &TableName, _permit: tokio::sync::OwnedSemaphorePermit) -> Option<i64> {
        None
    }
}
