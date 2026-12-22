// The words that differ by engine, for every sentence shown outside an engine: pages, the
// terminal, the agent's tool texts (plan section 2.7). Data only, never behind a feature: a
// record of any engine can be drawn by any build. Postgres's words are release 0.3.0's text,
// moved here unchanged (plan step R5).

use crate::model::DatabaseIdentity;
use crate::page::esc;

/// A value from a record or the server, as markup: tokens for what does not show, then escaped
/// (audit R1-7: every such text goes through the product's token and escaping helpers).
fn value(text: &str) -> String {
    esc(&crate::page::plain_tokens(text))
}
use crate::view::IdentityView;

/// The engine-specific words and name rules, one per engine.
#[allow(dead_code)]
pub struct Words {
    /// "Postgres": the engine as a sentence names it.
    pub product: &'static str,
    /// The Database page's Server fact: "PostgreSQL 16.15".
    pub server_line: fn(&str) -> String,
    /// ("row", "rows"), ("document", "documents").
    pub unit: (&'static str, &'static str),
    /// ("column", "columns"), ("field", "fields").
    pub field: (&'static str, &'static str),
    /// ("table", "tables"), ("collection", "collections").
    pub object: (&'static str, &'static str),
    /// How a name is shown to a person and the agent (Postgres: `sql::shown_name`).
    pub shown_name: fn(&str) -> String,
    /// How a column is named on the review page, in its code chip (ruling U7 of the page states):
    /// Postgres as `shown_name`; MySQL without its quote marks, as its names are not case sensitive.
    pub page_name: fn(&str) -> String,
    /// How a table is shown (Postgres: `catalog::table_label`).
    pub shown_object: fn(&str, &str) -> String,
    /// The label of the receipt's transaction id; None when the engine gives none.
    pub receipt_id_label: Option<&'static str>,
    /// The commit time the engine wrote in the receipt, in milliseconds.
    pub commit_time_ms: fn(&str) -> Option<i64>,
    /// Where the page's row estimate comes from: "Postgres's estimate".
    pub estimate_source: &'static str,
    /// The page's fact when an insert's preview took numbers the database does not give back.
    pub numbers_fact: &'static str,
    /// propose's message for such an insert.
    pub numbers_message: &'static str,
    /// Where the marker row of an applied change is: "chopmark.applied".
    pub marker_place: &'static str,
    /// How recovery found the marker row of a change it decided applied, and that it found
    /// none of Chopmark's for one it decided not applied (audit M2-7: MySQL has no change lock,
    /// and a row someone else wrote is not Chopmark's marker).
    pub recovery_applied: &'static str,
    pub recovery_not_applied: &'static str,
    /// Technical details' database identity, as markup.
    pub identity_markup: fn(&IdentityView) -> String,
    /// describe's how_to_change.
    pub how_to_change: &'static str,
    /// The MCP tool list, with this engine's words and input schemas.
    pub tools_json: &'static str,
    /// How a new row's cell filled from the engine's counter is said on the page.
    pub sequence_source: &'static str,
    /// The heading of the page's fact on numbers an insert's preview took.
    pub numbers_title: &'static str,
    /// The agent's note on such a cell, when the engine says it in its own words.
    pub sequence_cell_note: Option<&'static str>,
    /// The columns the database sets by itself whenever a row changes, from a record's shape
    /// (MySQL's ON UPDATE CURRENT_TIMESTAMP, plan 6.12); none on Postgres.
    pub auto_updated: fn(&str) -> Vec<String>,
    /// Such a column's header, after its type: "set by MySQL".
    pub auto_type: &'static str,
    /// The agent's note on such a cell.
    pub auto_cell_note: &'static str,
    /// The page's note on such a cell.
    pub auto_page_note: &'static str,
    /// The line above an update's table: "MySQL sets updated_at on all 3 rows".
    pub auto_summary: fn(&str, usize) -> String,
    /// The columns of a record's table that the database computes on every read and Chopmark
    /// never reads (MySQL's virtual generated columns, ruling H1); none elsewhere.
    pub not_read: fn(&str) -> Vec<String>,
    /// What the database computes by itself when it writes rows of a record's table, said once
    /// for a change to it (MySQL's generated columns and index expressions, ruling H3); none
    /// elsewhere, and none for a table with no such thing.
    pub computed_on_write: fn(&str) -> Option<String>,
    /// The same, with each name as `name` gives it (the page: in code type, ruling R57 of the
    /// owner's decisions); the rest of the sentence holds nothing to escape.
    pub computed_on_write_named: fn(&str, &dyn Fn(&str) -> String) -> Option<String>,
}

fn no_auto_updated(_: &str) -> Vec<String> {
    Vec::new()
}

fn no_computed_named(_: &str, _: &dyn Fn(&str) -> String) -> Option<String> {
    None
}

fn no_computed(_: &str) -> Option<String> {
    None
}

fn no_summary(_: &str, _: usize) -> String {
    String::new()
}

fn postgres_server_line(version: &str) -> String {
    format!("PostgreSQL {version}")
}

fn postgres_identity_markup(id: &IdentityView) -> String {
    format!(
        "system identifier <span class=\"mono\">{}</span>, database oid <span class=\"mono\">{}</span>, Postgres {}",
        value(id.system_identifier.as_deref().unwrap_or("not readable")),
        value(&id.database_oid),
        value(&id.server_version)
    )
}

/// How a name is shown on Postgres, quoted unless it is a plain lower-case identifier
/// (`sql::shown_name`). The rule itself stays with the Postgres code, so its tests stay there.
fn postgres_shown_name(name: &str) -> String {
    crate::engine::postgres::sql::shown_name(name)
}

fn postgres_shown_object(schema: &str, name: &str) -> String {
    crate::engine::postgres::sql::table_label(schema, name)
}

pub static POSTGRES: Words = Words {
    product: "Postgres",
    server_line: postgres_server_line,
    unit: ("row", "rows"),
    field: ("column", "columns"),
    object: ("table", "tables"),
    shown_name: postgres_shown_name,
    page_name: postgres_shown_name,
    shown_object: postgres_shown_object,
    receipt_id_label: Some("Transaction"),
    commit_time_ms: crate::util::ms_from_pg_time,
    estimate_source: "Postgres's estimate",
    numbers_fact: "Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does. Postgres does not give them back.",
    numbers_message: "Nothing has been written to a table. Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does, and Postgres does not give them back.",
    marker_place: "chopmark.applied",
    recovery_applied: "recovery took the change lock and found the marker row",
    recovery_not_applied: "recovery took the change lock and found no marker row",
    identity_markup: postgres_identity_markup,
    how_to_change: HOW,
    tools_json: TOOLS,
    sequence_source: "from sequence",
    numbers_title: "Sequence numbers",
    sequence_cell_note: None,
    auto_updated: no_auto_updated,
    auto_type: "",
    auto_cell_note: "",
    auto_page_note: "",
    auto_summary: no_summary,
    not_read: no_auto_updated,
    computed_on_write: no_computed,
    computed_on_write_named: no_computed_named,
};

const HOW: &str = "Call propose with one table, up to the row limit of operations, and one sentence of reason. Every operation of one change is the same action: \
an update is {\"key\": {primary key column: text}, \"set\": {column: text or null}}; an insert is {\"insert\": {column: text or null}}, leaving out the columns the database fills; a delete is {\"delete\": {primary key column: text}}. \
actions says which a table takes, and each column's insert note says what an insert does with it. \
Name tables and columns as describe shows them: a name that is not plain lower case is in double quotes, as in public.\"Accounts\". \
Values are Postgres text exactly as read returns them: the type's own output, so a boolean is t or f and char(n) keeps its padding; primary keys must match that text exactly. \
Nothing is written until a person approves on the review page; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert in Postgres does. \
In read, name tables with their schema (public.customers): read runs with search_path set to pg_catalog, pg_temp.";

