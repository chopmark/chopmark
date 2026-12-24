// The tables whose rows say whether a change was applied (design section 18,
// finding 2). chopmark.applied holds the marker apply writes in the same
// transaction as the change; recovery reads it to decide a lost reply.
// chopmark.installation holds the id that tells this database from another.
// Both must be as init made them: ordinary, permanent, logged tables, with
// their columns, defaults, constraints and one primary key index, and no
// triggers, rules, row security or inheritance. An unlogged marker table is
// emptied by a crash while the change it records survives, and an empty table
// would then read as "not applied".
//
// init checks them inside its transaction, serve at every start, apply after
// taking a lock on chopmark.applied that no ALTER TABLE can pass until it
// commits, and recovery after taking a lock on it too; any difference refuses
// (recovery stays "unknown").
//
// The seal (ruling P2-2). From release 0.4.0 chopmark.applied has a last column,
// `mac` (text, nullable, no default), which init adds with ALTER TABLE ... ADD
// COLUMN IF NOT EXISTS: a table release 0.3.0 made gets it, and keeps its rows.
// Every marker row Chopmark writes into it carries the seal (`engine::marker_seal`),
// and a row is proof only as `apply::verdict` says (the seal is one witness of three). The check accepts exactly
// two shapes of chopmark.applied: release 0.3.0's, and the same with the seal
// column. Which one a table has, with what the configuration remembers, is the
// installation's `SealState` (ruling A3).

use crate::pg::{Cell, Conn, PgError};
use crate::term::{Line, quoted};

/// The catalog's description of both tables, one row each.
const QUERY: &str = r"
SELECT c.relname::pg_catalog.text, c.relkind::pg_catalog.text, c.relpersistence::pg_catalog.text,
       c.relrowsecurity OR c.relforcerowsecurity, c.relispartition,
       am.amname::pg_catalog.text,
       (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(t.tgname), ', ' ORDER BY t.tgname) FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid),
       (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(r.rulename), ', ' ORDER BY r.rulename) FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid),
       EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid),
       (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname) || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod)
               || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
               || COALESCE(' default ' || pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')
               || CASE WHEN a.attgenerated <> '' THEN ' generated' ELSE '' END
               || CASE WHEN a.attidentity <> '' THEN ' identity' ELSE '' END
               || CASE WHEN a.attcollation <> 0 AND a.attcollation <> 100 THEN ' collate ' || pg_catalog.quote_ident(co.collname) ELSE '' END,
               E'\n' ORDER BY a.attnum)
          FROM pg_catalog.pg_attribute a
          LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
       (SELECT pg_catalog.string_agg(pg_catalog.pg_get_constraintdef(con.oid), E'\n' ORDER BY pg_catalog.pg_get_constraintdef(con.oid))
          FROM pg_catalog.pg_constraint con WHERE con.conrelid = c.oid AND con.contype <> 'n'),
       (SELECT pg_catalog.string_agg(CASE WHEN i.indisprimary THEN 'primary key: ' ELSE '' END
               || pg_catalog.regexp_replace(pg_catalog.pg_get_indexdef(i.indexrelid), '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '),
               E'\n' ORDER BY 1)
          FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid),
       (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(sn.nspname) || '.' || pg_catalog.quote_ident(st.stxname), ', ' ORDER BY sn.nspname, st.stxname)
          FROM pg_catalog.pg_statistic_ext st JOIN pg_catalog.pg_namespace sn ON sn.oid = st.stxnamespace WHERE st.stxrelid = c.oid)
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
 WHERE n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation')
 ORDER BY 1";

/// How init makes a table: its columns (name, then type, not null, default), its
/// constraints, its indexes, as the query above describes them. `optional`: columns a table
/// may have or not, as described (the seal's, which release 0.3.0's table lacks).
struct Expected {
    name: &'static str,
    columns: &'static [&'static str],
    optional: &'static [&'static str],
    constraints: &'static str,
    indexes: &'static str,
}

const EXPECTED: [Expected; 2] = [
    Expected {
        name: "applied",
        columns: &[
            "change_id text not null",
            "digest text not null",
            "applied_at timestamp with time zone not null default now()",
            "approver text not null",
            "xact_id xid8 not null default pg_current_xact_id()",
        ],
        // The seal (ruling P2-2): nullable, no default, added last by init. A table made by
        // release 0.3.0 has none until init --replace adds it; any other kind is a difference.
        optional: &[SEAL_COLUMN],
        constraints: "PRIMARY KEY (change_id)",
        indexes: "primary key: CREATE UNIQUE INDEX ON chopmark.applied USING btree (change_id)",
    },
    Expected {
        name: "installation",
        columns: &["only_row boolean not null default true", "id text not null", "created_at timestamp with time zone not null default now()"],
        optional: &[],
        constraints: "CHECK (only_row)\nPRIMARY KEY (only_row)",
        indexes: "primary key: CREATE UNIQUE INDEX ON chopmark.installation USING btree (only_row)",
    },
];

