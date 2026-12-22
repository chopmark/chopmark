// The marker tables on MySQL (plan 6.5, 6.9; ruling 4; audit M2-2, M2-3, M2-8).
//
// Whether a change was applied is read from chopmark.applied, so it and
// chopmark.installation must be exactly as init made them: stored by InnoDB (a rollback
// undoes nothing in MyISAM, and a crash empties a MEMORY table), with plan 6.5's columns,
// character sets, collations, keys and CHECK, and no triggers or foreign keys. Every check
// reads them from the catalog before either table's rows are read, and any difference
// refuses, with the sentences the Postgres engine uses (A-B3).
//
// The seal (M2-3). A marker row carries, in its column `mac`, HMAC-SHA256 under the
// installation's secret (the configuration's lock_secret; out of the agent's reach only when
// Chopmark runs as another operating-system user, ruling P1-3) of the
// change id and digest. A row is proof that a change was applied only when its seal is right
// and this installation's record of the change shows an attempt that was saved before its
// COMMIT (`judge`). Anyone else can write a row (an account with INSERT on chopmark.*), and the
// agent knows the change id and digest; no one without lock_secret can make the seal. A row that is not proof
// is never "applied", and is never written over: the change is "not applied" when no attempt of
// Chopmark's reached COMMIT, and "unknown" when one did. Apply and recovery judge a row with
// the same function, so they give the same answer (M2-8).
//
// The mark (M2-2). init puts one row of its own in chopmark.applied, under an id derived from
// the secret: its digest column holds a random token (made each time init marks the table),
// and its seal covers the installation id and that token. The preview records the token in
// the change's shape. "No marker row" may be read as "not applied" only when the mark, read
// with FOR SHARE in the same transaction as the marker lookup, is there, sealed, and the one
// the change was proposed under. TRUNCATE, DROP and CREATE (at any clock), and a spare table
// renamed into place all lose it; init marking the table again gives a new token, so a change
// proposed before keeps its old one, and apply refuses it (audit M4-11). The mark catches an
// accident only: an account that can empty or replace the table can copy the mark back, and
// one that can delete can take a marker row away (audit M4-4). So neither a marker row nor a
// missing one decides alone: the change's rows are the second witness (below, audit M4-1).
//
// MySQL keeps a table's grants when the table is dropped (ASSUMPTIONS, contradiction 4): a
// chopmark.applied dropped and made again gets the writer's grants back, empty, and without
// the mark.
//
// No upgrade: marker tables without `mac` were made only by builds of 18 December 2026, which
// were never released; init refuses such a table as not as init makes it.

use super::catalog::{TableShape, read_table};
use super::sql::{self, send};
use super::wire::{Conn, WireError};
use crate::term::Line;
use crate::util::{hex, keyed_hash, same_secret};

/// One way a marker table differs from what init makes, with the SQL that puts it right.
#[derive(Clone, Debug, PartialEq)]
pub struct Difference {
    pub text: String,
    pub fix: Option<String>,
}

struct ExpectedColumn {
    name: &'static str,
    column_type: &'static str,
    charset: Option<&'static str>,
    collation: Option<&'static str>,
    nullable: bool,
}

const APPLIED: [ExpectedColumn; 5] = [
    ExpectedColumn { name: "change_id", column_type: "varchar(36)", charset: Some("ascii"), collation: Some("ascii_bin"), nullable: false },
    ExpectedColumn { name: "digest", column_type: "char(64)", charset: Some("ascii"), collation: Some("ascii_bin"), nullable: false },
    ExpectedColumn { name: "approver", column_type: "varchar(200)", charset: Some("utf8mb4"), collation: Some("utf8mb4_bin"), nullable: false },
    ExpectedColumn { name: "applied_at", column_type: "datetime(6)", charset: None, collation: None, nullable: false },
    // Null in a row someone else wrote without one: such a row is never proof.
    ExpectedColumn { name: "mac", column_type: "char(64)", charset: Some("ascii"), collation: Some("ascii_bin"), nullable: true },
];

const INSTALLATION: [ExpectedColumn; 3] = [
    ExpectedColumn { name: "only_row", column_type: "tinyint", charset: None, collation: None, nullable: false },
    ExpectedColumn { name: "id", column_type: "char(36)", charset: Some("ascii"), collation: Some("ascii_bin"), nullable: false },
    ExpectedColumn { name: "created_at", column_type: "datetime(6)", charset: None, collation: None, nullable: false },
];

/// The DDL init runs for the marker tables (plan 6.5), as it prints it.
pub const CREATE_DATABASE: &str = "CREATE DATABASE IF NOT EXISTS `chopmark`";
pub const CREATE_APPLIED: &str = "CREATE TABLE IF NOT EXISTS `chopmark`.`applied` (\n      `change_id`  VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,\n      `digest`     CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,\n      `approver`   VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,\n      `applied_at` DATETIME(6) NOT NULL,\n      `mac`        CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL\n  ) ENGINE=InnoDB";
pub const CREATE_INSTALLATION: &str = "CREATE TABLE IF NOT EXISTS `chopmark`.`installation` (\n      `only_row`   TINYINT NOT NULL PRIMARY KEY CHECK (`only_row` = 1),\n      `id`         CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,\n      `created_at` DATETIME(6) NOT NULL\n  ) ENGINE=InnoDB";

fn describe(c: &ExpectedColumn) -> String {
    let null = if c.nullable { "" } else { " not null" };
    match (c.charset, c.collation) {
        (Some(cs), Some(co)) => format!("{} character set {cs} collation {co}{null}", c.column_type),
        _ => format!("{}{null}", c.column_type),
    }
}

/// The differences of one marker table from what init makes; `shape` None: it is missing.
fn table_differences(name: &str, shape: Option<&TableShape>, columns: &[ExpectedColumn], check: Option<&str>, out: &mut Vec<Difference>) {
    let table = format!("chopmark.{name}");
    let quoted = format!("`chopmark`.`{name}`");
    let mut add = |text: String, fix: Option<String>| out.push(Difference { text, fix });
    let Some(shape) = shape else {
        add(format!("{table} is missing"), None);
        return;
    };
    if shape.kind != "BASE TABLE" {
        add(format!("{table} is not a table (it is a {})", shape.kind.to_ascii_lowercase()), None);
        return;
    }
    match shape.engine.as_deref() {
        Some(e) if e.eq_ignore_ascii_case("InnoDB") => {}
        Some(e) => add(format!("{table} is stored by {e}, which does not roll back, not by InnoDB"), Some(format!("ALTER TABLE {quoted} ENGINE=InnoDB;"))),
        None => add(format!("{table} names no storage engine"), None),
    }
    if shape.partitioned() {
        add(format!("{table} is partitioned"), Some(format!("ALTER TABLE {quoted} REMOVE PARTITIONING;")));
    }
    if !shape.triggers.is_empty() {
        let names: Vec<String> = shape.triggers.iter().map(|t| t.name.clone()).collect();
        let fix = names.iter().map(|t| format!("DROP TRIGGER `chopmark`.{};", sql::quote(t))).collect::<Vec<_>>().join(" ");
        add(format!("{table} has triggers ({})", names.join(", ")), Some(fix));
    }
    for want in columns {
        match shape.column(want.name) {
            None => add(format!("{table} has no column {}", want.name), None),
            Some(c) => {
                let null = if c.nullable { "" } else { " not null" };
                let is = match (&c.charset, &c.collation) {
                    (Some(cs), Some(co)) => format!("{} character set {cs} collation {co}{null}", c.column_type),
                    _ => format!("{}{null}", c.column_type),
                };
                let extra_ok = c.extra.is_empty() && c.default.is_none() && c.generation.is_none();
                if is != describe(want) || !extra_ok {
                    let shown = if extra_ok { is } else { format!("{is} {} (default {})", c.extra, c.default.as_deref().unwrap_or("none")) };
                    add(format!("column {} of {table} is \"{}\", not \"{}\"", want.name, shown.trim(), describe(want)), None);
                }
            }
        }
    }
    for c in &shape.columns {
        if !columns.iter().any(|w| w.name == c.name) {
            add(format!("{table} has a column Chopmark did not make: {}", c.name), Some(format!("ALTER TABLE {quoted} DROP COLUMN {};", sql::quote(&c.name))));
        }
    }
    let key = columns[0].name;
    let indexes: Vec<String> = shape.indexes.iter().map(|i| format!("{}{} ({})", if i.unique { "unique " } else { "" }, i.name, i.parts.join(", "))).collect();
    let want_index = format!("unique PRIMARY ({key})");
    if indexes != [want_index.clone()] {
        add(format!("the indexes of {table} are ({}), not ({want_index})", indexes.join("; ")), None);
    }
    if !shape.keys.is_empty() || !shape.referenced_by.is_empty() {
        add(format!("the constraints of {table} include foreign keys, which init does not make"), None);
    }
    let checks: Vec<String> = shape.checks.iter().map(|c| format!("{}{}", c.clause, if c.enforced { "" } else { " NOT ENFORCED" })).collect();
    let want_checks: Vec<String> = check.map(|c| vec![c.to_string()]).unwrap_or_default();
    if checks != want_checks {
        add(format!("the constraints of {table} are ({}), not ({})", checks.join("; "), want_checks.join("; ")), None);
    }
}

/// Every way the two marker tables differ from what init makes. Reads the catalog only.
pub async fn check(conn: &mut Conn) -> Result<Vec<Difference>, WireError> {
    let applied = read_table(conn, "chopmark", "applied").await?;
    let installation = read_table(conn, "chopmark", "installation").await?;
    Ok(differences(applied.as_ref(), installation.as_ref()))
}

/// The differences, from the two shapes (pure, for tests).
pub fn differences(applied: Option<&TableShape>, installation: Option<&TableShape>) -> Vec<Difference> {
    let mut out = Vec::new();
    table_differences("applied", applied, &APPLIED, None, &mut out);
    table_differences("installation", installation, &INSTALLATION, Some("(`only_row` = 1)"), &mut out);
    out
}

/// The differences in one sentence, for a refusal, a status or an error.
pub fn sentence(differences: &[Difference]) -> String {
    let texts: Vec<&str> = differences.iter().map(|d| d.text.as_str()).collect();
    let fixes: Vec<&str> = differences.iter().filter_map(|d| d.fix.as_deref()).collect();
    let mut out = format!(
        "the tables chopmark.applied and chopmark.installation must be as init made them (InnoDB tables with their columns, keys and CHECK, and no triggers), because whether a change was applied is read from them: {}",
        texts.join("; ")
    );
    if !fixes.is_empty() {
        out.push_str(&format!(". An administrator can put that right with: {}", fixes.join(" ")));
    }
    out
}

fn parts(differences: &[Difference]) -> (Vec<String>, Vec<String>) {
    (differences.iter().map(|d| format!("{}.", d.text)).collect(), differences.iter().filter_map(|d| d.fix.clone()).collect())
}

