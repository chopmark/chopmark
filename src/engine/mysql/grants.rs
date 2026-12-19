// What Chopmark's MySQL accounts may reach (plan 6.5, "the standing check of reach").
//
// Neither account can read the other's grants, so each checks itself, on its own
// connection: CURRENT_USER() is exactly the account (conn.rs); CURRENT_ROLE() is NONE (no
// role is active); @@global.mandatory_roles is empty (a mandatory role is granted to every
// account); and the lines of its own SHOW GRANTS are exactly the grants init made, read in
// the server's own format (FACT-09). Anything more is refused, quoting the server's line as
// it printed it, with the REVOKE that removes it, written as MySQL writes accounts and
// names (A27). Anything less (TRIGGER revoked from the writer, say) is refused too, saying
// what is missing and why it is needed.
//
// The writer holds UPDATE only on the columns an update may write (audit M2-9): none that is
// part of an index, none that MySQL generates. So "apply never writes an indexed column" is the
// server's rule as well as Chopmark's. The grants check accepts UPDATE on a chosen table only as
// such a column list; `self_check` checks each listed column against the table as it is now.
//
// `self_check` (audit M4) is what serve runs at start, for both accounts, and before each apply,
// before the transaction begins: who MySQL says the session is (CURRENT_USER(), USER() and
// @@proxy_user: no proxy), the role state and SHOW GRANTS (as `check`), and which databases,
// tables and routines the account can see. Grants to another account with the same user name, or
// to the anonymous user, reach Chopmark's sessions without showing in SHOW GRANTS; they show as
// objects it can see.
//
// What this cannot see (stated in docs/NOTES.md and in init's closing text): an account's
// passwords, other accounts, and who holds Chopmark's accounts as a role or through a proxy.
// init, running as the administrator, refuses all of these before it makes the accounts; serve
// cannot see them later.

use super::sql::{self, qualified, send};
use super::wire::{Conn, WireError};
use crate::config::TableSettings;
use crate::model::Action;