/// One way a marker table differs from what init made, with the SQL that puts it right when there is one.
#[derive(Clone, Debug, PartialEq)]
pub struct Difference {
    pub text: String,
    pub fix: Option<String>,
}

fn cell(row: &[Cell], i: usize) -> String {
    row.get(i).cloned().flatten().unwrap_or_default()
}

/// Compares the catalog's rows (QUERY) with how init makes the tables.
pub fn differences(rows: &[Vec<Cell>]) -> Vec<Difference> {
    compare(rows, true)
}

/// As `differences`; a table that does not exist counts only when `missing_counts`.
fn compare(rows: &[Vec<Cell>], missing_counts: bool) -> Vec<Difference> {
    let mut out = Vec::new();
    let mut add = |text: String, fix: Option<String>| out.push(Difference { text, fix });
    for expected in &EXPECTED {
        let table = format!("chopmark.{}", expected.name);
        let Some(row) = rows.iter().find(|r| cell(r, 0) == expected.name) else {
            if missing_counts {
                add(format!("{table} is missing"), None);
            }
            continue;
        };
        if cell(row, 1) != "r" {
            add(format!("{table} is not an ordinary table"), None);
            continue;
        }
        match cell(row, 2).as_str() {
            "p" => {}
            "u" => add(
                format!("{table} is unlogged: a crash of the database server would empty it and keep the changes its rows record, and Chopmark would then read their absence as \"not applied\""),
                Some(format!("ALTER TABLE {table} SET LOGGED;")),
            ),
            other => add(format!("{table} is not a permanent table (persistence {other})"), None),
        }
        if cell(row, 3) == "t" {
            add(
                format!("{table} has row-level security enabled"),
                Some(format!("ALTER TABLE {table} DISABLE ROW LEVEL SECURITY; ALTER TABLE {table} NO FORCE ROW LEVEL SECURITY;")),
            );
        }
        if cell(row, 4) == "t" || cell(row, 8) == "t" {
            add(format!("{table} takes part in table inheritance or partitioning"), None);
        }
        let access_method = cell(row, 5);
        if access_method != "heap" {
            add(format!("{table} is stored by the access method {access_method}, not heap"), None);
        }
        let triggers = cell(row, 6);
        if !triggers.is_empty() {
            let fix = triggers.split(", ").map(|t| format!("DROP TRIGGER {t} ON {table};")).collect::<Vec<_>>().join(" ");
            add(format!("{table} has triggers ({triggers})"), Some(fix));
        }
        let rules = cell(row, 7);
        if !rules.is_empty() {
            let fix = rules.split(", ").map(|r| format!("DROP RULE {r} ON {table};")).collect::<Vec<_>>().join(" ");
            add(format!("{table} has rules ({rules})"), Some(fix));
        }
        let columns = cell(row, 9);
        let actual: Vec<(&str, &str)> = columns.lines().map(|l| l.split_once(' ').unwrap_or((l, ""))).collect();
        for want in expected.columns {
            let (name, description) = want.split_once(' ').unwrap_or((want, ""));
            match actual.iter().find(|(n, _)| *n == name) {
                None => add(format!("{table} has no column {name}"), None),
                Some((_, is)) if *is != description => add(format!("column {name} of {table} is \"{is}\", not \"{description}\""), None),
                Some(_) => {}
            }
        }
        // A column the table may lack: when it is there, it is exactly as init makes it.
        for want in expected.optional {
            let (name, description) = want.split_once(' ').unwrap_or((want, ""));
            if let Some((_, is)) = actual.iter().find(|(n, _)| *n == name)
                && *is != description
            {
                add(format!("column {name} of {table} is \"{is}\", not \"{description}\""), None);
            }
        }
        let known = |n: &str| expected.columns.iter().chain(expected.optional).any(|w| w.split_once(' ').is_some_and(|(wn, _)| wn == n));
        for (name, _) in actual.iter().filter(|(n, _)| !known(n)) {
            add(format!("{table} has a column Chopmark did not make: {name}"), Some(format!("ALTER TABLE {table} DROP COLUMN {name};")));
        }
        let constraints = cell(row, 10);
        if constraints != expected.constraints {
            add(format!("the constraints of {table} are ({}), not ({})", constraints.replace('\n', "; "), expected.constraints.replace('\n', "; ")), None);
        }
        let indexes = cell(row, 11);
        if indexes != expected.indexes {
            add(format!("the indexes of {table} are ({}), not ({})", indexes.replace('\n', "; "), expected.indexes.replace('\n', "; ")), None);
        }
        // Postgres folds the expressions of extended statistics when it plans a query on the
        // table, and init makes none (design section 23.16, S1).
        let statistics = cell(row, 12);
        if !statistics.is_empty() {
            let fix = statistics.split(", ").map(|x| format!("DROP STATISTICS {x};")).collect::<Vec<_>>().join(" ");
            add(
                format!("{table} has extended statistics ({statistics}): Postgres evaluates their expressions when it plans a query on the table, and init makes none"),
                Some(fix),
            );
        }
    }
    out
}

/// The seal column of chopmark.applied as the catalog query describes it (ruling P2-2).
const SEAL_COLUMN: &str = "mac text";

