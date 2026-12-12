// Reading the Postgres catalogs and deciding, per table, whether Chopmark can
// handle it exactly (design section 4, interface section 7).
//
// Catalog values arrive as text like every other value; booleans are "t"/"f".

use crate::pg::{Cell, Conn, ConnInfo, PgError};
use crate::sql::Ident;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;

/// Built-in types whose text form Chopmark has validated, by OID (built-in OIDs never change).
pub const VALIDATED_BUILTIN_TYPES: [(&str, &str); 17] = [
    ("20", "bigint"),
    ("21", "smallint"),
    ("23", "integer"),
    ("1700", "numeric"),
    ("25", "text"),
    ("1043", "character varying"),
    ("1042", "character"),
    ("16", "boolean"),
    ("1082", "date"),
    ("1083", "time without time zone"),
    ("1114", "timestamp without time zone"),
    ("1184", "timestamp with time zone"),
    ("1186", "interval"),
    ("2950", "uuid"),
    ("17", "bytea"),
    ("114", "json"),
    ("3802", "jsonb"),
];

#[derive(Clone, Debug)]
pub struct TypeSupport {
    pub supported: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ColumnInfo {
    pub name: Ident,
    pub type_oid: String,
    pub type_name: String,
    pub not_null: bool,
    pub generated: bool,
    pub support: TypeSupport,
}

#[derive(Clone, Debug)]
pub struct TriggerInfo {
    pub name: String,
    pub row_level: bool,
    pub constraint: bool,
    pub on_update: bool,
    pub enabled: String,
    pub definition: String,
    pub function_digest: String,
    /// The trigger's function, as schema.name(arguments); not part of the shape.
    pub function: String,
}

#[derive(Clone, Debug)]
pub struct ReferenceInfo {
    pub constraint: String,
    pub table: String,
    pub columns: Vec<String>,
    pub action: String,
}

/// A foreign key that involves the table, either way: another table referencing
/// it ("incoming"), or it referencing another table ("outgoing").
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct ShapeForeignKey {
    pub direction: String,
    /// The other table, as schema.table.
    pub table: String,
    pub constraint: String,
    /// pg_get_constraintdef: columns, referenced columns, actions, deferrability.
    pub definition: String,
}

/// A function that runs when a row of the table is written, other than through a
/// trigger, and that is not built into Postgres, or is built in and marked volatile
/// (design section 18, finding 1). `origin` is where it is attached (a check
/// constraint, a column's domain, a generated column, an index, a foreign key, the
/// table's access method); `via` the steps from there to the function (a domain and
/// its check constraint, an operator class, an operator), or empty.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct ShapeCode {
    pub origin: String,
    pub via: String,
    /// schema.name(argument types)
    pub function: String,
    /// True: not built into Postgres. False: built in, and marked volatile.
    pub not_built_in: bool,
    /// The function's digest (function_digest_sql): its full definition, owner, access
    /// list and row version, so a function replaced or altered in place is seen.
    pub digest: String,
    /// The extension the function belongs to, if any. Absent from records made before slice 7.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub extension: String,
}

impl ShapeCode {
    /// "check constraint c runs public.f(), which is not built into Postgres".
    pub fn sentence(&self) -> String {
        let via = if self.via.is_empty() { String::new() } else { format!(" ({})", self.via) };
        let why = if self.not_built_in {
            "which is not built into Postgres".to_string()
        } else if !self.extension.is_empty() {
            format!("a function of the extension {}, marked volatile (Postgres marks the functions that can change things so)", self.extension)
        } else {
            "a built-in function marked volatile (Postgres marks the functions that can change things so)".to_string()
        };
        format!("{}{via} runs {}, {why}", self.origin, self.function)
    }

    /// For a function of an extension treated as built in: "index i runs public.f(text), of the extension pg_trgm".
    pub fn extension_sentence(&self) -> String {
        let via = if self.via.is_empty() { String::new() } else { format!(" ({})", self.via) };
        format!("{}{via} runs {}, of the extension {}", self.origin, self.function, self.extension)
    }
}

#[derive(Clone, Debug)]
pub struct TableInfo {
    pub schema: Ident,
    pub name: Ident,
    pub oid: String,
    pub relkind: String,
    pub is_partition: bool,
    pub persistence: String,
    pub row_security: bool,
    pub force_row_security: bool,
    pub rules: Vec<String>,
    pub columns: Vec<ColumnInfo>,
    pub primary_key: Vec<Ident>,
    pub triggers: Vec<TriggerInfo>,
    pub referenced_by: Vec<ReferenceInfo>,
    pub foreign_keys: Vec<ShapeForeignKey>,
    /// Code that runs when a row is written and that the preview cannot show (finding 1).
    pub code: Vec<ShapeCode>,
    /// Functions of extensions that run when a row is written and are treated as built
    /// in (written in C or internal, owned by a superuser; design section 19).
    pub extension_code: Vec<ShapeCode>,
    /// The tables this one inherits from, and those that inherit from it, at every
    /// level, as schema.table (design section 18, finding 3). Partitions are not
    /// counted: a partitioned table is unsupported, and so is a partition.
    pub relatives: Vec<String>,
    /// Where the search for code stopped at its limit of steps, by origin (design
    /// section 20, item 5); such a table is unsupported.
    pub code_search_stopped: Vec<String>,
}

impl TableInfo {
    pub fn column_index(&self, name: &str) -> Option<usize> {
        self.columns.iter().position(|c| c.name == *name)
    }

    pub fn is_primary_key(&self, name: &str) -> bool {
        self.primary_key.iter().any(|p| *p == *name)
    }
}

/// What the developer decided about a table at init.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TableSettings {
    pub schema: String,
    pub name: String,
    pub automatic_columns: Vec<String>,
    pub acknowledged_triggers: Vec<String>,
    pub accept_unseen_effects: bool,
}

#[derive(Clone, Debug)]
pub struct Compatibility {
    pub supported: bool,
    pub reasons: Vec<String>,
    pub warnings: Vec<String>,
    /// Row triggers that run on update and still need to be acknowledged by name.
    pub unacknowledged_triggers: Vec<String>,
    /// Statement-level and constraint triggers: their effects are not seen in the preview.
    pub unseen_effect_triggers: Vec<String>,
    /// Code other than triggers that runs on update and cannot be shown (finding 1);
    /// "accept unseen effects" allows it.
    pub unseen_effect_code: Vec<ShapeCode>,
    /// Tables of the table's inheritance tree that were not chosen (finding 3);
    /// choosing them too makes it supported.
    pub missing_relatives: Vec<String>,
    /// The table is unlogged (design section 19): Postgres empties it after a crash;
    /// "accept unseen effects" allows it.
    pub unlogged: bool,
    /// Columns whose change is refused, with the reason, in the order found.
    pub locked_columns: Vec<(String, String)>,
    /// Reasons that no flag of init can fix (the table itself must change).
    pub fixed_reasons: Vec<String>,
}

impl Compatibility {
    pub fn locked(&self, column: &str) -> Option<&str> {
        self.locked_columns.iter().find(|(c, _)| c == column).map(|(_, why)| why.as_str())
    }
}

/// The digest of a function (design section 19, item 4), as SQL over a pg_proc row
/// aliased `p`: SHA-256 of its full definition as Postgres reports it
/// (pg_get_functiondef: arguments and their defaults, result, language, volatility,
/// strictness, SECURITY DEFINER, leakproof, cost, rows, support function, every
/// SET setting, and the body, an SQL-standard body included), then its owner (whose
/// rights a SECURITY DEFINER function runs with), its access list, and the row's
/// version (xmin), which changes with any change to the function, even one that
/// leaves the same text. pg_get_functiondef refuses aggregates, so for an aggregate
/// the pg_aggregate row stands in for the definition.
macro_rules! function_digest_sql {
    () => {
        "pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(CASE WHEN p.prokind = 'a' THEN (SELECT ag::pg_catalog.text FROM pg_catalog.pg_aggregate ag WHERE ag.aggfnoid = p.oid) ELSE pg_catalog.pg_get_functiondef(p.oid) END, '') || '/' || pg_catalog.pg_get_userbyid(p.proowner)::pg_catalog.text || '/' || COALESCE(p.proacl::pg_catalog.text, '') || '/' || p.xmin::pg_catalog.text, 'UTF8')), 'hex')"
    };
}

/// The function digest expression (function_digest_sql), for tests.
#[cfg(test)]
const FUNCTION_DIGEST_SQL: &str = function_digest_sql!();

pub fn table_label(schema: &str, name: &str) -> String {
    format!("{schema}.{name}")
}

fn t(cell: &Cell) -> bool {
    cell.as_deref() == Some("t")
}

fn s(cell: &Cell) -> String {
    cell.clone().unwrap_or_default()
}

