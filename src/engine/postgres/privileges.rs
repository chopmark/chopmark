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
//     create objects there too. Chopmark does not change the person's schema
//     grants; it names the schema, the two roles and the statement that
//     removes the grant.
//
// init runs this inside its transaction, after its own grants, and rolls back
// on any problem; serve runs it at every start, before each propose and each
// apply, and before a read at most every privilegeCheckIntervalMs. The answer
// is held to catalogMaxBytes.

use crate::catalog::TableSettings;
use crate::pg::{Cell, Conn, PgError};
use crate::sql::{Ident, has_control, qualified_visible, quote_visible};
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
}

/// A schema in which everyone may create objects, and the statement that takes that from everyone
/// (ruling P3-A3).
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct CreateSchema {
    /// As Chopmark shows a name: as it is when Postgres would not quote it, otherwise quoted.
    pub schema: String,
    pub statement: String,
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
fn expected(role: &str, roles: (&str, &str), schema: &str, table: &str, tables: &[TableSettings]) -> BTreeSet<&'static str> {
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
fn expected_schema(role: &str, roles: (&str, &str), schema: &str, chosen: &[(String, String)]) -> BTreeSet<&'static str> {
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
SELECT 'owns', role, pg_catalog.pg_describe_object(classid, objid, objsubid), NULL, NULL, NULL, NULL FROM dep WHERE deptype = 'o'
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
SELECT 'other', dep.role, pg_catalog.pg_describe_object(dep.classid, dep.objid, dep.objsubid), NULL, NULL, NULL, NULL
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
SELECT 'public function', NULL, n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')',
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
SELECT 'public create', NULL, n.nspname::pg_catalog.text, pg_catalog.quote_ident(n.nspname), NULL, NULL, NULL
  FROM pg_catalog.pg_namespace n
 WHERE EXISTS (SELECT 1 FROM pg_catalog.aclexplode(n.nspacl) x WHERE x.grantee = 0 AND x.privilege_type = 'CREATE')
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

/// The query for a server of this major version.
pub fn query_for(major: u32) -> String {
    QUERY.replace("@parameters", if major >= 15 { PARAMETERS } else { "" })
}

/// Asks Postgres, in one query, what the reader and the writer can reach, and
/// sorts it into problems (refused) and what everyone may reach (reported).
pub async fn check(conn: &mut Conn, reader: &str, writer: &str, operator: &str, tables: &[TableSettings]) -> Result<Access, PgError> {
    let sql = query_for(conn.server_major());
    let rows = conn.catalog_query(&sql, &[Some(reader), Some(writer)]).await?.rows;
    Ok(classify(&rows, (reader, writer), operator, tables))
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
    for r in rows {
        let cell = |i: usize| s(&r[i]);
        let (kind, role) = (cell(0), cell(1));
        let role_name = || quote_visible(&ident(role.clone()));
        match kind.as_str() {
            "attributes" => match cell(2).as_str() {
                "missing" => access.problems.push(Problem { text: format!("the role {role} does not exist"), fix: None }),
                "" => {}
                attributes => access.problems.push(Problem {
                    text: format!("{role} has {attributes}; Chopmark will not run as such a role"),
                    fix: Some(format!("ALTER ROLE {} NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;", role_name())),
                }),
            },
            "member" => {
                let granted = cell(2);
                access.problems.push(Problem {
                    text: format!(
                        "{role} is a member of {granted}: it can take on that role's rights (SET ROLE), whatever NOINHERIT says, and so reach what Chopmark was not given"
                    ),
                    fix: Some(format!("REVOKE {} FROM {};", quote_visible(&ident(granted)), role_name())),
                });
            }
            // Design section 22.2: a role that is a member of the reader or the writer can act
            // as it. Only the role that ran init may be one (Postgres makes it a member when it
            // creates a role).
            "granted" => {
                let member = cell(2);
                if member == operator {
                    continue;
                }
                let (shown_member, shown_role) = (quoted(&member), quoted(&role));
                access.problems.push(Problem {
                    text: format!(
                        "{shown_member} is a member of {shown_role}, so it can act as {shown_role} (SET ROLE) and reach or write what only Chopmark should. Only the role that ran init ({}) may be a member. Revoke the membership, or drop {shown_role} and run init again, or run init with another --role-prefix",
                        quoted(operator)
                    ),
                    fix: (!has_control(&member) && !has_control(&role)).then(|| format!("REVOKE {} FROM {};", quote_visible(&ident(role.clone())), quote_visible(&ident(member.clone())))),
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
                });
            }
            "owns" => owned.push(Problem { text: format!("{role} owns {}, so it can do anything with it; Chopmark's roles must own nothing", cell(2)), fix: None }),
            "relation" => {
                let (schema, table, relkind, column) = (cell(2), cell(3), cell(4), r[5].clone());
                let held = privileges_of(&r[6]);
                let allowed = expected(&role, roles, &schema, &table, tables);
                let (extra, options) = beyond(&held, &allowed);
                let label = format!("{schema}.{table}");
                let what = if relkind == "S" { "SEQUENCE" } else { "TABLE" };
                let target = qualified_visible(&ident(schema.clone()), &ident(table.clone()));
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
                                text: format!("{role} can {} on {label} through a grant Chopmark did not make", extra.join(", ")),
                                fix: Some(format!("REVOKE {revoke} ON {what} {target} FROM {};", role_name())),
                            });
                        }
                        if !options.is_empty() {
                            access.problems.push(Problem {
                                text: format!("{role} holds {} on {label} WITH GRANT OPTION, which Chopmark did not give", options.join(", ")),
                                fix: Some(format!("REVOKE GRANT OPTION FOR {} ON {what} {target} FROM {};", options.join(", "), role_name())),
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
                    text: format!("{role} can run {schema}.{name}({arguments}){owner_rights} through a grant Chopmark did not make"),
                    fix: Some(format!("REVOKE ALL ON {what} {}({arguments}) FROM {};", qualified_visible(&ident(schema.clone()), &ident(name.clone())), role_name())),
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
                        text: format!("{role} holds {} on {kind} {name} through a grant Chopmark did not make", all.join(", ")),
                        fix: Some(if extra.is_empty() {
                            format!("REVOKE GRANT OPTION FOR {} ON {what} {} FROM {};", options.join(", "), quote_visible(&ident(name.clone())), role_name())
                        } else {
                            format!("REVOKE {} ON {what} {} FROM {};", extra.join(", "), quote_visible(&ident(name.clone())), role_name())
                        }),
                    });
                }
            }
            "large object" => {
                let oid = cell(2);
                let held: Vec<String> = privileges_of(&r[6]).into_iter().map(|(p, _)| p).collect();
                access.problems.push(Problem {
                    text: format!("{role} can {} large object {oid} through a grant Chopmark did not make", held.join(", ")),
                    fix: Some(format!("REVOKE ALL ON LARGE OBJECT {oid} FROM {};", role_name())),
                });
            }
            "other" => access.problems.push(Problem { text: format!("{role} holds a grant on {} that Chopmark did not make", cell(2)), fix: None }),
            "public relation" => {
                let label = format!("{}.{}", cell(2), cell(3));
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
            // The name as Postgres would write it in SQL tells whether it needs quotes there.
            "public create" => access.create_schemas.push(create_schema(&cell(2), cell(3) == cell(2))),
            "descendant" => {
                let entry = children.entry((cell(2), cell(3))).or_default();
                entry.0.insert(role.clone());
                entry.1.insert((cell(4), cell(5)));
            }
            _ => {}
        }
    }
    for ((role, schema, table, relkind), (names, held, table_allowed)) in columns {
        let label = format!("{schema}.{table}");
        let what = if relkind == "S" { "SEQUENCE" } else { "TABLE" };
        let held: Vec<String> = held.into_iter().collect();
        let quoted: Vec<String> = names.iter().map(|c| quote_visible(&ident(c.clone()))).collect();
        let revoke = if table_allowed { held.join(", ") } else { "ALL".into() };
        access.problems.push(Problem {
            text: format!("{role} holds a column grant on {label} ({}: {}), which Chopmark did not make", names.join(", "), held.join(", ")),
            fix: Some(format!(
                "REVOKE {revoke} ({}) ON {what} {} FROM {};",
                quoted.join(", "),
                qualified_visible(&ident(schema.clone()), &ident(table.clone())),
                quote_visible(&ident(role.clone()))
            )),
        });
    }
    // A query on a parent also reads its children's rows, and Postgres checks only the
    // parent's privileges. A chosen table's children must be chosen too; a table everyone
    // may read is listed with its children (design section 18, finding 3).
    let is_chosen = |(schema, table): &(String, String)| chosen.iter().any(|(sc, tb)| sc == schema && tb == table);
    let label = |(schema, table): &(String, String)| format!("{schema}.{table}");
    for (parent_key, (roles_reaching, kids)) in &children {
        let parent = label(parent_key);
        if is_chosen(parent_key) {
            for kid in kids.iter().filter(|k| !is_chosen(k)).map(label) {
                access.problems.push(Problem {
                    text: format!(
                        "{parent} has the inheritance child {kid}, which Chopmark was not given: a query on {parent} also returns the rows of {kid}, and Postgres checks only {parent}'s privileges, so {} can read them. Give Chopmark {kid} too, or do not give it {parent}",
                        roles_reaching.iter().cloned().collect::<Vec<_>>().join(" and ")
                    ),
                    fix: None,
                });
            }
        } else {
            for (_, entry) in public_tables.iter_mut().filter(|((key, _), _)| key == parent_key) {
                entry.inheritance_children = kids.iter().map(label).collect();
            }
        }
    }
    // Ownership first: it is refused whatever else the role holds.
    owned.append(&mut access.problems);
    access.problems = owned;
    access.public_tables = public_tables.into_values().collect();
    access.extension_functions = extensions.into_iter().map(|(extension, functions)| ExtensionFunctions { extension, functions }).collect();
    access
}