/// Who an account is, and what it was granted, as SHOW GRANTS writes the objects.
#[derive(Clone, Debug)]
pub struct Expected {
    /// The privileges on each object, in the server's order, `*.*` first with USAGE.
    pub objects: Vec<(String, Vec<&'static str>)>,
    /// What each object's grant is for, for a sentence about one that is missing.
    pub purpose: Vec<(String, String)>,
    /// The objects on which UPDATE is granted as a list of columns (audit M2-9).
    pub columns: Vec<String>,
}

/// MySQL's order of the table privileges in SHOW GRANTS.
const ORDER: [&str; 4] = ["SELECT", "INSERT", "UPDATE", "TRIGGER"];

fn ordered(privileges: &[&'static str]) -> Vec<&'static str> {
    ORDER.iter().copied().filter(|p| privileges.contains(p)).collect()
}

/// The reader: SELECT on each chosen table.
pub fn reader_expected(tables: &[TableSettings]) -> Expected {
    let mut objects = vec![("*.*".to_string(), vec!["USAGE"])];
    for t in tables {
        objects.push((qualified(&t.schema, &t.name), vec!["SELECT"]));
    }
    Expected { objects, purpose: Vec::new(), columns: Vec::new() }
}

/// The columns of a table the writer may update: none that is part of an index, none that
/// MySQL generates (audit M2-9). Self-updating columns are among them when they are in no
/// index: apply writes them with the previewed text.
pub fn updatable_columns(info: &super::catalog::TableShape) -> Vec<String> {
    info.columns.iter().filter(|c| !c.generated() && !info.indexed(&c.name)).map(|c| c.name.clone()).collect()
}

/// UPDATE on these columns, as GRANT and SHOW GRANTS write it: UPDATE (`a`, `b`), the names
/// in byte order, as MySQL lists them.
pub fn update_on(columns: &[String]) -> String {
    let mut sorted: Vec<&String> = columns.iter().collect();
    sorted.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    format!("UPDATE ({})", sorted.iter().map(|c| super::sql::quote(c)).collect::<Vec<_>>().join(", "))
}

/// The privileges init grants the writer on a chosen table, as init's GRANT writes them:
/// `writer_table_privileges`, with UPDATE on the columns an update may write.
pub fn writer_grant(actions: &[Action], columns: &[String]) -> String {
    writer_table_privileges(actions).into_iter().map(|p| if p == "UPDATE" { update_on(columns) } else { p.to_string() }).collect::<Vec<_>>().join(", ")
}

/// The privileges init grants the writer on a chosen table, in plan 6.5's order: SELECT and
/// TRIGGER always (TRIGGER only so that it sees the table's triggers, plan 6.3), then UPDATE
/// and INSERT for each action the table supported and --actions named.
pub fn writer_table_privileges(actions: &[Action]) -> Vec<&'static str> {
    let mut out = vec!["SELECT", "TRIGGER"];
    if actions.contains(&Action::Update) {
        out.push("UPDATE");
    }
    if actions.contains(&Action::Insert) {
        out.push("INSERT");
    }
    out
}

/// The writer: plan 6.5's grants on each chosen table and on the two marker tables.
pub fn writer_expected(tables: &[TableSettings]) -> Expected {
    let mut objects = vec![("*.*".to_string(), vec!["USAGE"])];
    let mut purpose = Vec::new();
    let mut columns = Vec::new();
    for t in tables {
        let object = qualified(&t.schema, &t.name);
        let privileges = writer_table_privileges(&t.granted());
        if privileges.contains(&"UPDATE") {
            columns.push(object.clone());
        }
        objects.push((object.clone(), ordered(&privileges.into_iter().filter(|p| *p != "UPDATE").collect::<Vec<_>>())));
        purpose.push((object, format!("TRIGGER, so that it sees the table's triggers (MySQL shows an account a table's triggers only when it holds TRIGGER on it), and Chopmark can tell whether a trigger runs on a change of {}", super::sql::table_label(&t.schema, &t.name))));
    }
    objects.push(("`chopmark`.`applied`".into(), vec!["SELECT", "INSERT", "TRIGGER"]));
    objects.push(("`chopmark`.`installation`".into(), vec!["SELECT", "TRIGGER"]));
    purpose.push(("`chopmark`.`applied`".into(), "INSERT and SELECT to write and read the marker row of each change, and TRIGGER to see that the table has no triggers".into()));
    purpose.push(("`chopmark`.`installation`".into(), "SELECT to read the installation id, and TRIGGER to see that the table has no triggers".into()));
    Expected { objects, purpose, columns }
}

/// A column list privilege, UPDATE (`a`, `b`): its columns, backticks undone.
fn column_list(privilege: &str) -> Option<Vec<String>> {
    let rest = privilege.strip_prefix("UPDATE").or_else(|| privilege.strip_prefix("update"))?.trim_start();
    let inner = rest.strip_prefix('(')?.strip_suffix(')')?;
    let mut out = Vec::new();
    for part in privileges_of(inner) {
        let name = part.strip_prefix('`').and_then(|p| p.strip_suffix('`'))?;
        out.push(name.replace("``", "`"));
    }
    Some(out)
}

/// The UPDATE columns each object's lines grant: (object, grantee, columns).
pub fn update_columns(lines: &[String]) -> Vec<(String, String, Vec<String>)> {
    let mut out = Vec::new();
    for raw in lines {
        if let Line::Privileges { privileges, object, grantee, .. } = read_line(raw) {
            for p in &privileges {
                if let Some(columns) = column_list(p) {
                    out.push((object.clone(), grantee.clone(), columns));
                }
            }
        }
    }
    out
}

/// Whether a SHOW GRANTS line is one init could have made for one of its accounts: USAGE on
/// *.*, or SELECT, INSERT, UPDATE (also by column) and TRIGGER on one table, without the grant
/// option (audit M4-12: --replace drops only such an account).
pub fn shaped_like_init(line: &str) -> bool {
    match read_line(line) {
        Line::Privileges { privileges, object, grant_option: false, .. } => {
            if object == "*.*" {
                return privileges.iter().all(|p| p.eq_ignore_ascii_case("USAGE"));
            }
            let table = object.starts_with('`') && !object.ends_with(".*");
            table && privileges.iter().all(|p| ["SELECT", "INSERT", "UPDATE", "TRIGGER"].iter().any(|k| p.eq_ignore_ascii_case(k)) || column_list(p).is_some())
        }
        _ => false,
    }
}

/// One problem with what an account can reach: the server's line (when there is one), what
/// it means, and the statement that puts it right.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub line: Option<String>,
    pub text: String,
    pub fix: Option<String>,
}

/// Splits `text` at the first `sep` outside backticks and quotes.
fn split_outside(text: &str, sep: &str) -> Option<(String, String)> {
    let b = text.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < b.len() {
        match quote {
            Some(q) if b[i] == q => quote = None,
            Some(_) => {}
            None if b[i] == b'`' || b[i] == b'\'' => quote = Some(b[i]),
            None if text[i..].starts_with(sep) => return Some((text[..i].to_string(), text[i + sep.len()..].to_string())),
            None => {}
        }
        i += 1;
    }
    None
}

/// Splits a privilege list at commas outside brackets and backticks.
fn privileges_of(list: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut tick = false;
    let mut current = String::new();
    for c in list.chars() {
        match c {
            '`' => tick = !tick,
            '(' if !tick => depth += 1,
            ')' if !tick => depth -= 1,
            ',' if !tick && depth == 0 => {
                out.push(current.trim().to_string());
                current.clear();
                continue;
            }
            _ => {}
        }
        current.push(c);
    }
    if !current.trim().is_empty() {
        out.push(current.trim().to_string());
    }
    out
}

/// One SHOW GRANTS line, read.
#[derive(Debug, PartialEq)]
enum Line {
    /// GRANT <privileges> ON <object> TO <grantee> [WITH GRANT OPTION]
    Privileges { privileges: Vec<String>, object: String, grantee: String, grant_option: bool },
    /// GRANT <roles> TO <grantee> [WITH ADMIN OPTION]
    Roles { roles: String, grantee: String },
    /// Anything else (a partial revoke, PROXY).
    Other,
}

fn read_line(line: &str) -> Line {
    let Some(rest) = line.strip_prefix("GRANT ") else { return Line::Other };
    let (body, grant_option) = match rest.strip_suffix(" WITH GRANT OPTION") {
        Some(b) => (b, true),
        None => (rest, false),
    };
    let body = body.strip_suffix(" WITH ADMIN OPTION").unwrap_or(body);
    match split_outside(body, " ON ") {
        Some((privileges, after)) => {
            let Some((object, grantee)) = split_outside(&after, " TO ") else { return Line::Other };
            if privileges.trim_start().starts_with("PROXY") {
                return Line::Other;
            }
            Line::Privileges { privileges: privileges_of(&privileges), object, grantee, grant_option }
        }
        None => match split_outside(body, " TO ") {
            Some((roles, grantee)) => Line::Roles { roles, grantee },
            None => Line::Other,
        },
    }
}

/// An object of a grant as a person reads it: app.customers for `app`.`customers`, every
/// table of app for `app`.*, and the rest as MySQL wrote it.
fn object_label(object: &str) -> String {
    let parts: Option<(String, String)> = (|| {
        let rest = object.strip_prefix('`')?;
        let end = rest.find("`.")?;
        let db = rest[..end].replace("``", "`");
        let after = &rest[end + 2..];
        Some((db, after.to_string()))
    })();
    match parts {
        Some((db, t)) if t == "*" => format!("every table of {}", super::sql::shown_name(&db)),
        Some((db, t)) => match t.strip_prefix('`').and_then(|x| x.strip_suffix('`')) {
            Some(name) => super::sql::table_label(&db, &name.replace("``", "`")),
            None => object.to_string(),
        },
        None if object == "*.*" => "every database".into(),
        None => object.to_string(),
    }
}

/// How objects are compared: as written, or folded to lower case where the server keeps
/// table names in lower case in its grant tables (lower_case_table_names 1 or 2).
fn fold(object: &str, lower: bool) -> String {
    if lower { object.to_lowercase() } else { object.to_string() }
}

/// Compares an account's SHOW GRANTS lines with what init granted it.
pub fn problems(lines: &[String], expected: &Expected, lower_case_names: bool) -> Vec<Problem> {
    let mut out = Vec::new();
    let mut held: Vec<(String, Vec<String>)> = Vec::new();
    for raw in lines {
        match read_line(raw) {
            Line::Privileges { privileges, object, grantee, grant_option } => {
                let wanted = expected.objects.iter().find(|(o, _)| fold(o, lower_case_names) == fold(&object, lower_case_names)).map(|(_, p)| p.clone());
                let by_column = expected.columns.iter().any(|o| fold(o, lower_case_names) == fold(&object, lower_case_names));
                let mut extra: Vec<String> = Vec::new();
                for p in &privileges {
                    if by_column && column_list(p).is_some() {
                        continue;
                    }
                    if by_column && p.eq_ignore_ascii_case("UPDATE") {
                        // Audit M2-9: REVOKE UPDATE ON a table takes its column grants too, so
                        // the fix grants the columns back.
                        let back = privileges.iter().find(|q| column_list(q).is_some()).map(|q| format!(" GRANT {q} ON {object} TO {grantee};")).unwrap_or_else(|| " Then run chopmark init --replace (with the same --dir) to grant UPDATE on the columns it may write.".into());
                        // Audit M5-75: an installation set up by an earlier release holds this
                        // grant from its own init; init --replace alone puts it right.
                        out.push(Problem {
                            line: Some(raw.clone()),
                            text: format!(
                                "UPDATE on every column of {}, where init now grants UPDATE only on the columns an update may write (an installation set up by an earlier release of Chopmark holds such a grant, or an administrator granted it since; chopmark init --replace, with the same --dir, puts it right and keeps pending changes and history): {raw}",
                                object_label(&object)
                            ),
                            fix: Some(format!("REVOKE UPDATE ON {object} FROM {grantee};{back}")),
                        });
                        continue;
                    }
                    let column_grant = p.contains('(');
                    let known = wanted.as_ref().is_some_and(|w| w.iter().any(|x| x.eq_ignore_ascii_case(p)));
                    if column_grant || (!known && !p.eq_ignore_ascii_case("USAGE")) {
                        extra.push(p.clone());
                    }
                }
                if !extra.is_empty() {
                    out.push(Problem {
                        line: Some(raw.clone()),
                        text: format!("{} on {} that Chopmark did not grant: {raw}", extra.join(", "), object_label(&object)),
                        fix: Some(format!("REVOKE {} ON {object} FROM {grantee};", extra.join(", "))),
                    });
                }
                if grant_option {
                    out.push(Problem {
                        line: Some(raw.clone()),
                        text: format!("the account may grant what it holds to others: {raw}"),
                        fix: Some(format!("REVOKE GRANT OPTION ON {object} FROM {grantee};")),
                    });
                }
                let key = fold(&object, lower_case_names);
                match held.iter_mut().find(|(o, _)| *o == key) {
                    Some((_, ps)) => ps.extend(privileges.iter().map(|p| p.to_ascii_uppercase())),
                    None => held.push((key, privileges.iter().map(|p| p.to_ascii_uppercase()).collect())),
                }
            }
            Line::Roles { roles, grantee } => out.push(Problem {
                line: Some(raw.clone()),
                text: format!("the account holds a role, and could take on what the role may do: {raw}"),
                fix: Some(format!("REVOKE {roles} FROM {grantee};")),
            }),
            Line::Other => out.push(Problem { line: Some(raw.clone()), text: format!("SHOW GRANTS gives a line Chopmark did not grant: {raw}"), fix: None }),
        }
    }
    for (object, wanted) in &expected.objects {
        let have = held.iter().find(|(o, _)| *o == fold(object, lower_case_names)).map(|(_, p)| p.clone()).unwrap_or_default();
        let missing: Vec<&str> = wanted.iter().copied().filter(|w| *w != "USAGE" && !have.iter().any(|h| h == w)).collect();
        if !missing.is_empty() {
            let why = expected.purpose.iter().find(|(o, _)| o == object).map(|(_, w)| format!(": it needs {w}")).unwrap_or_default();
            out.push(Problem { line: None, text: format!("the account lacks {} ON {object}, which init granted{why}", missing.join(", ")), fix: None });
        }
    }
    for object in &expected.columns {
        // UPDATE on the whole table covers the columns too (audit M5-75): that grant is named
        // above as one init does not make, never as a lack.
        let found = lines.iter().any(|raw| {
            matches!(read_line(raw), Line::Privileges { privileges, object: o, .. } if fold(&o, lower_case_names) == fold(object, lower_case_names) && privileges.iter().any(|p| column_list(p).is_some() || p.eq_ignore_ascii_case("UPDATE")))
        });
        if !found {
            out.push(Problem {
                line: None,
                text: format!("the account lacks UPDATE on the columns of {object} an update may write, which init granted: run chopmark init --replace (with the same --dir) to grant them again"),
                fix: None,
            });
        }
    }
    out
}

/// What the account's own checks read: SHOW GRANTS and the role state.
pub struct Reach {
    pub problems: Vec<Problem>,
    /// The account's SHOW GRANTS lines, as the server printed them.
    pub lines: Vec<String>,
    /// The server keeps table names in lower case (lower_case_table_names 1 or 2): SHOW GRANTS
    /// prints them so, and they are compared folded.
    pub lower: bool,
}

/// The standing check, on the account's own connection.
pub async fn check(conn: &mut Conn, expected: &Expected) -> Result<Reach, WireError> {
    let state = send::rows(conn, &sql::role_state()).await?;
    let state = state.into_iter().next().unwrap_or_default();
    let get = |i: usize| state.get(i).cloned().flatten().unwrap_or_default();
    let mut problems = Vec::new();
    let role = get(0);
    if role != "NONE" {
        problems.push(Problem { line: None, text: format!("a role is active for the account (CURRENT_ROLE() is {role}), so it can do what the role may do"), fix: Some("SET DEFAULT ROLE NONE TO <the account>;".into()) });
    }
    let mandatory = get(1);
    if !mandatory.trim().is_empty() {
        problems.push(Problem {
            line: None,
            text: format!("the server grants the roles {mandatory} to every account (mandatory_roles), Chopmark's included, so its accounts could do what they may do"),
            fix: Some("SET PERSIST mandatory_roles = '';".into()),
        });
    }
    let lower = get(2) != "0";
    let lines: Vec<String> = send::rows(conn, &sql::show_grants()).await?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect();
    problems.extend(self::problems(&lines, expected, lower));
    Ok(Reach { problems, lines, lower })
}

/// The databases and tables an account may see: those of the chosen tables, and for the
/// writer the database chopmark and its two tables.
#[derive(Clone, Debug, Default)]
pub struct Visible {
    pub schemas: Vec<String>,
    pub tables: Vec<(String, String)>,
}

pub fn reader_visible(tables: &[TableSettings]) -> Visible {
    let mut v = Visible::default();
    for t in tables {
        if !v.schemas.contains(&t.schema) {
            v.schemas.push(t.schema.clone());
        }
        v.tables.push((t.schema.clone(), t.name.clone()));
    }
    v
}

pub fn writer_visible(tables: &[TableSettings]) -> Visible {
    let mut v = reader_visible(tables);
    v.schemas.push("chopmark".into());
    v.tables.push(("chopmark".into(), "applied".into()));
    v.tables.push(("chopmark".into(), "installation".into()));
    v
}

/// What an account can see that it was not given, as problems (audit M4-5). `lower`: the
/// server compares names folded to lower case.
pub fn unseen_problems(seen: &super::conn::Seen, allowed: &Visible, lower: bool) -> Vec<Problem> {
    let f = |s: &str| if lower { s.to_lowercase() } else { s.to_string() };
    let why = "another account with the same user name at another host, the anonymous user (''), or a grant on every database can give it that, and its own SHOW GRANTS does not show it";
    let mut out = Vec::new();
    let mut extra_schemas: Vec<String> = Vec::new();
    for (schema, name) in &seen.tables {
        if !allowed.tables.iter().any(|(s, n)| f(s) == f(schema) && f(n) == f(name)) {
            extra_schemas.push(f(schema));
            out.push(Problem { line: None, text: format!("it can see {}, which init did not give it: {why}", super::sql::table_label(schema, name)), fix: None });
        }
    }
    for schema in &seen.schemas {
        if !allowed.schemas.iter().any(|s| f(s) == f(schema)) && !extra_schemas.contains(&f(schema)) {
            out.push(Problem { line: None, text: format!("it can see the database {}, which init did not give it: {why}", super::sql::shown_name(schema)), fix: None });
        }
    }
    for (schema, name) in &seen.routines {
        out.push(Problem { line: None, text: format!("it can see the routine {}, which init did not give it: {why}", super::sql::table_label(schema, name)), fix: None });
    }
    // performance_schema (audit M5-20): its statement history carries other sessions' SQL text,
    // the values in it, and the seal of a marker row an apply is inserting.
    // What is said is what was read (ruling R4-8, review R6b-16): which tables the account can
    // read, not why. EVERY_ACCOUNT_SEES was measured on MySQL 26.10; a server that shows every
    // account more would be refused here with the same, true, sentence.
    let extra: Vec<String> = seen.performance.iter().filter(|name| !EVERY_ACCOUNT_SEES.iter().any(|t| t.eq_ignore_ascii_case(name))).map(|name| format!("performance_schema.{}", super::sql::shown_name(name))).collect();
    if !extra.is_empty() {
        out.push(Problem {
            line: None,
            text: format!(
                "this account can read these performance_schema tables, which Chopmark does not expect: {} (it expects only the {} that MySQL 26.10 shows an account with no privilege on performance_schema; statement history there holds other sessions' SQL text)",
                extra.join(", "),
                EVERY_ACCOUNT_SEES.len()
            ),
            fix: None,
        });
    }
    out
}

/// The tables of performance_schema that MySQL 26.10 shows an account with no grant on it
/// (measured: a fresh account's information_schema.TABLES). Any other one was granted.
pub const EVERY_ACCOUNT_SEES: [&str; 10] = [
    "global_status",
    "global_variable_attributes",
    "global_variables",
    "persisted_variables",
    "processlist",
    "session_account_connect_attrs",
    "session_status",
    "session_variables",
    "variables_info",
    "variables_metadata",
];

/// Each UPDATE column granted on a table, checked against the table as it is now (audit M2-9):
/// it must exist, be in no index and not be generated.
pub fn column_problems(lines: &[String], shapes: &[super::catalog::TableShape], lower: bool) -> Vec<Problem> {
    let mut out = Vec::new();
    for (object, grantee, columns) in update_columns(lines) {
        // Names compared as the server stores them (audit M5-21).
        let Some(info) = shapes.iter().find(|i| fold(&qualified(&i.schema, &i.name), lower) == fold(&object, lower)) else { continue };
        let label = super::sql::table_label(&info.schema, &info.name);
        for column in columns {
            // Column names are compared without case in MySQL: a grant on `v` holds for a
            // column renamed to `V` (audit M5-28).
            let found = info.column(&column).or_else(|| info.columns.iter().find(|c| c.name.to_lowercase() == column.to_lowercase()));
            let why = match found {
                None => "which the table no longer has",
                Some(c) if c.generated() => "which MySQL generates",
                Some(c) if info.index_reason(&c.name) == Some(super::catalog::INDEXED) => "which is part of an index now: MySQL would let the writer change a column Chopmark never writes, and a foreign key of a table Chopmark was not given could carry that change on",
                // Ruling H1: a column an index is computed from counts as part of one.
                Some(c) if info.indexed(&c.name) => "which counts as part of an index now (an indexed virtual generated column or an index expression is computed from it, or Chopmark could not read such an expression): MySQL would let the writer change a column Chopmark never writes",
                Some(_) => continue,
            };
            out.push(Problem {
                line: None,
                text: format!("it may update column {} of {label}, {why}", super::sql::shown_name(&column)),
                fix: Some(format!("REVOKE UPDATE ({}) ON {object} FROM {grantee};", super::sql::quote(&column))),
            });
        }
    }
    out
}

/// What an account can see about itself (audit M4), on its own connection: who MySQL says it
/// is (no proxy), its role state and SHOW GRANTS, what it can see, and its UPDATE columns
/// against `shapes` (the tables as they are now). Problems, each with its fix where there is one.
pub async fn self_check(conn: &mut Conn, user: &str, expected: &Expected, allowed: &Visible, shapes: &[super::catalog::TableShape]) -> Result<Vec<Problem>, WireError> {
    let mut problems = Vec::new();
    let me = super::conn::identity(conn).await?;
    if let Some(why) = me.surprise(user) {
        problems.push(Problem { line: None, text: why, fix: None });
    }
    let reach = check(conn, expected).await?;
    problems.extend(reach.problems);
    let seen = super::conn::seen(conn).await?;
    problems.extend(unseen_problems(&seen, allowed, seen.lower_case_names));
    problems.extend(column_problems(&reach.lines, shapes, reach.lower));
    Ok(problems)
}

/// The writer's check before an apply, on the apply's connection before its transaction begins:
/// `self_check` with the change's table as it is now, then whether the writer may update each
/// column the apply would write. A sentence, or None.
pub async fn before_apply(conn: &mut Conn, engine: &super::engine::MySqlEngine, change: &crate::model::Change) -> Result<Option<String>, WireError> {
    // A table changed since the review is the apply's to judge (stale): its columns are checked
    // here only while the table is as reviewed.
    let reviewed = super::preview::RecordShape::from_record(&change.shape).ok().map(|r| r.table);
    let info = super::catalog::read_table(conn, &change.table.schema, &change.table.name).await?.filter(|now| reviewed.as_ref().is_some_and(|r| super::catalog::shape_difference(r, now).is_none()));
    let shapes: Vec<super::catalog::TableShape> = info.iter().cloned().collect();
    // What the writer lacks makes the apply fail later, in its own steps, which judge an earlier
    // attempt first (marker first); only what it holds or sees beyond its grants stops it here.
    let problems: Vec<Problem> = self_check(conn, &engine.roles.writer, &engine.writer_expected, &engine.writer_visible, &shapes).await?.into_iter().filter(|p| !p.text.starts_with("the account lacks")).collect();
    let earlier = if change.attempt.is_some() { ". Chopmark could not check whether an earlier attempt applied this change" } else { "" };
    if !problems.is_empty() {
        return Ok(Some(format!("{}{earlier}", sentence(&engine.roles.writer, &problems))));
    }
    let (Some(info), Action::Update) = (info, change.action()) else { return Ok(None) };
    // The columns apply writes: those asked, and each one MySQL sets by itself on update.
    let reach = check(conn, &engine.writer_expected).await?;
    let object = fold(&qualified(&info.schema, &info.name), reach.lower);
    // SHOW GRANTS prints the table as the server stores it: in lower case where
    // lower_case_table_names is 1 or 2 (audit M5-21, PD-1).
    let granted: Vec<String> = update_columns(&reach.lines).into_iter().filter(|(o, _, _)| fold(o, reach.lower) == object).flat_map(|(_, _, c)| c).collect();
    let mut wanted: Vec<&str> = change.rows.iter().flat_map(|r| r.asked.keys().map(String::as_str)).collect();
    wanted.extend(info.auto_updated().into_iter().filter(|c| change.columns.iter().any(|x| x.name == *c)));
    let updatable = updatable_columns(&info);
    if let Some(column) = wanted.into_iter().find(|c| updatable.iter().any(|u| u == c) && !granted.iter().any(|g| g.to_lowercase() == c.to_lowercase())) {
        return Ok(Some(format!(
            "Chopmark's writer may not update column {} of {}: init granted UPDATE only on the columns the table had when it ran, and this one is not among them{earlier}. Run chopmark init --replace (with the same --dir) to grant it",
            crate::refusal::json_string(column),
            super::sql::table_label(&info.schema, &info.name)
        )));
    }
    Ok(None)
}

/// The problems in one sentence, with each line, as an agent's refusal or a status says them.
pub fn sentence(account: &str, problems: &[Problem]) -> String {
    let texts: Vec<String> = problems.iter().map(|p| p.text.clone()).collect();
    let fixes: Vec<String> = problems.iter().filter_map(|p| p.fix.clone()).collect();
    let mut out = format!("Chopmark's account {account} can reach more or less than init grants it: {}", texts.join("; "));
    if !fixes.is_empty() {
        out.push_str(&format!(". An administrator can put that right with: {}", fixes.join(" ")));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(name: &str, actions: &[Action]) -> TableSettings {
        TableSettings { schema: "app".into(), name: name.into(), actions: Some(actions.to_vec()), sequences: vec![] }
    }

    fn writer_lines() -> Vec<String> {
        vec![
            "GRANT USAGE ON *.* TO `chopmark_writer`@`localhost`".into(),
            "GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`chosen` TO `chopmark_writer`@`localhost`".into(),
            "GRANT SELECT, TRIGGER ON `app`.`legacy` TO `chopmark_writer`@`localhost`".into(),
            "GRANT SELECT, INSERT, TRIGGER ON `chopmark`.`applied` TO `chopmark_writer`@`localhost`".into(),
            "GRANT SELECT, TRIGGER ON `chopmark`.`installation` TO `chopmark_writer`@`localhost`".into(),
        ]
    }

    #[test]
    fn the_grants_init_made_pass_and_each_extra_one_is_refused_with_its_revoke() {
        // MY-ACC-02, MY-ACC-03 (A27).
        let expected = writer_expected(&[table("chosen", &[Action::Update, Action::Insert]), table("legacy", &[])]);
        assert_eq!(problems(&writer_lines(), &expected, false), vec![]);
        let cases: [(&str, &str); 7] = [
            (
                "GRANT SELECT, INSERT, UPDATE (`v`), DELETE, TRIGGER ON `app`.`chosen` TO `chopmark_writer`@`localhost`",
                "REVOKE DELETE ON `app`.`chosen` FROM `chopmark_writer`@`localhost`;",
            ),
            ("GRANT SELECT ON `app`.`other` TO `chopmark_writer`@`localhost`", "REVOKE SELECT ON `app`.`other` FROM `chopmark_writer`@`localhost`;"),
            ("GRANT SELECT ON `app`.* TO `chopmark_writer`@`localhost`", "REVOKE SELECT ON `app`.* FROM `chopmark_writer`@`localhost`;"),
            ("GRANT SELECT ON *.* TO `chopmark_writer`@`localhost`", "REVOKE SELECT ON *.* FROM `chopmark_writer`@`localhost`;"),
            ("GRANT SELECT (`v`) ON `app`.`other` TO `chopmark_writer`@`localhost`", "REVOKE SELECT (`v`) ON `app`.`other` FROM `chopmark_writer`@`localhost`;"),
            (
                "GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`chosen` TO `chopmark_writer`@`localhost` WITH GRANT OPTION",
                "REVOKE GRANT OPTION ON `app`.`chosen` FROM `chopmark_writer`@`localhost`;",
            ),
            ("GRANT `readers_club`@`%` TO `chopmark_writer`@`localhost`", "REVOKE `readers_club`@`%` FROM `chopmark_writer`@`localhost`;"),
        ];
        for (line, revoke) in cases {
            let mut lines = writer_lines();
            if line.contains(" ON `app`.`chosen` TO ") {
                lines[1] = line.to_string();
            } else if line.starts_with("GRANT SELECT ON *.* ") {
                lines[0] = line.to_string();
            } else {
                lines.push(line.to_string());
            }
            let found = problems(&lines, &expected, false);
            assert!(found.iter().any(|p| p.fix.as_deref() == Some(revoke) && p.line.as_deref() == Some(line)), "{line}: {found:?}");
        }
        // A dynamic privilege has a line of its own (FACT-09 forms).
        let mut lines = writer_lines();
        lines.push("GRANT SYSTEM_VARIABLES_ADMIN ON *.* TO `chopmark_writer`@`localhost`".into());
        assert_eq!(problems(&lines, &expected, false)[0].fix.as_deref(), Some("REVOKE SYSTEM_VARIABLES_ADMIN ON *.* FROM `chopmark_writer`@`localhost`;"));
        // A missing TRIGGER is named, with why it is needed (MY-VIS-01).
        let mut lines = writer_lines();
        lines[2] = "GRANT SELECT ON `app`.`legacy` TO `chopmark_writer`@`localhost`".into();
        let found = problems(&lines, &expected, false);
        assert!(found[0].text.contains("TRIGGER ON `app`.`legacy`") && found[0].text.contains("see"), "{found:?}");
        // Where the server keeps names in lower case, `app`.`upper` is `app`.`Upper`.
        let upper = writer_expected(&[table("Upper", &[Action::Update])]);
        let lines = vec![
            "GRANT USAGE ON *.* TO `w`@`localhost`".to_string(),
            "GRANT SELECT, UPDATE (`v`), TRIGGER ON `app`.`upper` TO `w`@`localhost`".into(),
            "GRANT SELECT, INSERT, TRIGGER ON `chopmark`.`applied` TO `w`@`localhost`".into(),
            "GRANT SELECT, TRIGGER ON `chopmark`.`installation` TO `w`@`localhost`".into(),
        ];
        assert_eq!(problems(&lines, &upper, true), vec![]);
        assert!(!problems(&lines, &upper, false).is_empty());
        // A backtick in a name does not end it early.
        assert_eq!(split_outside("SELECT ON `a`` ON ``b` TO x", " ON "), Some(("SELECT".into(), "`a`` ON ``b` TO x".into())));
    }

    #[test]
    fn m2_9_update_is_granted_by_column_and_a_table_wide_update_is_refused_with_the_columns_put_back() {
        let expected = writer_expected(&[table("t", &[Action::Update, Action::Insert])]);
        assert_eq!(expected.columns, vec!["`app`.`t`".to_string()]);
        let base = |t_line: &str| {
            vec![
                "GRANT USAGE ON *.* TO `w`@`localhost`".to_string(),
                t_line.to_string(),
                "GRANT SELECT, INSERT, TRIGGER ON `chopmark`.`applied` TO `w`@`localhost`".into(),
                "GRANT SELECT, TRIGGER ON `chopmark`.`installation` TO `w`@`localhost`".into(),
            ]
        };
        let ok = base("GRANT SELECT, INSERT, UPDATE (`note`, `st``amp`), TRIGGER ON `app`.`t` TO `w`@`localhost`");
        assert_eq!(problems(&ok, &expected, false), vec![]);
        assert_eq!(update_columns(&ok), vec![("`app`.`t`".to_string(), "`w`@`localhost`".to_string(), vec!["note".to_string(), "st`amp".to_string()])]);
        let wide = base("GRANT SELECT, INSERT, UPDATE, UPDATE (`note`), TRIGGER ON `app`.`t` TO `w`@`localhost`");
        let found = problems(&wide, &expected, false);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].fix.as_deref(), Some("REVOKE UPDATE ON `app`.`t` FROM `w`@`localhost`; GRANT UPDATE (`note`) ON `app`.`t` TO `w`@`localhost`;"));
        let old = base("GRANT SELECT, INSERT, UPDATE, TRIGGER ON `app`.`t` TO `w`@`localhost`");
        let found = problems(&old, &expected, false);
        // Audit M5-75: table-wide UPDATE covers the columns, so it is no lack; it is named as a
        // grant init now does not make, with the way back.
        assert!(!found.iter().any(|p| p.text.contains("lacks UPDATE on the columns")), "{found:?}");
        assert!(found.iter().any(|p| p.fix.as_deref().is_some_and(|f| f.starts_with("REVOKE UPDATE ON `app`.`t` FROM `w`@`localhost`; Then run chopmark init --replace"))), "{found:?}");
        // A column grant of another privilege is still refused.
        let select_col = base("GRANT SELECT, INSERT, SELECT (`note`), UPDATE (`note`), TRIGGER ON `app`.`t` TO `w`@`localhost`");
        assert!(problems(&select_col, &expected, false).iter().any(|p| p.fix.as_deref() == Some("REVOKE SELECT (`note`) ON `app`.`t` FROM `w`@`localhost`;")));
        assert_eq!(update_on(&["stamp".into(), "Note".into(), "note".into()]), "UPDATE (`Note`, `note`, `stamp`)");
        assert_eq!(writer_grant(&[Action::Update, Action::Insert], &["v".into()]), "SELECT, TRIGGER, UPDATE (`v`), INSERT");
    }

