// chopmark init for MySQL (plan 6.5; rulings 2 and 3).
//
// MySQL commits CREATE USER, GRANT, CREATE DATABASE and CREATE TABLE at once, and none can
// be rolled back. So every check that can refuse comes before the first statement that
// changes anything: the address (no plain TCP: the client's parser), the server (not read
// only), what the person's account can create and grant, the accounts if they exist (no
// grant Chopmark did not make, no other account holding them as a role, not a mandatory
// role), a chopmark database made before (its tables must be exactly init's), the tables
// (none in a system database), the passphrase, and the data directory (that records of
// another database can be moved aside). Only then does the SQL run, one statement at a
// time; if one fails, init says exactly what exists now and how to remove it.
//
// init never takes over an account it did not make (audit M2-4): an account made before can
// keep a secondary password (ALTER USER keeps one unless told to discard it), another factor,
// a role or a limit. Without --replace an existing account of either name is refused; with
// --replace it is dropped and made again, and after the SQL init checks that each account has
// exactly what it set. Grants go only on tables init found (audit M2-12). init marks
// chopmark.applied with a sealed row of its own (marker.rs), and lists the other accounts that
// can write there, as far as its account can see (audit M2-3).
//
// After the SQL: the marker tables and the mark as made, the accounts as made, both accounts
// log in over the same channel and pass their own checks of reach, and the configuration is
// written (version 2, engine "mysql"), with the user id of the socket's peer when init
// connected over a socket (agreed on before the first login, in peer.rs, and checked on every
// connection after).

use super::catalog::{self, TableShape, read_table, support};
use super::conn::{self, Account, rows};
use super::sql::{qualified, table_label, text};
use super::url::MySqlUrl;
use crate::config::{Config, Limits, Roles, TableSettings, config_path, process_env};
use crate::init_common::*;
use crate::model::Action;
use crate::passphrase::{MIN_PASSPHRASE_LENGTH, hash_passphrase, long_enough};
use crate::prompt::Io;
use crate::term::{Line, Printer, Refusal, wrap};
use crate::util::{now_iso, random_token, sha256_hex, shell_word, uuid_v4};
use serde::Serialize;
use std::time::Duration;

struct Statement {
    show: String,
    run: String,
    /// Not SQL: end every session of Chopmark's account names, then check none is left (audit M4-2).
    end_sessions: bool,
}

impl Statement {
    /// The statement as it is shown and as "Already done" lists it.
    fn text(&self) -> String {
        if self.end_sessions { self.show.clone() } else { format!("{};", self.show) }
    }
}

/// One of init's statements, or an account or a grant as MySQL holds it, on lines of its own
/// (ruling R-NAME-1). Only the two CREATE TABLE statements hold line breaks of Chopmark's own; any
/// other line break is in a name, so the text stays one line and the break is written as its token,
/// as is every character of a name that cannot be seen or looks like a plain space (design section 35).
fn sql_lines(indent: &str, sql: &str) -> Vec<Line> {
    let own = |made: &str| sql.strip_suffix(';').unwrap_or(sql) == made;
    let text = format!("{indent}{sql}");
    if own(super::marker::CREATE_APPLIED) || own(super::marker::CREATE_INSTALLATION) { crate::term::plain_lines(&text) } else { vec![Line::of(crate::term::Kind::Sql, text)] }
}

/// The line below shown SQL when a name in it was written with a token (ruling R-NAME-2); none
/// otherwise. It names the first token as it stands there, which for a name that holds the text of one
/// is the token of `<` (ruling R7-TOKEN-1). `real`: what is said of the real name.
fn token_line(shown: &[Line], real: &str) -> Vec<Line> {
    let token = shown.iter().flat_map(|l| &l.pieces).find_map(|(_, text)| crate::term::first_token(text));
    token.map_or_else(Vec::new, |t| wrap(&format!("{t} stands for a character in a name. {real}"), 2, 2))
}

/// The roles of the server's mandatory_roles in a sentence, each with its name whole (design
/// section 35): the setting is a list with commas, each role with quote marks or without.
fn roles_in_words(list: &str) -> String {
    let list: Vec<String> = list.split(',').map(str::trim).map(|r| if r.contains(['`', '\'', '"']) { r.to_string() } else { crate::term::name(r) }).collect();
    list.join(", ")
}

/// One chosen table as init reports it.
struct Entry {
    schema: String,
    name: String,
    info: Option<TableShape>,
    support: catalog::Support,
}

/// A name of one of Chopmark's accounts: letters, digits and `_`, at most 32 characters
/// (MySQL's limit), so it needs no quoting anywhere.
fn own_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 32 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err(format!("The account name {name} is not one Chopmark makes: use a --role-prefix of letters, digits and _, so that each name is at most 32 characters."));
    }
    Ok(())
}

/// An account as init's SQL names it: 'user'@'host'. The host is MySQL's own text of where
/// init connected from (USER()); a quote or backslash in it is refused, and so are % and _,
/// which MySQL reads as patterns in an account's host (audit M2-13).
fn account(user: &str, host: &str) -> Result<String, String> {
    if host.contains(['\'', '\\', '\0']) {
        return Err(format!("MySQL says init connected from a host Chopmark will not write into SQL: {}.", crate::refusal::json_string(host)));
    }
    if host.contains(['%', '_']) {
        return Err(format!(
            "MySQL says init connected from the host {}, and in an account's host MySQL reads % and _ as patterns that match other hosts too, so Chopmark will not make its accounts there. Connect by address, or start the server with --skip-name-resolve. Nothing was changed.",
            crate::refusal::json_string(host)
        ));
    }
    Ok(format!("'{user}'@'{host}'"))
}

/// What MySQL shows for an account init has just made, from mysql.user: plugin,
/// User_attributes, account_locked, password_expired, max_user_connections, ssl_type,
/// max_questions, max_updates, max_connections. None when it is exactly what init set (audit
/// M2-4): no retained password and no other authentication factor (both are kept in
/// User_attributes, which CREATE USER leaves null), not locked, no limits or TLS requirement
/// but the connections init sets (`connections`: the reader's read permits plus 2, the
/// writer's 16).
fn account_differs(row: &[Option<String>], connections: u64) -> Option<String> {
    let connections = connections.to_string();
    let want: [(&str, Option<&str>); 9] = [
        ("plugin", Some("caching_sha2_password")),
        ("User_attributes (a retained password, another factor or a lock policy)", None),
        ("account_locked", Some("N")),
        ("password_expired", Some("N")),
        ("max_user_connections", Some(connections.as_str())),
        ("ssl_type", Some("")),
        ("max_questions", Some("0")),
        ("max_updates", Some("0")),
        ("max_connections", Some("0")),
    ];
    if row.len() != want.len() {
        return Some(format!("MySQL gave {} values for it where init asked for {}", row.len(), want.len()));
    }
    let differs: Vec<String> = want
        .iter()
        .zip(row)
        .filter(|((_, w), got)| got.as_deref() != *w)
        .map(|((name, _), got)| format!("{name} is {}", got.as_deref().map(crate::refusal::json_string).unwrap_or_else(|| "null".into())))
        .collect();
    (!differs.is_empty()).then(|| differs.join(", "))
}

/// The actions init grants on a table: those it supports that --actions names.
fn granted_actions(support: &catalog::Support, requested: &[Action]) -> Vec<Action> {
    Action::ALL.into_iter().filter(|a| requested.contains(a) && support.possible(*a)).collect()
}

fn action_names(list: &[Action]) -> String {
    list.iter().map(|a| a.as_str()).collect::<Vec<_>>().join(", ")
}

/// Each reason why a table does not take an action, once, with the actions it stops.
fn reasons_by_action(support: &catalog::Support) -> Vec<(Vec<Action>, String)> {
    let mut out: Vec<(Vec<Action>, String)> = Vec::new();
    for action in Action::ALL {
        for reason in support.reasons_for(action) {
            match out.iter_mut().find(|(_, r)| *r == reason) {
                Some((actions, _)) => actions.push(action),
                None => out.push((vec![action], reason)),
            }
        }
    }
    out
}

/// The report of the chosen tables (the form of Postgres's init).
fn report(entries: &[Entry], requested: &[Action]) -> Vec<Line> {
    let labels: Vec<String> = entries.iter().map(|e| crate::term::once(&table_label(&e.schema, &e.name))).collect();
    let left = crate::term::column_width(&labels, TABLE_COLUMN_CAP);
    let mut out = vec![Line::blank(), Line::heading("Tables for the agent")];
    let mut limited = false;
    for (e, label) in entries.iter().zip(&labels) {
        let granted = granted_actions(&e.support, requested);
        let value = if !granted.is_empty() {
            action_names(&granted)
        } else if e.info.as_ref().is_some_and(|i| !i.kind.eq_ignore_ascii_case("BASE TABLE")) {
            // The read takes only base tables (ruling R4-7): what a view computes is not bounded
            // by the read's rules.
            "nothing (not a table: Chopmark does not read it either)".into()
        } else if e.info.is_some() {
            "nothing (it can read the table)".into()
        } else {
            "left out".into()
        };
        out.extend(crate::term::row(2, label, &value, left));
        if e.info.is_none() {
            out.extend(note(&format!("{label} was not found, so init grants nothing on it and leaves it out. Run init again with --replace once it exists"), left));
            continue;
        }
        let mut notes: Vec<String> = Vec::new();
        for (actions, reason) in reasons_by_action(&e.support) {
            limited = true;
            notes.push(format!("{}: {reason}", stopped(&actions)));
        }
        let left_out: Vec<Action> = Action::ALL.into_iter().filter(|a| e.support.possible(*a) && !requested.contains(a)).collect();
        if !left_out.is_empty() {
            notes.push(format!("Left out by --actions: {}", action_names(&left_out)));
        }
        if e.support.possible(Action::Insert) {
            for (column, why) in &e.support.null_columns {
                notes.push(format!("Column {} must be null in an inserted row: {why}", crate::term::quoted(column)));
            }
        }
        out.extend(notes.iter().flat_map(|n| note(n, left)));
    }
    if limited {
        out.push(Line::blank());
        out.extend(wrap("Only changing the table itself lifts what it does not support; init cannot.", 2, 2));
    }
    out
}

/// The configuration as a MySQL install writes it: Postgres's fields, version 2, the engine,
/// and each table's `sequences` written as an empty list (A9).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigOut<'a> {
    version: u32,
    engine: &'a str,
    created_at: &'a str,
    database: &'a crate::model::DatabaseIdentity,
    reader_url: &'a str,
    writer_url: &'a str,
    roles: &'a Roles,
    tables: Vec<TableOut<'a>>,
    port: u16,
    token_sha256: &'a str,
    passphrase: &'a crate::passphrase::PassphraseHash,
    approver_label: &'a str,
    retention_days: u64,
    limits: &'a Option<serde_json::Value>,
    lock_secret: &'a Option<String>,
    operator: &'a Option<String>,
}

#[derive(Serialize)]
struct TableOut<'a> {
    schema: &'a str,
    name: &'a str,
    actions: Vec<Action>,
    sequences: Vec<crate::config::SequenceGrant>,
}

