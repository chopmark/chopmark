// What Chopmark's two roles can actually do in the database (design sections
// 15.1, finding 4, and 16.1, "Privileges"). Postgres records it, so Chopmark
// reads the records themselves, in one query, for both roles:
//
//   - Ownership comes first and is always refused: an owner can do anything
//     with what it owns, whatever anyone else may do (pg_shdepend, "o").
//   - Every grant to either role, on any object of this database or of the
//     cluster, is listed by Postgres in pg_shdepend ("a"); for tables, columns,
//     functions, schemas, the database and large objects Chopmark reads the
//     access list itself and compares it, privilege by privilege and column by
//     column, with what it granted. Anything else is refused. A grant to
//     everyone (PUBLIC) is a different entry of the access list, so it can
//     never hide a grant to the role.
//   - A role membership is refused: even with NOINHERIT, a member can take on
//     the other role's rights with SET ROLE (set_config('role', ...) in a query).
//     The role that ran init (the operator) may be a member; init says so on
//     Postgres 14 and 15 (ruling C10 of round P3).
//   - A setting of either role's own (pg_db_role_setting, for every database or
//     this one) is refused, with the statement that removes it (ruling C3 of
//     round P3): it changes how the role's sessions run.
//   - What every role has because it is granted to everyone cannot be revoked
//     by Chopmark. It is reported: relations and columns (in the system
//     catalogs, only grants beyond the defaults, which are what initdb
//     recorded in pg_init_privs, or for information_schema SELECT), the
//     table's access list and each column's read in two separate parts of the
//     query, so that a column grant can never hide the table's (design
//     section 17, finding 1); functions
//     that run with their owner's rights, functions in languages that are not
//     sandboxed, and functions from extensions; large objects (all of them
//     when lo_compat_privileges is on); on Postgres 15 and later,
//     settings anyone may change; and, on every version, each schema in
//     which everyone may create objects (ruling P3-A3): Chopmark's roles can
//     create objects there too, and so plant a function that a role whose
//     search path holds the schema runs with its own rights (ruling C1 of round
//     P3). Chopmark does not change the person's schema grants; it names the
//     schema, its owner, the two roles, the statement that removes the grant,
//     and who must run it for it to (ruling C7 of round P3).
//   - pg_logical_emit_message, which everyone may execute by default: a read can
//     send a message with it that a rollback does not take back. It is reported
//     while the reader may execute any function of that name in pg_catalog, with
//     the statements that take it from whom it comes from: everyone, or a role
//     (rulings R-EMIT-2 and R6-DESCRIBE-2).
//
// init runs this inside its transaction, after its own grants, and rolls back
// on any problem; serve runs it at every start, before each propose and each
// apply, and before a read at most every privilegeCheckIntervalMs. The answer
// is held to catalogMaxBytes.

use crate::catalog::TableSettings;
use crate::pg::{Cell, Conn, PgError};
use crate::sql::{Ident, has_control, qualified_unseen, quote_unseen};
use crate::term::quoted;
use crate::term::Line;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct PublicTable {
    pub table: String,
    /// Present for a grant on some columns only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub columns: Option<Vec<String>>,
    pub privileges: Vec<String>,
    /// The table's inheritance children (at every level): their rows are read through
    /// it, with only its privileges checked (design section 18, finding 3).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub inheritance_children: Vec<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct ExtensionFunctions {
    pub extension: String,
    pub functions: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct LargeObjects {
    pub count: u64,
    /// The first few, by oid.
    pub first: Vec<String>,
}

/// Something that makes Chopmark refuse, with the SQL that removes it when there is one.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub text: String,
    pub fix: Option<String>,
    /// A setting one of the roles carries (ruling C3 of round P3), rather than something it can reach.
    pub setting: bool,
    /// Only a superuser can run the fix (ruling F6 of round P3): a setting whose context is not
    /// `user`, which the role that ran init may not reset.
    pub superuser_fix: bool,
}

/// A schema in which everyone may create objects, and the statement that takes that from everyone
/// (ruling P3-A3), with who must run it (rulings C7 and D2 of round P3).
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct CreateSchema {
    /// As Chopmark shows a name: as it is when Postgres would not quote it, otherwise quoted;
    /// every character as it is, as for tables and columns.
    pub schema: String,
    /// The characters of the name that do not show, as U+XXXX (ruling C8 of round P3).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unseen: Vec<String>,
    /// The schema's owner (ruling C7 of round P3), as `schema` gives a name.
    pub owner: String,
    /// The characters of the owner's name that do not show, as U+XXXX (rulings F5 and G4 of round P3).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub owner_unseen: Vec<String>,
    /// Who can run the statement so that it takes CREATE from everyone (ruling C7 of round P3).
    /// Each character of a name in it that does not show is written as its token.
    pub who_can_remove: String,
    /// The characters of the names in `who_can_remove` that do not show, as U+XXXX, each once
    /// (rulings F5 and G4 of round P3).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub who_can_remove_unseen: Vec<String>,
    pub statement: String,
    /// The schema's line in the terminal: the name, each character that does not show as its
    /// token (ruling C8), its owner, and who can run the statement under it.
    #[serde(skip)]
    pub line: String,
}

/// The reader's right to execute pg_logical_emit_message (rulings R-EMIT-2 and R6-DESCRIBE-2).
#[derive(Clone, Debug, Default)]
pub struct Messages {
    /// Each function's argument types, with who has the right the reader uses: None for everyone.
    pub rights: Vec<(String, Option<String>)>,
    /// How each of `rights` was given, in the same order (ruling R7-REVOKE-1).
    pub given: Vec<Given>,
    /// Whether the server is one whose upgrade to Postgres 17 or later the REVOKE makes fail: the
    /// function has other arguments from 17 on, and the dump names the old ones.
    pub before_17: bool,
}

/// The role that the REVOKE of another role's grant runs as (ruling R8-GRANTOR-1).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum TakenAs {
    /// The role that gave it.
    #[default]
    Itself,
    /// That role is a superuser now, so a REVOKE it runs acts as the function's owner's and changes
    /// nothing: a new role of this name, a member of it, which has its rights but is no superuser.
    Made(String),
    /// None works: that role no longer has the right with grant option, and only with it can a grant
    /// be taken back.
    None,
}

/// Who gave a right, and what hangs on it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Given {
    /// The role that gave it, when that is not the function's owner: a REVOKE takes back only what
    /// the role that runs it gave, or for a superuser what the owner gave.
    pub by: Option<String>,
    pub taken_as: TakenAs,
    /// Whoever has it gave it on to a role the reader has no part in: that goes with it.
    pub given_on: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Access {
    /// Chopmark's two roles, as the check was asked of them.
    pub reader: String,
    pub writer: String,
    pub problems: Vec<Problem>,
    /// Relations and columns the roles can reach because everyone can.
    pub public_tables: Vec<PublicTable>,
    /// Functions everyone can run that run with their owner's rights.
    pub definer_functions: Vec<String>,
    /// Functions everyone can run that are written in a language that is not sandboxed, with the language.
    pub unsandboxed_functions: Vec<String>,
    /// Extensions with functions everyone can run.
    pub extension_functions: Vec<ExtensionFunctions>,
    /// Functions of the system catalogs that everyone can run beyond the defaults.
    pub catalog_functions: Vec<String>,
    /// Large objects everyone can read or write.
    pub large_objects: Option<LargeObjects>,
    /// Settings everyone may change (Postgres 15 and later).
    pub settings: Vec<String>,
    /// Schemas in which everyone may create objects, and so Chopmark's roles too (ruling P3-A3).
    pub create_schemas: Vec<CreateSchema>,
    /// Where the reader's right to execute pg_logical_emit_message comes from, for each function of
    /// that name in pg_catalog (ruling R-EMIT-2).
    pub messages: Messages,
    /// The roles of Chopmark's two that the role which ran init (the operator) is a member of:
    /// allowed, and said once by init on Postgres 14 and 15 (ruling C10 of round P3).
    pub operator_member_of: Vec<String>,
}

pub const PUBLIC_NOTE: &str = "These are granted to everyone (PUBLIC) in this database, so Chopmark's roles have them too, and Chopmark cannot revoke them. read can reach these tables and large objects, and can call these functions: one that runs with its owner's rights can read what its owner can, and one written in a language that is not sandboxed can do anything the server can. Revoke them from PUBLIC in the database if the agent must not reach them.";

fn s(cell: &Cell) -> String {
    cell.clone().unwrap_or_default()
}

fn ident(name: String) -> Ident {
    Ident::from_catalog(name)
}

/// What Chopmark grants on relations: the reader may read the chosen tables; the
/// writer may read them and take the actions init granted on each (design section 23,
/// D2: recorded in the configuration; a table set up by release 0.2 records none, and
/// then SELECT and UPDATE, a superset of what that release granted, as before), use or
/// read the sequences init granted it for inserts, and record and read its marks.
pub(crate) fn expected(role: &str, roles: (&str, &str), schema: &str, table: &str, tables: &[TableSettings]) -> BTreeSet<&'static str> {
    let (reader, writer) = roles;
    let settings = tables.iter().find(|t| t.schema == schema && t.name == table);
    let mut out = BTreeSet::new();
    if role == reader && settings.is_some() {
        out.insert("SELECT");
    }
    if role == writer {
        match settings.map(|t| &t.actions) {
            Some(None) => out.extend(["SELECT", "UPDATE"]),
            Some(Some(actions)) if !actions.is_empty() => {
                out.insert("SELECT");
                out.extend(actions.iter().map(|a| a.privilege()));
            }
            _ => {}
        }
        for grant in tables.iter().flat_map(|t| &t.sequences).filter(|g| g.schema == schema && g.name == table) {
            out.insert(if grant.privilege == "USAGE" { "USAGE" } else { "SELECT" });
        }
        if schema == "chopmark" && table == "applied" {
            out.extend(["SELECT", "INSERT"]);
        }
        if schema == "chopmark" && table == "installation" {
            out.insert("SELECT");
        }
    }
    out
}

/// What Chopmark grants on schemas: USAGE on the chosen tables' schemas, and on chopmark for the writer.
pub(crate) fn expected_schema(role: &str, roles: (&str, &str), schema: &str, chosen: &[(String, String)]) -> BTreeSet<&'static str> {
    let mut out = BTreeSet::new();
    if chosen.iter().any(|(sc, _)| sc == schema) || (role == roles.1 && schema == "chopmark") {
        out.insert("USAGE");
    }
    out
}

/// What Chopmark grants on functions: the writer may read the server's system identifier.
fn expected_function(role: &str, roles: (&str, &str), schema: &str, name: &str, arguments: &str) -> BTreeSet<&'static str> {
    let mut out = BTreeSet::new();
    if role == roles.1 && schema == "pg_catalog" && name == "pg_control_system" && arguments.is_empty() {
        out.insert("EXECUTE");
    }
    out
}

/// "SELECT,UPDATE+" (a "+" marks a grant option) as (privilege, grantable) pairs.
fn privileges_of(cell: &Cell) -> Vec<(String, bool)> {
    s(cell)
        .split(',')
        .filter(|p| !p.is_empty())
        .map(|p| match p.strip_suffix('+') {
            Some(name) => (name.to_string(), true),
            None => (p.to_string(), false),
        })
        .collect()
}

/// The privileges held beyond `allowed`, and the allowed ones held with a grant option Chopmark never gives.
fn beyond(held: &[(String, bool)], allowed: &BTreeSet<&'static str>) -> (Vec<String>, Vec<String>) {
    let extra = held.iter().filter(|(p, _)| !allowed.contains(p.as_str())).map(|(p, _)| p.clone()).collect();
    let options = held.iter().filter(|(p, g)| *g && allowed.contains(p.as_str())).map(|(p, _)| p.clone()).collect();
    (extra, options)
}

/// Grants on the parameters of the cluster (Postgres 15 and later have pg_parameter_acl).
const PARAMETERS: &str = "
UNION ALL
SELECT 'public setting', NULL, pa.parname, NULL, NULL, NULL, pg_catalog.string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
  FROM pg_catalog.pg_parameter_acl pa
 CROSS JOIN LATERAL pg_catalog.aclexplode(pa.paracl) x
 WHERE x.grantee = 0
 GROUP BY pa.parname";

/// One query for everything (design section 16.1: cheap enough to run before each propose and apply).
/// Each row: kind, role, then five texts whose meaning depends on the kind.
const QUERY: &str = "
WITH RECURSIVE me AS (SELECT d.oid AS db FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()),
roles AS (
  SELECT x.name, r.oid, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls
    FROM pg_catalog.unnest(ARRAY[$1, $2]::pg_catalog.text[]) AS x(name)
    LEFT JOIN pg_catalog.pg_roles r ON r.rolname = x.name),