/// Whether chopmark.applied, as the catalog's rows (QUERY) describe it, has the seal column as
/// init makes it.
pub fn has_seal_column(rows: &[Vec<Cell>]) -> bool {
    rows.iter().find(|r| cell(r, 0) == "applied").is_some_and(|r| cell(r, 9).lines().any(|l| l == SEAL_COLUMN))
}

/// Whether chopmark.applied exists, as the catalog's rows describe it, without the seal column:
/// a table release 0.3.0 made, or one that lost the column.
fn applied_without_seal(rows: &[Vec<Cell>]) -> bool {
    rows.iter().any(|r| cell(r, 0) == "applied") && !has_seal_column(rows)
}

/// The installation's seal, from the marker table and the configuration (rulings P2-2, A3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealState {
    /// chopmark.applied has the seal column: new marker rows carry the seal.
    Sealed,
    /// No seal column, and this installation was never sealed: release 0.3.0's table, taken
    /// under the released rule until init --replace adds the column.
    NeverSealed,
    /// No seal column, and the configuration says this installation is sealed: the column was
    /// taken away. No row there is proof, and nothing is applied until it is back.
    Lost,
}

/// The seal state from whether chopmark.applied has the column now and whether the
/// configuration says this installation is sealed.
pub fn seal_state(has_column: bool, config_sealed: bool) -> SealState {
    match (has_column, config_sealed) {
        (true, _) => SealState::Sealed,
        (false, false) => SealState::NeverSealed,
        (false, true) => SealState::Lost,
    }
}

/// What serve says at start, and the Database page, on a chopmark.applied never sealed.
pub const UNSEALED: &str = "chopmark.applied has no column for Chopmark's seal, so the marker rows Chopmark writes now carry none and prove a change applied by their digest alone, as in release 0.3.0, until chopmark init --replace (with the same --dir) adds the column.";

/// What serve says at start, and the Database page, when a sealed installation's column is gone (A3).
pub const COLUMN_LOST: &str = "chopmark.applied has lost the column for Chopmark's seal, which this installation's marker rows carry, so Chopmark applies no change and takes no row there as proof until chopmark init --replace (with the same --dir) adds the column again.";

/// Why an approval applies nothing while the column is lost (A3). Known of this attempt only; it
/// starts with `words::SEAL_LOST_APPLY`, which the pages read.
pub const APPLY_LOST: &str = "Chopmark applies no change while chopmark.applied lacks the column for Chopmark's seal, which this installation's marker rows carry; run chopmark init --replace (with the same --dir) to add it again. This attempt wrote nothing.";

/// What serve and the Database page say in a seal state: one sentence, or nothing.
pub fn note(state: SealState) -> Option<&'static str> {
    match state {
        SealState::Sealed => None,
        SealState::NeverSealed => Some(UNSEALED),
        SealState::Lost => Some(COLUMN_LOST),
    }
}

/// How the marker tables differ from what init made, and whether chopmark.applied has the seal
/// column, as read on one connection.
pub struct Checked {
    pub differences: Vec<Difference>,
    pub seal_column: bool,
}

/// How the marker tables differ from what init made, read on this connection, and whether
/// chopmark.applied has the seal column.
pub async fn check(conn: &mut Conn) -> Result<Checked, PgError> {
    let rows = conn.catalog_query(QUERY, &[]).await?.rows;
    Ok(Checked { differences: differences(&rows), seal_column: has_seal_column(&rows) })
}

/// Locks the marker tables that exist, chopmark.applied in `applied_mode` and
/// chopmark.installation in ACCESS SHARE mode, and checks both from the catalogs, before
/// either is read (design section 23.17, T4): Postgres plans a query on a table with its
/// extended statistics, whose expressions it folds, so a marker table is read only once
/// it is known to be as init made it. The locks keep ALTER TABLE out until the
/// transaction ends; CREATE STATISTICS is not kept out by them (design section 23.16, S4).
pub async fn lock_and_check(conn: &mut Conn, applied_mode: &str) -> Result<Checked, PgError> {
    let present = conn
        .catalog_query(
            "SELECT c.relname::pg_catalog.text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation') AND c.relkind = 'r' ORDER BY 1",
            &[],
        )
        .await?;
    for row in &present.rows {
        let statement = match cell(row, 0).as_str() {
            "applied" => format!("LOCK TABLE chopmark.applied IN {applied_mode} MODE"),
            _ => "LOCK TABLE chopmark.installation IN ACCESS SHARE MODE".to_string(),
        };
        conn.execute(&statement).await?;
    }
    check(conn).await
}

/// The owners of the chopmark schema and of the marker tables that exist.
const OWNERS: &str = "
SELECT 'schema', n.nspname::pg_catalog.text, pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text
  FROM pg_catalog.pg_namespace n WHERE n.nspname = 'chopmark'
UNION ALL
SELECT 'table', c.relname::pg_catalog.text, pg_catalog.pg_get_userbyid(c.relowner)::pg_catalog.text
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation')
ORDER BY 1, 2";