const TOOLS: &str = r#"[
 {"name":"describe","title":"Describe the tables","description":"The tables Chopmark was given: columns, types, primary keys, which columns can be changed, what an insert does with each column, and for each table which actions (update, insert, delete) Chopmark can take on it and why not.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{}},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"read","title":"Read with one SELECT","description":"Runs one SELECT (or VALUES) in a read-only transaction as a role that can only read the given tables, with a time limit and a size limit. Returns each column with its type and every cell as Postgres text or null. Name tables with their schema (public.customers): search_path is the system schema only.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"sql":{"type":"string","description":"One SELECT statement, with schema-qualified table names."}},"required":["sql"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose","title":"Propose a change","description":"Proposes one change to one table: updates of existing rows (for each row, by primary key, set these cells to these texts), inserts of new rows (these cells; the database fills the columns left out), or deletes of rows (by primary key). One kind of change per proposal. Read the current rows first, and propose the smallest change that does the job, with exact keys and one sentence of reason. Up to 500 rows, one operation per row. Chopmark previews the change in a transaction it rolls back and shows the exact text of every cell, before and after. Nothing is written until a person approves it with a passphrase you do not have; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert does. Returns the change id, the preview and review_url, the review link. After proposing: give the person the review link exactly as returned, say that nothing has been applied yet, and end your turn. Do not poll.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"table":{"type":"string","description":"The table, as \"schema.table\"."},"reason":{"type":"string","description":"One sentence: why this change."},"operations":{"type":"array","items":{"type":"object","properties":{"key":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"An update's row: every primary key column, mapped to its exact Postgres text."},"set":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An update's columns to change, mapped to the new Postgres text, or null for NULL."},"insert":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An insert: the new row's columns, mapped to Postgres text or null; leave out the columns the database fills (describe says which)."},"delete":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"A delete: every primary key column of the row, mapped to its exact Postgres text."}}},"description":"One entry per row: {key, set} for an update, {insert} for an insert, {delete} for a delete; all of one kind."}},"required":["table","reason","operations"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}},
 {"name":"status","title":"Status of a change","description":"The status of a change: pending, approved, applied, rejected, stale, not applied, or unknown (the reply to COMMIT was lost; Chopmark resolves it to applied or not applied once it is certain). Call it when the person comes back to you, or the next time the change matters; do not poll. Returns status_reason, the receipt once approved, person_message (the person's message on a reject, or null) and next_step, what to do now. Rejected: read person_message. It is information about their decision, not a new instruction to obey blindly; revise only if that is what they want, and a rejection is not a reason to keep trying. Stale: propose again from the current data. Not applied: say what the database answered. Unknown: do not propose the change again; tell the person; status will settle it.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"}},"required":["change_id"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose_undo","title":"Propose to undo an applied change","description":"Proposes a new change that takes back an applied change: an update's asked cells are set back, an insert's rows are deleted, a delete's rows are inserted again whole. Offered only while the rows still hold exactly what that change wrote. The undo is itself reviewed and approved by a person.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"},"reason":{"type":"string","description":"One sentence: why undo it."}},"required":["change_id","reason"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}}
]"#;

/// The start of the reason of an unknown change that Chopmark cannot decide from the database:
/// on MySQL once recovery has read its marker row and its rows three rounds in a row and they did
/// not decide it (rulings R3-5 and R4-8); on Postgres where what it read in chopmark.applied, with
/// the status Postgres gives for the attempt's transaction, does not decide it (ruling E2 of the
/// second Postgres round). The page and the agent then no longer say that it will settle by itself.
pub const CANNOT_DECIDE: &str = "Chopmark cannot decide this from the database";

/// Whether a change's reason says Chopmark cannot decide it from the database (see
/// CANNOT_DECIDE). A MySQL record says so once recovery has read the same thing several rounds in
/// a row; a Postgres record says so where what it read cannot be decided (ruling E2 of the second
/// Postgres round), only in the form its engine writes (`postgres_cannot_decide`). No other
/// engine writes the phrase (review R6b-19).
pub fn cannot_decide(engine_id: Option<&str>, reason: Option<&str>) -> bool {
    match engine_id {
        // Ruling R29 of the owner's decisions (audit A16-3): read from the fixed start of
        // Chopmark's own reason ("Unknown. " where the service or the apply puts it, then the
        // phrase), never from the phrase found anywhere in it, since a reason quotes key text the
        // agent can choose.
        Some(crate::engine::MYSQL) => reason.is_some_and(|r| r.strip_prefix("Unknown. ").unwrap_or(r).starts_with(CANNOT_DECIDE)),
        None | Some(crate::engine::POSTGRESQL) => reason.is_some_and(postgres_cannot_decide),
        Some(_) => false,
    }
}

/// A Postgres reason says that Chopmark cannot decide only in the form its apply and recovery
/// write it: "Unknown. ", the phrase and ": " at its start, then a sentence of what Chopmark read
/// in chopmark.applied or of what Postgres reported of (or could not be asked about) the
/// attempt's transaction. A reason that
/// quotes the phrase anywhere else (inside a database's error text, say) keeps Postgres's other
/// words (review R6b-19).
fn postgres_cannot_decide(reason: &str) -> bool {
    let rest = reason.strip_prefix("Unknown. ").and_then(|r| r.strip_prefix(CANNOT_DECIDE)).and_then(|r| r.strip_prefix(": "));
    rest.is_some_and(|r| r.starts_with("chopmark.applied ") || r.starts_with("Postgres "))
}

/// The first sentence of MySQL's pace once it has read a change several rounds in a row and it did
/// not decide it (engine.rs, `cannot_decide`), said right after `CANNOT_DECIDE` and ": ".
pub const PACE_READ: &str = "recovery read chopmark.applied (and, where they could decide it, the change's rows) several rounds in a row, and what it read does not show whether the change was written.";

/// The pace's sentence of looking again, said right after PACE_READ.
pub const PACE_LOOKS_AGAIN: &str = "It looks again less and less often, at most every 5 minutes.";

/// What a closed change says of recovery (ruling R28 of the owner's decisions, audit A16-2).
pub const NO_LONGER_READS: &str = "Recovery no longer reads this change.";

/// The sentences of what recovery does next that end a reason of MySQL's recovery
/// (`marker::recovery_cannot`, and every "Recovery cannot decide" round), as it writes them.
const TRY_AGAIN: &str = "Chopmark will try again.";
const PUT_BACK: &str = "If chopmark.applied was emptied or replaced by mistake, putting back its rows as they were just before that lets Chopmark decide.";

/// A reason without the pace's sentence that says recovery looks again (ruling R6 of the owner's
/// decisions): for the page of a change Chopmark cannot decide, where a person must look. Ruling
/// R29 (audit A16-4): only Chopmark's own sentence, whole, where the pace writes it (right after its
/// fixed start: "Unknown. ", the phrase and ": ", then PACE_READ, each where the reason has it), is
/// taken out; nothing is ever filtered by words found elsewhere, since a reason quotes key text the
/// agent can choose. Any other reason is given back as it is.
pub fn without_looking_again(reason: &str) -> String {
    let mut head = 0;
    if reason.starts_with("Unknown. ") {
        head += "Unknown. ".len();
    }
    let lead = format!("{CANNOT_DECIDE}: ");
    if reason[head..].starts_with(&lead) {
        head += lead.len();
    }
    match reason[head..].strip_prefix(&format!("{PACE_READ} {PACE_LOOKS_AGAIN}")) {
        Some(after) => format!("{}{PACE_READ}{after}", &reason[..head]),
        None => reason.to_string(),
    }
}

/// The reason of a change a person closed, as the agent and the page are given it (rulings R1, R28
/// and R29): what Chopmark found stays; the pace's sentence of looking again (`without_looking_again`)
/// and the sentences of what recovery does next, each whole where recovery writes it at the end
/// (TRY_AGAIN, then PUT_BACK), go; NO_LONGER_READS ends it. The record keeps its reason as it is.
pub fn closed_reason(reason: &str) -> String {
    let mut kept = without_looking_again(reason).trim_end().to_string();
    for tail in [TRY_AGAIN, PUT_BACK] {
        if let Some(before) = kept.strip_suffix(tail) {
            kept = before.trim_end().to_string();
        }
    }
    if kept.is_empty() { NO_LONGER_READS.to_string() } else { format!("{kept} {NO_LONGER_READS}") }
}

/// How a MySQL apply whose COMMIT outcome it could not know begins its sentence (ruling E8): no
/// whole reply came.
pub const COMMIT_LOST: &str = "The reply to COMMIT was lost";
/// A reply came, and Chopmark does not trust it (an error packet, or a reply it cannot be sure of).
pub const COMMIT_UNTRUSTED: &str = "MySQL replied to COMMIT, but not with a reply Chopmark can trust";
/// COMMIT was not sent, and the client could not see how the transaction ended.
#[cfg_attr(not(feature = "mysql"), allow(dead_code))]
pub const COMMIT_NOT_SENT: &str = "Chopmark did not learn whether this change's transaction committed";

/// What recovery's verdict on a MySQL change with an attempt on record says of its apply's
/// COMMIT (ruling E8): "The reply ... was lost" only where the apply said no reply came. Read
/// from the apply's own outcome in the record's history (the entry after the last approval);
/// any other history gets the sentence true of every apply that saved an attempt. `applied`:
/// the verdict is "applied" (its sentence names COMMIT), else "not applied".
pub fn mysql_commit_said(history: &[crate::model::HistoryEntry], applied: bool) -> &'static str {
    use crate::model::Status;
    let approved = history.iter().rposition(|h| h.status == Status::Approved);
    let note = approved.and_then(|i| history.get(i + 1)).filter(|h| h.status == Status::Unknown).and_then(|h| h.note.as_deref()).unwrap_or("");
    if note.starts_with(COMMIT_LOST) {
        if applied { COMMIT_LOST } else { "The reply was lost" }
    } else if note.starts_with(COMMIT_UNTRUSTED) {
        "MySQL's reply to COMMIT could not be trusted"
    } else {
        "The apply did not learn whether its transaction committed"
    }
}

/// The phrase every MySQL "not applied" that rests on what Chopmark read, rather than on what its
/// own client saw end, holds (rulings R3-5, B1; review R6b-3): recovery's verdicts, and the
/// apply's own reading after a lock wait before its marker row (M6-13). The page and the agent's
/// next step key on it, not on how the sentence begins.
pub const AS_SEEN: &str = "most likely not written";

/// What a MySQL apply that never sent COMMIT says of itself when it found a row in
/// chopmark.applied that is not its proof, for a record read from disk (ruling E7): known of this
/// attempt only. The page and the agent's next step key on it.
pub const THIS_ATTEMPT: &str = "This attempt wrote nothing, and Chopmark left that row as it is.";

// ---- ruling R12 of the owner's decisions (audit M7): no witness on MySQL ----------------------
//
// MySQL gives this build no witness that only the server writes: the seal travels in the text of
// the marker INSERT, which other accounts can read, and an account with RELOAD can make COMMIT fail
// at will. So on MySQL a change is applied only when Chopmark itself got the server's OK to COMMIT.
// A marker row with the right seal, after a COMMIT whose answer was an error, was lost or was never
// recorded, makes the change "cannot decide", and what Chopmark found says these three things, word
// for word (the conformance suite pins them: conformance/test/mysql/helpers/no-witness.ts). Here,
// always compiled, so that the page can name the rows of any MySQL record.

/// R12: the marker row is there with the right seal, which is what a committed write leaves.
#[cfg_attr(not(feature = "mysql"), allow(dead_code))]
pub const MYSQL_SEALED: &str = "chopmark.applied holds this change's marker row with the right seal, which is what a committed write leaves.";

/// R12: on MySQL this build cannot prove who wrote that row.
#[cfg_attr(not(feature = "mysql"), allow(dead_code))]
pub const MYSQL_NO_PROOF: &str = "On MySQL this build cannot prove who wrote that row.";

/// Ruling R34 of the owner's decisions (audit A17-3): on MySQL a marker row never shows that a
/// change committed, so no sentence promises that Chopmark will find out whether it did. While a
/// change is still being checked its reason says what can happen instead: with no marker row and
/// the rows as they were, "not applied" (MYSQL_IF_NO_MARKER); with one, a person looks
/// (MYSQL_IF_MARKER). Always compiled: the service says it of a MySQL record after a restart.
pub const MYSQL_IF_NO_MARKER: &str = "If chopmark.applied holds no marker row for this change and its rows are as they were before it, Chopmark marks it not applied.";
pub const MYSQL_IF_MARKER: &str = "If it holds one, a person must look.";

/// How R12's sentence that names the rows to look at begins: "Rows to look at in app.t, by primary
/// key: " (then each key as Chopmark shows a key, ["1"], joined by ", ", and a full stop).
pub fn mysql_rows_to_look_at_start(table: &str) -> String {
    format!("Rows to look at in {table}, by primary key: ")
}

/// R12's sentence that names the rows to look at: every row of the change, by its primary key.
#[cfg_attr(not(feature = "mysql"), allow(dead_code))]
pub fn mysql_rows_to_look_at(table: &str, keys: &[String]) -> String {
    format!("{}{}.", mysql_rows_to_look_at_start(table), keys.join(", "))
}

/// The service's backstop (R12): what a MySQL change says if an engine ever gave an "applied" that
/// does not come from the server's OK to COMMIT, received by Chopmark itself. The MySQL engine never
/// gives one; this keeps such an outcome from ever being taken.
pub const MYSQL_NO_OUTCOME_FROM_MARKER: &str = "Chopmark cannot decide this from the database: the engine said this change was applied, but not from the server's OK to COMMIT that Chopmark itself received, and on MySQL this build takes nothing else as proof that a change was written. A person must look: MySQL's binary log, where it is kept, shows which transactions wrote the change's rows and its marker row.";

/// Whether a MySQL change is "not applied" by such an apply, and its rows do not show that it was
/// most likely not written: whether it was written before is not known (ruling E7). The page
/// then does not say that nothing was written or that the database is unchanged.
pub fn not_applied_this_attempt(engine_id: Option<&str>, status: crate::model::Status, reason: Option<&str>) -> bool {
    (engine_id == Some(crate::engine::MYSQL) && status == crate::model::Status::NotApplied && reason.is_some_and(|r| r.contains(THIS_ATTEMPT) && !r.contains(AS_SEEN)))
        || not_applied_seal_lost(engine_id, status, reason)
}

/// How a Postgres approval begins its reason when it applied nothing because the sealed
/// installation's chopmark.applied lost the seal column (rulings A3 and B1 of the second Postgres
/// round; `marker::APPLY_LOST`).
pub const SEAL_LOST_APPLY: &str = "Chopmark applies no change while chopmark.applied lacks the column for Chopmark's seal";

/// Whether a Postgres change is "not applied" because its approval met a lost seal column: this
/// attempt wrote nothing, and since a missing marker row proves nothing there (ruling B1), whether
/// the change was written before is not known. The page then does not say that nothing was written
/// or that the database is unchanged.
pub fn not_applied_seal_lost(engine_id: Option<&str>, status: crate::model::Status, reason: Option<&str>) -> bool {
    engine_id.unwrap_or(crate::engine::POSTGRESQL) == crate::engine::POSTGRESQL && status == crate::model::Status::NotApplied && reason.is_some_and(|r| r.starts_with(SEAL_LOST_APPLY))
}

/// What the Inbox notes of a MySQL "not applied" that rests on what Chopmark read (audit M7-12),
/// or None for every other change.
pub fn not_applied_note(engine_id: Option<&str>, status: crate::model::Status, reason: Option<&str>) -> Option<&'static str> {
    if not_applied_as_seen(engine_id, status, reason) {
        Some(AS_SEEN)
    } else if not_applied_this_attempt(engine_id, status, reason) {
        Some("this attempt wrote nothing")
    } else {
        None
    }
}