fn config_text(config: &Config) -> Result<String, String> {
    let out = ConfigOut {
        version: 2,
        engine: crate::engine::MYSQL,
        created_at: &config.created_at,
        database: &config.database,
        reader_url: &config.reader_url,
        writer_url: &config.writer_url,
        roles: &config.roles,
        tables: config.tables.iter().map(|t| TableOut { schema: &t.schema, name: &t.name, actions: t.granted(), sequences: Vec::new() }).collect(),
        port: config.port,
        token_sha256: &config.token_sha256,
        passphrase: &config.passphrase,
        approver_label: &config.approver_label,
        retention_days: config.retention_days,
        limits: &config.limits,
        lock_secret: &config.lock_secret,
        operator: &config.operator,
    };
    let mut text = serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?;
    text.push('\n');
    Ok(text)
}

fn could_not_connect(url: &MySqlUrl, e: &conn::OpenError) -> Refusal {
    let said = e.to_string();
    let detail = match e {
        conn::OpenError::Wire(super::wire::WireError::Server(s)) if s.code == 1045 => {
            format!("MySQL said: {}. Check the user and password in the connection string. Nothing was changed.", s.message)
        }
        conn::OpenError::Wire(super::wire::WireError::Server(s)) => format!("MySQL said: {}. Nothing was changed.", s.message),
        _ => format!("{} Nothing was changed.", said.trim_end_matches('.').to_string() + "."),
    };
    Refusal(crate::term::error(&format!("Could not connect to {}.", url.describe()), &detail))
}

pub async fn init(options: &InitOptions, io: &Io) -> Result<i32, Refusal> {
    let dir = &options.dir;
    if config_path(dir).exists() && !options.replace {
        return Err(Refusal(crate::term::error(
            &format!("{} already exists.", shown_path(&config_path(dir), &options.cwd)),
            "Pass --replace to set Chopmark up again: it replaces the accounts' passwords, the passphrase and the agent token.",
        )));
    }
    let mut roles = Roles { reader: format!("{}_reader", options.role_prefix), writer: format!("{}_writer", options.role_prefix), host: None };
    own_name(&roles.reader)?;
    own_name(&roles.writer)?;
    if let Some(p) = &options.passphrase
        && !long_enough(p)
    {
        return Err(Refusal(crate::term::error(&format!("The passphrase in CHOPMARK_PASSPHRASE is shorter than {MIN_PASSPHRASE_LENGTH} characters."), "Nothing was changed.")));
    }
    let url_text = options.database_url.clone().unwrap_or_default();
    // The address is read, and any form plan 6.4 does not allow refused, before anything
    // connects or is printed.
    let url = MySqlUrl::parse(url_text.trim()).map_err(|e| Refusal(crate::term::error_text(&e)))?;
    let out = Printer::out();
    out.line(Line::heading(format!("Chopmark {} setup", env!("CARGO_PKG_VERSION"))));
    STARTED.store(true, std::sync::atomic::Ordering::SeqCst);
    let limits = Limits::default().with_environment(&process_env)?;
    // The data directory first, before the socket is touched: its lock, and nothing odd at the
    // names init writes there (design section 32).
    let _lock = if options.dir.exists() { Some(crate::serve::lock_data_dir(&options.dir)?) } else { None };
    if let Some(why) = crate::replace::before_init(&options.dir) {
        return Err(Refusal(crate::term::error_with_lines(&why)));
    }
    // Over a socket, the user who serves it, agreed on now and checked on every connection
    // after (A10).
    let url = super::peer::agree(url, &options.dir).await?;
    let owner = Account::from_url(url.clone(), None).map_err(|e| Refusal(crate::term::error_text(&e)))?;
    let mut admin = conn::open(&owner, limits.lock_timeout_ms, Duration::from_secs(600)).await.map_err(|e| could_not_connect(&url, &e))?;
    admin.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    let result = init_with(&mut admin, &url, options, &mut roles, &limits, io).await;
    if admin.is_open() {
        admin.close().await;
    } else {
        admin.destroy();
    }
    result
}

/// What init says on MySQL before the SQL (ruling R8 of the owner's decisions), word for word
/// (conformance/test/helpers/build.ts, MYSQL_PREVIEW).
pub const PREVIEW_NOTICE: &str = "MySQL support in this release is a preview. Its limits are written in docs/NOTES.md and at https://chopmark.dev/docs/mysql/.";

/// Whether this process has said PREVIEW_NOTICE.
static PREVIEW_SAID: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn wire(e: super::wire::WireError) -> Refusal {
    Refusal(crate::term::error("A statement init sent to read the server failed.", &format!("{e} Nothing was changed.")))
}

/// The same for a statement that failed after init's SQL ran. MySQL committed each statement of
/// it, so something was changed, and init must run again.
fn wire_after(e: super::wire::WireError, roles: &Roles) -> Refusal {
    Refusal(crate::term::error(
        "A statement init sent to read the server failed.",
        &format!(
            "{e} init's SQL had run by then: the accounts {} and {}, their grants and the database chopmark were already changed, and nothing was written to the data directory. Run init again with --replace.",
            roles.reader, roles.writer
        ),
    ))
}