/// What init reads of the marker tables before it runs anything on them.
pub struct BeforeInit {
    pub differences: Vec<Difference>,
    /// chopmark.applied exists without the seal column: a table release 0.3.0 made, or one
    /// that lost the column, which init's ALTER TABLE puts back.
    pub applied_without_seal: bool,
    /// What exists already: "chopmark" for the schema, "applied", "installation".
    pub present: Vec<String>,
}

impl BeforeInit {
    /// What exists already, or init's refusal when something of it is not as init makes it.
    pub fn refuse(self) -> Result<Vec<String>, crate::term::Refusal> {
        if self.differences.is_empty() { Ok(self.present) } else { Err(crate::term::Refusal(before_init_refusal(&self.differences))) }
    }
}

/// Before init runs any statement that reads or writes them (design section 22.11): a
/// `chopmark` schema that exists must be the operator's, and each marker table that exists
/// must be the operator's and as init makes it. Only the catalogs are read, so nothing of
/// what another role may have left there runs. What does not exist yet is no difference.
/// No SQL is offered: what is there was made by someone else. Names are shown with their
/// control characters as tokens (`term::quoted`), for the terminal and the agent alike.
/// From the same reads: whether chopmark.applied exists without the seal column.
pub async fn check_before_init(conn: &mut Conn, operator: &str) -> Result<BeforeInit, PgError> {
    let owners = conn.catalog_query(OWNERS, &[]).await?.rows;
    if owners.is_empty() {
        return Ok(BeforeInit { differences: Vec::new(), applied_without_seal: false, present: Vec::new() });
    }
    let mut out = Vec::new();
    for r in &owners {
        let (kind, name, owner) = (cell(r, 0), cell(r, 1), cell(r, 2));
        if owner != operator {
            let what = if kind == "schema" {
                format!("the schema {}", quoted(&name))
            } else {
                format!("the table {}.{}", quoted("chopmark"), quoted(&name))
            };
            out.push(Difference { text: format!("{what} is owned by {}, not by {}, the role running init", quoted(&owner), quoted(operator)), fix: None });
        }
    }
    let rows = conn.catalog_query(QUERY, &[]).await?.rows;
    out.extend(compare(&rows, false).into_iter().map(|d| Difference { text: d.text, fix: None }));
    let present = owners.iter().map(|r| cell(r, 1)).collect();
    Ok(BeforeInit { differences: out, applied_without_seal: applied_without_seal(&rows), present })
}

/// `check_before_init` inside init's transaction (design section 31.1). When something
/// differs, the grants of other roles are named with it.
pub async fn check_in_init(conn: &mut Conn, operator: &str, own: (&str, &str)) -> Result<BeforeInit, PgError> {
    let mut found = check_before_init(conn, operator).await?;
    if !found.differences.is_empty() {
        // PUBLIC's grants are left out: init's SQL has not taken them away yet.
        let grants = other_grants(conn, operator, own, &found.present, false).await?;
        found.differences.extend(grants.differences);
    }
    Ok(found)
}

/// Every grant on the chopmark schema, the marker tables and their columns: what it is on
/// ("schema" or "table", its name, the column or empty), the grantee's OID and name (0 is
/// PUBLIC), the privilege, whether with grant option, and whether the owner's default
/// privileges give the same, for every schema and for this one.
const GRANTS: &str = "
SELECT o.kind, o.name, o.col, a.grantee::pg_catalog.text, COALESCE(r.rolname::pg_catalog.text, ''), a.privilege_type::pg_catalog.text, a.is_grantable,
       EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) x
                WHERE d.defaclrole = o.owner AND d.defaclobjtype = o.objtype AND d.defaclnamespace = 0
                  AND x.grantee = a.grantee AND x.privilege_type = a.privilege_type),
       EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) x
                WHERE d.defaclrole = o.owner AND d.defaclobjtype = o.objtype AND d.defaclnamespace = o.nsp
                  AND x.grantee = a.grantee AND x.privilege_type = a.privilege_type)
  FROM (
    SELECT 'schema' AS kind, n.nspname::pg_catalog.text AS name, '' AS col, n.nspacl AS acl, n.nspowner AS owner, 'n'::pg_catalog.\"char\" AS objtype, n.oid AS nsp
      FROM pg_catalog.pg_namespace n WHERE n.nspname = 'chopmark'
    UNION ALL
    SELECT 'table', c.relname::pg_catalog.text, '', c.relacl, c.relowner, 'r'::pg_catalog.\"char\", n.oid
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation')
    UNION ALL
    SELECT 'table', c.relname::pg_catalog.text, t.attname::pg_catalog.text, t.attacl, c.relowner, 'c'::pg_catalog.\"char\", n.oid
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute t ON t.attrelid = c.oid AND NOT t.attisdropped
     WHERE n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation')
  ) o
 CROSS JOIN LATERAL pg_catalog.aclexplode(o.acl) a
  LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
 ORDER BY 1, 2, 3, 5, 4, 6";