    #[test]
    fn m4_12_only_grants_init_makes_are_init_shaped() {
        for line in [
            "GRANT USAGE ON *.* TO `w`@`localhost`",
            "GRANT SELECT, UPDATE ON `app`.`t` TO `w`@`localhost`",
            "GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`t` TO `w`@`localhost`",
        ] {
            assert!(shaped_like_init(line), "{line}");
        }
        for line in [
            "GRANT BACKUP_ADMIN ON *.* TO `w`@`localhost`",
            "GRANT SELECT ON *.* TO `w`@`localhost`",
            "GRANT SELECT ON `app`.* TO `w`@`localhost`",
            "GRANT SELECT ON `app`.`t` TO `w`@`localhost` WITH GRANT OPTION",
            "GRANT DELETE ON `app`.`t` TO `w`@`localhost`",
            "GRANT EXECUTE ON PROCEDURE `app`.`p` TO `w`@`localhost`",
            "GRANT `r`@`%` TO `w`@`localhost`",
            "GRANT PROXY ON `x`@`localhost` TO `w`@`localhost`",
            "GRANT SELECT (`v`) ON `app`.`t` TO `w`@`localhost`",
        ] {
            assert!(!shaped_like_init(line), "{line}");
        }
    }

    #[test]
    fn m5_21_m5_28_m5_75_column_grants_are_compared_as_the_server_stores_names() {
        let shape = |schema: &str, name: &str, cols: &[&str], indexed: &[&str]| super::super::catalog::TableShape {
            schema: schema.into(),
            name: name.into(),
            kind: "BASE TABLE".into(),
            engine: Some("InnoDB".into()),
            create_options: String::new(),
            columns: cols
                .iter()
                .map(|c| super::super::catalog::ColumnShape {
                    name: c.to_string(),
                    column_type: "varchar(20)".into(),
                    data_type: "varchar".into(),
                    nullable: true,
                    default: None,
                    extra: String::new(),
                    generation: None,
                    charset: None,
                    collation: None,
                })
                .collect(),
            primary_key: vec!["id".into()],
            indexes: indexed.iter().map(|c| super::super::catalog::IndexShape { name: format!("i_{c}"), unique: false, parts: vec![c.to_string()], prefixes: vec![None], kinds: Vec::new() }).collect(),
            keys: vec![],
            referenced_by: vec![],
            triggers: vec![],
            checks: vec![],
            index_sources: vec![],
            index_sources_unread: false,
        };
        let line = |object: &str, cols: &str| format!("GRANT SELECT, INSERT, UPDATE ({cols}), TRIGGER ON {object} TO `chopmark_writer`@`localhost`");
        // M5-21: SHOW GRANTS prints app.Upper as `app`.`upper` where names are kept in lower case.
        let upper = shape("app", "Upper", &["id", "v", "w"], &["id", "w"]);
        let found = column_problems(&[line("`app`.`upper`", "`v`, `w`")], std::slice::from_ref(&upper), true);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(found[0].text.contains("column w of app.`Upper`, which is part of an index now"), "{found:?}");
        assert!(column_problems(&[line("`app`.`upper`", "`v`, `w`")], std::slice::from_ref(&upper), false).is_empty(), "not folded where names are compared as given");
        // M5-28: a column renamed by case only is still the column.
        let renamed = shape("app", "t4", &["id", "V"], &["id"]);
        assert!(column_problems(&[line("`app`.`t4`", "`v`")], &[renamed], false).is_empty());
        // M5-75: UPDATE on the whole table is named as a grant init does not make, never as a lack.
        let expected = writer_expected(&[table("t2", &[Action::Update])]);
        let wide = vec![
            "GRANT USAGE ON *.* TO `chopmark_writer`@`localhost`".to_string(),
            "GRANT SELECT, INSERT, UPDATE, TRIGGER ON `app`.`t2` TO `chopmark_writer`@`localhost`".to_string(),
        ];
        let texts: Vec<String> = problems(&wide, &expected, false).into_iter().map(|p| p.text).collect();
        assert!(!texts.iter().any(|t| t.contains("lacks UPDATE on the columns")), "{texts:?}");
        assert!(texts.iter().any(|t| t.starts_with("UPDATE on every column of app.t2, where init now grants UPDATE only on the columns an update may write")), "{texts:?}");
        // M5-28: no UPDATE left on a table: the advice is init --replace.
        let none = vec!["GRANT USAGE ON *.* TO `chopmark_writer`@`localhost`".to_string(), "GRANT SELECT, INSERT, TRIGGER ON `app`.`t2` TO `chopmark_writer`@`localhost`".to_string()];
        let texts: Vec<String> = problems(&none, &expected, false).into_iter().map(|p| p.text).collect();
        assert!(texts.iter().any(|t| t.contains("lacks UPDATE on the columns") && t.contains("run chopmark init --replace")), "{texts:?}");
    }