/// What init says, running nothing, when a chopmark database made before it is not as init
/// makes it.
pub fn before_init_refusal(differences: &[Difference]) -> Vec<Line> {
    let (texts, fixes) = parts(differences);
    crate::term::listed_error(
        "A database named chopmark exists on this server already, and its tables are not as init makes them, so init will not run anything on it.",
        &texts,
        "Whether a change was applied is read from chopmark.applied and chopmark.installation, so they must be InnoDB tables with init's columns, keys and CHECK, and no triggers. Nothing was changed.",
        if fixes.is_empty() { "Drop the database chopmark, or put its tables right." } else { "An administrator can put them right:" },
        &fixes,
    )
}

/// What serve says, and does not start, when the marker tables differ.
pub fn serve_refusal(differences: &[Difference]) -> Vec<Line> {
    let (texts, fixes) = parts(differences);
    crate::term::listed_error(
        "chopmark.applied and chopmark.installation are not as init made them, so Chopmark will not start.",
        &texts,
        "Whether a change was applied is read from these tables, so they must be InnoDB tables with their columns, keys and CHECK, and no triggers.",
        if fixes.is_empty() { "" } else { "An administrator can put them right:" },
        &fixes,
    )
}

// ---- the seal and the mark ------------------------------------------------------------------

fn mac(secret: &str, message: &str) -> String {
    hex(&keyed_hash(secret.as_bytes(), message.as_bytes()))
}

/// The seal of a change's marker row: HMAC-SHA256 under the secret of its id and digest, made
/// by the one function every engine uses (ruling P2-2).
pub fn seal(secret: &str, change_id: &str, digest: &str) -> String {
    crate::engine::marker_seal(secret, change_id, digest)
}

/// The key of H4's turn for this installation (ruling J2): HMAC-SHA256 under the secret, so an
/// account that knows the installation id cannot compute the turn's lock name.
pub fn turn_key(secret: &str, installation: &str) -> String {
    mac(secret, &format!("chopmark mysql turn\n{installation}"))
}

/// The key of the lock that says an approval is waiting for H4's turn, or holds it (ruling K1),
/// keyed as the turn's is.
pub fn waiting_key(secret: &str, installation: &str) -> String {
    mac(secret, &format!("chopmark mysql turn wait\n{installation}"))
}

/// The id of this installation's mark in chopmark.applied: never a change id (those are
/// UUIDs), and another installation's on the same server has another one.
pub fn mark_id(secret: &str) -> String {
    format!("mark-{}", &mac(secret, "chopmark mysql mark id")[..31])
}

/// The seal of the mark: HMAC-SHA256 under the secret of the installation id and the token.
pub fn mark_seal(secret: &str, installation_id: &str, token: &str) -> String {
    mac(secret, &format!("chopmark mysql mark\n{installation_id}\n{token}"))
}

/// A row of chopmark.applied as read.
#[derive(Clone, Debug, PartialEq)]
pub struct MarkerRow {
    pub digest: String,
    pub seal: Option<String>,
    pub applied_at: String,
}

/// The row of chopmark.applied with this change id; `lock`: FOR SHARE.
pub async fn read_row(conn: &mut Conn, change_id: &str, lock: bool) -> Result<Option<MarkerRow>, WireError> {
    let found = send::rows(conn, &sql::marker_read(change_id, lock)).await?;
    let Some(r) = found.into_iter().next() else { return Ok(None) };
    if r.len() != 3 {
        return Err(WireError::Refused(format!("MySQL answered a read of chopmark.applied with {} columns where Chopmark asked for 3.", r.len())));
    }
    Ok(Some(MarkerRow { digest: r[0].clone().unwrap_or_default(), seal: r[1].clone(), applied_at: r[2].clone().unwrap_or_default() }))
}

/// The mark init put in chopmark.applied, as read now.
#[derive(Clone, Debug, PartialEq)]
pub enum Mark {
    /// There and sealed: its token.
    Sealed(String),
    Missing,
    /// A row at the mark's id whose seal is not this installation's.
    Unsealed,
}

/// The mark, judged from its row (pure).
pub fn mark_of(row: Option<&MarkerRow>, secret: &str, installation_id: &str) -> Mark {
    let Some(row) = row else { return Mark::Missing };
    let token_ok = row.digest.len() == 64 && row.digest.bytes().all(|b| b.is_ascii_hexdigit());
    match &row.seal {
        Some(s) if token_ok && same_secret(s.as_bytes(), mark_seal(secret, installation_id, &row.digest).as_bytes()) => Mark::Sealed(row.digest.clone()),
        _ => Mark::Unsealed,
    }
}

/// Reads the mark; `lock`: FOR SHARE, so that no one deletes it while the transaction reads.
pub async fn read_mark(conn: &mut Conn, secret: &str, installation_id: &str, lock: bool) -> Result<Mark, WireError> {
    Ok(mark_of(read_row(conn, &mark_id(secret), lock).await?.as_ref(), secret, installation_id))
}

/// Why chopmark.applied is not the table that held a change's marker (for apply with an
/// earlier attempt, and recovery), or None when it is: its mark is there, sealed, and the one
/// recorded when the change was proposed.
pub fn untrusted_for(mark: &Mark, recorded: Option<&str>) -> Option<String> {
    match (mark, recorded) {
        (Mark::Sealed(token), Some(r)) if token == r => None,
        (Mark::Sealed(_), _) => Some(
            "chopmark.applied does not hold the mark it had when this change was proposed: init marked it again since (it had been emptied, made again or replaced), or the change's record names no mark"
                .into(),
        ),
        (other, _) => untrusted(other),
    }
}

/// Why chopmark.applied cannot be trusted at all now, or None.
pub fn untrusted(mark: &Mark) -> Option<String> {
    match mark {
        Mark::Sealed(_) => None,
        Mark::Missing => Some("chopmark.applied does not hold the row init put in it to mark it as Chopmark's marker table (the table was emptied, made again or replaced)".into()),
        Mark::Unsealed => Some(
            "chopmark.applied holds a row where init put its mark, but without Chopmark's seal (the row was changed, or the table was emptied, made again or replaced)".into(),
        ),
    }
}

/// What a person can do about an untrusted marker table, for a refusal before anything is written.
pub const REMARK: &str = "Chopmark reads whether a change was applied from this table, so it uses it again only once init marks it again: run chopmark init --replace (with the same --dir). A change whose outcome is unknown stays unknown until a person looks";

/// What a person can do about a change whose outcome cannot be read (ruling R3-5, audit M5-4,
/// M5-68): the rows decide nothing alone.
pub const LOOK: &str = "A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not; MySQL's binary log, where it is kept, shows which transactions wrote them.";

/// Recovery's sentence when the marker table is not trusted for the change.
pub fn recovery_cannot(why: &str) -> String {
    format!(
        "Recovery cannot decide: {why}, so its having no row for this change does not show that the change was not applied. {LOOK} If chopmark.applied was emptied or replaced by mistake, putting back its rows as they were just before that lets Chopmark decide. Chopmark will try again."
    )
}

// ---- the rows, the second witness (audit M4-1, M4-4) -----------------------------------------
//
// A marker row is evidence, not proof: its seal travels in the text of the INSERT, which other
// accounts can read before COMMIT (performance_schema, the process list, the general log), and
// any account that can delete from or empty chopmark.applied can take a marker away. So
// "applied" from a marker, and "not applied" from a missing one or one that is not proof, also
// need the change's rows, read in the same transaction as the marker, under the change's named
// lock (recovery reads them with no row lock, ruling R3-4; apply with an attempt on record, with
// FOR SHARE):
//   - applied: every cell the change writes holds the after value saved with the attempt (an
//     inserted row: is there with the values it gives);
//   - not applied: every such cell holds its before value (an inserted row: is not there), with an
//     attempt on record or not, beside no marker row or a row that is not proof (ruling B1). A
//     record read from disk with no attempt may have been restored from a copy made before its
//     attempt was saved (audit M5-2), so "COMMIT was never sent" is known only inside the apply
//     that did not send it (ruling R3-3);
//   - not applied, inside the apply that never sent COMMIT (it settles a deadlock or a lost
//     connection from the marker): the rows are not seen to hold the after image (another
//     session's locks, or a table being altered, must not keep such an apply unknown).
// A change whose after image is its before image in every row (it sets each value to what it
// was) cannot be told apart by its rows, so the marker alone would decide; it never does: such
// a change with an attempt on record stays unknown when its reply is lost. Anything else is
// unknown, with a sentence. What remains: someone who writes the same after values, or puts the
// before values back, after the write; the rows cannot show that.
//
// The cells compared are the ones the change writes (ruling F2, audit M7-10; `rows_read`): a write
// by the application to another column of a change's row decides nothing either way, and a
// column MySQL fills or changes by itself is never compared (Addendum 7, W1).

/// What a change's rows hold now, against its images on record.
#[derive(Clone, Debug, PartialEq)]
pub enum Rows {
    /// Every row holds its after image, and at least one after image differs from its before image.
    After,
    /// Every row holds its before image (an inserted row is not there), and at least one differs.
    Before,
    /// Every row holds its after image, which is its before image too: the rows cannot tell.
    Same,
    /// Neither image throughout: what differs, as a phrase.
    Other(String),
    /// The rows could not be compared: why, as a phrase.
    Unreadable(String),
}

/// Compares the rows read now with the images on record (pure); see `rows_read`.
#[cfg(test)]
pub fn rows_hold(change: &crate::model::Change, now: &[Option<Vec<crate::model::Cell>>]) -> Rows {
    rows_read(change, now).rows
}

/// What the rows read now hold, with what a sentence may say of them (ruling F2).
#[derive(Clone, Debug, PartialEq)]
pub struct Read {
    pub rows: Rows,
    /// Where the rows hold their before image: which rows and cells, as a phrase naming them.
    pub before: String,
    /// Where the cells the change writes hold its values: whether another column of its rows
    /// holds another value than the after image on record, so the "applied" sentence names cells
    /// and never claims the whole row (Addendum 7, W4).
    pub others_differ: bool,
}

/// The state of one row of a change against its images, on the cells the change writes.
enum RowIs {
    After,
    Before,
    /// Its after image is its before image on every cell compared (or it has no cell to compare).
    Same,
    /// Neither: why, as a phrase that names the row and the cell.
    Neither(String),
}

