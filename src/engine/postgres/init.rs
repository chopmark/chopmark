// chopmark init for Postgres (design sections 4, 8 and 9; interface section 1). The parts
// every engine shares are in src/init_common.rs (plan step R7).
//
// Order: connect; build the roles' connection strings and read them back, so
// that one Chopmark would refuse stops init before anything is changed (design
// section 19, item 2); check that the connecting user can create what is needed
// (before anything else is asked); choose tables; compatibility report; print
// the role and schema SQL and run it only after the developer types "apply";
// check, inside that same transaction, what the roles can actually reach, and
// roll back on anything Chopmark did not grant; set the approval passphrase;
// check that both roles can log in; then, as the last steps, write Chopmark's
// configuration and data directory, moving aside the records of another
// database (replace.rs, design section 17, finding 2); optionally write the MCP
// client configuration (and keep it out of git); print the exact next commands.

use crate::catalog::{
    Compatibility, TableInfo, TableSettings, compatibility, list_tables, read_identity, read_installation_id, read_table, table_label,
};
use crate::config::{Config, Limits, Roles, config_path, process_env, save_config};
use crate::passphrase::{MIN_PASSPHRASE_LENGTH, hash_passphrase, long_enough};
use crate::pg::{Conn, ConnInfo, Login, PgError, role_url};
use crate::privileges::{problem_parts, public_lines};
use crate::prompt::Io;
use crate::sql::{Ident, quote_literal, quote_own_name, quote_unseen, quote_visible};
use crate::init_common::*;
use crate::term::{Line, Printer, Refusal, and_list, label, value, wrap};
use crate::util::{now_iso, random_token, sha256_hex, shell_word};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

/// The two statements after which init checks the marker schema and tables again. The lock
/// keeps a trigger, a rule, statistics, a column's change or a new owner out until the
/// transaction ends.
const CREATE_SCHEMA: &str = "CREATE SCHEMA IF NOT EXISTS chopmark";
const LOCK_MARKERS: &str = "LOCK TABLE chopmark.applied, chopmark.installation IN SHARE ROW EXCLUSIVE MODE";

struct Statement {
    show: String,
    run: String,
}

/// One table as init reports it: its settings, what the catalogs say of it, and
/// what it supports.
type Entry = (TableSettings, Option<TableInfo>, Compatibility);

/// What init says on standard error when a role it made cannot log in (design section
/// 23.16, S8): why, what is already done, and how to fix it, ending with the command to
/// run next.
fn login_failure(role: &str, error: &str, roles: &Roles, info: &ConnInfo, options: &InitOptions, tables: &[TableSettings]) -> Vec<Line> {
    let both = format!("{},{}", roles.reader, roles.writer);
    // In double quotes where it needs them, which is how pg_hba.conf reads such a name too.
    let db = crate::term::name(&info.database);
    let hba: Vec<String> = if info.host.starts_with('/') {
        vec![format!("local  {db}  {both}  scram-sha-256")]
    } else if ["localhost", "127.0.0.1", "::1"].contains(&info.host.as_str()) {
        // The address column aligned, so the two lines read as one table.
        vec![format!("host  {db}  {both}  127.0.0.1/32  scram-sha-256"), format!("host  {db}  {both}  ::1/128       scram-sha-256")]
    } else {
        vec![format!("hostssl  {db}  {both}  <this machine's address>/32  scram-sha-256")]
    };
    let dir = shown_path(&options.dir, &options.cwd);
    // The fix follows as To fix, so the detail does not say it again (design section 25).
    let error = match error.find("Set the method for ") {
        Some(at) => {
            let rest = &error[at..];
            let after = rest.find("pg_hba.conf.").map(|end| &rest[end + "pg_hba.conf.".len()..]).unwrap_or("");
            format!("{}{}", error[..at].trim_end(), after)
        }
        None => error.to_string(),
    };
    let mut out = crate::term::error(&format!("The role {role} cannot log in."), &error);
    out.extend([Line::blank(), Line::heading("Already done")]);
    out.extend(wrap(
        &format!(
            "The roles {} and {} with their grants, and the tables chopmark.applied and chopmark.installation, in database {db}.",
            roles.reader, roles.writer
        ),
        2,
        2,
    ));
    out.extend(wrap(
        &if options.replace {
            format!("The data directory {dir} was left as it was.")
        } else {
            format!("Nothing was written to {dir}: no agent token or configuration yet.")
        },
        2,
        2,
    ));
    out.extend(crate::term::fix(&[
        ("In pg_hba.conf, above any line that would match these roles first:".into(), hba),
        ("Reload the server's configuration, as a superuser:".into(), vec!["SELECT pg_reload_conf();".into()]),
        ("Run init again. It gives the roles new passwords:".into(), vec![next_init_command(options, tables)]),
    ]));
    out
}

fn split_name(value: &str, flag: &str) -> Result<Vec<String>, String> {
    let pieces: Vec<String> = value.split('.').map(str::to_string).collect();
    if pieces.len() != 2 || pieces.iter().any(|p| p.is_empty()) {
        return Err(format!("{flag} expects schema.table, got {}.", crate::preview::json_string(value)));
    }
    Ok(pieces)
}

fn t(cell: &Option<String>) -> bool {
    cell.as_deref() == Some("t")
}

async fn one_row(conn: &mut Conn, sql: &str, params: &[Option<&str>]) -> Result<Vec<Option<String>>, String> {
    let result = conn.query(sql, params).await.map_err(|e| e.to_string())?;
    result.rows.into_iter().next().ok_or_else(|| "A catalog query returned no row.".to_string())
}

/// The oldest major version of Postgres Chopmark sets up (ruling P3-A1). Postgres 13 lacks
/// catalog columns that Chopmark's reads of a table ask for (pg_statistic_ext.stxexprs,
/// pg_range.rngmultitypid), so init could never finish there.
pub(crate) const MIN_MAJOR: u32 = 14;

/// The refusal of a server older than MIN_MAJOR: the version found, as the server gives it
/// without the packager's note ("13.22 (Homebrew)" is 13.22), what is needed, and that nothing
/// was changed. None for a version new enough, or one not known (major 0).
fn too_old(version: &str, major: u32) -> Option<Refusal> {
    if major == 0 || major >= MIN_MAJOR {
        return None;
    }
    // Ruling F6 of round P3: the version as every sentence shows it, so that it names the major
    // version compared (a character that is not printable ASCII is a token).
    let found = Some(crate::pg::shown_version(version)).filter(|v| !v.is_empty()).unwrap_or_else(|| major.to_string());
    Some(Refusal(crate::term::error(&format!("Postgres {found} is too old: Chopmark needs Postgres {MIN_MAJOR} or later."), "Nothing was changed.")))
}

/// The role init connects as, as far as changing a role that exists already goes.
#[derive(Clone, Copy, Debug)]
struct Changer {
    superuser: bool,
    createrole: bool,
}

/// One of Chopmark's two roles that exists already: what decides who may change it.
#[derive(Clone, Copy, Debug)]
struct ExistingRole {
    superuser: bool,
    replication: bool,
    /// Whether the operator holds ADMIN OPTION on it (asked only of Postgres 16 and later).
    admin_option: bool,
}

/// Why the operator `me` may not change the existing role `role`, by the rule the server will
/// apply (ruling P3-2), or None when it may. A superuser may change any role. From Postgres 16
/// on (`admin_rule`), another role needs ADMIN OPTION on it. Before 16, a role with CREATEROLE
/// may change any role that is neither a superuser nor a replication role, with no membership
/// at all; the sentence gives that reason, never ADMIN OPTION (ruling P3-A4).
fn cannot_change(role: &str, me: &str, admin_rule: bool, changer: Changer, found: ExistingRole) -> Option<String> {
    if changer.superuser {
        return None;
    }
    if admin_rule {
        return (!found.admin_option).then(|| format!("The role {role} already exists and {me} cannot change it (no ADMIN OPTION)."));
    }
    let why = if found.superuser {
        "it is a superuser, and only a superuser may change one".to_string()
    } else if found.replication {
        "it is a replication role, and only a superuser may change one".to_string()
    } else if !changer.createrole {
        format!("that needs CREATEROLE, which {me} does not have")
    } else {
        return None;
    };
    Some(format!("The role {role} already exists and {me} cannot change it: {why}."))
}

/// Ruling C4 of round P3: on Postgres 14 and 15, the other roles that can change Chopmark's roles
/// (`names`, as shown), with what they can do; nothing when there is none.
fn role_changers(major: u32, roles: &Roles, names: &[String]) -> Vec<Line> {
    if names.is_empty() {
        return Vec::new();
    }
    let mut out = wrap(
        &format!(
            "On Postgres {major}, these other roles can change {} and {} too: set their passwords, give them settings, or make another role a member of them. Each is a superuser, holds CREATEROLE, or can become a role that does:",
            roles.reader, roles.writer
        ),
        2,
        2,
    );
    out.extend(wrap(&names.join(", "), 4, 4));
    out
}

/// Ruling C10 of round P3: on Postgres 14 and 15 the role running init (`me`) is a member of the
/// roles `of` (release 0.3.0's workaround gave it ADMIN OPTION on them by hand). Said once, with the
/// statement that ends each membership; nothing when it is a member of neither.
fn operator_membership_lines(me: &str, of: &[String], major: u32) -> Vec<Line> {
    if of.is_empty() {
        return Vec::new();
    }
    let shown_me = crate::sql::shown_name_unseen(me);
    let shown: Vec<String> = of.iter().map(|r| crate::sql::shown_name_unseen(r)).collect();
    let mut out = wrap(
        &format!(
            "! {shown_me} is a member of {}. On Postgres {major} a member can act as the role (SET ROLE), and so can every role that can become {shown_me}. Chopmark does not need this, and init did not make it. {shown_me} can end it with:",
            and_list(&shown)
        ),
        0,
        2,
    );
    // Ruling F5 of round P3: a character that does not show is Unicode-escaped in the statement.
    for role in of {
        out.push(Line::command(
            4,
            format!("REVOKE {} FROM {};", crate::sql::quote_unseen(&Ident::from_catalog(role.clone())), crate::sql::quote_unseen(&Ident::from_catalog(me.to_string()))),
        ));
    }
    out
}

/// Rulings G1 and G5 of round P3 (replacing F4): the way under "To fix" when the schema "chopmark"
/// exists and the role running init (`me`, as shown) may not use it. Only two things work: init run
/// as the schema's owner (`owner`, as it is), which needs CREATEROLE and CREATE on the database (init
/// sends CREATE SCHEMA IF NOT EXISTS), or that owner dropping the schema. Granting USAGE does not:
/// init must own the schema. `rest`: other problems remain for `me` once the schema is gone. A
/// schema owned by pg_database_owner cannot be taken over by any role running init. Ruling K3 of
/// round P3: the owner must be able to log in (a superuser needs neither privilege), and the drop
/// is given as a statement, `DROP_CHOPMARK_SCHEMA`, printed below the paragraph.
fn schema_way(owner: &str, me: &str, rest: bool) -> String {
    let then = if rest { format!("; {me} must then fix the rest above too.") } else { ", and run init again.".to_string() };
    if owner == "pg_database_owner" {
        return format!(
            "The schema \"chopmark\" belongs to pg_database_owner, that is to whoever owns the database, and init runs only on a schema \"chopmark\" its own role owns. Have the database's owner drop the schema with the statement below, which removes everything in it, a Chopmark installation made there included{then}"
        );
    }
    let shown = crate::sql::shown_name_unseen(owner);
    format!(
        "Run init connected as {shown}, who owns the schema \"chopmark\": that role must be able to log in, and needs CREATEROLE and CREATE on the database (a superuser needs neither). Or have {shown} drop the schema with the statement below, which removes everything in it, a Chopmark installation made there included{then}"
    )
}

/// The statement under the schema's way (ruling K3 of round P3), printed for a person and never run
/// by Chopmark: a plain DROP SCHEMA fails while Chopmark's tables are in it.
const DROP_CHOPMARK_SCHEMA: &str = "DROP SCHEMA chopmark CASCADE;";

/// The way under "To fix" when init cannot set Chopmark up (ruling C5 of round P3). A role that
/// exists with an attribute Chopmark refuses (`to_drop`) can be fixed only by dropping it or
/// choosing another prefix, so "Connect as a user who can ..." stands only for the problems another
/// user could fix (`others`). `steps`: some problem has a fix of its own, so this paragraph follows
/// those fixes and is said as their alternative ("Or connect ...").
fn way_to_fix(to_drop: &[String], others: bool, steps: bool) -> String {
    const CONNECT: &str = "the database owner usually can, with CREATEROLE.";
    if to_drop.is_empty() {
        return format!("Connect as a user who can do all of this: {CONNECT}");
    }
    let roles = dropped(to_drop);
    match (others, steps) {
        (false, _) => format!("Drop {roles}, or run init again with another --role-prefix."),
        (true, false) => format!("Drop {roles}, or run init again with another --role-prefix. For the rest, connect as a user who can do it: {CONNECT}"),
        (true, true) => format!("Connect as a user who can do the rest: {CONNECT} Either way, drop {roles}, or run init again with another --role-prefix."),
    }
}

/// "the role a" or "the roles a and b": the roles to drop (ruling C5 of round P3).
fn dropped(to_drop: &[String]) -> String {
    match to_drop {
        [one] => format!("the role {one}"),
        many => format!("the roles {}", and_list(many)),
    }
}

/// An answer to the question of tables that does not name tables of the list: the
/// error's first line and detail, and the short line said before the question is asked again.
struct Wrong {
    first: String,
    detail: String,
    short: String,
}