/// The grants init refuses, and what its refusal says of them besides.
pub struct OtherGrants {
    pub differences: Vec<Difference>,
    /// They let a role read the marker tables, and nothing else (SELECT, with or without USAGE).
    read_only: bool,
    /// What else the offered change of the operator's default privileges reaches, or empty.
    also: String,
    /// A REVOKE offered has CASCADE.
    cascade: bool,
}

impl OtherGrants {
    /// What the SQL offered takes away besides the rights listed, in sentences, or empty.
    pub fn besides(&self) -> String {
        let mut out = String::new();
        if !self.also.is_empty() {
            out.push_str(&format!(" A right above comes from a default of the role running init. Revoking that default, as below, also takes it away for {}.", self.also));
        }
        if self.cascade {
            out.push_str(" Where a statement below ends in CASCADE, it also takes away what that role granted to others.");
        }
        out
    }
}

/// The grants on the chopmark schema and the marker tables that init refuses (design section
/// 22.11), read on this connection. `present`: what was there before init's SQL. `public`:
/// whether PUBLIC's grants count.
pub async fn other_grants(conn: &mut Conn, operator: &str, own: (&str, &str), present: &[String], public: bool) -> Result<OtherGrants, PgError> {
    let rows = conn.catalog_query(GRANTS, &[]).await?.rows;
    Ok(refused_grants(&rows, operator, own, present, public))
}

/// Whether init gives this right to the writer of an installation, and the name has the form
/// init gives a writer: another installation in the same database (another --role-prefix).
/// Init gives a reader nothing here.
fn of_another_installation(role: &str, kind: &str, name: &str, column: &str, privilege: &str, grantable: bool) -> bool {
    let named = role.strip_suffix("_writer").is_some_and(|prefix| !prefix.is_empty()) && crate::sql::quote_own_name(role).is_ok();
    let given = if kind == "schema" {
        crate::privileges::expected_schema(role, ("", role), name, &[])
    } else {
        crate::privileges::expected(role, ("", role), "chopmark", name, &[])
    };
    named && column.is_empty() && !grantable && given.contains(privilege)
}

/// The rows of GRANTS that init refuses, one difference for each role, object and column. The
/// operator's own, and those of this installation's two roles (which `privileges::check`
/// judges), are not among them.
fn refused_grants(rows: &[Vec<Cell>], operator: &str, own: (&str, &str), present: &[String], public: bool) -> OtherGrants {
    let yes = |r: &[Cell], i: usize| cell(r, i) == "t";
    let mut groups: Vec<([String; 5], Vec<&Vec<Cell>>)> = Vec::new();
    for r in rows {
        let [kind, name, column, oid, role, privilege] = [0, 1, 2, 3, 4, 5].map(|i| cell(r, i));
        let everyone = oid == "0";
        let passed = if everyone {
            !public
        } else {
            role == operator || role == own.0 || role == own.1 || of_another_installation(&role, &kind, &name, &column, &privilege, yes(r, 6))
        };
        if passed {
            continue;
        }
        let key = [kind, name, column, oid, role];
        match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, held)) => held.push(r),
            None => groups.push((key, vec![r])),
        }
    }
    let quote = |name: &str| crate::sql::quote_unseen(&crate::sql::Ident::from_catalog(name.to_string()));
    let mut out = Vec::new();
    for ([kind, name, column, oid, role], held) in &groups {
        let (who, to) = match (oid.as_str(), role.as_str()) {
            ("0", _) => ("PUBLIC (every role)".to_string(), "PUBLIC".to_string()),
            (oid, "") => (format!("the role with OID {oid}"), String::new()),
            (_, role) => (crate::sql::shown_name_unseen(role), quote(role)),
        };
        let words: Vec<String> = held.iter().map(|r| if yes(r, 6) { format!("{} (with grant option)", cell(r, 5)) } else { cell(r, 5) }).collect();
        let object = match (kind.as_str(), column.as_str()) {
            ("schema", _) => format!("the schema {}", quoted(name)),
            (_, "") => format!("chopmark.{name}"),
            (_, column) => format!("the column {} of chopmark.{name}", quoted(column)),
        };
        let mut fixes = Vec::new();
        if !to.is_empty() {
            // What was not there before this SQL is gone with the rollback, and so is the grant.
            if present.contains(name) {
                let list: Vec<String> = held.iter().map(|r| if column.is_empty() { cell(r, 5) } else { format!("{} ({})", cell(r, 5), quote(column)) }).collect();
                let on = if kind == "schema" { "SCHEMA chopmark".to_string() } else { format!("TABLE chopmark.{name}") };
                let cascade = if held.iter().any(|r| yes(r, 6)) { " CASCADE" } else { "" };
                fixes.push(format!("REVOKE {} ON {on} FROM {to}{cascade};", list.join(", ")));
            }
            for (i, within) in [(7, ""), (8, " IN SCHEMA chopmark")] {
                let list: Vec<String> = held.iter().filter(|r| yes(r, i)).map(|r| cell(r, 5)).collect();
                if !list.is_empty() {
                    let kinds = if kind == "schema" { "SCHEMAS" } else { "TABLES" };
                    fixes.push(format!("ALTER DEFAULT PRIVILEGES FOR ROLE {}{within} REVOKE {} ON {kinds} FROM {to};", quote(operator), list.join(", ")));
                }
            }
        }
        out.push(Difference { text: format!("{who} holds {} on {object}", words.join(", ")), fix: (!fixes.is_empty()).then(|| fixes.join(" ")) });
    }
    let held = |privilege: &str| groups.iter().flat_map(|(_, rows)| rows).any(|r| cell(r, 5) == privilege);
    let read_only = held("SELECT") && groups.iter().flat_map(|(_, rows)| rows).all(|r| ["SELECT", "USAGE"].contains(&cell(r, 5).as_str()));
    let default = |i: usize, kind: &str| groups.iter().any(|(k, rows)| k[0] == kind && rows.iter().any(|r| yes(r, i)));
    let mut also = Vec::new();
    if default(7, "schema") {
        also.push("every other schema the role running init makes later");
    }
    if default(7, "table") {
        also.push("every other table the role running init makes later");
    } else if default(8, "table") {
        also.push("any other table the role running init makes later in the schema chopmark");
    }
    let cascade = out.iter().any(|d| d.fix.as_ref().is_some_and(|f| f.contains(" CASCADE;")));
    OtherGrants { differences: out, read_only, also: also.join(", and for "), cascade }
}