/// Compares the rows read now (`now[i]` for `change.rows[i]`, read by its key; None: no row)
/// with the images on record (pure). The after image is the one saved with the attempt when
/// there is one; with no attempt, the reviewed one (apply writes exactly that, or nothing).
///
/// Ruling F2 (audit M7-10): only the cells the change writes are compared: for an update, the
/// columns of its `set`, in each row found by its key; for an insert, whether the row is there,
/// and the columns it gives. A column MySQL fills or changes by itself (a DEFAULT, ON UPDATE
/// CURRENT_TIMESTAMP, a generated column) is never compared, in either direction (Addendum 7,
/// W1). So a write by the application to another column of the row decides nothing.
pub fn rows_read(change: &crate::model::Change, now: &[Option<Vec<crate::model::Cell>>]) -> Read {
    // A record an earlier build made holds the virtual generated columns in its images; the rows
    // read now do not (ruling H1). Its images are compared without them.
    let projected = super::preview::without_virtual(change);
    let change: &crate::model::Change = &projected;
    let unreadable = |why: &str| Read { rows: Rows::Unreadable(why.into()), before: String::new(), others_differ: false };
    let saved = match &change.attempt {
        Some(attempt) => match &attempt.read_back {
            Some(rows) if rows.len() == change.rows.len() => Some(rows),
            _ => return unreadable("the attempt on record holds no after values for every row"),
        },
        None => None,
    };
    if now.len() != change.rows.len() || change.rows.is_empty() {
        return unreadable("not every row of the change could be read");
    }
    let index: std::collections::HashMap<&str, usize> = change.columns.iter().enumerate().map(|(i, c)| (c.name.as_str(), i)).collect();
    let insert = change.action() == crate::model::Action::Insert;
    let shown = |i: usize| change.columns.get(i).map(|c| crate::engine::words::mysql_shown_name(&c.name)).unwrap_or_default();
    let mut states = Vec::with_capacity(change.rows.len());
    let mut others_differ = false;
    for (i, row) in change.rows.iter().enumerate() {
        let key = crate::model::key_text(&change.primary_key, &row.key);
        let after = match saved {
            Some(rows) => Some(&rows[i]),
            None => (!row.after.is_empty()).then_some(&row.after),
        };
        let Some(after) = after else { return unreadable("the record holds no after values for every row") };
        // Ruling K2 (audit M8-2): every cell the change names (an update's set, an insert's given
        // values) is compared, whatever MySQL would do to that column by itself; only the columns
        // it does not name are left out (W1). The apply writes a named cell as given, and MySQL
        // stores an explicit value as given (an ON UPDATE CURRENT_TIMESTAMP column included).
        let mut cells = Vec::with_capacity(row.asked.0.len());
        for column in row.asked.keys() {
            match index.get(column.as_str()) {
                Some(c) => cells.push(*c),
                None => return unreadable("the record names a column its images do not hold"),
            }
        }
        let at = |image: &[crate::model::Cell], c: usize| image.get(c).cloned().flatten();
        let state = match (now[i].as_ref(), insert) {
            (None, true) => RowIs::Before,
            (None, false) => RowIs::Neither(format!("the row with primary key {key} is not there")),
            (Some(is), true) => match cells.iter().find(|c| at(is, **c) != at(after, **c)) {
                None => RowIs::After,
                Some(c) => RowIs::Neither(format!("the row with primary key {key} is there, but its column {} does not hold the value this change gives it", shown(*c))),
            },
            (Some(is), false) => {
                let before = &row.before;
                if cells.iter().all(|c| at(before, *c) == at(after, *c)) {
                    if cells.iter().all(|c| at(is, *c) == at(after, *c)) { RowIs::Same } else { RowIs::Neither(format!("the row with primary key {key} changed since")) }
                } else if cells.iter().all(|c| at(is, *c) == at(after, *c)) {
                    RowIs::After
                } else if cells.iter().all(|c| at(is, *c) == at(before, *c)) {
                    RowIs::Before
                } else {
                    let c = cells.iter().find(|c| at(is, **c) != at(after, **c) && at(is, **c) != at(before, **c)).or_else(|| cells.iter().find(|c| at(is, **c) != at(after, **c)));
                    RowIs::Neither(match c {
                        Some(c) if cells.iter().any(|c| at(is, *c) == at(after, *c) && at(before, *c) != at(after, *c)) && at(is, *c) == at(before, *c) => format!(
                            "in the row with primary key {key}, some cells this change writes hold its values and its column {} holds its value from before the change",
                            shown(*c)
                        ),
                        Some(c) => format!("column {} of the row with primary key {key} holds neither its value from before the change nor the value this change writes", shown(*c)),
                        None => format!("the row with primary key {key} holds neither"),
                    })
                }
            }
        };
        if matches!(state, RowIs::After | RowIs::Same)
            && let Some(is) = now[i].as_ref()
        {
            let width = after.len().max(is.len());
            let mut written = vec![false; width];
            for c in &cells {
                if *c < width {
                    written[*c] = true;
                }
            }
            others_differ |= (0..width).any(|c| !written[c] && at(is, c) != at(after, c));
        }
        states.push((key, state));
    }
    let after = states.iter().all(|(_, s)| matches!(s, RowIs::After | RowIs::Same));
    let differs = states.iter().any(|(_, s)| !matches!(s, RowIs::Same));
    let before = states.iter().all(|(_, s)| matches!(s, RowIs::Before | RowIs::Same));
    let named_before = || {
        let first = states.iter().find(|(_, s)| matches!(s, RowIs::Before)).map(|(k, _)| k.clone()).unwrap_or_default();
        let n = states.iter().filter(|(_, s)| matches!(s, RowIs::Before)).count();
        let what = if insert { format!("the row with primary key {first} is not there") } else { format!("the cells this change writes in the row with primary key {first} hold their values from before the change") };
        if n > 1 { format!("{what}, and so for {} more rows", n - 1) } else { what }
    };
    let rows = if !differs && after {
        Rows::Same
    } else if after {
        Rows::After
    } else if before {
        Rows::Before
    } else {
        Rows::Other(match states.iter().find_map(|(_, s)| if let RowIs::Neither(w) = s { Some(w.clone()) } else { None }) {
            Some(w) => w,
            None => {
                let a = states.iter().find(|(_, s)| matches!(s, RowIs::After)).map(|(k, _)| k.clone()).unwrap_or_default();
                format!("the cells this change writes in the row with primary key {a} hold its values, while {}", named_before())
            }
        })
    };
    let before = if rows == Rows::Before { named_before() } else { String::new() };
    Read { rows, before, others_differ: others_differ && after }
}

/// What a verdict says of a marker row it does not prove anything by (fix round 4, PD-4): true in
/// every state, because neither apply nor recovery ever writes over a marker row. It does not say
/// that Chopmark wrote nothing: beside a row Chopmark's own apply may have written and committed,
/// that is not known.
const LEFT: &str = "Chopmark left that row as it is.";

/// A verdict from a marker row (judge), confirmed by the rows or made unknown. `unsent`: the
/// caller is the apply that has not sent COMMIT (ruling B1, review R6b-3): only there may rows
/// that are not seen to hold the after values count towards "not applied" with no attempt on
/// record, as in `missing`.
pub fn confirm(verdict: Verdict, attempted: bool, unsent: bool, rows: &Rows) -> Verdict {
    let left = LEFT;
    match verdict {
        Verdict::Applied(at) => match rows {
            Rows::After => Verdict::Applied(at),
            Rows::Same => Verdict::Unknown(format!(
                "chopmark.applied holds this change's marker row, sealed by Chopmark, but the change sets every value to what it already was, so its rows cannot confirm that it was written, and a marker row alone is not proof. {left} {LOOK}"
            )),
            other => Verdict::Unknown(format!(
                "chopmark.applied holds this change's marker row, sealed by Chopmark, but the change's rows do not hold the after values saved with its attempt in the cells this change writes ({}). They may have been changed since, or the write may not have happened and someone else wrote that marker row. {left} {LOOK}",
                rows_phrase(other)
            )),
        },
        Verdict::NotApplied(said) => match not_shown(unsent && !attempted, rows) {
            // The apply that never sent COMMIT, beside a row that is not its proof (ruling E7):
            // what the rows hold, and nothing about who wrote anything before.
            None if unsent && !attempted && said.ends_with(THIS_ATTEMPT) => Verdict::NotApplied(format!("{said} {}", weak_rows(rows))),
            None => Verdict::NotApplied(said),
            Some(why) => Verdict::Unknown(format!(
                "chopmark.applied holds a row for this change that is not a marker row sealed by Chopmark for it, so it is not Chopmark's proof either way, but {why}, so the change may have been written. {left} {LOOK}"
            )),
        },
        unknown => unknown,
    }
}

/// What the "applied" sentence adds where another column of the change's rows holds another
/// value than the after image on record (ruling F2, Addendum 7 W4): it names the cells, never the
/// whole row.
pub const CELLS_HOLD: &str = "The cells this change wrote hold its values; other columns of its rows hold other values now.";

/// `confirm`, from what `rows_read` read: an "unknown" beside a sealed marker row names the rows
/// whose cells hold their values from before the change, and an "applied" whose other columns
/// moved on carries CELLS_HOLD (ruling F2).
pub fn confirm_read(verdict: Verdict, attempted: bool, unsent: bool, read: &Read) -> (Verdict, Option<&'static str>) {
    match (&verdict, &read.rows) {
        (Verdict::Applied(_), Rows::After) => (verdict, read.others_differ.then_some(CELLS_HOLD)),
        (Verdict::Applied(_), Rows::Before) => (
            Verdict::Unknown(format!(
                "chopmark.applied holds this change's marker row, sealed by Chopmark, but the change's rows do not hold the after values saved with its attempt in the cells this change writes ({}). They may have been changed since, or the write may not have happened and someone else wrote that marker row. {LEFT} {LOOK}",
                read.before
            )),
            None,
        ),
        _ => (confirm(verdict, attempted, unsent, &read.rows), None),
    }
}

// ---- ruling R12 of the owner's decisions (audit M7): no witness on MySQL ----------------------
//
// The truth rules above say what the marker row and the rows show. `Verdict::Applied` after
// `confirm_read` is what a committed write leaves: the marker row with Chopmark's seal, an attempt
// on record, and the cells the change writes holding its values. On MySQL none of that is proof:
// the seal is in the text of the marker INSERT, which accounts that see Chopmark's statements can
// copy, and an account with RELOAD can make COMMIT fail at will while another account holds the
// change's lock. So wherever apply.rs turns a verdict into an outcome, `no_witness` turns that
// verdict into "cannot decide", with R12's findings. "Applied" comes only from the server's OK to
// COMMIT, received by this process in this attempt (apply.rs, `apply`). With no marker row the
// truth rules stay as they were ("not applied" from the before values, M5-81 a stated limit).

/// A phrase that begins a sentence, as the middle of one: its first letter in lower case, unless the
/// first word is a name such as "MySQL's".
fn lower_first(text: &str) -> String {
    let word = text.split(' ').next().unwrap_or("");
    let mut chars = text.chars();
    match chars.next() {
        // A name has a capital after its first letter ("MySQL's"); a plain word has none.
        Some(first) if !word.chars().skip(1).any(char::is_uppercase) => first.to_lowercase().chain(chars).collect(),
        _ => text.to_string(),
    }
}