/// The tables an answer names, by number or as listed. "a.b".c and a."b.c" read the
/// same: a name that fits more than one table is refused, never guessed (design section
/// 22.11); its number still works.
fn pick(answer: &str, visible: &[crate::catalog::ListedTable]) -> Result<Vec<(String, String)>, Wrong> {
    let n = visible.len();
    let mut chosen = Vec::new();
    for part in answer.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let by_number = part.parse::<usize>().ok().and_then(|n| n.checked_sub(1)).and_then(|i| visible.get(i));
        let named: Vec<_> = visible.iter().filter(|tb| table_label(&tb.schema, &tb.name) == part).collect();
        let shown = crate::preview::json_string(part);
        if by_number.is_none() && named.len() > 1 {
            return Err(Wrong {
                first: format!("More than one table reads as {shown}."),
                detail: "Give its number instead. Nothing was changed.".into(),
                short: format!("More than one table reads as {shown}: give its number."),
            });
        }
        let Some(tb) = by_number.or(named.first().copied()) else {
            let what = match part.parse::<usize>() {
                Ok(number) => number.to_string(),
                Err(_) => shown,
            };
            return Err(Wrong {
                first: format!("There is no table {what} in the list."),
                detail: format!("The list goes from 1 to {n}. Nothing was changed."),
                short: format!("There is no table {what}: give 1 to {n}, or a name as schema.table."),
            });
        };
        chosen.push((tb.schema.clone(), tb.name.clone()));
    }
    if chosen.is_empty() {
        return Err(Wrong {
            first: "Choose at least one table.".into(),
            detail: "Nothing was changed.".into(),
            short: format!("Give at least one table: 1 to {n}, or a name as schema.table."),
        });
    }
    Ok(chosen)
}

/// Whether a connection string is a URL Chopmark reads (the rest is checked by parsing).
fn is_url(text: &str) -> bool {
    let text = text.trim();
    text.starts_with("postgres://") || text.starts_with("postgresql://")
}