pub async fn read_table(conn: &mut Conn, schema: &str, name: &str) -> Result<Option<TableInfo>, PgError> {
    let rel = conn
        .catalog_query(
            "SELECT c.oid, n.nspname, c.relname, c.relkind, c.relispartition, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = $1 AND c.relname = $2",
            &[Some(schema), Some(name)],
        )
        .await?;
    let Some(r) = rel.rows.first() else { return Ok(None) };
    let oid = s(&r[0]);

    let column_rows = conn
        .catalog_query(
            "SELECT a.attname, a.atttypid, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attgenerated
               FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY a.attnum",
            &[Some(&oid)],
        )
        .await?;
    let mut memo: HashMap<String, TypeSupport> = HashMap::new();
    let mut columns = Vec::new();
    for c in &column_rows.rows {
        let type_oid = s(&c[1]);
        let support = type_support(conn, type_oid.clone(), &mut memo, 0).await?;
        columns.push(ColumnInfo {
            name: Ident::from_catalog(s(&c[0])),
            type_oid,
            type_name: s(&c[2]),
            not_null: t(&c[3]),
            generated: !s(&c[4]).is_empty(),
            support,
        });
    }

    // Only the key columns: indkey lists the INCLUDE columns after the first
    // indnkeyatts, and those are not part of the key (design section 18, finding 7).
    let pk_rows = conn
        .catalog_query(
            "SELECT a.attname
               FROM pg_catalog.pg_index i
              CROSS JOIN LATERAL pg_catalog.unnest(i.indkey::pg_catalog.int2[]) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
              WHERE i.indrelid = $1::pg_catalog.oid AND i.indisprimary AND k.ord <= i.indnkeyatts
              ORDER BY k.ord",
            &[Some(&oid)],
        )
        .await?;

    let rule_rows = conn
        .catalog_query("SELECT r.rulename FROM pg_catalog.pg_rewrite r WHERE r.ev_class = $1::pg_catalog.oid AND r.rulename <> '_RETURN' ORDER BY 1", &[Some(&oid)])
        .await?;

    let trigger_rows = conn
        .catalog_query(
            concat!(
                "SELECT tg.tgname, tg.tgtype, tg.tgenabled, tg.tgconstraint <> 0,
                    pg_catalog.pg_get_triggerdef(tg.oid), ",
                function_digest_sql!(),
                ",
                    n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')'
               FROM pg_catalog.pg_trigger tg
               JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
               JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
              WHERE tg.tgrelid = $1::pg_catalog.oid AND NOT tg.tgisinternal
              ORDER BY tg.tgname"
            ),
            &[Some(&oid)],
        )
        .await?;
    let triggers = trigger_rows
        .rows
        .iter()
        .map(|tr| {
            let kind: i32 = s(&tr[1]).parse().unwrap_or(0);
            TriggerInfo {
                name: s(&tr[0]),
                row_level: kind & 1 != 0,
                constraint: t(&tr[3]),
                on_update: kind & 16 != 0,
                enabled: s(&tr[2]),
                definition: s(&tr[4]),
                function_digest: s(&tr[5]),
                function: s(&tr[6]),
            }
        })
        .collect();

    let ref_rows = conn
        .catalog_query(
            "SELECT con.conname, cn.nspname, cc.relname, con.confupdtype, a.attname
               FROM pg_catalog.pg_constraint con
               JOIN pg_catalog.pg_class cc ON cc.oid = con.conrelid
               JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace
              CROSS JOIN LATERAL pg_catalog.unnest(con.confkey) AS k(attnum)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
              WHERE con.contype = 'f' AND con.confrelid = $1::pg_catalog.oid
              ORDER BY con.conname, a.attname",
            &[Some(&oid)],
        )
        .await?;
    let fk_rows = conn
        .catalog_query(
            "SELECT CASE WHEN con.confrelid = $1::pg_catalog.oid THEN 'incoming' ELSE 'outgoing' END,
                    on_.nspname || '.' || oc.relname, con.conname, pg_catalog.pg_get_constraintdef(con.oid)
               FROM pg_catalog.pg_constraint con
               JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN con.confrelid = $1::pg_catalog.oid THEN con.conrelid ELSE con.confrelid END
               JOIN pg_catalog.pg_namespace on_ ON on_.oid = oc.relnamespace
              WHERE con.contype = 'f' AND (con.confrelid = $1::pg_catalog.oid OR con.conrelid = $1::pg_catalog.oid)
              ORDER BY 1, 2, 3",
            &[Some(&oid)],
        )
        .await?;
    let foreign_keys =
        fk_rows.rows.iter().map(|r| ShapeForeignKey { direction: s(&r[0]), table: s(&r[1]), constraint: s(&r[2]), definition: s(&r[3]) }).collect();
    let mut referenced_by: Vec<(String, ReferenceInfo)> = Vec::new();
    for r2 in &ref_rows.rows {
        let key = format!("{}.{}.{}", s(&r2[1]), s(&r2[2]), s(&r2[0]));
        match referenced_by.iter_mut().find(|(k, _)| *k == key) {
            Some((_, entry)) => entry.columns.push(s(&r2[4])),
            None => referenced_by
                .push((key, ReferenceInfo { constraint: s(&r2[0]), table: table_label(&s(&r2[1]), &s(&r2[2])), columns: vec![s(&r2[4])], action: s(&r2[3]) })),
        }
    }

    let code_rows = conn.catalog_query(CODE_QUERY, &[Some(&oid)]).await?;
    let (mut code, mut extension_code, mut code_search_stopped) = (Vec::new(), Vec::new(), Vec::new());
    for r in &code_rows.rows {
        // A row with no function names where the search stopped at its limit.
        if s(&r[2]).is_empty() {
            code_search_stopped.push(s(&r[0]));
            continue;
        }
        let found = ShapeCode { origin: s(&r[0]), via: s(&r[1]), function: s(&r[2]), not_built_in: t(&r[3]), digest: s(&r[4]), extension: s(&r[5]) };
        // Counted: not built in, or built in and called directly while marked volatile.
        // The rest are functions of extensions treated as built in (design section 19).
        if t(&r[6]) { code.push(found) } else { extension_code.push(found) }
    }
    let relative_rows = conn.catalog_query(RELATIVES_QUERY, &[Some(&oid)]).await?;

    Ok(Some(TableInfo {
        schema: Ident::from_catalog(s(&r[1])),
        name: Ident::from_catalog(s(&r[2])),
        oid,
        relkind: s(&r[3]),
        is_partition: t(&r[4]),
        persistence: s(&r[5]),
        row_security: t(&r[6]),
        force_row_security: t(&r[7]),
        rules: rule_rows.rows.iter().map(|x| s(&x[0])).collect(),
        columns,
        primary_key: pk_rows.rows.iter().map(|x| Ident::from_catalog(s(&x[0]))).collect(),
        triggers,
        referenced_by: referenced_by.into_iter().map(|(_, r)| r).collect(),
        foreign_keys,
        code,
        extension_code,
        code_search_stopped,
        relatives: relative_rows.rows.iter().map(|x| s(&x[0])).collect(),
    }))
}

/// The tables a table inherits from and the tables that inherit from it, at every
/// level, as schema.table. Partitioning is left out (a partitioned table and its
/// partitions are unsupported for other reasons).
const RELATIVES_QUERY: &str = "
WITH RECURSIVE up(oid) AS (
  SELECT i.inhparent FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
   WHERE i.inhrelid = $1::pg_catalog.oid AND p.relkind <> 'p'
  UNION
  SELECT i.inhparent FROM up JOIN pg_catalog.pg_inherits i ON i.inhrelid = up.oid JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
   WHERE p.relkind <> 'p'
), down(oid) AS (
  SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
   WHERE i.inhparent = $1::pg_catalog.oid AND p.relkind <> 'p'
  UNION
  SELECT i.inhrelid FROM down JOIN pg_catalog.pg_inherits i ON i.inhparent = down.oid
)
SELECT n.nspname || '.' || c.relname
  FROM (SELECT oid FROM up UNION SELECT oid FROM down) r
  JOIN pg_catalog.pg_class c ON c.oid = r.oid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 ORDER BY 1";