/// The reason of a change whose marker row and rows show what a committed write leaves
/// (`Verdict::Applied` after `confirm_read`), when the change's COMMIT was not answered with the
/// server's OK that Chopmark itself received (ruling R12). It begins with
/// `words::CANNOT_DECIDE` (ruling R29: the state is read from the reason's fixed start) and says
/// R12's three findings word for word (`words::MYSQL_SEALED`, `words::MYSQL_NO_PROOF`, the rows to
/// look at), what the cells the change writes hold, and what a person can read. `unsent`: the
/// caller is an apply that sent no COMMIT of its own and met the marker row of an earlier attempt
/// (Addendum 6, point 3): it writes nothing.
pub fn no_witness_reason(change: &crate::model::Change, read: &Read, unsent: bool) -> String {
    use crate::engine::words::{CANNOT_DECIDE, MYSQL_NO_PROOF, MYSQL_SEALED, mysql_commit_said, mysql_rows_to_look_at};
    let lead = if unsent {
        "an earlier attempt to apply this change did not get the server's OK to COMMIT.".to_string()
    } else {
        format!("{}, so Chopmark did not get the server's OK to COMMIT itself.", lower_first(mysql_commit_said(&change.history, true)))
    };
    let mut cells = if change.action() == crate::model::Action::Insert {
        "The rows this change inserts are there, and the cells it gives hold its values.".to_string()
    } else {
        "The cells this change writes hold its values.".to_string()
    };
    // Ruling F2: the cells, never the whole row.
    if read.others_differ {
        cells.push_str(" Other columns of its rows hold other values now.");
    }
    let keys: Vec<String> = change.rows.iter().map(|r| crate::model::key_text(&change.primary_key, &r.key)).collect();
    let rows = mysql_rows_to_look_at(&super::sql::table_label(&change.table.schema, &change.table.name), &keys);
    let this = if unsent { format!(" {THIS_ATTEMPT}") } else { String::new() };
    format!("{CANNOT_DECIDE}: {lead} {MYSQL_SEALED} {MYSQL_NO_PROOF} {cells} {rows}{this} {LOOK}")
}

/// Ruling R12: a verdict as an outcome may take it on MySQL. `Verdict::Applied` (what a committed
/// write leaves) becomes "cannot decide", saying what was found (`no_witness_reason`); every other
/// verdict is given back as it is. Every place in apply.rs that makes an outcome from a verdict
/// passes it through here first.
pub fn no_witness(verdict: Verdict, change: &crate::model::Change, read: &Read, unsent: bool) -> Verdict {
    match verdict {
        Verdict::Applied(_) => Verdict::Unknown(no_witness_reason(change, read, unsent)),
        other => other,
    }
}

/// The verdict when chopmark.applied, trusted for the change, holds no marker row for it.
/// `unsent`: the caller is the apply that never sent COMMIT (ruling R3-3). A "not applied"
/// says what was seen, never that nothing was written (audit M5-81).
pub fn missing(attempted: bool, unsent: bool, rows: &Rows) -> Verdict {
    let weak = unsent && !attempted;
    match not_shown(weak, rows) {
        // Review R6b-12: what is known is that this attempt sent no COMMIT, not that its
        // transaction was seen to end.
        None if weak => Verdict::NotApplied("This attempt sent no COMMIT, so it committed nothing, and chopmark.applied holds no marker row for this change.".into()),
        None if attempted => Verdict::NotApplied(
            "chopmark.applied holds no marker row for this change, and the cells it writes in its rows hold their values from before the change, so it was most likely not written (if someone wrote it, put those values back and took its marker row away, Chopmark cannot see it).".into(),
        ),
        None => Verdict::NotApplied(
            "chopmark.applied holds no marker row for this change, the cells it writes in its rows hold their values from before the change, and this record shows no attempt that reached COMMIT, so it was most likely not written.".into(),
        ),
        Some(_) if *rows == Rows::After => Verdict::Unknown(format!(
            "the cells this change writes in its rows hold its after values, but chopmark.applied holds no marker row for it: the change may have been written and its marker row taken away since, or someone else may have written the same values. {LOOK}"
        )),
        Some(why) => Verdict::Unknown(format!("chopmark.applied holds no marker row for this change, but {why}, so that does not show the change was not applied. {LOOK}")),
    }
}

/// Why the rows do not show "not applied", or None when they do (see above). `weak`: inside the
/// apply that never sent COMMIT, with no attempt on record.
fn not_shown(weak: bool, rows: &Rows) -> Option<String> {
    match (rows, weak) {
        (Rows::Before, _) => None,
        (Rows::Same | Rows::Other(_) | Rows::Unreadable(_), true) => None,
        (Rows::After, _) => Some("the cells this change writes in its rows hold its after values".into()),
        (Rows::Same, false) => Some("the change sets every value to what it already was, so its rows cannot show whether it was written".into()),
        (Rows::Other(what), false) => Some(format!("the cells this change writes hold neither their values from before the change nor its values ({what}), so they were changed since")),
        (Rows::Unreadable(why), _) => Some(format!("the change's rows could not be compared with the values on record ({why})")),
    }
}

/// What the change's rows hold, for the apply that never sent COMMIT and found a row in
/// chopmark.applied that is not its proof (ruling E7). "Most likely not written" only where the
/// rows hold their before values, as recovery says it.
fn weak_rows(rows: &Rows) -> String {
    match rows {
        Rows::Before => format!("The cells this change writes in its rows hold their values from before the change, so it was {}.", crate::engine::words::AS_SEEN),
        Rows::After => "The cells this change writes in its rows hold its after values.".into(),
        Rows::Same => "The change sets every value to what it already was, so its rows cannot show whether it was written before.".into(),
        Rows::Other(what) => format!("The cells this change writes hold neither their values from before the change nor its values ({what}), so whether the change was written before is not known."),
        Rows::Unreadable(why) => format!("The change's rows could not be compared with the values on record ({why}), so whether the change was written before is not known."),
    }
}

/// What the apply that found a row in chopmark.applied that is not its proof says of itself
/// (ruling E7): known of this attempt only.
const THIS_ATTEMPT: &str = crate::engine::words::THIS_ATTEMPT;

fn rows_phrase(rows: &Rows) -> String {
    match rows {
        Rows::After | Rows::Same => "they do".into(),
        Rows::Before => "they hold their values from before the change".into(),
        Rows::Other(what) => format!("{what}"),
        Rows::Unreadable(why) => format!("they could not be compared: {why}"),
    }
}

/// Why apply will not write a change proposed under another mark (audit M4-11): recovery could
/// never read its outcome from the table as it is now.
pub const MARKED_AGAIN: &str = "The marker table chopmark.applied was marked again since this change was proposed (it had lost its mark, and init marked it again), so Chopmark could not later read this change's outcome from it. Propose the change again";

/// What a marker row says of a change (M2-3, M2-8).
#[derive(Clone, Debug, PartialEq)]
pub enum Verdict {
    /// The marker row (and, after `confirm`, the rows) show what a committed write leaves, at this
    /// time. On MySQL that is never an outcome by itself (ruling R12 of the owner's decisions,
    /// audit M7): other accounts can read the seal and make COMMIT fail at will, so `no_witness`
    /// turns it into "cannot decide" wherever apply.rs makes an outcome. A change is applied on
    /// MySQL only from the server's OK to COMMIT that Chopmark itself received.
    Applied(String),
    NotApplied(String),
    Unknown(String),
}

/// Judges the row of chopmark.applied found with a change's id. `attempted`: this
/// installation's record of the change shows an attempt saved before its COMMIT. `unsent`: the
/// caller is the apply that has not sent COMMIT. Pure; apply and recovery both use it, so they
/// give the same answer for the same row and record.
///
/// A row that is not proof, with no attempt on record, is "not applied" in two senses (ruling
/// B1): inside the apply, which knows it wrote nothing; and for recovery of a record read from
/// disk, only with the rows at their before values (`confirm` makes it unknown otherwise), and
/// then saying what was read, since such a record may have been restored from a copy made
/// before its attempt was saved (audit M5-2).
pub fn judge(row: &MarkerRow, change_id: &str, digest: &str, attempted: bool, unsent: bool, secret: &str) -> Verdict {
    judge_here(row, change_id, digest, attempted, unsent, false, secret)
}