/// A connection that could not be made: which, then why. A sentence of Chopmark's that
/// starts by naming the address again starts after it; a server's own message is said
/// to be the server's.
fn could_not_connect(info: &ConnInfo, e: &PgError) -> Refusal {
    let said = e.to_string();
    let prefix = format!("Could not connect to {}:{}: ", info.host, info.port);
    // Nothing ran: say so, and what to do where it is clear. The error's code stays with
    // its word on one line.
    let mut server = said.replace("(SQLSTATE ", "(SQLSTATE\u{a0}");
    if !server.ends_with('.') {
        server.push('.');
    }
    let why = match e {
        PgError::Db(db) if db.code == "28P01" => {
            format!("The server said: {server} Check the password for {} in the connection string. Nothing was changed.", crate::term::name(&info.user))
        }
        PgError::Db(_) => format!("The server said: {server} Nothing was changed."),
        _ => match said.strip_prefix(&prefix) {
            // The address was not reached: the fix is said once, here.
            Some(rest) => {
                let rest = rest.replace("; is Postgres running on that host and port?", ".");
                let mut chars = rest.chars();
                let rest = chars.next().map(|c| c.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default();
                format!("{rest} Start Postgres or correct the host and port. Nothing was changed.")
            }
            None => format!("{said} Nothing was changed."),
        },
    };
    Refusal(crate::term::error(&format!("Could not connect to {}.", info.describe()), &why))
}

pub async fn init(options: &InitOptions, io: &Io) -> Result<i32, Refusal> {
    let dir = &options.dir;
    if config_path(dir).exists() && !options.replace {
        return Err(Refusal(crate::term::error(
            &format!("{} already exists.", shown_path(&config_path(dir), &options.cwd)),
            "Pass --replace to set Chopmark up again: it replaces the roles' passwords, the passphrase and the agent token.",
        )));
    }
    let roles = Roles { reader: format!("{}_reader", options.role_prefix), writer: format!("{}_writer", options.role_prefix), host: None };
    quote_own_name(&roles.reader)?;
    quote_own_name(&roles.writer)?;
    if let Some(p) = &options.passphrase
        && !long_enough(p)
    {
        return Err(Refusal(crate::term::error(
            &format!("The passphrase in CHOPMARK_PASSPHRASE is shorter than {MIN_PASSPHRASE_LENGTH} characters."),
            "Nothing was changed.",
        )));
    }
    let out = Printer::out();
    // The title alone: the next section, or an error, starts after one blank line.
    out.line(Line::heading(format!("Chopmark {} setup", env!("CARGO_PKG_VERSION"))));
    STARTED.store(true, std::sync::atomic::Ordering::SeqCst);

    // The connection string: from the environment, or a hidden prompt. It is not
    // stored: the roles' strings keep where the database is, never this user or password.
    let url = match &options.database_url {
        Some(u) => u.clone(),
        None => {
            if !io.interactive {
                return Err(Refusal(crate::term::error("No connection string.", "Set CHOPMARK_DATABASE_URL, or run init in a terminal.")));
            }
            // The heading Database comes with the first line under it, here or once connected.
            out.lines(&[Line::blank(), Line::heading("Database")]);
            DATABASE_HEADING.store(true, std::sync::atomic::Ordering::SeqCst);
            out.lines(&wrap(
                "Connect as the database owner, or a user who can create roles and grant on your tables. The connection string and your password are used for this setup only and are not stored.",
                2,
                2,
            ));
            // The form alone on its line, so that "your tables:" is not read as the URL.
            out.lines(&[Line::plain("    postgres://user:password@host:port/database")]);
            // A text that is not a URL is asked again, in place, up to three tries.
            let mut tries = 0;
            loop {
                tries += 1;
                let answer = io.ask_hidden("  Connection string (hidden): ")?;
                if is_url(&answer) || tries == 3 {
                    break answer;
                }
                out.text("  Not a postgres:// or postgresql:// URL.");
            }
        }
    };
    let url = url.trim().to_string();
    if !is_url(&url) {
        // Where the text came from, and the form it takes, alone on its line.
        // The string of another engine this build was made without (plan section 4).
        if let Some(engine) = crate::engine::engine_of_url(&url).filter(|e| *e != crate::engine::POSTGRESQL) {
            return Err(Refusal(crate::term::error(&format!("This build of Chopmark was made without {} support.", crate::engine::product(engine)), "Nothing was changed.")));
        }
        let from = if options.database_url.is_some() { "CHOPMARK_DATABASE_URL" } else { "What you typed" };
        let mut said = crate::term::error(&format!("{from} is not a postgres:// or postgresql:// URL."), "Nothing was changed. A connection string looks like:");
        said.push(Line::plain("    postgres://user:password@host:port/database"));
        return Err(Refusal(said));
    }
    let mut info = ConnInfo::parse(&url)?;
    // The owner's connection: the login rules for it are those of design section 16.1.
    info.login = Login::Owner;
    let limits = Limits::default().with_environment(&process_env)?;
    // init --replace must not change what a running serve uses (design section 16.1):
    // it takes the same lock, for as long as it runs.
    let _lock = if options.dir.exists() { Some(crate::serve::lock_data_dir(&options.dir)?) } else { None };
    // A move of another database's records left half-finished is settled first (design section 17),
    // and a link at one of the names init writes stops it here, before it connects (section 32).
    if let Some(why) = crate::replace::before_init(&options.dir) {
        return Err(Refusal(crate::term::error_with_lines(&why)));
    }
    // Said from the parsed fields that are not secret; the connection string itself is
    // never printed, redacted or not (design section 18, finding 6).
    let mut admin = Conn::connect(&info, "init", Duration::from_secs(10)).await.map_err(|e| could_not_connect(&info, &e))?;
    // A person is watching init, and its SQL may wait on other sessions' locks: no deadline, as before.
    admin.set_reply_timeout(None);
    admin.set_catalog_budget(limits.catalog_max_bytes);
    let result = init_with(&mut admin, &info, options, &roles, &limits, io).await;
    admin.close().await;
    result
}

async fn init_with(admin: &mut Conn, info: &ConnInfo, options: &InitOptions, roles: &Roles, limits: &Limits, io: &Io) -> Result<i32, Refusal> {
    let out = Printer::out();
    // Ruling P3-A1: a server older than the minimum is refused before any catalog is read, from
    // the version it reported at login. The version read with the identity below is the backstop
    // for a server that reported none; and then the two must agree (ruling C2 of round P3).
    let reported = admin.parameter("server_version").unwrap_or("").to_string();
    if let Some(refused) = too_old(&reported, admin.login_major().unwrap_or(0)) {
        return Err(refused);
    }
    let (database, version_num, standby) = read_identity(admin, info).await.map_err(|e| e.to_string())?;
    // Ruling C2 of round P3: the version is never guessed. A server_version_num that cannot be
    // read stops init, and so does a login that named another major version, or none.
    if version_num == 0 {
        return Err(Refusal(crate::term::error(crate::pg::VERSION_UNREAD, &format!("{} Nothing was changed.", crate::pg::VERSION_HINT))));
    }
    if let Some(refused) = too_old(&database.server_version, version_num / 10000) {
        return Err(refused);
    }
    if let Some(disagreement) = crate::pg::version_disagreement(admin.parameter("server_version"), version_num) {
        return Err(Refusal(crate::term::error(&disagreement, &format!("{} Nothing was changed.", crate::pg::VERSION_HINT))));
    }
    // A standby cannot take init's SQL, and is never the judge of a change (design section 22.6).
    if standby {
        return Err(format!("{}. Run init against the primary. Nothing was changed.", crate::catalog::standby_sentence(&label(&database.label))).into());
    }
    if !DATABASE_HEADING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        out.lines(&[Line::blank(), Line::heading("Database")]);
    }
    out.line(Line::plain(format!("  {}, Postgres {}", crate::term::visible(&database.label), database.server_version)));

    // The roles' connection strings, built now and read back as serve will read them:
    // one that Chopmark would refuse stops init here, before any SQL runs (design
    // section 19, item 2). They say where the database is and how to reach it, and
    // nothing else of the developer's (finding 11). The root certificate is the one
    // this connection uses, the per-user file included.
    let reader_password = random_token();
    let writer_password = random_token();
    let root_cert = crate::tls::effective_root(info.root_cert.as_deref())
        .filter(|_| info.ssl_mode != crate::pg::SslMode::Disable)
        .map(|r| if r == crate::tls::SYSTEM_ROOTS { r } else { crate::config::absolute(Path::new(&r)).to_string_lossy().into_owned() });
    let reader_url = role_url(info, &roles.reader, &reader_password, root_cert.as_deref());
    let writer_url = role_url(info, &roles.writer, &writer_password, root_cert.as_deref());
    let read_back = |url: &str| ConnInfo::parse(url).map_err(|e| role_string_refused(info, root_cert.as_deref(), &e));
    let reader_info = read_back(&reader_url)?;
    let writer_info = read_back(&writer_url)?;

    // 1. Can this user create what Chopmark needs? Said before anything else is asked.
    let me = one_row(admin, "SELECT CURRENT_USER, r.rolsuper, r.rolcreaterole FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER", &[]).await?;
    let me_name = me[0].clone().unwrap_or_default();
    // Rulings F5 and G2 of round P3: the name in a sentence, each character that does not show as
    // its token; `me_name` itself is what is compared and stored. A name with a space is in quotes,
    // so that no sentence is broken inside it (design section 35).
    let me_shown = crate::term::visible(&crate::term::name(&me_name));
    let database_shown = crate::term::name(&database.database);
    let superuser = t(&me[1]);
    if me_name == roles.reader || me_name == roles.writer {
        return Err(Refusal(crate::term::error(&format!("init cannot run as {me_shown}, one of Chopmark's own roles."), "Connect as the database owner or an administrator.")));
    }
    let existing = admin
        .query(
            "SELECT rolname, (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls), rolsuper, rolreplication FROM pg_catalog.pg_roles WHERE rolname = $1 OR rolname = $2 ORDER BY 1",
            &[Some(&roles.reader), Some(&roles.writer)],
        )
        .await
        .map_err(|e| e.to_string())?;
    let existing_roles: Vec<String> = existing.rows.iter().filter_map(|r| r[0].clone()).collect();
    // Each problem, with what fixes it and the SQL for that, where there is some.
    let mut problems: Vec<(String, Option<(String, String)>)> = Vec::new();
    let mut checks = Vec::new();
    if !superuser && !t(&me[2]) {
        problems.push((
            format!("{me_shown} cannot create roles."),
            Some(("A superuser can allow it:".into(), format!("ALTER ROLE {} CREATEROLE;", crate::sql::quote_unseen(&Ident::from_catalog(me_name.clone()))))),
        ));
    } else {
        checks.push("create roles".to_string());
    }
    // Ruling C5 of round P3: a role that exists with an attribute Chopmark refuses can be fixed only
    // by dropping it or choosing another prefix; no other user could do that part.
    let mut to_drop: Vec<String> = Vec::new();
    for row in &existing.rows {
        if t(&row[1]) {
            let role = row[0].clone().unwrap_or_default();
            problems.push((
                format!("The role {role} already exists with SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; Chopmark will not run as such a role. Drop it or choose another --role-prefix."),
                None,
            ));
            to_drop.push(role);
        }
    }
    // Whether this operator may change each role that exists, asked as the server will decide it
    // (ruling P3-2): from Postgres 16 on, ADMIN OPTION on the role; before 16, CREATEROLE, for a
    // role that is neither a superuser nor a replication role. Chopmark never makes the operator a
    // member of the roles (ruling P3-A5).
    let admin_rule = version_num >= 160000;
    let changer = Changer { superuser, createrole: t(&me[2]) };
    for row in &existing.rows {
        if superuser {
            break;
        }
        let role = row[0].clone().unwrap_or_default();
        let admin_option = if admin_rule {
            let ok = one_row(admin, "SELECT pg_catalog.pg_has_role(CURRENT_USER, $1, 'USAGE WITH ADMIN OPTION')", &[Some(&role)]).await?;
            t(&ok[0])
        } else {
            false
        };
        let found = ExistingRole { superuser: t(&row[2]), replication: t(&row[3]), admin_option };
        if let Some(why) = cannot_change(&role, &me_shown, admin_rule, changer, found) {
            problems.push((why, None));
        }
    }
    // Ruling C6 of round P3: the schema "chopmark" is looked into only when this user may use it;
    // otherwise that is a problem of its own, never the server's "permission denied".
    let mut schema_owner: Option<String> = None;
    let schema = one_row(
        admin,
        "SELECT n.oid, CASE WHEN pg_catalog.has_schema_privilege(n.oid, 'USAGE') THEN pg_catalog.to_regclass('chopmark.applied') END,
                pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE'), pg_catalog.has_schema_privilege(n.oid, 'USAGE'),
                pg_catalog.pg_get_userbyid(n.nspowner)
           FROM (VALUES (1)) AS one (x) LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = 'chopmark'",
        &[],
    )
    .await?;
    if schema[0].is_none() {
        if !t(&schema[2]) {
            problems.push((format!("{me_shown} cannot create the schema \"chopmark\" (it needs CREATE on database {database_shown})."), None));
        } else {
            checks.push("create the schema \"chopmark\"".into());
        }
    } else if !t(&schema[3]) {
        // Rulings F5 and G1 of round P3: the owner is named with tokens, and "To fix" says the two
        // ways that work.
        let owner = schema[4].clone().unwrap_or_default();
        problems.push((
            format!(
                "The schema \"chopmark\" exists, owned by {}, and {me_shown} may not use it (it has no USAGE on it), so init cannot look into it or set it up.",
                crate::sql::shown_name_unseen(&owner)
            ),
            None,
        ));
        schema_owner = Some(owner);
    } else {
        let own = one_row(
            admin,
            "SELECT pg_catalog.has_schema_privilege('chopmark', 'CREATE'), pg_catalog.has_schema_privilege('chopmark', 'USAGE WITH GRANT OPTION')",
            &[],
        )
        .await?;
        if !t(&own[0]) || !t(&own[1]) {
            problems.push((format!("The schema \"chopmark\" exists and {me_shown} cannot create in it or grant on it."), None));
        } else {
            checks.push("use the existing schema \"chopmark\"".into());
        }
        if schema[1].is_some() {
            let grant = one_row(admin, "SELECT pg_catalog.has_table_privilege('chopmark.applied', 'INSERT WITH GRANT OPTION')", &[]).await?;
            if !t(&grant[0]) {
                problems.push((format!("chopmark.applied exists and {me_shown} cannot grant on it."), None));
            }
        }
    }
    // The writer must be able to read the server's system identifier: it is part of
    // how Chopmark tells this database from another (design section 16.1, "Identity").
    let control = one_row(
        admin,
        "SELECT pg_catalog.has_function_privilege('public', 'pg_catalog.pg_control_system()', 'EXECUTE'),
                pg_catalog.has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE WITH GRANT OPTION')",
        &[],
    )
    .await?;
    let grant_control = !t(&control[0]);
    if grant_control {
        if t(&control[1]) {
            checks.push("let the writer read the server's system identifier (pg_control_system() is not granted to everyone)".into());
        } else {
            problems.push((
                format!(
                    "{me_shown} cannot let the writer read the server's system identifier: pg_control_system() is not granted to everyone, and {me_shown} cannot grant it. Chopmark needs it to tell this server from another."
                ),
                Some(("Run init as a superuser, or have one run:".into(), "GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC;".into())),
            ));
        }
    }
    if !problems.is_empty() {
        let first = format!("{me_shown} cannot set Chopmark up in {database_shown}.");
        // Rulings G1 and G5 of round P3: a schema "chopmark" this user may not use is fixed only by
        // its owner, so "To fix" says that first; the rest follows as what remains once it is gone.
        if let Some(owner) = &schema_owner {
            let rest = problems.len() > 1;
            let way = schema_way(owner, &me_shown, rest);
            let mut said = crate::term::error(&first, "");
            for (text, _) in &problems {
                said.extend(wrap(text, 2, 4));
            }
            said.extend(wrap("Nothing was changed.", 2, 2));
            said.extend([Line::blank(), Line::heading("To fix")]);
            said.extend(wrap(&way, 2, 2));
            // Ruling K3 of round P3: the statement the way names, right under it.
            said.push(Line::command(4, DROP_CHOPMARK_SCHEMA));
            if !to_drop.is_empty() {
                said.extend(wrap(&format!("Either way, drop {}, or run init again with another --role-prefix.", dropped(&to_drop)), 2, 2));
            }
            let steps: Vec<(String, Vec<String>)> = problems.iter().filter_map(|(_, fix)| fix.clone()).map(|(text, sql)| (text, vec![sql])).collect();
            if !steps.is_empty() {
                // The heading `fix` begins with is said once, above.
                said.extend(crate::term::fix(&steps).into_iter().skip(2));
            }
            return Err(Refusal(said));
        }
        // Every problem but those of the roles to drop (each begins "The role <role> already
        // exists") is one another user could fix.
        let others_could_fix = problems.iter().any(|(text, _)| !to_drop.iter().any(|role| text.starts_with(&format!("The role {role} already exists "))));
        let steps = problems.iter().any(|(_, fix)| fix.is_some());
        return Err(Refusal(stops(&first, &problems, "Nothing was changed.", &way_to_fix(&to_drop, others_could_fix, steps))));
    }
    // An existing schema is a fact, not an ability: said after the abilities.
    let existing = "use the existing schema \"chopmark\"";
    let schema_exists = checks.iter().any(|c| c == existing);
    checks.retain(|c| c != existing);
    let connected = match (checks.is_empty(), schema_exists) {
        (false, true) => format!("Connected as {me_shown}, who can {}; the schema \"chopmark\" exists.", and_list(&checks)),
        (false, false) => format!("Connected as {me_shown}, who can {}.", and_list(&checks)),
        (true, true) => format!("Connected as {me_shown}; the schema \"chopmark\" exists."),
        (true, false) => format!("Connected as {me_shown}."),
    };
    out.lines(&wrap(&connected, 2, 2));
    // Ruling C4 of round P3: on Postgres 14 and 15 any role with CREATEROLE may change Chopmark's
    // roles, and so may every superuser and every role that can become one of those (every
    // membership allows SET ROLE there). init names them; Chopmark cannot stop them.
    if !admin_rule {
        let others = admin
            .catalog_query(
                "SELECT r.rolname FROM pg_catalog.pg_roles r
                  WHERE r.rolname::pg_catalog.text <> ALL (ARRAY[CURRENT_USER::pg_catalog.text, $1, $2])
                    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles c WHERE (c.rolcreaterole OR c.rolsuper) AND pg_catalog.pg_has_role(r.oid, c.oid, 'MEMBER'))
                  ORDER BY 1",
                &[Some(&roles.reader), Some(&roles.writer)],
            )
            .await
            .map_err(|e| e.to_string())?;
        let names: Vec<String> = others.rows.iter().filter_map(|r| r[0].as_deref()).map(crate::sql::shown_name_unseen).collect();
        out.lines(&role_changers(version_num / 10000, roles, &names));
    }
    // A chopmark schema made before this init is checked before anything reads or writes it
    // (design section 22.11): its owner, and the owner and shape of each marker table in it,
    // from the catalogs only. Init's SQL would otherwise insert into a table someone else
    // made, and that table's trigger, rule or default would run as this role.
    let before = crate::marker::check_before_init(admin, &me_name).await.map_err(|e| e.to_string())?;
    if !before.differences.is_empty() {
        return Err(Refusal(crate::marker::before_init_refusal(&before.differences)));
    }
    // A chopmark.applied without the seal column, which the ALTER TABLE below adds (ruling
    // P2-2): release 0.3.0's table, or, where the configuration says sealed, one that lost it (B1).
    let applied_without_seal = before.applied_without_seal;

    // 2. Which tables.
    let chosen: Vec<(String, String)> = match &options.tables {
        Some(list) => list.iter().map(|t| split_name(t, "--tables").map(|p| (p[0].clone(), p[1].clone()))).collect::<Result<_, _>>()?,
        None if io.interactive => {
            let visible = list_tables(admin).await.map_err(|e| e.to_string())?;
            if visible.is_empty() {
                return Err("This user can see no tables.".into());
            }
            out.lines(&[Line::blank(), Line::heading(format!("Tables in {}", crate::term::visible(&database.database)))]);
            let digits = visible.len().to_string().len();
            for (i, tb) in visible.iter().enumerate() {
                let kind = match tb.relkind.as_str() {
                    "r" => "",
                    "v" => " (view)",
                    "p" => " (partitioned)",
                    "f" => " (foreign)",
                    _ => " (materialized view)",
                };
                out.text(&format!("  {:>digits$}. {}{kind}", i + 1, crate::term::once(&table_label(&tb.schema, &tb.name))));
            }
            // A wrong answer is asked again, in place, up to three tries (design section 25).
            let mut tries = 0;
            loop {
                tries += 1;
                let answer = io.ask("  Tables to give Chopmark (numbers or schema.table, separated by commas): ")?;
                match pick(&answer, &visible) {
                    Ok(chosen) => break chosen,
                    Err(wrong) if tries < 3 && io.interactive => out.text(&format!("  {}", wrong.short)),
                    Err(wrong) => {
                        let mut said = crate::term::error(&wrong.first, &wrong.detail);
                        said.extend(crate::term::fix(&[(
                            "Run init again, and give numbers from the list or names as schema.table:".into(),
                            vec![next_init_command(options, &[])],
                        )]));
                        return Err(Refusal(said));
                    }
                }
            }
        }
        None => return Err("Name the tables with --tables schema.table,... (standard input is not a terminal).".into()),
    };
    if chosen.is_empty() {
        return Err("Choose at least one table.".into());
    }
    let mut unique: Vec<(String, String)> = Vec::new();
    for c in chosen {
        if !unique.contains(&c) {
            unique.push(c);
        }
    }

    // 3. The compatibility report. Nothing is asked per table: no option of init makes
    // an unsupported table supported (design section 21.1).
    let mut entries: Vec<Entry> = Vec::new();
    for (schema, name) in &unique {
        let info = read_table(admin, schema, name).await.map_err(|e| e.to_string())?;
        let compat = compatibility(info.as_ref(), &unique);
        entries.push((TableSettings { schema: schema.clone(), name: name.clone(), actions: None, sequences: Vec::new() }, info, compat));
    }
    out.lines(&report(&entries, &options.actions));

    // 4. Can this user grant what the roles need on these tables?
    let mut grant_problems: Vec<(String, Option<(String, String)>)> = Vec::new();
    let mut schemas_needing_usage: BTreeMap<String, Ident> = BTreeMap::new();
    for (settings, info, report) in &entries {
        let Some(info) = info else { continue };
        let label = table_label(&settings.schema, &settings.name);
        let p = one_row(
            admin,
            "SELECT pg_catalog.has_table_privilege($1::pg_catalog.oid, 'SELECT WITH GRANT OPTION'), pg_catalog.has_table_privilege($1::pg_catalog.oid, 'UPDATE WITH GRANT OPTION'),
                    pg_catalog.has_table_privilege($1::pg_catalog.oid, 'INSERT WITH GRANT OPTION'), pg_catalog.has_table_privilege($1::pg_catalog.oid, 'DELETE WITH GRANT OPTION')",
            &[Some(&info.oid)],
        )
        .await?;
        let mut cannot = |what: String| grant_problems.push((format!("{me_shown} cannot grant {what}."), None));
        if !t(&p[0]) {
            cannot(format!("SELECT on {label}"));
        }
        for (i, action) in crate::model::Action::ALL.into_iter().enumerate() {
            if granted_actions(report, &options.actions).contains(&action) && !t(&p[i + 1]) {
                cannot(format!("{} on {label}", action.privilege()));
            }
        }
        if granted_actions(report, &options.actions).contains(&crate::model::Action::Insert) {
            for grant in sequence_grants(info) {
                let q = one_row(
                    admin,
                    "SELECT pg_catalog.has_sequence_privilege(c.oid, $3) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2",
                    &[Some(&grant.schema), Some(&grant.name), Some(&format!("{} WITH GRANT OPTION", grant.privilege))],
                )
                .await?;
                if !t(&q[0]) {
                    grant_problems.push((format!("{me_shown} cannot grant {} on the sequence {}.", grant.privilege, table_label(&grant.schema, &grant.name)), None));
                }
            }
        }
        let usage = one_row(
            admin,
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
                             WHERE n.nspname = $1 AND a.grantee = 0 AND a.privilege_type = 'USAGE'),
                    pg_catalog.has_schema_privilege($1, 'USAGE WITH GRANT OPTION')",
            &[Some(&settings.schema)],
        )
        .await?;
        if !t(&usage[0]) {
            if !t(&usage[1]) {
                grant_problems.push((format!("{me_shown} cannot grant USAGE on schema {}.", crate::sql::shown_name(&settings.schema)), None));
            }
            schemas_needing_usage.insert(settings.schema.clone(), info.schema.clone());
        }
    }
    let connect = one_row(
        admin,
        "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_database d, pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
                         WHERE d.datname = pg_catalog.current_database() AND a.grantee = 0 AND a.privilege_type = 'CONNECT'),
                pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CONNECT WITH GRANT OPTION')",
        &[],
    )
    .await?;
    let grant_connect = !t(&connect[0]);
    if grant_connect && !t(&connect[1]) {
        grant_problems.push((format!("{me_shown} cannot grant CONNECT on database {database_shown}."), None));
    }
    if !grant_problems.is_empty() {
        return Err(Refusal(stops(
            &format!("{me_shown} cannot grant what Chopmark's roles need."),
            &grant_problems,
            "Nothing was changed.",
            "Run init as the owner of these tables, or as a user who holds these privileges WITH GRANT OPTION.",
        )));
    }

    // The approval passphrase, asked right after the tables and before the SQL is shown,
    // so that apply is the last thing typed (design section 25); hashed before any SQL
    // runs, so that a mistyped one changes nothing.
    // The tables chosen, for a command that runs init again.
    let rerun_tables: Vec<TableSettings> = entries.iter().map(|(settings, _, _)| settings.clone()).collect();
    let passphrase = match &options.passphrase {
        Some(p) => p.clone(),
        None => {
            if !io.interactive {
                return Err(Refusal(crate::term::error("No passphrase.", "Set CHOPMARK_PASSPHRASE, or run init in a terminal. Nothing was changed.")));
            }
            out.lines(&[Line::blank(), Line::heading("Passphrase")]);
            out.lines(&wrap(
                &format!(
                    "Unlocks the review page, and approves or rejects a change. It is not a database password, and the agent never sees it. At least {MIN_PASSPHRASE_LENGTH} characters. Forgotten: run init again with --replace."
                ),
                2,
                2,
            ));
            let rerun = || crate::term::fix(&[("Run init again:".into(), vec![next_init_command(options, &rerun_tables)])]);
            // A wrong one is asked again, in place, up to three tries; the length is
            // checked as soon as the first is typed.
            let mut tries = 0;
            loop {
                tries += 1;
                let first = io.ask_hidden("  Passphrase: ")?;
                if !long_enough(&first) {
                    if tries < 3 {
                        out.text(&format!("  Too short: at least {MIN_PASSPHRASE_LENGTH} characters."));
                        continue;
                    }
                    let mut said = crate::term::error(&format!("The passphrase is shorter than {MIN_PASSPHRASE_LENGTH} characters."), "Nothing was changed.");
                    said.extend(rerun());
                    return Err(Refusal(said));
                }
                let again = io.ask_hidden("  Passphrase again: ")?;
                if again != first {
                    if tries < 3 {
                        out.text("  The two differ: type the same passphrase twice.");
                        continue;
                    }
                    let mut said = crate::term::error("The two passphrases differ.", "Nothing was changed. Type the same passphrase twice.");
                    said.extend(rerun());
                    return Err(Refusal(said));
                }
                break first;
            }
        }
    };
    let passphrase_hash = tokio::task::spawn_blocking(move || hash_passphrase(&passphrase)).await.map_err(|e| e.to_string())??;

    // 5. The SQL, shown in full and run only after "apply". What is shown is what runs:
    // each statement as it is sent, after two spaces, with its semicolon (design
    // section 25); only the password verifier is shown as a placeholder, and a character of a
    // name that cannot be seen as its escape, which names the same thing (section 35).
    let tables: Vec<(&TableInfo, Vec<crate::model::Action>)> =
        entries.iter().filter_map(|(_, info, report)| info.as_ref().map(|i| (i, granted_actions(report, &options.actions)))).collect();
    let statements = build_statements(
        admin,
        roles,
        &existing_roles,
        &[(roles.reader.clone(), reader_password.clone()), (roles.writer.clone(), writer_password.clone())],
        &Ident::from_catalog(database.database.clone()),
        grant_connect,
        grant_control,
        &schemas_needing_usage.into_values().collect::<Vec<_>>(),
        &tables,
    )
    .await?;
    let lead = SqlLead {
        database: database_shown.clone(),
        me: me_shown.clone(),
        roles: roles.clone(),
        new_roles: [&roles.reader, &roles.writer].iter().filter(|r| !existing_roles.contains(r)).count(),
        takes_back: statements.iter().any(|s| s.run.starts_with("REVOKE ALL ON TABLE ") && !s.run.contains(" chopmark.")),
        schema_exists: schema[0].is_some(),
    };
    out.lines(&sql_section(&lead, &statements));
    if options.replace || !options.apply {
        out.line(Line::blank());
    }
    if options.replace {
        out.lines(&crate::term::wrap_bold(
            "This replaces both roles' passwords, the passphrase and the agent token. Start serve again afterwards, and restart your agent so it uses the new agent token.",
            0,
            0,
        ));
    }
    if !options.apply {
        out.text("Nothing has changed yet.");
        let question = format!("Type apply to run {}, anything else to stop: ", if statements.len() == 1 { "this statement".to_string() } else { format!("these {} statements", statements.len()) });
        let answer = io.ask(&question).map_err(|_| {
            Refusal(crate::term::error("Nothing was changed: no answer was typed.", "To run the SQL without being asked, pass --apply."))
        })?;
        if answer != "apply" {
            return Err(Refusal(crate::term::error("Nothing was changed.", "The SQL runs only when you type apply. Run init again when you are ready.")));
        }
    }

    // The SQL, then (in the same transaction) what the roles can actually reach, and the
    // database's installation id. Whether records of another database must be moved aside
    // is decided now, and that the folder for them can be made is checked before the
    // COMMIT is sent (design section 16.1); the move itself is one of the last steps,
    // after both roles have logged in (section 17, finding 2).
    // What is granted, as the configuration will record it (design section 23, D2).
    let settings_list: Vec<TableSettings> = entries
        .iter()
        .map(|(settings, info, report)| {
            let actions = granted_actions(report, &options.actions);
            let sequences = match info {
                Some(info) if actions.contains(&crate::model::Action::Insert) => sequence_grants(info),
                _ => Vec::new(),
            };
            TableSettings { schema: settings.schema.clone(), name: settings.name.clone(), actions: Some(actions), sequences }
        })
        .collect();
    let mut database = database;
    // Ruling E4 (audit P2A-4): a sealed installation whose table lost the seal column has the
    // loss on record before the SQL below puts the column back, so that an init that stops after
    // its COMMIT (a login check that fails, Ctrl+C) does not forget it.
    let lost_recorded = if applied_without_seal {
        record_seal_loss(&options.dir)
            .map_err(|e| Refusal(crate::term::error("Chopmark could not record that the marker table lost its seal column.", &format!("{e} Nothing was changed."))))?
    } else {
        None
    };
    let ran: Result<(crate::privileges::Access, Option<crate::replace::Plan>, bool), Refusal> = async {
        let sql = |e: PgError| Refusal(crate::term::error("The SQL failed and was rolled back.", &e.to_string()));
        // Read committed whatever the role's default is: a check after a lock must see what was
        // committed while init waited for the lock.
        admin.execute("SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED").await.map_err(sql)?;
        admin.execute("BEGIN").await.map_err(sql)?;
        // What of the marker schema and tables was there before this SQL made anything.
        let mut present = Vec::new();
        for s in &statements {
            admin.execute(&s.run).await.map_err(sql)?;
            // The check of before the questions, again (design section 31.1): once the schema is
            // there, so that someone else's is refused by name; and once the marker tables are
            // locked, before the INSERT, the first statement that can run a marker table's code.
            if s.run == CREATE_SCHEMA || s.run == LOCK_MARKERS {
                let found = crate::marker::check_in_init(admin, &me_name, (&roles.reader, &roles.writer)).await.map_err(sql)?.refuse()?;
                if s.run == CREATE_SCHEMA {
                    present = found;
                }
            }
        }
        // The marker tables, which CREATE TABLE IF NOT EXISTS keeps as they were when
        // they exist already, must be as init makes them (design section 18, finding 2).
        let checked = crate::marker::check(admin).await.map_err(sql)?;
        let mut marker = checked.differences;
        // Who else holds a right on them, once init has taken away what it takes away.
        let grants = crate::marker::other_grants(admin, &me_name, (&roles.reader, &roles.writer), &present, true).await.map_err(sql)?;
        if !marker.is_empty() || !grants.differences.is_empty() {
            admin.execute("ROLLBACK").await.map_err(sql)?;
            if marker.is_empty() {
                return Err(Refusal(crate::marker::grants_refusal(&grants)));
            }
            let besides = grants.besides();
            marker.extend(grants.differences);
            return Err(Refusal(crate::marker::init_refusal(&marker, &besides)));
        }
        let access = crate::privileges::check(admin, &roles.reader, &roles.writer, &me_name, &settings_list).await.map_err(sql)?;
        if !access.problems.is_empty() {
            admin.execute("ROLLBACK").await.map_err(sql)?;
            return Ok((access, None, false));
        }
        database.installation_id = read_installation_id(admin).await.map_err(sql)?;
        let plan = crate::replace::plan(&options.dir, &database)
            .and_then(|plan| {
                if let Some(p) = &plan {
                    crate::replace::probe(p)?;
                }
                Ok(plan)
            })
            .map_err(|e| format!("{e} Nothing was changed: the SQL was rolled back."))?;
        admin.execute("COMMIT").await.map_err(sql)?;
        // The table has the seal column now (ruling A3): the configuration will say so.
        Ok((access, plan, checked.seal_column))
    }
    .await;
    let (access, plan, sealed) = match ran {
        Ok(x) => x,
        Err(e) => {
            if admin.transaction_status() != b'I' {
                let _ = admin.execute("ROLLBACK").await;
            }
            return Err(e);
        }
    };
    if !access.problems.is_empty() {
        let (texts, _) = problem_parts(&access.problems);
        // Ruling C3 of round P3: a setting init could not reset is said as a setting.
        let settings = crate::privileges::only_settings(&access.problems);
        let mut said = crate::term::error(
            if settings { "Chopmark's roles have settings of their own that init could not reset." } else { "Chopmark's roles could reach more than the tables you chose." },
            "",
        );
        said.extend(texts.iter().flat_map(|t| wrap(t, 2, 4)));
        let mut after = if settings { "This is what Postgres records for the roles." } else { "This is what Postgres says the roles can reach." }.to_string();
        // Ruling F6 of round P3: init ran RESET ALL, which resets what the role running it may; a
        // setting still listed is one it may not, and init does not claim it removed it.
        if access.problems.iter().any(|p| p.setting) {
            after.push_str(" The settings listed are still there: the role running init may not reset them.");
            // Ruling K4 of round P3. (A list without a setting keeps the words of before, which
            // the conformance suite asserts.)
            after.push_str(" Nothing was changed in the database: the SQL was rolled back.");
        } else {
            after.push_str(" Nothing was changed: the SQL was rolled back.");
        }
        said.extend(wrap(&after, 2, 2));
        // Each statement once, said by who can run it (ruling F6 of round P3).
        let (administrator, superuser) = crate::privileges::fix_groups(&access.problems, true);
        let mut steps: Vec<(String, Vec<String>)> = Vec::new();
        match (administrator.is_empty(), superuser.is_empty()) {
            (true, true) => steps.push(("Remove what is listed above.".into(), Vec::new())),
            (false, true) => steps.push(("Remove what is listed above. An administrator can run:".into(), administrator)),
            (true, false) => steps.push(("Remove what is listed above. A superuser can run:".into(), superuser)),
            (false, false) => {
                steps.push(("Remove what is listed above. An administrator can run:".into(), administrator));
                steps.push(("For the settings, a superuser can run:".into(), superuser));
            }
        }
        steps.push(("Run init again:".into(), vec![next_init_command(options, &rerun_tables)]));
        said.extend(crate::term::fix(&steps));
        return Err(Refusal(said));
    }
    // The roles must be able to log in, with the connection strings built at the start,
    // before init says it is done (design section 23.16, S8).
    // The backends of these login checks opened with the new passwords: never counted as
    // sessions left open with the old ones (audit P2A-11).
    let mut own_checks: Vec<i32> = Vec::new();
    let logged_in: Result<(), Refusal> = 'checks: {
        for (role, role_info) in [(&roles.reader, &reader_info), (&roles.writer, &writer_info)] {
            match Conn::connect(role_info, "init check", Duration::from_secs(10)).await {
                Ok(mut c) => {
                    own_checks.extend(c.backend_pid());
                    // The writer reads the identity that serve, apply and recovery will compare.
                    if role == &roles.writer {
                        c.set_catalog_budget(limits.catalog_max_bytes);
                        let seen = read_identity(&mut c, role_info).await.map_err(|e| e.to_string());
                        // Gone from pg_stat_activity before the roles' other sessions are counted below.
                        c.close_and_wait(Duration::from_secs(2)).await;
                        let seen = match seen {
                            Ok((seen, _, _)) => seen,
                            Err(e) => break 'checks Err(e.into()),
                        };
                        if seen.system_identifier.is_none() {
                            break 'checks Err(format!(
                                "The role {role} cannot read the server's system identifier, which Chopmark needs to tell this server from another. Give it EXECUTE on pg_catalog.pg_control_system(), then run init again with --replace."
                            )
                            .into());
                        }
                        if database.system_identifier.is_none() {
                            database.system_identifier = seen.system_identifier;
                        }
                    } else {
                        // Gone from pg_stat_activity before the roles' other sessions are counted below.
                        c.close_and_wait(Duration::from_secs(2)).await;
                    }
                }
                Err(e) => break 'checks Err(Refusal(login_failure(role, &e.to_string(), roles, role_info, options, &settings_list))),
            }
        }
        Ok(())
    };
    // The sessions the roles still have open with their old passwords (ruling P2-3): after an
    // init that gave an existing role a new password, once that has committed, whether or not
    // the login checks passed: the new passwords are in force either way.
    let sessions = if statements.iter().any(|s| s.run.starts_with("ALTER ROLE ")) { end_old_sessions(admin, roles, &me_name, &own_checks).await } else { SessionsLeft::None };
    let session_lines: Vec<Line> = match &sessions {
        SessionsLeft::None => Vec::new(),
        SessionsLeft::Ended(n) => vec![Line::done(format!("Ended {} the roles still had open with their old passwords.", crate::term::count(*n, "session", "sessions")))],
        SessionsLeft::Open(lines) => lines.clone(),
    };
    if let Err(refused) = logged_in {
        if !session_lines.is_empty() {
            out.lines(&[vec![Line::blank()], session_lines].concat());
        }
        return Err(refused);
    }
    let mut done = vec![Line::blank(), Line::done("Roles, grants and the schema \"chopmark\" are in place."), Line::done("Both roles can log in.")];
    done.extend(session_lines);
    // Ruling C10 of round P3: on Postgres 14 and 15 nothing makes the role running init a member
    // of Chopmark's roles; where it is one (release 0.3.0's workaround), it is said once.
    if !admin_rule {
        done.extend(operator_membership_lines(&me_name, &access.operator_member_of, version_num / 10000));
    }
    out.lines(&done);
    out.lines(&public_lines(&access));

    let token = random_token();
    // The secret apply's lock keys are derived with (design section 17): kept when this
    // directory was set up for the same database, so that a change whose outcome is still
    // unknown is recovered under the key its apply took; otherwise a new one.
    let old: Option<Config> = std::fs::read_to_string(config_path(&options.dir)).ok().and_then(|t| serde_json::from_str(&t).ok());
    let same = old.filter(|old| crate::catalog::identity_difference(&old.database, &database).is_none());
    let lock_secret = same.as_ref().and_then(|old| old.lock_secret.clone()).unwrap_or_else(random_token);
    // Ruling B1: a sealed installation whose table had lost the seal column, which the SQL above
    // put back, remembers when; an earlier such time is kept.
    let marker_lost_at = match &same {
        Some(old) if old.marker_sealed && applied_without_seal => lost_recorded.or_else(|| Some(now_iso())),
        Some(old) => old.marker_lost_at.clone(),
        None => None,
    };
    let config = Config {
        version: 1,
        engine: None,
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
        operator: Some(me_name.clone()),
        // Ruling A3: init added or found the seal column.
        marker_sealed: sealed,
        marker_lost_at,
    };
    // The last two steps on the data directory: the records of another database are
    // moved aside and the new configuration saved, together (replace.rs).
    let mut text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    text.push('\n');
    let renewed = crate::init_common::save_setup(&options.dir, plan.as_ref(), &database.label, &text, "roles")?;
    let cwd = &options.cwd;

    // 9. The MCP client configuration, kept out of git.
    let mcp_url = format!("http://localhost:{}/mcp", options.port);
    let ProjectFiles { files: mut lines, by_hand, client } = project_files(options, "roles", renewed, &mcp_url, &token);
    if let Some(plan) = &plan {
        let (records, from, from_database, why, folder) = plan.moved();
        // Which database they were for, as briefly as tells the two apart.
        let what = if !from_database.is_empty() && from_database != database.database {
            format!("database {}, not {}", value(from_database), value(&database.database))
        } else if from != database.label {
            format!("{}, not {}", label(from), label(&database.label))
        } else {
            format!("another database named like this one ({why})")
        };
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
        // Two values to paste, each alone on its line; the agent token only inside the header.
        lines.extend([
            Line::blank(),
            Line::heading("Agent"),
            Line::plain("  Shown once. Chopmark keeps only a hash of the agent token. Copy both now."),
            Line::plain("  Address"),
            Line::command(4, mcp_url.clone()),
            Line::plain("  Header"),
            Line::command(4, format!("Authorization: Bearer {token}")),
            Line::plain("  Lost the agent token: run init again with --replace."),
            Line::plain("  With Claude Code, init --client claude writes these settings for you."),
        ]);
    }

    // 10. What to do next, as commands that work as printed; then where the passwords are
    // kept, and the fix (ruling P1-3).
    lines.extend(next_steps(options, &entries, client.as_deref()));
    lines.extend(separate_user_lines());
    out.lines(&lines);
    Ok(0)
}