/// The functions that run when a row of the table is written, other than through
/// triggers, that are not built into Postgres, or are built in and marked volatile
/// (design section 18, finding 1). One query; the rule, in the interface document
/// (section 7):
///
///   - where code is attached: the table's CHECK constraints; each column's type, and
///     through it a domain's CHECK constraints and base type, an array's element type,
///     a composite type's attributes, a range type's subtype and functions, and every
///     type's input and output functions; generated columns; indexes (their
///     expressions and predicates, the support functions and operators of their
///     operator classes' families, their access method's handler); foreign keys
///     either way and exclusion constraints (their operators and the index they use;
///     for a foreign key also every index of the other table and its access method,
///     since its checks query that table); the table's access method's handler;
///   - what an expression calls is read from pg_depend (normal dependencies on
///     functions, operators and types). pg_depend records no dependency on an object
///     initdb pinned, so the built-in functions an expression calls are read from its
///     stored tree (the :funcid, :opfuncid, :hashfuncid and :negfuncid fields);
///   - an operator runs the function that implements it (oprcode);
///   - a function is built in when its OID is below 16384, which only initdb assigns,
///     and it is in pg_catalog; a built-in function counts too when an expression
///     calls it and it is marked volatile.
pub const CODE_QUERY: &str = concat!(
    r#"
WITH RECURSIVE node(kind, obj, origin, via, depth) AS (
  SELECT 'check', c.oid, 'check constraint ' || pg_catalog.quote_ident(c.conname), ''::pg_catalog.text, 0
    FROM pg_catalog.pg_constraint c WHERE c.conrelid = $1::pg_catalog.oid AND c.contype = 'c'
  UNION ALL
  SELECT 'generated', d.oid, 'generated column ' || pg_catalog.quote_ident(a.attname), '', 0
    FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
   WHERE d.adrelid = $1::pg_catalog.oid AND a.attgenerated <> '' AND NOT a.attisdropped
  UNION ALL
  SELECT 'index', i.indexrelid, 'index ' || pg_catalog.quote_ident(ic.relname), '', 0
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = $1::pg_catalog.oid
  UNION ALL
  SELECT 'type', a.atttypid, 'column ' || pg_catalog.quote_ident(a.attname), '', 0
    FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', c.oid, CASE c.contype WHEN 'f' THEN 'foreign key ' ELSE 'exclusion constraint ' END || pg_catalog.quote_ident(c.conname), '', 0
    FROM pg_catalog.pg_constraint c WHERE c.contype IN ('f', 'x') AND (c.conrelid = $1::pg_catalog.oid OR c.confrelid = $1::pg_catalog.oid)
  UNION ALL
  SELECT 'am', c.relam, 'the table''s access method', '', 0
    FROM pg_catalog.pg_class c WHERE c.oid = $1::pg_catalog.oid AND c.relam <> 0
  UNION ALL
  -- The WHEN condition of a trigger that runs on update (design section 20, item 2).
  SELECT 'when', tg.oid, 'the condition of trigger ' || pg_catalog.quote_ident(tg.tgname), '', 0
    FROM pg_catalog.pg_trigger tg
   WHERE tg.tgrelid = $1::pg_catalog.oid AND NOT tg.tgisinternal AND tg.tgqual IS NOT NULL AND (tg.tgtype::pg_catalog.int4 & 16) <> 0
  UNION ALL
  SELECT e.kind, e.obj, n.origin, (CASE WHEN e.step = '' THEN n.via WHEN n.via = '' THEN e.step ELSE n.via || ', ' || e.step END) COLLATE pg_catalog."default", n.depth + 1
    FROM node n
   CROSS JOIN LATERAL (
     SELECT CASE d.refclassid WHEN 'pg_catalog.pg_proc'::pg_catalog.regclass THEN 'call'
                              WHEN 'pg_catalog.pg_operator'::pg_catalog.regclass THEN 'call operator' ELSE 'type' END AS kind,
            d.refobjid AS obj, ''::pg_catalog.text AS step
       FROM pg_catalog.pg_depend d
      WHERE n.kind IN ('check', 'generated', 'index', 'when') AND d.deptype = 'n' AND d.objid = n.obj
        AND d.classid = CASE n.kind WHEN 'check' THEN 'pg_catalog.pg_constraint'::pg_catalog.regclass
                                    WHEN 'generated' THEN 'pg_catalog.pg_attrdef'::pg_catalog.regclass
                                    WHEN 'when' THEN 'pg_catalog.pg_trigger'::pg_catalog.regclass
                                    ELSE 'pg_catalog.pg_class'::pg_catalog.regclass END
        AND d.refclassid IN ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass, 'pg_catalog.pg_type'::pg_catalog.regclass)
        -- A trigger also depends on its own function, which is not part of its condition.
        AND NOT (n.kind = 'when' AND d.refobjid = (SELECT tg.tgfoid FROM pg_catalog.pg_trigger tg WHERE tg.oid = n.obj))
     UNION ALL
     SELECT 'opclass', oc.oid, 'operator class ' || pg_catalog.quote_ident(ocn.nspname) || '.' || pg_catalog.quote_ident(oc.opcname)
       FROM pg_catalog.pg_index i CROSS JOIN LATERAL pg_catalog.unnest(i.indclass::pg_catalog.oid[]) AS u(opc)
       JOIN pg_catalog.pg_opclass oc ON oc.oid = u.opc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = oc.opcnamespace
      WHERE n.kind = 'index' AND i.indexrelid = n.obj
     UNION ALL
     SELECT 'am', ic.relam, 'access method ' || pg_catalog.quote_ident(am.amname)
       FROM pg_catalog.pg_class ic JOIN pg_catalog.pg_am am ON am.oid = ic.relam WHERE n.kind = 'index' AND ic.oid = n.obj
     UNION ALL
     SELECT 'proc', ap.amproc::pg_catalog.oid, '' FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_amproc ap ON ap.amprocfamily = oc.opcfamily
      WHERE n.kind = 'opclass' AND oc.oid = n.obj
     UNION ALL
     SELECT 'operator', ao.amopopr, '' FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_amop ao ON ao.amopfamily = oc.opcfamily
      WHERE n.kind = 'opclass' AND oc.oid = n.obj
     UNION ALL
     SELECT CASE n.kind WHEN 'call operator' THEN 'call' ELSE 'proc' END, o.oprcode::pg_catalog.oid,
            'operator ' || pg_catalog.quote_ident(onsp.nspname) || '.' || o.oprname
       FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace onsp ON onsp.oid = o.oprnamespace
      WHERE n.kind IN ('operator', 'call operator') AND o.oid = n.obj AND o.oprcode <> 0
     UNION ALL
     SELECT 'proc', f.f, '' FROM pg_catalog.pg_type t CROSS JOIN LATERAL (VALUES (t.typinput::pg_catalog.oid), (t.typoutput::pg_catalog.oid)) AS f(f)
      WHERE n.kind = 'type' AND t.oid = n.obj AND f.f <> 0
     UNION ALL
     SELECT 'check', c.oid, 'domain ' || pg_catalog.format_type(t.oid, NULL) || ', check constraint ' || pg_catalog.quote_ident(c.conname)
       FROM pg_catalog.pg_type t JOIN pg_catalog.pg_constraint c ON c.contypid = t.oid AND c.contype = 'c'
      WHERE n.kind = 'type' AND t.oid = n.obj AND t.typtype = 'd'
     UNION ALL
     SELECT 'type', t.typbasetype, '' FROM pg_catalog.pg_type t WHERE n.kind = 'type' AND t.oid = n.obj AND t.typtype = 'd'
     UNION ALL
     SELECT 'type', t.typelem, '' FROM pg_catalog.pg_type t WHERE n.kind = 'type' AND t.oid = n.obj AND t.typelem <> 0
     UNION ALL
     SELECT 'type', a.atttypid, '' FROM pg_catalog.pg_type t JOIN pg_catalog.pg_class rc ON rc.oid = t.typrelid AND rc.relkind = 'c'
       JOIN pg_catalog.pg_attribute a ON a.attrelid = rc.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.kind = 'type' AND t.oid = n.obj
     UNION ALL
     SELECT 'type', r.rngsubtype, '' FROM pg_catalog.pg_range r WHERE n.kind = 'type' AND r.rngtypid = n.obj
     UNION ALL
     -- A multirange type runs its range type's functions.
     SELECT 'type', r.rngtypid, '' FROM pg_catalog.pg_range r WHERE n.kind = 'type' AND r.rngmultitypid = n.obj
     UNION ALL
     -- What a function an expression calls returns: a range constructor's range type runs
     -- its canonical function (design section 19).
     SELECT 'type', p.prorettype, '' FROM pg_catalog.pg_proc p WHERE n.kind = 'call' AND p.oid = n.obj
     UNION ALL
     -- The types of an index's own columns, which an expression index computes: a GiST
     -- index on a range runs the range type's subtype_diff function (design section 19).
     SELECT 'type', a.atttypid, '' FROM pg_catalog.pg_attribute a WHERE n.kind = 'index' AND a.attrelid = n.obj AND a.attnum > 0
     UNION ALL
     SELECT 'proc', f.f, '' FROM pg_catalog.pg_range r CROSS JOIN LATERAL (VALUES (r.rngcanonical::pg_catalog.oid), (r.rngsubdiff::pg_catalog.oid)) AS f(f)
      WHERE n.kind = 'type' AND r.rngtypid = n.obj AND f.f <> 0
     UNION ALL
     SELECT 'operator', op.o, '' FROM pg_catalog.pg_constraint c
      CROSS JOIN LATERAL pg_catalog.unnest(COALESCE(c.conpfeqop, '{}') || COALESCE(c.conppeqop, '{}') || COALESCE(c.conffeqop, '{}') || COALESCE(c.conexclop, '{}')) AS op(o)
      WHERE n.kind = 'constraint' AND c.oid = n.obj
     UNION ALL
     SELECT 'index', c.conindid, 'index ' || pg_catalog.quote_ident(ic.relname) FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class ic ON ic.oid = c.conindid
      WHERE n.kind = 'constraint' AND c.oid = n.obj
     UNION ALL
     -- A foreign key's checks query the other table, through any of its indexes.
     SELECT 'index', i.indexrelid, 'index ' || pg_catalog.quote_ident(ic.relname) || ' of ' || pg_catalog.quote_ident(onsp.nspname) || '.' || pg_catalog.quote_ident(oc.relname)
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN c.conrelid = $1::pg_catalog.oid THEN c.confrelid ELSE c.conrelid END
       JOIN pg_catalog.pg_namespace onsp ON onsp.oid = oc.relnamespace
       JOIN pg_catalog.pg_index i ON i.indrelid = oc.oid
       JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
      WHERE n.kind = 'constraint' AND c.oid = n.obj AND c.contype = 'f' AND i.indexrelid <> c.conindid
     UNION ALL
     SELECT 'am', oc.relam, 'the access method of ' || pg_catalog.quote_ident(onsp.nspname) || '.' || pg_catalog.quote_ident(oc.relname)
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN c.conrelid = $1::pg_catalog.oid THEN c.confrelid ELSE c.conrelid END
       JOIN pg_catalog.pg_namespace onsp ON onsp.oid = oc.relnamespace
      WHERE n.kind = 'constraint' AND c.oid = n.obj AND c.contype = 'f' AND oc.relam <> 0
     UNION ALL
     SELECT 'proc', am.amhandler::pg_catalog.oid, '' FROM pg_catalog.pg_am am WHERE n.kind = 'am' AND am.oid = n.obj
   ) e
   -- Twelve steps are followed; a node at step 13 means the search stopped short, which
   -- makes the table unsupported (design section 20, item 5).
   WHERE n.depth < 13
),
tree(origin, via, body) AS (
  SELECT n.origin, n.via, c.conbin::pg_catalog.text FROM node n JOIN pg_catalog.pg_constraint c ON c.oid = n.obj WHERE n.kind = 'check' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, d.adbin::pg_catalog.text FROM node n JOIN pg_catalog.pg_attrdef d ON d.oid = n.obj WHERE n.kind = 'generated' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, COALESCE(i.indexprs::pg_catalog.text, '') || ' ' || COALESCE(i.indpred::pg_catalog.text, '')
    FROM node n JOIN pg_catalog.pg_index i ON i.indexrelid = n.obj WHERE n.kind = 'index' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, tg.tgqual::pg_catalog.text FROM node n JOIN pg_catalog.pg_trigger tg ON tg.oid = n.obj WHERE n.kind = 'when' AND n.depth < 13
),
found(origin, via, proc, called) AS (
  SELECT n.origin, n.via, n.obj, n.kind = 'call' FROM node n WHERE n.kind IN ('call', 'proc') AND n.depth < 13
  UNION ALL
  SELECT t.origin, t.via, m.m[1]::pg_catalog.oid, true
    FROM tree t CROSS JOIN LATERAL pg_catalog.regexp_matches(t.body, ':(?:funcid|opfuncid|hashfuncid|negfuncid) ([0-9]+)', 'g') AS m(m)
)
SELECT origin, via, function, not_built_in, digest, extension, counts FROM (
  SELECT DISTINCT ON (f.origin, p.oid) f.origin, f.via,
         pg_catalog.quote_ident(pn.nspname) || '.' || pg_catalog.quote_ident(p.proname) || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS function,
         NOT k.built_in AS not_built_in,
         "#,
    function_digest_sql!(),
    r#" AS digest,
         COALESCE(a.extension, '') AS extension,
         (NOT k.built_in OR (f.called AND p.provolatile = 'v')) AS counts
    FROM found f JOIN pg_catalog.pg_proc p ON p.oid = f.proc
    JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
   CROSS JOIN LATERAL (
     SELECT (SELECT l.lanname FROM pg_catalog.pg_language l WHERE l.oid = p.prolang) AS lanname,
            COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.oid = p.proowner), false) AS superuser_owned,
            (SELECT e.extname FROM pg_catalog.pg_depend ed JOIN pg_catalog.pg_extension e ON e.oid = ed.refobjid
              WHERE ed.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND ed.objid = p.oid
                AND ed.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND ed.deptype = 'e'
              LIMIT 1) AS extension
   ) a
   CROSS JOIN LATERAL (
     SELECT (p.oid < 16384 AND pn.nspname = 'pg_catalog')
            -- A function of an extension, written in C or internal, owned by a superuser.
            OR (a.extension IS NOT NULL AND a.lanname IN ('c', 'internal') AND a.superuser_owned)
            -- A constructor Postgres made with a range type (or its multirange type): language
            -- internal, one of the built-in constructor functions, depending internally on the type.
            OR (a.lanname = 'internal' AND EXISTS (
                  SELECT 1 FROM pg_catalog.pg_depend rd JOIN pg_catalog.pg_range rg ON rd.refobjid IN (rg.rngtypid, rg.rngmultitypid)
                   WHERE rd.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND rd.objid = p.oid
                     AND rd.refclassid = 'pg_catalog.pg_type'::pg_catalog.regclass AND rd.deptype = 'i' AND p.prorettype = rd.refobjid
                     AND CASE WHEN rd.refobjid = rg.rngtypid THEN p.prosrc IN ('range_constructor2', 'range_constructor3')
                              ELSE p.prosrc IN ('multirange_constructor0', 'multirange_constructor1', 'multirange_constructor2') END)) AS built_in
   ) k
   WHERE NOT k.built_in OR (f.called AND p.provolatile = 'v') OR a.extension IS NOT NULL
   ORDER BY f.origin, p.oid, (NOT k.built_in OR (f.called AND p.provolatile = 'v')) DESC, pg_catalog.length(f.via), f.via
) found_code
UNION ALL
-- Where the search stopped at its limit: one row per origin, with no function.
SELECT n.origin, pg_catalog.min(n.via), '', false, '', '', true FROM node n WHERE n.depth = 13 GROUP BY n.origin
ORDER BY origin, function, via"#
);