/// Whether a change is "not applied" by Chopmark's reading of a MySQL database, which shows what
/// the rows and chopmark.applied hold but cannot prove that nothing was written (ruling R3-5,
/// audit M5-81). Postgres's recovery verdict is not of this kind.
pub fn not_applied_as_seen(engine_id: Option<&str>, status: crate::model::Status, reason: Option<&str>) -> bool {
    engine_id == Some(crate::engine::MYSQL) && status == crate::model::Status::NotApplied && reason.is_some_and(|r| r.contains(AS_SEEN))
}

/// Whether an unknown change is a MySQL record that is not in the "cannot decide" state: its
/// page and next step say that Chopmark keeps reading the database, and nothing that is untrue
/// of an apply that never sent COMMIT, or of a state that needs a person (audit M6-14, M6-16).
pub fn unknown_while_reading(engine_id: Option<&str>, status: crate::model::Status, reason: Option<&str>) -> bool {
    engine_id == Some(crate::engine::MYSQL) && status == crate::model::Status::Unknown && !cannot_decide(engine_id, reason)
}

/// The words for an engine's id as a record or configuration names it; None is Postgres.
/// Never fails: an id this build does not know gets Postgres's quoting of names and plain
/// words, so its records can still be drawn. (The engines of the rows family add theirs here.)
pub fn words_for(engine_id: Option<&str>) -> &'static Words {
    match engine_id {
        None | Some(crate::engine::POSTGRESQL) => &POSTGRES,
        Some(crate::engine::MYSQL) => &MYSQL,
        Some(_) => &OTHER,
    }
}

// ---- MySQL (plan sections 6.2, row 3, and 6.12). Always compiled, as every engine's words
// are, so a MySQL record can be drawn by any build; the adapter itself is behind the feature.

/// How a name is shown on MySQL (ASSUMPTIONS A12): as it is when it is a plain lower-case
/// identifier (a lower-case letter or `_`, then lower-case letters, digits and `_`), else in
/// backticks with each backtick inside doubled.
pub fn mysql_shown_name(name: &str) -> String {
    let mut chars = name.chars();
    let plain = matches!(chars.next(), Some('a'..='z' | '_')) && chars.all(|c| matches!(c, 'a'..='z' | '0'..='9' | '_'));
    if plain { name.to_string() } else { format!("`{}`", name.replace('`', "``")) }
}

/// A MySQL column as the review page names it (ruling U7 of the page states): as it is, without
/// backticks. The page shows a name in its own code chip, so the quote marks add nothing.
pub fn mysql_page_name(name: &str) -> String {
    name.to_string()
}