/// What is left of the roles' sessions opened with their old passwords, after init asked them to end.
enum SessionsLeft {
    /// There were none: nothing is said.
    None,
    /// This many were ended, and none is left.
    Ended(usize),
    /// Some are still open, or whether any are could not be read: what init says instead.
    Open(Vec<Line>),
}

/// Ruling E4: writes `markerLostAt` (now) into the configuration already in `dir` when it says
/// the installation is sealed, before init's SQL changes the marker table. Returns the time
/// written, or None where there is no such configuration (a new installation, or one never
/// sealed: release 0.3.0's table).
fn record_seal_loss(dir: &Path) -> Result<Option<String>, String> {
    let Ok(text) = std::fs::read_to_string(config_path(dir)) else { return Ok(None) };
    let Ok(mut old) = serde_json::from_str::<Config>(&text) else { return Ok(None) };
    if !old.marker_sealed {
        return Ok(None);
    }
    let at = now_iso();
    old.marker_lost_at = Some(at.clone());
    save_config(dir, &old)?;
    Ok(Some(at))
}

/// The other sessions of the two roles, by role, as pg_stat_activity lists them now (the ruled
/// statement of P2-3).
async fn sessions_of_roles(admin: &mut Conn, roles: &Roles) -> Result<Vec<(String, usize)>, PgError> {
    let result = admin
        .query(
            "SELECT a.usename::pg_catalog.text, pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_stat_activity a WHERE a.usename IN ($1, $2) AND a.pid <> pg_catalog.pg_backend_pid() GROUP BY 1 ORDER BY 1",
            &[Some(&roles.reader), Some(&roles.writer)],
        )
        .await?;
    Ok(by_role(&result.rows))
}