fn type_support<'a>(
    conn: &'a mut Conn,
    oid: String,
    memo: &'a mut HashMap<String, TypeSupport>,
    depth: u32,
) -> Pin<Box<dyn Future<Output = Result<TypeSupport, PgError>> + Send + 'a>> {
    Box::pin(async move {
        if VALIDATED_BUILTIN_TYPES.iter().any(|(o, _)| *o == oid) {
            return Ok(TypeSupport { supported: true, reason: None });
        }
        if let Some(found) = memo.get(&oid) {
            return Ok(found.clone());
        }
        if depth > 8 {
            return Ok(TypeSupport { supported: false, reason: Some("type nesting is too deep".into()) });
        }
        let rows = conn
            .catalog_query(
                "SELECT ty.typtype, ty.typbasetype, ty.typelem, e.oid IS NOT NULL AND e.typarray = ty.oid, pg_catalog.format_type(ty.oid, NULL)
                   FROM pg_catalog.pg_type ty
                   LEFT JOIN pg_catalog.pg_type e ON e.oid = ty.typelem
                  WHERE ty.oid = $1::pg_catalog.oid",
                &[Some(&oid)],
            )
            .await?;
        let result = match rows.rows.first() {
            None => TypeSupport { supported: false, reason: Some(format!("type {oid} was not found")) },
            Some(row) => {
                let display = s(&row[4]);
                match s(&row[0]).as_str() {
                    "e" => TypeSupport { supported: true, reason: None },
                    "d" => {
                        let base = type_support(conn, s(&row[1]), memo, depth + 1).await?;
                        if base.supported {
                            base
                        } else {
                            TypeSupport { supported: false, reason: Some(format!("domain {display}: {}", base.reason.unwrap_or_default())) }
                        }
                    }
                    _ if t(&row[3]) => {
                        let element = type_support(conn, s(&row[2]), memo, depth + 1).await?;
                        if element.supported {
                            element
                        } else {
                            TypeSupport { supported: false, reason: Some(format!("array {display}: {}", element.reason.unwrap_or_default())) }
                        }
                    }
                    _ => TypeSupport { supported: false, reason: Some(format!("type {display} is not one whose text form Chopmark has validated")) },
                }
            }
        };
        memo.insert(oid, result.clone());
        Ok(result)
    })
}

fn relkind_name(relkind: &str) -> &'static str {
    match relkind {
        "v" => "a view",
        "m" => "a materialized view",
        "f" => "a foreign table",
        "p" => "a partitioned table",
        "S" => "a sequence",
        "i" => "an index",
        "c" => "a composite type",
        "t" => "a TOAST table",
        _ => "not an ordinary table",
    }
}

fn fk_action(action: &str) -> Option<&'static str> {
    match action {
        "c" => Some("ON UPDATE CASCADE"),
        "n" => Some("ON UPDATE SET NULL"),
        "d" => Some("ON UPDATE SET DEFAULT"),
        _ => None,
    }
}

/// Why an unlogged table is refused, and what is said when it is accepted.
pub const UNLOGGED_REASON: &str =
    "it is unlogged: Postgres empties an unlogged table after a crash, so a change Chopmark reported applied can vanish";