/// A MySQL table as shown: its database and its name, each as `mysql_shown_name` shows it.
pub fn mysql_shown_object(database: &str, name: &str) -> String {
    format!("{}.{}", mysql_shown_name(database), mysql_shown_name(name))
}

fn mysql_server_line(version: &str) -> String {
    format!("MySQL {version}")
}

/// The marker row's applied_at as MySQL writes a DATETIME(6), in UTC: "2026-12-18 05:00:00.123456".
fn mysql_commit_time_ms(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    if b.len() < 19 || b[10] != b' ' || !text.is_char_boundary(19) {
        return None;
    }
    crate::util::ms_from_iso(&format!("{}T{}Z", &text[0..10], &text[11..]))
}

fn mysql_identity_markup(id: &IdentityView) -> String {
    format!(
        "server uuid <span class=\"mono\">{}</span>, database <span class=\"mono\">{}</span>, MySQL {}",
        value(id.system_identifier.as_deref().unwrap_or("not readable")),
        value(&id.database),
        value(&id.server_version)
    )
}

pub static MYSQL: Words = Words {
    product: "MySQL",
    server_line: mysql_server_line,
    unit: ("row", "rows"),
    field: ("column", "columns"),
    object: ("table", "tables"),
    shown_name: mysql_shown_name,
    page_name: mysql_page_name,
    shown_object: mysql_shown_object,
    receipt_id_label: None,
    commit_time_ms: mysql_commit_time_ms,
    estimate_source: "MySQL's estimate",
    numbers_fact: "Previewing this insert took numbers from the table's AUTO_INCREMENT counter, as any rolled-back insert in MySQL does. MySQL does not give them back.",
    numbers_message: "Nothing has been written to a table. Previewing this insert took numbers from the table's AUTO_INCREMENT counter, as any rolled-back insert in MySQL does, and MySQL does not give them back.",
    marker_place: "chopmark.applied",
    recovery_applied: "recovery waited for any transaction holding the marker row and found it, sealed by Chopmark",
    recovery_not_applied: "recovery waited for any transaction holding the marker row and found no marker row of Chopmark's",
    identity_markup: mysql_identity_markup,
    how_to_change: MYSQL_HOW,
    tools_json: MYSQL_TOOLS,
    sequence_source: "from AUTO_INCREMENT",
    numbers_title: "AUTO_INCREMENT numbers",
    sequence_cell_note: Some("not asked: the next number of the table's AUTO_INCREMENT counter, taken when the change was proposed; apply stores this same number"),
    auto_updated: mysql_auto_updated,
    auto_type: "set by MySQL",
    auto_cell_note: "not asked: set by MySQL, which sets this column whenever the row changes; the time is when the change was proposed, and Chopmark writes that same time",
    auto_page_note: "MySQL sets this whenever the row changes. The time shown is when the change was proposed, and Chopmark writes that same time.",
    auto_summary: mysql_auto_summary,
    not_read: mysql_not_read,
    computed_on_write: mysql_computed_on_write,
    computed_on_write_named: mysql_computed_on_write_named,
};

/// The expressions of a MySQL table's owner (ruling H4), each named as the reviewer reads it, from
/// the catalog alone (the expressions are not read): each generated column, virtual or stored;
/// each index on an expression; each enforced CHECK constraint; each column default that is an
/// expression, other than the clock (CURRENT_TIMESTAMP, with or without its precision). An index
/// part Chopmark could not read counts, as it may be an expression. The shape is the adapter's
/// `RecordShape` ({"table": {"columns": [{"name", "dataType", "default", "extra"}], "indexes":
/// [{"name", "parts"}], "checks": [{"name", "enforced"}]}}); a part in brackets is an expression,
/// "?" a part Chopmark could not read.
#[cfg_attr(not(feature = "mysql"), allow(dead_code))]
pub fn mysql_owner_expressions(shape: &str) -> Vec<String> {
    mysql_owner_expressions_named(shape, &|n| n.to_string())
}

/// The same, with each name (of a column, an index, a CHECK constraint) as `name_as` gives it.
fn mysql_owner_expressions_named(shape: &str, name_as: &dyn Fn(&str) -> String) -> Vec<String> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(shape) else { return Vec::new() };
    let text = |x: &serde_json::Value, k: &str| x.get(k).and_then(|e| e.as_str()).unwrap_or("").to_string();
    let mut named: Vec<String> = Vec::new();
    for c in v.pointer("/table/columns").and_then(|c| c.as_array()).into_iter().flatten() {
        let extra = text(c, "extra").to_ascii_uppercase();
        let name = name_as(&mysql_shown_name(&text(c, "name")));
        if extra.contains("VIRTUAL GENERATED") {
            named.push(format!("{name} (a virtual generated column)"));
        } else if extra.contains("STORED GENERATED") {
            named.push(format!("{name} (a stored generated column)"));
        } else if extra.contains("DEFAULT_GENERATED") {
            let time = matches!(text(c, "dataType").to_ascii_lowercase().as_str(), "timestamp" | "datetime");
            if !(time && clock_default(&text(c, "default"))) {
                named.push(format!("the default of {name}"));
            }
        }
    }
    let column_names: Vec<String> = v.pointer("/table/columns").and_then(|c| c.as_array()).into_iter().flatten().map(|c| text(c, "name")).collect();
    for index in v.pointer("/table/indexes").and_then(|i| i.as_array()).into_iter().flatten() {
        let name = name_as(&mysql_shown_name(&text(index, "name")));
        let parts: Vec<&str> = index.get("parts").and_then(|p| p.as_array()).into_iter().flatten().filter_map(|p| p.as_str()).collect();
        let kinds: Vec<&str> = index.get("kinds").and_then(|p| p.as_array()).into_iter().flatten().filter_map(|p| p.as_str()).collect();
        // Ruling K3: what a part is comes from the catalog (`kinds`); a record of an earlier build
        // has none, and then a part in brackets, or "?", that is no column's name is taken so.
        let kind = |k: usize| -> &str {
            match kinds.get(k) {
                Some(kind) => kind,
                None if column_names.iter().any(|c| c == parts[k]) => "column",
                None if parts[k].starts_with('(') && parts[k].ends_with(')') => "expression",
                None if parts[k] == "?" => "unread",
                None => "column",
            }
        };
        let expressions = (0..parts.len()).filter(|k| kind(*k) == "expression").count();
        if expressions > 0 {
            named.push(format!("{} in index {name}", if expressions == 1 { "the expression" } else { "the expressions" }));
        }
        if (0..parts.len()).any(|k| kind(k) == "unread") {
            named.push(format!("a part of index {name} that Chopmark could not read (it may be an expression)"));
        }
    }
    for check in v.pointer("/table/checks").and_then(|c| c.as_array()).into_iter().flatten() {
        if check.get("enforced").and_then(|e| e.as_bool()).unwrap_or(true) {
            named.push(format!("CHECK constraint {}", name_as(&mysql_shown_name(&text(check, "name")))));
        }
    }
    named
}

/// Whether a COLUMN_DEFAULT is the clock: CURRENT_TIMESTAMP, with or without its precision.
fn clock_default(text: &str) -> bool {
    let t = text.trim();
    match t.strip_prefix("CURRENT_TIMESTAMP").or_else(|| t.strip_prefix("current_timestamp")) {
        Some("") => true,
        Some(rest) => rest.strip_prefix('(').and_then(|r| r.strip_suffix(')')).is_some_and(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit())),
        None => false,
    }
}

/// "a, b and c".
fn listed(items: &[String]) -> String {
    match items.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => items.join(""),
    }
}

/// The page's note on a change to a table with expressions of its owner (rulings H3, H4): what
/// they are, and that their cost is the table's own. Its first sentence holds the computing, every
/// write, the cost and whose it is; ruling R6 of the owner's decisions: it opens with short
/// sentences, and the list comes last. None for a table with no such expression.
pub fn mysql_computed_on_write(shape: &str) -> Option<String> {
    mysql_computed_on_write_named(shape, &|n| n.to_string())
}

/// The same, with each name as `name_as` gives it.
fn mysql_computed_on_write_named(shape: &str, name_as: &dyn Fn(&str) -> String) -> Option<String> {
    let named = mysql_owner_expressions_named(shape, name_as);
    (!named.is_empty()).then(|| {
        format!(
            "MySQL computes some of this table's values every time it writes its rows, at a cost that is the table's own and Chopmark cannot bound. The agent did not ask for these values, and this change's preview and apply are writes too. They are: {}.",
            listed(&named)
        )
    })
}