/// What init says, after rolling its SQL back, when another role holds a right on the marker
/// schema or tables.
pub fn grants_refusal(grants: &OtherGrants) -> Vec<Line> {
    let (texts, mut fixes) = parts(&grants.differences);
    fixes.dedup();
    let mut after = if grants.read_only {
        "With this a role can read the installation id or the rows of applied changes, not change them or add code. init refuses it all the same: only the role running init and Chopmark's own roles may hold a right there."
    } else {
        "With such a right a role can add code that runs as the role running init, or read or write what Chopmark relies on. Only the role running init and Chopmark's own roles may hold one."
    }
    .to_string();
    after.push_str(" Nothing was changed: the SQL was rolled back.");
    after.push_str(&grants.besides());
    crate::term::listed_error(
        "Another role holds a right on the schema \"chopmark\" or on a table in it.",
        &texts,
        &after,
        if fixes.is_empty() { "" } else { "Take the rights away, then run init again:" },
        &fixes,
    )
}

/// What init says, running nothing, when a chopmark schema made before it is not as
/// init would make it (design section 22.11). No SQL is offered.
pub fn before_init_refusal(differences: &[Difference]) -> Vec<Line> {
    let (texts, _) = parts(differences);
    crate::term::listed_error(
        "A \"chopmark\" schema exists in this database already, and init will not run anything on it.",
        &texts,
        "It is not as init would make it, and code left in it (a trigger, a rule, a default, a view) would run as the role running init. Nothing was changed.",
        "Drop it, or choose another database.",
        &[],
    )
}

/// The differences in one sentence, for a refusal, a status or an error.
pub fn sentence(differences: &[Difference]) -> String {
    let texts: Vec<&str> = differences.iter().map(|d| d.text.as_str()).collect();
    let fixes: Vec<&str> = differences.iter().filter_map(|d| d.fix.as_deref()).collect();
    let mut out = format!(
        "the tables chopmark.applied and chopmark.installation must be as init made them (ordinary, logged tables with their columns and constraints, and no triggers, rules or row security), because whether a change was applied is read from them: {}",
        texts.join("; ")
    );
    if !fixes.is_empty() {
        out.push_str(&format!(". An administrator can put that right with: {}", fixes.join(" ")));
    }
    out
}

/// What init says, after rolling its SQL back, when the marker tables differ.
/// `besides`: what the SQL offered for the grants among them also takes away.
pub fn init_refusal(differences: &[Difference], besides: &str) -> Vec<Line> {
    let (texts, fixes) = parts(differences);
    crate::term::listed_error(
        "chopmark.applied and chopmark.installation are not as init makes them.",
        &texts,
        &format!("{}{besides}", "Whether a change was applied is read from these tables, so they must be ordinary, logged tables with their columns and constraints, and no triggers, rules or row security. Nothing was changed: the SQL was rolled back."),
        if fixes.is_empty() { "" } else { "An administrator can put them right:" },
        &fixes,
    )
}

/// What serve says, and does not start, when the marker tables differ.
pub fn serve_refusal(differences: &[Difference]) -> Vec<Line> {
    let (texts, fixes) = parts(differences);
    crate::term::listed_error(
        "chopmark.applied and chopmark.installation are not as init made them, so Chopmark will not start.",
        &texts,
        "Whether a change was applied is read from these tables, so they must be ordinary, logged tables with their columns and constraints, and no triggers, rules or row security.",
        if fixes.is_empty() { "" } else { "An administrator can put them right:" },
        &fixes,
    )
}