/// The extensions whose code runs when a row of the table is written, each with the
/// places it is attached, as init and describe list them: "pg_trgm (index notes_body_trgm)".
pub fn extension_places(info: &TableInfo) -> Vec<String> {
    let mut by_extension: Vec<(String, Vec<String>)> = Vec::new();
    for code in info.code.iter().chain(&info.extension_code).filter(|c| !c.extension.is_empty()) {
        let at = match by_extension.iter_mut().position(|(e, _)| *e == code.extension) {
            Some(i) => i,
            None => {
                by_extension.push((code.extension.clone(), Vec::new()));
                by_extension.len() - 1
            }
        };
        if !by_extension[at].1.contains(&code.origin) {
            by_extension[at].1.push(code.origin.clone());
        }
    }
    by_extension.sort();
    by_extension.into_iter().map(|(e, places)| format!("{e} ({})", places.join(", "))).collect()
}

/// The steps the search for code follows (CODE_QUERY).
pub const CODE_SEARCH_STEPS: u32 = 12;

/// Why a table whose search for code stopped at its limit is unsupported.
pub fn code_search_stopped_reason(origin: &str) -> String {
    format!(
        "the search for code that runs when a row is updated stopped at its limit of {CODE_SEARCH_STEPS} steps, from {origin}; what runs beyond that is not known"
    )
}

/// What an acknowledgement covers (design section 20, item 2). Printed by init, shown
/// on the review page, and written in the interface document and the README.
pub const ACKNOWLEDGEMENT_COVERS: &str = "Acknowledging a trigger, or accepting unseen effects, covers whatever that code calls, now or later; calls made from inside a function are not tracked.";

/// The sentence for code that runs unseen, with the end that says what follows from it.
pub fn unseen_code_reason(code: &ShapeCode) -> String {
    format!("{}; what it does when a row is updated is not seen in the preview", code.sentence())
}

/// Decides whether Chopmark can handle the table exactly, with the reasons if not.
/// `chosen` is every table given to Chopmark, as (schema, name).
pub fn compatibility(info: Option<&TableInfo>, settings: &TableSettings, chosen: &[(String, String)]) -> Compatibility {
    let mut out = Compatibility {
        supported: false,
        reasons: Vec::new(),
        warnings: Vec::new(),
        unacknowledged_triggers: Vec::new(),
        unseen_effect_triggers: Vec::new(),
        unseen_effect_code: Vec::new(),
        missing_relatives: Vec::new(),
        unlogged: false,
        locked_columns: Vec::new(),
        fixed_reasons: Vec::new(),
    };
    let Some(info) = info else {
        out.reasons.push("the table was not found".into());
        out.fixed_reasons = out.reasons.clone();
        return out;
    };
    let fixed = |out: &mut Compatibility, reason: String| {
        out.fixed_reasons.push(reason.clone());
        out.reasons.push(reason);
    };
    if info.relkind != "r" {
        fixed(&mut out, format!("it is {}", relkind_name(&info.relkind)));
    }
    if info.is_partition {
        fixed(&mut out, "it is a partition of another table".into());
    }
    if info.persistence == "t" {
        fixed(&mut out, "it is a temporary table".into());
    }
    // An unlogged table is emptied by Postgres after a crash, so a change reported
    // applied can vanish (design section 19); allowed only with accept unseen effects.
    if info.persistence == "u" {
        out.unlogged = true;
        if settings.accept_unseen_effects {
            out.warnings.push(format!("{UNLOGGED_REASON} (accepted at init: \"accept unseen effects\")"));
        } else {
            out.reasons.push(UNLOGGED_REASON.into());
        }
    }
    if info.primary_key.is_empty() {
        fixed(&mut out, "it has no primary key".into());
    }
    if info.row_security || info.force_row_security {
        fixed(&mut out, "row-level security is enabled on it".into());
    }
    if !info.rules.is_empty() {
        fixed(&mut out, format!("it has rules ({}), which can rewrite an update into other statements", info.rules.join(", ")));
    }
    for column in &info.columns {
        if !column.support.supported {
            fixed(&mut out, format!("column \"{}\": {}", column.name, column.support.reason.clone().unwrap_or_default()));
        }
    }
    for trigger in &info.triggers {
        if !trigger.on_update {
            continue;
        }
        if !trigger.row_level || trigger.constraint {
            let kind = if trigger.constraint { "a constraint trigger" } else { "a statement-level trigger" };
            out.unseen_effect_triggers.push(trigger.name.clone());
            if settings.accept_unseen_effects {
                out.warnings.push(format!(
                    "trigger \"{}\" is {kind}; its effects are not seen in the preview (accepted at init: \"accept unseen effects\")",
                    trigger.name
                ));
            } else {
                out.reasons.push(format!("trigger \"{}\" is {kind}; its effects are not seen in the preview", trigger.name));
            }
        } else if !settings.acknowledged_triggers.contains(&trigger.name) {
            out.unacknowledged_triggers.push(trigger.name.clone());
            out.reasons.push(format!("trigger \"{}\" runs on update and has not been acknowledged at init", trigger.name));
        }
    }
    // The search for code stopped short, so what runs beyond that is not known
    // (design section 20, item 5); no option of init can allow that.
    for origin in &info.code_search_stopped {
        fixed(&mut out, code_search_stopped_reason(origin));
    }
    // Code other than triggers that runs when a row is written (design section 18, finding 1).
    for code in &info.code {
        out.unseen_effect_code.push(code.clone());
        if settings.accept_unseen_effects {
            out.warnings.push(format!("{} (accepted at init: \"accept unseen effects\")", unseen_code_reason(code)));
        } else {
            out.reasons.push(unseen_code_reason(code));
        }
    }
    // An inheritance tree is handled whole or not at all (finding 3): a query on a
    // parent also reads its children's rows, checked against the parent's privileges only.
    let is_chosen = |label: &String| chosen.iter().any(|(sc, tb)| table_label(sc, tb) == *label);
    out.missing_relatives = info.relatives.iter().filter(|r| !is_chosen(r)).cloned().collect();
    if !out.missing_relatives.is_empty() {
        out.reasons.push(format!(
            "it is part of an inheritance tree with tables not given to Chopmark ({}): a query on a parent table also reads its children's rows, so Chopmark handles a tree only when it was given every table of it",
            out.missing_relatives.join(", ")
        ));
    }
    for reference in &info.referenced_by {
        let Some(action) = fk_action(&reference.action) else { continue };
        for column in &reference.columns {
            let why =
                format!("referenced by {} (constraint \"{}\") with {action}; changing it would write to that table", reference.table, reference.constraint);
            match out.locked_columns.iter_mut().find(|(c, _)| c == column) {
                Some(entry) => entry.1 = why,
                None => out.locked_columns.push((column.clone(), why)),
            }
        }
    }
    for automatic in &settings.automatic_columns {
        if info.column_index(automatic).is_none() {
            out.reasons.push(format!("the automatic column \"{automatic}\" declared at init does not exist"));
        } else if info.is_primary_key(automatic) {
            out.reasons.push(format!("the automatic column \"{automatic}\" is part of the primary key"));
        } else if let Some(why) = out.locked(automatic) {
            // The database would change it at write time, and the change would cascade.
            out.reasons.push(format!("the automatic column \"{automatic}\" is {why}"));
        }
    }
    if settings.accept_unseen_effects {
        out.warnings.push("accept unseen effects is on for this table: changes may have effects the review does not show".into());
    }
    out.supported = out.reasons.is_empty();
    out
}

/// The table's shape as stored with a change and checked again before writing.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TableShape {
    pub table_oid: String,
    pub columns: Vec<ShapeColumn>,
    pub primary_key: Vec<String>,
    pub triggers: Vec<ShapeTrigger>,
    pub row_security: bool,
    pub rules: Vec<String>,
    /// Foreign keys either way, with their actions (design section 15.1, finding 2).
    #[serde(default)]
    pub foreign_keys: Vec<ShapeForeignKey>,
    /// Code other than triggers that runs when a row is written and is not shown
    /// (design section 18, finding 1). A record made before slice 6 has none.
    #[serde(default)]
    pub code: Vec<ShapeCode>,
    /// The other tables of the table's inheritance tree (finding 3).
    #[serde(default)]
    pub inheritance: Vec<String>,
    /// Functions of extensions, treated as built in, that run when a row is written
    /// (design section 19), so that one replaced after the review is seen.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extension_code: Vec<ShapeCode>,
    /// The table is unlogged (design section 19). Absent (false) in older records.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unlogged: bool,
    /// Where the search for code stopped at its limit (design section 20, item 5).
    /// Empty for a supported table, and absent in older records.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub code_search_stopped: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShapeColumn {
    pub name: String,
    pub type_oid: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub generated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShapeTrigger {
    pub name: String,
    pub enabled: String,
    pub definition: String,
    pub function_digest: String,
}