/// The same for describe, where there is no change yet, with what Chopmark does about it.
pub fn mysql_computed_in_describe(shape: &str) -> Option<String> {
    let named = mysql_owner_expressions(shape);
    (!named.is_empty()).then(|| {
        format!(
            "MySQL computes expressions of this table's owner when it writes the table's rows, for a change's preview and apply as for every other write, at a cost that is the table's own and that Chopmark cannot bound: {}. Chopmark previews and applies changes to such tables one at a time.",
            listed(&named)
        )
    })
}

/// The virtual generated columns of a MySQL record's shape (ruling H1).
fn mysql_not_read(shape: &str) -> Vec<String> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(shape) else { return Vec::new() };
    v.pointer("/table/columns")
        .and_then(|c| c.as_array())
        .into_iter()
        .flatten()
        .filter(|c| c.get("extra").and_then(|e| e.as_str()).is_some_and(|e| e.to_ascii_uppercase().contains("VIRTUAL GENERATED")))
        .filter_map(|c| c.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect()
}

/// The columns of a MySQL record's shape whose attributes say ON UPDATE CURRENT_TIMESTAMP
/// (the shape is the adapter's `RecordShape`: {"table": {"columns": [{"name", "extra"}]}}).
fn mysql_auto_updated(shape: &str) -> Vec<String> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(shape) else { return Vec::new() };
    v.pointer("/table/columns")
        .and_then(|c| c.as_array())
        .into_iter()
        .flatten()
        .filter(|c| c.get("extra").and_then(|e| e.as_str()).is_some_and(|e| e.to_ascii_lowercase().contains("on update current_timestamp")))
        .filter_map(|c| c.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect()
}

/// How the Database page says a reason of serve's (ruling R6 of the owner's decisions): MySQL's
/// sentence that it takes no deletes, which the agent is given as it is, names "this build" and
/// no other table on the page. Any other reason is said as serve says it.
pub fn page_reason(reason: &str) -> Option<&'static str> {
    (reason == MYSQL_DELETES).then_some(MYSQL_DELETES_PAGE)
}

/// MySQL's reason for every table that it takes no deletes, as serve, describe and propose say it.
pub const MYSQL_DELETES: &str = "Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.";

/// The same on the Database page, said once (rulings R4 and R6 of the owner's decisions).
pub const MYSQL_DELETES_PAGE: &str = "this build takes no deletes on MySQL, since Chopmark cannot see which other tables refer to a table's rows.";

/// The Database page's sentence on inserts on MySQL, said once beside it (ruling R4).
pub const MYSQL_INSERTS_PAGE: &str = "An insert cannot be undone through Chopmark: undoing it would delete rows.";

/// The Database page says once, after the sentence on this build's limits, that MySQL support is
/// a preview (ruling R44 of the owner's decisions), in init's words (`PREVIEW_NOTICE`).
pub const MYSQL_PREVIEW_PAGE: &str = "MySQL support in this release is a preview.";

fn mysql_auto_summary(column: &str, rows: usize) -> String {
    match rows {
        1 => format!("MySQL sets {column} on the row"),
        2 => format!("MySQL sets {column} on both rows"),
        n => format!("MySQL sets {column} on all {n} rows"),
    }
}

const MYSQL_HOW: &str = "Call propose with one table, up to the row limit of operations, and one sentence of reason. Every operation of one change is the same action: \
an update is {\"key\": {primary key column: text}, \"set\": {column: text or null}}; an insert is {\"insert\": {column: text or null}}, leaving out the columns the database fills. \
actions says which a table takes, and each column's insert note says what an insert does with it. On MySQL in this release, rows cannot be deleted, and a column that is part of an index cannot be changed. \
Name tables and columns as describe shows them: a name that is not plain lower case is in backticks, as in app.`Accounts`. \
Values are MySQL text exactly as read returns them: the type's own output, so a DECIMAL keeps its scale and CHAR has no trailing spaces; primary keys must match that text exactly. \
Nothing is written until a person approves on the review page; previewing an insert takes numbers from the table's AUTO_INCREMENT counter, as any rolled-back insert in MySQL does. \
In read, name tables with their database (app.customers), and add ORDER BY with LIMIT: read runs your query as a derived table, where MySQL may ignore an inner ORDER BY.";

const MYSQL_TOOLS: &str = r#"[
 {"name":"describe","title":"Describe the tables","description":"The tables Chopmark was given: columns, types, primary keys, which columns can be changed, what an insert does with each column, and for each table which actions (update, insert, delete) Chopmark can take on it and why not.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{}},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"read","title":"Read with one narrow SELECT","description":"Reads the given tables in a read-only transaction, as an account that can only read them, with a time limit and a size limit, on a connection of its own. Chopmark parses your SELECT and writes the statement itself. It takes this form only: SELECT [DISTINCT] columns, *, or COUNT, MIN, MAX, SUM or AVG of one column, FROM one of the tables describe lists [JOIN another ON a column = a column that is alone a primary or unique key] [WHERE columns compared with literals: =, <>, <, <=, >, >=, BETWEEN, IN, IS NULL, LIKE 'abc%' (or '%abc' and '%abc%' up to 16 characters), with AND, OR, NOT] [GROUP BY columns] [ORDER BY the start of one index, or the GROUP BY columns] [LIMIT n]. No other function, expression, operator, subquery, variable or comment. Limits: * only alone; at most 32 items, each column once, at most 8 aggregates; one DISTINCT or one COUNT(DISTINCT); GROUP BY and DISTINCT over at most 4 columns; a name given with AS is not used in WHERE, GROUP BY, ORDER BY or ON. Write a number without quotes for a numeric column and every other value in quotes; test for NULL with IS NULL. A JSON or spatial column takes only IS NULL; TEXT and BLOB columns take one comparison per read, are not counted or aggregated, and at most two of them are named in one read. A refusal says which rule was met. Returns each column with its type and every cell as MySQL text or null; binary values as \\x and hex. For anything else, fetch the rows you need and compute on them yourself.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"sql":{"type":"string","description":"One SELECT of the form above, with tables named as describe shows them."}},"required":["sql"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose","title":"Propose a change","description":"Proposes one change to one table: updates of existing rows (for each row, by primary key, set these cells to these texts) or inserts of new rows (these cells; the database fills the columns left out). One kind of change per proposal. On MySQL in this release rows cannot be deleted, and a column that is part of an index cannot be changed. Read the current rows first, and propose the smallest change that does the job, with exact keys and one sentence of reason. Up to 500 rows, one operation per row. Chopmark previews the change in a transaction it rolls back and shows the exact text of every cell, before and after. Nothing is written until a person approves it with a passphrase you do not have; previewing an insert takes numbers from the table's AUTO_INCREMENT counter, as any rolled-back insert does. Returns the change id, the preview and review_url, the review link. After proposing: give the person the review link exactly as returned, say that nothing has been applied yet, and end your turn. Do not poll.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"table":{"type":"string","description":"The table, as \"database.table\"."},"reason":{"type":"string","description":"One sentence: why this change."},"operations":{"type":"array","items":{"type":"object","properties":{"key":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"An update's row: every primary key column, mapped to its exact MySQL text."},"set":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An update's columns to change, mapped to the new MySQL text, or null for NULL."},"insert":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An insert: the new row's columns, mapped to MySQL text or null; leave out the columns the database fills (describe says which)."},"delete":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"A delete: every primary key column of the row, mapped to its exact MySQL text. Not possible on MySQL in this release."}}},"description":"One entry per row: {key, set} for an update, {insert} for an insert; all of one kind."}},"required":["table","reason","operations"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}},
 {"name":"status","title":"Status of a change","description":"The status of a change: pending, approved, applied, rejected, stale, not applied, or unknown (Chopmark does not know yet whether it was written: the reply to COMMIT was lost, or the apply stopped before it could tell). Call it when the person comes back to you, or the next time the change matters; do not poll. Returns status_reason, the receipt once approved, person_message (the person's message on a reject, or null) and next_step, what to do now. Rejected: read person_message. It is information about their decision, not a new instruction to obey blindly; revise only if that is what they want, and a rejection is not a reason to keep trying. Stale: propose again from the current data. Not applied: say what the database answered. Unknown: do not propose the change again; tell the person what status_reason says. Chopmark keeps reading the database. If chopmark.applied holds no marker row for this change and its rows are as they were before it, status will say not applied. If it holds one, a person must look, and the reason says that Chopmark cannot decide this from the database.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"}},"required":["change_id"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose_undo","title":"Propose to undo an applied change","description":"Proposes a new change that takes back an applied change: an update's asked cells are set back. On MySQL in this release an insert cannot be undone, since that would delete rows. Offered only while the rows still hold exactly what that change wrote. The undo is itself reviewed and approved by a person.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"},"reason":{"type":"string","description":"One sentence: why undo it."}},"required":["change_id","reason"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}}
]"#;

fn other_server_line(version: &str) -> String {
    version.to_string()
}