async fn init_with(admin: &mut super::wire::Conn, url: &MySqlUrl, options: &InitOptions, roles: &mut Roles, limits: &Limits, io: &Io) -> Result<i32, Refusal> {
    let out = Printer::out();
    // 1. The server and who init is.
    let identity = catalog::read_identity(admin).await.map_err(wire)?;
    let me = rows(admin, "SELECT CURRENT_USER(), USER(), @@global.mandatory_roles, @@global.skip_name_resolve").await.map_err(wire)?;
    let me = me.into_iter().next().unwrap_or_default();
    let current = me.first().cloned().flatten().unwrap_or_default();
    let seen_as = me.get(1).cloned().flatten().unwrap_or_default();
    let mandatory = me.get(2).cloned().flatten().unwrap_or_default();
    let name_resolution = me.get(3).cloned().flatten().as_deref() != Some("1");
    if identity.read_only != "0" || identity.super_read_only != "0" {
        return Err(format!(
            "The MySQL server is read only (read_only = {}, super_read_only = {}): it is a replica, or an administrator made it read only. Run init against the primary. Nothing was changed.",
            identity.read_only, identity.super_read_only
        )
        .into());
    }
    // Ruling R14 of the owner's decisions (audit M7A-5): a server that would refuse every write
    // Chopmark makes is named before anything is changed.
    if conn::refuses_statement_format(admin).await.map_err(wire)? {
        return Err(Refusal(crate::term::error(conn::STATEMENT_REFUSED, &format!("{} {} Nothing was changed.", conn::STATEMENT_WHY, conn::SET_ROW))));
    }
    if identity.database.is_empty() {
        return Err(Refusal(crate::term::error("The connection string names no database.", "Name it after the host, as in mysql://user:password@localhost/app?socket=... Nothing was changed.")));
    }
    // init's account in a sentence (design section 35): in quotes when its name holds a space.
    let account_shown = crate::term::name(&current);
    let database_name = identity.database.clone();
    let (label, host_field, port_field) = super::engine::label_of(url, &database_name);
    if !DATABASE_HEADING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        out.lines(&[Line::blank(), Line::heading("Database")]);
    }
    out.line(Line::plain(format!("  {}, MySQL {}", crate::term::visible(&label), identity.version)));
    // Ruling R8 of the owner's decisions: MySQL ships in the download as a preview. Said once, in
    // one paragraph, on standard output, before the SQL and before init asks for apply.
    if !PREVIEW_SAID.swap(true, std::sync::atomic::Ordering::SeqCst) {
        out.lines(&[Line::blank()]);
        out.lines(&wrap(PREVIEW_NOTICE, 2, 2));
    }
    let host = seen_as.rsplit_once('@').map(|(_, h)| h.to_string()).unwrap_or_default();
    if host.is_empty() {
        return Err(format!("MySQL did not say which host init connected from (USER() is {}). Nothing was changed.", crate::refusal::json_string(&seen_as)).into());
    }
    roles.host = Some(host.clone());
    let reader_account = account(&roles.reader, &host)?;
    let writer_account = account(&roles.writer, &host)?;
    let me_user = current.rsplit_once('@').map(|(u, _)| u.to_string()).unwrap_or_default();
    if me_user == roles.reader || me_user == roles.writer {
        return Err(Refusal(crate::term::error(&format!("init cannot run as {account_shown}, one of Chopmark's own accounts."), "Connect as the database owner or an administrator. Nothing was changed.")));
    }
    // The accounts' connection strings, built now and read back as serve will read them.
    let reader_password = random_token();
    let writer_password = random_token();
    let reader_url = url.role_url(&roles.reader, &reader_password);
    let writer_url = url.role_url(&roles.writer, &writer_password);
    for u in [&reader_url, &writer_url] {
        MySqlUrl::parse(u).map_err(|e| format!("The connection strings for Chopmark's accounts, made from this one, would be refused: {e} Nothing was changed."))?;
    }

    // 2. What init's account can do, and what is in the way, all before anything changes.
    let mut problems: Vec<(String, Option<(String, String)>)> = Vec::new();
    if !mandatory.trim().is_empty() {
        problems.push((
            format!("The server grants the roles {} to every account (mandatory_roles), so Chopmark's accounts would hold them too and could reach more than the tables you choose.", roles_in_words(&mandatory)),
            Some(("An administrator can remove them:".into(), "SET PERSIST mandatory_roles = '';".into())),
        ));
    }
    // Its privileges on *.*, with those of the roles active in this session, as MySQL itself
    // expands them (audit M5-24: an administrator may hold everything through a default role).
    let (global, inactive_roles) = global_privileges(admin).await.map_err(wire)?;
    let roles_note = if inactive_roles.is_empty() {
        String::new()
    } else {
        format!(
            " It holds the roles {}, which are not active in its session, so their privileges do not count here: make them its default roles (SET DEFAULT ROLE ALL TO {}), then run init again.",
            inactive_roles.join(", "),
            current.rsplit_once('@').map(|(u, h)| format!("{}@{}", super::sql::quote(u), super::sql::quote(h))).unwrap_or_else(|| account_shown.clone())
        )
    };
    if !global.iter().any(|(p, _)| p == "CREATE USER") {
        problems.push((format!("{account_shown} cannot create accounts (it lacks CREATE USER).{roles_note}"), None));
    }
    // What init must see to check that no one else holds Chopmark's accounts (audit M4).
    let lacks: Vec<&str> = ["SELECT", "TRIGGER", "EVENT", "PROCESS"].into_iter().filter(|p| !global.iter().any(|(g, _)| g == p)).collect();
    if !lacks.is_empty() {
        problems.push((
            format!(
                "{account_shown} cannot see and end every session, or see every routine, trigger, view and event, on this server (it lacks {} on *.*), so init cannot check that none of them belongs to Chopmark's accounts.{roles_note}",
                lacks.join(", ")
            ),
            None,
        ));
    }
    let can_end_sessions = global.iter().any(|(g, _)| g == "CONNECTION_ADMIN" || g == "SUPER");
    let existing = rows(
        admin,
        &format!(
            "SELECT user FROM mysql.user WHERE host = {} AND (user = {} OR user = {})",
            text(&host),
            text(&roles.reader),
            text(&roles.writer)
        ),
    )
    .await
    .map_err(|e| Refusal(crate::term::error(&format!("{account_shown} cannot read MySQL's list of accounts (mysql.user)."), &format!("{e} init needs it to see whether Chopmark's accounts exist already. Nothing was changed."))))?;
    let existing: Vec<String> = existing.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect();
    // init never takes over an account it did not make (audit M2-4): with --replace it drops
    // it and makes it again; without, it refuses it.
    if !options.replace {
        for name in &existing {
            let shown = format!("`{name}`@`{host}`");
            problems.push((
                format!(
                    "The account {shown} exists already, and init does not take over an account it did not make: an account made before can keep a password, another factor, a role or a setting that init would not see. It may belong to another Chopmark installation on this server (one set up with the same --role-prefix): dropping it would stop that one working. Run init with --replace (with the same --dir) to drop it and make it again, or drop it yourself."
                ),
                Some(("An administrator can drop it:".into(), format!("DROP USER {shown};"))),
            ));
            // What it holds beyond what init grants, each with the statement that takes it back.
            let lines: Vec<String> = rows(admin, &format!("SHOW GRANTS FOR {}", account(name, &host)?)).await.map_err(wire)?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect();
            for line in lines {
                if line == format!("GRANT USAGE ON *.* TO {shown}") {
                    continue;
                }
                let revoke = super::grants::problems(&[line.clone()], &super::grants::Expected { objects: vec![("*.*".into(), vec!["USAGE"])], purpose: vec![], columns: vec![] }, false)
                    .into_iter()
                    .filter_map(|p| p.fix)
                    .next();
                problems.push((format!("The account {shown} holds: {line}."), revoke.map(|r| ("An administrator can take it back:".into(), r))));
            }
        }
    }
    let mut replaced: Vec<(String, Vec<String>)> = Vec::new();
    if options.replace {
        for name in &existing {
            let shown = format!("`{name}`@`{host}`");
            let lines: Vec<String> = rows(admin, &format!("SHOW GRANTS FOR {}", account(name, &host)?)).await.map_err(wire)?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect();
            for line in lines.iter().filter(|l| !super::grants::shaped_like_init(l)) {
                let revoke = super::grants::problems(&[line.clone()], &super::grants::Expected { objects: vec![("*.*".into(), vec!["USAGE"])], purpose: vec![], columns: vec![] }, false)
                    .into_iter()
                    .filter_map(|p| p.fix)
                    .next()
                    .unwrap_or_else(|| format!("DROP USER {shown};"));
                problems.push((
                    format!("The account {shown} holds a grant init never makes: {line}. init --replace drops only an account that holds what init grants: this one may be another program's or another installation's, or someone changed it."),
                    Some(("An administrator can take it back (or drop the account):".into(), revoke)),
                ));
            }
            replaced.push((shown, lines));
        }
    }
    // Anything else that would let someone act as Chopmark's accounts (ruling 2; audit M4).
    problems.extend(foreign(admin, &roles.reader, &roles.writer, &host, name_resolution).await.map_err(|e| {
        Refusal(crate::term::error(&format!("{account_shown} cannot read MySQL's privilege tables or the catalog of definers."), &format!("{e} init needs them to see who else could act as Chopmark's accounts. Nothing was changed.")))
    })?);
    for name in [&roles.reader, &roles.writer] {
        if mandatory.split(',').any(|m| m.trim().trim_matches(['`', '\'', '"']).split(['@']).next().map(|u| u.trim_matches(['`', '\'', '"'])) == Some(name.as_str())) {
            problems.push((format!("`{name}` is among the server's mandatory_roles."), None));
        }
    }
    let sessions_now = sessions(admin, &roles.reader, &roles.writer).await.map_err(wire)?;
    // CONNECTION_ADMIN only when a session has to be ended (audit M5-24).
    if !sessions_now.is_empty() && !can_end_sessions {
        problems.push((
            format!(
                "Sessions are connected now as {} or {} ({}), and {account_shown} cannot end another account's session (it lacks CONNECTION_ADMIN): init ends them before it makes the accounts, because a session outlives DROP USER.",
                roles.reader,
                roles.writer,
                sessions_now.iter().map(|(id, user, from)| format!("{id}, {user} from {from}")).collect::<Vec<_>>().join("; ")
            ),
            None,
        ));
    }
    // A chopmark database made before: its tables must be exactly init's.
    let applied_before = read_table(admin, "chopmark", "applied").await.map_err(wire)?;
    let installation_before = read_table(admin, "chopmark", "installation").await.map_err(wire)?;
    if applied_before.is_some() || installation_before.is_some() {
        let mut differences = super::marker::differences(applied_before.as_ref(), installation_before.as_ref());
        differences.retain(|d| !d.text.ends_with(" is missing"));
        if !differences.is_empty() {
            return Err(Refusal(super::marker::before_init_refusal(&differences)));
        }
    }
    if !problems.is_empty() {
        return Err(Refusal(stops(&format!("{account_shown} cannot set Chopmark up on this server."), &problems, "Nothing was changed.", "Connect as an administrator who can do all of this.")));
    }
    out.lines(&wrap(&format!("Connected as {account_shown}; Chopmark's accounts will be at the host {host}."), 2, 2));
    // What --replace drops, shown before it is dropped (audit M4-12).
    if !replaced.is_empty() {
        let mut lines = vec![Line::blank(), Line::heading("Accounts init replaces")];
        for (shown, grants) in &replaced {
            lines.extend(wrap(&format!("{shown} holds:"), 2, 4));
            for g in grants {
                lines.extend(sql_lines("    ", g));
            }
        }
        lines.extend(token_line(&lines, "MySQL holds the real name."));
        out.lines(&lines);
    }

    // 3. Which tables.
    let chosen: Vec<(String, String)> = match &options.tables {
        Some(list) => {
            let mut out = Vec::new();
            for t in list {
                let Some((schema, name)) = t.split_once('.').filter(|(s, n)| !s.is_empty() && !n.is_empty()) else {
                    return Err(format!("--tables expects database.table, got {}. Nothing was changed.", crate::refusal::json_string(t)).into());
                };
                out.push((schema.to_string(), name.to_string()));
            }
            out
        }
        None if io.interactive => {
            let answer = io.ask("  Tables to give Chopmark (database.table, separated by commas): ")?;
            answer.split(',').map(str::trim).filter(|p| !p.is_empty()).filter_map(|p| p.split_once('.').map(|(s, n)| (s.to_string(), n.to_string()))).collect()
        }
        None => return Err("Name the tables with --tables database.table,... (standard input is not a terminal).".into()),
    };
    if chosen.is_empty() {
        return Err("Choose at least one table. Nothing was changed.".into());
    }
    let mut unique: Vec<(String, String)> = Vec::new();
    for c in chosen {
        if !unique.contains(&c) {
            unique.push(c);
        }
    }
    for (schema, name) in &unique {
        if catalog::SYSTEM_DATABASES.contains(&schema.to_ascii_lowercase().as_str()) || schema.eq_ignore_ascii_case("chopmark") {
            return Err(Refusal(crate::term::error(
                &format!("{} cannot be given to Chopmark.", crate::term::name(&format!("{schema}.{name}"))),
                &format!("It is in {}, a system database that MySQL (or Chopmark) keeps for itself. Nothing was changed.", crate::term::name(schema)),
            )));
        }
    }
    let own = vec![format!("{}@{host}", roles.reader), format!("{}@{host}", roles.writer)];
    let mut entries: Vec<Entry> = Vec::new();
    for (schema, name) in &unique {
        let info = read_table(admin, schema, name).await.map_err(wire)?;
        let support = support(info.as_ref(), &unique, &own);
        entries.push(Entry { schema: schema.clone(), name: name.clone(), info, support });
    }
    // Ruling R-7 (addendum A-R8-1): a view, or any object that is not a base table, is refused by
    // name before init makes anything; nothing is granted on it.
    if let Some(e) = entries.iter().find(|e| e.info.as_ref().is_some_and(|i| !catalog::is_base_table(&i.kind))) {
        let kind = e.info.as_ref().map(|i| i.kind.clone()).unwrap_or_default();
        return Err(Refusal(crate::term::error(
            &format!("{} cannot be given to Chopmark.", crate::term::name(&format!("{}.{}", e.schema, e.name))),
            &format!("{}. Name the tables themselves. Nothing was changed.", catalog::not_a_table(&crate::term::name(&format!("{}.{}", e.schema, e.name)), &kind)),
        )));
    }
    out.lines(&report(&entries, &options.actions));
    if entries.iter().all(|e| e.info.is_none()) {
        return Err("None of the tables given was found. Nothing was changed.".into());
    }
    // Who else can write the marker table (audit M2-3).
    out.lines(&writers_lines(admin, &roles.reader, &roles.writer, &host).await.map_err(wire)?);

    // 4. Can init's account grant what the accounts need on these tables?
    let mut grant_problems: Vec<(String, Option<(String, String)>)> = Vec::new();
    for e in &entries {
        if e.info.is_none() {
            continue;
        }
        let mut needed = vec!["SELECT", "TRIGGER"];
        for a in granted_actions(&e.support, &options.actions) {
            needed.push(a.privilege());
        }
        let held = table_privileges(admin, &e.schema, &e.name).await.map_err(wire)?;
        let grantable = |p: &str| global.iter().any(|(g, y)| g == p && *y) || held.iter().any(|(g, y)| g == p && *y);
        for p in needed {
            if !grantable(p) {
                grant_problems.push((format!("{account_shown} cannot grant {p} on {} (it does not hold it WITH GRANT OPTION).", table_label(&e.schema, &e.name)), None));
            }
        }
    }
    let on_chopmark = schema_privileges(admin, "chopmark").await.map_err(wire)?;
    for (p, grant) in [("CREATE", false), ("INSERT", false), ("SELECT", true), ("TRIGGER", true)] {
        let holds = |list: &[(String, bool)]| list.iter().any(|(g, y)| g == p && (*y || !grant));
        if !holds(&global) && !holds(&on_chopmark) {
            grant_problems.push((format!("{account_shown} cannot create the database chopmark and its tables, or grant {p} on them."), None));
        }
    }
    if !grant_problems.is_empty() {
        return Err(Refusal(stops(&format!("{account_shown} cannot grant what Chopmark's accounts need."), &grant_problems, "Nothing was changed.", "Run init as the owner of these tables, or as an administrator.")));
    }

    // 5. The passphrase, hashed before any SQL runs.
    // Only tables init found are kept and granted on (audit M2-12).
    let entries: Vec<Entry> = entries.into_iter().filter(|e| e.info.is_some()).collect();
    // A table whose every column is in an index or generated has nothing an update may write.
    let settings_list: Vec<TableSettings> = entries
        .iter()
        .map(|e| {
            let none = e.info.as_ref().is_none_or(|i| super::grants::updatable_columns(i).is_empty());
            let actions = granted_actions(&e.support, &options.actions).into_iter().filter(|a| !(*a == Action::Update && none)).collect();
            TableSettings { schema: e.schema.clone(), name: e.name.clone(), actions: Some(actions), sequences: Vec::new() }
        })
        .collect();
    let passphrase = match &options.passphrase {
        Some(p) => p.clone(),
        None => {
            if !io.interactive {
                return Err(Refusal(crate::term::error("No passphrase.", "Set CHOPMARK_PASSPHRASE, or run init in a terminal. Nothing was changed.")));
            }
            out.lines(&[Line::blank(), Line::heading("Passphrase")]);
            let first = io.ask_hidden("  Passphrase: ")?;
            let again = io.ask_hidden("  Passphrase again: ")?;
            if !long_enough(&first) || first != again {
                return Err(Refusal(crate::term::error("The passphrase is too short, or the two differ.", "Nothing was changed.")));
            }
            first
        }
    };
    let passphrase_hash = tokio::task::spawn_blocking(move || hash_passphrase(&passphrase)).await.map_err(|e| e.to_string())??;

    // 6. The data directory: whether records of another database must be moved aside, and
    // that they can be, decided before the first statement (A-D16).
    let installation_id = match &installation_before {
        Some(_) => catalog::read_installation_id(admin).await.map_err(wire)?,
        None => None,
    };
    let new_installation = uuid_v4();
    let mut database = crate::model::DatabaseIdentity {
        label: label.clone(),
        host: host_field,
        port: port_field,
        database: database_name.clone(),
        database_oid: String::new(),
        system_identifier: identity.uuid.clone(),
        server_version: identity.version.clone(),
        installation_id: Some(installation_id.clone().unwrap_or_else(|| new_installation.clone())),
    };
    let plan = crate::replace::plan(&options.dir, &database)
        .and_then(|plan| {
            if let Some(p) = &plan {
                crate::replace::probe(p)?;
            }
            Ok(plan)
        })
        .map_err(|e| format!("{e} Nothing was changed: no statement was run."))?;
    if options.dir.exists() && !options.replace {
        // Checked at the top already; kept for the order of reading.
    }
    // Whether the directory itself can be written, before the first statement.
    let dir_probe = options.dir.join(format!(".chopmark-init-probe-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
    if options.dir.exists() {
        crate::config::write_new_private(&dir_probe, b"").map_err(|e| format!("Could not write in {}: {e}. Nothing was changed: no statement was run.", shown_path(&options.dir, &options.cwd)))?;
        let _ = std::fs::remove_file(&dir_probe);
    }

    // The secret of the seals (marker.rs): kept when this directory was set up for the same
    // installation, so that markers sealed before still prove what they proved; otherwise new.
    let old: Option<Config> = std::fs::read_to_string(config_path(&options.dir)).ok().and_then(|t| serde_json::from_str(&t).ok());
    let lock_secret = old.filter(|old| catalog::identity_difference(&old.database, &database).is_none()).and_then(|old| old.lock_secret).unwrap_or_else(random_token);
    let installation = database.installation_id.clone().unwrap_or_default();
    let mark_id = super::marker::mark_id(&lock_secret);
    // The mark this installation put in chopmark.applied: kept when it is there and sealed;
    // otherwise (made again, emptied, replaced, or a new secret) made anew, with a new token,
    // so that a change proposed under the old one never reads its missing marker as "not
    // applied".
    let mark_row = match &applied_before {
        Some(_) => super::marker::read_row(admin, &mark_id, false).await.map_err(wire)?,
        None => None,
    };
    let mark_kept = matches!(super::marker::mark_of(mark_row.as_ref(), &lock_secret, &installation), super::marker::Mark::Sealed(_));

    // 7. The SQL, shown in full, run only after "apply".
    let mut statements: Vec<Statement> = Vec::new();
    let plain = |statements: &mut Vec<Statement>, sql: String| statements.push(Statement { show: sql.clone(), run: sql, end_sessions: false });
    for (name, account_text) in [(&roles.reader, &reader_account), (&roles.writer, &writer_account)] {
        if existing.contains(name) {
            // Only with --replace (checked above): dropped and made again, never taken over.
            plain(&mut statements, format!("DROP USER {account_text}"));
        }
    }
    // A session outlives DROP USER and would hold the new account's grants (audit M4-2).
    let ids_now: Vec<String> = sessions_now.iter().map(|s| s.0.to_string()).collect();
    statements.push(Statement {
        show: format!(
            "-- KILL CONNECTION each session connected as {} or {} (now: {}), then check that none is left",
            roles.reader,
            roles.writer,
            if ids_now.is_empty() { "none".to_string() } else { ids_now.join(", ") }
        ),
        run: String::new(),
        end_sessions: true,
    });
    // The reader's connection limit is the read permits plus 2 (ruling R3-1): a read holds its
    // permit until MySQL no longer lists its thread, so the reads take at most the permits, and
    // the KILLs and the watch of killed threads share one more (wire.rs, Control).
    let reader_connections = limits.max_concurrent_database_work.saturating_add(2);
    for (password, account_text, connections) in [(&reader_password, &reader_account, reader_connections), (&writer_password, &writer_account, 16)] {
        let placeholder = "'(a password Chopmark made; it is kept only in its configuration)'";
        statements.push(Statement {
            show: format!("CREATE USER {account_text} IDENTIFIED WITH caching_sha2_password BY {placeholder} WITH MAX_USER_CONNECTIONS {connections}"),
            run: format!("CREATE USER {account_text} IDENTIFIED WITH caching_sha2_password BY '{password}' WITH MAX_USER_CONNECTIONS {connections}"),
            end_sessions: false,
        });
    }
    plain(&mut statements, super::marker::CREATE_DATABASE.into());
    plain(&mut statements, super::marker::CREATE_APPLIED.into());
    plain(&mut statements, super::marker::CREATE_INSTALLATION.into());
    // A random id made by Chopmark, written as a literal (not UUID(), which carries the
    // server's node id); kept when the table holds one already.
    plain(
        &mut statements,
        format!("INSERT INTO `chopmark`.`installation` (only_row, id, created_at) VALUES (1, '{new_installation}', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE only_row = only_row"),
    );
    if !mark_kept {
        // The id, token and seal are hex Chopmark made; nothing else goes in.
        if mark_row.is_some() {
            plain(&mut statements, format!("DELETE FROM `chopmark`.`applied` WHERE change_id = '{mark_id}'"));
        }
        let token = crate::util::hex(&crate::util::random_bytes::<32>());
        let seal = super::marker::mark_seal(&lock_secret, &installation, &token);
        plain(
            &mut statements,
            format!("INSERT INTO `chopmark`.`applied` (change_id, digest, approver, applied_at, mac) VALUES ('{mark_id}', '{token}', 'chopmark init', UTC_TIMESTAMP(6), '{seal}')"),
        );
    }
    for e in &entries {
        plain(&mut statements, format!("GRANT SELECT ON {} TO {reader_account}", qualified(&e.schema, &e.name)));
    }
    for (e, settings) in entries.iter().zip(&settings_list) {
        // UPDATE only on the columns an update may write (audit M2-9).
        let columns = e.info.as_ref().map(super::grants::updatable_columns).unwrap_or_default();
        plain(&mut statements, format!("GRANT {} ON {} TO {writer_account}", super::grants::writer_grant(&settings.granted(), &columns), qualified(&e.schema, &e.name)));
    }
    plain(&mut statements, format!("GRANT SELECT, INSERT, TRIGGER ON `chopmark`.`applied` TO {writer_account}"));
    plain(&mut statements, format!("GRANT SELECT, TRIGGER ON `chopmark`.`installation` TO {writer_account}"));
    // The step that ends sessions is no statement: it is said below on its own, and not counted,
    // here or in the question (ruling R-COUNT-1).
    let number = statements.iter().filter(|s| !s.end_sessions).count();
    let count = crate::term::count(number, "statement", "statements");
    let mut lines = vec![Line::blank(), Line::heading("SQL")];
    lines.extend(wrap(&format!("{count} as {account_shown} on this server. No column or row of your tables changes."), 2, 2));
    lines.extend(wrap(
        &format!(
            "- {} {} (reads the tables above) and {} (previews and writes the changes you approve)",
            if existing.is_empty() { "create" } else { "drop the accounts that exist already, and create" },
            roles.reader,
            roles.writer
        ),
        2,
        4,
    ));
    lines.extend(wrap(
        &format!(
            "- end every session connected as {} or {} before making the accounts, so that none holds their grants. Sessions connected now as {} or {}: {}",
            roles.reader,
            roles.writer,
            roles.reader,
            roles.writer,
            if sessions_now.is_empty() { "none.".to_string() } else { sessions_now.iter().map(|(id, user, from)| format!("{id} ({user} from {from})")).collect::<Vec<_>>().join(", ") + "." }
        ),
        2,
        4,
    ));
    lines.extend(wrap("- create the database chopmark with two small tables, if it is not there, and mark chopmark.applied as this installation's", 2, 4));
    lines.extend(wrap("- grant the accounts what they need on those tables", 2, 4));
    lines.extend(wrap("MySQL commits each statement as it runs: none can be rolled back, so init checked everything it could first.", 2, 2));
    lines.push(Line::blank());
    let shown: Vec<Line> = statements.iter().flat_map(|s| sql_lines("  ", &s.text())).collect();
    let tokens = token_line(&shown, "The SQL that runs uses the real name.");
    lines.extend(shown);
    lines.extend(tokens);
    out.lines(&lines);
    if options.replace || !options.apply {
        out.line(Line::blank());
    }
    if options.replace {
        out.lines(&crate::term::wrap_bold(
            "This replaces both accounts' passwords, the passphrase and the agent token. Start serve again afterwards, and restart your agent so it uses the new agent token.",
            0,
            0,
        ));
    }
    if !options.apply {
        out.text("Nothing has changed yet.");
        let answer = io.ask(&format!("Type apply to run these {number} statements, anything else to stop: ")).map_err(|_| {
            Refusal(crate::term::error("Nothing was changed: no answer was typed.", "To run the SQL without being asked, pass --apply."))
        })?;
        if answer != "apply" {
            return Err(Refusal(crate::term::error("Nothing was changed.", "The SQL runs only when you type apply. Run init again when you are ready.")));
        }
    }
    // 8. Run, one statement at a time.
    let mut ended: Vec<u64> = Vec::new();
    for (i, s) in statements.iter().enumerate() {
        let result = if s.end_sessions {
            end_sessions(admin, &roles.reader, &roles.writer).await.map(|ids| ended = ids)
        } else {
            run_checked(admin, &s.run).await
        };
        if let Err(e) = result {
            let done: Vec<Line> = statements[..i].iter().flat_map(|d| sql_lines("    ", &d.text())).collect();
            let mut said = crate::term::error(&format!("A statement of init failed: {e}"), "");
            // A statement stands on a line of its own, never in prose, which would fold its spaces.
            let failed = sql_lines("    ", &s.text());
            let tokens = token_line(&failed, "The SQL that ran used the real name.");
            said.push(Line::plain("  It was:"));
            said.extend(failed);
            said.extend(tokens);
            if s.end_sessions {
                // Audit M6-57: a session opened after init's check (a running serve reconnects).
                said.extend(wrap(
                    "This step ends the sessions connected as Chopmark's accounts. If chopmark serve is running, it opened one after init looked: stop serve, then run init again (with --replace when the accounts are still there). Ending another account's session needs CONNECTION_ADMIN.",
                    2,
                    2,
                ));
            }
            said.extend([Line::blank(), Line::heading("Already done")]);
            if done.is_empty() {
                said.extend(wrap("Nothing: it was the first statement.", 2, 2));
            } else {
                said.extend(wrap("MySQL committed each of these as it ran, so they stay:", 2, 2));
                let tokens = token_line(&done, "The SQL that ran used the real name.");
                said.extend(done);
                said.extend(tokens);
            }
            said.extend(crate::term::fix(&[(
                "To remove what was done, an administrator can run (DROP DATABASE only if nothing else is in chopmark):".into(),
                vec![format!("DROP USER IF EXISTS {reader_account}, {writer_account};"), "DROP DATABASE IF EXISTS `chopmark`;".into()],
            )]));
            return Err(Refusal(said));
        }
    }
    if !ended.is_empty() {
        let ids: Vec<String> = ended.iter().map(u64::to_string).collect();
        let (n, were) = if ended.len() == 1 { ("1 session".to_string(), "was") } else { (format!("{} sessions", ended.len()), "were") };
        out.line(Line::done(format!("Ended {n} that {were} connected as {} or {}: {}.", roles.reader, roles.writer, ids.join(", "))));
    }
    // 9. The marker tables as made, the installation id, and both accounts. From here on MySQL has
    // committed the SQL, so no message says that nothing was changed.
    let failed = |e| wire_after(e, roles);
    let marker = super::marker::check(admin).await.map_err(failed)?;
    if !marker.is_empty() {
        // Something changed them while init ran: its statements are committed, so say what is there.
        return Err(Refusal(crate::term::error(
            "After init's statements ran, chopmark.applied and chopmark.installation are not as init makes them.",
            &format!(
                "{}. The accounts {} and {} and the database chopmark exist now; nothing was written to the data directory. Put the tables right, or drop the database chopmark, then run init again with --replace.",
                super::marker::sentence(&marker),
                roles.reader,
                roles.writer
            ),
        )));
    }
    database.installation_id = catalog::read_installation_id(admin).await.map_err(failed)?;
    let after_init = |what: String| {
        Refusal(crate::term::error(
            &format!("After init's statements ran, {what}"),
            &format!(
                "Something changed it while init ran. The accounts {} and {} and the database chopmark exist now; nothing was written to the data directory. Run init again with --replace once this is put right.",
                roles.reader, roles.writer
            ),
        ))
    };
    let mark = super::marker::read_mark(admin, &lock_secret, &database.installation_id.clone().unwrap_or_default(), false).await.map_err(failed)?;
    if let Some(why) = super::marker::untrusted(&mark) {
        return Err(after_init(format!("{why}.")));
    }
    // No other account, privilege row, proxy, definer or role for these names (audit M4).
    let others = foreign(admin, &roles.reader, &roles.writer, &host, name_resolution).await.map_err(failed)?;
    if !others.is_empty() {
        let texts: Vec<String> = others.iter().map(|(t, _)| t.clone()).collect();
        return Err(after_init(format!("someone else could act as Chopmark's accounts: {}", texts.join(" "))));
    }
    // Each account exactly as init made it (audit M2-4).
    for (name, connections) in [(&roles.reader, limits.max_concurrent_database_work.saturating_add(2)), (&roles.writer, 16)] {
        let found = rows(
            admin,
            &format!(
                "SELECT plugin, CAST(User_attributes AS CHAR), account_locked, password_expired, CAST(max_user_connections AS CHAR), ssl_type, CAST(max_questions AS CHAR), CAST(max_updates AS CHAR), CAST(max_connections AS CHAR) FROM mysql.user WHERE user = {} AND host = {}",
                text(name),
                text(&host)
            ),
        )
        .await
        .map_err(failed)?;
        let [row] = found.as_slice() else {
            return Err(after_init(format!("MySQL shows {} accounts `{name}`@`{host}`, not one.", found.len())));
        };
        if let Some(differs) = account_differs(row, connections) {
            return Err(after_init(format!("the account `{name}`@`{host}` is not as init made it: {differs}.")));
        }
        let roles_found = rows(
            admin,
            &format!(
                "SELECT CONCAT('`', REPLACE(FROM_USER, '`', '``'), '`@`', FROM_HOST, '` to `', REPLACE(TO_USER, '`', '``'), '`@`', TO_HOST, '`') FROM mysql.role_edges WHERE (TO_USER = {n} AND TO_HOST = {h}) OR (FROM_USER = {n} AND FROM_HOST = {h}) \
                 UNION ALL SELECT CONCAT('default `', REPLACE(DEFAULT_ROLE_USER, '`', '``'), '`@`', DEFAULT_ROLE_HOST, '` of `', REPLACE(USER, '`', '``'), '`@`', HOST, '`') FROM mysql.default_roles WHERE (USER = {n} AND HOST = {h}) OR (DEFAULT_ROLE_USER = {n} AND DEFAULT_ROLE_HOST = {h})",
                n = text(name),
                h = text(&host)
            ),
        )
        .await
        .map_err(failed)?;
        let edges: Vec<String> = roles_found.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect();
        if !edges.is_empty() {
            return Err(after_init(format!("the account `{name}`@`{host}` holds a role or is held as one: {}.", edges.join("; "))));
        }
    }
    let tables_config = settings_list.clone();
    let shapes: Vec<TableShape> = entries.iter().filter_map(|e| e.info.clone()).collect();
    let mut own_ids: Vec<u64> = Vec::new();
    for (name, role_url, expected, visible, role) in [
        (&roles.reader, &reader_url, super::grants::reader_expected(&tables_config), super::grants::reader_visible(&tables_config), super::settings::Role::Reader),
        (&roles.writer, &writer_url, super::grants::writer_expected(&tables_config), super::grants::writer_visible(&tables_config), super::settings::Role::Writer),
    ] {
        // Each logs in with its role's session settings, so a server that refuses one of them is
        // found here and not at the first read or apply.
        let account = Account::new(role_url, Some(host.clone())).map_err(|e| Refusal(crate::term::error_text(&e)))?.with_role(role);
        let mut c = conn::open(&account, limits.lock_timeout_ms, Duration::from_secs(30))
            .await
            .map_err(|e| Refusal(crate::term::error(&format!("The account {name} cannot log in."), &format!("{e} The accounts and the database chopmark exist now; run init again with --replace once this is put right."))))?;
        own_ids.push(c.cancel_key().connection_id());
        c.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
        let reach = super::grants::self_check(&mut c, name, &expected, &visible, &shapes).await;
        c.close().await;
        let problems = reach.map_err(failed)?;
        if !problems.is_empty() {
            return Err(Refusal(crate::term::error(&format!("Chopmark's account {name} can reach more or less than init granted it."), &super::grants::sentence(name, &problems))));
        }
    }
    // No session of these names that init did not open (audit M4-2: one opened while init ran).
    let strangers: Vec<(u64, String, String)> = sessions(admin, &roles.reader, &roles.writer).await.map_err(failed)?.into_iter().filter(|s| !own_ids.contains(&s.0)).collect();
    if let Some((id, user, from)) = strangers.first() {
        let _ = end_sessions(admin, &roles.reader, &roles.writer).await;
        return Err(Refusal(crate::term::error(
            &format!("After init's statements ran, a session that init did not open was connected as {user} (id {id}, from {from}). init ended it."),
            &format!(
                "Someone logged in as Chopmark's account while init ran. The accounts {} and {} and the database chopmark exist now; nothing was written to the data directory. Find out who did it, then run init again with --replace.",
                roles.reader, roles.writer
            ),
        )));
    }
    out.lines(&[Line::blank(), Line::done("The accounts, their grants and the database chopmark are in place."), Line::done("Both accounts can log in.")]);
    out.lines(&[Line::blank(), Line::heading("What Chopmark checks, and what it cannot see")]);
    out.lines(&wrap(LIMITS, 2, 2));

    // 10. The configuration and the data directory.
    let token = random_token();
    let config = Config {
        version: 2,
        engine: Some(crate::engine::MYSQL.into()),
        created_at: now_iso(),
        database: database.clone(),
        reader_url,
        writer_url,
        roles: roles.clone(),
        tables: settings_list,
        port: options.port,
        token_sha256: sha256_hex(&token),
        passphrase: passphrase_hash,
        approver_label: options.approver.clone(),
        retention_days: options.retention_days,
        limits: Some(serde_json::to_value(limits).map_err(|e| e.to_string())?),
        lock_secret: Some(lock_secret),
        operator: Some(current.clone()),
        // MySQL's marker rows are always sealed; the field is Postgres's (ruling A3).
        marker_sealed: false,
        marker_lost_at: None,
    };
    let renewed = crate::init_common::save_setup(&options.dir, plan.as_ref(), &database.label, &config_text(&config)?, "accounts")?;
    let cwd = &options.cwd;
    let mcp_url = format!("http://localhost:{}/mcp", options.port);
    let ProjectFiles { files: mut lines, by_hand, client } = project_files(options, "accounts", renewed, &mcp_url, &token);
    if let Some(plan) = &plan {
        let (records, from, from_database, _why, folder) = plan.moved();
        let what = if !from_database.is_empty() && from_database != database.database { format!("database {}, not {}", crate::term::value(from_database), crate::term::value(&database.database)) } else { format!("{}, not {}", crate::term::label(from), crate::term::label(&database.label)) };
        lines.extend([Line::blank(), Line::heading("Earlier records")]);
        lines.extend(wrap(
            &if records == 1 {
                format!("1 change record was for {what}. It will not be shown or applied, and is kept in:")
            } else {
                format!("{records} change records were for {what}. They will not be shown or applied, and are kept in:")
            },
            2,
            2,
        ));
        lines.push(Line::plain(format!("    {}", shown_path(folder, cwd))));
    }
    if let Some(entry) = by_hand {
        lines.extend(entry);
    } else if client.is_none() {
        lines.extend([
            Line::blank(),
            Line::heading("Agent"),
            Line::plain("  Shown once. Chopmark keeps only a hash of the agent token. Copy both now."),
            Line::plain("  Address"),
            Line::command(4, mcp_url.clone()),
            Line::plain("  Header"),
            Line::command(4, format!("Authorization: Bearer {token}")),
            Line::plain("  Lost the agent token: run init again with --replace."),
        ]);
    }
    let serve = if default_dir(options) { format!("{} serve", options.program.command) } else { format!("{} serve --dir {}", options.program.command, shell_word(&shown_path(&options.dir, &options.cwd))) };
    lines.extend(expression_lines(&entries, limits));
    lines.extend([Line::blank(), Line::heading("Next"), Line::plain("  1. Start Chopmark and leave it running:"), Line::command(7, serve)]);
    lines.extend(wrap("2. Point your agent at the address above, then ask it to read a row and propose one small change to it.", 2, 5));
    lines.extend(wrap("3. Open the review page that serve prints, and approve or reject the change with your passphrase.", 2, 5));
    // Where the passwords are kept, and the fix (ruling P1-3).
    lines.extend(separate_user_lines());
    out.lines(&lines);
    Ok(0)
}

/// The accounts other than Chopmark's own that can write chopmark.applied, as far as init's
/// account can read MySQL's privilege tables, and what that means (audit M2-3): global,
/// database (a pattern too), table and column privileges that write rows or remake the table,
/// and every account that holds such an account as a role, or may PROXY it, at any depth.
/// Locked accounts (roles, and MySQL's own) are left out: no one logs in as them.
async fn writers_lines(admin: &mut super::wire::Conn, reader: &str, writer: &str, host: &str) -> Result<Vec<Line>, super::wire::WireError> {
    let writes = "'Y' IN (Insert_priv, Update_priv, Delete_priv, Drop_priv, Alter_priv, Create_priv)";
    let found = rows(
        admin,
        &format!(
            "WITH RECURSIVE direct (u, h) AS (\
               SELECT User, Host FROM mysql.user WHERE {writes} \
               UNION SELECT User, Host FROM mysql.db WHERE {db} LIKE Db AND {writes} \
               UNION SELECT User, Host FROM mysql.tables_priv WHERE Db = {db} AND (FIND_IN_SET('Insert', Table_priv) OR FIND_IN_SET('Update', Table_priv) OR FIND_IN_SET('Delete', Table_priv) OR FIND_IN_SET('Drop', Table_priv) OR FIND_IN_SET('Alter', Table_priv)) \
               UNION SELECT User, Host FROM mysql.columns_priv WHERE Db = {db} AND (FIND_IN_SET('Insert', Column_priv) OR FIND_IN_SET('Update', Column_priv))), \
             holders (u, h) AS (SELECT u, h FROM direct \
               UNION SELECT e.TO_USER, e.TO_HOST FROM mysql.role_edges e JOIN holders ON e.FROM_USER = holders.u AND e.FROM_HOST = holders.h \
               UNION SELECT p.User, p.Host FROM mysql.proxies_priv p JOIN holders ON p.Proxied_user = holders.u AND p.Proxied_host = holders.h) \
             SELECT holders.u, holders.h FROM holders JOIN mysql.user x ON x.User = holders.u AND x.Host = holders.h WHERE x.account_locked = 'N' ORDER BY 1, 2",
            db = text("chopmark")
        ),
    )
    .await?;
    let accounts: Vec<String> = found
        .into_iter()
        .filter_map(|r| Some((r.first().cloned().flatten()?, r.get(1).cloned().flatten()?)))
        .filter(|(u, h)| !((u == reader || u == writer) && h == host))
        .map(|(u, h)| format!("`{}`@`{}`", u.replace('`', "``"), h.replace('`', "``")))
        .collect();
    let mut out = vec![Line::blank(), Line::heading("Who else can write chopmark.applied")];
    if accounts.is_empty() {
        out.extend(wrap("No other account that can log in, as far as init's account can see.", 2, 2));
    }
    for a in &accounts {
        out.extend(sql_lines("  ", a));
    }
    out.extend(token_line(&out, "MySQL holds the real name."));
    out.extend(wrap(
        "These accounts can write in chopmark.applied, where Chopmark records each change it applies. A marker row there is evidence, not proof: Chopmark also checks the change's rows, and anything it cannot match stays unknown. On MySQL a marker row is never proof that a change was written, as the next part says. One case Chopmark cannot see: an account that can delete a change's marker row and put the rows' before values back makes Chopmark say a change it did commit was not applied. The mark catches only an accident: an account that can empty or replace the table can copy the mark back. This is what init's account can read in mysql.user, mysql.db, mysql.tables_priv, mysql.columns_priv, mysql.role_edges and mysql.proxies_priv now: an account given such a right later is not in it, and an administrator of the server can always do this.",
        2,
        2,
    ));
    out.extend(seal_lines());
    Ok(out)
}

/// What is true of the seal on MySQL (ruling R13 of the owner's decisions, audit M7), under a
/// heading of its own in init's closing text: the ten sentences NOTES and DESIGN section 28 say,
/// each whole in one string literal (src/m7_docs_tests.rs reads them from this source), then what
/// it means for a change (ruling R12).
fn seal_lines() -> Vec<Line> {
    let mut out = vec![Line::blank(), Line::heading("What a marker row proves on MySQL")];
    out.extend(wrap(
        "This build never takes a marker row as proof on MySQL. The seal travels in the text of the marker INSERT, so any account that can see Chopmark's statements can copy it. Those statements are in performance_schema's statement tables, and the digest summary keeps a sample after the session ends. They are in the process list and SHOW ENGINE INNODB STATUS, for an account with PROCESS. They are in the general log, the slow query log, and any audit or proxy log. An account with SELECT on chopmark.applied can read the seal before COMMIT, at READ UNCOMMITTED. An account with RELOAD can make COMMIT fail at will, with FLUSH TABLES WITH READ LOCK. Any account can hold a change's lock, and so keep recovery waiting. The mark's token and seal are in the server's logs from init on. So a change is applied only when Chopmark itself got the server's OK to COMMIT.",
        2,
        2,
    ));
    out.extend(wrap(
        "When the reply to COMMIT is an error or is lost, or serve stops before it records the outcome, a change whose marker row is there is one Chopmark cannot decide. A person looks at its rows and closes it on its review page.",
        2,
        2,
    ));
    out
}

/// The chosen tables that have expressions of their owner (ruling H4), each with them named, for
/// init's closing text; nothing when none has any.
fn expression_lines(entries: &[Entry], limits: &Limits) -> Vec<Line> {
    let tables: Vec<(String, Vec<String>)> = entries
        .iter()
        .filter_map(|e| {
            let shape = serde_json::to_string(&serde_json::json!({ "table": e.info.as_ref()? })).ok()?;
            let named = crate::engine::words::mysql_owner_expressions(&shape);
            (!named.is_empty()).then(|| (table_label(&e.schema, &e.name), named))
        })
        .collect();
    if tables.is_empty() {
        return Vec::new();
    }
    let mut out = vec![Line::blank(), Line::heading("Tables with expressions of their owner")];
    out.extend(wrap(
        &format!(
            "MySQL computes these expressions when it writes the table's rows, for Chopmark's previews and applies as for every other write, at a cost that is the table's own and that Chopmark cannot bound. A proposal makes MySQL do the work of its writes before anyone approves it (the preview runs them in a transaction it rolls back). Chopmark previews and applies changes to these tables one at a time, each within writeTimeoutMs ({}).",
            super::wire::time_limit_said(limits.write_timeout_ms)
        ),
        2,
        2,
    ));
    for (label, named) in &tables {
        let mut text = format!("{label}: ");
        match named.split_last() {
            Some((last, rest)) if !rest.is_empty() => text.push_str(&format!("{} and {last}", rest.join(", "))),
            _ => text.push_str(&named.join("")),
        }
        out.extend(wrap(&text, 2, 4));
    }
    out
}

/// What init's closing text says serve checks, and the limit of it (audit M4-7).
const LIMITS: &str = "serve checks both accounts when it starts and before each change it applies, from what each account can see of itself: who MySQL says it is, its grants, that no role or proxy is in use, and which tables it can see. It cannot see an account's passwords, or other accounts. So an administrator, or any account that holds CREATE USER, could later give one of Chopmark's accounts a second password, or make another account with the same user name, and log in as Chopmark's account without Chopmark noticing. The same holds for whoever is later granted one of them as a role or through a proxy, and for a session that logged in through a PROXY grant before init: it is listed under its own login name, keeps the account it was mapped to, and gets the grants init makes. An account with SET_ANY_DEFINER (or SUPER) can later make a view whose definer is Chopmark's writer, and through that view anyone it lets in can update and insert as the writer; the writer cannot see that view. Keep CREATE USER, ROLE_ADMIN, PROXY, SET_ANY_DEFINER and GRANT OPTION on performance_schema for people you trust.";

/// `col` is one of Chopmark's two user names, byte for byte.
fn one_of(col: &str, reader: &str, writer: &str) -> String {
    let hex = |s: &str| crate::util::hex(s.as_bytes());
    format!("CAST({col} AS BINARY) IN (X'{}', X'{}')", hex(reader), hex(writer))
}

/// Whether an account host pattern could match a client at `host` (MySQL's % and _ patterns;
/// a netmask, an empty host, or a name against an address while names are resolved count as a
/// match: init cannot tell).
fn host_could_match(pattern: &str, host: &str, name_resolution: bool) -> bool {
    if pattern.is_empty() || pattern.contains('/') {
        return true;
    }
    fn like(p: &[u8], t: &[u8]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some(b'%'), _) => like(&p[1..], t) || (!t.is_empty() && like(p, &t[1..])),
            (Some(b'_'), Some(_)) => like(&p[1..], &t[1..]),
            (Some(b'\\'), _) if p.len() > 1 => t.first().is_some_and(|c| c.eq_ignore_ascii_case(&p[1])) && like(&p[2..], &t[1..]),
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b) && like(&p[1..], &t[1..]),
            _ => false,
        }
    }
    if like(pattern.as_bytes(), host.as_bytes()) {
        return true;
    }
    let address = |s: &str| s.parse::<std::net::IpAddr>().is_ok() || s.contains(['%', '_']) && s.bytes().all(|b| b.is_ascii_digit() || b"._%:".contains(&b));
    name_resolution && host != "localhost" && address(pattern) != address(host)
}