dep AS (
  SELECT d.deptype, d.classid, d.objid, d.objsubid, r.name AS role, r.oid AS roleid
    FROM pg_catalog.pg_shdepend d
    JOIN roles r ON d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND d.refobjid = r.oid
   WHERE d.dbid = ANY (ARRAY[0::pg_catalog.oid, (SELECT db FROM me)]) AND d.deptype = ANY (ARRAY['o', 'a']::pg_catalog.\"char\"[])),
usable AS (
  SELECT n.oid FROM pg_catalog.pg_namespace n
   WHERE EXISTS (SELECT 1 FROM roles r WHERE r.oid IS NOT NULL AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE'))),
inherited(parent, child) AS (
  SELECT i.inhparent, i.inhrelid FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid = i.inhparent WHERE p.relkind <> 'p'
  UNION
  SELECT h.parent, i.inhrelid FROM inherited h JOIN pg_catalog.pg_inherits i ON i.inhparent = h.child)
SELECT 'attributes', name,
       CASE WHEN oid IS NULL THEN 'missing'
            ELSE pg_catalog.concat_ws(', ', CASE WHEN rolsuper THEN 'SUPERUSER' END, CASE WHEN rolcreaterole THEN 'CREATEROLE' END,
                 CASE WHEN rolcreatedb THEN 'CREATEDB' END, CASE WHEN rolreplication THEN 'REPLICATION' END, CASE WHEN rolbypassrls THEN 'BYPASSRLS' END) END,
       NULL, NULL, NULL, NULL
  FROM roles
UNION ALL
SELECT 'member', m.rolname, g.rolname, NULL, NULL, NULL, NULL
  FROM pg_catalog.pg_auth_members am
  JOIN pg_catalog.pg_roles m ON m.oid = am.member
  JOIN pg_catalog.pg_roles g ON g.oid = am.roleid
 WHERE m.oid = ANY (SELECT oid FROM roles WHERE oid IS NOT NULL)
UNION ALL
SELECT 'granted', g.rolname::pg_catalog.text, m.rolname::pg_catalog.text, NULL, NULL, NULL, NULL
  FROM pg_catalog.pg_auth_members am
  JOIN pg_catalog.pg_roles m ON m.oid = am.member
  JOIN pg_catalog.pg_roles g ON g.oid = am.roleid
 WHERE am.roleid = ANY (SELECT oid FROM roles WHERE oid IS NOT NULL)
   AND am.member <> ALL (SELECT oid FROM roles WHERE oid IS NOT NULL)
UNION ALL
SELECT 'marker owner', NULL, 'schema', n.nspname::pg_catalog.text, NULL, pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text, NULL
  FROM pg_catalog.pg_namespace n
 WHERE n.nspname = 'chopmark'
UNION ALL
SELECT 'marker owner', NULL, 'table', n.nspname::pg_catalog.text, c.relname::pg_catalog.text, pg_catalog.pg_get_userbyid(c.relowner)::pg_catalog.text, NULL
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation')
UNION ALL
SELECT 'owns', role, @object, NULL, NULL, NULL, NULL FROM dep WHERE deptype = 'o'
UNION ALL
SELECT 'relation', dep.role, n.nspname::pg_catalog.text, c.relname::pg_catalog.text, c.relkind::pg_catalog.text, att.attname::pg_catalog.text,
       pg_catalog.string_agg(x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
  FROM dep
  JOIN pg_catalog.pg_class c ON c.oid = dep.objid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_attribute att ON dep.objsubid > 0 AND att.attrelid = c.oid AND att.attnum = dep.objsubid
 CROSS JOIN LATERAL pg_catalog.aclexplode(CASE WHEN dep.objsubid = 0 THEN c.relacl ELSE att.attacl END) x
 WHERE dep.deptype = 'a' AND dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND x.grantee = dep.roleid
 GROUP BY dep.role, n.nspname, c.relname, c.relkind, att.attname
UNION ALL
SELECT 'function', dep.role, n.nspname::pg_catalog.text, p.proname::pg_catalog.text, pg_catalog.oidvectortypes(p.proargtypes),
       p.prokind::pg_catalog.text || CASE WHEN p.prosecdef THEN ' definer' ELSE '' END,
       pg_catalog.string_agg(x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
  FROM dep
  JOIN pg_catalog.pg_proc p ON p.oid = dep.objid
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
 WHERE dep.deptype = 'a' AND dep.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND x.grantee = dep.roleid
 GROUP BY dep.role, n.nspname, p.proname, p.oid, p.prokind, p.prosecdef
UNION ALL
SELECT 'schema', dep.role, n.nspname::pg_catalog.text, NULL, NULL, NULL,
       pg_catalog.string_agg(x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
  FROM dep
  JOIN pg_catalog.pg_namespace n ON n.oid = dep.objid
 CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
 WHERE dep.deptype = 'a' AND dep.classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass AND x.grantee = dep.roleid
 GROUP BY dep.role, n.nspname
UNION ALL
SELECT 'database', dep.role, d.datname::pg_catalog.text, NULL, NULL, NULL,
       pg_catalog.string_agg(x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
  FROM dep
  JOIN pg_catalog.pg_database d ON d.oid = dep.objid AND d.oid = (SELECT db FROM me)
 CROSS JOIN LATERAL pg_catalog.aclexplode(d.datacl) x
 WHERE dep.deptype = 'a' AND dep.classid = 'pg_catalog.pg_database'::pg_catalog.regclass AND x.grantee = dep.roleid
 GROUP BY dep.role, d.datname
UNION ALL
SELECT 'large object', dep.role, m.oid::pg_catalog.text, NULL, NULL, NULL,
       pg_catalog.string_agg(x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
  FROM dep
  JOIN pg_catalog.pg_largeobject_metadata m ON m.oid = dep.objid
 CROSS JOIN LATERAL pg_catalog.aclexplode(m.lomacl) x
 WHERE dep.deptype = 'a' AND dep.classid = 'pg_catalog.pg_largeobject'::pg_catalog.regclass AND x.grantee = dep.roleid
 GROUP BY dep.role, m.oid
UNION ALL
SELECT 'other', dep.role, @object, NULL, NULL, NULL, NULL
  FROM dep
 WHERE dep.deptype = 'a'
   AND dep.classid <> ALL (ARRAY['pg_catalog.pg_class'::pg_catalog.regclass, 'pg_catalog.pg_proc'::pg_catalog.regclass,
                                 'pg_catalog.pg_namespace'::pg_catalog.regclass, 'pg_catalog.pg_largeobject'::pg_catalog.regclass]::pg_catalog.oid[])
   AND NOT (dep.classid = 'pg_catalog.pg_database'::pg_catalog.regclass AND dep.objid = (SELECT db FROM me))
UNION ALL
SELECT 'public relation', NULL, n.nspname::pg_catalog.text, c.relname::pg_catalog.text, c.relkind::pg_catalog.text, NULL::pg_catalog.text,
       pg_catalog.string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.oid = ANY (SELECT oid FROM usable)
  LEFT JOIN pg_catalog.pg_init_privs ip ON ip.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND ip.objoid = c.oid
        AND ip.objsubid = 0 AND ip.privtype = 'i'
 CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) x
 WHERE c.relacl IS NOT NULL AND x.grantee = 0
   AND (c.oid >= 16384
        OR CASE WHEN ip.objoid IS NOT NULL
                THEN NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(ip.initprivs) y WHERE y.grantee = 0 AND y.privilege_type = x.privilege_type)
                ELSE x.privilege_type <> 'SELECT' END)
 GROUP BY n.nspname, c.relname, c.relkind
UNION ALL
SELECT 'public relation', NULL, n.nspname::pg_catalog.text, c.relname::pg_catalog.text, c.relkind::pg_catalog.text, att.attname::pg_catalog.text,
       pg_catalog.string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.oid = ANY (SELECT oid FROM usable)
  JOIN pg_catalog.pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL
  LEFT JOIN pg_catalog.pg_init_privs ip ON ip.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND ip.objoid = c.oid
        AND ip.objsubid = att.attnum AND ip.privtype = 'i'
 CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) x
 WHERE x.grantee = 0
   AND (c.oid >= 16384
        OR ip.objoid IS NULL
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(ip.initprivs) y WHERE y.grantee = 0 AND y.privilege_type = x.privilege_type))
 GROUP BY n.nspname, c.relname, c.relkind, att.attname
UNION ALL
SELECT 'public function', NULL, pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(p.proname) || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')',
       CASE WHEN p.oid < 16384 THEN 'beyond the defaults' WHEN p.prosecdef THEN 'definer' WHEN e.oid IS NOT NULL THEN 'extension' ELSE 'language' END,
       l.lanname::pg_catalog.text, e.extname::pg_catalog.text, NULL
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace AND n.oid = ANY (SELECT oid FROM usable)
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang
  LEFT JOIN pg_catalog.pg_depend dp ON dp.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND dp.objid = p.oid
        AND dp.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND dp.deptype = 'e'
  LEFT JOIN pg_catalog.pg_extension e ON e.oid = dp.refobjid
  LEFT JOIN pg_catalog.pg_init_privs ip ON ip.classoid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND ip.objoid = p.oid AND ip.privtype = 'i'
 WHERE (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) y WHERE y.grantee = 0 AND y.privilege_type = 'EXECUTE'))
   AND CASE WHEN p.oid >= 16384 THEN p.prosecdef OR NOT l.lanpltrusted OR e.oid IS NOT NULL
            ELSE p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(ip.initprivs, pg_catalog.acldefault('f', p.proowner))) y
                                                      WHERE y.grantee = 0 AND y.privilege_type = 'EXECUTE') END
UNION ALL
SELECT 'descendant', r.name, pn.nspname::pg_catalog.text, pc.relname::pg_catalog.text, cn.nspname::pg_catalog.text, cc.relname::pg_catalog.text, NULL
  FROM inherited h
  JOIN pg_catalog.pg_class pc ON pc.oid = h.parent AND pc.relnamespace = ANY (SELECT oid FROM usable)
  JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
  JOIN pg_catalog.pg_class cc ON cc.oid = h.child
  JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace
  JOIN roles r ON r.oid IS NOT NULL AND pg_catalog.has_any_column_privilege(r.oid, h.parent, 'SELECT, UPDATE')
UNION ALL
SELECT 'public large objects', NULL, pg_catalog.count(*)::pg_catalog.text, ((pg_catalog.array_agg(m.oid ORDER BY m.oid))[1:10])::pg_catalog.text,
       pg_catalog.current_setting('lo_compat_privileges'), NULL, NULL
  FROM pg_catalog.pg_largeobject_metadata m
 WHERE pg_catalog.current_setting('lo_compat_privileges') = 'on'
    OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(m.lomacl) y WHERE y.grantee = 0)
HAVING pg_catalog.count(*) > 0
UNION ALL
SELECT 'public create', NULL, n.nspname::pg_catalog.text, pg_catalog.quote_ident(n.nspname), pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text,
       pg_catalog.pg_get_userbyid(x.grantor)::pg_catalog.text,
       (SELECT pg_catalog.pg_get_userbyid(d.datdba)::pg_catalog.text FROM pg_catalog.pg_database d WHERE d.oid = (SELECT db FROM me))
  FROM pg_catalog.pg_namespace n
 CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
 WHERE x.grantee = 0 AND x.privilege_type = 'CREATE'
UNION ALL
@messages
UNION ALL
SELECT 'role setting', r.name, CASE WHEN s.setdatabase = 0 THEN NULL ELSE pg_catalog.current_database()::pg_catalog.text END, x.setting, NULL, NULL, NULL
  FROM pg_catalog.pg_db_role_setting s
  JOIN roles r ON r.oid = s.setrole
 CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS x(setting)
 WHERE s.setdatabase = ANY (ARRAY[0::pg_catalog.oid, (SELECT db FROM me)])
@parameters
ORDER BY 1, 2, 3, 4, 5, 6";

/// Who Chopmark's roles are, which role ran init (the operator), and which tables
/// the roles were given: what the check compares with.
#[derive(Clone, Debug)]
pub struct Expected {
    pub reader: String,
    pub writer: String,
    pub operator: String,
    pub chosen: Vec<(String, String)>,
    /// The chosen tables with what init granted the writer on each (design section 23).
    pub tables: Vec<TableSettings>,
}

impl Expected {
    pub fn new(reader: String, writer: String, operator: String, tables: &[TableSettings]) -> Expected {
        Expected { reader, writer, operator, chosen: tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect(), tables: tables.to_vec() }
    }

    pub async fn check(&self, conn: &mut Conn) -> Result<Access, PgError> {
        check(conn, &self.reader, &self.writer, &self.operator, &self.tables).await
    }
}

/// An object of `dep` in words, its names quoted where they need it (ruling R7-PROSE-1).
/// pg_describe_object quotes a name only with its schema, so any other kind is written from
/// pg_identify_object, and the default privileges, which it says in another form, from their row.
const OBJECT: &str = "CASE
         WHEN dep.classid = 'pg_catalog.pg_default_acl'::pg_catalog.regclass THEN
           (SELECT 'default privileges on new ' || CASE a.defaclobjtype WHEN 'r' THEN 'relations' WHEN 'S' THEN 'sequences' WHEN 'f' THEN 'functions' WHEN 'T' THEN 'types' WHEN 'n' THEN 'schemas' WHEN 'L' THEN 'large objects' ELSE 'objects' END
                   || ' belonging to role ' || pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(a.defaclrole))
                   || COALESCE(' in schema ' || (SELECT pg_catalog.quote_ident(n.nspname) FROM pg_catalog.pg_namespace n WHERE n.oid = a.defaclnamespace), '')
              FROM pg_catalog.pg_default_acl a WHERE a.oid = dep.objid)
         WHEN dep.classid = ANY (ARRAY['pg_catalog.pg_namespace'::pg_catalog.regclass, 'pg_catalog.pg_database'::pg_catalog.regclass, 'pg_catalog.pg_tablespace'::pg_catalog.regclass,
                'pg_catalog.pg_language'::pg_catalog.regclass, 'pg_catalog.pg_foreign_data_wrapper'::pg_catalog.regclass, 'pg_catalog.pg_foreign_server'::pg_catalog.regclass,
                'pg_catalog.pg_user_mapping'::pg_catalog.regclass, 'pg_catalog.pg_extension'::pg_catalog.regclass, 'pg_catalog.pg_event_trigger'::pg_catalog.regclass,
                'pg_catalog.pg_publication'::pg_catalog.regclass, 'pg_catalog.pg_subscription'::pg_catalog.regclass]::pg_catalog.oid[]) THEN
           (SELECT i.type || ' ' || i.identity FROM pg_catalog.pg_identify_object(dep.classid, dep.objid, dep.objsubid) i)
         ELSE pg_catalog.pg_describe_object(dep.classid, dep.objid, dep.objsubid) END";

/// Every function named pg_logical_emit_message in pg_catalog that the role $1 may execute, once
/// for each grant the right comes from (rulings R6-DESCRIBE-2 and R7-REVOKE-1): to everyone (NULL),
/// to the role itself, or to a role whose rights it has as a member; then the role that made the
/// grant, unless it is the owner, whether the one who has it gave it on to a role that is none of
/// these, and, where a REVOKE run as the role that made the grant does nothing, the name of a role to
/// make for it, one that is free, or '' when that does not work either (`TakenAs`).
const MESSAGES: &str = "SELECT DISTINCT 'message function', NULL, pg_catalog.oidvectortypes(p.proargtypes),
       CASE WHEN x.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(x.grantee)::pg_catalog.text END,
       CASE WHEN x.grantor <> p.proowner THEN pg_catalog.pg_get_userbyid(x.grantor)::pg_catalog.text END,
       CASE WHEN x.is_grantable AND x.grantee <> p.proowner AND EXISTS (
              SELECT 1 FROM pg_catalog.aclexplode(p.proacl) y
               WHERE y.grantor = x.grantee AND y.grantee <> 0 AND NOT pg_catalog.pg_has_role(a.oid, y.grantee, 'USAGE')) THEN 'given on' END,
       CASE WHEN x.grantor = p.proowner THEN NULL
            WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) z WHERE z.grantee = x.grantor AND z.is_grantable) THEN ''
            WHEN g.rolsuper THEN (SELECT 'chopmark_revoke_' || n::pg_catalog.text FROM pg_catalog.generate_series(1, 1000) n
                   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'chopmark_revoke_' || n::pg_catalog.text)
                   ORDER BY n LIMIT 1) END
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles a ON a.rolname = $1::pg_catalog.text
 CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) x
  LEFT JOIN pg_catalog.pg_roles g ON g.oid = x.grantor
 WHERE p.proname = 'pg_logical_emit_message' AND p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace AND p.prokind <> 'p'
   AND x.privilege_type = 'EXECUTE' AND CASE WHEN x.grantee = 0 THEN true ELSE pg_catalog.pg_has_role(a.oid, x.grantee, 'USAGE') END";

/// Asks now which of these functions the reader may execute, on a connection of any role: for
/// describe, whose answer is true when it is given (ruling R6-DESCRIBE-1).
pub async fn messages_now(conn: &mut Conn, reader: &str) -> Result<Messages, PgError> {
    let rows = conn.catalog_query(&format!("{MESSAGES} ORDER BY 3, 4, 5"), &[Some(reader)]).await?.rows;
    let mut found = Messages { before_17: conn.server_major() < 17, ..Messages::default() };
    rows.iter().for_each(|r| found.add(r));
    Ok(found)
}