/// The problems as sentences for a person, and the SQL that removes those it can
/// (design section 25).
pub fn problem_parts(problems: &[Problem]) -> (Vec<String>, Vec<String>) {
    (problems.iter().map(|p| format!("{}.", p.text)).collect(), problems.iter().filter_map(|p| p.fix.clone()).collect())
}

/// The problems in one paragraph, for a refusal sent to the agent or kept with a change.
pub fn problems_sentence(problems: &[Problem]) -> String {
    let texts: Vec<&str> = problems.iter().map(|p| p.text.as_str()).collect();
    let fixes: Vec<&str> = problems.iter().filter_map(|p| p.fix.as_deref()).collect();
    let mut out = format!("Chopmark's roles can now reach more than the tables they were given, so Chopmark refuses: {}.", texts.join("; "));
    if !fixes.is_empty() {
        out.push_str(&format!(" An administrator can remove that with: {}", fixes.join(" ")));
    }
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
                    Some(c) => format!("{} ({}): {}{children}", t.table, c.join(", "), t.privileges.join(", ")),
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
            access.extension_functions.iter().map(|e| format!("{}: {}", e.extension, crate::term::count(e.functions, "function", "functions"))).collect(),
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
    if groups.is_empty() && access.create_schemas.is_empty() {
        return Vec::new();
    }
    let mut out = vec![Line::blank(), Line::heading("Grants to everyone")];
    out.extend(crate::term::wrap(
        "Chopmark's roles can also reach these, because they are granted to everyone (PUBLIC), and Chopmark cannot revoke that. The agent's read can call these functions.",
        2,
        2,
    ));
    for (title, items) in groups {
        out.push(Line::plain(format!("  {title}")));
        out.extend(items.into_iter().map(|i| Line::plain(format!("    {i}"))));
    }
    // Ruling P3-A3: each schema everyone may create objects in, with the statement that takes
    // that from everyone. Chopmark does not run it: the schema's grants are the person's.
    if !access.create_schemas.is_empty() {
        out.extend(crate::term::wrap(&create_note(&access.reader, &access.writer), 2, 2));
        for found in &access.create_schemas {
            out.push(Line::plain(format!("    {}", found.schema)));
            out.push(Line::command(6, found.statement.clone()));
        }
    }
    out
}