/// The same, without the backends of init's own login checks (`own`, audit P2A-11): those opened
/// with the new passwords, and may not have left pg_stat_activity yet.
async fn others_of_roles(admin: &mut Conn, roles: &Roles, own: &str) -> Result<Vec<(String, usize)>, PgError> {
    let result = admin
        .query(
            "SELECT a.usename::pg_catalog.text, pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_stat_activity a WHERE a.usename IN ($1, $2) AND a.pid <> pg_catalog.pg_backend_pid() AND a.pid <> ALL ($3::pg_catalog.int4[]) GROUP BY 1 ORDER BY 1",
            &[Some(&roles.reader), Some(&roles.writer), Some(own)],
        )
        .await?;
    Ok(by_role(&result.rows))
}

fn by_role(rows: &[Vec<crate::pg::Cell>]) -> Vec<(String, usize)> {
    rows.iter().map(|r| (r[0].clone().unwrap_or_default(), r.get(1).cloned().flatten().and_then(|n| n.parse().ok()).unwrap_or(0))).collect()
}

/// How long init waits for the sessions it asked to end to leave pg_stat_activity (ruling C1).
const END_WAIT: Duration = Duration::from_secs(5);

/// After init gave the roles new passwords, and they committed (ruling P2-3): a session opened
/// with an old password goes on working until it ends. init ends every other session of the two
/// roles and checks that none is left. When it may not, or one is still there, it says so: how
/// many of which role, the statement that ends them and who can run it. It never says the old
/// passwords no longer give access while such a session is open. `own`: the backends of init's
/// own login checks, which are neither ended nor counted (audit P2A-11).
///
/// Ruling C1: `pg_terminate_backend` with a timeout is Postgres 14's; Postgres 13 has only the
/// one-argument form, which asks a backend to end and does not wait. So init asks with that form
/// and then reads pg_stat_activity until the sessions are gone or END_WAIT has passed.
async fn end_old_sessions(admin: &mut Conn, roles: &Roles, me: &str, own: &[i32]) -> SessionsLeft {
    let the_statement = || {
        let literal = |r: &str| format!("'{}'", r.replace('\'', "''"));
        format!(
            "SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename IN ({}, {});",
            literal(&roles.reader),
            literal(&roles.writer)
        )
    };
    let unread = |e: &PgError| {
        let mut lines = wrap(
            &format!(
                "! Chopmark could not read whether Chopmark's roles still have sessions open with their old passwords ({e}). A superuser, or a role with the privileges of pg_signal_backend, can end any that are with:"
            ),
            0,
            2,
        );
        lines.push(Line::command(4, the_statement()));
        SessionsLeft::Open(lines)
    };
    let open = match sessions_of_roles(admin, roles).await {
        Ok(open) => open,
        Err(e) => return unread(&e),
    };
    if open.iter().all(|(_, n)| *n == 0) {
        return SessionsLeft::None;
    }
    // Something is listed: without init's own login checks, which may not have left yet.
    let own = format!("{{{}}}", own.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(","));
    let open = match others_of_roles(admin, roles, &own).await {
        Ok(open) => open,
        Err(e) => return unread(&e),
    };
    if open.iter().all(|(_, n)| *n == 0) {
        return SessionsLeft::None;
    }
    // Each is asked to end (the one-argument form, ruling C1).
    let asked = admin
        .query(
            "SELECT pg_catalog.pg_terminate_backend(a.pid)::pg_catalog.text FROM pg_catalog.pg_stat_activity a WHERE a.usename IN ($1, $2) AND a.pid <> pg_catalog.pg_backend_pid() AND a.pid <> ALL ($3::pg_catalog.int4[])",
            &[Some(&roles.reader), Some(&roles.writer), Some(&own)],
        )
        .await;
    enum Asked {
        Yes(usize),
        Denied,
        Failed(String),
    }
    let asked = match &asked {
        Ok(result) => Asked::Yes(result.rows.iter().filter(|r| r.first().cloned().flatten().as_deref() == Some("true")).count()),
        Err(e) if e.code() == Some("42501") => Asked::Denied,
        Err(e) => Asked::Failed(e.to_string()),
    };
    // Then waited for, by reading pg_stat_activity, until none is left or END_WAIT has passed.
    let started = std::time::Instant::now();
    let left = loop {
        let left = match others_of_roles(admin, roles, &own).await {
            Ok(left) => left,
            Err(e) => return unread(&e),
        };
        let none = left.iter().all(|(_, n)| *n == 0);
        if none || !matches!(asked, Asked::Yes(n) if n > 0) || started.elapsed() >= END_WAIT {
            break left;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let total: usize = left.iter().map(|(_, n)| n).sum();
    if total == 0 {
        return match asked {
            Asked::Yes(ended) if ended > 0 => SessionsLeft::Ended(ended),
            _ => SessionsLeft::None,
        };
    }
    let by_role = left.iter().filter(|(_, n)| *n > 0).map(|(role, n)| format!("{role}: {n}")).collect::<Vec<_>>().join(", ");
    let why = match &asked {
        Asked::Denied => format!("{} may not end them", crate::sql::shown_name_unseen(me)),
        Asked::Failed(e) => format!("the statement that asks them to end failed ({e})"),
        Asked::Yes(_) => "they were still open after Chopmark asked them to end".to_string(),
    };
    let mut lines = wrap(
        &format!(
            "! {} of Chopmark's roles {} still open with their old passwords ({by_role}), and {why}. A superuser, or a role with the privileges of pg_signal_backend, can end them with:",
            crate::term::count(total, "session", "sessions"),
            if total == 1 { "is" } else { "are" }
        ),
        0,
        2,
    );
    lines.push(Line::command(4, the_statement()));
    SessionsLeft::Open(lines)
}

/// What the lead before the SQL says: where and as whom it runs, the roles (made now,
/// or there already), whether it takes back grants, and whether the schema is there.
struct SqlLead {
    database: String,
    me: String,
    roles: Roles,
    new_roles: usize,
    takes_back: bool,
    schema_exists: bool,
}

/// The SQL init will run, as printed (design section 25, rule 6): a lead that says what
/// it does, how many statements, and what it does not touch; then each statement after
/// two spaces, with its semicolon, in the order it runs. Every statement is sent on its
/// own, so the count is the number of statements sent. A statement's own line breaks
/// stay; nothing is wrapped, shortened, styled or reordered.
fn sql_section(lead: &SqlLead, statements: &[Statement]) -> Vec<Line> {
    let (reader, writer) = (&lead.roles.reader, &lead.roles.writer);
    let both = format!("{reader} (reads the tables above) and {writer} (previews and writes the changes you approve)");
    let mut items = vec![match lead.new_roles {
        2 => format!("create {both}"),
        0 => format!("give the existing roles new passwords: {both}"),
        _ => format!("create or give new passwords to {both}"),
    }];
    // Ruling F6 of round P3: what init's SQL does to a role that exists already, besides its password.
    match lead.new_roles {
        2 => {}
        0 => items.push("remove the roles' own settings and limits (each setting, the connection limit, the date the password stops working): Chopmark's roles must have none".into()),
        _ => items.push("remove the existing role's own settings and limits (each setting, the connection limit, the date the password stops working): Chopmark's roles must have none".into()),
    }
    items.push(if lead.takes_back {
        "take back what the roles were granted before, then grant them what they need on the tables above".into()
    } else {
        "grant them what they need on those tables".into()
    });
    items.push(if lead.schema_exists {
        "make sure the existing schema \"chopmark\" holds its two small tables".into()
    } else {
        "create the schema \"chopmark\" with two small tables".into()
    });
    let count = crate::term::count(statements.len(), "statement", "statements");
    let mut out = vec![Line::blank(), Line::heading("SQL")];
    out.extend(wrap(&format!("{count} as {} on {}. No column or row of your tables changes.", lead.me, lead.database), 2, 2));
    for item in items {
        out.extend(wrap(&format!("- {item}"), 2, 4));
    }
    out.extend(wrap("Chopmark makes the roles' passwords; a placeholder stands where each goes.", 2, 2));
    out.push(Line::blank());
    for s in statements {
        out.extend(crate::term::plain_lines(&format!("  {};", s.show)));
    }
    out
}

/// The actions init grants on a table: those it supports that --actions names.
fn granted_actions(report: &Compatibility, requested: &[crate::model::Action]) -> Vec<crate::model::Action> {
    crate::model::Action::ALL.into_iter().filter(|a| requested.contains(a) && report.action(*a).supported).collect()
}

/// The sequences the writer needs for inserts into the table (design section 23, A3):
/// USAGE on a column's own sequence that a preview takes numbers from (a serial's;
/// an identity column's needs none for that); SELECT on any other sequence a column
/// takes numbers from exactly, whose position apply and an undo of a delete read
/// before they give such a column a value.
pub fn sequence_grants(info: &TableInfo) -> Vec<crate::catalog::SequenceGrant> {
    let mut out: Vec<crate::catalog::SequenceGrant> = Vec::new();
    for column in &info.columns {
        let judged = crate::defaults::judge(column);
        let Some(seq) = judged.sequence else { continue };
        let usage = judged.when_left_out == Ok(crate::defaults::Filled::Sequence) && column.default.source == "column";
        let privilege = if usage { "USAGE" } else { "SELECT" };
        match out.iter_mut().find(|g| g.schema == seq.schema && g.name == seq.name) {
            Some(g) if usage => g.privilege = "USAGE".into(),
            Some(_) => {}
            None => out.push(crate::catalog::SequenceGrant { schema: seq.schema.clone(), name: seq.name.clone(), privilege: privilege.into() }),
        }
    }
    out.sort();
    out
}

fn action_names(list: &[crate::model::Action]) -> String {
    list.iter().map(|a| a.as_str()).collect::<Vec<_>>().join(", ")
}

/// Each reason why the table does not take an action, once, with the actions it stops,
/// in the order found.
pub fn reasons_by_action(report: &Compatibility) -> Vec<(Vec<crate::model::Action>, String)> {
    let mut out: Vec<(Vec<crate::model::Action>, String)> = Vec::new();
    for action in crate::model::Action::ALL {
        if report.action(action).supported {
            continue;
        }
        for reason in report.action_reasons(action) {
            match out.iter_mut().find(|(_, r)| *r == reason) {
                Some((actions, _)) => actions.push(action),
                None => out.push((vec![action], reason)),
            }
        }
    }
    out
}

/// The compatibility report, per table and per action (design section 23, D2): what the
/// agent can propose on each table, and, in one column under that, why not the rest,
/// what --actions left out, the extensions whose code runs on it, and the columns it may
/// not change or must leave null. A reason is the text `describe` gives the agent. No
/// option or command that would make a table supported is printed (design section 21.2).
pub fn report(entries: &[Entry], requested: &[crate::model::Action]) -> Vec<Line> {
    use crate::model::Action;
    let labels: Vec<String> = entries.iter().map(|(s, _, _)| crate::term::once(&table_label(&s.schema, &s.name))).collect();
    // As wide as the widest name as shown, so every row lines up (design section 25);
    // only a name so wide that no room would be left for the actions is not counted.
    let left = crate::term::column_width(&labels, TABLE_COLUMN_CAP);
    let mut out = vec![Line::blank(), Line::heading("Tables for the agent")];
    let mut limited = false;
    for ((_, info, report), label) in entries.iter().zip(&labels) {
        let granted = granted_actions(report, requested);
        let value = if !granted.is_empty() {
            action_names(&granted)
        } else if info.is_some() {
            "nothing (it can read the table)".into()
        } else {
            "nothing".into()
        };
        out.extend(crate::term::row(2, label, &value, left));
        let mut notes: Vec<String> = Vec::new();
        for (actions, reason) in reasons_by_action(report) {
            limited = true;
            notes.push(format!("{}: {reason}", stopped(&actions)));
        }
        let left_out: Vec<Action> = Action::ALL.into_iter().filter(|a| report.action(*a).supported && !requested.contains(a)).collect();
        if !left_out.is_empty() {
            notes.push(format!("Left out by --actions: {}", action_names(&left_out)));
        }
        // Functions of extensions, treated as built in, that run on update (design section 19).
        let places = info.as_ref().map(crate::catalog::extension_places).unwrap_or_default();
        if !places.is_empty() {
            notes.push(format!("Extensions whose code runs when a row is updated: {}", places.join("; ")));
        }
        for (column, why) in &report.locked_columns {
            notes.push(format!("Column {} cannot be changed: {why}", crate::term::quoted(column)));
        }
        if report.insert.supported {
            for (column, why) in &report.null_columns {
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

/// Said when a connection string for one of Chopmark's roles would be refused, so that
/// init stops before anything is changed (design section 19, item 2). `root_cert` is
/// the root certificate the roles' strings would name.
fn role_string_refused(info: &ConnInfo, root_cert: Option<&str>, why: &str) -> String {
    if info.ssl_mode == crate::pg::SslMode::Prefer
        && info.root_cert.is_none()
        && let Some(root) = root_cert
    {
        return format!(
            "This connection string asks for sslmode=prefer, and the per-user root certificate file {root} exists. The roles' connection strings would name that file, as PostgreSQL's own client uses it, but with sslmode=prefer the server can turn encryption off, so the certificate might never be checked, and Chopmark refuses that. Use sslmode=verify-ca or verify-full to check the server against that file, or sslmode=disable. Nothing was changed."
        );
    }
    format!("The connection strings for Chopmark's roles, made from this one, would be refused: {why} Nothing was changed.")
}

/// The numbered steps that end init: start serve (the command as the person runs
/// Chopmark), point the agent at it, try it on a real table, review. A step names only
/// the client --client supports; without it, the agent is pointed at the settings above.
fn next_steps(options: &InitOptions, entries: &[Entry], client: Option<&Path>) -> Vec<Line> {
    let serve = if default_dir(options) {
        format!("{} serve", options.program.command)
    } else {
        format!("{} serve --dir {}", options.program.command, shell_word(&shown_path(&options.dir, &options.cwd)))
    };
    // Step 3 names a table whose name needs no quotes and holds no token: the first that
    // takes an update, else the first that takes any change, else, when none does, the
    // first one (design section 25).
    let plain = |(settings, _, _): &&Entry| !table_label(&settings.schema, &settings.name).contains('"');
    let granted = |(_, _, report): &&Entry| granted_actions(report, &options.actions);
    let proposes = entries.iter().any(|e| !granted(&e).is_empty());
    let named = if proposes {
        let updates = entries.iter().filter(|e| plain(e)).find(|e| granted(e).contains(&crate::model::Action::Update));
        updates.or_else(|| entries.iter().filter(|e| plain(e)).find(|e| !granted(e).is_empty()))
    } else {
        entries.iter().find(plain)
    }
    .map(|(settings, _, _)| table_label(&settings.schema, &settings.name));
    let row = match &named {
        Some(table) => format!("a row of {table}"),
        None => "a row of one of the tables above".to_string(),
    };
    let mut out = vec![Line::blank(), Line::heading("Next"), Line::plain("  1. Start Chopmark and leave it running:"), Line::command(7, serve)];
    let agent = match client {
        Some(path) => {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            match path.parent() {
                Some(folder) if folder == options.cwd => format!("Start Claude Code in this folder, or restart it, so it reads {name}."),
                Some(folder) => format!("Start Claude Code in {}, or restart it, so it reads {name}.", folder.display()),
                None => format!("Start Claude Code, or restart it, so it reads {name}."),
            }
        }
        None => "In your agent's MCP settings, add an HTTP server with the address and header above.".into(),
    };
    let step = |text: String| wrap(&text, 2, 5);
    out.extend(step(format!("2. {agent}")));
    if proposes {
        out.extend(step(format!("3. Ask it to read {row}, then to propose one small change to it.")));
        out.extend(step("4. Open the review page that serve prints, and approve or reject the change with your passphrase.".into()));
    } else {
        out.extend(step(format!("3. Ask it to read {row}. It can only read: no table here takes a change.")));
    }
    out
}

#[allow(clippy::too_many_arguments)]
async fn build_statements(
    admin: &mut Conn,
    roles: &Roles,
    existing_roles: &[String],
    passwords: &[(String, String)],
    database: &Ident,
    grant_connect: bool,
    grant_control: bool,
    schemas: &[Ident],
    tables: &[(&TableInfo, Vec<crate::model::Action>)],
) -> Result<Vec<Statement>, String> {
    let mut out = Vec::new();
    let plain = |out: &mut Vec<Statement>, sql: String| out.push(Statement { show: sql.clone(), run: sql });
    // A statement that names something of the database: shown with every character that cannot be
    // seen, or that looks like a plain space, as its escape (design section 35), and run with only
    // the characters the terminal cannot take escaped, as before. Both texts name the same thing.
    type Quote = fn(&Ident) -> String;
    let naming = |out: &mut Vec<Statement>, sql: &dyn Fn(Quote) -> String| out.push(Statement { show: sql(quote_unseen), run: sql(quote_visible) });
    let object = |quote: Quote, schema: &Ident, name: &Ident| format!("{}.{}", quote(schema), quote(name));
    let reader = quote_own_name(&roles.reader)?;
    let writer = quote_own_name(&roles.writer)?;
    let attributes = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS";
    for (role, password) in passwords {
        // An existing role was checked to have none of the elevated attributes; Postgres 16 lets only a
        // superuser restate them, so ALTER sets the login, inheritance and password, and (ruling C3
        // of round P3) restates that the role has no connection limit and no end of validity.
        let exists = existing_roles.contains(role);
        let (verb, role_attributes) = if exists { ("ALTER", "LOGIN NOINHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity'") } else { ("CREATE", attributes) };
        // The server gets only a SCRAM-SHA-256 verifier (4096 iterations, 16-byte salt), never the password.
        let verifier = postgres_protocol::password::scram_sha_256(password.as_bytes());
        let literal = quote_literal(&verifier, admin.standard_conforming_strings())?;
        let name = quote_own_name(role)?;
        out.push(Statement {
            show: format!(
                "{verb} ROLE {name} WITH {role_attributes} PASSWORD '(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)'"
            ),
            run: format!("{verb} ROLE {name} WITH {role_attributes} PASSWORD {literal}"),
        });
        if exists {
            // Ruling C3 of round P3: Chopmark's roles carry no settings of their own, for all
            // databases or for this one. A setting the role running init may not reset stays, and
            // the check of what the roles can reach, in this transaction, refuses it.
            plain(&mut out, format!("ALTER ROLE {name} RESET ALL"));
            naming(&mut out, &|quote| format!("ALTER ROLE {name} IN DATABASE {} RESET ALL", quote(database)));
            let granted = admin
                .query(
                    "SELECT DISTINCT n.nspname, c.relname
                       FROM pg_catalog.pg_class c
                       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
                      WHERE a.grantee = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = $1)
                        AND NOT (n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation'))
                      ORDER BY 1, 2",
                    &[Some(role)],
                )
                .await
                .map_err(|e| e.to_string())?;
            for g in &granted.rows {
                let (schema, table) = (Ident::from_catalog(g[0].clone().unwrap_or_default()), Ident::from_catalog(g[1].clone().unwrap_or_default()));
                naming(&mut out, &|quote| format!("REVOKE ALL ON TABLE {} FROM {name}", object(quote, &schema, &table)));
            }
        }
    }
    if grant_connect {
        naming(&mut out, &|quote| format!("GRANT CONNECT ON DATABASE {} TO {reader}, {writer}", quote(database)));
    }
    if grant_control {
        // pg_control_system() is not granted to everyone here; the writer reads the system identifier with it.
        plain(&mut out, format!("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO {writer}"));
    }
    for schema in schemas {
        naming(&mut out, &|quote| format!("GRANT USAGE ON SCHEMA {} TO {reader}, {writer}", quote(schema)));
    }
    for (info, actions) in tables {
        let table = |quote: Quote| object(quote, &info.schema, &info.name);
        naming(&mut out, &|quote| format!("GRANT SELECT ON TABLE {} TO {reader}", table(quote)));
        // Each action only where the table supports it and --actions names it (design section 23, D2).
        if !actions.is_empty() {
            let privileges: Vec<&str> = std::iter::once("SELECT").chain(actions.iter().map(|a| a.privilege())).collect();
            naming(&mut out, &|quote| format!("GRANT {} ON TABLE {} TO {writer}", privileges.join(", "), table(quote)));
        }
        if actions.contains(&crate::model::Action::Insert) {
            for grant in sequence_grants(info) {
                let (schema, name) = (Ident::from_catalog(grant.schema.clone()), Ident::from_catalog(grant.name.clone()));
                naming(&mut out, &|quote| format!("GRANT {} ON SEQUENCE {} TO {writer}", grant.privilege, object(quote, &schema, &name)));
            }
        }
    }
    plain(&mut out, CREATE_SCHEMA.into());
    plain(&mut out, "REVOKE ALL ON SCHEMA chopmark FROM PUBLIC".into());
    // Printed after two spaces, a table's columns stand four further in and its closing
    // bracket under the statement: the spaces are part of the statement that is sent.
    plain(
        &mut out,
        "CREATE TABLE IF NOT EXISTS chopmark.applied (\n      change_id  pg_catalog.text PRIMARY KEY,\n      digest     pg_catalog.text NOT NULL,\n      applied_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),\n      approver   pg_catalog.text NOT NULL,\n      xact_id    pg_catalog.xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id()\n  )".into(),
    );
    // The seal column (ruling P2-2), last, nullable, with no default: added to a table release
    // 0.3.0 made, whose rows stay as they are; a table that has it is left as it is.
    plain(&mut out, "ALTER TABLE chopmark.applied ADD COLUMN IF NOT EXISTS mac pg_catalog.text".into());
    plain(&mut out, "COMMENT ON TABLE chopmark.applied IS 'One row per change Chopmark applied, written in the same transaction as the change.'".into());
    plain(
        &mut out,
        "CREATE TABLE IF NOT EXISTS chopmark.installation (\n      only_row   pg_catalog.bool PRIMARY KEY DEFAULT true CHECK (only_row),\n      id         pg_catalog.text NOT NULL,\n      created_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now()\n  )".into(),
    );
    plain(&mut out, LOCK_MARKERS.into());
    plain(&mut out, "INSERT INTO chopmark.installation (id) VALUES (pg_catalog.gen_random_uuid()::pg_catalog.text) ON CONFLICT (only_row) DO NOTHING".into());
    plain(
        &mut out,
        "COMMENT ON TABLE chopmark.installation IS 'A random id for this database, so that Chopmark never applies a change reviewed on another database.'"
            .into(),
    );
    plain(&mut out, "REVOKE ALL ON TABLE chopmark.installation FROM PUBLIC".into());
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.installation FROM {reader}"));
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.installation FROM {writer}"));
    plain(&mut out, format!("GRANT SELECT ON TABLE chopmark.installation TO {writer}"));
    plain(&mut out, "REVOKE ALL ON TABLE chopmark.applied FROM PUBLIC".into());
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.applied FROM {reader}"));
    plain(&mut out, format!("REVOKE ALL ON SCHEMA chopmark FROM {reader}"));
    plain(&mut out, format!("GRANT USAGE ON SCHEMA chopmark TO {writer}"));
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.applied FROM {writer}"));
    plain(&mut out, format!("GRANT INSERT, SELECT ON TABLE chopmark.applied TO {writer}"));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::term::Program;
    use std::path::PathBuf;
    use crate::term::Style;

    #[test]
    fn init_names_every_reason_and_offers_no_option_or_command_for_an_unsupported_table() {
        // Design section 21.2: a table with a trigger that runs on update was once fixable by an
        // option; now init prints the reason and nothing that would make it supported.
        use crate::catalog::{ColumnInfo, TriggerInfo, TypeSupport};
        let column = |name: &str| ColumnInfo {
            name: Ident::from_catalog(name.into()),
            type_oid: "25".into(),
            type_name: "text".into(),
            not_null: false,
            generated: false,
            support: TypeSupport { supported: true, reason: None },
            identity: String::new(),
            default: crate::catalog::DefaultInfo::default(),
        };
        let table = |name: &str, primary_key: bool, triggers: Vec<TriggerInfo>| TableInfo {
            schema: Ident::from_catalog("public".into()),
            name: Ident::from_catalog(name.into()),
            oid: "1".into(),
            relkind: "r".into(),
            is_partition: false,
            persistence: "p".into(),
            row_security: false,
            force_row_security: false,
            rules: vec![],
            columns: vec![column("id"), column("v"), column("updated_at")],
            primary_key: if primary_key { vec![Ident::from_catalog("id".into())] } else { vec![] },
            triggers,
            referenced_by: vec![],
            foreign_keys: vec![],
            key_reach: vec![],
            generated_from: vec![],
            code: vec![],
            extension_code: vec![],
            relatives: vec![],
            code_search_stopped: vec![],
            code_events: vec![],
            code_search_stopped_events: vec![],
            statistics: vec![],
            partition_key_types: vec![],
        };
        let touch = TriggerInfo {
            name: "touch".into(),
            row_level: true,
            constraint: false,
            on_update: true,
            on_insert: false,
            on_delete: false,
            enabled: "O".into(),
            definition: String::new(),
            function_digest: String::new(),
        };
        let entry = |info: TableInfo| {
            let compat = compatibility(Some(&info), &[]);
            (TableSettings { schema: "public".into(), name: info.name.to_string(), actions: None, sequences: vec![] }, Some(info), compat)
        };
        let entries = vec![entry(table("audited", true, vec![touch])), entry(table("loose", false, vec![])), entry(table("plain", true, vec![]))];
        let text = crate::term::render(&report(&entries, &crate::model::Action::ALL), Style::PLAIN);
        // Design section 23, D2: a trigger that runs on update stops updates only; the table
        // still takes inserts and deletes. The reasons stand in one column, under the
        // actions, as describe gives them.
        assert_eq!(
            text,
            "\n\
Tables for the agent
  public.audited   insert, delete
                   No update: trigger \"touch\" runs on update (a row trigger);
                   changing a table with a trigger that runs on update is not
                   supported in this release
  public.loose     nothing (it can read the table)
                   Not supported: it has no primary key
  public.plain     update, insert, delete

  Only changing the table itself lifts what it does not support; init cannot.
"
        );
        let narrowed = crate::term::render(&report(&entries[2..], &[crate::model::Action::Update]), Style::PLAIN);
        assert!(narrowed.contains("\n  public.plain   update\n                 Left out by --actions: insert, delete\n"), "{narrowed}");
        assert!(!narrowed.contains("Only a change"), "nothing is unsupported there: {narrowed}");
        for gone in ["--acknowledge-trigger", "--automatic", "--accept-unseen-effects", "init --replace", "To set Chopmark up again", "automatic"] {
            assert!(!text.contains(gone), "{gone}");
        }
        // Every line fits, styling adds only codes, and there is no dim.
        assert!(text.lines().all(|l| l.chars().count() <= 78), "{text}");
        let styled = crate::term::render(&report(&entries, &crate::model::Action::ALL), Style { styled: true, ..Style::PLAIN });
        assert!(styled.contains("\x1b[1mTables for the agent\x1b[0m"), "{styled}");
        assert!(!styled.contains("\x1b[2m"), "{styled}");
        // A narrower terminal wraps the same text narrower.
        let narrow = crate::term::render(&report(&entries, &crate::model::Action::ALL), Style { width: 58, ..Style::PLAIN });
        assert!(narrow.lines().all(|l| l.chars().count() <= 58), "{narrow}");
    }

    fn options(dir: &str, program: Program) -> InitOptions {
        InitOptions {
            dir: PathBuf::from(dir),
            cwd: PathBuf::from("/home/me/shop"),
            database_url: None,
            passphrase: None,
            tables: None,
            role_prefix: "chopmark".into(),
            port: 7420,
            approver: "me".into(),
            retention_days: 30,
            client: None,
            client_config: None,
            apply: false,
            replace: false,
            actions: crate::model::Action::ALL.to_vec(),
            program,
        }
    }

    fn entry(name: &str, supported: bool) -> Entry {
        let mut compat = compatibility(None, &[]);
        if supported {
            compat.supported = true;
            compat.reasons.clear();
            compat.insert = crate::catalog::ActionSupport { supported: true, reasons: vec![] };
            compat.delete = crate::catalog::ActionSupport { supported: true, reasons: vec![] };
        }
        (TableSettings { schema: "public".into(), name: name.into(), actions: None, sequences: vec![] }, None, compat)
    }

    #[test]
    fn the_next_steps_name_the_program_as_it_was_started_and_a_real_table() {
        let npx = Program::from(Some("npx chopmark"), Some("/home/me/.npm/_npx/abc/node_modules/@chopmark/darwin-arm64/bin/chopmark"), false, None);
        let o = options("/home/me/shop/.chopmark", npx);
        let entries = vec![entry("notes", false), entry("customers", true)];
        let text = crate::term::render(&next_steps(&o, &entries, Some(Path::new("/home/me/shop/.mcp.json"))), Style::PLAIN);
        assert!(text.contains("\n  1. Start Chopmark and leave it running:\n       npx chopmark serve\n"), "{text}");
        assert!(!text.contains("_npx"), "{text}");
        assert!(text.contains("\n  2. Start Claude Code in this folder, or restart it, so it reads .mcp.json.\n"), "{text}");
        assert!(text.contains("\n  3. Ask it to read a row of public.customers, then to propose one small\n     change to it.\n"), "{text}");
        // A table whose name needs quotes is not the one step 3 names.
        let quoted = vec![entry("Mixed Case", true), entry("orders", true)];
        let text = crate::term::render(&next_steps(&o, &quoted, None), Style::PLAIN);
        assert!(text.contains("3. Ask it to read a row of public.orders,"), "{text}");
        assert!(text.lines().all(|l| l.chars().count() <= 78), "{text}");
        // The first table that takes an update, though another that takes only inserts
        // and deletes comes first (as audit_log, with a trigger on update, does).
        let inserts_only = |name: &str| {
            let mut e = entry(name, true);
            e.2.supported = false;
            e.2.reasons = vec!["trigger \"touch\" runs on update".into()];
            e
        };
        let mixed = vec![entry("notes", false), inserts_only("audit_log"), entry("customers", true)];
        let text = crate::term::render(&next_steps(&o, &mixed, None), Style::PLAIN);
        assert!(text.contains("3. Ask it to read a row of public.customers,"), "{text}");
        // None takes an update: the first that takes any change.
        let no_update = vec![entry("notes", false), inserts_only("audit_log")];
        let text = crate::term::render(&next_steps(&o, &no_update, None), Style::PLAIN);
        assert!(text.contains("3. Ask it to read a row of public.audit_log, then to propose"), "{text}");
        let none = vec![entry("notes", false)];
        let text = crate::term::render(&next_steps(&o, &none, None), Style::PLAIN);
        assert!(text.contains("\n  3. Ask it to read a row of public.notes. It can only read: no table here\n     takes a change.\n"), "{text}");
        assert!(text.contains("\n  2. In your agent's MCP settings, add an HTTP server with the address and\n     header above.\n"), "{text}");
        // Run directly from elsewhere, the program names itself by its path, quoted, with --dir.
        let direct = options("/srv/data dir", Program::from(None, Some("/opt/chop mark/chopmark"), false, Some(Path::new("/home/me/shop"))));
        let text = crate::term::render(&next_steps(&direct, &entries, None), Style::PLAIN);
        assert!(text.contains("\n       '/opt/chop mark/chopmark' serve --dir '/srv/data dir'\n"), "{text}");
        let styled = crate::term::render(&next_steps(&direct, &entries, None), Style { styled: true, ..Style::PLAIN });
        assert!(styled.contains("       \x1b[1m'/opt/chop mark/chopmark' serve --dir '/srv/data dir'\x1b[0m\n"), "{styled}");
    }

    #[test]
    fn a_role_that_cannot_log_in_is_said_with_what_is_done_and_how_to_fix_it() {
        let o = options("/home/me/shop/.chopmark", Program::from(Some("npx chopmark"), None, false, None));
        let roles = Roles { reader: "chopmark_reader".into(), writer: "chopmark_writer".into(), host: None };
        let info = ConnInfo::parse("postgresql://owner@127.0.0.1:5432/shop?sslmode=disable").unwrap();
        let tables = vec![TableSettings { schema: "public".into(), name: "customers".into(), actions: None, sequences: vec![] }];
        let lines = login_failure("chopmark_reader", "The server let chopmark_reader in without asking for its password.\u{1b}[1A", &roles, &info, &o, &tables);
        let text = crate::term::render(&lines, Style::PLAIN);
        assert_eq!(
            text,
            "\
chopmark: The role chopmark_reader cannot log in.
  The server let chopmark_reader in without asking for
  its password.<U+001B>[1A

Already done
  The roles chopmark_reader and chopmark_writer with their grants, and the
  tables chopmark.applied and chopmark.installation, in database shop.
  Nothing was written to .chopmark: no agent token or configuration yet.

To fix
  1. In pg_hba.conf, above any line that would match these roles first:
       host  shop  chopmark_reader,chopmark_writer  127.0.0.1/32  scram-sha-256
       host  shop  chopmark_reader,chopmark_writer  ::1/128       scram-sha-256
  2. Reload the server's configuration, as a superuser:
       SELECT pg_reload_conf();
  3. Run init again. It gives the roles new passwords:
       npx chopmark init --tables public.customers
"
        );
    }

    fn lead() -> SqlLead {
        SqlLead {
            database: "shop".into(),
            me: "own\u{1b}[31mer".into(),
            roles: Roles { reader: "chopmark_reader".into(), writer: "chopmark_writer".into(), host: None },
            new_roles: 2,
            takes_back: false,
            schema_exists: false,
        }
    }

    #[test]
    fn the_sql_says_what_it_does_and_hostile_names_cannot_reach_the_terminal_raw() {
        let statements = vec![Statement {
            show: format!("GRANT SELECT ON TABLE {} TO \"r\"", crate::sql::qualified_visible(&Ident::from_catalog("public".into()), &Ident::from_catalog("evil\u{1b}[2J\nReview page: x".into()))),
            run: String::new(),
        }];
        let text = crate::term::render(&sql_section(&lead(), &statements), Style::PLAIN);
        assert_eq!(
            text,
            "\
\nSQL
  1 statement as own<U+001B>[31mer on shop. No column or row of your
  tables changes.
  - create chopmark_reader (reads the tables above) and chopmark_writer
    (previews and writes the changes you approve)
  - grant them what they need on those tables
  - create the schema \"chopmark\" with two small tables
  Chopmark makes the roles' passwords; a placeholder stands where each goes.

  GRANT SELECT ON TABLE \"public\".U&\"evil\\001B[2J\\000AReview page: x\" TO \"r\";
"
        );
        let replace = SqlLead { new_roles: 0, takes_back: true, schema_exists: true, ..lead() };
        let text = crate::term::render(&sql_section(&replace, &statements), Style::PLAIN);
        assert!(text.contains("\n  - give the existing roles new passwords: chopmark_reader (reads the tables\n    above) and chopmark_writer (previews and writes the changes you approve)\n"), "{text}");
        assert!(text.contains("\n  - take back what the roles were granted before, then grant them what they\n    need on the tables above\n"), "{text}");
        assert!(text.contains("\n  - make sure the existing schema \"chopmark\" holds its two small tables\n"), "{text}");
    }

    #[test]
    fn f6_init_s_summary_says_it_removes_the_roles_own_settings_and_limits() {
        let joined = |lead: &SqlLead| crate::term::render(&sql_section(lead, &[]), Style::PLAIN).split_whitespace().collect::<Vec<_>>().join(" ");
        let replace = joined(&SqlLead { new_roles: 0, takes_back: true, schema_exists: true, ..lead() });
        assert!(
            replace.contains("- remove the roles' own settings and limits (each setting, the connection limit, the date the password stops working): Chopmark's roles must have none -"),
            "{replace}"
        );
        assert!(joined(&SqlLead { new_roles: 1, ..lead() }).contains("- remove the existing role's own settings and limits"));
        // Roles made now have none to remove.
        assert!(!joined(&lead()).contains("settings and limits"));
    }

    #[test]
    fn g1_a_schema_chopmark_the_operator_may_not_use_is_fixed_by_its_owner_and_said_with_tokens() {
        // Rulings G1 and G5 of round P3 (replacing F4), with K3: the owner must be able to log in, a
        // superuser needs neither privilege, and the drop is the statement printed below.
        let way = schema_way("squatter", "app_owner", false);
        assert_eq!(
            way,
            "Run init connected as squatter, who owns the schema \"chopmark\": that role must be able to log in, and needs CREATEROLE and CREATE on the database (a superuser needs neither). Or have squatter drop the schema with the statement below, which removes everything in it, a Chopmark installation made there included, and run init again."
        );
        assert_eq!(DROP_CHOPMARK_SCHEMA, "DROP SCHEMA chopmark CASCADE;");
        assert!(!way.contains("onnect as a user") && !way.contains("USAGE") && !way.to_lowercase().contains("grant"), "{way}");
        assert!(schema_way("squatter", "plain_op", true).ends_with("which removes everything in it, a Chopmark installation made there included; plain_op must then fix the rest above too."));
        // An owner whose name holds characters that do not show is named with their tokens (F5).
        let odd = schema_way("own\u{200B}\u{E0041}\u{E0042}\u{202E}er", "app_owner", false);
        assert!(odd.contains("connected as \"own<U+200B><U+E0041><U+E0042><U+202E>er\", who owns"), "{odd}");
        assert!(!odd.chars().any(|c| crate::term::needs_token(c) || crate::page::is_unseen(c)), "{odd}");
        // A schema pg_database_owner owns cannot be taken over by the role running init.
        let shared = schema_way("pg_database_owner", "app_owner", false);
        assert!(shared.contains("Have the database's owner drop the schema with the statement below") && !shared.contains("Run init connected as"), "{shared}");
    }

    #[test]
    fn f5_the_operator_s_name_is_written_with_tokens_and_escaped_in_the_revoke() {
        // Rulings F5 and G2 of round P3.
        let me = "op\u{200B}\u{E0041}\u{E0042}\u{202E}x";
        let text = crate::term::render(&operator_membership_lines(me, &["oop_writer".to_string()], 15), Style::PLAIN);
        assert!(text.contains("REVOKE \"oop_writer\" FROM U&\"op\\200B\\+0E0041\\+0E0042\\202Ex\";"), "{text}");
        assert!(!text.chars().any(|c| crate::page::is_unseen(c) || (crate::term::needs_token(c) && c != '\n')), "{text:?}");
        let sql = crate::term::render(&sql_section(&SqlLead { me: crate::term::visible(me), ..lead() }, &[]), Style::PLAIN);
        assert!(sql.contains("statements as op<U+200B><U+E0041><U+E0042><U+202E>x on shop."), "{sql}");
    }

    #[test]
    fn a_wrong_table_answer_says_in_one_short_line_what_was_wrong() {
        let listed = |schema: &str, name: &str| crate::catalog::ListedTable { schema: schema.into(), name: name.into(), relkind: "r".into() };
        let visible = vec![listed("public", "customers"), listed("a.b", "c"), listed("a", "b.c"), listed("public", "notes")];
        assert_eq!(pick("1, public.notes", &visible).ok().unwrap(), vec![("public".to_string(), "customers".to_string()), ("public".to_string(), "notes".to_string())]);
        let wrong = pick("9", &visible).err().unwrap();
        assert_eq!(wrong.short, "There is no table 9: give 1 to 4, or a name as schema.table.");
        assert_eq!((wrong.first.as_str(), wrong.detail.as_str()), ("There is no table 9 in the list.", "The list goes from 1 to 4. Nothing was changed."));
        assert_eq!(pick("public.nope", &visible).err().unwrap().short, "There is no table \"public.nope\": give 1 to 4, or a name as schema.table.");
        assert_eq!(pick(" , ", &visible).err().unwrap().first, "Choose at least one table.");
        // "a.b".c and a."b.c" both read as such names: refused, never guessed; the number works.
        assert!(pick("a.b.c", &visible).is_err() || pick("\"a.b\".c", &visible).is_ok());
        assert!(pick("2", &visible).is_ok());
        // Every short line fits one line at 78 columns, after its indent of two.
        for answer in ["9", "public.nope", "", "1, 99"] {
            if let Err(wrong) = pick(answer, &visible) {
                assert!(wrong.short.chars().count() + 2 <= 78, "{}", wrong.short);
            }
        }
    }

    #[test]
    fn what_is_shown_of_the_sql_is_what_runs() {
        // Each statement is printed as two spaces, the statement as it is sent, and its
        // semicolon; its own line breaks stay. Read back from the printed text, every
        // statement is byte for byte the one sent (the role passwords are shown as a
        // placeholder; the conformance suite compares with the server's log).
        let statements = vec![
            Statement { show: "CREATE SCHEMA IF NOT EXISTS chopmark".into(), run: "CREATE SCHEMA IF NOT EXISTS chopmark".into() },
            Statement { show: "CREATE TABLE IF NOT EXISTS chopmark.applied (\n      change_id  pg_catalog.text PRIMARY KEY\n  )".into(), run: "CREATE TABLE IF NOT EXISTS chopmark.applied (\n      change_id  pg_catalog.text PRIMARY KEY\n  )".into() },
            Statement { show: "GRANT SELECT ON TABLE \"public\".U&\"a\\001Bb\" TO \"r\"".into(), run: "GRANT SELECT ON TABLE \"public\".U&\"a\\001Bb\" TO \"r\"".into() },
        ];
        let text = crate::term::render(&sql_section(&SqlLead { me: "owner".into(), ..lead() }, &statements), Style { styled: true, ..Style::PLAIN });
        let block = text.split_once("goes.\n\n").unwrap().1;
        assert!(!block.contains('\u{1b}'), "nothing inside the SQL is styled: {block:?}");
        let shown: Vec<&str> = block.strip_prefix("  ").unwrap().strip_suffix(";\n").unwrap().split(";\n  ").collect();
        let sent: Vec<&str> = statements.iter().map(|s| s.run.as_str()).collect();
        assert_eq!(shown, sent);
        assert!(text.contains("\n  3 statements as owner on shop. No column or row of your tables changes.\n"), "{text}");
    }

    #[test]
    fn a_server_older_than_14_is_refused_naming_the_version_found_and_the_minimum() {
        // Ruling P3-A1.
        let said = |version: &str, major: u32| too_old(version, major).map(|Refusal(lines)| crate::term::render(&lines, Style::PLAIN));
        assert_eq!(
            said("13.22 (Homebrew)", 13).unwrap(),
            "chopmark: Postgres 13.22 is too old: Chopmark needs Postgres 14 or later.\n  Nothing was changed.\n"
        );
        assert!(said("12.1 (Ubuntu 12.1-1.pgdg22.04+1)", 12).unwrap().starts_with("chopmark: Postgres 12.1 is too old: "));
        // A version without its text names the major number.
        assert!(said("", 13).unwrap().starts_with("chopmark: Postgres 13 is too old: "));
        for (version, major) in [("14.25 (Ubuntu 14.25-1.pgdg26.04+1)", 14), ("15.10", 15), ("16.4", 16), ("18.1", 18)] {
            assert!(said(version, major).is_none(), "{version}");
        }
        // Not known: init goes on, and the version read with the identity decides.
        assert!(said("", 0).is_none());
        assert_eq!(MIN_MAJOR, 14);
        // Ruling F6 of round P3: white space around it left out, and a character that does not
        // show written as its token.
        assert!(said(" 13.2\u{200B}", 13).unwrap().starts_with("chopmark: Postgres 13.2<U+200B> is too old: "));
    }

    #[test]
    fn who_may_change_an_existing_role_is_the_servers_own_rule_on_each_version() {
        // Ruling P3-2, with A4: from 16 on, ADMIN OPTION; before 16, CREATEROLE for a role that is
        // neither a superuser nor a replication role, and the reason never names ADMIN OPTION.
        let op = |superuser, createrole| Changer { superuser, createrole };
        let role = |superuser, replication, admin_option| ExistingRole { superuser, replication, admin_option };
        let plain = role(false, false, false);
        // A superuser may change any role, on every version.
        for admin_rule in [false, true] {
            assert_eq!(cannot_change("r", "boss", admin_rule, op(true, false), role(true, true, false)), None);
        }
        // From Postgres 16 on: ADMIN OPTION decides, as before.
        assert_eq!(cannot_change("r", "own", true, op(false, true), role(false, false, true)), None);
        assert_eq!(
            cannot_change("chopmark_reader", "own", true, op(false, true), plain).as_deref(),
            Some("The role chopmark_reader already exists and own cannot change it (no ADMIN OPTION).")
        );
        // Before 16: CREATEROLE is enough for a plain role, with no membership at all.
        assert_eq!(cannot_change("r", "own", false, op(false, true), plain), None);
        assert_eq!(
            cannot_change("np_reader", "plain_op", false, op(false, false), plain).as_deref(),
            Some("The role np_reader already exists and plain_op cannot change it: that needs CREATEROLE, which plain_op does not have.")
        );
        assert_eq!(
            cannot_change("sup_reader", "own", false, op(false, true), role(true, false, false)).as_deref(),
            Some("The role sup_reader already exists and own cannot change it: it is a superuser, and only a superuser may change one.")
        );
        assert_eq!(
            cannot_change("repl_reader", "own", false, op(false, true), role(false, true, false)).as_deref(),
            Some("The role repl_reader already exists and own cannot change it: it is a replication role, and only a superuser may change one.")
        );
        // The role's own attribute is the reason given, even when the operator also lacks CREATEROLE.
        assert!(cannot_change("s", "plain_op", false, op(false, false), role(true, false, false)).unwrap().contains("it is a superuser"));
        // Before 16 no sentence mentions ADMIN OPTION, whatever the ADMIN OPTION would say.
        for changer in [op(false, false), op(false, true)] {
            for found in [plain, role(true, false, false), role(false, true, false), role(false, false, true)] {
                if let Some(why) = cannot_change("x", "o", false, changer, found) {
                    assert!(!why.contains("ADMIN OPTION"), "{why}");
                    assert!(why.contains("CREATEROLE") || why.contains("superuser"), "{why}");
                }
            }
        }
    }

    #[test]
    fn the_paragraph_under_to_fix_never_starts_with_or() {
        // Ruling P3-2: a refusal whose problems have no fix of their own says the way that fixes
        // them all as a sentence of its own; after numbered fixes, it is the alternative.
        let otherwise = "Connect as a user who can do all of this: the database owner usually can, with CREATEROLE.";
        let alone = crate::term::render(&stops("own cannot set Chopmark up in shop.", &[("The role r already exists and own cannot change it: that needs CREATEROLE, which own does not have.".into(), None)], "Nothing was changed.", otherwise), Style::PLAIN);
        assert!(alone.contains("\nTo fix\n  Connect as a user who can do all of this: the database owner usually can,\n  with CREATEROLE.\n"), "{alone}");
        let with_steps = crate::term::render(
            &stops("own cannot set Chopmark up in shop.", &[("own cannot create roles.".into(), Some(("A superuser can allow it:".into(), "ALTER ROLE \"own\" CREATEROLE;".into())))], "Nothing was changed.", otherwise),
            Style::PLAIN,
        );
        assert!(with_steps.contains("\nTo fix\n  A superuser can allow it:\n    ALTER ROLE \"own\" CREATEROLE;\n"), "{with_steps}");
        assert!(with_steps.contains("\n  Or connect as a user who can do all of this:"), "{with_steps}");
        assert_eq!(crate::init_common::alternative("Run init as the owner."), "Or run init as the owner.");
        for text in [&alone, &with_steps] {
            let after = text.split("\nTo fix\n").nth(1).unwrap();
            assert!(!after.trim_start().starts_with("Or"), "{text}");
        }
    }

    #[test]
    fn c5_to_fix_says_to_drop_the_roles_when_no_other_user_could_fix_them() {
        // Ruling C5 of round P3: "Connect as a user who can ..." stands only where another user could.
        let dropped = vec!["csup_reader".to_string()];
        assert_eq!(way_to_fix(&dropped, false, false), "Drop the role csup_reader, or run init again with another --role-prefix.");
        assert_eq!(
            way_to_fix(&["a_reader".to_string(), "a_writer".to_string()], false, false),
            "Drop the roles a_reader and a_writer, or run init again with another --role-prefix."
        );
        assert_eq!(way_to_fix(&[], true, false), "Connect as a user who can do all of this: the database owner usually can, with CREATEROLE.");
        let mixed = way_to_fix(&dropped, true, false);
        assert!(mixed.starts_with("Drop the role csup_reader, or run init again with another --role-prefix. For the rest, connect as a user who can do it:"), "{mixed}");
        // After fixes of their own, the paragraph is their alternative, and still says to drop the role.
        let after = way_to_fix(&dropped, true, true);
        assert!(after.starts_with("Connect as a user who can do the rest:") && after.ends_with("Either way, drop the role csup_reader, or run init again with another --role-prefix."), "{after}");
        // Every problem is a role to drop: the paragraph under To fix says that, and never "Connect as".
        let problems = vec![
            ("The role csup_reader already exists with SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; Chopmark will not run as such a role. Drop it or choose another --role-prefix.".to_string(), None),
            ("The role csup_reader already exists and own cannot change it: it is a superuser, and only a superuser may change one.".to_string(), None),
        ];
        let text = crate::term::render(&stops("own cannot set Chopmark up in shop.", &problems, "Nothing was changed.", &way_to_fix(&dropped, false, false)), Style::PLAIN);
        let fix = text.split("\nTo fix\n").nth(1).unwrap();
        assert!(!fix.contains("onnect as") && fix.contains("Drop the role csup_reader") && fix.contains("--role-prefix"), "{text}");
    }

    #[test]
    fn c4_on_14_and_15_init_names_the_other_roles_that_can_change_chopmarks_roles() {
        // Ruling C4 of round P3.
        let roles = Roles { reader: "list_reader".into(), writer: "list_writer".into(), host: None };
        let text = crate::term::render(&role_changers(15, &roles, &["aa_creator".into(), "mm_dev".into(), "zz_super".into()]), Style::PLAIN);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            joined,
            "On Postgres 15, these other roles can change list_reader and list_writer too: set their passwords, give them settings, or make another role a member of them. Each is a superuser, holds CREATEROLE, or can become a role that does: aa_creator, mm_dev, zz_super"
        );
        assert!(!text.contains("\n\n"), "one paragraph: {text}");
        assert!(role_changers(15, &roles, &[]).is_empty());
        // A name with a character that does not show is written with its token.
        assert_eq!(crate::sql::shown_name_unseen("dev\u{200B}"), "\"dev<U+200B>\"");
    }

    #[test]
    fn c10_on_14_and_15_the_operator_as_a_member_is_said_once_with_the_revoke() {
        // Ruling C10 of round P3.
        let lines = operator_membership_lines("app_owner", &["opm_writer".to_string()], 15);
        let text = crate::term::render(&lines, Style::PLAIN);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(joined.starts_with("! app_owner is a member of opm_writer. On Postgres 15 a member can act as the role (SET ROLE), and so can every role that can become app_owner."), "{text}");
        assert_eq!(text.matches("REVOKE \"opm_writer\" FROM \"app_owner\";").count(), 1, "{text}");
        assert!(!text.contains("opm_reader"), "{text}");
        let both = crate::term::render(&operator_membership_lines("app_owner", &["m_reader".to_string(), "m_writer".to_string()], 14), Style::PLAIN);
        assert!(both.contains("REVOKE \"m_reader\" FROM \"app_owner\";") && both.contains("REVOKE \"m_writer\" FROM \"app_owner\";"), "{both}");
        // Every sentence that says "is a member of" names the operator.
        for sentence in both.split_whitespace().collect::<Vec<_>>().join(" ").split(". ").filter(|s| s.contains("is a member of")) {
            assert!(sentence.contains("app_owner"), "{sentence}");
        }
        assert!(operator_membership_lines("app_owner", &[], 15).is_empty());
    }

    #[test]
    fn adds_the_client_file_to_gitignore_once() {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(".mcp.json");
        assert_eq!(ignore_in_git(&file).did, Did::Created);
        assert_eq!(ignore_in_git(&file).did, Did::Listed);
        std::fs::write(dir.join(".gitignore"), "node_modules/").unwrap();
        let added = ignore_in_git(&file);
        assert_eq!((added.did, added.file.clone()), (Did::Added, dir.join(".gitignore")));
        // Outside a repository, the row says so in a few words, and nothing follows.
        let (value, after) = git_lines(&ignore_in_git(&file), &file, &dir);
        assert_eq!(value, "unchanged; no git repository");
        assert!(after.is_empty(), "{after:?}");
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "node_modules/\n# The agent token for Chopmark (written by chopmark init)\n/.mcp.json\n"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