/// The query for a server of this major version.
pub fn query_for(major: u32) -> String {
    QUERY.replace("@messages", MESSAGES).replace("@object", OBJECT).replace("@parameters", if major >= 15 { PARAMETERS } else { "" })
}

/// Asks Postgres, in one query, what the reader and the writer can reach, and
/// sorts it into problems (refused) and what everyone may reach (reported).
pub async fn check(conn: &mut Conn, reader: &str, writer: &str, operator: &str, tables: &[TableSettings]) -> Result<Access, PgError> {
    let sql = query_for(conn.server_major());
    let rows = conn.catalog_query(&sql, &[Some(reader), Some(writer)]).await?.rows;
    let mut access = classify(&rows, (reader, writer), operator, tables);
    access.messages.before_17 = conn.server_major() < 17;
    Ok(access)
}

/// Column grants to a role on one table: the columns, the privileges held
/// beyond what Chopmark granted, and whether Chopmark granted anything there.
type ColumnGrants = (Vec<String>, BTreeSet<String>, bool);

/// The rows of the query, sorted into an Access.
pub fn classify(rows: &[Vec<Cell>], roles: (&str, &str), operator: &str, tables: &[TableSettings]) -> Access {
    let chosen: Vec<(String, String)> = tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect();
    let chosen = &chosen[..];
    let mut access = Access { reader: roles.0.to_string(), writer: roles.1.to_string(), ..Access::default() };
    let mut owned: Vec<Problem> = Vec::new();
    // Column grants to a role, gathered per table: (role, schema, table, relkind) -> columns and privileges held beyond the allowed.
    let mut columns: BTreeMap<(String, String, String, String), ColumnGrants> = BTreeMap::new();
    // Keyed by (schema, table), never by a joined name: "a.b".c and a."b.c" are different
    // tables (design section 22.11).
    let mut public_tables: BTreeMap<((String, String), bool), PublicTable> = BTreeMap::new();
    let mut extensions: BTreeMap<String, usize> = BTreeMap::new();
    // Inheritance children reached through a table the roles may read, by parent.
    let mut children: BTreeMap<(String, String), (BTreeSet<String>, BTreeSet<(String, String)>)> = BTreeMap::new();
    // Schemas everyone may create in, in the query's order, with every role that gave that.
    let mut creates: Vec<Creatable> = Vec::new();
    for r in rows {
        let cell = |i: usize| s(&r[i]);
        let (kind, role) = (cell(0), cell(1));
        let role_name = || quote_unseen(&ident(role.clone()));
        // Every name in a sentence is whole and in quotes unless it is plain (ruling R7-PROSE-1).
        let shown = named(&role);
        match kind.as_str() {
            "attributes" => match cell(2).as_str() {
                "missing" => access.problems.push(Problem { text: format!("the role {shown} does not exist"), fix: None, setting: false, superuser_fix: false }),
                "" => {}
                attributes => access.problems.push(Problem {
                    text: format!("{shown} has {attributes}; Chopmark will not run as such a role"),
                    fix: Some(format!("ALTER ROLE {} NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;", role_name())),
                    setting: false, superuser_fix: false,
                }),
            },
            "member" => {
                let granted = cell(2);
                access.problems.push(Problem {
                    text: format!(
                        "{shown} is a member of {}: it can take on that role's rights (SET ROLE), whatever NOINHERIT says, and so reach what Chopmark was not given",
                        named(&granted)
                    ),
                    fix: Some(format!("REVOKE {} FROM {};", quote_unseen(&ident(granted)), role_name())),
                    setting: false, superuser_fix: false,
                });
            }
            // Design section 22.2: a role that is a member of the reader or the writer can act
            // as it. Only the role that ran init may be one (Postgres makes it a member when it
            // creates a role).
            "granted" => {
                let member = cell(2);
                if member == operator {
                    // Allowed (ruling P3-3); init says it on Postgres 14 and 15 (ruling C10).
                    if !access.operator_member_of.contains(&role) {
                        access.operator_member_of.push(role.clone());
                    }
                    continue;
                }
                let (shown_member, shown_role) = (quoted(&member), quoted(&role));
                access.problems.push(Problem {
                    text: format!(
                        "{shown_member} is a member of {shown_role}, so it can act as {shown_role} (SET ROLE) and reach or write what only Chopmark should. Only the role that ran init ({}) may be a member. Revoke the membership, or drop {shown_role} and run init again, or run init with another --role-prefix",
                        quoted(operator)
                    ),
                    fix: (!has_control(&member) && !has_control(&role)).then(|| format!("REVOKE {} FROM {};", quote_unseen(&ident(role.clone())), quote_unseen(&ident(member.clone())))),
                    setting: false, superuser_fix: false,
                });
            }
            "marker owner" => {
                let (what, schema, table, owner) = (cell(2), cell(3), r[4].clone(), cell(5));
                if owner == operator {
                    continue;
                }
                let object = match &table {
                    Some(table) => format!("the table {}.{}", quoted(&schema), quoted(table)),
                    None => format!("the {what} {}", quoted(&schema)),
                };
                access.problems.push(Problem {
                    text: format!(
                        "{object} is owned by {}, not by {}, the role that ran init. Its owner can change the records that say whether a change was applied. Drop it and run init again, or give it back to {} after checking that nobody else changed it",
                        quoted(&owner),
                        quoted(operator),
                        quoted(operator)
                    ),
                    fix: None,
                    setting: false, superuser_fix: false,
                });
            }
            "owns" => owned.push(Problem { text: format!("{shown} owns {}, so it can do anything with it; Chopmark's roles must own nothing", crate::term::once(&cell(2))), fix: None, setting: false, superuser_fix: false }),
            "relation" => {
                let (schema, table, relkind, column) = (cell(2), cell(3), cell(4), r[5].clone());
                let held = privileges_of(&r[6]);
                let allowed = expected(&role, roles, &schema, &table, tables);
                let (extra, options) = beyond(&held, &allowed);
                let label = named_in(&schema, &table);
                let what = if relkind == "S" { "SEQUENCE" } else { "TABLE" };
                let target = qualified_unseen(&ident(schema.clone()), &ident(table.clone()));
                match column {
                    Some(column) => {
                        if !extra.is_empty() || !options.is_empty() {
                            let entry = columns.entry((role.clone(), schema, table, relkind)).or_default();
                            entry.0.push(column);
                            entry.1.extend(extra.iter().chain(options.iter()).cloned());
                            entry.2 |= !allowed.is_empty();
                        }
                    }
                    None => {
                        if !extra.is_empty() {
                            let revoke = if allowed.is_empty() { "ALL".to_string() } else { extra.join(", ") };
                            access.problems.push(Problem {
                                text: format!("{shown} can {} on {label} through a grant Chopmark did not make", extra.join(", ")),
                                fix: Some(format!("REVOKE {revoke} ON {what} {target} FROM {};", role_name())),
                                setting: false, superuser_fix: false,
                            });
                        }
                        if !options.is_empty() {
                            access.problems.push(Problem {
                                text: format!("{shown} holds {} on {label} WITH GRANT OPTION, which Chopmark did not give", options.join(", ")),
                                fix: Some(format!("REVOKE GRANT OPTION FOR {} ON {what} {target} FROM {};", options.join(", "), role_name())),
                                setting: false, superuser_fix: false,
                            });
                        }
                    }
                }
            }
            "function" => {
                let (schema, name, arguments, flags) = (cell(2), cell(3), cell(4), cell(5));
                let held = privileges_of(&r[6]);
                let allowed = expected_function(&role, roles, &schema, &name, &arguments);
                let (extra, options) = beyond(&held, &allowed);
                if extra.is_empty() && options.is_empty() {
                    continue;
                }
                let what = if flags.starts_with('p') { "PROCEDURE" } else { "FUNCTION" };
                let owner_rights = if flags.ends_with("definer") { ", which runs with its owner's rights," } else { "" };
                access.problems.push(Problem {
                    text: format!("{shown} can run {}({}){owner_rights} through a grant Chopmark did not make", named_in(&schema, &name), crate::term::once(&arguments)),
                    fix: Some(format!("REVOKE ALL ON {what} {}({arguments}) FROM {};", qualified_unseen(&ident(schema.clone()), &ident(name.clone())), role_name())),
                    setting: false, superuser_fix: false,
                });
            }
            "schema" | "database" => {
                let name = cell(2);
                let held = privileges_of(&r[6]);
                let allowed = if kind == "schema" {
                    expected_schema(&role, roles, &name, chosen)
                } else {
                    ["CONNECT"].into_iter().collect()
                };
                let (extra, options) = beyond(&held, &allowed);
                let all: Vec<String> = extra.iter().chain(options.iter()).cloned().collect();
                if !all.is_empty() {
                    let what = kind.to_uppercase();
                    access.problems.push(Problem {
                        text: format!("{shown} holds {} on {kind} {} through a grant Chopmark did not make", all.join(", "), named(&name)),
                        fix: Some(if extra.is_empty() {
                            format!("REVOKE GRANT OPTION FOR {} ON {what} {} FROM {};", options.join(", "), quote_unseen(&ident(name.clone())), role_name())
                        } else {
                            format!("REVOKE {} ON {what} {} FROM {};", extra.join(", "), quote_unseen(&ident(name.clone())), role_name())
                        }),
                        setting: false, superuser_fix: false,
                    });
                }
            }
            "large object" => {
                let oid = cell(2);
                let held: Vec<String> = privileges_of(&r[6]).into_iter().map(|(p, _)| p).collect();
                access.problems.push(Problem {
                    text: format!("{shown} can {} large object {oid} through a grant Chopmark did not make", held.join(", ")),
                    fix: Some(format!("REVOKE ALL ON LARGE OBJECT {oid} FROM {};", role_name())),
                    setting: false, superuser_fix: false,
                });
            }
            "other" => access.problems.push(Problem { text: format!("{shown} holds a grant on {} that Chopmark did not make", crate::term::once(&cell(2))), fix: None, setting: false, superuser_fix: false }),
            "public relation" => {
                let label = crate::sql::table_label(&cell(2), &cell(3));
                let column = r[5].clone();
                let entry = public_tables.entry(((cell(2), cell(3)), column.is_some())).or_insert_with(|| PublicTable {
                    table: label,
                    columns: column.as_ref().map(|_| Vec::new()),
                    privileges: Vec::new(),
                    inheritance_children: Vec::new(),
                });
                if let (Some(list), Some(c)) = (entry.columns.as_mut(), column) {
                    list.push(c);
                }
                for (p, _) in privileges_of(&r[6]) {
                    if !entry.privileges.contains(&p) {
                        entry.privileges.push(p);
                    }
                }
                entry.privileges.sort();
            }
            "public function" => {
                let (label, category, language, extension) = (cell(2), cell(3), cell(4), cell(5));
                match category.as_str() {
                    "definer" => access.definer_functions.push(label),
                    "extension" => *extensions.entry(extension).or_default() += 1,
                    "language" => access.unsandboxed_functions.push(format!("{label} ({language})")),
                    _ => access.catalog_functions.push(label),
                }
            }
            "public large objects" => {
                let count = cell(2).parse().unwrap_or(0);
                let first = cell(3).trim_matches(|c| c == '{' || c == '}').split(',').filter(|o| !o.is_empty()).map(str::to_string).collect();
                access.large_objects = Some(LargeObjects { count, first });
            }
            "public setting" => access.settings.push(format!("{} ({})", cell(2), cell(6))),
            // One row per role that gave everyone CREATE on the schema. The name as Postgres would
            // write it in SQL tells whether it needs quotes there.
            "public create" => {
                let name = cell(2);
                match creates.iter_mut().find(|c| c.name == name) {
                    Some(found) => found.grantors.push(cell(5)),
                    None => creates.push(Creatable { plain: cell(3) == name, name, owner: cell(4), grantors: vec![cell(5)], database_owner: cell(6) }),
                }
            }
            // Ruling R-EMIT-2: whatever its arguments (Postgres 17 added one).
            "message function" => access.messages.add(r),
            // Ruling C3 of round P3: a setting either role carries, for every database or this one.
            "role setting" => access.problems.push(setting_problem(&role, r[2].as_deref(), &cell(3))),
            "descendant" => {
                let entry = children.entry((cell(2), cell(3))).or_default();
                entry.0.insert(role.clone());
                entry.1.insert((cell(4), cell(5)));
            }
            _ => {}
        }
    }
    for ((role, schema, table, relkind), (names, held, table_allowed)) in columns {
        let label = named_in(&schema, &table);
        let what = if relkind == "S" { "SEQUENCE" } else { "TABLE" };
        let held: Vec<String> = held.into_iter().collect();
        let quoted: Vec<String> = names.iter().map(|c| quote_unseen(&ident(c.clone()))).collect();
        let revoke = if table_allowed { held.join(", ") } else { "ALL".into() };
        access.problems.push(Problem {
            text: format!("{} holds a column grant on {label} ({}: {}), which Chopmark did not make", named(&role), names.iter().map(|c| named(c)).collect::<Vec<_>>().join(", "), held.join(", ")),
            fix: Some(format!(
                "REVOKE {revoke} ({}) ON {what} {} FROM {};",
                quoted.join(", "),
                qualified_unseen(&ident(schema.clone()), &ident(table.clone())),
                quote_unseen(&ident(role.clone()))
            )),
            setting: false, superuser_fix: false,
        });
    }
    // A query on a parent also reads its children's rows, and Postgres checks only the
    // parent's privileges. A chosen table's children must be chosen too; a table everyone
    // may read is listed with its children (design section 18, finding 3).
    let is_chosen = |(schema, table): &(String, String)| chosen.iter().any(|(sc, tb)| sc == schema && tb == table);
    let label = |(schema, table): &(String, String)| named_in(schema, table);
    for (parent_key, (roles_reaching, kids)) in &children {
        let parent = label(parent_key);
        if is_chosen(parent_key) {
            for kid in kids.iter().filter(|k| !is_chosen(k)).map(label) {
                access.problems.push(Problem {
                    text: format!(
                        "{parent} has the inheritance child {kid}, which Chopmark was not given: a query on {parent} also returns the rows of {kid}, and Postgres checks only {parent}'s privileges, so {} can read them. Give Chopmark {kid} too, or do not give it {parent}",
                        roles_reaching.iter().map(|r| named(r)).collect::<Vec<_>>().join(" and ")
                    ),
                    fix: None,
                    setting: false, superuser_fix: false,
                });
            }
        } else {
            for (_, entry) in public_tables.iter_mut().filter(|((key, _), _)| key == parent_key) {
                entry.inheritance_children = kids.iter().map(|(schema, table)| crate::sql::table_label(schema, table)).collect();
            }
        }
    }
    // Ownership first: it is refused whatever else the role holds.
    owned.append(&mut access.problems);
    access.problems = owned;
    access.create_schemas = creates.iter().map(|c| create_schema(&c.name, c.plain, &c.owner, &c.grantors, &c.database_owner)).collect();
    access.public_tables = public_tables.into_values().collect();
    access.extension_functions = extensions.into_iter().map(|(extension, functions)| ExtensionFunctions { extension, functions }).collect();
    access
}