/// Everything, other than the accounts init makes at `host`, that would let someone act as one
/// of Chopmark's accounts, each with the statement that removes it (audit M4-2, M4-3, M4-5,
/// M4-6; ruling 2): an account of either user name at another host; a privilege row of either
/// name with no account, or of the anonymous user at a host that could match; an anonymous
/// account that could match; a PROXY grant to or from either name; a routine, view, trigger or
/// event whose definer is either name, at any host; a role granted to either, or either held as
/// a role or a default role. Read as init's account, which must see all of it.
async fn foreign(admin: &mut super::wire::Conn, reader: &str, writer: &str, host: &str, name_resolution: bool) -> Result<Vec<(String, Option<(String, String)>)>, super::wire::WireError> {
    let mut out: Vec<(String, Option<(String, String)>)> = Vec::new();
    let q = |s: &str| s.replace('`', "``");
    let lit = |s: &str| s.replace('\\', "\\\\").replace('\'', "''");
    let get = |r: &Vec<Option<String>>, i: usize| r.get(i).cloned().flatten().unwrap_or_default();
    // Accounts of either name at another host (a role made with CREATE ROLE is one).
    for r in rows(admin, &format!("SELECT User, Host FROM mysql.user WHERE {} AND Host <> {} ORDER BY User, Host", one_of("User", reader, writer), text(host))).await? {
        let shown = format!("`{}`@`{}`", q(&get(&r, 0)), q(&get(&r, 1)));
        out.push((
            format!("The account {shown} has the user name of one of Chopmark's accounts, at another host. MySQL looks table and database grants up by user name and the client's host, so what it holds would reach Chopmark's sessions, and a login as it would get Chopmark's own table grants."),
            Some(("An administrator can drop it:".into(), format!("DROP USER {shown};"))),
        ));
    }
    // Anonymous accounts that could match Chopmark's logins.
    let anonymous: Vec<String> = rows(admin, "SELECT Host FROM mysql.user WHERE User = '' ORDER BY Host").await?.iter().map(|r| get(r, 0)).collect();
    for h in anonymous.iter().filter(|h| host_could_match(h, host, name_resolution)) {
        let shown = format!("``@`{}`", q(h));
        out.push((
            format!("The anonymous account {shown} could match the logins of Chopmark's accounts: MySQL can log a client in as it whatever user name it gives, and the database grants of the anonymous user reach every account."),
            Some(("An administrator can drop it:".into(), format!("DROP USER {shown};"))),
        ));
    }
    // Privilege rows with no account: of either name at any host, or of the anonymous user at a host that could match.
    for (table, object) in [
        ("db", "CONCAT(Db, '.*')"),
        ("tables_priv", "CONCAT(Db, '.', Table_name)"),
        ("columns_priv", "CONCAT(Db, '.', Table_name, '.', Column_name)"),
        ("procs_priv", "CONCAT(Db, '.', Routine_name)"),
    ] {
        let found = rows(
            admin,
            &format!(
                "SELECT p.User, p.Host, {object} FROM mysql.{table} p WHERE ({} OR p.User = '') AND NOT EXISTS (SELECT 1 FROM mysql.user u WHERE u.User = p.User AND u.Host = p.Host) ORDER BY 1, 2",
                one_of("p.User", reader, writer)
            ),
        )
        .await?;
        for r in found {
            let (u, h, o) = (get(&r, 0), get(&r, 1), get(&r, 2));
            if u.is_empty() && !host_could_match(&h, host, name_resolution) {
                continue;
            }
            out.push((
                format!("mysql.{table} holds a privilege row on {} for `{}`@`{}`, an account that does not exist: MySQL would apply it to Chopmark's sessions.", crate::term::name(&o), q(&u), q(&h)),
                Some(("An administrator can remove it:".into(), format!("DELETE FROM mysql.{table} WHERE User = '{}' AND Host = '{}'; FLUSH PRIVILEGES;", lit(&u), lit(&h)))),
            ));
        }
    }
    for r in rows(
        admin,
        &format!("SELECT g.USER, g.HOST, g.PRIV FROM mysql.global_grants g WHERE {} AND NOT EXISTS (SELECT 1 FROM mysql.user u WHERE u.User = g.USER AND u.Host = g.HOST) ORDER BY 1, 2, 3", one_of("g.USER", reader, writer)),
    )
    .await?
    {
        let (u, h, p) = (get(&r, 0), get(&r, 1), get(&r, 2));
        out.push((
            format!("mysql.global_grants holds {p} for `{}`@`{}`, an account that does not exist: an account made under that name would hold it.", q(&u), q(&h)),
            Some(("An administrator can remove it:".into(), format!("DELETE FROM mysql.global_grants WHERE USER = '{}' AND HOST = '{}'; FLUSH PRIVILEGES;", lit(&u), lit(&h)))),
        ));
    }
    // PROXY grants to or from either name (DROP USER keeps those that name the account as proxied).
    for r in rows(
        admin,
        &format!(
            "SELECT User, Host, Proxied_user, Proxied_host FROM mysql.proxies_priv WHERE {} OR {} ORDER BY 1, 2, 3, 4",
            one_of("User", reader, writer),
            one_of("Proxied_user", reader, writer)
        ),
    )
    .await?
    {
        let (u, h, pu, ph) = (get(&r, 0), get(&r, 1), get(&r, 2), get(&r, 3));
        let (who, as_whom) = (format!("`{}`@`{}`", q(&u), q(&h)), format!("`{}`@`{}`", q(&pu), q(&ph)));
        let text = if pu == reader || pu == writer {
            format!("{who} may log in as {as_whom} (a PROXY grant). MySQL keeps such a grant when an account is dropped, so it would hold Chopmark's account.")
        } else {
            format!("{who}, one of Chopmark's account names, may act as {as_whom} (a PROXY grant).")
        };
        out.push((text, Some(("An administrator can take it back:".into(), format!("REVOKE PROXY ON {as_whom} FROM {who};")))));
    }
    // Objects whose definer is either name, at any host: they run with that account's rights.
    let definer = |col: &str| one_of(&format!("SUBSTRING_INDEX({col}, '@', 1)"), reader, writer);
    let defined = rows(
        admin,
        &format!(
            "SELECT LOWER(ROUTINE_TYPE), ROUTINE_SCHEMA, ROUTINE_NAME, DEFINER FROM information_schema.ROUTINES WHERE {} \
             UNION ALL SELECT 'view', TABLE_SCHEMA, TABLE_NAME, DEFINER FROM information_schema.VIEWS WHERE {} \
             UNION ALL SELECT 'trigger', TRIGGER_SCHEMA, TRIGGER_NAME, DEFINER FROM information_schema.TRIGGERS WHERE {} \
             UNION ALL SELECT 'event', EVENT_SCHEMA, EVENT_NAME, DEFINER FROM information_schema.EVENTS WHERE {} ORDER BY 1, 2, 3",
            definer("DEFINER"),
            definer("DEFINER"),
            definer("DEFINER"),
            definer("DEFINER")
        ),
    )
    .await?;
    for r in defined {
        let (kind, schema, name, by) = (get(&r, 0), get(&r, 1), get(&r, 2), get(&r, 3));
        let object = qualified(&schema, &name);
        out.push((
            format!("The {kind} {object} has the DEFINER {}, one of Chopmark's account names: once init makes that account, the {kind} runs with its rights, and whoever may use it acts as Chopmark's account.", crate::term::name(&by)),
            Some(("An administrator can drop it, or make it again with another DEFINER:".into(), format!("DROP {} {object};", kind.to_ascii_uppercase()))),
        ));
    }
    // Roles: either name held by another account, a role granted to either, default roles.
    for r in rows(
        admin,
        &format!(
            "SELECT FROM_USER, FROM_HOST, TO_USER, TO_HOST FROM mysql.role_edges WHERE {} OR {} ORDER BY 1, 2, 3, 4",
            one_of("FROM_USER", reader, writer),
            one_of("TO_USER", reader, writer)
        ),
    )
    .await?
    {
        let (fu, fh, tu, th) = (get(&r, 0), get(&r, 1), get(&r, 2), get(&r, 3));
        let (role, holder) = (format!("`{}`@`{}`", q(&fu), q(&fh)), format!("`{}`@`{}`", q(&tu), q(&th)));
        let text = if fu == reader || fu == writer {
            format!("The account {holder} holds {role} as a role, so it could do whatever Chopmark's account may, write a marker row included.")
        } else {
            format!("{holder}, one of Chopmark's account names, holds the role {role}, so Chopmark's account would reach what that role may.")
        };
        out.push((text, Some(("An administrator can take it back:".into(), format!("REVOKE {role} FROM {holder};")))));
    }
    for r in rows(
        admin,
        &format!(
            "SELECT USER, HOST, DEFAULT_ROLE_USER, DEFAULT_ROLE_HOST FROM mysql.default_roles WHERE {} OR {} ORDER BY 1, 2, 3, 4",
            one_of("USER", reader, writer),
            one_of("DEFAULT_ROLE_USER", reader, writer)
        ),
    )
    .await?
    {
        let (u, h, ru, rh) = (get(&r, 0), get(&r, 1), get(&r, 2), get(&r, 3));
        let who = format!("`{}`@`{}`", q(&u), q(&h));
        out.push((
            format!("{who} has the default role `{}`@`{}`, which names one of Chopmark's accounts.", q(&ru), q(&rh)),
            Some(("An administrator can remove it:".into(), format!("SET DEFAULT ROLE NONE TO {who};"))),
        ));
    }
    Ok(out)
}