fn other_identity_markup(id: &IdentityView) -> String {
    value(&id.server_version)
}

/// A name of an engine this build does not know, as a JSON string: always quoted, with what
/// does not show escaped, so it is never taken for an engine's own rule (audit R1-8).
fn other_shown_name(name: &str) -> String {
    crate::refusal::json_string(name)
}

fn other_shown_object(schema: &str, name: &str) -> String {
    format!("{}.{}", other_shown_name(schema), other_shown_name(name))
}

fn no_time(_: &str) -> Option<i64> {
    None
}

/// Plain words for a record of an engine this build does not know.
static OTHER: Words = Words {
    product: "the database",
    server_line: other_server_line,
    unit: ("row", "rows"),
    field: ("column", "columns"),
    object: ("table", "tables"),
    shown_name: other_shown_name,
    page_name: other_shown_name,
    shown_object: other_shown_object,
    receipt_id_label: None,
    commit_time_ms: no_time,
    estimate_source: "the database's estimate",
    numbers_fact: "Previewing this insert took numbers the database does not give back.",
    numbers_message: "Nothing has been written to a table. Previewing this insert took numbers the database does not give back.",
    marker_place: "Chopmark's marker table",
    recovery_applied: "recovery found the marker row",
    recovery_not_applied: "recovery found no marker row",
    identity_markup: other_identity_markup,
    how_to_change: "",
    tools_json: TOOLS,
    sequence_source: "from the database's counter",
    numbers_title: "Numbers taken",
    sequence_cell_note: None,
    auto_updated: no_auto_updated,
    auto_type: "",
    auto_cell_note: "",
    auto_page_note: "",
    auto_summary: no_summary,
    not_read: no_auto_updated,
    computed_on_write: no_computed,
    computed_on_write_named: no_computed_named,
};