/// The problems as sentences for a person, and the SQL that removes those it can
/// (design section 25).
pub fn problem_parts(problems: &[Problem]) -> (Vec<String>, Vec<String>) {
    (problems.iter().map(|p| format!("{}.", p.text)).collect(), problems.iter().filter_map(|p| p.fix.clone()).collect())
}

/// Whether every problem is a setting of one of the roles (ruling C3 of round P3), so that the
/// sentence before them speaks of settings, not of what the roles can reach.
pub fn only_settings(problems: &[Problem]) -> bool {
    !problems.is_empty() && problems.iter().all(|p| p.setting)
}

/// The statements that remove the problems, each once, in two groups (ruling F6 of round P3):
/// those an administrator can run, and those only a superuser can (a setting the role that ran
/// init may not reset). `settings_need_superuser`: every setting counts as one only a superuser
/// can reset, as at init, after the role running it reset all it could.
pub fn fix_groups(problems: &[Problem], settings_need_superuser: bool) -> (Vec<String>, Vec<String>) {
    let mut administrator: Vec<String> = Vec::new();
    let mut superuser: Vec<String> = Vec::new();
    for p in problems {
        let Some(fix) = &p.fix else { continue };
        let group = if p.superuser_fix || (p.setting && settings_need_superuser) { &mut superuser } else { &mut administrator };
        if !group.contains(fix) {
            group.push(fix.clone());
        }
    }
    // A statement a superuser runs anyway (RESET ALL) is not said twice.
    administrator.retain(|fix| !superuser.contains(fix));
    (administrator, superuser)
}

/// The steps under "To fix" for problems a check found (serve start; ruling F6 of round P3):
/// what an administrator can run, then what only a superuser can.
pub fn fix_steps(problems: &[Problem]) -> Vec<(String, Vec<String>)> {
    let (administrator, superuser) = fix_groups(problems, false);
    let (first, second) = fix_words(problems, &administrator, &superuser);
    let mut steps = Vec::new();
    if !administrator.is_empty() {
        steps.push((format!("An administrator can remove {first}:"), administrator));
    }
    if !superuser.is_empty() {
        steps.push((format!("A superuser can remove {second}:"), superuser));
    }
    steps
}

/// What each group of statements removes, in words (ruling K4 of round P3): beside a superuser's
/// statements, an administrator's are "these settings" when every problem is a setting, and the
/// superuser's are "the others"; alone, each removes "that".
fn fix_words(problems: &[Problem], administrator: &[String], superuser: &[String]) -> (&'static str, &'static str) {
    if administrator.is_empty() || superuser.is_empty() {
        return ("that", "that");
    }
    (if only_settings(problems) { "these settings" } else { "that" }, "the others")
}

/// The problems in one paragraph, for a refusal sent to the agent or kept with a change.
pub fn problems_sentence(problems: &[Problem]) -> String {
    let texts: Vec<&str> = problems.iter().map(|p| p.text.as_str()).collect();
    let lead = if only_settings(problems) {
        "Chopmark's roles now have settings of their own, so Chopmark refuses"
    } else {
        "Chopmark's roles can now reach more than the tables they were given, so Chopmark refuses"
    };
    let mut out = format!("{lead}: {}.", texts.join("; "));
    // Ruling F6 of round P3: "A superuser" where only a superuser can run the statement.
    let (administrator, superuser) = fix_groups(problems, false);
    let (first, second) = fix_words(problems, &administrator, &superuser);
    if !administrator.is_empty() {
        out.push_str(&format!(" An administrator can remove {first} with: {}", administrator.join(" ")));
    }
    if !superuser.is_empty() {
        out.push_str(&format!(" A superuser can remove {second} with: {}", superuser.join(" ")));
    }
    out
}

/// Ruling F3 of round P3: a check of the roles that Postgres cancelled (SQLSTATE 57014, a
/// statement timeout) in a session as `role`, before Chopmark set time limits of its own there.
/// A setting on the role can do that. What to say, the statement that lists the role's settings,
/// and those that remove them (for every database, and for `database`).
pub fn cancelled_check(role: &str, database: &str) -> (String, String, Vec<String>) {
    let shown = crate::sql::shown_name_unseen(role);
    let said = format!(
        "This ran as {shown}, under no time limit of Chopmark's own. A setting on the role can cancel it, such as statement_timeout, and Chopmark's roles must have none."
    );
    let list = format!(
        "SELECT setdatabase, setconfig FROM pg_catalog.pg_db_role_setting WHERE setrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = {});",
        literal_unseen(role)
    );
    let role_sql = crate::sql::quote_unseen(&ident(role.to_string()));
    let remove = vec![
        format!("ALTER ROLE {role_sql} RESET ALL;"),
        format!("ALTER ROLE {role_sql} IN DATABASE {} RESET ALL;", crate::sql::quote_unseen(&ident(database.to_string()))),
    ];
    (said, list, remove)
}

/// Whether a failure is Postgres cancelling a statement (SQLSTATE 57014), as a statement timeout
/// does (ruling F3 of round P3).
pub fn cancelled(error: &crate::pg::PgError) -> bool {
    error.code() == Some("57014")
}

/// Ruling F3 of round P3, for the agent: what follows a check that Postgres cancelled in a session
/// as `role`, in one paragraph.
pub fn cancelled_check_sentence(role: &str, database: &str) -> String {
    let (said, list, remove) = cancelled_check(role, database);
    format!("{said} To see the role's settings, run: {list} To remove them: {} {CANCELLED_ELSEWHERE}", remove.join(" "))
}

/// Ruling K2 of round P3: after the role's settings, where else a time limit can come from.
pub const CANCELLED_ELSEWHERE: &str = "If that list is empty, look at statement_timeout on the database and in the server's settings.";