    #[test]
    fn m5_20_the_performance_schema_tables_every_account_sees_are_not_named() {
        let seen = super::super::conn::Seen {
            schemas: vec!["app".into()],
            tables: vec![("app".into(), "t".into())],
            routines: vec![],
            performance: EVERY_ACCOUNT_SEES.iter().map(|t| t.to_ascii_uppercase()).chain(["events_statements_history_long".to_string(), "threads".to_string()]).collect(),
            lower_case_names: false,
        };
        let texts: Vec<String> = unseen_problems(&seen, &reader_visible(&[table("t", &[])]), false).into_iter().map(|p| p.text).collect();
        // One problem, which says what was read and claims no cause (ruling R4-8).
        assert_eq!(texts.len(), 1, "{texts:?}");
        assert!(texts[0].starts_with("this account can read these performance_schema tables, which Chopmark does not expect: performance_schema.events_statements_history_long, performance_schema.threads (it expects only the 10 that MySQL 26.10 shows"), "{texts:?}");
        for cause in ["which init did not give it", "anonymous user", "a grant on every database", "another account with the same user name"] {
            assert!(!texts[0].contains(cause), "{texts:?}");
        }
    }

    #[test]
    fn m4_5_what_an_account_sees_beyond_its_tables_is_named() {
        let allowed = writer_visible(&[table("t", &[Action::Update])]);
        let seen = |schemas: &[&str], tables: &[(&str, &str)], routines: &[(&str, &str)]| super::super::conn::Seen {
            schemas: schemas.iter().map(|s| s.to_string()).collect(),
            tables: tables.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
            routines: routines.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
            performance: EVERY_ACCOUNT_SEES.iter().map(|t| t.to_string()).collect(),
            lower_case_names: false,
        };
        let fine = seen(&["app", "chopmark"], &[("app", "t"), ("chopmark", "applied"), ("chopmark", "installation")], &[]);
        assert_eq!(unseen_problems(&fine, &allowed, false), vec![]);
        let more = seen(&["app", "chopmark", "hidden", "anon"], &[("app", "t"), ("app", "secret"), ("hidden", "h")], &[("app", "p")]);
        let texts: Vec<String> = unseen_problems(&more, &allowed, false).into_iter().map(|p| p.text).collect();
        assert!(texts.iter().any(|t| t.starts_with("it can see app.secret, which init did not give it")), "{texts:?}");
        assert!(texts.iter().any(|t| t.starts_with("it can see hidden.h")), "{texts:?}");
        assert!(texts.iter().any(|t| t.starts_with("it can see the database anon")), "{texts:?}");
        assert!(!texts.iter().any(|t| t.starts_with("it can see the database hidden")), "a database with a table named already: {texts:?}");
        assert!(texts.iter().any(|t| t.starts_with("it can see the routine app.p")), "{texts:?}");
        // Folded where the server compares names in lower case.
        let upper = seen(&["APP"], &[("APP", "T")], &[]);
        assert_eq!(unseen_problems(&upper, &reader_visible(&[table("t", &[])]), true), vec![]);
        assert_eq!(unseen_problems(&upper, &reader_visible(&[table("t", &[])]), false).len(), 1, "APP.T, its database not named twice");
        // Audit M5-20: a performance_schema table beyond those every account sees is named.
        let mut history = seen(&["app"], &[("app", "t")], &[]);
        history.performance.push("events_statements_history".into());
        let texts: Vec<String> = unseen_problems(&history, &reader_visible(&[table("t", &[])]), false).into_iter().map(|p| p.text).collect();
        assert_eq!(texts.len(), 1, "{texts:?}");
        assert!(texts[0].starts_with("this account can read these performance_schema tables, which Chopmark does not expect: performance_schema.events_statements_history (it expects only"), "{texts:?}");
        assert!(!texts[0].contains("which init did not give it") && !texts[0].contains("can give it that"), "{texts:?}");
    }

    #[test]
    fn the_reader_holds_select_on_the_chosen_tables_only() {
        let expected = reader_expected(&[table("chosen", &[Action::Update])]);
        let lines = vec!["GRANT USAGE ON *.* TO `r`@`localhost`".to_string(), "GRANT SELECT ON `app`.`chosen` TO `r`@`localhost`".into()];
        assert_eq!(problems(&lines, &expected, false), vec![]);
        let mut more = lines.clone();
        more.push("GRANT EXECUTE ON PROCEDURE `app`.`p` TO `r`@`localhost`".into());
        assert_eq!(problems(&more, &expected, false)[0].fix.as_deref(), Some("REVOKE EXECUTE ON PROCEDURE `app`.`p` FROM `r`@`localhost`;"));
    }
}