/// The differences as sentences for a person, and the SQL that puts them right.
pub fn parts(differences: &[Difference]) -> (Vec<String>, Vec<String>) {
    (differences.iter().map(|d| format!("{}.", d.text)).collect(), differences.iter().filter_map(|d| d.fix.clone()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(kind: &str, name: &str, column: &str, role: &str, privilege: &str, flags: [&str; 3]) -> Vec<Cell> {
        let oid = if role == "PUBLIC" { "0" } else { "20000" };
        let role = if role == "PUBLIC" { "" } else { role };
        [kind, name, column, oid, role, privilege, flags[0], flags[1], flags[2]].iter().map(|c| Some(c.to_string())).collect()
    }

    #[test]
    fn a_right_another_role_holds_on_the_marker_tables_is_refused_with_its_removal() {
        let no = ["f", "f", "f"];
        let there: Vec<String> = ["chopmark", "applied", "installation"].map(String::from).to_vec();
        let judge = |rows: &[Vec<Cell>], present: &[String], public: bool| {
            refused_grants(rows, "op", ("chopmark_reader", "chopmark_writer"), present, public)
                .differences
                .into_iter()
                .map(|d| (d.text, d.fix.unwrap_or_default()))
                .collect::<Vec<_>>()
        };
        let one = |row: Vec<Cell>| judge(&[row], &there, true);
        let said = |text: &str, fix: &str| vec![(text.to_string(), fix.to_string())];
        assert_eq!(
            one(grant("table", "installation", "", "planter", "TRIGGER", no)),
            said("planter holds TRIGGER on chopmark.installation", "REVOKE TRIGGER ON TABLE chopmark.installation FROM \"planter\";")
        );
        assert_eq!(
            one(grant("schema", "chopmark", "", "planter", "CREATE", ["t", "f", "f"])),
            said("planter holds CREATE (with grant option) on the schema \"chopmark\"", "REVOKE CREATE ON SCHEMA chopmark FROM \"planter\" CASCADE;")
        );
        assert_eq!(
            one(grant("table", "installation", "id", "planter", "UPDATE", no)),
            said("planter holds UPDATE on the column \"id\" of chopmark.installation", "REVOKE UPDATE (\"id\") ON TABLE chopmark.installation FROM \"planter\";")
        );
        // A table this SQL made is gone after the rollback: only the default privileges are left.
        let by_default = [grant("table", "applied", "", "planter", "TRIGGER", ["f", "t", "f"])];
        assert_eq!(
            judge(&by_default, &[], true),
            said("planter holds TRIGGER on chopmark.applied", "ALTER DEFAULT PRIVILEGES FOR ROLE \"op\" REVOKE TRIGGER ON TABLES FROM \"planter\";")
        );
        // What the refusal says besides: reading alone is not said to add code, and a change of
        // the default privileges is said to reach other tables.
        let refusal = |rows: &[Vec<Cell>]| {
            let grants = refused_grants(rows, "op", ("chopmark_reader", "chopmark_writer"), &there, true);
            (grants.read_only, grants.also.clone())
        };
        let usage = || grant("schema", "chopmark", "", "planter", "USAGE", no);
        assert_eq!(refusal(&[usage(), grant("table", "applied", "", "planter", "SELECT", no)]), (true, String::new()));
        assert!(!refusal(&[usage()]).0);
        assert!(!refusal(&[grant("table", "applied", "", "planter", "SELECT", no), grant("table", "applied", "", "planter", "INSERT", no)]).0);
        assert_eq!(refusal(&by_default), (false, "every other table the role running init makes later".to_string()));
        assert_eq!(refusal(&[grant("table", "applied", "", "planter", "SELECT", ["f", "f", "t"])]).1, "any other table the role running init makes later in the schema chopmark");
        let both = [grant("schema", "chopmark", "", "planter", "USAGE", ["f", "t", "f"]), grant("table", "applied", "", "planter", "SELECT", ["t", "f", "t"])];
        let grants = refused_grants(&both, "op", ("chopmark_reader", "chopmark_writer"), &there, true);
        assert_eq!(
            grants.besides(),
            " A right above comes from a default of the role running init. Revoking that default, as below, also takes it away for every other schema the role running init makes later, and for any other table the role running init makes later in the schema chopmark. Where a statement below ends in CASCADE, it also takes away what that role granted to others."
        );
        let everyone = [grant("table", "applied", "", "PUBLIC", "SELECT", no)];
        assert_eq!(judge(&everyone, &there, true), said("PUBLIC (every role) holds SELECT on chopmark.applied", "REVOKE SELECT ON TABLE chopmark.applied FROM PUBLIC;"));
        assert!(judge(&everyone, &there, false).is_empty());
        // The operator, this installation's roles, and what init gives another one's writer.
        for role in ["op", "chopmark_reader", "chopmark_writer"] {
            assert!(one(grant("table", "applied", "", role, "DELETE", no)).is_empty(), "{role}");
        }
        for (kind, name, privilege) in [("schema", "chopmark", "USAGE"), ("table", "applied", "INSERT"), ("table", "applied", "SELECT"), ("table", "installation", "SELECT")] {
            assert!(one(grant(kind, name, "", "other_writer", privilege, no)).is_empty(), "{name} {privilege}");
            for role in ["other_reader", "_writer", "Other_writer", "planter"] {
                assert_eq!(one(grant(kind, name, "", role, privilege, no)).len(), 1, "{role} {name} {privilege}");
            }
            assert_eq!(one(grant(kind, name, "", "other_writer", privilege, ["t", "f", "f"])).len(), 1, "{name} {privilege} with grant option");
        }
        for (kind, name, column, privilege) in [
            ("schema", "chopmark", "", "CREATE"),
            ("table", "installation", "", "INSERT"),
            ("table", "installation", "", "TRIGGER"),
            ("table", "applied", "", "UPDATE"),
            ("table", "applied", "", "DELETE"),
            ("table", "applied", "", "TRUNCATE"),
            ("table", "applied", "", "REFERENCES"),
            ("table", "applied", "digest", "SELECT"),
        ] {
            assert_eq!(one(grant(kind, name, column, "other_writer", privilege, no)).len(), 1, "{name} {column} {privilege}");
        }
    }

    #[test]
    fn the_pages_know_the_apply_that_met_a_lost_seal_column() {
        assert!(APPLY_LOST.starts_with(crate::engine::words::SEAL_LOST_APPLY));
        assert!(crate::engine::words::not_applied_seal_lost(None, crate::model::Status::NotApplied, Some(APPLY_LOST)));
        assert!(crate::engine::words::not_applied_this_attempt(None, crate::model::Status::NotApplied, Some(APPLY_LOST)));
        assert!(!crate::engine::words::not_applied_seal_lost(None, crate::model::Status::NotApplied, Some("The transaction ended without committing (no marker row). Nothing was written.")));
    }

    /// The rows Postgres 16 gives for the tables as init makes them (read from a real server).
    fn as_made() -> Vec<Vec<Cell>> {
        let row = |cells: &[Option<&str>]| cells.iter().map(|c| c.map(str::to_string)).collect::<Vec<Cell>>();
        vec![
            row(&[
                Some("applied"),
                Some("r"),
                Some("p"),
                Some("f"),
                Some("f"),
                Some("heap"),
                None,
                None,
                Some("f"),
                Some("change_id text not null\ndigest text not null\napplied_at timestamp with time zone not null default now()\napprover text not null\nxact_id xid8 not null default pg_current_xact_id()"),
                Some("PRIMARY KEY (change_id)"),
                Some("primary key: CREATE UNIQUE INDEX ON chopmark.applied USING btree (change_id)"),
            ]),
            row(&[
                Some("installation"),
                Some("r"),
                Some("p"),
                Some("f"),
                Some("f"),
                Some("heap"),
                None,
                None,
                Some("f"),
                Some("only_row boolean not null default true\nid text not null\ncreated_at timestamp with time zone not null default now()"),
                Some("CHECK (only_row)\nPRIMARY KEY (only_row)"),
                Some("primary key: CREATE UNIQUE INDEX ON chopmark.installation USING btree (only_row)"),
            ]),
        ]
    }

    #[test]
    fn the_tables_as_init_makes_them_have_no_differences() {
        assert_eq!(differences(&as_made()), vec![]);
    }

    #[test]
    fn every_kind_of_difference_is_named() {
        // Design section 18, finding 2.
        let mut rows = as_made();
        rows[0][2] = Some("u".into());
        rows[0][3] = Some("t".into());
        rows[0][5] = Some("my_heap".into());
        rows[0][6] = Some("audit_marks".into());
        rows[0][7] = Some("keep_quiet".into());
        rows[0][9] = Some(rows[0][9].clone().unwrap().replace("pg_current_xact_id()", "'1'::xid8") + "\nnote text");
        rows[0][11] = Some("primary key: CREATE UNIQUE INDEX ON chopmark.applied USING btree (change_id)\nCREATE INDEX ON chopmark.applied USING btree (public.f(digest))".into());
        let texts: Vec<String> = differences(&rows).into_iter().map(|d| d.text).collect();
        for expected in [
            "chopmark.applied is unlogged",
            "chopmark.applied has row-level security enabled",
            "chopmark.applied is stored by the access method my_heap, not heap",
            "chopmark.applied has triggers (audit_marks)",
            "chopmark.applied has rules (keep_quiet)",
            "column xact_id of chopmark.applied is \"xid8 not null default '1'::xid8\", not \"xid8 not null default pg_current_xact_id()\"",
            "chopmark.applied has a column Chopmark did not make: note",
            "the indexes of chopmark.applied are",
        ] {
            assert!(texts.iter().any(|t| t.starts_with(expected)), "missing {expected:?} in {texts:#?}");
        }
        let missing = differences(&as_made()[1..]);
        assert_eq!(missing[0].text, "chopmark.applied is missing");
    }

    #[test]
    fn the_sentence_says_why_and_how_to_put_it_right() {
        let mut rows = as_made();
        rows[1][2] = Some("u".into());
        let said = sentence(&differences(&rows));
        assert!(said.starts_with("the tables chopmark.applied") && said.contains("because whether a change was applied is read from them: chopmark.installation is unlogged"), "{said}");
        assert!(said.ends_with("An administrator can put that right with: ALTER TABLE chopmark.installation SET LOGGED;"), "{said}");
    }
}