pub fn table_shape(info: &TableInfo) -> TableShape {
    TableShape {
        table_oid: info.oid.clone(),
        columns: info
            .columns
            .iter()
            .map(|c| ShapeColumn { name: c.name.to_string(), type_oid: c.type_oid.clone(), type_name: c.type_name.clone(), generated: c.generated })
            .collect(),
        primary_key: info.primary_key.iter().map(|p| p.to_string()).collect(),
        triggers: info
            .triggers
            .iter()
            .map(|tr| ShapeTrigger {
                name: tr.name.clone(),
                enabled: tr.enabled.clone(),
                definition: tr.definition.clone(),
                function_digest: tr.function_digest.clone(),
            })
            .collect(),
        row_security: info.row_security || info.force_row_security,
        rules: info.rules.clone(),
        foreign_keys: info.foreign_keys.clone(),
        code: info.code.clone(),
        inheritance: info.relatives.clone(),
        extension_code: info.extension_code.clone(),
        unlogged: info.persistence == "u",
        code_search_stopped: info.code_search_stopped.clone(),
    }
}

fn describe_foreign_key(fk: &ShapeForeignKey) -> String {
    let way = if fk.direction == "incoming" { format!("{} references this table", fk.table) } else { format!("this table references {}", fk.table) };
    format!("foreign key \"{}\" ({way}: {})", fk.constraint, fk.definition)
}