/// A text as a string literal in SQL printed for a person: single quotes doubled, and a character
/// that does not show, or that the terminal shows as a token, Unicode-escaped (U&'...').
fn literal_unseen(text: &str) -> String {
    let escaped = |c: char| crate::term::needs_token(c) || crate::page::is_unseen(c);
    if !text.chars().any(escaped) {
        return format!("'{}'", text.replace('\'', "''"));
    }
    let mut out = String::from("U&'");
    for c in text.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("''"),
            c if escaped(c) && (c as u32) <= 0xFFFF => out.push_str(&format!("\\{:04X}", c as u32)),
            c if escaped(c) => out.push_str(&format!("\\+{:06X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// The section that says what everyone may reach, or nothing when there is nothing
/// (design section 25): a heading, one sentence, then a group per kind, each with its
/// own line and its items under it, one per line.
pub fn public_lines(access: &Access) -> Vec<Line> {
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    if !access.public_tables.is_empty() {
        let items = access
            .public_tables
            .iter()
            .map(|t| {
                let children = if t.inheritance_children.is_empty() {
                    String::new()
                } else {
                    format!(" (and through it the rows of its inheritance children: {})", t.inheritance_children.join(", "))
                };
                match &t.columns {
                    Some(c) => format!("{} ({}): {}{children}", t.table, c.iter().map(|c| crate::sql::shown_name(c)).collect::<Vec<_>>().join(", "), t.privileges.join(", ")),
                    None => format!("{}: {}{children}", t.table, t.privileges.join(", ")),
                }
            })
            .collect();
        groups.push(("Tables".into(), items));
    }
    if !access.definer_functions.is_empty() {
        groups.push(("Functions that run with their owner's rights".into(), access.definer_functions.clone()));
    }
    if !access.unsandboxed_functions.is_empty() {
        groups.push(("Functions in languages that are not sandboxed: they can do what the server can".into(), access.unsandboxed_functions.clone()));
    }
    if !access.extension_functions.is_empty() {
        groups.push((
            "Extensions whose functions anyone can run".into(),
            access.extension_functions.iter().map(|e| format!("{}: {}", crate::sql::shown_name(&e.extension), crate::term::count(e.functions, "function", "functions"))).collect(),
        ));
    }
    if !access.catalog_functions.is_empty() {
        groups.push(("Functions of the system catalogs anyone can run, beyond Postgres's defaults".into(), access.catalog_functions.clone()));
    }
    if let Some(lo) = &access.large_objects {
        groups.push((
            "Large objects anyone can read or write (read can reach them with lo_get)".into(),
            vec![format!("{} ({}{})", lo.count, lo.first.join(", "), if lo.count as usize > lo.first.len() { ", ..." } else { "" })],
        ));
    }
    if !access.settings.is_empty() {
        groups.push(("Settings anyone may change".into(), access.settings.clone()));
    }
    // Ruling C9 of round P3: the sentence about functions stands only above a list of functions.
    let functions = !access.definer_functions.is_empty()
        || !access.unsandboxed_functions.is_empty()
        || !access.extension_functions.is_empty()
        || !access.catalog_functions.is_empty();
    let mut out = Vec::new();
    if !groups.is_empty() {
        out.extend([Line::blank(), Line::heading("Grants to everyone")]);
        let mut lead = "Chopmark's roles can also reach these, because they are granted to everyone (PUBLIC), and Chopmark cannot revoke that.".to_string();
        if functions {
            lead.push_str(" The agent's read can call these functions.");
        }
        out.extend(crate::term::wrap(&lead, 2, 2));
        for (title, items) in groups {
            out.push(Line::plain(format!("  {title}")));
            // Not prose, so not wrapped; and not to copy, so what does not show is a token.
            out.extend(items.into_iter().map(|i| Line::plain(format!("    {}", crate::term::once(&i)))));
        }
    }
    // Rulings P3-A3 and C1 of round P3: each schema everyone may create objects in, under a
    // heading of its own, with what that means, who can take it from everyone (C7) and the
    // statement. Chopmark does not run it: the schema's grants are the person's.
    if !access.create_schemas.is_empty() {
        out.extend([Line::blank(), Line::heading(CREATE_HEADING)]);
        out.extend(crate::term::wrap(&create_note(&access.reader, &access.writer), 2, 2));
        for found in &access.create_schemas {
            out.extend(crate::term::wrap(&found.line, 4, 6));
            out.push(Line::command(6, found.statement.clone()));
        }
    }
    // Ruling R-EMIT-2: under a heading of its own, so that the sentence above about functions
    // (ruling C9) stays with the functions it is about.
    if !access.messages.rights.is_empty() {
        out.extend([Line::blank(), Line::heading(MESSAGE_HEADING)]);
        out.extend(crate::term::wrap(&access.messages.note(&access.reader), 2, 2));
        out.extend(access.messages.statements().into_iter().map(|m| Line::command(4, m)));
    }
    out
}

/// The built-in function that writes a message into the write-ahead log (ruling R-EMIT-1).
pub const EMIT_MESSAGE: &str = "pg_logical_emit_message";

/// The heading of what init and serve say of it (ruling R-EMIT-2).
pub const MESSAGE_HEADING: &str = "Messages a read can send";

impl Messages {
    /// A row of `MESSAGES`.
    fn add(&mut self, row: &[Option<String>]) {
        self.rights.push((s(&row[2]), row[3].clone()));
        let taken_as = match row[6].as_deref() {
            None => TakenAs::Itself,
            Some("") => TakenAs::None,
            Some(name) => TakenAs::Made(name.to_string()),
        };
        self.given.push(Given { by: row[4].clone(), taken_as, given_on: row[5].is_some() });
    }

    /// How the right at `i` was given: by the function's owner where nothing else is known.
    fn given(&self, i: usize) -> Given {
        self.given.get(i).cloned().unwrap_or_default()
    }

    /// What init, serve and describe say while the reader may execute it (ruling R-EMIT-2): what it
    /// lets a read do, where the right comes from, whom taking it away affects, and, before Postgres
    /// 17, what to do before an upgrade (ruling R6-UPGRADE-1).
    pub fn note(&self, reader: &str) -> String {
        let reader = named(reader);
        let mut who: Vec<Option<&str>> = Vec::new();
        for (_, grantee) in &self.rights {
            if !who.contains(&grantee.as_deref()) {
                who.push(grantee.as_deref());
            }
        }
        let everyone = who.contains(&None);
        let sources: Vec<String> = who
            .iter()
            .map(|grantee| match grantee {
                None => "everyone (PUBLIC) may execute".to_string(),
                Some(role) if named(role) == reader => format!("{reader} itself was granted"),
                Some(role) => format!("{} may execute, a role {reader} is a member of", named(role)),
            })
            .collect();
        let (from, affects) = if everyone {
            ("from everyone", " That affects every role, not only Chopmark's.")
        } else if who.iter().flatten().any(|role| named(role) != reader) {
            ("away", " That affects every role that has it in the same way, not only Chopmark's.")
        } else {
            ("away", "")
        };
        let upgrade = if self.before_17 {
            " Before an upgrade to Postgres 17 or later, grant the right back to everyone, take away every separate grant of this function, so that it stands as in a new database, upgrade, then run what Chopmark prints again: the upgrade fails otherwise."
        } else {
            ""
        };
        // Ruling R7-REVOKE-1.
        let other = if self.given.iter().any(|g| g.by.is_some() && g.taken_as == TakenAs::Itself) {
            " Where a role other than the function's owner gave the right, only a REVOKE that runs as that role takes it back, so the SQL takes on that role first (SET ROLE) and gives it up after (RESET ROLE)."
        } else {
            ""
        };
        // Ruling R8-GRANTOR-1.
        let made = if self.given.iter().any(|g| matches!(g.taken_as, TakenAs::Made(_))) {
            " Where a role that gave the right is a superuser now, a REVOKE it runs acts as the function's owner's and would do nothing, so the SQL makes a role that is a member of it, runs the REVOKE as that one and drops it again, in one transaction, and changes no role that was there."
        } else {
            ""
        };
        let mut stuck: Vec<String> = Vec::new();
        for by in self.given.iter().filter(|g| g.taken_as == TakenAs::None).filter_map(|g| g.by.as_deref()) {
            if !stuck.contains(&named(by)) {
                stuck.push(named(by));
            }
        }
        let none = if stuck.is_empty() {
            String::new()
        } else {
            format!(
                " Chopmark gives no SQL for what {} gave, because no REVOKE run as the role that gave it would take it back: that role no longer has the right with grant option. Give it that again, and Chopmark gives the SQL.",
                crate::term::and_list(&stuck)
            )
        };
        let can = if stuck.is_empty() || self.given.iter().any(|g| g.taken_as != TakenAs::None) {
            format!(" A superuser can take the right {from} with the SQL below, in this database.")
        } else {
            String::new()
        };
        let cascade = if self.given.iter().any(|g| g.given_on) { " A REVOKE with CASCADE also takes the right from the roles it was given on to." } else { "" };
        format!(
            "The agent's read can send a message to the programs that read this database's change stream (logical replication, change data capture), and rolling back the read does not take the message back. Nothing in a table changes. It does this with Postgres's function pg_logical_emit_message, which {}. read refuses a statement that names it, but that is a first check, not a complete one.{can}{other}{made}{none}{cascade}{affects}{upgrade}",
            sources.join(", and which ")
        )
    }

    /// For each grant, what takes it back when a superuser runs it: a REVOKE, run as the role that
    /// made the grant when that is not the owner (Postgres refuses GRANTED BY another role). A role
    /// that gave the right on loses its own last, or Postgres refuses to take it. Nothing for a grant
    /// that no role's REVOKE takes back (ruling R8-GRANTOR-1).
    pub fn statements(&self) -> Vec<String> {
        let quote = |role: &String| crate::sql::quote_unseen(&ident(role.clone()));
        let mut left: Vec<usize> = (0..self.rights.len()).collect();
        let mut out = Vec::new();
        while !left.is_empty() {
            let gave_on = |i: usize| left.iter().any(|&j| self.rights[j].0 == self.rights[i].0 && self.rights[i].1.is_some() && self.given(j).by == self.rights[i].1);
            // Grants never go round in a circle, so there is always one to take.
            let next = left.iter().position(|&i| !gave_on(i)).unwrap_or(0);
            let i = left.remove(next);
            let (arguments, grantee) = &self.rights[i];
            let Given { by, taken_as, given_on } = self.given(i);
            let from = grantee.as_ref().map_or("PUBLIC".to_string(), quote);
            let cascade = if given_on { " CASCADE" } else { "" };
            let revoke = format!("REVOKE EXECUTE ON FUNCTION pg_catalog.{EMIT_MESSAGE}({arguments}) FROM {from}{cascade};");
            out.push(match (by.as_ref().map(quote), taken_as) {
                (None, _) => revoke,
                (Some(role), TakenAs::Itself) => format!("SET ROLE {role}; {revoke} RESET ROLE;"),
                (Some(role), TakenAs::Made(name)) => {
                    let made = quote(&name);
                    format!("BEGIN; CREATE ROLE {made}; GRANT {role} TO {made}; SET LOCAL ROLE {made}; {revoke} RESET ROLE; DROP ROLE {made}; COMMIT;")
                }
                (Some(_), TakenAs::None) => continue,
            });
        }
        out
    }
}

/// The heading of the schemas everyone may create objects in (ruling C1 of round P3).
pub const CREATE_HEADING: &str = "Schemas anyone may create in";

/// What init, serve and describe say of the schemas everyone may create objects in (rulings
/// P3-A3 and C1 of round P3): who can then create there, what that lets them do to other roles,
/// when Chopmark sees it, that Chopmark leaves the grant alone, and that who can remove it follows.
pub fn create_note(reader: &str, writer: &str) -> String {
    format!(
        "Everyone (PUBLIC) may create objects in these schemas, so {reader} and {writer} can create objects there too. Whoever holds either role's password can then create a function there that the server picks instead of the built-in one of the same name, when a call's argument types fit it better, and a role whose search path holds the schema, a superuser included, runs it with its own rights when it makes such a call. Chopmark sees an object its roles own only at its next check of the roles, which runs when Chopmark is used. It does not change a schema's grants. Under each schema is who can remove the CREATE right that everyone has, and the statement to run:"
    )
}

/// One schema everyone may create objects in, as the query gives it: every role that gave
/// everyone CREATE there, and the database's owner (for a schema pg_database_owner owns).
struct Creatable {
    name: String,
    plain: bool,
    owner: String,
    grantors: Vec<String>,
    database_owner: String,
}

/// A role's name in a sentence: as Chopmark shows a name, each character that does not show as
/// its token (rulings C8 and F5 of round P3), for the terminal and the agent alike.
fn named(role: &str) -> String {
    crate::sql::shown_name_unseen(role)
}

/// An object and its schema in a sentence, each as `named`.
fn named_in(schema: &str, name: &str) -> String {
    format!("{}.{}", named(schema), named(name))
}

/// The code points of the names that do not show, each once, in the order of the names (ruling
/// F5 of round P3).
fn names_unseen(names: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in names {
        for code in crate::page::name_unseen_codes(name) {
            if !out.contains(&code) {
                out.push(code);
            }
        }
    }
    out
}

/// A schema everyone may create objects in, with the statement that takes that from everyone
/// (ruling P3-A3), and who must run it (rulings C7 and D2 of round P3). `plain`: Postgres would
/// write the name without quotes (its quote_ident gives it back as it is), and so does Chopmark;
/// any other name is quoted, and in the statement a character that does not show, or that the
/// terminal shows as a token, is Unicode-escaped (ruling C8). A REVOKE takes back only the grants
/// of the role it acts as, and a superuser's acts as the owner: so where only the owner gave
/// everyone CREATE, the owner or a superuser can run it; where another role gave it, that role
/// must, and no superuser is offered (D2).
pub fn create_schema(name: &str, plain: bool, owner: &str, grantors: &[String], database_owner: &str) -> CreateSchema {
    let written = if plain { name.to_string() } else { crate::sql::quote_unseen(&ident(name.to_string())) };
    let schema = if plain { name.to_string() } else { format!("\"{}\"", name.replace('"', "\"\"")) };
    // pg_database_owner (Postgres 14 and later) is whoever owns the database.
    let (owner_said, runs_as_owner, owner_raw) = if owner == "pg_database_owner" && !database_owner.is_empty() {
        (format!("{}, that is the database's owner, {}", named(owner), named(database_owner)), named(database_owner), database_owner)
    } else {
        (named(owner), named(owner), owner)
    };
    let mut other_grantors: Vec<&str> = grantors.iter().map(String::as_str).filter(|g| *g != owner).collect();
    other_grantors.dedup();
    let others: Vec<String> = other_grantors.iter().map(|g| named(g)).collect();
    // The names who_can_remove holds, as they are (ruling F5 of round P3).
    let mut in_who: Vec<&str> = Vec::new();
    let run_by = if others.is_empty() {
        in_who.push(owner_raw);
        format!("{runs_as_owner}, or a superuser, can run")
    } else {
        let mut gave = others.clone();
        if grantors.iter().any(|g| g == owner) {
            gave.insert(0, runs_as_owner.clone());
            in_who.push(owner_raw);
        }
        in_who.extend(other_grantors.iter().copied());
        let must = if gave.len() == 1 { format!("so {} must run", gave[0]) } else { "so each of them must run".to_string() };
        format!(
            "{} gave everyone CREATE here, and a REVOKE takes back only the grants of the role that runs it, {must}",
            crate::term::and_list(&gave)
        )
    };
    CreateSchema {
        unseen: crate::page::name_unseen_codes(name),
        line: format!("{}, owned by {owner_said}: {run_by}:", crate::term::once(&schema)),
        schema,
        owner: crate::sql::shown_name(owner),
        owner_unseen: crate::page::name_unseen_codes(owner),
        who_can_remove: format!("{run_by} the statement."),
        who_can_remove_unseen: names_unseen(&in_who),
        statement: format!("REVOKE CREATE ON SCHEMA {written} FROM PUBLIC;"),
    }
}

/// Ruling C3 of round P3: a setting `role` carries (`setting`, as pg_db_role_setting holds it:
/// name=value), for every database, or for this one (`database`). Its name is said, never its
/// value; the statement resets that one setting, or all of them when its name is not a plain one.
fn setting_problem(role: &str, database: Option<&str>, setting: &str) -> Problem {
    let name = setting.split_once('=').map_or(setting, |(n, _)| n);
    let plain = !name.is_empty()
        && name.split('.').all(|part| {
            let b = part.as_bytes();
            !b.is_empty() && (b[0].is_ascii_lowercase() || b[0] == b'_') && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'$')
        });
    // Ruling F5 of round P3: in the text each character that does not show is a token, and in the
    // statement a Unicode escape, so that what a person reads is what runs.
    let (place, target) = match database {
        Some(db) => (format!("in database {}", named(db)), format!(" IN DATABASE {}", crate::sql::quote_unseen(&ident(db.to_string())))),
        None => ("for every database".to_string(), String::new()),
    };
    let shown = if plain { name.to_string() } else { quoted(name) };
    Problem {
        text: format!("{} has a setting of its own, {shown}, {place}: a setting changes how the role's sessions run, and Chopmark's roles must have none", named(role)),
        fix: Some(format!("ALTER ROLE {}{target} RESET {};", crate::sql::quote_unseen(&ident(role.to_string())), if plain { name } else { "ALL" })),
        setting: true,
        // Ruling F6 of round P3: the role that ran init may reset only a setting whose context
        // is `user`; any other one only a superuser may (or a role SET on it was granted to).
        superuser_fix: !user_setting(name),
    }
}

/// Whether a setting's context is `user` (ruling F6 of round P3): whoever may change the role may
/// reset it. Every other setting, a custom one included, only a superuser may, or a role it was
/// granted SET on (Postgres 15 and later).
fn user_setting(name: &str) -> bool {
    USER_SETTINGS.iter().any(|s| s.eq_ignore_ascii_case(name))
}

/// The settings whose context is `user` in Postgres 15, 16, 17 and 18 (`postgres --describe-config`,
/// every setting of that context in any of them; none of them has another context in another of
/// those versions). One left out is said to need a superuser, which is true of every setting.
const USER_SETTINGS: [&str; 140] = [
    "array_nulls", "backend_flush_after", "backslash_quote", "bytea_output", "check_function_bodies", "client_connection_check_interval",
    "client_encoding", "client_min_messages", "commit_siblings", "constraint_exclusion", "cpu_index_tuple_cost", "cpu_operator_cost",
    "cpu_tuple_cost", "createrole_self_grant", "cursor_tuple_fraction", "DateStyle", "debug_pretty_print", "debug_print_parse",
    "debug_print_plan", "debug_print_rewritten", "default_statistics_target", "default_tablespace", "default_table_access_method", "default_text_search_config",
    "default_toast_compression", "default_transaction_deferrable", "default_transaction_isolation", "default_transaction_read_only", "effective_cache_size", "effective_io_concurrency",
    "enable_async_append", "enable_bitmapscan", "enable_distinct_reordering", "enable_gathermerge", "enable_group_by_reordering", "enable_hashagg",
    "enable_hashjoin", "enable_incremental_sort", "enable_indexonlyscan", "enable_indexscan", "enable_material", "enable_memoize",
    "enable_mergejoin", "enable_nestloop", "enable_parallel_append", "enable_parallel_hash", "enable_partitionwise_aggregate", "enable_partitionwise_join",
    "enable_partition_pruning", "enable_presorted_aggregate", "enable_self_join_elimination", "enable_seqscan", "enable_sort", "enable_tidscan",
    "escape_string_warning", "exit_on_error", "extra_float_digits", "file_copy_method", "from_collapse_limit", "geqo",
    "geqo_effort", "geqo_generations", "geqo_pool_size", "geqo_seed", "geqo_selection_bias", "geqo_threshold",
    "gin_fuzzy_search_limit", "gin_pending_list_limit", "hash_mem_multiplier", "icu_validation_level", "idle_in_transaction_session_timeout", "idle_session_timeout",
    "IntervalStyle", "io_combine_limit", "jit", "jit_above_cost", "jit_inline_above_cost", "jit_optimize_above_cost",
    "join_collapse_limit", "lc_monetary", "lc_numeric", "lc_time", "local_preload_libraries", "lock_timeout",
    "logical_decoding_work_mem", "log_parameter_max_length_on_error", "maintenance_io_concurrency", "maintenance_work_mem", "max_parallel_maintenance_workers", "max_parallel_workers",
    "max_parallel_workers_per_gather", "md5_password_warnings", "min_parallel_index_scan_size", "min_parallel_table_scan_size", "parallel_leader_participation", "parallel_setup_cost",
    "parallel_tuple_cost", "password_encryption", "plan_cache_mode", "quote_all_identifiers", "random_page_cost", "recursive_worktable_factor",
    "row_security", "scram_iterations", "search_path", "seq_page_cost", "standard_conforming_strings", "statement_timeout",
    "stats_fetch_consistency", "synchronize_seqscans", "synchronous_commit", "tcp_keepalives_count", "tcp_keepalives_idle", "tcp_keepalives_interval",
    "tcp_user_timeout", "temp_buffers", "temp_tablespaces", "TimeZone", "timezone_abbreviations", "transaction_timeout",
    "transform_null_equals", "vacuum_buffer_usage_limit", "vacuum_cost_delay", "vacuum_cost_limit", "vacuum_cost_page_dirty", "vacuum_cost_page_hit",
    "vacuum_cost_page_miss", "vacuum_failsafe_age", "vacuum_freeze_min_age", "vacuum_freeze_table_age", "vacuum_max_eager_freeze_failure_rate", "vacuum_multixact_failsafe_age",
    "vacuum_multixact_freeze_min_age", "vacuum_multixact_freeze_table_age", "vacuum_truncate", "wal_sender_timeout", "wal_skip_threshold", "work_mem",
    "xmlbinary", "xmloption",
];

#[cfg(test)]
mod tests {
    use super::*;

    /// The items of the section about what everyone may reach, as the terminal shows them.
    fn reach_items(access: &Access) -> Vec<String> {
        crate::term::render(&public_lines(access), crate::term::Style::PLAIN)
            .lines()
            .filter_map(|l| l.strip_prefix("    "))
            .map(str::to_string)
            .collect()
    }

    /// Chosen tables as a configuration written by release 0.2 records them: no actions.
    fn tables(pairs: &[(&str, &str)]) -> Vec<TableSettings> {
        pairs.iter().map(|(s, n)| TableSettings { schema: s.to_string(), name: n.to_string(), actions: None, sequences: vec![] }).collect()
    }

    fn row(cells: &[Option<&str>]) -> Vec<Cell> {
        cells.iter().map(|c| c.map(str::to_string)).collect()
    }

    #[test]
    fn the_reader_may_only_read_the_chosen_tables_and_the_writer_also_update_them_and_mark() {
        let chosen = tables(&[("public", "items")]);
        let roles = ("r", "w");
        assert_eq!(expected("r", roles, "public", "items", &chosen), BTreeSet::from(["SELECT"]));
        assert_eq!(expected("r", roles, "public", "other", &chosen), BTreeSet::new());
        assert_eq!(expected("r", roles, "chopmark", "applied", &chosen), BTreeSet::new());
        assert_eq!(expected("w", roles, "public", "items", &chosen), BTreeSet::from(["SELECT", "UPDATE"]));
        assert_eq!(expected("w", roles, "chopmark", "applied", &chosen), BTreeSet::from(["INSERT", "SELECT"]));
        assert_eq!(expected("w", roles, "chopmark", "installation", &chosen), BTreeSet::from(["SELECT"]));
        let pairs = vec![("public".to_string(), "items".to_string())];
        assert_eq!(expected_schema("r", roles, "chopmark", &pairs), BTreeSet::new());
        assert_eq!(expected_schema("w", roles, "chopmark", &pairs), BTreeSet::from(["USAGE"]));
        assert_eq!(expected_function("w", roles, "pg_catalog", "pg_control_system", ""), BTreeSet::from(["EXECUTE"]));
        assert_eq!(expected_function("r", roles, "pg_catalog", "pg_control_system", ""), BTreeSet::new());
    }

    #[test]
    fn the_writer_may_take_exactly_the_actions_and_sequences_init_recorded() {
        // Design section 23, D2: the configuration records what was granted, and the check
        // expects exactly that; a table release 0.2 set up records nothing and keeps UPDATE.
        use crate::catalog::SequenceGrant;
        use crate::model::Action;
        let roles = ("r", "w");
        let mut all = tables(&[("public", "orders"), ("public", "notes"), ("public", "old")]);
        all[0].actions = Some(vec![Action::Update, Action::Insert, Action::Delete]);
        all[0].sequences = vec![
            SequenceGrant { schema: "public".into(), name: "orders_id_seq".into(), privilege: "USAGE".into() },
            SequenceGrant { schema: "public".into(), name: "orders_ref_seq".into(), privilege: "SELECT".into() },
        ];
        all[1].actions = Some(vec![Action::Delete]);
        assert_eq!(expected("w", roles, "public", "orders", &all), BTreeSet::from(["DELETE", "INSERT", "SELECT", "UPDATE"]));
        assert_eq!(expected("w", roles, "public", "notes", &all), BTreeSet::from(["DELETE", "SELECT"]));
        assert_eq!(expected("w", roles, "public", "old", &all), BTreeSet::from(["SELECT", "UPDATE"]));
        assert_eq!(expected("w", roles, "public", "orders_id_seq", &all), BTreeSet::from(["USAGE"]));
        assert_eq!(expected("w", roles, "public", "orders_ref_seq", &all), BTreeSet::from(["SELECT"]));
        assert_eq!(expected("r", roles, "public", "orders_id_seq", &all), BTreeSet::new());
        // Nothing granted on a table that supported no action.
        all[1].actions = Some(vec![]);
        assert_eq!(expected("w", roles, "public", "notes", &all), BTreeSet::new());
        // An INSERT the configuration does not record is a grant Chopmark did not make.
        let rows = vec![row(&[Some("relation"), Some("w"), Some("public"), Some("notes"), Some("r"), None, Some("INSERT,SELECT")])];
        all[1].actions = Some(vec![Action::Delete]);
        let access = classify(&rows, roles, "op", &all);
        assert_eq!(access.problems.len(), 1);
        assert_eq!(access.problems[0].text, "w can INSERT on public.notes through a grant Chopmark did not make");
        assert_eq!(access.problems[0].fix.as_deref(), Some("REVOKE INSERT ON TABLE \"public\".\"notes\" FROM \"w\";"));
    }

    #[test]
    fn a_grant_to_everyone_never_hides_a_grant_to_the_role() {
        // Second review, new defect 2: each grant is its own entry; PUBLIC's are reported apart.
        let chosen = tables(&[("public", "chosen")]);
        let rows = vec![
            row(&[Some("attributes"), Some("r"), Some(""), None, None, None, None]),
            row(&[Some("attributes"), Some("w"), Some(""), None, None, None, None]),
            row(&[Some("owns"), Some("r"), Some("table public.open_all"), None, None, None, None]),
            row(&[Some("relation"), Some("r"), Some("public"), Some("chosen"), Some("r"), None, Some("SELECT")]),
            row(&[Some("relation"), Some("r"), Some("public"), Some("users"), Some("r"), Some("password_hash"), Some("SELECT")]),
            row(&[Some("relation"), Some("r"), Some("public"), Some("notes"), Some("r"), None, Some("SELECT")]),
            row(&[Some("relation"), Some("w"), Some("public"), Some("chosen"), Some("r"), None, Some("SELECT,UPDATE+")]),
            row(&[Some("function"), Some("r"), Some("public"), Some("peek"), Some(""), Some("f definer"), Some("EXECUTE")]),
            row(&[Some("function"), Some("w"), Some("pg_catalog"), Some("pg_control_system"), Some(""), Some("f"), Some("EXECUTE")]),
            row(&[Some("schema"), Some("w"), Some("chopmark"), None, None, None, Some("USAGE")]),
            row(&[Some("schema"), Some("r"), Some("public"), None, None, None, Some("CREATE,USAGE")]),
            row(&[Some("database"), Some("r"), Some("app"), None, None, None, Some("CONNECT,TEMPORARY")]),
            row(&[Some("large object"), Some("r"), Some("16430"), None, None, None, Some("SELECT")]),
            row(&[Some("other"), Some("r"), Some("type public.mood"), None, None, None, None]),
            row(&[Some("public relation"), None, Some("public"), Some("users"), Some("r"), Some("id"), Some("SELECT")]),
            row(&[Some("public relation"), None, Some("public"), Some("open_all"), Some("r"), None, Some("SELECT,UPDATE")]),
            row(&[Some("public function"), None, Some("public.peek()"), Some("definer"), Some("sql"), None, None]),
            row(&[Some("public function"), None, Some("public.raw_lo(oid)"), Some("language"), Some("internal"), None, None]),
            row(&[Some("public function"), None, Some("public.digest(text,text)"), Some("extension"), Some("c"), Some("pgcrypto"), None]),
            row(&[Some("public function"), None, Some("public.armor(bytea)"), Some("extension"), Some("c"), Some("pgcrypto"), None]),
            row(&[Some("public function"), None, Some("pg_catalog.pg_read_file(text)"), Some("beyond the defaults"), Some("internal"), None, None]),
            row(&[Some("public large objects"), None, Some("1"), Some("{16430}"), Some("off"), None, None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &chosen);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts[0], "r owns table public.open_all, so it can do anything with it; Chopmark's roles must own nothing", "ownership comes first");
        for expected in [
            "r can SELECT on public.notes through a grant Chopmark did not make",
            "w holds UPDATE on public.chosen WITH GRANT OPTION, which Chopmark did not give",
            "r can run public.peek(), which runs with its owner's rights, through a grant Chopmark did not make",
            "r holds CREATE on schema public through a grant Chopmark did not make",
            "r holds TEMPORARY on database app through a grant Chopmark did not make",
            "r can SELECT large object 16430 through a grant Chopmark did not make",
            "r holds a grant on type public.mood that Chopmark did not make",
            "r holds a column grant on public.users (password_hash: SELECT), which Chopmark did not make",
        ] {
            assert!(texts.contains(&expected), "missing {expected:?} in {texts:#?}");
        }
        assert_eq!(texts.len(), 9, "{texts:#?}");
        let fixes: Vec<&str> = access.problems.iter().filter_map(|p| p.fix.as_deref()).collect();
        assert!(fixes.contains(&"REVOKE ALL (\"password_hash\") ON TABLE \"public\".\"users\" FROM \"r\";"), "{fixes:#?}");
        assert!(fixes.contains(&"REVOKE CREATE ON SCHEMA \"public\" FROM \"r\";"), "the expected USAGE stays: {fixes:#?}");
        assert!(fixes.contains(&"REVOKE GRANT OPTION FOR UPDATE ON TABLE \"public\".\"chosen\" FROM \"w\";"), "{fixes:#?}");
        assert_eq!(
            access.public_tables,
            vec![
                PublicTable { table: "public.open_all".into(), columns: None, privileges: vec!["SELECT".into(), "UPDATE".into()], inheritance_children: vec![] },
                PublicTable { table: "public.users".into(), columns: Some(vec!["id".into()]), privileges: vec!["SELECT".into()], inheritance_children: vec![] },
            ]
        );
        assert_eq!(access.definer_functions, vec!["public.peek()"]);
        assert_eq!(access.unsandboxed_functions, vec!["public.raw_lo(oid) (internal)"]);
        assert_eq!(access.extension_functions, vec![ExtensionFunctions { extension: "pgcrypto".into(), functions: 2 }]);
        assert_eq!(access.catalog_functions, vec!["pg_catalog.pg_read_file(text)"]);
        assert_eq!(access.large_objects, Some(LargeObjects { count: 1, first: vec!["16430".into()] }));
    }

    #[test]
    fn a_table_granted_to_everyone_is_listed_whole_beside_its_column_grants() {
        // Design section 17, finding 1: the query reads the table's access list and each
        // column's separately; both kinds of row for one table are both kept.
        let rows = vec![
            row(&[Some("public relation"), None, Some("public"), Some("tokens"), Some("r"), None, Some("SELECT")]),
            row(&[Some("public relation"), None, Some("public"), Some("tokens"), Some("r"), Some("id"), Some("SELECT")]),
            row(&[Some("public relation"), None, Some("public"), Some("tokens"), Some("r"), Some("token"), Some("UPDATE")]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        assert_eq!(
            access.public_tables,
            vec![
                PublicTable { table: "public.tokens".into(), columns: None, privileges: vec!["SELECT".into()], inheritance_children: vec![] },
                PublicTable { table: "public.tokens".into(), columns: Some(vec!["id".into(), "token".into()]), privileges: vec!["SELECT".into(), "UPDATE".into()], inheritance_children: vec![] },
            ]
        );
        assert_eq!(
            reach_items(&access),
            ["public.tokens: SELECT".to_string(), "public.tokens (id, token): SELECT, UPDATE".to_string()]
        );
        // The query has a part for each access list, and neither joins the other's.
        let query = query_for(16);
        assert_eq!(query.matches("'public relation'").count(), 2);
        assert!(query.contains("aclexplode(c.relacl) x") && query.contains("aclexplode(att.attacl) x"));
    }

    #[test]
    fn a_chosen_table_with_children_not_chosen_is_a_problem_and_a_public_one_lists_them() {
        // Design section 18, finding 3.
        let chosen = tables(&[("public", "parent"), ("public", "kid_chosen")]);
        let rows = vec![
            row(&[Some("descendant"), Some("r"), Some("public"), Some("parent"), Some("public"), Some("kid"), None]),
            row(&[Some("descendant"), Some("w"), Some("public"), Some("parent"), Some("public"), Some("kid"), None]),
            row(&[Some("descendant"), Some("r"), Some("public"), Some("parent"), Some("public"), Some("kid_chosen"), None]),
            row(&[Some("public relation"), None, Some("public"), Some("open"), Some("r"), None, Some("SELECT")]),
            row(&[Some("descendant"), Some("r"), Some("public"), Some("open"), Some("public"), Some("open_kid"), None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &chosen);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts.len(), 1, "{texts:#?}");
        assert!(
            texts[0].starts_with("public.parent has the inheritance child public.kid, which Chopmark was not given: a query on public.parent also returns the rows of public.kid, and Postgres checks only public.parent's privileges, so r and w can read them"),
            "{}",
            texts[0]
        );
        assert_eq!(access.public_tables[0].inheritance_children, vec!["public.open_kid"]);
        assert_eq!(reach_items(&access)[0], "public.open: SELECT (and through it the rows of its inheritance children: public.open_kid)");
        assert!(query_for(16).contains("'descendant'") && query_for(16).contains("WITH RECURSIVE"));
    }

    #[test]
    fn names_with_dots_cannot_pass_for_one_another_in_the_inheritance_check() {
        // A real child a."b.c" was not chosen; a decoy "a.b".c was. Joined as text, both are "a.b.c".
        let chosen = tables(&[("a", "parent"), ("a.b", "c")]);
        let rows = vec![row(&[Some("descendant"), Some("r"), Some("a"), Some("parent"), Some("a"), Some("b.c"), None])];
        let access = classify(&rows, ("r", "w"), "op", &chosen);
        assert_eq!(access.problems.len(), 1, "the child that was not chosen passed for the decoy");
        assert!(access.problems[0].text.contains("inheritance child"), "{}", access.problems[0].text);
        // A parent granted to everyone gets only its own children, not those of a table with the same joined name.
        let rows = vec![
            row(&[Some("public relation"), None, Some("x"), Some("y.z"), Some("r"), None, Some("SELECT")]),
            row(&[Some("public relation"), None, Some("x.y"), Some("z"), Some("r"), None, Some("SELECT")]),
            row(&[Some("descendant"), Some("r"), Some("x.y"), Some("z"), Some("x.y"), Some("kid"), None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        assert_eq!(access.public_tables.len(), 2, "two tables with the same joined name are listed apart");
        assert_eq!(access.public_tables.iter().filter(|t| !t.inheritance_children.is_empty()).count(), 1);
    }

    #[test]
    fn a_missing_role_and_elevated_attributes_are_problems() {
        let rows = vec![
            row(&[Some("attributes"), Some("r"), Some("missing"), None, None, None, None]),
            row(&[Some("attributes"), Some("w"), Some("SUPERUSER, BYPASSRLS"), None, None, None, None]),
            row(&[Some("member"), Some("r"), Some("club"), None, None, None, None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts[0], "the role r does not exist");
        assert!(texts[1].starts_with("w has SUPERUSER, BYPASSRLS"));
        assert!(texts[2].starts_with("r is a member of club"));
    }

    #[test]
    fn a_member_of_the_reader_or_writer_other_than_the_operator_is_a_problem() {
        // Design section 22.2.
        let rows = vec![
            row(&[Some("granted"), Some("w"), Some("op"), None, None, None, None]),
            row(&[Some("granted"), Some("w"), Some("spy"), None, None, None, None]),
            row(&[Some("granted"), Some("r"), Some("odd\nname\u{1b}[2J"), None, None, None, None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts.len(), 2, "{texts:#?}");
        assert!(texts[0].starts_with("\"spy\" is a member of \"w\", so it can act as \"w\""), "{}", texts[0]);
        assert!(texts[0].contains("Only the role that ran init (\"op\")") && texts[0].contains("--role-prefix"), "{}", texts[0]);
        assert_eq!(access.problems[0].fix.as_deref(), Some("REVOKE \"w\" FROM \"spy\";"));
        assert!(texts[1].starts_with("\"odd<U+000A>name<U+001B>[2J\" is a member of \"r\""), "{}", texts[1]);
        assert!(!texts[1].chars().any(char::is_control));
        assert_eq!(access.problems[1].fix, None, "no SQL is shown for a name with control characters");
    }

    #[test]
    fn the_marker_schema_and_tables_must_be_owned_by_the_operator() {
        // Design section 22.2.
        let rows = vec![
            row(&[Some("marker owner"), None, Some("schema"), Some("chopmark"), None, Some("op"), None]),
            row(&[Some("marker owner"), None, Some("table"), Some("chopmark"), Some("applied"), Some("squatter"), None]),
            row(&[Some("marker owner"), None, Some("table"), Some("chopmark"), Some("installation"), Some("op"), None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts.len(), 1, "{texts:#?}");
        assert!(texts[0].starts_with("the table \"chopmark\".\"applied\" is owned by \"squatter\", not by \"op\", the role that ran init"), "{}", texts[0]);
        let access = classify(&rows[..1], ("r", "w"), "someone", &[]);
        assert!(access.problems[0].text.starts_with("the schema \"chopmark\" is owned by \"op\", not by \"someone\""), "{}", access.problems[0].text);
        let query = query_for(16);
        assert!(query.contains("'granted'") && query.contains("'marker owner'"));
    }

    #[test]
    fn the_settings_part_is_asked_only_of_postgres_15_and_later() {
        assert!(query_for(15).contains("pg_parameter_acl"));
        assert!(!query_for(14).contains("pg_parameter_acl"));
        assert!(!query_for(16).contains("@parameters"));
    }

    #[test]
    fn a_schema_everyone_may_create_in_is_reported_with_the_statement_that_removes_it_and_not_refused() {
        // Ruling P3-A3: on every version, reported, not refused; Chopmark changes no schema grant.
        // Each row: the name, the name as Postgres's quote_ident writes it, the owner, the role
        // that gave everyone CREATE, and the database's owner.
        let create = |name: &'static str, written: &'static str| row(&[Some("public create"), None, Some(name), Some(written), Some("own"), Some("own"), Some("own")]);
        let rows = vec![create("public", "public"), create("Odd \"name\"", "\"Odd \"\"name\"\"\""), create("user", "\"user\""), create("bad\u{1b}[2J", "\"bad\u{1b}[2J\"")];
        let access = classify(&rows, ("chopmark_reader", "chopmark_writer"), "op", &[]);
        assert!(access.problems.is_empty(), "{:?}", access.problems);
        let statements: Vec<&str> = access.create_schemas.iter().map(|c| c.statement.as_str()).collect();
        assert_eq!(
            statements,
            [
                "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
                "REVOKE CREATE ON SCHEMA \"Odd \"\"name\"\"\" FROM PUBLIC;",
                // A keyword is quoted, as Postgres says it must be.
                "REVOKE CREATE ON SCHEMA \"user\" FROM PUBLIC;",
                // A character the terminal would act on is never in the statement shown.
                "REVOKE CREATE ON SCHEMA U&\"bad\\001B[2J\" FROM PUBLIC;",
            ]
        );
        assert_eq!(access.create_schemas[0].schema, "public");
        assert_eq!(access.create_schemas[1].schema, "\"Odd \"\"name\"\"\"");
        let text = crate::term::render(&public_lines(&access), crate::term::Style::PLAIN);
        // Ruling C1 of round P3: under a heading of its own, never under "Grants to everyone".
        assert!(text.starts_with("\nSchemas anyone may create in\n"), "{text}");
        assert!(!text.contains("Grants to everyone") && !text.contains("can also reach"), "{text}");
        // One paragraph: the schema, both roles, that they can create, and the statement.
        let section = text.trim_start_matches('\n');
        assert!(!section.contains("\n\n"), "{text}");
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            joined.contains(
                "Everyone (PUBLIC) may create objects in these schemas, so chopmark_reader and chopmark_writer can create objects there too. Whoever holds either role's password can then create a function there that the server picks instead of the built-in one of the same name, when a call's argument types fit it better, and a role whose search path holds the schema, a superuser included, runs it with its own rights when it makes such a call. Chopmark sees an object its roles own only at its next check of the roles, which runs when Chopmark is used. It does not change a schema's grants. Under each schema is who can remove the CREATE right that everyone has, and the statement to run:"
            ),
            "{text}"
        );
        // Ruling C7: the owner is named, and who can run the statement.
        assert!(text.contains("\n    public, owned by own: own, or a superuser, can run:\n      REVOKE CREATE ON SCHEMA public FROM PUBLIC;\n"), "{text}");
        assert!(!text.contains('\u{1b}'), "{text}");
        // Asked of every version, from the schema's own access list, one row per role that gave it.
        for major in [14, 15, 16, 18] {
            let query = query_for(major);
            assert!(query.contains("SELECT 'public create'") && query.contains("x.grantee = 0 AND x.privilege_type = 'CREATE'"), "{major}");
            assert!(query.contains("pg_catalog.pg_get_userbyid(x.grantor)") && query.contains("pg_catalog.pg_get_userbyid(n.nspowner)"), "{major}");
        }
        // describe gives the same facts, the roles named, and what the grant lets them do.
        let described = serde_json::to_string(&crate::engine::postgres::describe::GrantedToEveryone::from_access(&access)).unwrap();
        assert!(described.contains("\"schemas_anyone_may_create_in\":{\"note\":\"Everyone (PUBLIC) may create objects in these schemas, so chopmark_reader and chopmark_writer can create"), "{described}");
        assert!(described.contains("search path holds the schema, a superuser included, runs it with its own rights"), "{described}");
        assert!(
            described.contains("{\"schema\":\"public\",\"owner\":\"own\",\"who_can_remove\":\"own, or a superuser, can run the statement.\",\"statement\":\"REVOKE CREATE ON SCHEMA public FROM PUBLIC;\"}"),
            "{described}"
        );
        // A control character in a name is listed, as for tables and columns (ruling C8).
        assert!(described.contains("\"unseen\":[\"U+001B\"]"), "{described}");
        let none = serde_json::to_string(&crate::engine::postgres::describe::GrantedToEveryone::from_access(&classify(&[], ("r", "w"), "op", &[]))).unwrap();
        assert!(!none.contains("schemas_anyone_may_create_in"), "absent when there is none: {none}");
        // Nothing to say: no section.
        assert!(public_lines(&classify(&[], ("r", "w"), "op", &[])).is_empty());
    }

    #[test]
    fn problems_are_followed_by_the_sql_that_removes_them() {
        let (texts, fixes) = problem_parts(&[
            Problem { text: "r is a member of club".into(), fix: Some("REVOKE \"club\" FROM \"r\";".into()), setting: false, superuser_fix: false },
            Problem { text: "r owns public.t".into(), fix: None, setting: false, superuser_fix: false },
        ]);
        assert_eq!(texts, vec!["r is a member of club.", "r owns public.t."]);
        assert_eq!(fixes, vec!["REVOKE \"club\" FROM \"r\";"]);
    }

    /// The schema report of `rows`, as the terminal shows it, wrapped lines joined.
    fn create_report(rows: &[Vec<Cell>]) -> (Access, String) {
        let access = classify(rows, ("r", "w"), "op", &[]);
        let text = crate::term::render(&public_lines(&access), crate::term::Style::PLAIN);
        (access, text)
    }

    #[test]
    fn c7_the_report_names_the_owner_and_who_must_run_the_statement() {
        // Ruling C7 of round P3, with D2. A REVOKE takes back only its runner's grants, and a
        // superuser's acts as the owner: where another role gave everyone CREATE, that role must
        // run it, and no superuser is offered.
        let (access, text) = create_report(&[row(&[Some("public create"), None, Some("s2"), Some("s2"), Some("app_owner"), Some("helper"), Some("app_owner")])]);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            joined.contains("s2, owned by app_owner: helper gave everyone CREATE here, and a REVOKE takes back only the grants of the role that runs it, so helper must run: REVOKE CREATE ON SCHEMA s2 FROM PUBLIC;"),
            "{text}"
        );
        assert!(text.contains("\n    s2, owned by app_owner: ") && text.contains("\n      REVOKE CREATE ON SCHEMA s2 FROM PUBLIC;\n"), "{text}");
        assert!(!text.contains("superuser, can run"), "{text}");
        assert_eq!(access.create_schemas[0].owner, "app_owner");
        assert_eq!(access.create_schemas[0].who_can_remove, "helper gave everyone CREATE here, and a REVOKE takes back only the grants of the role that runs it, so helper must run the statement.");
        // Two roles gave it, the owner one of them: each must run it.
        let (_, text) = create_report(&[
            row(&[Some("public create"), None, Some("s3"), Some("s3"), Some("own"), Some("helper"), Some("own")]),
            row(&[Some("public create"), None, Some("s3"), Some("s3"), Some("own"), Some("own"), Some("own")]),
        ]);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(joined.contains("s3, owned by own: own and helper gave everyone CREATE here, and a REVOKE takes back only the grants of the role that runs it, so each of them must run: REVOKE CREATE ON SCHEMA s3 FROM PUBLIC;"), "{text}");
        assert_eq!(text.matches("REVOKE CREATE ON SCHEMA s3").count(), 1, "one statement per schema: {text}");
        // public on Postgres 15 and later is owned by pg_database_owner, which is the database's owner.
        let (_, text) = create_report(&[row(&[Some("public create"), None, Some("public"), Some("public"), Some("pg_database_owner"), Some("pg_database_owner"), Some("app_owner")])]);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(joined.contains("public, owned by pg_database_owner, that is the database's owner, app_owner: app_owner, or a superuser, can run: REVOKE CREATE ON SCHEMA public FROM PUBLIC;"), "{text}");
        // On Postgres 14 public is owned by the superuser that made the cluster.
        let (_, text) = create_report(&[row(&[Some("public create"), None, Some("public"), Some("public"), Some("postgres"), Some("postgres"), Some("app_owner")])]);
        assert!(text.contains("\n    public, owned by postgres: postgres, or a superuser, can run:\n"), "{text}");
    }

    #[test]
    fn c8_a_name_with_characters_that_do_not_show_is_flagged_and_written_with_tokens() {
        // Ruling C8 of round P3: describe lists them in `unseen`, as for tables and columns; the
        // terminal writes them as tokens, and the statement Unicode-escapes them.
        let tags = "tag\u{E0049}\u{E0047}";
        let rows = vec![
            row(&[Some("public create"), None, Some("zw\u{200B}space"), Some("\"zw\u{200B}space\""), Some("own"), Some("own"), Some("own")]),
            row(&[Some("public create"), None, Some(tags), Some("\"tag\u{E0049}\u{E0047}\""), Some("own"), Some("own"), Some("own")]),
        ];
        let (access, text) = create_report(&rows);
        assert!(!text.chars().any(|c| c == '\u{200B}' || ('\u{E0000}'..='\u{E007F}').contains(&c)), "{text:?}");
        assert!(text.contains("\n    \"zw<U+200B>space\", owned by own:"), "{text}");
        assert!(text.contains("\n      REVOKE CREATE ON SCHEMA U&\"zw\\200Bspace\" FROM PUBLIC;\n"), "{text}");
        assert!(text.contains("\"tag<U+E0049><U+E0047>\", owned by own:"), "{text}");
        assert!(text.contains("REVOKE CREATE ON SCHEMA U&\"tag\\+0E0049\\+0E0047\" FROM PUBLIC;"), "{text}");
        assert_eq!(access.create_schemas[0].unseen, vec!["U+200B"]);
        assert_eq!(access.create_schemas[1].unseen, vec!["U+E0049", "U+E0047"]);
        // describe gives the name as it is, with the list beside it.
        assert_eq!(access.create_schemas[0].schema, "\"zw\u{200B}space\"");
        let described = serde_json::to_string(&access.create_schemas[1]).unwrap();
        assert!(described.contains("\"unseen\":[\"U+E0049\",\"U+E0047\"]"), "{described}");
        // A name whose characters all show carries no list.
        let (access, _) = create_report(&[row(&[Some("public create"), None, Some("public"), Some("public"), Some("own"), Some("own"), Some("own")])]);
        assert!(!serde_json::to_string(&access.create_schemas[0]).unwrap().contains("unseen"));
    }

    #[test]
    fn r_emit_2_the_message_function_is_reported_under_its_own_heading_with_one_statement_for_each_form() {
        let form = |args: &'static str| row(&[Some("message function"), None, Some(args), None, None, None, None]);
        let (access, text) = create_report(&[form("boolean, text, text, boolean"), form("boolean, text, bytea, boolean")]);
        assert!(access.problems.is_empty(), "a report, not a refusal");
        assert!(text.contains("\nMessages a read can send\n") && !text.contains("Grants to everyone"), "{text}");
        for args in ["boolean, text, text, boolean", "boolean, text, bytea, boolean"] {
            assert!(text.contains(&format!("\n    REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message({args}) FROM PUBLIC;")), "{text}");
        }
        let (_, text) = create_report(&[]);
        assert!(!text.contains("Messages a read can send"), "{text}");
    }

    #[test]
    fn r6_the_note_on_messages_names_whom_the_right_comes_from_and_the_upgrade_only_before_17() {
        let right = |grantee: Option<&str>| ("boolean, text, text".to_string(), grantee.map(str::to_string));
        let of = |rights: Vec<(String, Option<String>)>, before_17| Messages { rights, before_17, ..Messages::default() };
        let everyone = of(vec![right(None)], true);
        assert!(everyone.note("r").contains("which everyone (PUBLIC) may execute.") && everyone.note("r").contains("grant the right back to everyone"), "{}", everyone.note("r"));
        assert!(!of(vec![right(None)], false).note("r").contains("upgrade"));
        let itself = of(vec![right(Some("r"))], false);
        assert!(itself.note("r").contains("which r itself was granted.") && !itself.note("r").contains("everyone"), "{}", itself.note("r"));
        assert_eq!(itself.statements(), ["REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(boolean, text, text) FROM \"r\";"]);
        let member = of(vec![right(Some("a role"))], false);
        assert!(member.note("r").contains("which \"a role\" may execute, a role r is a member of."), "{}", member.note("r"));
        assert!(member.statements()[0].ends_with(" FROM \"a role\";"));
    }

    #[test]
    fn r7_a_grant_of_another_role_is_taken_back_as_that_role_and_onward_grants_go_first() {
        let form = |grantee: Option<&'static str>, by: Option<&'static str>, on: Option<&'static str>| row(&[Some("message function"), None, Some("text"), grantee, by, on, None]);
        let mut found = Messages::default();
        for r in [form(Some("a \"b\""), None, Some("given on")), form(None, Some("a \"b\""), None), form(Some("r"), None, None)] {
            found.add(&r);
        }
        assert_eq!(
            found.statements(),
            [
                "SET ROLE \"a \"\"b\"\"\"; REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(text) FROM PUBLIC; RESET ROLE;",
                "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(text) FROM \"a \"\"b\"\"\" CASCADE;",
                "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(text) FROM \"r\";",
            ]
        );
        assert!(found.note("r").contains("(SET ROLE)") && found.note("r").contains("CASCADE"), "{}", found.note("r"));
    }

    #[test]
    fn r8_a_grant_of_a_role_that_is_a_superuser_now_is_taken_back_as_a_member_of_it() {
        let form = |by: &'static str, made: Option<&'static str>| row(&[Some("message function"), None, Some("text"), None, Some(by), None, made]);
        let of = |rows: &[Vec<Cell>]| {
            let mut found = Messages::default();
            rows.iter().for_each(|r| found.add(r));
            found
        };
        let made = of(&[form("a \"b\"", Some("chopmark_revoke_1"))]);
        assert_eq!(
            made.statements(),
            ["BEGIN; CREATE ROLE \"chopmark_revoke_1\"; GRANT \"a \"\"b\"\"\" TO \"chopmark_revoke_1\"; SET LOCAL ROLE \"chopmark_revoke_1\"; REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(text) FROM PUBLIC; RESET ROLE; DROP ROLE \"chopmark_revoke_1\"; COMMIT;"]
        );
        assert!(made.note("r").contains("is a superuser now") && made.note("r").contains("SQL below") && !made.note("r").contains("(SET ROLE)"), "{}", made.note("r"));
        // Nothing works: said, with the role's name, and no SQL is promised.
        let none = of(&[form("odd one", Some(""))]);
        assert!(none.statements().is_empty());
        assert!(none.note("r").contains("no SQL for what \"odd one\" gave") && !none.note("r").contains("SQL below"), "{}", none.note("r"));
        // Beside one that can be taken back, that one is given.
        let both = of(&[form("odd one", Some("")), form("plain", None)]);
        assert_eq!(both.statements().len(), 1);
        assert!(both.note("r").contains("SQL below") && both.note("r").contains("no SQL for what"), "{}", both.note("r"));
    }

    #[test]
    fn r7_names_in_the_problems_and_in_the_lists_for_everyone_are_quoted() {
        let rows = vec![
            row(&[Some("member"), Some("r"), Some("all  is well"), None, None, None, None]),
            row(&[Some("relation"), Some("r"), Some("my s"), Some("a.b"), Some("r"), Some("x, y"), Some("SELECT")]),
            row(&[Some("public relation"), None, Some("my s"), Some("a.b"), Some("r"), Some("x, y"), Some("SELECT")]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert!(texts.iter().any(|t| t.starts_with("r is a member of \"all  is well\": ")), "{texts:?}");
        assert!(texts.contains(&"r holds a column grant on \"my s\".\"a.b\" (\"x, y\": SELECT), which Chopmark did not make"), "{texts:?}");
        let (_, text) = create_report(&rows[2..]);
        assert!(text.contains("\n    \"my s\".\"a.b\" (\"x, y\"): SELECT\n") || text.ends_with("\n    \"my s\".\"a.b\" (\"x, y\"): SELECT"), "{text}");
    }

    #[test]
    fn c9_the_sentence_about_functions_stands_only_above_a_list_of_functions() {
        // Ruling C9 of round P3.
        let schemas_only = vec![row(&[Some("public create"), None, Some("public"), Some("public"), Some("own"), Some("own"), Some("own")])];
        let (_, text) = create_report(&schemas_only);
        assert!(!text.contains("call these functions") && !text.contains("Grants to everyone"), "{text}");
        let table = row(&[Some("public relation"), None, Some("public"), Some("open"), Some("r"), None, Some("SELECT")]);
        let (_, text) = create_report(&[table.clone()]);
        assert!(text.contains("Grants to everyone") && !text.contains("call these functions"), "a table only: {text}");
        let function = row(&[Some("public function"), None, Some("public.peek()"), Some("definer"), Some("sql"), None, None]);
        let (_, text) = create_report(&[table, function, schemas_only[0].clone()]);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(joined.contains("Chopmark cannot revoke that. The agent's read can call these functions."), "{text}");
        // Each under its own heading, the schemas after the grants.
        let grants = text.find("\nGrants to everyone\n").unwrap();
        let schemas = text.find("\n\nSchemas anyone may create in\n").unwrap();
        assert!(grants < schemas && !text[schemas..].contains("public.peek()"), "{text}");
    }

    #[test]
    fn c3_a_setting_of_either_role_is_refused_with_the_statement_that_removes_it() {
        // Ruling C3 of round P3: for every database or this one, on every version.
        let rows = vec![
            row(&[Some("role setting"), Some("w"), None, Some("synchronous_commit=off"), None, None, None]),
            row(&[Some("role setting"), Some("r"), Some("app"), Some("work_mem=2MB"), None, None, None]),
            row(&[Some("role setting"), Some("r"), Some("My DB"), Some("Odd.Name=1"), None, None, None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        let texts: Vec<&str> = access.problems.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(
            texts,
            [
                "w has a setting of its own, synchronous_commit, for every database: a setting changes how the role's sessions run, and Chopmark's roles must have none",
                "r has a setting of its own, work_mem, in database app: a setting changes how the role's sessions run, and Chopmark's roles must have none",
                "r has a setting of its own, \"Odd.Name\", in database \"My DB\": a setting changes how the role's sessions run, and Chopmark's roles must have none",
            ]
        );
        let fixes: Vec<&str> = access.problems.iter().filter_map(|p| p.fix.as_deref()).collect();
        assert_eq!(fixes, ["ALTER ROLE \"w\" RESET synchronous_commit;", "ALTER ROLE \"r\" IN DATABASE \"app\" RESET work_mem;", "ALTER ROLE \"r\" IN DATABASE \"My DB\" RESET ALL;"]);
        // The value is never said.
        assert!(!texts.iter().any(|t| t.contains("off") || t.contains("2MB")), "{texts:?}");
        // Said as settings, not as something the roles can reach.
        assert!(only_settings(&access.problems));
        assert!(problems_sentence(&access.problems).starts_with("Chopmark's roles now have settings of their own, so Chopmark refuses: w has a setting of its own"));
        let mixed = classify(&[rows[0].clone(), row(&[Some("owns"), Some("r"), Some("table public.t"), None, None, None, None])], ("r", "w"), "op", &[]);
        assert!(!only_settings(&mixed.problems));
        assert!(problems_sentence(&mixed.problems).starts_with("Chopmark's roles can now reach more than the tables they were given"));
        // The query asks pg_db_role_setting for both roles, for every database and this one.
        for major in [14, 15, 16] {
            let query = query_for(major);
            assert!(query.contains("SELECT 'role setting'") && query.contains("FROM pg_catalog.pg_db_role_setting s"), "{major}");
            assert!(query.contains("s.setdatabase = ANY (ARRAY[0::pg_catalog.oid, (SELECT db FROM me)])"), "{major}");
        }
    }

    #[test]
    fn c10_the_operator_as_a_member_is_allowed_and_noted() {
        // Rulings P3-3 and C10 of round P3.
        let rows = vec![
            row(&[Some("granted"), Some("w"), Some("op"), None, None, None, None]),
            row(&[Some("granted"), Some("r"), Some("op"), None, None, None, None]),
        ];
        let access = classify(&rows, ("r", "w"), "op", &[]);
        assert!(access.problems.is_empty(), "{:?}", access.problems);
        assert_eq!(access.operator_member_of, vec!["w", "r"]);
    }
}

#[cfg(test)]
mod f_tests {
    // Rulings F3, F5 and F6 of round P3, with G3 and G4.
    use super::*;

    fn row(cells: &[Option<&str>]) -> Vec<Cell> {
        cells.iter().map(|c| c.map(str::to_string)).collect()
    }

    /// A character that does not show, as itself, or one the terminal writes as a token.
    fn raw(text: &str) -> bool {
        text.chars().any(|c| crate::term::needs_token(c) || crate::page::is_unseen(c))
    }

    #[test]
    fn f5_describe_gives_the_owner_and_who_can_remove_with_the_characters_that_do_not_show() {
        let owner = "ow\u{200B}n\u{E0041}\u{E0042}\u{202E}r";
        let giver = "gv\u{202E}x\u{200B}";
        let own = create_schema("s_own", true, owner, &[owner.to_string()], "app_owner");
        assert!(own.unseen.is_empty(), "the schema's own name shows in full");
        assert_eq!(own.owner_unseen, ["U+200B", "U+E0041", "U+E0042", "U+202E"]);
        assert_eq!(own.who_can_remove_unseen, ["U+200B", "U+E0041", "U+E0042", "U+202E"]);
        assert!(!raw(&own.who_can_remove) && own.who_can_remove.contains("\"ow<U+200B>n<U+E0041><U+E0042><U+202E>r\", or a superuser"), "{}", own.who_can_remove);
        let gave = create_schema("s_gave", true, "app_owner", &[giver.to_string()], "app_owner");
        assert!(gave.owner_unseen.is_empty());
        assert_eq!(gave.who_can_remove_unseen, ["U+202E", "U+200B"], "each once, though the name is said twice");
        assert!(!raw(&gave.who_can_remove), "{}", gave.who_can_remove);
        // In the JSON describe gives: beside `unseen`, and absent when there is none.
        let json = serde_json::to_string(&gave).unwrap();
        assert!(json.contains("\"who_can_remove_unseen\":[\"U+202E\",\"U+200B\"]") && !json.contains("owner_unseen") && !json.contains("\"unseen\""), "{json}");
        let json = serde_json::to_string(&own).unwrap();
        assert!(json.contains("\"owner_unseen\":[\"U+200B\",\"U+E0041\",\"U+E0042\",\"U+202E\"]"), "{json}");
        // The terminal's line has no such character as itself.
        assert!(!raw(&own.line) && !raw(&gave.line), "{} / {}", own.line, gave.line);
    }

    #[test]
    fn f5_a_setting_in_a_database_with_an_odd_name_is_said_with_tokens_and_escaped_in_its_statement() {
        let db = "set\u{200B}db\u{E0041}\u{E0042}\u{202E}x";
        let access = classify(&[row(&[Some("role setting"), Some("odb_writer"), Some(db), Some("synchronous_commit=off"), None, None, None])], ("odb_reader", "odb_writer"), "op", &[]);
        let p = &access.problems[0];
        assert!(!raw(&p.text), "{}", p.text);
        for token in ["<U+200B>", "<U+E0041>", "<U+E0042>", "<U+202E>"] {
            assert!(p.text.contains(token), "{token}: {}", p.text);
        }
        assert_eq!(p.fix.as_deref(), Some("ALTER ROLE \"odb_writer\" IN DATABASE U&\"set\\200Bdb\\+0E0041\\+0E0042\\202Ex\" RESET synchronous_commit;"));
        // The agent's sentence holds none either.
        assert!(!raw(&problems_sentence(&access.problems)));
    }

    #[test]
    fn f6_a_superuser_is_named_where_only_a_superuser_can_reset_the_setting() {
        let setting = |role: &str, s: &str| row(&[Some("role setting"), Some(role), None, Some(s), None, None, None]);
        // Only a superuser may reset log_statement: "A superuser", never "An administrator" (G3).
        let su = classify(&[setting("w", "log_statement=all")], ("r", "w"), "op", &[]);
        assert!(su.problems[0].superuser_fix);
        let said = problems_sentence(&su.problems);
        assert!(said.ends_with("A superuser can remove that with: ALTER ROLE \"w\" RESET log_statement;") && !said.contains("An administrator"), "{said}");
        let steps = fix_steps(&su.problems);
        assert_eq!(steps, [("A superuser can remove that:".to_string(), vec!["ALTER ROLE \"w\" RESET log_statement;".to_string()])]);
        // The role that ran init may reset a setting of context `user`: the words stay.
        let admin = classify(&[setting("w", "synchronous_commit=off"), setting("r", "DateStyle=ISO")], ("r", "w"), "op", &[]);
        assert!(admin.problems.iter().all(|p| !p.superuser_fix));
        assert!(problems_sentence(&admin.problems).contains(" An administrator can remove that with: ") && !problems_sentence(&admin.problems).contains("superuser"));
        // A custom setting, whatever its case, needs a superuser.
        assert!(!user_setting("myext.api_key") && !user_setting("MyExt.Odd") && user_setting("datestyle") && user_setting("statement_timeout"));
        // Both kinds: each said with who can run it, and (ruling K4) what it removes.
        let both = classify(&[setting("w", "work_mem=2MB"), setting("w", "log_statement=all")], ("r", "w"), "op", &[]);
        let said = problems_sentence(&both.problems);
        assert!(said.contains(" An administrator can remove these settings with: ALTER ROLE \"w\" RESET work_mem; A superuser can remove the others with: ALTER ROLE \"w\" RESET log_statement;"), "{said}");
        assert_eq!(fix_steps(&both.problems).iter().map(|(t, _)| t.as_str()).collect::<Vec<_>>(), ["An administrator can remove these settings:", "A superuser can remove the others:"]);
        assert!(!said.contains("the rest"), "{said}");
        // Beside a problem that is not a setting, the administrator's statements are not called settings.
        let grant = Problem { text: "t".into(), fix: Some("REVOKE ALL ON TABLE \"public\".\"x\" FROM \"w\";".into()), setting: false, superuser_fix: false };
        let mixed: Vec<Problem> = both.problems.iter().cloned().chain([grant]).collect();
        assert_eq!(fix_steps(&mixed).iter().map(|(t, _)| t.as_str()).collect::<Vec<_>>(), ["An administrator can remove that:", "A superuser can remove the others:"]);
        // At init every setting left after its RESET ALL needs a superuser; each statement once.
        let odd = classify(&[setting("r", "MyExt.Odd=1"), setting("r", "Up.Case=1"), setting("w", "log_statement=all")], ("r", "w"), "op", &[]);
        let (administrator, superuser) = fix_groups(&odd.problems, true);
        assert!(administrator.is_empty());
        assert_eq!(superuser, ["ALTER ROLE \"r\" RESET ALL;", "ALTER ROLE \"w\" RESET log_statement;"]);
    }

    #[test]
    fn f3_a_cancelled_check_gives_the_statements_that_list_and_remove_the_roles_settings() {
        let (said, list, remove) = cancelled_check("tmw_writer", "app");
        assert_eq!(said, "This ran as tmw_writer, under no time limit of Chopmark's own. A setting on the role can cancel it, such as statement_timeout, and Chopmark's roles must have none.");
        assert_eq!(list, "SELECT setdatabase, setconfig FROM pg_catalog.pg_db_role_setting WHERE setrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'tmw_writer');");
        assert_eq!(remove, ["ALTER ROLE \"tmw_writer\" RESET ALL;", "ALTER ROLE \"tmw_writer\" IN DATABASE \"app\" RESET ALL;"]);
        let sentence = cancelled_check_sentence("tmw_writer", "app");
        assert!(sentence.contains("To see the role's settings, run: SELECT ") && sentence.contains("To remove them: ALTER ROLE \"tmw_writer\" RESET ALL; ALTER ROLE \"tmw_writer\" IN DATABASE \"app\" RESET ALL;"), "{sentence}");
        // Ruling K2 of round P3: then where else a time limit can come from.
        assert!(sentence.ends_with(" RESET ALL; If that list is empty, look at statement_timeout on the database and in the server's settings."), "{sentence}");
        // A database name with a character that does not show is escaped; a quote is doubled.
        let (_, list, remove) = cancelled_check("o'w", "d\u{200B}b");
        assert!(list.ends_with("rolname = 'o''w');"), "{list}");
        assert_eq!(remove[1], "ALTER ROLE \"o'w\" IN DATABASE U&\"d\\200Bb\" RESET ALL;");
        assert_eq!(literal_unseen("a\u{200B}'b"), "U&'a\\200B''b'");
        let db = |code: &str| crate::pg::PgError::Db(crate::pg::DbError { severity: "ERROR".into(), code: code.into(), message: "m".into(), detail: None });
        assert!(cancelled(&db("57014")) && !cancelled(&db("55P03")) && !cancelled(&crate::pg::PgError::Lost("x".into())));
    }
}