/// As `judge`, for the apply. `first`: this process proposed the change itself and has not
/// tried to apply it before (rulings E7, H2): only then does the apply that found a row that is
/// not its proof say that this Chopmark process has not tried to apply the change before. It
/// never says who wrote the row, nor that nothing was written beyond this attempt: another copy
/// of the installation may have applied the change. A record read from disk may be a copy made
/// before its attempt was saved (audit M5-2): its apply says that the record shows no attempt.
#[allow(clippy::too_many_arguments)]
pub fn judge_here(row: &MarkerRow, change_id: &str, digest: &str, attempted: bool, unsent: bool, first: bool, secret: &str) -> Verdict {
    let sealed = row.seal.as_deref().is_some_and(|s| same_secret(s.as_bytes(), seal(secret, change_id, &row.digest).as_bytes()));
    let left = LEFT;
    if row.digest != digest {
        return match (attempted, unsent) {
            (true, _) => Verdict::Unknown(format!(
                "chopmark.applied holds a different record for this change id (another digest), so the marker row of Chopmark's earlier attempt is not there as it was written, and whether that attempt committed is not known. {left} {LOOK}"
            )),
            // Ruling E7 (PD-7): what was read, never who wrote the row or that no attempt was
            // ever made (a record with no attempt may be a restored copy); `confirm` adds what
            // the rows hold.
            // Ruling H2: what this process knows of itself; never who wrote the row (another
            // copy of the installation may have applied the change, and an account changed it).
            (false, true) if first => Verdict::NotApplied(format!(
                "chopmark.applied holds a different record for this change id (another digest), which is not a marker row sealed by Chopmark for this change. This Chopmark process has not tried to apply this change before. {THIS_ATTEMPT}"
            )),
            (false, true) => Verdict::NotApplied(format!(
                "chopmark.applied holds a different record for this change id (another digest), which is not a marker row sealed by Chopmark for this change, and this record shows no attempt to apply it. {THIS_ATTEMPT}"
            )),
            (false, false) => Verdict::NotApplied(format!(
                "chopmark.applied holds a different record for this change id (another digest), which is not a marker row sealed by Chopmark for this change; this record shows no attempt that reached COMMIT; and the cells this change writes in its rows hold their values from before the change, so it was most likely not written. {left}"
            )),
        };
    }
    match (sealed, attempted, unsent) {
        (true, true, _) => Verdict::Applied(row.applied_at.clone()),
        (true, false, _) => Verdict::Unknown(format!(
            "chopmark.applied holds a row for this change that carries Chopmark's seal, but this record shows no attempt to apply it (another Chopmark process, or this one before its records were restored from a copy, may have applied it). {left} {LOOK}"
        )),
        (false, true, _) => Verdict::Unknown(format!(
            "chopmark.applied holds a row for this change that does not carry Chopmark's seal, so someone else wrote or changed it, and whether Chopmark's earlier attempt committed is not known. {left} {LOOK}"
        )),
        (false, false, true) if first => Verdict::NotApplied(format!(
            "chopmark.applied already holds a row for this change that does not carry Chopmark's seal. This Chopmark process has not tried to apply this change before. {THIS_ATTEMPT}"
        )),
        (false, false, true) => Verdict::NotApplied(format!(
            "chopmark.applied already holds a row for this change that does not carry Chopmark's seal, and this record shows no attempt to apply it. {THIS_ATTEMPT}"
        )),
        (false, false, false) => Verdict::NotApplied(format!(
            "chopmark.applied holds a row for this change that does not carry Chopmark's seal (someone else wrote or changed it); this record shows no attempt that reached COMMIT; and the cells this change writes in its rows hold their values from before the change, so it was most likely not written. {left}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::mysql::catalog::{CheckShape, ColumnShape, IndexShape, TriggerShape};

    fn col(name: &str, t: &str, cs: Option<&str>, co: Option<&str>) -> ColumnShape {
        ColumnShape {
            name: name.into(),
            column_type: t.into(),
            data_type: t.split('(').next().unwrap().into(),
            nullable: false,
            default: None,
            extra: String::new(),
            generation: None,
            charset: cs.map(str::to_string),
            collation: co.map(str::to_string),
        }
    }

    pub(crate) fn applied() -> TableShape {
        let mut mac = col("mac", "char(64)", Some("ascii"), Some("ascii_bin"));
        mac.nullable = true;
        TableShape {
            schema: "chopmark".into(),
            name: "applied".into(),
            kind: "BASE TABLE".into(),
            engine: Some("InnoDB".into()),
            create_options: String::new(),
            columns: vec![
                col("change_id", "varchar(36)", Some("ascii"), Some("ascii_bin")),
                col("digest", "char(64)", Some("ascii"), Some("ascii_bin")),
                col("approver", "varchar(200)", Some("utf8mb4"), Some("utf8mb4_bin")),
                col("applied_at", "datetime(6)", None, None),
                mac,
            ],
            primary_key: vec!["change_id".into()],
            indexes: vec![IndexShape { name: "PRIMARY".into(), unique: true, parts: vec!["change_id".into()], prefixes: vec![None], kinds: Vec::new() }],
            keys: vec![],
            referenced_by: vec![],
            triggers: vec![],
            checks: vec![],
            index_sources: vec![],
            index_sources_unread: false,
        }
    }

    pub(crate) fn installation() -> TableShape {
        TableShape {
            schema: "chopmark".into(),
            name: "installation".into(),
            kind: "BASE TABLE".into(),
            engine: Some("InnoDB".into()),
            create_options: String::new(),
            columns: vec![col("only_row", "tinyint", None, None), col("id", "char(36)", Some("ascii"), Some("ascii_bin")), col("created_at", "datetime(6)", None, None)],
            primary_key: vec!["only_row".into()],
            indexes: vec![IndexShape { name: "PRIMARY".into(), unique: true, parts: vec!["only_row".into()], prefixes: vec![None], kinds: Vec::new() }],
            keys: vec![],
            referenced_by: vec![],
            triggers: vec![],
            checks: vec![CheckShape { name: "installation_chk_1".into(), clause: "(`only_row` = 1)".into(), enforced: true }],
            index_sources: vec![],
            index_sources_unread: false,
        }
    }

    #[test]
    fn the_marker_tables_as_init_makes_them_pass_and_each_difference_is_named() {
        // K-marker-table-1 to 10, A-B3's words.
        assert_eq!(differences(Some(&applied()), Some(&installation())), vec![]);
        let said = |a: TableShape, i: TableShape| sentence(&differences(Some(&a), Some(&i)));
        let mut a = applied();
        a.engine = Some("MyISAM".into());
        assert!(said(a, installation()).contains("chopmark.applied is stored by MyISAM"));
        let mut i = installation();
        i.engine = Some("MEMORY".into());
        assert!(said(applied(), i).contains("chopmark.installation is stored by MEMORY"));
        let mut a = applied();
        a.triggers.push(TriggerShape { name: "keep".into(), event: "INSERT".into(), timing: "BEFORE".into(), definer: "root@localhost".into(), body: String::new() });
        assert!(said(a, installation()).contains("chopmark.applied has triggers (keep)"));
        let mut a = applied();
        a.columns.push(col("note", "varchar(20)", Some("utf8mb4"), Some("utf8mb4_0900_ai_ci")));
        assert!(said(a, installation()).contains("chopmark.applied has a column Chopmark did not make: note"));
        let mut a = applied();
        a.indexes[0].parts.push("digest".into());
        assert!(said(a, installation()).contains("the indexes of chopmark.applied are"));
        let mut a = applied();
        a.columns[1].collation = Some("ascii_general_ci".into());
        assert!(said(a, installation()).contains("column digest of chopmark.applied is "));
        let mut i = installation();
        i.checks.clear();
        assert!(said(applied(), i).contains("the constraints of chopmark.installation are"));
        assert!(sentence(&differences(None, Some(&installation()))).contains("chopmark.applied is missing"));
    }

    #[test]
    fn m2_3_a_marker_table_without_the_seal_column_or_with_a_seal_of_another_kind_is_refused() {
        // A table made before the seal (an unreleased build) is not as init makes it.
        let mut a = applied();
        a.columns.pop();
        assert!(sentence(&differences(Some(&a), Some(&installation()))).contains("chopmark.applied has no column mac"));
        let mut a = applied();
        a.columns[4].collation = Some("ascii_general_ci".into());
        assert!(sentence(&differences(Some(&a), Some(&installation()))).contains("column mac of chopmark.applied is "));
        let mut a = applied();
        a.columns[4].nullable = false;
        a.columns[4].default = Some(String::new());
        assert!(sentence(&differences(Some(&a), Some(&installation()))).contains("column mac of chopmark.applied is "));
    }

    const SECRET: &str = "a secret only Chopmark holds";
    const ID: &str = "6f0c5f6e-1f0e-4b8c-9a55-0d9f7a1c2b3d";
    const DIGEST: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn row(digest: &str, seal: Option<String>) -> MarkerRow {
        MarkerRow { digest: digest.into(), seal, applied_at: "2026-12-18 05:00:00.000001".into() }
    }

    #[test]
    fn m2_3_a_marker_row_is_proof_only_with_chopmarks_seal_and_an_earlier_attempt_on_record() {
        let good = Some(seal(SECRET, ID, DIGEST));
        for unsent in [true, false] {
            assert_eq!(judge(&row(DIGEST, good.clone()), ID, DIGEST, true, unsent, SECRET), Verdict::Applied("2026-12-18 05:00:00.000001".into()));
        }
        // The forgeries the agent can make: the right id and digest, with no seal, a seal made
        // without the secret, another installation's seal, or the seal of another change.
        let forged = [
            None,
            Some(crate::util::sha256_hex(&format!("{ID}{DIGEST}"))),
            Some(seal("another installation's secret", ID, DIGEST)),
            Some(seal(SECRET, "11111111-1111-1111-1111-111111111111", DIGEST)),
            Some(mark_seal(SECRET, ID, DIGEST)),
            Some(String::new()),
        ];
        for s in &forged {
            // Ruling H2: inside the apply of a change this process proposed and never tried: not
            // applied, saying what this process knows, never who wrote the row.
            match judge_here(&row(DIGEST, s.clone()), ID, DIGEST, false, true, true, SECRET) {
                Verdict::NotApplied(said) => {
                    assert!(said.starts_with("chopmark.applied already holds a row for this change that does not carry Chopmark's seal") && said.contains("This Chopmark process has not tried to apply this change before") && said.ends_with(THIS_ATTEMPT), "{said}");
                    assert!(!said.contains("someone else") && !said.contains("never tried") && !said.contains("Nothing was written"), "{said}");
                }
                other => panic!("{s:?}: {other:?}"),
            }
            // Ruling E7 (PD-7): inside the apply of a record read from disk, what was read: no
            // attempt on record, no seal, and (from `confirm`) what the rows hold; never who
            // wrote the row, and never that nothing was written.
            match judge(&row(DIGEST, s.clone()), ID, DIGEST, false, true, SECRET) {
                Verdict::NotApplied(said) => {
                    assert!(said.contains("does not carry Chopmark's seal") && said.contains("this record shows no attempt") && said.ends_with(THIS_ATTEMPT), "{said}");
                    assert!(!said.contains("never tried") && !said.contains("someone else") && !said.contains("Nothing was written"), "{said}");
                    for rows in [Rows::Before, Rows::Same, Rows::Other("the row with primary key [\"1\"] holds neither".into()), Rows::Unreadable("u".into())] {
                        let Verdict::NotApplied(t) = confirm(Verdict::NotApplied(said.clone()), false, true, &rows) else { panic!("{rows:?}") };
                        assert!(t.starts_with(&said) && t.len() > said.len() && !t.contains("Nothing was written"), "{t}");
                        assert_eq!(t.contains(crate::engine::words::AS_SEEN), rows == Rows::Before, "{t}");
                    }
                }
                other => panic!("{s:?}: {other:?}"),
            }
            // Recovery of a record read from disk (ruling B1): what was read, never "nothing was
            // written" nor "never tried" (the record may be a copy from before its attempt).
            match judge(&row(DIGEST, s.clone()), ID, DIGEST, false, false, SECRET) {
                Verdict::NotApplied(said) => {
                    assert!(said.contains("does not carry Chopmark's seal") && said.contains("before the change") && said.contains(crate::engine::words::AS_SEEN), "{said}");
                    assert!(!said.contains("Nothing was written") && !said.contains("never tried") && !said.contains("holds no marker row"), "{said}");
                }
                other => panic!("{s:?}: {other:?}"),
            }
            for unsent in [true, false] {
                match judge(&row(DIGEST, s.clone()), ID, DIGEST, true, unsent, SECRET) {
                    Verdict::Unknown(said) => assert!(said.contains("does not carry Chopmark's seal") && said.contains(LOOK), "{said}"),
                    other => panic!("{s:?}: {other:?}"),
                }
            }
        }
        // Sealed, but this record shows no attempt: not proof, and not "not applied" either.
        for unsent in [true, false] {
            assert!(matches!(judge(&row(DIGEST, good.clone()), ID, DIGEST, false, unsent, SECRET), Verdict::Unknown(s) if s.contains("carries Chopmark's seal, but this record shows no attempt")));
        }
    }

    #[test]
    fn pd_4_no_verdict_says_chopmark_wrote_nothing_beside_a_marker_row() {
        // Fix round 4, PD-4: beside a marker row (sealed or not) Chopmark's own transaction is not
        // known not to have committed, so no sentence says, unqualified, that Chopmark wrote
        // nothing; each says only that Chopmark left the row as it is.
        let good = Some(seal(SECRET, ID, DIGEST));
        let other = "f".repeat(64);
        let mut said = Vec::new();
        for attempted in [true, false] {
            for unsent in [true, false] {
                for r in [row(DIGEST, good.clone()), row(DIGEST, None), row(&other, None)] {
                    let v = judge(&r, ID, DIGEST, attempted, unsent, SECRET);
                    for rows in [Rows::After, Rows::Before, Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into())] {
                        said.push(confirm(v.clone(), attempted, unsent, &rows));
                    }
                }
            }
        }
        for v in said {
            let text = match &v {
                Verdict::Applied(_) => continue,
                Verdict::NotApplied(t) | Verdict::Unknown(t) => t,
            };
            assert!(!text.contains("Chopmark wrote nothing"), "{text}");
            assert!(text.contains("left that row as it is") || text.contains("left it as it is"), "{text}");
        }
    }

    #[test]
    fn m2_8_apply_and_recovery_give_the_same_answer_for_a_marker_with_another_digest() {
        // Both call judge; the answer depends on the row and the record only.
        let other = "f".repeat(64);
        for s in [None, Some(seal(SECRET, ID, &other)), Some(seal(SECRET, ID, DIGEST))] {
            for unsent in [true, false] {
                assert!(matches!(judge(&row(&other, s.clone()), ID, DIGEST, true, unsent, SECRET), Verdict::Unknown(t) if t.starts_with("chopmark.applied holds a different record for this change id")));
                assert!(matches!(judge(&row(&other, s.clone()), ID, DIGEST, false, unsent, SECRET), Verdict::NotApplied(t) if t.starts_with("chopmark.applied holds a different record for this change id")));
            }
            // From disk the sentence says what was read: a row that is not sealed by Chopmark.
            let Verdict::NotApplied(t) = judge(&row(&other, s.clone()), ID, DIGEST, false, false, SECRET) else { panic!() };
            assert!(t.contains("seal") && t.contains("before the change") && !t.contains("Nothing was written") && !t.contains("never tried"), "{t}");
        }
    }

    /// A one-row update change of v from "a" to `to` (or an insert when `insert`), with an
    /// attempt on record when `attempted`.
    fn change(to: &str, insert: bool, attempted: bool) -> crate::model::Change {
        let cells = |v: &str| vec![Some("1".to_string()), Some(v.to_string())];
        let action = if insert { "insert" } else { "update" };
        let mut c: crate::model::Change = serde_json::from_value(serde_json::json!({
            "format": 1, "id": ID, "kind": "change", "createdAt": "", "updatedAt": "",
            "database": {"label": "x", "host": "h", "port": "1", "database": "d", "databaseOid": "", "serverVersion": ""}, "table": {"schema": "app", "name": "t"}, "reason": "r",
            "shape": "{}", "columns": [{"name": "id", "type": "int"}, {"name": "v", "type": "varchar(20)"}], "primaryKey": ["id"], "action": action, "operations": [], "rows": [],
            "digest": DIGEST, "status": "approved", "history": []
        }))
        .expect("a change");
        c.rows = vec![crate::model::RowImages {
            key: crate::model::OrderedMap(vec![("id".into(), "1".into())]),
            after_key: crate::model::OrderedMap(vec![("id".into(), "1".into())]),
            asked: if insert { crate::model::OrderedMap(vec![("id".into(), Some("1".into())), ("v".into(), Some(to.into()))]) } else { crate::model::OrderedMap(vec![("v".into(), Some(to.into()))]) },
            before: if insert { vec![] } else { cells("a") },
            after: cells(to),
            filled: crate::model::OrderedMap::default(),
        }];
        if attempted {
            c.attempt = Some(crate::model::Attempt { marker_sealed: false, started_at: String::new(), transaction_id: Some(String::new()), transaction_time: None, read_back: Some(vec![cells(to)]) });
        }
        c
    }

    fn now(v: Option<&str>) -> Vec<Option<Vec<crate::model::Cell>>> {
        vec![v.map(|v| vec![Some("1".to_string()), Some(v.to_string())])]
    }

    #[test]
    fn m4_1_a_sealed_marker_is_applied_only_when_the_rows_hold_the_saved_after_image() {
        let c = change("b", false, true);
        let applied = Verdict::Applied("t".into());
        assert_eq!(rows_hold(&c, &now(Some("b"))), Rows::After);
        assert_eq!(confirm(applied.clone(), true, false, &Rows::After), applied);
        // The M4-1 attack: a copied seal after a rolled-back COMMIT; the rows hold their before values.
        assert_eq!(rows_hold(&c, &now(Some("a"))), Rows::Before);
        for rows in [Rows::Before, Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into())] {
            match confirm(applied.clone(), true, false, &rows) {
                Verdict::Unknown(said) => assert!(said.contains("sealed by Chopmark") && said.contains(LOOK), "{said}"),
                other => panic!("{rows:?}: {other:?}"),
            }
        }
        assert!(matches!(confirm(applied.clone(), true, false, &Rows::Before), Verdict::Unknown(s) if s.contains("the change's rows do not hold the after values saved with its attempt in the cells this change writes (they hold their values from before the change)")));
        // The after image is the one saved with the attempt, not the reviewed one.
        let mut saved = change("b", false, true);
        saved.attempt.as_mut().unwrap().read_back = Some(vec![vec![Some("1".into()), Some("c".into())]]);
        assert!(matches!(rows_hold(&saved, &now(Some("b"))), Rows::Other(_)));
        saved.attempt.as_mut().unwrap().read_back = None;
        assert!(matches!(rows_hold(&saved, &now(Some("b"))), Rows::Unreadable(_)));
        // An insert: the row is there with the reviewed values, or not there.
        let ins = change("b", true, true);
        assert_eq!(rows_hold(&ins, &now(Some("b"))), Rows::After);
        assert_eq!(rows_hold(&ins, &now(None)), Rows::Before);
        assert!(matches!(rows_hold(&ins, &now(Some("z"))), Rows::Other(s) if s.contains("its column v does not hold the value this change gives it")));
        // A change that sets every value to what it was: the rows cannot tell.
        assert_eq!(rows_hold(&change("a", false, true), &now(Some("a"))), Rows::Same);
    }

    /// The fixture of `change`, with a third column `w` the change does not write.
    fn wide(change: &mut crate::model::Change, extra: &str) {
        change.columns.push(crate::model::ChangeColumn { name: "w".into(), type_name: "int".into() });
        for row in &mut change.rows {
            if !row.before.is_empty() {
                row.before.push(Some("0".into()));
            }
            row.after.push(Some("0".into()));
        }
        if let Some(a) = change.attempt.as_mut() {
            for r in a.read_back.as_mut().unwrap() {
                r.push(Some("0".into()));
            }
        }
        change.shape = crate::model::Shape::of(&serde_json::json!({"table": {"schema": "app", "name": "t", "kind": "BASE TABLE", "engine": "InnoDB", "createOptions": "", "columns": [
            {"name": "id", "type": "int", "dataType": "int", "nullable": false, "extra": ""},
            {"name": "v", "type": "varchar(20)", "dataType": "varchar", "nullable": false, "extra": ""},
            {"name": "w", "type": "timestamp(6)", "dataType": "timestamp", "nullable": false, "extra": extra}
        ], "primaryKey": ["id"], "indexes": [], "keys": [], "referencedBy": [], "triggers": [], "checks": []}})).unwrap();
    }

    fn now3(v: Option<(&str, &str)>) -> Vec<Option<Vec<crate::model::Cell>>> {
        vec![v.map(|(v, w)| vec![Some("1".to_string()), Some(v.to_string()), Some(w.to_string())])]
    }

    #[test]
    fn f2_recovery_compares_the_cells_the_change_writes() {
        // Ruling F2 (audit M7-10): a write by the application to another column decides nothing.
        let mut c = change("b", false, true);
        wide(&mut c, "");
        let read = rows_read(&c, &now3(Some(("b", "7"))));
        assert_eq!(read.rows, Rows::After, "the cell this change wrote holds its value");
        assert!(read.others_differ, "and another column of the row moved on");
        let (v, note) = confirm_read(Verdict::Applied("t".into()), true, false, &read);
        assert_eq!(v, Verdict::Applied("t".into()));
        assert_eq!(note, Some(CELLS_HOLD));
        assert!(CELLS_HOLD.contains("cells this change wrote") && !CELLS_HOLD.contains("whole row"));
        // Nothing else moved: no note, so the sentence is the one it always was.
        let still = rows_read(&c, &now3(Some(("b", "0"))));
        assert_eq!((still.rows.clone(), still.others_differ), (Rows::After, false));
        assert_eq!(confirm_read(Verdict::Applied("t".into()), true, false, &still).1, None);
        // The before value in the written cell, another column moved: before (not applied, by missing).
        let before = rows_read(&c, &now3(Some(("a", "7"))));
        assert_eq!(before.rows, Rows::Before);
        assert!(matches!(missing(true, false, &before.rows), Verdict::NotApplied(_)));
        // The written cell overwritten: neither, naming the column and the row.
        let other = rows_read(&c, &now3(Some(("app", "0"))));
        assert!(matches!(&other.rows, Rows::Other(w) if w.contains("column v of the row with primary key [\"1\"] holds neither")), "{other:?}");
        let (u, _) = confirm_read(Verdict::Applied("t".into()), true, false, &other);
        assert!(matches!(&u, Verdict::Unknown(s) if s.contains("marker row") && s.contains("column v")), "{u:?}");
        // The truth rules are otherwise as they were: no sealed marker row, no "applied".
        assert!(matches!(missing(true, false, &read.rows), Verdict::Unknown(_)));
    }

    #[test]
    fn h1_an_earlier_builds_images_with_a_virtual_column_are_compared_without_it() {
        // Ruling H1: a record made before this build holds the virtual column w in its images;
        // the rows read now do not. Its images are projected, and recovery settles it.
        let mut c = change("b", false, true);
        wide(&mut c, "VIRTUAL GENERATED");
        let projected = super::super::preview::without_virtual(&c);
        assert!(matches!(projected, std::borrow::Cow::Owned(_)));
        assert_eq!(projected.columns.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(), vec!["id", "v"]);
        assert_eq!(projected.rows[0].before.len(), 2);
        assert_eq!(projected.attempt.as_ref().unwrap().read_back.as_ref().unwrap()[0].len(), 2);
        assert_eq!(rows_read(&c, &now(Some("b"))).rows, Rows::After, "the stored cells, read now without w");
        assert_eq!(rows_read(&c, &now(Some("a"))).rows, Rows::Before);
        // A record with no virtual column is given back as it is.
        let plain = change("b", false, true);
        assert!(matches!(super::super::preview::without_virtual(&plain), std::borrow::Cow::Borrowed(_)));
    }

    #[test]
    fn k2_a_cell_the_change_names_is_compared_and_one_it_does_not_name_is_not() {
        // Ruling K2 (audit M8-2), narrowing W1: a column MySQL sets by itself is left out only
        // when the change does not name it.
        for extra in ["DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)", "VIRTUAL GENERATED", "STORED GENERATED"] {
            // Not named: never compared, in either direction.
            let mut c = change("b", false, true);
            wide(&mut c, extra);
            assert_eq!(rows_read(&c, &now3(Some(("b", "2030")))).rows, Rows::After, "{extra}");
            assert_eq!(rows_read(&c, &now3(Some(("a", "2030")))).rows, Rows::Before, "{extra}");
        }
        // Named, and the only cell the change names: an ON UPDATE CURRENT_TIMESTAMP column set
        // from 2020 to 2021. Each world settles, and nothing says it sets what was there already.
        let mut c = change("a", false, true);
        wide(&mut c, "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)");
        c.rows[0].asked = crate::model::OrderedMap(vec![("w".into(), Some("2021".into()))]);
        c.rows[0].before[2] = Some("2020".into());
        c.rows[0].after[2] = Some("2021".into());
        c.attempt.as_mut().unwrap().read_back.as_mut().unwrap()[0][2] = Some("2021".into());
        assert_eq!(rows_read(&c, &now3(Some(("a", "2021")))).rows, Rows::After, "committed");
        let before = rows_read(&c, &now3(Some(("a", "2020"))));
        assert_eq!(before.rows, Rows::Before, "never delivered");
        assert!(before.before.contains("hold their values from before the change"), "{before:?}");
        assert!(matches!(rows_read(&c, &now3(Some(("a", "2030")))).rows, Rows::Other(_)), "moved on: neither");
        // The same named column set to the value it held: that, and only that, is "the same".
        c.rows[0].after[2] = Some("2020".into());
        c.attempt.as_mut().unwrap().read_back.as_mut().unwrap()[0][2] = Some("2020".into());
        assert_eq!(rows_read(&c, &now3(Some(("a", "2020")))).rows, Rows::Same);
    }

    #[test]
    fn f2_an_insert_is_judged_on_the_columns_it_gives() {
        let mut c = change("b", true, true);
        wide(&mut c, "");
        let read = rows_read(&c, &now3(Some(("b", "9"))));
        assert_eq!((read.rows.clone(), read.others_differ), (Rows::After, true), "a column it did not give moved on");
        let gone = rows_read(&c, &now3(None));
        assert_eq!(gone.rows, Rows::Before);
        assert!(gone.before.contains("the row with primary key [\"1\"] is not there"), "{gone:?}");
        let (u, _) = confirm_read(Verdict::Applied("t".into()), true, false, &gone);
        assert!(matches!(&u, Verdict::Unknown(s) if s.contains("marker row") && s.contains("[\"1\"] is not there")), "{u:?}");
    }

    #[test]
    fn m4_4_a_missing_marker_is_not_applied_only_when_the_rows_show_it() {
        // An attempt on record (COMMIT may have been sent): only the before image.
        assert!(matches!(missing(true, false, &Rows::Before), Verdict::NotApplied(s) if !s.contains("Nothing was written")));
        assert!(matches!(missing(true, false, &Rows::After), Verdict::Unknown(s) if s.starts_with("the cells this change writes in its rows hold its after values, but chopmark.applied holds no marker row for it") && s.ends_with(LOOK)));
        for rows in [Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into())] {
            assert!(matches!(missing(true, false, &rows), Verdict::Unknown(_)), "{rows:?}");
        }
        // Inside the apply that never sent COMMIT: anything but rows seen to hold the after image.
        for rows in [Rows::Before, Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into())] {
            assert!(matches!(missing(false, true, &rows), Verdict::NotApplied(_)), "{rows:?}");
        }
        assert!(matches!(missing(false, true, &Rows::After), Verdict::Unknown(_)));
        // Review R6b-12: the apply's own reading says what it knows (it sent no COMMIT), not that
        // the transaction was seen to end.
        let Verdict::NotApplied(weak) = missing(false, true, &Rows::Before) else { panic!() };
        assert!(weak.contains("This attempt sent no COMMIT, so it committed nothing") && !weak.contains("ended"), "{weak}");
        // A row that is not Chopmark's proof, with no attempt, inside the apply: not applied unless
        // the rows look written.
        let said = Verdict::NotApplied("n".into());
        for rows in [Rows::Before, Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into())] {
            assert_eq!(confirm(said.clone(), false, true, &rows), said, "{rows:?}");
        }
        assert!(matches!(confirm(said.clone(), false, true, &Rows::After), Verdict::Unknown(s) if s.contains("not Chopmark's proof") && s.contains("seal")));
        // The sentences no longer claim an emptying is seen, nor that any restore helps.
        assert!(recovery_cannot("x").contains("as they were just before that"));
        assert!(MARKED_AGAIN.starts_with("The marker table chopmark.applied was marked again since this change was proposed"));
    }

    #[test]
    fn b1_a_marker_row_that_is_not_proof_read_from_disk_is_not_applied_only_with_the_before_image() {
        // Ruling B1 (review R6b-3): `confirm` takes `unsent` as `missing` does. For recovery of a
        // record with no attempt, a row that is not Chopmark's proof gives "not applied" only
        // when every row holds its before image; any other rows leave the change unknown.
        let said = Verdict::NotApplied("n".into());
        assert_eq!(confirm(said.clone(), false, false, &Rows::Before), said);
        for rows in [Rows::After, Rows::Same, Rows::Other("the row with primary key [\"1\"] holds neither".into()), Rows::Unreadable("table app.t changed since the review: a column was added".into())] {
            match confirm(said.clone(), false, false, &rows) {
                Verdict::Unknown(s) => {
                    assert!(s.contains("row for this change") && s.contains("seal") && s.contains(LOOK), "{s}");
                    assert!(!s.contains("holds no marker row") && !s.contains("Nothing was written") && !s.contains("never tried"), "{s}");
                }
                other => panic!("{rows:?}: {other:?}"),
            }
        }
        // One step before the limit: inside the apply the same rows give "not applied".
        assert_eq!(confirm(said.clone(), false, true, &Rows::Other("x".into())), said);
        // With an attempt on record the row was judged unknown already; confirm keeps it so.
        let unknown = Verdict::Unknown("u".into());
        assert_eq!(confirm(unknown.clone(), true, false, &Rows::Before), unknown);
    }

    #[test]
    fn r3_3_a_record_read_from_disk_with_no_attempt_is_not_applied_only_with_the_before_image() {
        // Ruling R3-3 (audit M5-2): with no attempt and no marker row, recovery (not the apply
        // that never sent COMMIT) says "not applied" only when the rows hold the before image.
        assert!(matches!(missing(false, false, &Rows::Before), Verdict::NotApplied(s) if s.contains("its rows hold their values from before the change") && s.contains("this record shows no attempt")));
        for rows in [Rows::After, Rows::Same, Rows::Other("the row with primary key [\"1\"] holds neither".into()), Rows::Unreadable("table app.t changed since the review: a column was added".into())] {
            assert!(matches!(missing(false, false, &rows), Verdict::Unknown(_)), "{rows:?}");
        }
    }

    #[test]
    fn r3_5_what_a_verdict_says_is_only_what_was_seen() {
        // M5-81: "not applied" from recovery says what it saw, never that nothing was written or
        // that the transaction did not commit; and each holds the phrase the page keys on.
        for verdict in [missing(true, false, &Rows::Before), missing(false, false, &Rows::Before)] {
            let Verdict::NotApplied(s) = verdict else { panic!() };
            assert!(s.contains("chopmark.applied holds no marker row") && s.contains("before the change"), "{s}");
            assert!(!s.contains("Nothing was written") && !s.contains("did not commit"), "{s}");
            assert!(s.contains(crate::engine::words::AS_SEEN), "{s}");
        }
        // MY-TRUTH-05: no marker row ever known is not "gone" or "deleted".
        let Verdict::Unknown(s) = missing(true, false, &Rows::After) else { panic!() };
        assert!(s.contains("holds no marker row") && !s.contains("is gone") && !s.contains("deleted"), "{s}");
        // M5-68: no unknown says that rows holding the after values mean it was applied.
        assert!(LOOK.contains("do not prove") && !LOOK.contains("it was applied"));
        for rows in [Rows::Before, Rows::Same, Rows::Other("x".into())] {
            let Verdict::Unknown(s) = confirm(Verdict::Applied("t".into()), true, false, &rows) else { panic!() };
            assert!(!s.contains("if the change's rows hold its after values, it was applied"), "{s}");
        }
        // A "not applied" the apply's own client is sure of never carries the phrase (the page
        // then says "Nothing was written").
        let Verdict::NotApplied(s) = judge(&row(DIGEST, None), ID, DIGEST, false, true, SECRET) else { panic!() };
        assert!(!s.contains(crate::engine::words::AS_SEEN), "{s}");
    }

    /// The verdict recovery gives (unsent false) or the apply's own reading gives (unsent true),
    /// from the marker row it read (None: no row) and the rows, for the state table of the truth
    /// rules (review M6b, section 3.2).
    fn table_verdict(marker: Option<&MarkerRow>, attempted: bool, unsent: bool, rows: &Rows) -> &'static str {
        let v = match marker {
            Some(m) => match judge(m, ID, DIGEST, attempted, unsent, SECRET) {
                Verdict::Unknown(_) => return "unknown",
                v => confirm(v, attempted, unsent, rows),
            },
            None => missing(attempted, unsent, rows),
        };
        match v {
            Verdict::Applied(_) => "applied",
            Verdict::NotApplied(_) => "not applied",
            Verdict::Unknown(_) => "unknown",
        }
    }

    #[test]
    fn r6b_18_the_state_table_of_the_truth_rules_row_by_row() {
        // Review R6b-18: this replaces a test that could only pass. Each line is a row of the
        // state table (review M6b 3.2, with ruling B1's change to rows 7 and 8): a change to the
        // rules that moves any line turns this red. That a lock-free read after the marker row's
        // FOR SHARE read sees what a locking read would is a fact about MySQL, proven live
        // (conformance MY-R4-RACE-01 to -03, ruling B6 and C6), not here.
        let sealed = row(DIGEST, Some(seal(SECRET, ID, DIGEST)));
        let forged = row(DIGEST, None);
        let other = row(&"f".repeat(64), Some(seal(SECRET, ID, &"f".repeat(64))));
        let (a, b, s, o, u) = (Rows::After, Rows::Before, Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into()));
        let every = [&a, &b, &s, &o, &u];
        for unsent in [true, false] {
            // Row 2 and 3: sealed, attempt: applied only with the after image.
            assert_eq!(table_verdict(Some(&sealed), true, unsent, &a), "applied");
            for r in [&b, &s, &o, &u] {
                assert_eq!(table_verdict(Some(&sealed), true, unsent, r), "unknown", "{r:?}");
            }
            for r in every {
                // Row 4: sealed, no attempt: unknown whatever the rows hold.
                assert_eq!(table_verdict(Some(&sealed), false, unsent, r), "unknown", "{r:?}");
                // Row 5: not proof, with an attempt: unknown.
                assert_eq!(table_verdict(Some(&forged), true, unsent, r), "unknown", "{r:?}");
                assert_eq!(table_verdict(Some(&other), true, unsent, r), "unknown", "{r:?}");
            }
            // Row 9 and rows 12, 14, 16: the after image with no proof is never "not applied".
            assert_eq!(table_verdict(Some(&forged), false, unsent, &a), "unknown");
            assert_eq!(table_verdict(Some(&other), false, unsent, &a), "unknown");
            assert_eq!(table_verdict(None, true, unsent, &a), "unknown");
            assert_eq!(table_verdict(None, false, unsent, &a), "unknown");
            // Row 11: no marker row, an attempt: not applied only with the before image.
            assert_eq!(table_verdict(None, true, unsent, &b), "not applied");
            for r in [&s, &o, &u] {
                assert_eq!(table_verdict(None, true, unsent, r), "unknown", "{r:?}");
            }
        }
        for r in [&b, &s, &o, &u] {
            // Rows 6 and 15: inside the apply, no attempt: not applied unless the rows show the after image.
            assert_eq!(table_verdict(Some(&forged), false, true, r), "not applied", "{r:?}");
            assert_eq!(table_verdict(Some(&other), false, true, r), "not applied", "{r:?}");
            assert_eq!(table_verdict(None, false, true, r), "not applied", "{r:?}");
        }
        // Rows 7, 8 (ruling B1), 13 and 14: from disk, no attempt: not applied only with the before image.
        assert_eq!(table_verdict(Some(&forged), false, false, &b), "not applied");
        assert_eq!(table_verdict(Some(&other), false, false, &b), "not applied");
        assert_eq!(table_verdict(None, false, false, &b), "not applied");
        for r in [&s, &o, &u] {
            assert_eq!(table_verdict(Some(&forged), false, false, r), "unknown", "{r:?}");
            assert_eq!(table_verdict(Some(&other), false, false, r), "unknown", "{r:?}");
            assert_eq!(table_verdict(None, false, false, r), "unknown", "{r:?}");
        }
    }

    #[test]
    fn m2_2_the_mark_is_sealed_over_the_installation_and_its_token_and_names_what_it_proves() {
        let token = "a".repeat(64);
        let sealed = row(&token, Some(mark_seal(SECRET, "inst-1", &token)));
        assert_eq!(mark_of(Some(&sealed), SECRET, "inst-1"), Mark::Sealed(token.clone()));
        assert_eq!(mark_of(None, SECRET, "inst-1"), Mark::Missing);
        assert_eq!(mark_of(Some(&sealed), SECRET, "inst-2"), Mark::Unsealed, "another installation");
        assert_eq!(mark_of(Some(&sealed), "another secret", "inst-1"), Mark::Unsealed);
        assert_eq!(mark_of(Some(&row(&token, Some(seal(SECRET, "inst-1", &token)))), SECRET, "inst-1"), Mark::Unsealed, "a marker's seal is not a mark's");
        assert_eq!(mark_of(Some(&row("not hex", Some(mark_seal(SECRET, "inst-1", "not hex")))), SECRET, "inst-1"), Mark::Unsealed);
        // Trusted for a change only with the token it was proposed under.
        assert_eq!(untrusted_for(&Mark::Sealed(token.clone()), Some(&token)), None);
        assert!(untrusted_for(&Mark::Sealed(token.clone()), Some(&"b".repeat(64))).unwrap().contains("init marked it again since"));
        assert!(untrusted_for(&Mark::Sealed(token), None).is_some());
        assert!(untrusted_for(&Mark::Missing, None).unwrap().contains("emptied, made again or replaced"));
        assert!(untrusted(&Mark::Unsealed).unwrap().contains("without Chopmark's seal"));
        // The mark's id is never a change id, and two installations have two.
        assert!(mark_id(SECRET).len() <= 36 && mark_id(SECRET).starts_with("mark-"));
        assert_ne!(mark_id(SECRET), mark_id("another secret"));
        assert!(recovery_cannot("x").contains("does not show that the change was not applied"));
    }

    // ---- ruling R12 of the owner's decisions (B19's own tests) --------------------------------

    #[test]
    fn r12_what_a_committed_write_leaves_is_cannot_decide_on_mysql_never_applied() {
        use crate::engine::words::{CANNOT_DECIDE, MYSQL_NO_PROOF, MYSQL_SEALED};
        let c = change("b", false, true);
        let read = rows_read(&c, &now(Some("b")));
        assert_eq!(read.rows, Rows::After);
        let sealed = row(DIGEST, Some(seal(SECRET, ID, DIGEST)));
        for unsent in [false, true] {
            // The truth rules are as they were: the marker row and the rows show what a committed
            // write leaves.
            let (v, _) = confirm_read(judge(&sealed, ID, DIGEST, true, unsent, SECRET), true, unsent, &read);
            assert!(matches!(v, Verdict::Applied(_)), "{v:?}");
            // R12: on MySQL that is never an outcome by itself.
            let Verdict::Unknown(said) = no_witness(v, &c, &read, unsent) else { panic!("R12: never applied") };
            assert!(said.starts_with(&format!("{CANNOT_DECIDE}: ")), "R29: the state is read from the start: {said}");
            assert!(said.contains(MYSQL_SEALED) && said.contains(MYSQL_NO_PROOF), "{said}");
            assert!(said.contains("Rows to look at in app.t, by primary key: [\"1\"]."), "{said}");
            assert!(said.contains("The cells this change writes hold its values.") && said.ends_with(LOOK), "{said}");
            assert!(said.contains("server's OK to COMMIT"), "{said}");
            // Inside the apply (Addendum 6, point 3): it wrote nothing, and says so.
            assert_eq!(said.contains(THIS_ATTEMPT), unsent, "{said}");
            assert_eq!(said.contains("an earlier attempt to apply this change did not get the server's OK to COMMIT."), unsent, "{said}");
            // Nothing of a recovery "applied", of looking again, or of the whole row (F2), and
            // nothing that the cells do not hold the after values.
            for gone in ["found it, sealed by Chopmark", "less and less often", "looks again", "not known yet", "do not hold the after values", "whole row", "sets every value to what it already was"] {
                assert!(!said.contains(gone), "{gone}: {said}");
            }
            assert!(crate::engine::words::cannot_decide(Some(crate::engine::MYSQL), Some(&said)));
            assert!(crate::engine::words::cannot_decide(Some(crate::engine::MYSQL), Some(&format!("Unknown. {said}"))));
        }
        // Every other verdict is given back as it is.
        for v in [Verdict::NotApplied("n".into()), Verdict::Unknown("u".into())] {
            assert_eq!(no_witness(v.clone(), &c, &read, false), v);
            assert_eq!(no_witness(v.clone(), &c, &read, true), v);
        }
        // Every row of the state table that was "applied" is "cannot decide" now; no other row moves.
        let other = row(&"f".repeat(64), None);
        for unsent in [false, true] {
            for attempted in [true, false] {
                for m in [Some(&sealed), Some(&other), None] {
                    for rows in [Rows::After, Rows::Before, Rows::Same, Rows::Other("x".into()), Rows::Unreadable("y".into())] {
                        let read = Read { rows: rows.clone(), before: String::new(), others_differ: false };
                        let v = match m {
                            Some(m) => match judge(m, ID, DIGEST, attempted, unsent, SECRET) {
                                Verdict::Unknown(u) => Verdict::Unknown(u),
                                v => confirm_read(v, attempted, unsent, &read).0,
                            },
                            None => missing(attempted, unsent, &rows),
                        };
                        let was = v.clone();
                        let now = no_witness(v, &c, &read, unsent);
                        assert!(!matches!(now, Verdict::Applied(_)), "{m:?} {attempted} {unsent} {rows:?}");
                        if !matches!(was, Verdict::Applied(_)) {
                            assert_eq!(now, was, "{m:?} {attempted} {unsent} {rows:?}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn r12_the_reason_says_how_commit_went_names_every_row_and_claims_only_the_cells() {
        use crate::model::{HistoryEntry, Status};
        let entry = |status, note: &str| HistoryEntry { at: "t".into(), status, note: Some(note.into()) };
        let mut c = change("b", false, true);
        // A second row, key 2.
        let mut second = c.rows[0].clone();
        second.key = crate::model::OrderedMap(vec![("id".into(), "2".into())]);
        second.after_key = second.key.clone();
        c.rows.push(second);
        c.attempt.as_mut().unwrap().read_back = Some(vec![vec![Some("1".into()), Some("b".into())], vec![Some("1".into()), Some("b".into())]]);
        let read = Read { rows: Rows::After, before: String::new(), others_differ: false };
        let said = no_witness_reason(&c, &read, false);
        assert!(said.contains("Rows to look at in app.t, by primary key: [\"1\"], [\"2\"]."), "{said}");
        // How COMMIT went, from the apply's own outcome in the history (ruling E8), never "lost"
        // where a reply came.
        assert!(said.contains(": the apply did not learn whether its transaction committed, so Chopmark did not get the server's OK to COMMIT itself."), "{said}");
        c.history = vec![entry(Status::Pending, "proposed"), entry(Status::Approved, "Approved; applying now."), entry(Status::Unknown, &format!("{} (x). y.", crate::engine::words::COMMIT_LOST))];
        assert!(no_witness_reason(&c, &read, false).contains(": the reply to COMMIT was lost, so Chopmark did not get the server's OK to COMMIT itself."));
        c.history[2] = entry(Status::Unknown, &format!("{} (x). y.", crate::engine::words::COMMIT_UNTRUSTED));
        let untrusted = no_witness_reason(&c, &read, false);
        assert!(untrusted.contains(": MySQL's reply to COMMIT could not be trusted, so") && !untrusted.contains("was lost"), "{untrusted}");
        // Another column of the rows moved on: the cells are named, never the whole row.
        let moved = no_witness_reason(&c, &Read { rows: Rows::After, before: String::new(), others_differ: true }, false);
        assert!(moved.contains("The cells this change writes hold its values. Other columns of its rows hold other values now."), "{moved}");
        // An insert says its rows are there, with the cells it gives.
        let ins = change("b", true, true);
        assert!(no_witness_reason(&ins, &read, false).contains("The rows this change inserts are there, and the cells it gives hold its values."));
        // The first letter of a phrase in the middle of a sentence; a name keeps its capitals.
        assert_eq!(lower_first("The reply"), "the reply");
        assert_eq!(lower_first("MySQL's reply"), "MySQL's reply");
        assert_eq!(lower_first(""), "");
    }
}