/// What init, serve and describe say of the schemas everyone may create objects in (ruling
/// P3-A3): who can then create there, that Chopmark leaves the grant alone, and who can remove it.
pub fn create_note(reader: &str, writer: &str) -> String {
    format!(
        "Everyone (PUBLIC) may create objects in these schemas, so {reader} and {writer} can create objects there too. Chopmark does not change a schema's grants; the schema's owner can take that from everyone with the statement given for it:"
    )
}

/// A schema everyone may create objects in, with the statement that takes that from everyone
/// (ruling P3-A3). `plain`: Postgres would write the name without quotes (its quote_ident gives
/// it back as it is), and so does Chopmark; any other name is quoted as the rest of this file
/// quotes names, a name with a character the terminal shows as a token Unicode-escaped.
pub fn create_schema(name: &str, plain: bool) -> CreateSchema {
    let written = if plain { name.to_string() } else { quote_visible(&ident(name.to_string())) };
    CreateSchema { schema: if plain { name.to_string() } else { quoted(name) }, statement: format!("REVOKE CREATE ON SCHEMA {written} FROM PUBLIC;") }
}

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
        // Each row: the name, and the name as Postgres's quote_ident writes it.
        let rows = vec![
            row(&[Some("public create"), None, Some("public"), Some("public"), None, None, None]),
            row(&[Some("public create"), None, Some("Odd \"name\""), Some("\"Odd \"\"name\"\"\""), None, None, None]),
            row(&[Some("public create"), None, Some("user"), Some("\"user\""), None, None, None]),
            row(&[Some("public create"), None, Some("bad\u{1b}[2J"), Some("\"bad\u{1b}[2J\""), None, None, None]),
        ];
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
        assert!(text.starts_with("\nGrants to everyone\n"), "{text}");
        // One paragraph: the schema, both roles, that they can create, and the statement.
        let section = text.trim_start_matches('\n');
        assert!(!section.contains("\n\n"), "{text}");
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            joined.contains(
                "Everyone (PUBLIC) may create objects in these schemas, so chopmark_reader and chopmark_writer can create objects there too. Chopmark does not change a schema's grants; the schema's owner can take that from everyone with the statement given for it:"
            ),
            "{text}"
        );
        assert!(text.contains("\n    public\n      REVOKE CREATE ON SCHEMA public FROM PUBLIC;\n"), "{text}");
        assert!(!text.contains('\u{1b}'), "{text}");
        // Asked of every version, from the schema's own access list.
        for major in [14, 15, 16, 18] {
            let query = query_for(major);
            assert!(query.contains("SELECT 'public create'") && query.contains("x.grantee = 0 AND x.privilege_type = 'CREATE'"), "{major}");
        }
        // describe gives the same facts, the roles named.
        let described = serde_json::to_string(&crate::engine::postgres::describe::GrantedToEveryone::from_access(&access)).unwrap();
        assert!(described.contains("\"schemas_anyone_may_create_in\":{\"note\":\"Everyone (PUBLIC) may create objects in these schemas, so chopmark_reader and chopmark_writer can create"), "{described}");
        assert!(described.contains("{\"schema\":\"public\",\"statement\":\"REVOKE CREATE ON SCHEMA public FROM PUBLIC;\"}"), "{described}");
        let none = serde_json::to_string(&crate::engine::postgres::describe::GrantedToEveryone::from_access(&classify(&[], ("r", "w"), "op", &[]))).unwrap();
        assert!(!none.contains("schemas_anyone_may_create_in"), "absent when there is none: {none}");
        // Nothing to say: no section.
        assert!(public_lines(&classify(&[], ("r", "w"), "op", &[])).is_empty());
    }

    #[test]
    fn problems_are_followed_by_the_sql_that_removes_them() {
        let (texts, fixes) = problem_parts(&[
            Problem { text: "r is a member of club".into(), fix: Some("REVOKE \"club\" FROM \"r\";".into()) },
            Problem { text: "r owns public.t".into(), fix: None },
        ]);
        assert_eq!(texts, vec!["r is a member of club.", "r owns public.t."]);
        assert_eq!(fixes, vec!["REVOKE \"club\" FROM \"r\";"]);
    }
}