/// Describes how two shapes differ, or returns None when they are the same.
pub fn shape_difference(stored: &TableShape, now: &TableShape) -> Option<String> {
    if stored.table_oid != now.table_oid {
        return Some("the table was dropped and created again".into());
    }
    for c in &now.columns {
        match stored.columns.iter().find(|b| b.name == c.name) {
            None => return Some(format!("column \"{}\" was added", c.name)),
            Some(before) => {
                if before.type_oid != c.type_oid || before.type_name != c.type_name {
                    return Some(format!("column \"{}\" changed type from {} to {}", c.name, before.type_name, c.type_name));
                }
                if before.generated != c.generated {
                    return Some(format!("column \"{}\" changed whether it is generated", c.name));
                }
            }
        }
    }
    for c in &stored.columns {
        if !now.columns.iter().any(|n| n.name == c.name) {
            return Some(format!("column \"{}\" was removed", c.name));
        }
    }
    if stored.columns.iter().map(|c| &c.name).ne(now.columns.iter().map(|c| &c.name)) {
        return Some("the column order changed".into());
    }
    if stored.primary_key != now.primary_key {
        return Some("the primary key changed".into());
    }
    if stored.unlogged != now.unlogged {
        return Some(if now.unlogged { "the table was made unlogged".into() } else { "the table was made logged".into() });
    }
    if stored.row_security != now.row_security {
        return Some("row-level security was switched".into());
    }
    if stored.rules != now.rules {
        return Some("the table rules changed".into());
    }
    if let Some(origin) = now.code_search_stopped.iter().find(|o| !stored.code_search_stopped.contains(o)) {
        return Some(code_search_stopped_reason(origin));
    }
    if stored.triggers != now.triggers {
        return Some("the table triggers changed".into());
    }
    if let Some(added) = now.foreign_keys.iter().find(|fk| !stored.foreign_keys.contains(fk)) {
        return Some(format!("a {} was added", describe_foreign_key(added)));
    }
    if let Some(removed) = stored.foreign_keys.iter().find(|fk| !now.foreign_keys.contains(fk)) {
        return Some(format!("a {} was removed", describe_foreign_key(removed)));
    }
    // Code that runs when a row is written (design section 18, finding 1): added,
    // removed, or the function replaced in place (same name, other source).
    let same_place = |a: &ShapeCode, b: &ShapeCode| a.origin == b.origin && a.via == b.via && a.function == b.function;
    for code in &now.code {
        match stored.code.iter().find(|c| same_place(c, code)) {
            None => return Some(format!("code that runs when a row is updated was added: {}", code.sentence())),
            Some(before) if before != code => {
                return Some(format!("the function {} that {} runs was replaced since the review", code.function, code.origin));
            }
            Some(_) => {}
        }
    }
    if let Some(removed) = stored.code.iter().find(|c| !now.code.iter().any(|n| same_place(c, n))) {
        return Some(format!("code that ran when a row is updated was removed: {}", removed.sentence()));
    }
    // The same for functions of extensions treated as built in (design section 19).
    for code in &now.extension_code {
        match stored.extension_code.iter().find(|c| same_place(c, code)) {
            None => return Some(format!("code of an extension that runs when a row is updated was added: {}", code.extension_sentence())),
            Some(before) if before != code => {
                return Some(format!("the function {} of the extension {} that {} runs was changed since the review", code.function, code.extension, code.origin));
            }
            Some(_) => {}
        }
    }
    if let Some(removed) = stored.extension_code.iter().find(|c| !now.extension_code.iter().any(|n| same_place(c, n))) {
        return Some(format!("code of an extension that ran when a row is updated was removed: {}", removed.extension_sentence()));
    }
    if stored.inheritance != now.inheritance {
        return Some(format!(
            "the table's inheritance tree changed: it was ({}), it is now ({})",
            if stored.inheritance.is_empty() { "no other table".to_string() } else { stored.inheritance.join(", ") },
            if now.inheritance.is_empty() { "no other table".to_string() } else { now.inheritance.join(", ") }
        ));
    }
    None
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseIdentity {
    pub label: String,
    pub host: String,
    pub port: String,
    pub database: String,
    pub database_oid: String,
    pub system_identifier: Option<String>,
    pub server_version: String,
    /// The random id init stores in chopmark.installation (design section 15.1, finding 1).
    #[serde(default)]
    pub installation_id: Option<String>,
}

/// The installation id from chopmark.installation, when the table is there and
/// this role may read it (the writer may; the reader may not). Never fails
/// inside a transaction for lack of either: it checks first.
pub async fn read_installation_id(conn: &mut Conn) -> Result<Option<String>, PgError> {
    let readable = conn
        .catalog_query(
            "SELECT pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
               FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'chopmark' AND c.relname = 'installation'",
            &[],
        )
        .await?;
    if !readable.rows.first().is_some_and(|r| t(&r[0])) {
        return Ok(None);
    }
    let row = conn.catalog_query("SELECT id FROM chopmark.installation", &[]).await?;
    Ok(row.rows.first().and_then(|r| r[0].clone()))
}

/// The database Chopmark is connected to, and the server's version number.
pub async fn read_identity(conn: &mut Conn, info: &ConnInfo) -> Result<(DatabaseIdentity, u32), PgError> {
    let result = conn
        .catalog_query(
            "SELECT pg_catalog.current_database(),
                    (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()),
                    pg_catalog.current_setting('server_version_num'),
                    pg_catalog.current_setting('server_version')",
            &[],
        )
        .await?;
    let row = result.one()?.clone();
    // pg_control_system() may be refused to a role without the right to read it. Asked
    // first, so that the refusal cannot end a transaction this runs in.
    let allowed = conn.catalog_query("SELECT pg_catalog.has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE')", &[]).await?;
    let system_identifier = if allowed.rows.first().is_some_and(|r| t(&r[0])) {
        conn.catalog_query("SELECT system_identifier FROM pg_catalog.pg_control_system()", &[]).await?.rows.first().and_then(|x| x[0].clone())
    } else {
        None
    };
    let host = if info.host.contains(':') { format!("[{}]", info.host) } else { info.host.clone() };
    let port = info.port.to_string();
    let database = s(&row[0]);
    Ok((
        DatabaseIdentity {
            label: format!("{database} on {host}:{port}"),
            host,
            port,
            database,
            database_oid: s(&row[1]),
            system_identifier,
            server_version: s(&row[3]),
            installation_id: None,
        },
        s(&row[2]).parse().unwrap_or(0),
    ))
}

/// Describes how two identities differ, or returns None when they name the same database.
///
/// Four values must agree: the database's name and oid, the server's system
/// identifier, and the installation id init wrote. A value missing on either
/// side is a difference, never a match (design section 16.1, "Identity"). A
/// byte-for-byte copy of the whole cluster carries all of them, and cannot be
/// told from the original (the README says so).
pub fn identity_difference(stored: &DatabaseIdentity, now: &DatabaseIdentity) -> Option<String> {
    if stored.database != now.database {
        return Some(format!("database name is {}, expected {}", now.database, stored.database));
    }
    if stored.database_oid != now.database_oid {
        return Some(format!("database oid is {}, expected {}", now.database_oid, stored.database_oid));
    }
    match (&stored.system_identifier, &now.system_identifier) {
        (Some(a), Some(b)) if a != b => return Some(format!("server system identifier is {b}, expected {a}")),
        (Some(_), Some(_)) => {}
        (Some(a), None) => return Some(format!("the server's system identifier could not be read (expected {a})")),
        (None, _) => return Some("the record names no server system identifier, so Chopmark cannot tell which server it was made on".into()),
    }
    match (&stored.installation_id, &now.installation_id) {
        (Some(a), Some(b)) if a != b => Some(format!("Chopmark installation id is {b}, expected {a}")),
        (Some(_), Some(_)) => None,
        (Some(_), None) => Some("the database holds no Chopmark installation id (chopmark.installation is missing or not readable)".into()),
        (None, _) => Some("the record names no Chopmark installation id (it was made by an earlier version), so Chopmark cannot tell which installation it was made on".into()),
    }
}

pub struct ListedTable {
    pub schema: String,
    pub name: String,
    pub relkind: String,
}

pub async fn list_tables(conn: &mut Conn) -> Result<Vec<ListedTable>, PgError> {
    let rows = conn
        .catalog_query(
            r"SELECT n.nspname, c.relname, c.relkind
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
                AND n.nspname <> 'information_schema'
                AND n.nspname <> 'chopmark'
                AND n.nspname NOT LIKE 'pg\_%'
              ORDER BY 1, 2",
            &[],
        )
        .await?;
    Ok(rows.rows.iter().map(|r| ListedTable { schema: s(&r[0]), name: s(&r[1]), relkind: s(&r[2]) }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(name: &str, supported: bool) -> ColumnInfo {
        ColumnInfo {
            name: Ident::from_catalog(name.into()),
            type_oid: "25".into(),
            type_name: "text".into(),
            not_null: false,
            generated: false,
            support: TypeSupport { supported, reason: (!supported).then(|| "type double precision is not one whose text form Chopmark has validated".into()) },
        }
    }

    fn table() -> TableInfo {
        TableInfo {
            schema: Ident::from_catalog("public".into()),
            name: Ident::from_catalog("t".into()),
            oid: "1".into(),
            relkind: "r".into(),
            is_partition: false,
            persistence: "p".into(),
            row_security: false,
            force_row_security: false,
            rules: vec![],
            columns: vec![column("id", true), column("v", true), column("updated_at", true)],
            primary_key: vec![Ident::from_catalog("id".into())],
            triggers: vec![],
            referenced_by: vec![],
            foreign_keys: vec![],
            code: vec![],
            extension_code: vec![],
            relatives: vec![],
            code_search_stopped: vec![],
        }
    }

    fn chosen() -> Vec<(String, String)> {
        vec![("public".into(), "t".into())]
    }

    fn settings() -> TableSettings {
        TableSettings { schema: "public".into(), name: "t".into(), automatic_columns: vec![], acknowledged_triggers: vec![], accept_unseen_effects: false }
    }

    #[test]
    fn plain_table_is_supported() {
        assert!(compatibility(Some(&table()), &settings(), &chosen()).supported);
        let missing = compatibility(None, &settings(), &chosen());
        assert_eq!(missing.reasons, vec!["the table was not found"]);
    }

    #[test]
    fn row_triggers_need_acknowledging_and_statement_triggers_need_acceptance() {
        let mut info = table();
        info.triggers.push(TriggerInfo {
            name: "touch".into(),
            row_level: true,
            constraint: false,
            on_update: true,
            enabled: "O".into(),
            definition: String::new(),
            function_digest: String::new(),
            function: String::new(),
        });
        info.triggers.push(TriggerInfo {
            name: "audit".into(),
            row_level: false,
            constraint: false,
            on_update: true,
            enabled: "O".into(),
            definition: String::new(),
            function_digest: String::new(),
            function: String::new(),
        });
        info.triggers.push(TriggerInfo {
            name: "on_insert".into(),
            row_level: true,
            constraint: false,
            on_update: false,
            enabled: "O".into(),
            definition: String::new(),
            function_digest: String::new(),
            function: String::new(),
        });
        let c = compatibility(Some(&info), &settings(), &chosen());
        assert!(!c.supported);
        assert_eq!(c.unacknowledged_triggers, vec!["touch"]);
        assert_eq!(c.unseen_effect_triggers, vec!["audit"]);
        assert!(c.fixed_reasons.is_empty(), "flags can fix both");
        let mut s = settings();
        s.acknowledged_triggers.push("touch".into());
        s.accept_unseen_effects = true;
        let c = compatibility(Some(&info), &s, &chosen());
        assert!(c.supported, "{:?}", c.reasons);
        assert_eq!(c.warnings.len(), 2);
    }

    #[test]
    fn reasons_flags_cannot_fix_are_marked() {
        let mut info = table();
        info.primary_key.clear();
        info.columns.push(column("ratio", false));
        let c = compatibility(Some(&info), &settings(), &chosen());
        assert_eq!(c.fixed_reasons, vec!["it has no primary key", "column \"ratio\": type double precision is not one whose text form Chopmark has validated"]);
    }

    #[test]
    fn automatic_columns_must_exist_and_not_be_keys() {
        let mut s = settings();
        s.automatic_columns = vec!["nope".into(), "id".into(), "updated_at".into()];
        let c = compatibility(Some(&table()), &s, &chosen());
        assert_eq!(c.reasons, vec!["the automatic column \"nope\" declared at init does not exist", "the automatic column \"id\" is part of the primary key"]);
    }

    #[test]
    fn shape_differences_are_named() {
        let a = table_shape(&table());
        assert_eq!(shape_difference(&a, &a), None);
        let mut b = a.clone();
        b.columns.push(ShapeColumn { name: "extra".into(), type_oid: "25".into(), type_name: "text".into(), generated: false });
        assert_eq!(shape_difference(&a, &b).unwrap(), "column \"extra\" was added");
        let mut c = a.clone();
        c.columns[1].type_name = "character varying(40)".into();
        assert_eq!(shape_difference(&a, &c).unwrap(), "column \"v\" changed type from text to character varying(40)");
        let mut d = a.clone();
        d.columns.swap(1, 2);
        assert_eq!(shape_difference(&a, &d).unwrap(), "the column order changed");
        let mut e = a.clone();
        e.foreign_keys.push(ShapeForeignKey {
            direction: "incoming".into(),
            table: "public.child".into(),
            constraint: "child_fk".into(),
            definition: "FOREIGN KEY (code) REFERENCES t(v) ON UPDATE CASCADE".into(),
        });
        assert_eq!(
            shape_difference(&a, &e).unwrap(),
            "a foreign key \"child_fk\" (public.child references this table: FOREIGN KEY (code) REFERENCES t(v) ON UPDATE CASCADE) was added"
        );
        assert!(shape_difference(&e, &a).unwrap().ends_with("was removed"));
    }

    fn code(origin: &str, function: &str, not_built_in: bool) -> ShapeCode {
        ShapeCode { origin: origin.into(), via: String::new(), function: function.into(), not_built_in, digest: "d1".into(), extension: String::new() }
    }

    #[test]
    fn code_that_runs_unseen_makes_a_table_unsupported_unless_accepted() {
        // Design section 18, finding 1.
        let mut info = table();
        info.code.push(code("check constraint bumps", "public.bump_side()", true));
        info.code.push(ShapeCode { via: "domain public.d, check constraint d_check".into(), ..code("column v", "pg_catalog.nextval(regclass)", false) });
        let c = compatibility(Some(&info), &settings(), &chosen());
        assert!(!c.supported);
        assert_eq!(
            c.reasons,
            vec![
                "check constraint bumps runs public.bump_side(), which is not built into Postgres; what it does when a row is updated is not seen in the preview",
                "column v (domain public.d, check constraint d_check) runs pg_catalog.nextval(regclass), a built-in function marked volatile (Postgres marks the functions that can change things so); what it does when a row is updated is not seen in the preview",
            ]
        );
        assert!(c.fixed_reasons.is_empty(), "accept unseen effects can fix it");
        assert_eq!(c.unseen_effect_code.len(), 2);
        let mut s = settings();
        s.accept_unseen_effects = true;
        let c = compatibility(Some(&info), &s, &chosen());
        assert!(c.supported, "{:?}", c.reasons);
        assert!(c.warnings[0].starts_with("check constraint bumps runs public.bump_side()") && c.warnings[0].ends_with("(accepted at init: \"accept unseen effects\")"));
    }

    #[test]
    fn an_unlogged_table_is_unsupported_unless_accepted_and_a_change_of_persistence_is_a_shape_difference() {
        // Design section 19: a crash empties an unlogged table after a change was reported applied.
        let mut info = table();
        info.persistence = "u".into();
        let c = compatibility(Some(&info), &settings(), &chosen());
        assert!(!c.supported && c.unlogged);
        assert_eq!(c.reasons, vec![UNLOGGED_REASON]);
        assert!(c.fixed_reasons.is_empty(), "accept unseen effects can fix it");
        let mut s = settings();
        s.accept_unseen_effects = true;
        let c = compatibility(Some(&info), &s, &chosen());
        assert!(c.supported, "{:?}", c.reasons);
        assert!(c.warnings[0].starts_with(UNLOGGED_REASON) && c.warnings[0].ends_with("(accepted at init: \"accept unseen effects\")"));
        let (logged, unlogged) = (table_shape(&table()), table_shape(&info));
        assert_eq!(shape_difference(&logged, &unlogged).unwrap(), "the table was made unlogged");
        assert_eq!(shape_difference(&unlogged, &logged).unwrap(), "the table was made logged");
        // A record made before slice 7 has no such field, and reads as logged.
        assert!(!serde_json::to_string(&logged).unwrap().contains("unlogged"));
    }

    #[test]
    fn functions_of_extensions_are_listed_and_kept_in_the_shape_but_do_not_make_a_table_unsupported() {
        // Design section 19, "Extension code".
        let mut info = table();
        let ext = |origin: &str, function: &str| ShapeCode { extension: "pg_trgm".into(), ..code(origin, function, false) };
        info.extension_code = vec![ext("index docs_trgm", "public.gin_extract_value_trgm(text, internal)"), ext("index docs_trgm", "public.similarity_op(text, text)")];
        info.code = vec![ShapeCode { extension: "pg_trgm".into(), ..code("check constraint c", "public.ext_check(text)", true) }];
        let c = compatibility(Some(&info), &settings(), &chosen());
        assert_eq!(c.reasons.len(), 1, "only the function that is not built in counts: {:?}", c.reasons);
        assert_eq!(extension_places(&info), vec!["pg_trgm (check constraint c, index docs_trgm)"]);
        let a = table_shape(&info);
        let mut b = a.clone();
        b.extension_code[0].digest = "d2".into();
        assert_eq!(
            shape_difference(&a, &b).unwrap(),
            "the function public.gin_extract_value_trgm(text, internal) of the extension pg_trgm that index docs_trgm runs was changed since the review"
        );
        b.extension_code.remove(0);
        assert!(shape_difference(&a, &b).unwrap().starts_with("code of an extension that ran when a row is updated was removed: index docs_trgm runs public.gin_extract_value_trgm"));
        assert!(shape_difference(&b, &a).unwrap().starts_with("code of an extension that runs when a row is updated was added"));
        // A volatile function of an extension, called directly, is named as such.
        let volatile = ShapeCode { extension: "uuid-ossp".into(), ..code("check constraint v", "public.uuid_generate_v4()", false) };
        assert!(volatile.sentence().ends_with("runs public.uuid_generate_v4(), a function of the extension uuid-ossp, marked volatile (Postgres marks the functions that can change things so)"));
        // Records made before slice 7 serialise as they did.
        assert!(!serde_json::to_string(&table_shape(&table())).unwrap().contains("extension"));
    }

    #[test]
    fn a_table_in_an_inheritance_tree_needs_the_whole_tree_chosen() {
        // Design section 18, finding 3.
        let mut info = table();
        info.relatives = vec!["public.kid".into(), "public.grandkid".into()];
        let c = compatibility(Some(&info), &settings(), &chosen());
        assert!(!c.supported);
        assert_eq!(c.missing_relatives, vec!["public.kid", "public.grandkid"]);
        assert!(c.reasons[0].starts_with("it is part of an inheritance tree with tables not given to Chopmark (public.kid, public.grandkid)"));
        let all = vec![("public".to_string(), "t".to_string()), ("public".to_string(), "kid".to_string()), ("public".to_string(), "grandkid".to_string())];
        assert!(compatibility(Some(&info), &settings(), &all).supported);
    }

    #[test]
    fn code_added_removed_or_replaced_and_a_changed_tree_are_shape_differences() {
        let a = table_shape(&table());
        let mut b = a.clone();
        b.code.push(code("index i", "public.f(text)", true));
        assert_eq!(
            shape_difference(&a, &b).unwrap(),
            "code that runs when a row is updated was added: index i runs public.f(text), which is not built into Postgres"
        );
        assert!(shape_difference(&b, &a).unwrap().starts_with("code that ran when a row is updated was removed: index i"));
        let mut c = b.clone();
        c.code[0].digest = "d2".into();
        assert_eq!(shape_difference(&b, &c).unwrap(), "the function public.f(text) that index i runs was replaced since the review");
        let mut d = a.clone();
        d.inheritance = vec!["public.kid".into()];
        assert_eq!(shape_difference(&a, &d).unwrap(), "the table's inheritance tree changed: it was (no other table), it is now (public.kid)");
        // A record made before slice 6 has neither field.
        let old: TableShape = serde_json::from_str(r#"{"tableOid":"1","columns":[],"primaryKey":[],"triggers":[],"rowSecurity":false,"rules":[]}"#).unwrap();
        assert!(old.code.is_empty() && old.inheritance.is_empty());
    }

    #[test]
    fn the_code_query_follows_every_place_code_is_attached() {
        // The rule in the interface document, section 7: each place is a root or a step of the query.
        for part in [
            "c.contype = 'c'",
            "a.attgenerated <> ''",
            "pg_catalog.pg_index i JOIN pg_catalog.pg_class ic",
            "c.contype IN ('f', 'x')",
            "'the table''s access method'",
            "d.deptype = 'n'",
            "pg_catalog.pg_amproc",
            "pg_catalog.pg_amop",
            "o.oprcode",
            "t.typinput",
            "t.typtype = 'd'",
            "t.typelem <> 0",
            "pg_catalog.pg_range",
            "conexclop",
            "c.contype = 'f' AND i.indexrelid <> c.conindid",
            "am.amhandler",
            ":(?:funcid|opfuncid|hashfuncid|negfuncid)",
            "p.oid < 16384 AND pn.nspname = 'pg_catalog'",
            "ed.deptype = 'e'",
            "a.lanname IN ('c', 'internal') AND a.superuser_owned",
            "rd.deptype = 'i'",
            "'range_constructor2', 'range_constructor3'",
            "'multirange_constructor0', 'multirange_constructor1', 'multirange_constructor2'",
            "pg_catalog.pg_get_functiondef(p.oid)",
            "f.called AND p.provolatile = 'v'",
            "r.rngmultitypid = n.obj",
            "n.kind = 'call' AND p.oid = n.obj",
            "n.kind = 'index' AND a.attrelid = n.obj",
        ] {
            assert!(CODE_QUERY.contains(part), "{part}");
        }
        // The function digest (design section 19, item 4): the full definition, with
        // aggregates (which pg_get_functiondef refuses) read from pg_aggregate, the owner,
        // the access list and the row version.
        for part in ["p.prokind = 'a'", "pg_catalog.pg_aggregate ag", "pg_catalog.pg_get_functiondef(p.oid)", "p.proowner", "p.proacl", "p.xmin"] {
            assert!(FUNCTION_DIGEST_SQL.contains(part), "{part}");
        }
        assert!(CODE_QUERY.contains(FUNCTION_DIGEST_SQL));
    }

    #[test]
    fn an_automatic_column_that_another_table_references_with_an_action_is_unsupported() {
        let mut info = table();
        info.referenced_by.push(ReferenceInfo { constraint: "c".into(), table: "public.child".into(), columns: vec!["updated_at".into()], action: "c".into() });
        let mut s = settings();
        s.automatic_columns = vec!["updated_at".into()];
        let c = compatibility(Some(&info), &s, &chosen());
        assert!(!c.supported);
        assert!(c.reasons[0].starts_with("the automatic column \"updated_at\" is referenced by public.child"), "{:?}", c.reasons);
    }

    #[test]
    fn identities_must_agree_on_oid_system_and_installation() {
        let a = DatabaseIdentity {
            label: "app on h:1".into(),
            host: "h".into(),
            port: "1".into(),
            database: "app".into(),
            database_oid: "16384".into(),
            system_identifier: Some("7".into()),
            server_version: "16".into(),
            installation_id: Some("i".into()),
        };
        assert_eq!(identity_difference(&a, &a), None);
        let mut b = a.clone();
        b.database_oid = "16385".into();
        assert_eq!(identity_difference(&a, &b).unwrap(), "database oid is 16385, expected 16384");
        let mut c = a.clone();
        c.installation_id = Some("j".into());
        assert_eq!(identity_difference(&a, &c).unwrap(), "Chopmark installation id is j, expected i");
        let mut d = a.clone();
        d.installation_id = None;
        assert!(identity_difference(&a, &d).is_some());
        assert!(identity_difference(&d, &a).is_some());
    }

    #[test]
    fn a_value_missing_on_either_side_is_a_difference_not_a_match() {
        // Design section 16.1, "Identity" (second review, new defect 6).
        let a = DatabaseIdentity {
            label: "app on h:1".into(),
            host: "h".into(),
            port: "1".into(),
            database: "app".into(),
            database_oid: "16384".into(),
            system_identifier: Some("7".into()),
            server_version: "16".into(),
            installation_id: Some("i".into()),
        };
        let mut unreadable = a.clone();
        unreadable.system_identifier = None;
        assert!(identity_difference(&a, &unreadable).unwrap().contains("could not be read"));
        assert!(identity_difference(&unreadable, &a).is_some());
        assert!(identity_difference(&unreadable, &unreadable).is_some(), "two unknown system identifiers do not match");
        let mut no_installation = a.clone();
        no_installation.installation_id = None;
        assert!(identity_difference(&no_installation, &no_installation).is_some(), "two missing installation ids do not match");
    }
}