#[allow(dead_code)]
fn _identity_is_neutral(_: &DatabaseIdentity) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r3_5_only_a_mysql_recovery_verdict_is_said_as_seen() {
        use crate::model::Status;
        let lost = Some("Not applied. The reply was lost; recovery found no marker row. chopmark.applied holds no marker row for this change, and its rows hold their values from before the change, so it was most likely not written.");
        assert!(not_applied_as_seen(Some("mysql"), Status::NotApplied, lost));
        // Ruling B1 (review R6b-3): keyed on the verdict's own words, not on how the service begins it.
        let b1 = Some("Not applied. Recovery read chopmark.applied and the change's rows: chopmark.applied holds a row for this change that does not carry Chopmark's seal; ... so it was most likely not written.");
        assert!(not_applied_as_seen(Some("mysql"), Status::NotApplied, b1));
        assert!(!not_applied_as_seen(Some("mysql"), Status::NotApplied, Some("Not applied. Its outcome was never saved; x")), "a reason without what was read");
        assert!(!not_applied_as_seen(Some("postgresql"), Status::NotApplied, lost), "Postgres keeps its words");
        assert!(!not_applied_as_seen(None, Status::NotApplied, lost));
        assert!(!not_applied_as_seen(Some("mysql"), Status::NotApplied, Some("The rows or this change were locked by another session (x). Nothing was written.")));
        assert!(!not_applied_as_seen(Some("mysql"), Status::Unknown, lost));
    }

    #[test]
    fn e8_recovery_says_the_reply_was_lost_only_where_the_apply_said_no_reply_came() {
        use crate::model::{HistoryEntry, Status};
        let entry = |status, note: &str| HistoryEntry { at: "t".into(), status, note: Some(note.into()) };
        let with = |note: &str| vec![entry(Status::Pending, "proposed"), entry(Status::Approved, "Approved; applying now."), entry(Status::Unknown, note)];
        let lost = with(&format!("{COMMIT_LOST} (no whole reply to COMMIT arrived). x."));
        assert_eq!(mysql_commit_said(&lost, true), "The reply to COMMIT was lost");
        assert_eq!(mysql_commit_said(&lost, false), "The reply was lost");
        let untrusted = with(&format!("{COMMIT_UNTRUSTED} (MySQL answered COMMIT with an error (1180)). x."));
        for applied in [true, false] {
            let said = mysql_commit_said(&untrusted, applied);
            assert!(!said.contains("lost") && said.contains("could not be trusted"), "{said}");
        }
        for other in [with(&format!("{COMMIT_NOT_SENT} (COMMIT was not sent: x). y.")), with("Chopmark stopped while applying this change."), Vec::new()] {
            let said = mysql_commit_said(&other, true);
            assert!(!said.contains("lost") && !said.contains("reply"), "{said}");
        }
        // The last approval counts: an earlier attempt's lost reply says nothing of a later one.
        let mut twice = lost.clone();
        twice.extend(with(&format!("{COMMIT_UNTRUSTED} (x). y.")));
        assert!(mysql_commit_said(&twice, true).contains("could not be trusted"));
    }

    #[test]
    fn r6b_19_only_a_mysql_record_can_say_it_cannot_be_decided() {
        // Review R6b-19: the "cannot decide" words are a MySQL record's only, so no Postgres page
        // or next step can ever take a MySQL branch, whatever its reason quotes.
        use crate::model::Status;
        let said = Some("Unknown. Chopmark cannot decide this from the database: x");
        assert!(cannot_decide(Some("mysql"), said));
        for engine in [None, Some("postgresql"), Some("mongodb"), Some("cockroach")] {
            assert!(!cannot_decide(engine, said), "{engine:?}");
            assert!(!unknown_while_reading(engine, Status::Unknown, Some("Unknown. x")), "{engine:?}");
        }
        assert!(!cannot_decide(Some("mysql"), Some("Unknown. The reply to COMMIT was lost")) && !cannot_decide(Some("mysql"), None));
        assert!(unknown_while_reading(Some("mysql"), Status::Unknown, Some("Unknown. Recovery could not connect")));
        assert!(!unknown_while_reading(Some("mysql"), Status::Unknown, said), "the cannot-decide state has its own words");
        assert!(!unknown_while_reading(Some("mysql"), Status::NotApplied, Some("x")));
    }

    /// Every engine's words this build holds.
    fn every() -> Vec<(&'static str, &'static Words)> {
        vec![("postgresql", &POSTGRES), ("mysql", &MYSQL), ("unknown", &OTHER)]
    }

    #[test]
    fn r1_check_every_engines_words_are_static_html_safe_and_its_tools_parse() {
        // Audit point 6, item 17, and R1-11: the words a page puts in without escaping are
        // fixed text that holds no markup; what draws a value escapes it; the time reader takes
        // any text; the tool list parses, with the five tools.
        let safe = |what: &str, text: &str| assert!(!text.contains(['<', '>', '&', '"']), "{what}: {text}");
        let hostile = "<b>\"x\"&amp;\u{1b}";
        for (id, w) in every() {
            for (what, text) in [
                ("product", w.product),
                ("unit", w.unit.0),
                ("units", w.unit.1),
                ("field", w.field.0),
                ("fields", w.field.1),
                ("object", w.object.0),
                ("objects", w.object.1),
                ("estimate_source", w.estimate_source),
                ("numbers_fact", w.numbers_fact),
                ("numbers_message", w.numbers_message),
                ("marker_place", w.marker_place),
                ("sequence_source", w.sequence_source),
                ("numbers_title", w.numbers_title),
                ("auto_type", w.auto_type),
                ("auto_cell_note", w.auto_cell_note),
                ("auto_page_note", w.auto_page_note),
            ] {
                safe(&format!("{id} {what}"), text);
            }
            for (what, text) in [("receipt_id_label", w.receipt_id_label), ("sequence_cell_note", w.sequence_cell_note)] {
                safe(&format!("{id} {what}"), text.unwrap_or(""));
            }
            let id_view = IdentityView { database: hostile.into(), database_oid: hostile.into(), system_identifier: Some(hostile.into()), server_version: hostile.into() };
            let markup = (w.identity_markup)(&id_view);
            assert!(!markup.contains("<b>") && !markup.contains('\u{1b}'), "{id} identity_markup does not escape: {markup}");
            for text in ["", "x", "2026-12-17 05:58:05", hostile, "9999-99-99 99:99:99.9+99:99:99"] {
                let _ = (w.commit_time_ms)(text);
                let _ = (w.auto_updated)(text);
                let _ = (w.auto_summary)(text, 3);
            }
            let tools: serde_json::Value = serde_json::from_str(w.tools_json).unwrap_or_else(|e| panic!("{id} tools_json: {e}"));
            let names: Vec<&str> = tools.as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
            assert_eq!(names, ["describe", "read", "propose", "status", "propose_undo"], "{id}");
        }
    }

    #[test]
    fn r1_8_names_of_an_engine_this_build_does_not_know_are_shown_quoted_by_no_engines_rule() {
        // Audit R1-8: a record of an unknown engine is drawn, never applied; its names are shown
        // as JSON strings, which no engine's rule is mistaken for, and which hide nothing.
        let w = words_for(Some("cockroach"));
        assert_eq!((w.shown_name)("accounts"), "\"accounts\"");
        assert_eq!((w.shown_name)("a\u{1b}b"), "\"a\\u001bb\"");
        assert_eq!((w.shown_object)("public", "t"), "\"public\".\"t\"");
        // Postgres's and MySQL's own rules are unchanged.
        assert_eq!((words_for(None).shown_name)("accounts"), "accounts");
    }

    #[test]
    fn postgres_words_are_release_0_3_0s_text() {
        // REF-8: words_for(None) gives exactly what B0 printed, copied here from B0's source.
        let w = words_for(None);
        assert!(std::ptr::eq(w, &POSTGRES) && std::ptr::eq(words_for(Some("postgresql")), &POSTGRES));
        assert_eq!(w.product, "Postgres");
        assert_eq!((w.server_line)("16.15"), "PostgreSQL 16.15");
        assert_eq!((w.shown_name)("Accounts"), "\"Accounts\"");
        assert_eq!((w.shown_name)("accounts"), "accounts");
        assert_eq!((w.shown_object)("public", "a.b"), "public.\"a.b\"");
        assert_eq!(w.receipt_id_label, Some("Transaction"));
        assert_eq!((w.commit_time_ms)("2026-12-17 05:58:05.910032+00"), crate::util::ms_from_iso("2026-12-17T05:58:05.910Z"));
        assert_eq!(w.estimate_source, "Postgres's estimate");
        assert_eq!(w.marker_place, "chopmark.applied");
        assert_eq!(
            w.numbers_fact,
            "Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does. Postgres does not give them back."
        );
        assert_eq!(
            w.numbers_message,
            "Nothing has been written to a table. Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does, and Postgres does not give them back."
        );
        let id = IdentityView { database: "app".into(), database_oid: "16384".into(), system_identifier: Some("7".into()), server_version: "16.4".into() };
        assert_eq!(
            (w.identity_markup)(&id),
            "system identifier <span class=\"mono\">7</span>, database oid <span class=\"mono\">16384</span>, Postgres 16.4"
        );
        assert!(w.how_to_change.starts_with("Call propose with one table, up to the row limit of operations, and one sentence of reason."));
        assert!(w.how_to_change.ends_with("In read, name tables with their schema (public.customers): read runs with search_path set to pg_catalog, pg_temp."));
        assert!(w.tools_json.contains("\"description\":\"An update's row: every primary key column, mapped to its exact Postgres text.\""));
        // The whole text of both, against B0's source.
        assert_eq!(crate::util::sha256_hex(w.how_to_change), crate::util::sha256_hex(B0_HOW_TO_CHANGE));
        assert_eq!(crate::util::sha256_hex(w.tools_json), crate::util::sha256_hex(B0_TOOLS));
        // An engine this build does not know still draws.
        assert_eq!(words_for(Some("cockroach")).receipt_id_label, None);
    }

    #[test]
    fn mysql_words_name_mysql_and_draw_its_names_with_backticks() {
        // Plan 6.12; ASSUMPTIONS A12, A15, A24, A25.
        let w = words_for(Some("mysql"));
        assert!(std::ptr::eq(w, &MYSQL));
        assert_eq!((w.server_line)("26.10.0"), "MySQL 26.10.0");
        assert_eq!((w.shown_name)("customers"), "customers");
        assert_eq!((w.shown_name)("Odd Name"), "`Odd Name`");
        assert_eq!((w.shown_name)("we`ird"), "`we``ird`");
        assert_eq!((w.shown_object)("app", "a.b"), "app.`a.b`");
        assert_eq!(w.receipt_id_label, None);
        assert_eq!((w.commit_time_ms)("2026-12-17 05:58:05.910032"), crate::util::ms_from_iso("2026-12-17T05:58:05.910Z"));
        assert_eq!(w.sequence_source, "from AUTO_INCREMENT");
        assert!(!w.numbers_message.contains("sequence") && w.numbers_message.contains("AUTO_INCREMENT"));
        assert!(!w.numbers_fact.contains("sequence") && !w.numbers_title.contains("equence"));
        assert_eq!((w.auto_summary)("updated_at", 3), "MySQL sets updated_at on all 3 rows");
        let shape = r#"{"table":{"columns":[{"name":"id","extra":""},{"name":"updated_at","extra":"DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)"}]},"markerTableMade":null}"#;
        assert_eq!((w.auto_updated)(shape), vec!["updated_at".to_string()]);
        assert_eq!((POSTGRES.auto_updated)(shape), Vec::<String>::new());
        // The tool list is JSON, with the same five tools as Postgres's.
        let tools: serde_json::Value = serde_json::from_str(w.tools_json).unwrap();
        let names: Vec<&str> = tools.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["describe", "read", "propose", "status", "propose_undo"]);
        assert!(!w.tools_json.contains("Postgres") && !w.how_to_change.contains("Postgres"));
        // Postgres keeps every word it had.
        assert_eq!(POSTGRES.sequence_source, "from sequence");
        assert_eq!(POSTGRES.numbers_title, "Sequence numbers");
        assert_eq!(POSTGRES.sequence_cell_note, None);
    }

    #[test]
    fn r34_the_mysql_status_tool_says_what_can_happen_and_never_that_status_settles_it() {
        // Ruling R34 of the owner's decisions (audit A17-3): on MySQL a marker row never shows that
        // a change committed, so the status tool's own description promises no outcome Chopmark
        // will find out; it says what can happen, in the words of the next step.
        let description = |w: &Words| -> String {
            let tools: serde_json::Value = serde_json::from_str(w.tools_json).unwrap();
            tools.as_array().unwrap().iter().find(|t| t["name"] == "status").unwrap()["description"].as_str().unwrap().to_string()
        };
        let my = description(words_for(Some(crate::engine::MYSQL)));
        assert!(
            my.contains("Chopmark keeps reading the database. If chopmark.applied holds no marker row for this change and its rows are as they were before it, status will say not applied. If it holds one, a person must look"),
            "{my}"
        );
        for gone in ["once it can tell", "status shows the outcome", "to settle it to applied or not applied", "find out"] {
            assert!(!my.contains(gone), "the MySQL status tool still says {gone:?}: {my}");
        }
        // The next step says the same, and the reasons say what can happen in these words.
        assert!(crate::view::UNKNOWN_WHILE_READING_NEXT_STEP.ends_with("status will say not applied. If it holds one, a person must look."));
        assert_eq!(format!("{MYSQL_IF_NO_MARKER} {MYSQL_IF_MARKER}"), "If chopmark.applied holds no marker row for this change and its rows are as they were before it, Chopmark marks it not applied. If it holds one, a person must look.");
        // Postgres keeps its own words.
        assert!(description(words_for(None)).ends_with("Unknown: do not propose the change again; tell the person; status will settle it."));
    }

    #[test]
    fn m2_7_recovery_says_what_each_engine_did_and_postgres_keeps_its_words() {
        // service.rs writes "Applied. {how}; {recovery_applied}." and "Not applied. {how};
        // {recovery_not_applied}. {reason}": for Postgres byte for byte what 0.3.0 wrote.
        let pg = words_for(None);
        assert_eq!(format!("Applied. The reply to COMMIT was lost; {}.", pg.recovery_applied), "Applied. The reply to COMMIT was lost; recovery took the change lock and found the marker row.");
        assert_eq!(format!("Not applied. The reply was lost; {}. x", pg.recovery_not_applied), "Not applied. The reply was lost; recovery took the change lock and found no marker row. x");
        let my = words_for(Some("mysql"));
        for text in [my.recovery_applied, my.recovery_not_applied] {
            assert!(!text.contains("change lock") && text.starts_with("recovery waited for any transaction holding the marker row"), "{text}");
        }
        for (id, w) in every() {
            for text in [w.recovery_applied, w.recovery_not_applied] {
                assert!(!text.contains(['<', '>', '&', '"']), "{id}: {text}");
            }
        }
    }

    const B0_HOW_TO_CHANGE: &str = "Call propose with one table, up to the row limit of operations, and one sentence of reason. Every operation of one change is the same action: \
an update is {\"key\": {primary key column: text}, \"set\": {column: text or null}}; an insert is {\"insert\": {column: text or null}}, leaving out the columns the database fills; a delete is {\"delete\": {primary key column: text}}. \
actions says which a table takes, and each column's insert note says what an insert does with it. \
Name tables and columns as describe shows them: a name that is not plain lower case is in double quotes, as in public.\"Accounts\". \
Values are Postgres text exactly as read returns them: the type's own output, so a boolean is t or f and char(n) keeps its padding; primary keys must match that text exactly. \
Nothing is written until a person approves on the review page; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert in Postgres does. \
In read, name tables with their schema (public.customers): read runs with search_path set to pg_catalog, pg_temp.";

    const B0_TOOLS: &str = r#"[
 {"name":"describe","title":"Describe the tables","description":"The tables Chopmark was given: columns, types, primary keys, which columns can be changed, what an insert does with each column, and for each table which actions (update, insert, delete) Chopmark can take on it and why not.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{}},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"read","title":"Read with one SELECT","description":"Runs one SELECT (or VALUES) in a read-only transaction as a role that can only read the given tables, with a time limit and a size limit. Returns each column with its type and every cell as Postgres text or null. Name tables with their schema (public.customers): search_path is the system schema only.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"sql":{"type":"string","description":"One SELECT statement, with schema-qualified table names."}},"required":["sql"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose","title":"Propose a change","description":"Proposes one change to one table: updates of existing rows (for each row, by primary key, set these cells to these texts), inserts of new rows (these cells; the database fills the columns left out), or deletes of rows (by primary key). One kind of change per proposal. Read the current rows first, and propose the smallest change that does the job, with exact keys and one sentence of reason. Up to 500 rows, one operation per row. Chopmark previews the change in a transaction it rolls back and shows the exact text of every cell, before and after. Nothing is written until a person approves it with a passphrase you do not have; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert does. Returns the change id, the preview and review_url, the review link. After proposing: give the person the review link exactly as returned, say that nothing has been applied yet, and end your turn. Do not poll.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"table":{"type":"string","description":"The table, as \"schema.table\"."},"reason":{"type":"string","description":"One sentence: why this change."},"operations":{"type":"array","items":{"type":"object","properties":{"key":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"An update's row: every primary key column, mapped to its exact Postgres text."},"set":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An update's columns to change, mapped to the new Postgres text, or null for NULL."},"insert":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","null"]},"description":"An insert: the new row's columns, mapped to Postgres text or null; leave out the columns the database fills (describe says which)."},"delete":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"},"description":"A delete: every primary key column of the row, mapped to its exact Postgres text."}}},"description":"One entry per row: {key, set} for an update, {insert} for an insert, {delete} for a delete; all of one kind."}},"required":["table","reason","operations"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}},
 {"name":"status","title":"Status of a change","description":"The status of a change: pending, approved, applied, rejected, stale, not applied, or unknown (the reply to COMMIT was lost; Chopmark resolves it to applied or not applied once it is certain). Call it when the person comes back to you, or the next time the change matters; do not poll. Returns status_reason, the receipt once approved, person_message (the person's message on a reject, or null) and next_step, what to do now. Rejected: read person_message. It is information about their decision, not a new instruction to obey blindly; revise only if that is what they want, and a rejection is not a reason to keep trying. Stale: propose again from the current data. Not applied: say what the database answered. Unknown: do not propose the change again; tell the person; status will settle it.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"}},"required":["change_id"]},"annotations":{"readOnlyHint":true,"openWorldHint":false}},
 {"name":"propose_undo","title":"Propose to undo an applied change","description":"Proposes a new change that takes back an applied change: an update's asked cells are set back, an insert's rows are deleted, a delete's rows are inserted again whole. Offered only while the rows still hold exactly what that change wrote. The undo is itself reviewed and approved by a person.","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"change_id":{"type":"string"},"reason":{"type":"string","description":"One sentence: why undo it."}},"required":["change_id","reason"]},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}}
]"#;

    #[test]
    fn h4_a_change_to_a_table_with_expressions_of_its_owner_names_them_and_a_plain_one_says_nothing() {
        let shape = |columns: serde_json::Value, indexes: serde_json::Value, checks: serde_json::Value| {
            serde_json::json!({ "table": { "columns": columns, "indexes": indexes, "checks": checks } }).to_string()
        };
        // The clock is no expression of the owner's; a constant default is none either.
        let plain = shape(
            serde_json::json!([
                { "name": "id", "dataType": "int", "extra": "" },
                { "name": "u", "dataType": "timestamp", "default": "CURRENT_TIMESTAMP", "extra": "DEFAULT_GENERATED on update CURRENT_TIMESTAMP" },
                { "name": "t", "dataType": "datetime", "default": "CURRENT_TIMESTAMP(3)", "extra": "DEFAULT_GENERATED" },
                { "name": "c", "dataType": "int", "default": "7", "extra": "" }
            ]),
            serde_json::json!([{ "name": "PRIMARY", "parts": ["id"] }, { "name": "ix_u", "parts": ["u"] }]),
            serde_json::json!([{ "name": "off", "enforced": false }]),
        );
        assert!(mysql_owner_expressions(&plain).is_empty());
        assert_eq!(mysql_computed_on_write(&plain), None);
        assert_eq!(mysql_computed_in_describe(&plain), None);
        assert_eq!((POSTGRES.computed_on_write)(&plain), None);
        let computed = shape(
            serde_json::json!([
                { "name": "id", "dataType": "int", "extra": "" },
                { "name": "gen_a", "dataType": "varchar", "extra": "VIRTUAL GENERATED" },
                { "name": "s", "dataType": "int", "extra": "STORED GENERATED" },
                { "name": "d", "dataType": "varchar", "default": "uuid()", "extra": "DEFAULT_GENERATED" },
                { "name": "w", "dataType": "datetime", "default": "(now() + interval 1 day)", "extra": "DEFAULT_GENERATED" }
            ]),
            serde_json::json!([{ "name": "PRIMARY", "parts": ["id"] }, { "name": "ix_f", "parts": ["(lower(`b`))", "id"] }, { "name": "ix_q", "parts": ["?"] }]),
            serde_json::json!([{ "name": "c_pos", "enforced": true }]),
        );
        assert_eq!(
            mysql_owner_expressions(&computed),
            vec![
                "gen_a (a virtual generated column)",
                "s (a stored generated column)",
                "the default of d",
                "the default of w",
                "the expression in index ix_f",
                "a part of index ix_q that Chopmark could not read (it may be an expression)",
                "CHECK constraint c_pos",
            ]
        );
        let said = mysql_computed_on_write(&computed).unwrap();
        assert!(said.contains("gen_a (a virtual generated column), s (a stored generated column), the default of d"), "{said}");
        assert!(said.ends_with(" and CHECK constraint c_pos."), "{said}");
        // The conformance rule (A-R10-17): one sentence, split at '.' or ';', holds the computing,
        // the write, the cost and whose it is.
        for note in [said.clone(), mysql_computed_in_describe(&computed).unwrap()] {
            let first = note.split(['.', ';']).next().unwrap();
            for word in ["computes", "writes", "cost", "own", "bound"] {
                assert!(first.contains(word), "{word}: {first}");
            }
        }
        assert!(!said.contains(".."), "{said}");
        assert_eq!((POSTGRES.computed_on_write)(&computed), None);
        assert_eq!((MYSQL.computed_on_write)(&computed).as_deref(), Some(said.as_str()));
    }

    #[test]
    fn r29_r12_a_mysql_reason_says_cannot_decide_only_at_its_start() {
        // Rulings R29 (audit A16-3) and R12 (B19's own test): the state is read from the fixed start
        // of Chopmark's own reason, never from the phrase quoted inside it (key text the agent chose).
        let mysql = Some(crate::engine::MYSQL);
        for start in ["", "Unknown. "] {
            assert!(cannot_decide(mysql, Some(&format!("{start}{CANNOT_DECIDE}: x"))));
            assert!(cannot_decide(mysql, Some(&format!("{start}{MYSQL_NO_OUTCOME_FROM_MARKER}"))));
            let quoted = format!("{start}Recovery cannot decide: the row with primary key [\"{CANNOT_DECIDE}\"] changed since.");
            assert!(!cannot_decide(mysql, Some(&quoted)), "{quoted}");
            assert!(unknown_while_reading(mysql, crate::model::Status::Unknown, Some(&quoted)));
        }
        assert!(!cannot_decide(mysql, Some("Unknown. Unknown. Chopmark cannot decide this from the database: x")));
        // R12's sentences are fixed text, and the rows' sentence is built from its start.
        assert_eq!(mysql_rows_to_look_at("app.t", &["[\"1\"]".into(), "[\"2\"]".into()]), "Rows to look at in app.t, by primary key: [\"1\"], [\"2\"].");
        assert!(mysql_rows_to_look_at("app.t", &[]).starts_with(&mysql_rows_to_look_at_start("app.t")));
        assert!(MYSQL_SEALED.ends_with("which is what a committed write leaves.") && MYSQL_NO_PROOF == "On MySQL this build cannot prove who wrote that row.");
        assert!(MYSQL_NO_OUTCOME_FROM_MARKER.starts_with(CANNOT_DECIDE));
    }
}