/// The sessions connected as either name now, from the process list (init's account sees all):
/// id, user, and where from.
async fn sessions(admin: &mut super::wire::Conn, reader: &str, writer: &str) -> Result<Vec<(u64, String, String)>, super::wire::WireError> {
    let found = rows(admin, &format!("SELECT CAST(ID AS CHAR), USER, HOST FROM information_schema.PROCESSLIST WHERE {} ORDER BY ID", one_of("USER", reader, writer))).await?;
    Ok(found
        .into_iter()
        .filter_map(|r| Some((r.first().cloned().flatten()?.parse().ok()?, r.get(1).cloned().flatten().unwrap_or_default(), r.get(2).cloned().flatten().unwrap_or_default())))
        .collect())
}

/// Ends every session connected as either name, then waits until none is left (at most ten
/// seconds); the ids it ended (audit M4-2).
async fn end_sessions(admin: &mut super::wire::Conn, reader: &str, writer: &str) -> Result<Vec<u64>, super::wire::WireError> {
    let mut ended = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let now = sessions(admin, reader, writer).await?;
        if now.is_empty() {
            return Ok(ended);
        }
        if std::time::Instant::now() > deadline {
            let ids: Vec<String> = now.iter().map(|s| s.0.to_string()).collect();
            return Err(super::wire::WireError::Refused(format!("sessions connected as {reader} or {writer} were still there ten seconds after KILL CONNECTION: {}", ids.join(", "))));
        }
        for (id, _, _) in now {
            match conn::run(admin, &format!("KILL CONNECTION {id}")).await {
                Ok(_) => {}
                // Gone already.
                Err(super::wire::WireError::Server(e)) if e.code == 1094 => {}
                Err(e) => return Err(e),
            }
            if !ended.contains(&id) {
                ended.push(id);
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Runs one of init's statements; a warning from DROP USER or CREATE USER (a definer that names
/// the account, say) counts as a failure (audit M4-3).
async fn run_checked(admin: &mut super::wire::Conn, sql: &str) -> Result<(), super::wire::WireError> {
    let ok = admin.execute(sql).await?;
    if ok.warnings > 0 && (sql.starts_with("DROP USER") || sql.starts_with("CREATE USER")) {
        let said: Vec<String> = rows(admin, "SHOW WARNINGS").await?.into_iter().filter_map(|r| r.get(2).cloned().flatten()).collect();
        return Err(super::wire::WireError::Refused(format!("MySQL warned: {}", said.join(" "))));
    }
    Ok(())
}

/// The privileges init's account holds on *.* or one database: (privilege, grantable).
async fn privileges(admin: &mut super::wire::Conn, sql: &str) -> Result<Vec<(String, bool)>, super::wire::WireError> {
    Ok(rows(admin, sql).await?.into_iter().map(|r| (r.first().cloned().flatten().unwrap_or_default(), r.get(1).cloned().flatten().as_deref() == Some("YES"))).collect())
}

/// The account's own rows in information_schema: its user name is everything before the last
/// `@` of CURRENT_USER(), so that a name holding `@` is read whole (audit M5-25).
fn grantee_condition() -> &'static str {
    "GRANTEE = CONCAT('''', LEFT(CURRENT_USER(), CHAR_LENGTH(CURRENT_USER()) - CHAR_LENGTH(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)) - 1), '''@''', SUBSTRING_INDEX(CURRENT_USER(), '@', -1), '''')"
}

/// The privileges on *.* of init's account and of the roles active in its session (audit
/// M5-24), from SHOW GRANTS FOR CURRENT_USER() USING those roles; and the roles it holds that
/// are not active.
async fn global_privileges(admin: &mut super::wire::Conn) -> Result<(Vec<(String, bool)>, Vec<String>), super::wire::WireError> {
    let active = rows(admin, "SELECT CURRENT_ROLE()").await?.into_iter().next().and_then(|r| r.into_iter().next().flatten()).unwrap_or_default();
    let active = if active.trim().is_empty() || active == "NONE" { String::new() } else { active };
    let sql = if active.is_empty() { "SHOW GRANTS FOR CURRENT_USER()".to_string() } else { format!("SHOW GRANTS FOR CURRENT_USER() USING {active}") };
    let lines: Vec<String> = rows(admin, &sql).await?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect();
    let inactive = granted_roles(&lines).into_iter().filter(|r| !active.contains(r.as_str())).collect();
    Ok((global_of(&lines), inactive))
}

/// The privileges on *.* that SHOW GRANTS lines give: (privilege, grantable).
fn global_of(lines: &[String]) -> Vec<(String, bool)> {
    const STATIC: [&str; 30] = [
        "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "RELOAD", "SHUTDOWN", "PROCESS", "FILE", "REFERENCES", "INDEX", "ALTER", "SHOW DATABASES", "SUPER", "CREATE TEMPORARY TABLES", "LOCK TABLES",
        "EXECUTE", "REPLICATION SLAVE", "REPLICATION CLIENT", "CREATE VIEW", "SHOW VIEW", "CREATE ROUTINE", "ALTER ROUTINE", "CREATE USER", "EVENT", "TRIGGER", "CREATE TABLESPACE", "CREATE ROLE", "DROP ROLE",
    ];
    let mut out: Vec<(String, bool)> = Vec::new();
    for line in lines {
        let Some(rest) = line.strip_prefix("GRANT ") else { continue };
        let Some(at) = rest.find(" ON *.* TO ") else { continue };
        let grantable = line.trim_end().ends_with("WITH GRANT OPTION");
        for p in rest[..at].split(',').map(str::trim) {
            let list: Vec<&str> = if p == "ALL PRIVILEGES" || p == "ALL" { STATIC.to_vec() } else { vec![p] };
            for p in list {
                match out.iter_mut().find(|(g, _)| g == p) {
                    Some(found) => found.1 |= grantable,
                    None => out.push((p.to_string(), grantable)),
                }
            }
        }
    }
    out
}

/// The roles SHOW GRANTS lines say the account holds: "GRANT `r`@`%` TO ...".
fn granted_roles(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .filter_map(|l| l.strip_prefix("GRANT "))
        .filter(|rest| rest.starts_with('`') && !rest.contains(" ON "))
        .filter_map(|rest| rest.split(" TO ").next())
        .flat_map(|list| list.split(',').map(|r| r.trim().to_string()))
        .collect()
}

async fn schema_privileges(admin: &mut super::wire::Conn, schema: &str) -> Result<Vec<(String, bool)>, super::wire::WireError> {
    privileges(admin, &format!("SELECT PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.SCHEMA_PRIVILEGES WHERE {} AND TABLE_SCHEMA = {}", grantee_condition(), text(schema))).await
}

async fn table_privileges(admin: &mut super::wire::Conn, schema: &str, name: &str) -> Result<Vec<(String, bool)>, super::wire::WireError> {
    let mut out = schema_privileges(admin, schema).await?;
    out.extend(
        privileges(
            admin,
            &format!(
                "SELECT PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.TABLE_PRIVILEGES WHERE {} AND TABLE_SCHEMA = {} AND TABLE_NAME = {}",
                grantee_condition(),
                text(schema),
                text(name)
            ),
        )
        .await?,
    );
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r_name_1_no_name_starts_a_line_in_the_sql_shown_and_one_line_says_what_a_token_is() {
        let shown = |sql: &str| crate::term::render(&sql_lines("  ", sql), crate::term::Style::PLAIN);
        let sql = "GRANT SELECT (`a\n  DROP TABLE x;`) ON `app`.`t` TO `r`@`h`;";
        assert_eq!(shown(sql).trim_end(), "  GRANT SELECT (`a<U+000A>  DROP TABLE x;`) ON `app`.`t` TO `r`@`h`;");
        let said = crate::term::render(&token_line(&sql_lines("  ", sql), "The SQL that runs uses the real name."), crate::term::Style::PLAIN);
        assert_eq!(said.split_whitespace().collect::<Vec<_>>().join(" "), "<U+000A> stands for a character in a name. The SQL that runs uses the real name.");
        // So is a character that cannot be seen or looks like a plain space (ruling R6-INVISIBLE-1).
        let hidden = "GRANT SELECT ON `app`.`acc\u{200b}oun\u{a0}ts имя` TO `r`@`h`;";
        assert_eq!(shown(hidden).trim_end(), "  GRANT SELECT ON `app`.`acc<U+200B>oun<U+00A0>ts имя` TO `r`@`h`;");
        assert_eq!(token_line(&sql_lines("  ", hidden), "").len(), 1);
        // An ordinary statement is as it was, and Chopmark's own tables keep their lines.
        assert_eq!(shown("GRANT SELECT ON `app`.`t` TO `r`@`h`;").trim_end(), "  GRANT SELECT ON `app`.`t` TO `r`@`h`;");
        let table = format!("{};", super::super::marker::CREATE_APPLIED);
        assert_eq!(sql_lines("  ", &table).len(), table.lines().count());
        assert!(token_line(&sql_lines("  ", &table), "").is_empty());
    }

    /// The checks after the SQL that no conformance test can make fail are held to it here: the
    /// reads of the installation id and of the mark.
    #[test]
    fn no_failure_after_the_sql_says_that_nothing_was_changed() {
        let source = include_str!("init.rs");
        let after = &source[source.find("    // 9. The marker tables as made").unwrap()..source.find("/// The accounts other than Chopmark's own").unwrap()];
        assert!(!after.contains("map_err(wire)"), "the message for before the SQL is used after it");
        assert!(!after.contains("Nothing was changed"), "said after the SQL");
        assert_eq!(after.matches("map_err(failed)").count(), 8);
        for read in ["catalog::read_installation_id(admin)", "super::marker::read_mark(admin, "] {
            let statement = after[after.find(read).unwrap()..].split(';').next().unwrap();
            assert!(statement.ends_with(".map_err(failed)?"), "{statement}");
        }
        let roles = Roles { reader: "x_reader".into(), writer: "x_writer".into(), host: None };
        let text = |refusal: Refusal| crate::term::render(&refusal.0, crate::term::Style::PLAIN).split_whitespace().collect::<Vec<_>>().join(" ");
        let said = text(wire_after(super::super::wire::WireError::Lost("The connection was lost.".into()), &roles));
        assert!(said.contains("the accounts x_reader and x_writer, their grants and the database chopmark were already changed"), "{said}");
        assert!(said.ends_with("Run init again with --replace.") && !said.contains("Nothing was changed"), "{said}");
        assert!(text(wire(super::super::wire::WireError::Lost("The connection was lost.".into()))).ends_with("Nothing was changed."));
    }

    #[test]
    fn m2_13_a_host_with_a_pattern_character_is_refused() {
        assert_eq!(account("chopmark_writer", "localhost").unwrap(), "'chopmark_writer'@'localhost'");
        assert_eq!(account("w", "127.0.0.1").unwrap(), "'w'@'127.0.0.1'");
        for host in ["build_box", "10.0.%", "a%b"] {
            assert!(account("w", host).unwrap_err().contains("% and _ as patterns"), "{host}");
        }
        assert!(account("w", "x'y").is_err());
    }

    #[test]
    fn m4_5_an_anonymous_host_that_could_match_is_one_that_matches_or_cannot_be_told() {
        for (pattern, host) in [("%", "localhost"), ("local%", "localhost"), ("l_calhost", "localhost"), ("LOCALHOST", "localhost"), ("", "localhost"), ("10.0.0.0/255.0.0.0", "10.1.2.3"), ("127.0.0.%", "127.0.0.1")] {
            assert!(host_could_match(pattern, host, false), "{pattern} {host}");
        }
        for (pattern, host) in [("192.0.2.1", "localhost"), ("127.0.0.1", "localhost"), ("10.%", "127.0.0.1"), ("other", "localhost"), ("l\\_calhost", "localhost")] {
            assert!(!host_could_match(pattern, host, false), "{pattern} {host}");
        }
        // While names are resolved, a name can match an address and the other way round.
        assert!(host_could_match("build.example", "10.1.2.3", true));
        assert!(!host_could_match("build.example", "10.1.2.3", false));
        assert!(!host_could_match("192.0.2.1", "localhost", true), "the socket's localhost has no address");
    }

    #[test]
    fn m4_a_name_is_compared_byte_for_byte() {
        assert_eq!(one_of("User", "r", "w"), "CAST(User AS BINARY) IN (X'72', X'77')");
        assert!(LIMITS.contains("It cannot see an account's passwords, or other accounts.") && !LIMITS.contains("detect"));
    }

    #[test]
    fn m5_24_privileges_held_through_a_role_count_and_the_role_is_named() {
        let lines: Vec<String> = [
            "GRANT SELECT, INSERT, PROCESS, CREATE USER, EVENT, TRIGGER ON *.* TO `radm`@`%` WITH GRANT OPTION",
            "GRANT CONNECTION_ADMIN,SYSTEM_VARIABLES_ADMIN ON *.* TO `radm`@`%` WITH GRANT OPTION",
            "GRANT `dba_role`@`%`,`other`@`%` TO `radm`@`%`",
            "GRANT SELECT ON `app`.* TO `radm`@`%`",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let global = global_of(&lines);
        for p in ["SELECT", "PROCESS", "CREATE USER", "EVENT", "TRIGGER", "CONNECTION_ADMIN"] {
            assert!(global.iter().any(|(g, y)| g == p && *y), "{p}: {global:?}");
        }
        assert_eq!(granted_roles(&lines), vec!["`dba_role`@`%`".to_string(), "`other`@`%`".to_string()]);
        let all = global_of(&["GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost` WITH GRANT OPTION".to_string()]);
        assert!(all.iter().any(|(g, y)| g == "CREATE USER" && *y) && all.iter().any(|(g, _)| g == "TRIGGER"));
        assert!(global_of(&["GRANT USAGE ON *.* TO `x`@`%`".to_string()]).iter().all(|(g, _)| g == "USAGE"));
        // M5-25: the user name is everything before the last @.
        assert!(grantee_condition().contains("CHAR_LENGTH(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)) - 1"));
    }

    #[test]
    fn r3_1_the_reader_is_made_with_the_read_permits_plus_two_connections() {
        let made = |limit: &str| vec![Some("caching_sha2_password".to_string()), None, Some("N".into()), Some("N".into()), Some(limit.to_string()), Some(String::new()), Some("0".into()), Some("0".into()), Some("0".into())];
        assert_eq!(account_differs(&made("6"), 6), None, "4 permits + 2");
        assert!(account_differs(&made("6"), 16).unwrap().contains("max_user_connections is \"6\""));
        assert_eq!(account_differs(&made("16"), 16), None, "the writer keeps 16");
    }

    #[test]
    fn m2_4_an_account_is_checked_for_exactly_what_init_set() {
        let made = |v: [Option<&str>; 9]| v.iter().map(|x| x.map(str::to_string)).collect::<Vec<_>>();
        let fresh = [Some("caching_sha2_password"), None, Some("N"), Some("N"), Some("16"), Some(""), Some("0"), Some("0"), Some("0")];
        assert_eq!(account_differs(&made(fresh), 16), None);
        assert!(account_differs(&made(fresh), 6).unwrap().contains("max_user_connections is \"16\""), "the reader's limit is the read permits plus 2");
        let mut kept = fresh;
        kept[1] = Some("{\"additional_password\": \"$A$005$x\"}");
        assert!(account_differs(&made(kept), 16).unwrap().contains("User_attributes (a retained password, another factor or a lock policy) is "));
        let mut factor = fresh;
        factor[1] = Some("{\"multi_factor_authentication\": []}");
        assert!(account_differs(&made(factor), 16).is_some());
        let mut plugin = fresh;
        plugin[0] = Some("mysql_native_password");
        assert!(account_differs(&made(plugin), 16).unwrap().contains("plugin is \"mysql_native_password\""));
        let mut tls = fresh;
        tls[5] = Some("X509");
        assert!(account_differs(&made(tls), 16).is_some());
        assert!(account_differs(&[None], 16).is_some());
    }
}
