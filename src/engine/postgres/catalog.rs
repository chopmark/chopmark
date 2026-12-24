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
    /// pg_attribute.attidentity: "" (none), "a" (ALWAYS) or "d" (BY DEFAULT).
    pub identity: String,
    /// What Postgres puts in the column when an INSERT leaves it out (design section 23, A1).
    pub default: DefaultInfo,
}

/// A column's effective default, resolved as Postgres resolves it (build_column_default):
/// its identity sequence; else its own default (pg_attrdef); else its type's default
/// (pg_type.typdefaultbin, which a domain over a domain holds as a copy). Generated
/// columns have none: they are computed. Read from the catalogs, never from text.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DefaultInfo {
    /// "" (none), "identity", "column" or "domain".
    pub source: String,
    /// The stored expression tree (adbin or typdefaultbin), as Postgres writes it.
    pub tree: String,
    /// A type default kept only as text (typdefault without typdefaultbin): not judged.
    pub text_only: bool,
    /// The row versions (xmin) of the pg_attribute and pg_attrdef rows and of each domain
    /// in the column's type chain (design section 23.17, T9).
    pub versions: String,
    /// The sequences the default depends on (pg_depend), or the identity sequence.
    pub sequences: Vec<SequenceInfo>,
    /// Every function the tree calls (its :funcid, :opfuncid and like fields, and the
    /// functions behind its operators), with what is needed to judge it.
    pub calls: Vec<CalledFunction>,
    /// Every type the tree names (a constant's, a result's, an array's or element's, and
    /// any other field that holds a type), with whether it is built in, a pseudo-type, or
    /// one of the column's own types (design section 23.15, R1).
    pub types: Vec<TypeInTree>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct TypeInTree {
    pub oid: String,
    /// format_type: schema-qualified outside pg_catalog.
    pub name: String,
    /// OID below 16384.
    pub built_in: bool,
    /// typtype 'p': record, anyelement and the like.
    pub pseudo: bool,
    /// The column's type, or a type it is built from (a domain's base, an array's element):
    /// judged with the table already.
    pub own: bool,
    /// An operator family, btree or hash, that is not built in or has a member that is not, and
    /// that can serve this type or one it is made of; empty when there is none.
    pub class: String,
}

/// A sequence a column takes numbers from, with what decides whether a preview may.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SequenceInfo {
    pub oid: String,
    pub schema: String,
    pub name: String,
    /// "a": owned by this column (a serial); "i": this column's identity sequence; "" neither.
    pub owned_by_column: String,
    pub type_oid: String,
    pub increment: String,
    pub cycle: bool,
    /// Other defaults in the database (of columns or types) that depend on it.
    pub other_defaults: u64,
    /// pg_sequence.seqcache: how many numbers a session takes at a time.
    pub cache: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CalledFunction {
    pub oid: String,
    /// schema.name(argument types)
    pub signature: String,
    pub schema: String,
    pub name: String,
    pub arguments: u32,
    pub volatility: String,
    pub built_in: bool,
}

#[derive(Clone, Debug)]
pub struct TriggerInfo {
    pub name: String,
    pub row_level: bool,
    pub constraint: bool,
    pub on_update: bool,
    pub on_insert: bool,
    pub on_delete: bool,
    pub enabled: String,
    pub definition: String,
    pub function_digest: String,
}

#[derive(Clone, Debug)]
pub struct ReferenceInfo {
    pub constraint: String,
    pub table: String,
    pub columns: Vec<String>,
    pub action: String,
}

/// A foreign key that involves the table, either way, with this table's columns in it
/// and the table at the other end (design section 22.5).
#[derive(Clone, Debug, PartialEq)]
pub struct KeyReach {
    pub constraint: String,
    /// True: another table's key points at this one. False: this table's key points out.
    pub incoming: bool,
    pub other_schema: String,
    pub other_name: String,
    /// This table's columns in the key.
    pub columns: Vec<String>,
    /// Row-level security is enabled (or forced) on the table at the other end. A key's
    /// check ignores it, so such a table counts as one the agent was not given (design
    /// section 23, A6).
    pub other_row_security: bool,
    /// pg_constraint.confdeltype: what a delete of a referenced row does ("a" NO ACTION,
    /// "r" RESTRICT, "c" CASCADE, "n" SET NULL, "d" SET DEFAULT).
    pub on_delete: String,
}

impl KeyReach {
    /// Whether the other end is a table the agent can read whole: a chosen table without
    /// row-level security, or this same table (design sections 22.5 and 23, A6).
    pub fn reaches_only_readable(&self, schema: &str, name: &str, chosen: &[(String, String)]) -> bool {
        let same = self.other_schema == schema && self.other_name == name;
        same || (!self.other_row_security && chosen.iter().any(|(s, n)| *s == self.other_schema && *n == self.other_name))
    }

    /// Why the other end is out of the agent's reach, as the end of a sentence.
    fn out_of_reach(&self) -> &'static str {
        if self.other_row_security {
            "a table with row-level security enabled; the key's check ignores row-level security and runs as that table's owner, so its result would tell the agent about rows it cannot read"
        } else {
            "a table the agent was not given; the key's check runs as that table's owner, so its result would tell the agent about rows it cannot read"
        }
    }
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
/// trigger, and that is not built into Postgres, or is built in, called directly, and
/// neither IMMUTABLE nor STABLE with only plain types (design sections 18, finding 1,
/// and 22.3). `origin` is where it is attached (a check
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
    /// True: not built into Postgres. False: built in, and counted by its mark (volatility).
    pub not_built_in: bool,
    /// The function's digest (function_digest_sql): its full definition, owner, access
    /// list and row version, so a function replaced or altered in place is seen.
    pub digest: String,
    /// The extension the function belongs to, if any. Absent from records made before slice 7.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub extension: String,
    /// For a built-in function that counts: its mark, "v" (VOLATILE) or "s" (STABLE),
    /// or "i" (IMMUTABLE) for `satisfies_hash_partition`, which counts whatever its mark.
    /// For a SQL/JSON expression, which is no function: `SQL_JSON`. For the function of a key's
    /// cast that takes a value of any type: `CAST_OF_ANY_TYPE`.
    /// Empty otherwise, and in records made before design section 22.3.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub volatility: String,
}

/// The mark of a SQL/JSON expression in `ShapeCode::volatility`, as CODE_QUERY writes it.
const SQL_JSON: &str = "j";

/// `ShapeCode.volatility` of a function a key's cast calls that takes a value of any type.
const CAST_OF_ANY_TYPE: &str = "c";

impl ShapeCode {
    /// "check constraint c runs public.f(), which is not built into Postgres".
    pub fn sentence(&self) -> String {
        let via = if self.via.is_empty() { String::new() } else { format!(" ({})", self.via) };
        let kind = if self.extension.is_empty() { "a built-in function".to_string() } else { format!("a function of the extension {},", self.extension) };
        let why = if self.not_built_in {
            "which is not built into Postgres".to_string()
        } else if self.volatility == SQL_JSON {
            return format!("{}{via} holds {}, which can run a cast, a function or a domain's check that Postgres does not record for it", self.origin, self.function);
        } else if self.volatility == CAST_OF_ANY_TYPE {
            format!("{kind} that takes a value of any type and can find another cast of that type when it runs, which can be a user's")
        } else if self.volatility == "i" {
            "a built-in function that runs the hash functions of the table it is given, which can be a user's".to_string()
        } else if self.volatility == "s" {
            format!(
                "{kind} marked stable whose result or arguments are not all plain numbers, dates, times or booleans (such a function can run code that a value names when it runs)"
            )
        } else {
            format!("{kind} marked volatile (Postgres marks the functions that can change things so)")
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
    /// Every foreign key either way, with this table's columns in it (design section 22.5).
    pub key_reach: Vec<KeyReach>,
    /// (generated column, a column its expression reads), from pg_depend (design section 22.11).
    pub generated_from: Vec<(String, String)>,
    /// Code that runs when a row is written and that the preview cannot show (finding 1).
    pub code: Vec<ShapeCode>,
    /// For each entry of `code`, the events on which it runs: 4 INSERT, 8 DELETE, 16
    /// UPDATE. What a trigger's condition calls runs only on the trigger's events (design
    /// section 23.15, R6); everything else on all three. Not part of the shape.
    pub code_events: Vec<u32>,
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
    /// For each entry of `code_search_stopped`, the events, as for `code_events`.
    pub code_search_stopped_events: Vec<u32>,
    /// The table's extended statistics objects (design section 23.16, S1).
    pub statistics: Vec<ShapeStatistics>,
    /// Why a table at the other end of a foreign key cannot be planned safely: its partition
    /// key works on a type that is not built in (design section 23.17, T2). Each counts for
    /// every action.
    pub partition_key_types: Vec<String>,
}

/// An extended statistics object of the table, from its catalog row as stored: nothing
/// is deparsed, since deparsing a constant runs its type's output function (design
/// section 23.17, T3).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct ShapeStatistics {
    #[serde(default)]
    pub schema: String,
    pub name: String,
    /// stxkeys: the columns, by number.
    #[serde(default)]
    pub keys: String,
    /// stxkind: the kinds of statistics.
    #[serde(default)]
    pub kinds: String,
    /// stxexprs: the expressions, as Postgres stores them.
    #[serde(default)]
    pub expressions: String,
}

impl ShapeStatistics {
    /// schema.name, as Chopmark shows names.
    pub fn label(&self) -> String {
        table_label(&self.schema, &self.name)
    }
}

/// The events a finding counts for when nothing narrower is known: INSERT, DELETE, UPDATE.
pub const ALL_EVENTS: u32 = 28;

impl TableInfo {
    pub fn column_index(&self, name: &str) -> Option<usize> {
        self.columns.iter().position(|c| c.name == *name)
    }

    pub fn is_primary_key(&self, name: &str) -> bool {
        self.primary_key.iter().any(|p| *p == *name)
    }
}

pub use crate::config::{SequenceGrant, TableSettings};

/// Whether one action is supported on a table, with every reason if not.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ActionSupport {
    pub supported: bool,
    pub reasons: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Compatibility {
    /// Whether the table can be updated, and why not: release 0.2's meaning, kept.
    pub supported: bool,
    pub reasons: Vec<String>,
    /// Columns whose change is refused, with the reason, in the order found.
    pub locked_columns: Vec<(String, String)>,
    /// Whether rows can be inserted, and why not (design section 23).
    pub insert: ActionSupport,
    /// Whether rows can be deleted, and why not (design section 23).
    pub delete: ActionSupport,
    /// Columns that must be null in an inserted row, with the reason: each column of a
    /// key whose other end the agent cannot read whole (design section 23, A4).
    pub null_columns: Vec<(String, String)>,
}

impl Compatibility {
    pub fn locked(&self, column: &str) -> Option<&str> {
        self.locked_columns.iter().find(|(c, _)| c == column).map(|(_, why)| why.as_str())
    }

    pub fn must_be_null(&self, column: &str) -> Option<&str> {
        self.null_columns.iter().find(|(c, _)| c == column).map(|(_, why)| why.as_str())
    }

    pub fn action_reasons(&self, action: crate::model::Action) -> Vec<String> {
        self.action(action).reasons
    }

    /// Whether the action is supported on the table, and why not.
    pub fn action(&self, action: crate::model::Action) -> ActionSupport {
        match action {
            crate::model::Action::Update => ActionSupport { supported: self.supported, reasons: self.reasons.clone() },
            crate::model::Action::Insert => self.insert.clone(),
            crate::model::Action::Delete => self.delete.clone(),
        }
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

/// The time zone an ordinary session of this database starts with (the server's setting,
/// or the database's own from ALTER DATABASE), although Chopmark's session is set to UTC:
/// pg_settings.reset_val. And whether it is UTC at every week of two years, by Postgres's
/// own reckoning (design section 23.16, S7). A role's own setting, or a client's, is not
/// seen.
pub async fn ordinary_time_zone(conn: &mut Conn) -> Result<(String, bool), PgError> {
    let rows = conn
        .catalog_query(
            "SELECT s.reset_val, CASE WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.generate_series(timestamptz '2025-01-01 00:00:00+00', timestamptz '2027-01-01 00:00:00+00', interval '7 days') AS g(t) WHERE pg_catalog.timezone(s.reset_val, g.t) IS DISTINCT FROM pg_catalog.timezone('UTC', g.t)) THEN 't' ELSE 'f' END FROM pg_catalog.pg_settings s WHERE s.name = 'TimeZone'",
            &[],
        )
        .await?;
    let row = rows.rows.first().ok_or_else(|| PgError::Refused("The time zone setting could not be read.".into()))?;
    Ok((s(&row[0]), s(&row[1]) == "t"))
}

/// A table as Chopmark shows it: each part by `shown_name` (design section 23.16, S5).
pub use crate::sql::table_label;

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
            "SELECT a.attname, a.atttypid, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attgenerated, a.attidentity::pg_catalog.text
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
            identity: s(&c[5]),
            default: DefaultInfo::default(),
        });
    }
    let parts = conn.catalog_query(PARTS_QUERY, &[Some(&oid)]).await?.rows;
    let needs = |i: usize| parts.first().is_none_or(|r| t(&r[i]));
    let parts = Parts { added: needs(0), key: needs(1), lookup: needs(2) };
    read_defaults(conn, &oid, parts, &mut columns).await?;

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
                "
               FROM pg_catalog.pg_trigger tg
               JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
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
            // tgtype: 1 row, 4 INSERT, 8 DELETE, 16 UPDATE (Postgres's TRIGGER_TYPE_* bits).
            TriggerInfo {
                name: s(&tr[0]),
                row_level: kind & 1 != 0,
                constraint: t(&tr[3]),
                on_update: kind & 16 != 0,
                on_insert: kind & 4 != 0,
                on_delete: kind & 8 != 0,
                enabled: s(&tr[2]),
                definition: s(&tr[4]),
                function_digest: s(&tr[5]),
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
        .catalog_query(&parts.of(FOREIGN_KEYS_QUERY), &[Some(&oid)])
        .await?;
    let foreign_keys =
        fk_rows.rows.iter().map(|r| ShapeForeignKey { direction: s(&r[0]), table: s(&r[1]), constraint: s(&r[2]), definition: s(&r[3]) }).collect();
    // This table's columns in each foreign key, either way, and the table at the other end
    // (design section 22.5). A key of the table onto itself counts as incoming.
    // Every key counts: not validated ones too, and the copies Postgres records for
    // partitions (design section 23, A7): neither convalidated nor conparentid filters.
    let reach_rows = conn
        .catalog_query(
            "SELECT con.conname, con.confrelid = $1::pg_catalog.oid, on_.nspname, oc.relname, a.attname, con.oid::pg_catalog.text,
                    oc.relrowsecurity OR oc.relforcerowsecurity, con.confdeltype::pg_catalog.text
               FROM pg_catalog.pg_constraint con
               JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN con.confrelid = $1::pg_catalog.oid THEN con.conrelid ELSE con.confrelid END
               JOIN pg_catalog.pg_namespace on_ ON on_.oid = oc.relnamespace
              CROSS JOIN LATERAL pg_catalog.unnest(CASE WHEN con.confrelid = $1::pg_catalog.oid THEN con.confkey ELSE con.conkey END) WITH ORDINALITY AS k(attnum, n)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = $1::pg_catalog.oid AND a.attnum = k.attnum
              WHERE con.contype = 'f' AND (con.confrelid = $1::pg_catalog.oid OR con.conrelid = $1::pg_catalog.oid)
              ORDER BY con.oid, k.n",
            &[Some(&oid)],
        )
        .await?;
    // The columns each generated column reads, as Postgres recorded them when it stored the
    // expression, never read from the expression's text (design section 22.11). Postgres 15
    // and later record them on the column's pg_attrdef row; Postgres 14 records them on the
    // generated column itself (pg_class, with the column's number), as automatic
    // dependencies (ruling P3-A2). Both are read, so that the answer is the same on each.
    let generated_rows = conn
        .catalog_query(
            "SELECT ga.attname, sa.attname
               FROM pg_catalog.pg_attribute ga
               JOIN pg_catalog.pg_attribute sa ON sa.attrelid = ga.attrelid AND sa.attnum > 0 AND sa.attnum <> ga.attnum AND NOT sa.attisdropped
              WHERE ga.attrelid = $1::pg_catalog.oid AND ga.attnum > 0 AND ga.attgenerated <> '' AND NOT ga.attisdropped
                AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend dp
                             WHERE dp.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dp.refobjid = sa.attrelid AND dp.refobjsubid = sa.attnum
                               AND ((dp.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
                                     AND dp.objid IN (SELECT d.oid FROM pg_catalog.pg_attrdef d WHERE d.adrelid = ga.attrelid AND d.adnum = ga.attnum))
                                 OR (dp.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dp.objid = ga.attrelid AND dp.objsubid = ga.attnum)))
              ORDER BY ga.attnum, sa.attnum",
            &[Some(&oid)],
        )
        .await?;
    let generated_from = generated_rows.rows.iter().map(|r| (s(&r[0]), s(&r[1]))).collect();
    // One entry per constraint, told apart by its oid: names are unique per table only, so
    // two keys from different tables can share one (design section 22.11).
    let mut key_reach: Vec<KeyReach> = Vec::new();
    let mut last_oid = String::new();
    for r in &reach_rows.rows {
        let (constraint, incoming, other_schema, other_name, oid) = (s(&r[0]), t(&r[1]), s(&r[2]), s(&r[3]), s(&r[5]));
        match key_reach.last_mut() {
            Some(last) if oid == last_oid => last.columns.push(s(&r[4])),
            _ => key_reach.push(KeyReach {
                constraint,
                incoming,
                other_schema,
                other_name,
                columns: vec![s(&r[4])],
                other_row_security: t(&r[6]),
                on_delete: s(&r[7]),
            }),
        }
        last_oid = oid;
    }
    let mut referenced_by: Vec<(String, ReferenceInfo)> = Vec::new();
    for r2 in &ref_rows.rows {
        let key = format!("{}.{}.{}", s(&r2[1]), s(&r2[2]), s(&r2[0]));
        match referenced_by.iter_mut().find(|(k, _)| *k == key) {
            Some((_, entry)) => entry.columns.push(s(&r2[4])),
            None => referenced_by
                .push((key, ReferenceInfo { constraint: s(&r2[0]), table: table_label(&s(&r2[1]), &s(&r2[2])), columns: vec![s(&r2[4])], action: s(&r2[3]) })),
        }
    }

    let code_rows = conn.catalog_query(&parts.of(&code_query(conn.server_major())), &[Some(&oid)]).await?;
    let (mut code, mut extension_code, mut code_search_stopped) = (Vec::new(), Vec::new(), Vec::new());
    let (mut code_events, mut code_search_stopped_events) = (Vec::new(), Vec::new());
    for r in &code_rows.rows {
        let events: u32 = s(&r[8]).parse().unwrap_or(ALL_EVENTS);
        // A row with no function names where the search stopped at its limit.
        if s(&r[2]).is_empty() {
            code_search_stopped.push(s(&r[0]));
            code_search_stopped_events.push(events);
            continue;
        }
        let found = ShapeCode {
            origin: s(&r[0]),
            via: s(&r[1]),
            function: s(&r[2]),
            not_built_in: t(&r[3]),
            digest: s(&r[4]),
            extension: s(&r[5]),
            volatility: s(&r[7]),
        };
        // Counted: not built in, or built in, called directly, and not accepted by the rule
        // of design section 22.3 (IMMUTABLE, or STABLE with plain types only).
        // The rest are functions of extensions treated as built in (design section 19).
        if t(&r[6]) {
            code.push(found);
            code_events.push(events);
        } else {
            extension_code.push(found)
        }
    }
    let relative_rows = conn.catalog_query(RELATIVES_QUERY, &[Some(&oid)]).await?;
    let statistics_rows = conn
        .catalog_query(
            "SELECT n.nspname::pg_catalog.text, s.stxname::pg_catalog.text, s.stxkeys::pg_catalog.text, s.stxkind::pg_catalog.text, COALESCE(s.stxexprs::pg_catalog.text, '')
               FROM pg_catalog.pg_statistic_ext s JOIN pg_catalog.pg_namespace n ON n.oid = s.stxnamespace
              WHERE s.stxrelid = $1::pg_catalog.oid ORDER BY 1, 2",
            &[Some(&oid)],
        )
        .await?;
    let partition_rows = conn.catalog_query(PARTITION_KEY_TYPES_QUERY, &[Some(&oid)]).await?;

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
        key_reach,
        generated_from,
        code,
        code_events,
        extension_code,
        code_search_stopped,
        code_search_stopped_events,
        relatives: relative_rows.rows.iter().map(|x| s(&x[0])).collect(),
        statistics: statistics_rows
            .rows
            .iter()
            .map(|x| ShapeStatistics { schema: s(&x[0]), name: s(&x[1]), keys: s(&x[2]), kinds: s(&x[3]), expressions: s(&x[4]) })
            .collect(),
        partition_key_types: partition_rows
            .rows
            .iter()
            .map(|x| {
                format!(
                    "foreign key {} (the partition key of {}) works on the type {}, which is not built into Postgres; Postgres evaluates the partition key when it plans the key's check, and a function over such a type can run that type's own code, so changing this table is {NOT_IN_THIS_RELEASE}",
                    crate::sql::shown_name(&s(&x[0])),
                    table_label(&s(&x[1]), &s(&x[2])),
                    s(&x[3])
                )
            })
            .collect(),
    }))
}

/// The types a partition key of a table at the other end of each foreign key works on that
/// are not built in: those its expressions name (partexprs) and those of its key columns
/// (partattrs). A partition is reached through the copy of the key Postgres records for
/// it (design section 23.17, T2).
const PARTITION_KEY_TYPES_QUERY: &str = r"
SELECT DISTINCT c.conname::pg_catalog.text, onsp.nspname::pg_catalog.text, oc.relname::pg_catalog.text, pg_catalog.format_type(ty.oid, NULL)
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN c.conrelid = $1::pg_catalog.oid THEN c.confrelid ELSE c.conrelid END
  JOIN pg_catalog.pg_namespace onsp ON onsp.oid = oc.relnamespace
  JOIN pg_catalog.pg_partitioned_table pt ON pt.partrelid = oc.oid
 CROSS JOIN LATERAL (
   SELECT m.m[2]::pg_catalog.oid AS t
     FROM pg_catalog.regexp_matches(COALESCE(pt.partexprs::pg_catalog.text, ''), ':([A-Za-z_]*type[A-Za-z_]*) ([0-9]+)', 'g') AS m(m)
    WHERE m.m[1] !~ 'typmod'
   UNION
   SELECT a.atttypid FROM pg_catalog.generate_series(0, pt.partnatts - 1) AS k(i)
     JOIN pg_catalog.pg_attribute a ON a.attrelid = pt.partrelid AND a.attnum = pt.partattrs[k.i]
    WHERE pt.partattrs[k.i] <> 0
 ) x
  JOIN pg_catalog.pg_type ty ON ty.oid = x.t
 WHERE c.contype = 'f' AND (c.conrelid = $1::pg_catalog.oid OR c.confrelid = $1::pg_catalog.oid) AND ty.oid >= '16384'::pg_catalog.oid
 ORDER BY 1, 2, 3, 4";

/// A table of a WITH list, `key_cast`: for each foreign key of the table $1, either way, each
/// conversion its checks make: from a key column's type to the type its equality operator
/// takes, both through domains to the base type, and for two arrays from element to element
/// (design section 31.8). There is one pg_cast row for a pair of types, and the checks' own
/// queries write the cast out, so a cast that is no longer implicit is read too. With no row
/// (method 'none') only the types' own input and output could convert. MATERIALIZED: worked out
/// once, not at each step of the search.
macro_rules! key_casts_sql {
    () => {
        r#"key_cast(con, src, dst, method, func) AS MATERIALIZED (
  SELECT DISTINCT c.oid, b.src, b.dst, COALESCE(k.castmethod::pg_catalog.text, 'none'), COALESCE(k.castfunc, 0::pg_catalog.oid)
    FROM pg_catalog.pg_constraint c
   CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(c.conkey), pg_catalog.unnest(c.confkey), pg_catalog.unnest(c.conpfeqop), pg_catalog.unnest(c.conppeqop), pg_catalog.unnest(c.conffeqop)) AS u(fk, pk, pf, pp, ff)
    JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.conrelid AND fa.attnum = u.fk
    JOIN pg_catalog.pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = u.pk
   CROSS JOIN LATERAL (VALUES (u.pf, pa.atttypid, fa.atttypid), (u.pp, pa.atttypid, pa.atttypid), (u.ff, fa.atttypid, fa.atttypid)) AS e(op, l, r)
    JOIN pg_catalog.pg_operator o ON o.oid = e.op
   CROSS JOIN LATERAL (VALUES (e.l, o.oprleft), (e.r, o.oprright)) AS v(col, takes)
   CROSS JOIN LATERAL (SELECT COALESCE((SELECT z.oid FROM pg_catalog.pg_type z WHERE z.oid = v.col AND z.typtype <> 'd'),
           (WITH RECURSIVE d(t) AS (SELECT v.col UNION ALL SELECT ty.typbasetype FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype = 'd')
           SELECT d.t FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype <> 'd')) AS src,
          COALESCE((SELECT z.oid FROM pg_catalog.pg_type z WHERE z.oid = v.takes AND z.typtype <> 'd'),
           (WITH RECURSIVE d(t) AS (SELECT v.takes UNION ALL SELECT ty.typbasetype FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype = 'd')
           SELECT d.t FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype <> 'd')) AS dst) w
    JOIN pg_catalog.pg_type st ON st.oid = w.src JOIN pg_catalog.pg_type dt ON dt.oid = w.dst
   CROSS JOIN LATERAL (
     SELECT w.src, w.dst WHERE dt.typtype <> 'p' AND NOT (st.typelem <> 0 AND dt.typelem <> 0)
     UNION ALL
     SELECT w.src, w.dst WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_cast x WHERE x.castsource = w.src AND x.casttarget = w.dst)
     UNION ALL
     SELECT COALESCE((SELECT z.oid FROM pg_catalog.pg_type z WHERE z.oid = st.typelem AND z.typtype <> 'd'),
           (WITH RECURSIVE d(t) AS (SELECT st.typelem UNION ALL SELECT ty.typbasetype FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype = 'd')
           SELECT d.t FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype <> 'd')),
          COALESCE((SELECT z.oid FROM pg_catalog.pg_type z WHERE z.oid = dt.typelem AND z.typtype <> 'd'),
           (WITH RECURSIVE d(t) AS (SELECT dt.typelem UNION ALL SELECT ty.typbasetype FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype = 'd')
           SELECT d.t FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype <> 'd')) WHERE st.typelem <> 0 AND dt.typelem <> 0) b
    LEFT JOIN pg_catalog.pg_cast k ON k.castsource = b.src AND k.casttarget = b.dst
   WHERE c.contype = 'f' AND (c.conrelid = $1::pg_catalog.oid OR c.confrelid = $1::pg_catalog.oid) AND b.src <> b.dst
)"#
    };
}

/// Which parts of the queries below this table and database need (design section 31.10). In most
/// databases the answer is none. Each part adds rows only where the answer is true, so leaving
/// it out changes nothing but the time the query takes.
#[derive(Clone, Copy, Debug)]
pub struct Parts {
    /// The database holds a btree or hash operator class, family or member somebody added.
    added: bool,
    /// A foreign key of the table compares a column with an operator for another type.
    key: bool,
    /// A primary key column is of a domain, or of a type a lookup could cast.
    lookup: bool,
}

impl Parts {
    /// The query with only the parts needed: each stands between `/*+name*/` and `/*-name*/`.
    fn of(self, query: &str) -> String {
        let mut out = query.to_string();
        for (name, needed) in [("added", self.added), ("key", self.key), ("lookup", self.lookup)] {
            let (from, to) = (format!("/*+{name}*/"), format!("/*-{name}*/"));
            while let Some(start) = out.find(&from) {
                let end = start + out[start..].find(&to).expect("each part has its end");
                let part = if needed { out[start + from.len()..end].to_string() } else { String::new() };
                out.replace_range(start..end + to.len(), &part);
            }
        }
        out
    }
}

/// Reads `Parts`. Each answer may be true where the part then finds nothing, never the other way.
/// Every row somebody added to these catalogs has an OID of 16384 or above, and an index on it.
const PARTS_QUERY: &str = "
SELECT EXISTS (
         SELECT 1 FROM (SELECT oc.opcmethod AS method FROM pg_catalog.pg_opclass oc WHERE oc.oid >= '16384'::pg_catalog.oid
                        UNION ALL SELECT fa.opfmethod FROM pg_catalog.pg_opfamily fa WHERE fa.oid >= '16384'::pg_catalog.oid
                        UNION ALL SELECT ao.amopmethod FROM pg_catalog.pg_amop ao WHERE ao.oid >= '16384'::pg_catalog.oid
                        UNION ALL SELECT fa.opfmethod FROM pg_catalog.pg_amproc ap JOIN pg_catalog.pg_opfamily fa ON fa.oid = ap.amprocfamily WHERE ap.oid >= '16384'::pg_catalog.oid) x
           JOIN pg_catalog.pg_am am ON am.oid = x.method JOIN pg_catalog.pg_proc h ON h.oid = am.amhandler
          WHERE h.prosrc IN ('bthandler', 'hashhandler') OR am.amname IN ('btree', 'hash')),
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_constraint c
          CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(c.conkey), pg_catalog.unnest(c.confkey), pg_catalog.unnest(c.conpfeqop), pg_catalog.unnest(c.conppeqop), pg_catalog.unnest(c.conffeqop)) AS u(fk, pk, pf, pp, ff)
           JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.conrelid AND fa.attnum = u.fk
           JOIN pg_catalog.pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = u.pk
          CROSS JOIN LATERAL (VALUES (u.pf, pa.atttypid, fa.atttypid), (u.pp, pa.atttypid, pa.atttypid), (u.ff, fa.atttypid, fa.atttypid)) AS e(op, l, r)
           JOIN pg_catalog.pg_operator o ON o.oid = e.op
          CROSS JOIN LATERAL (VALUES (e.l, o.oprleft), (e.r, o.oprright)) AS v(col, takes)
           JOIN pg_catalog.pg_type dt ON dt.oid = v.takes
          WHERE c.contype = 'f' AND (c.conrelid = $1::pg_catalog.oid OR c.confrelid = $1::pg_catalog.oid) AND v.col <> v.takes AND dt.typtype <> 'p'),
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_index i
           JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::pg_catalog.int2[])
           JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
          WHERE i.indrelid = $1::pg_catalog.oid AND i.indisprimary
            AND (ty.typtype = 'd' OR EXISTS (SELECT 1 FROM pg_catalog.pg_cast k WHERE k.castsource = ty.oid AND k.castcontext = 'i' AND k.castmethod <> 'b'
                                                AND (ty.oid >= '16384'::pg_catalog.oid OR ty.typelem <> 0
                                                     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_operator o WHERE o.oprname = '=' AND o.oprnamespace = 'pg_catalog'::pg_catalog.regnamespace
                                                                       AND o.oprleft = ty.oid AND o.oprright = ty.oid)))))";

/// The table's foreign keys, either way. A cast in a key's checks that somebody made is written
/// after its definition, so that the stored shape holds which cast it was (design section 31.8).
const FOREIGN_KEYS_QUERY: &str = concat!(
    "/*+key*/WITH ",
    key_casts_sql!(),
    r#"
/*-key*/SELECT CASE WHEN con.confrelid = $1::pg_catalog.oid THEN 'incoming' ELSE 'outgoing' END,
       on_.nspname || '.' || oc.relname, con.conname,
       pg_catalog.pg_get_constraintdef(con.oid)/*+key*/ || COALESCE((
         SELECT pg_catalog.string_agg(', with the cast from ' || pg_catalog.format_type(k.src, NULL) || ' to ' || pg_catalog.format_type(k.dst, NULL)
                  || CASE WHEN k.func <> 0 THEN ' by ' || k.func::pg_catalog.regprocedure::pg_catalog.text
                          WHEN k.method = 'b' THEN ' without a function' WHEN k.method = 'i' THEN ' by output and input' ELSE ', which does not exist' END,
                '' ORDER BY k.src, k.dst)
           FROM key_cast k WHERE k.con = con.oid AND (k.src >= '16384'::pg_catalog.oid OR k.dst >= '16384'::pg_catalog.oid OR k.func >= '16384'::pg_catalog.oid)), '')/*-key*/
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN con.confrelid = $1::pg_catalog.oid THEN con.conrelid ELSE con.confrelid END
  JOIN pg_catalog.pg_namespace on_ ON on_.oid = oc.relnamespace
 WHERE con.contype = 'f' AND (con.confrelid = $1::pg_catalog.oid OR con.conrelid = $1::pg_catalog.oid)
 ORDER BY 1, 2, 3"#
);

/// A table of a WITH list, `added`: every member (support function or operator) of a btree or
/// hash operator family that is not built in, or whose family is not (OID 16384 or above), with
/// the two types it is for. The method is known by its handler, so that one made again under
/// another name counts (design section 31.7). Empty in most databases.
macro_rules! added_members_sql {
    () => {
        r#"added(family, family_name, kind, member, l, r) AS (
  SELECT fa.oid, pg_catalog.quote_ident(fn.nspname) || '.' || pg_catalog.quote_ident(fa.opfname), x.kind, x.member, x.l, x.r
    FROM pg_catalog.pg_opfamily fa JOIN pg_catalog.pg_namespace fn ON fn.oid = fa.opfnamespace
    JOIN pg_catalog.pg_am am ON am.oid = fa.opfmethod JOIN pg_catalog.pg_proc h ON h.oid = am.amhandler
    JOIN (SELECT ap.amprocfamily AS family, 'proc' AS kind, ap.amproc::pg_catalog.oid AS member, ap.amproclefttype AS l, ap.amprocrighttype AS r FROM pg_catalog.pg_amproc ap
          UNION ALL
          SELECT ao.amopfamily, 'operator', ao.amopopr, ao.amoplefttype, ao.amoprighttype FROM pg_catalog.pg_amop ao) x ON x.family = fa.oid
   WHERE h.prosrc IN ('bthandler', 'hashhandler') AND (fa.oid >= '16384'::pg_catalog.oid OR x.member >= '16384'::pg_catalog.oid)
)"#
    };
}

/// Each column's effective default (design section 23, A1), resolved as Postgres's
/// build_column_default resolves it: a generated column has none; an identity column
/// takes its identity sequence; else the column's own default; else its type's default
/// (typdefaultbin; a domain over a domain holds a copy of its base domain's). With it,
/// the sequences the default depends on (pg_depend: an identity sequence, or a normal
/// dependency of the pg_attrdef or pg_type row) and the functions its stored tree calls.
/// One query; rows are told apart by their first cell. Its booleans are written 't' and
/// 'f' by hand: a boolean cast to text is 'true' or 'false', not its output text.
const DEFAULTS_QUERY: &str = concat!(
    "
WITH RECURSIVE /*+added*/",
    added_members_sql!(),
    r#",
/*-added*/defs AS (
  SELECT a.attnum, a.attname::pg_catalog.text AS col,
         CASE WHEN a.attgenerated <> '' THEN ''
              WHEN a.attidentity <> '' THEN 'identity'
              WHEN d.oid IS NOT NULL THEN 'column'
              WHEN ty.typdefaultbin IS NOT NULL OR ty.typdefault IS NOT NULL THEN 'domain'
              ELSE '' END AS source,
         CASE WHEN a.attgenerated <> '' OR a.attidentity <> '' THEN ''
              WHEN d.oid IS NOT NULL THEN d.adbin::pg_catalog.text
              ELSE COALESCE(ty.typdefaultbin::pg_catalog.text, '') END AS tree,
         d.oid AS def_oid, ty.oid AS type_oid,
         (a.attgenerated = '' AND a.attidentity = '' AND d.oid IS NULL AND ty.typdefaultbin IS NULL AND ty.typdefault IS NOT NULL) AS text_only,
         -- The row versions of the catalog rows the effective default comes from (design
         -- section 23.17, T9): changed and changed back, a row has another version.
         'attribute ' || a.xmin::pg_catalog.text || COALESCE(' attrdef ' || d.xmin::pg_catalog.text, '') AS versions
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum AND a.attgenerated = ''
   WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
),
own(col, t) AS (
  SELECT a.attname::pg_catalog.text, a.atttypid FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
  UNION
  SELECT o.col, CASE WHEN ty.typtype = 'd' THEN ty.typbasetype ELSE ty.typelem END
    FROM own o JOIN pg_catalog.pg_type ty ON ty.oid = o.t
   WHERE ty.typtype = 'd' OR (ty.typelem <> 0 AND EXISTS (SELECT 1 FROM pg_catalog.pg_type e WHERE e.oid = ty.typelem AND e.typarray = ty.oid))
),
chain(col, t, depth) AS (
  SELECT a.attname::pg_catalog.text, a.atttypid, 0 FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT c.col, ty.typbasetype, c.depth + 1 FROM chain c JOIN pg_catalog.pg_type ty ON ty.oid = c.t
   WHERE ty.typtype = 'd' AND c.depth < 64
),
seqs AS (
  SELECT f.attnum, f.col, f.def_oid, dp.objid AS seq
    FROM defs f JOIN pg_catalog.pg_depend dp
      ON f.source = 'identity' AND dp.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
     AND dp.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dp.refobjid = $1::pg_catalog.oid
     AND dp.refobjsubid = f.attnum AND dp.deptype = 'i'
  UNION
  SELECT f.attnum, f.col, f.def_oid, dp.refobjid
    FROM defs f JOIN pg_catalog.pg_depend dp
      ON f.source = 'column' AND dp.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass AND dp.objid = f.def_oid
     AND dp.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
  UNION
  SELECT f.attnum, f.col, f.def_oid, dp.refobjid
    FROM defs f JOIN pg_catalog.pg_depend dp
      ON f.source = 'domain' AND dp.classid = 'pg_catalog.pg_type'::pg_catalog.regclass AND dp.objid = f.type_oid
     AND dp.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
)/*+added*/,
-- The types each default's tree names, and what each is made of: an array's element, a domain's
-- base, a range's subtype, a row's fields (design section 31.7).
named(t) AS (
  SELECT DISTINCT m.m[2]::pg_catalog.oid
    FROM defs f CROSS JOIN LATERAL pg_catalog.regexp_matches(f.tree, ':([A-Za-z_]*type[A-Za-z_]*) ([0-9]+)', 'g') AS m(m)
   WHERE m.m[1] !~ 'typmod'
),
reach(root, t) AS (
  SELECT n.t, n.t FROM named n
  UNION
  SELECT r.root, p.t FROM reach r JOIN pg_catalog.pg_type ty ON ty.oid = r.t
   CROSS JOIN LATERAL (
     SELECT ty.typelem AS t UNION ALL SELECT ty.typbasetype
     UNION ALL SELECT rg.rngsubtype FROM pg_catalog.pg_range rg WHERE ty.oid IN (rg.rngtypid, rg.rngmultitypid)
     UNION ALL SELECT a.atttypid FROM pg_catalog.pg_attribute a WHERE ty.typrelid <> 0 AND a.attrelid = ty.typrelid AND a.attnum > 0 AND NOT a.attisdropped
   ) p WHERE p.t <> 0
)/*-added*/
SELECT 'column', f.col, f.source, f.tree, CASE WHEN f.text_only THEN 't' ELSE 'f' END,
       f.versions || COALESCE(' types ' || (SELECT pg_catalog.string_agg(ty.oid::pg_catalog.text || ':' || ty.xmin::pg_catalog.text, ',' ORDER BY c.depth)
                                             FROM chain c JOIN pg_catalog.pg_type ty ON ty.oid = c.t WHERE c.col = f.col AND ty.typtype = 'd'), ''),
       NULL, NULL, NULL, NULL
  FROM defs f
UNION ALL
SELECT 'sequence', q.col, c.oid::pg_catalog.text, n.nspname::pg_catalog.text, c.relname::pg_catalog.text,
       COALESCE((SELECT o.deptype::pg_catalog.text FROM pg_catalog.pg_depend o
                  WHERE o.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND o.objid = c.oid
                    AND o.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND o.refobjid = $1::pg_catalog.oid
                    AND o.refobjsubid = q.attnum AND o.deptype IN ('a', 'i') LIMIT 1), ''),
       COALESCE(sq.seqtypid::pg_catalog.text, ''), COALESCE(sq.seqincrement::pg_catalog.text, ''), CASE WHEN sq.seqcycle THEN 't' ELSE 'f' END,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_depend o
         WHERE o.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND o.refobjid = c.oid
           AND o.classid IN ('pg_catalog.pg_attrdef'::pg_catalog.regclass, 'pg_catalog.pg_type'::pg_catalog.regclass)
           AND NOT (o.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass AND o.objid IS NOT DISTINCT FROM q.def_oid))::pg_catalog.text
         || '/' || COALESCE(sq.seqcache::pg_catalog.text, '')
  FROM seqs q
  JOIN pg_catalog.pg_class c ON c.oid = q.seq AND c.relkind = 'S'
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_sequence sq ON sq.seqrelid = c.oid
UNION ALL
SELECT DISTINCT 'type', f.col, ty.oid::pg_catalog.text, pg_catalog.format_type(ty.oid, NULL),
       CASE WHEN ty.oid < 16384 THEN 't' ELSE 'f' END, CASE WHEN ty.typtype = 'p' THEN 't' ELSE 'f' END,
       CASE WHEN EXISTS (SELECT 1 FROM own o WHERE o.col = f.col AND o.t = ty.oid) THEN 't' ELSE 'f' END,
       COALESCE(NULL/*+added*/, (SELECT pg_catalog.min(m.family_name) FROM reach r JOIN added m ON (m.l = r.t OR m.r = r.t
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_type ps WHERE ps.oid IN (m.l, m.r) AND ps.typtype = 'p')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_cast k WHERE k.castsource = r.t AND k.casttarget IN (m.l, m.r) AND k.castmethod = 'b' AND k.castcontext = 'i'))
         WHERE r.root = ty.oid)/*-added*/, ''),
       NULL, NULL
  FROM defs f
 CROSS JOIN LATERAL pg_catalog.regexp_matches(f.tree, ':([A-Za-z_]*type[A-Za-z_]*) ([0-9]+)', 'g') AS m(m)
  JOIN pg_catalog.pg_type ty ON ty.oid = m.m[2]::pg_catalog.oid
 WHERE m.m[1] !~ 'typmod'
UNION ALL
SELECT 'call', f.col, p.oid::pg_catalog.text,
       pg_catalog.quote_ident(pn.nspname) || '.' || pg_catalog.quote_ident(p.proname) || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')',
       pn.nspname::pg_catalog.text, p.proname::pg_catalog.text, p.pronargs::pg_catalog.text, p.provolatile::pg_catalog.text,
       CASE WHEN p.oid < 16384 AND pn.nspname = 'pg_catalog' THEN 't' ELSE 'f' END, NULL
  FROM defs f
 CROSS JOIN LATERAL (
   SELECT m.m[1]::pg_catalog.oid AS fid FROM pg_catalog.regexp_matches(f.tree, ':(?:funcid|opfuncid|hashfuncid|negfuncid) ([0-9]+)', 'g') AS m(m)
   UNION
   SELECT o.oprcode::pg_catalog.oid FROM pg_catalog.regexp_matches(f.tree, ':opno ([0-9]+)', 'g') AS m(m)
     JOIN pg_catalog.pg_operator o ON o.oid = m.m[1]::pg_catalog.oid
 ) x
  JOIN pg_catalog.pg_proc p ON p.oid = x.fid
  JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
ORDER BY 1, 2, 3"#
);

/// Reads every column's effective default into `columns` (DEFAULTS_QUERY).
async fn read_defaults(conn: &mut Conn, table_oid: &str, parts: Parts, columns: &mut [ColumnInfo]) -> Result<(), PgError> {
    let rows = conn.catalog_query(&parts.of(DEFAULTS_QUERY), &[Some(table_oid)]).await?.rows;
    for r in &rows {
        let name = s(&r[1]);
        let Some(column) = columns.iter_mut().find(|c| c.name.as_str() == name) else { continue };
        let d = &mut column.default;
        match s(&r[0]).as_str() {
            "column" => {
                d.source = s(&r[2]);
                d.tree = s(&r[3]);
                d.text_only = t(&r[4]);
                d.versions = s(&r[5]);
            }
            "sequence" => d.sequences.push(SequenceInfo {
                oid: s(&r[2]),
                schema: s(&r[3]),
                name: s(&r[4]),
                owned_by_column: s(&r[5]),
                type_oid: s(&r[6]),
                increment: s(&r[7]),
                cycle: t(&r[8]),
                // "<other defaults>/<cache>"
                other_defaults: s(&r[9]).split('/').next().and_then(|n| n.parse().ok()).unwrap_or(u64::MAX),
                cache: s(&r[9]).split('/').nth(1).unwrap_or_default().to_string(),
            }),
            "type" => d.types.push(TypeInTree { oid: s(&r[2]), name: s(&r[3]), built_in: t(&r[4]), pseudo: t(&r[5]), own: t(&r[6]), class: s(&r[7]) }),
            "call" => d.calls.push(CalledFunction {
                oid: s(&r[2]),
                signature: s(&r[3]),
                schema: s(&r[4]),
                name: s(&r[5]),
                arguments: s(&r[6]).parse().unwrap_or(u32::MAX),
                volatility: s(&r[7]),
                built_in: t(&r[8]),
            }),
            _ => {}
        }
    }
    Ok(())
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
    "
WITH RECURSIVE /*+added*/",
    added_members_sql!(),
    ",
/*-added*//*+key*/",
    key_casts_sql!(),
    r#",
/*-key*//*+lookup*/-- Chopmark finds rows by primary key = a parameter with no type. For a key type that has no
-- equality of its own in pg_catalog (an enum has the one for every enum), Postgres may take the
-- equality of a type the key casts to implicitly, text above all, and run the cast. A varchar has
-- only text's equality, which it takes with no function.
lookup_cast(index, src, dst, func) AS MATERIALIZED (
  SELECT i.indexrelid, k.castsource, k.casttarget, k.castfunc
  FROM pg_catalog.pg_index i
   JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::pg_catalog.int2[])
  CROSS JOIN LATERAL (SELECT COALESCE((SELECT z.oid FROM pg_catalog.pg_type z WHERE z.oid = a.atttypid AND z.typtype <> 'd'),
       (WITH RECURSIVE d(t) AS (SELECT a.atttypid UNION ALL SELECT ty.typbasetype FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype = 'd')
       SELECT d.t FROM d JOIN pg_catalog.pg_type ty ON ty.oid = d.t WHERE ty.typtype <> 'd')) AS t) b
   JOIN pg_catalog.pg_cast k ON k.castsource = b.t AND k.castcontext = 'i' AND k.castmethod <> 'b'
  WHERE i.indrelid = $1::pg_catalog.oid AND i.indisprimary
    AND k.castsource <> 'pg_catalog.varchar'::pg_catalog.regtype AND k.casttarget < '16384'::pg_catalog.oid
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_operator o WHERE o.oprname = '=' AND o.oprnamespace = 'pg_catalog'::pg_catalog.regnamespace
                       AND o.oprleft = b.t AND o.oprright = b.t)
),
/*-lookup*/node(kind, obj, origin, via, depth, events) AS (
  SELECT 'check', c.oid, 'check constraint ' || pg_catalog.quote_ident(c.conname), ''::pg_catalog.text, 0, 28
    FROM pg_catalog.pg_constraint c WHERE c.conrelid = $1::pg_catalog.oid AND c.contype = 'c'
  UNION ALL
  SELECT 'generated', d.oid, 'generated column ' || pg_catalog.quote_ident(a.attname), '', 0, 28
    FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
   WHERE d.adrelid = $1::pg_catalog.oid AND a.attgenerated <> '' AND NOT a.attisdropped
  UNION ALL
  SELECT 'index', i.indexrelid, 'index ' || pg_catalog.quote_ident(ic.relname), '', 0, 28
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = $1::pg_catalog.oid
  UNION ALL
  SELECT 'type', a.atttypid, 'column ' || pg_catalog.quote_ident(a.attname), '', 0, 28
    FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', c.oid, CASE c.contype WHEN 'f' THEN 'foreign key ' ELSE 'exclusion constraint ' END || pg_catalog.quote_ident(c.conname), '', 0, 28
    FROM pg_catalog.pg_constraint c WHERE c.contype IN ('f', 'x') AND (c.conrelid = $1::pg_catalog.oid OR c.confrelid = $1::pg_catalog.oid)
  UNION ALL
  SELECT 'am', c.relam, 'the table''s access method', '', 0, 28
    FROM pg_catalog.pg_class c WHERE c.oid = $1::pg_catalog.oid AND c.relam <> 0
  UNION ALL
  -- Extended statistics: the planner folds the constant parts of their expressions
  -- whenever it plans a query on the table (design section 23.16, S1).
  SELECT 'stats', s.oid, 'statistics ' || pg_catalog.quote_ident(s.stxname), '', 0, 28
    FROM pg_catalog.pg_statistic_ext s WHERE s.stxrelid = $1::pg_catalog.oid
  UNION ALL
  -- The WHEN condition of a trigger that runs on update (design section 20, item 2). What
  -- it calls counts only for the events the trigger fires on (design section 23.15, R6):
  -- 4 INSERT, 8 DELETE, 16 UPDATE; every other place counts for all three (28).
  SELECT 'when', tg.oid, 'the condition of trigger ' || pg_catalog.quote_ident(tg.tgname), '', 0, tg.tgtype::pg_catalog.int4 & 28
    FROM pg_catalog.pg_trigger tg
   WHERE tg.tgrelid = $1::pg_catalog.oid AND NOT tg.tgisinternal AND tg.tgqual IS NOT NULL AND (tg.tgtype::pg_catalog.int4 & 16) <> 0
  UNION ALL
  SELECT e.kind, e.obj, n.origin, (CASE WHEN e.step = '' THEN n.via WHEN n.via = '' THEN e.step ELSE n.via || ', ' || e.step END) COLLATE pg_catalog."default", n.depth + 1, n.events
    FROM node n
   CROSS JOIN LATERAL (
     SELECT CASE d.refclassid WHEN 'pg_catalog.pg_proc'::pg_catalog.regclass THEN 'call'
                              WHEN 'pg_catalog.pg_operator'::pg_catalog.regclass THEN 'call operator'
                              WHEN 'pg_catalog.pg_opfamily'::pg_catalog.regclass THEN 'opfamily' ELSE 'etype' END AS kind,
            d.refobjid AS obj, CASE WHEN d.refclassid = 'pg_catalog.pg_opfamily'::pg_catalog.regclass THEN (SELECT 'operator family ' || pg_catalog.quote_ident(fn.nspname) || '.' || pg_catalog.quote_ident(fa.opfname)
              FROM pg_catalog.pg_opfamily fa JOIN pg_catalog.pg_namespace fn ON fn.oid = fa.opfnamespace WHERE fa.oid = d.refobjid) ELSE '' END AS step
       FROM pg_catalog.pg_depend d
      WHERE n.kind IN ('check', 'generated', 'index', 'when', 'stats') AND d.deptype = 'n' AND d.objid = n.obj
        AND d.classid = CASE n.kind WHEN 'check' THEN 'pg_catalog.pg_constraint'::pg_catalog.regclass
                                    WHEN 'generated' THEN 'pg_catalog.pg_attrdef'::pg_catalog.regclass
                                    WHEN 'when' THEN 'pg_catalog.pg_trigger'::pg_catalog.regclass
                                    WHEN 'stats' THEN 'pg_catalog.pg_statistic_ext'::pg_catalog.regclass
                                    ELSE 'pg_catalog.pg_class'::pg_catalog.regclass END
        AND d.refclassid IN ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass, 'pg_catalog.pg_type'::pg_catalog.regclass, 'pg_catalog.pg_opfamily'::pg_catalog.regclass)
        -- A trigger also depends on its own function, which is not part of its condition.
        AND NOT (n.kind = 'when' AND d.refobjid = (SELECT tg.tgfoid FROM pg_catalog.pg_trigger tg WHERE tg.oid = n.obj))
     UNION ALL
     -- Postgres 14 records what a generated column's expression uses on the column itself
     -- (pg_class, with the column's number), as automatic dependencies, not on its pg_attrdef
     -- row (ruling P3-A2). A column's own type is a normal dependency, and is not taken here.
     SELECT CASE d.refclassid WHEN 'pg_catalog.pg_proc'::pg_catalog.regclass THEN 'call'
                              WHEN 'pg_catalog.pg_operator'::pg_catalog.regclass THEN 'call operator'
                              WHEN 'pg_catalog.pg_opfamily'::pg_catalog.regclass THEN 'opfamily' ELSE 'etype' END,
            d.refobjid, CASE WHEN d.refclassid = 'pg_catalog.pg_opfamily'::pg_catalog.regclass THEN (SELECT 'operator family ' || pg_catalog.quote_ident(fn.nspname) || '.' || pg_catalog.quote_ident(fa.opfname)
              FROM pg_catalog.pg_opfamily fa JOIN pg_catalog.pg_namespace fn ON fn.oid = fa.opfnamespace WHERE fa.oid = d.refobjid) ELSE '' END
       FROM pg_catalog.pg_attrdef ad
       JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = ad.adrelid AND d.objsubid = ad.adnum
      WHERE n.kind = 'generated' AND ad.oid = n.obj AND d.deptype = 'a'
        AND d.refclassid IN ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass, 'pg_catalog.pg_type'::pg_catalog.regclass, 'pg_catalog.pg_opfamily'::pg_catalog.regclass)
     UNION ALL
     -- Every type a stored expression names that is not built in, wherever it appears (a
     -- column's type in an index or statistics expression, a built-in function's result):
     -- pg_depend records only some of them (design section 23.17, T2).
     -- A type that is built in counts only where a class or family member was added that can serve one (below).
     SELECT DISTINCT 'etype', m.m[2]::pg_catalog.oid, ''
       FROM pg_catalog.regexp_matches(
              CASE n.kind WHEN 'check' THEN (SELECT c.conbin::pg_catalog.text FROM pg_catalog.pg_constraint c WHERE c.oid = n.obj)
                          WHEN 'generated' THEN (SELECT d.adbin::pg_catalog.text FROM pg_catalog.pg_attrdef d WHERE d.oid = n.obj)
                          WHEN 'when' THEN (SELECT tg.tgqual::pg_catalog.text FROM pg_catalog.pg_trigger tg WHERE tg.oid = n.obj)
                          WHEN 'stats' THEN (SELECT st.stxexprs::pg_catalog.text FROM pg_catalog.pg_statistic_ext st WHERE st.oid = n.obj)
                          WHEN 'index' THEN (SELECT COALESCE(i.indexprs::pg_catalog.text, '') || ' ' || COALESCE(i.indpred::pg_catalog.text, '') FROM pg_catalog.pg_index i WHERE i.indexrelid = n.obj)
                          WHEN 'partkey' THEN (SELECT pt.partexprs::pg_catalog.text FROM pg_catalog.pg_partitioned_table pt WHERE pt.partrelid = n.obj)
                          ELSE NULL END,
              ':([A-Za-z_]*type[A-Za-z_]*) ([0-9]+)', 'g') AS m(m)
      WHERE n.kind IN ('check', 'generated', 'index', 'when', 'stats', 'partkey') AND m.m[1] !~ 'typmod' AND m.m[2]::pg_catalog.oid <> 0
        AND (m.m[2]::pg_catalog.oid >= '16384'::pg_catalog.oid
             /*+added*/OR EXISTS (SELECT 1 FROM added m WHERE m.l < '16384'::pg_catalog.oid OR m.r < '16384'::pg_catalog.oid
                           OR EXISTS (SELECT 1 FROM pg_catalog.pg_cast k WHERE k.castsource < '16384'::pg_catalog.oid AND k.casttarget IN (m.l, m.r)
                                         AND k.castmethod = 'b' AND k.castcontext = 'i'))
                AND NOT EXISTS (
                  -- A stored generated column that only calls functions and operators of fixed,
                  -- plain types: running it looks no class up, and nothing plans with it.
                  SELECT 1 FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                   WHERE n.kind = 'generated' AND d.oid = n.obj AND a.attgenerated = 's'
                     AND d.adbin::pg_catalog.text !~ '[{](?!(VAR|CONST|FUNCEXPR|OPEXPR|RELABELTYPE) :)'
                     AND NOT EXISTS (SELECT 1 FROM pg_catalog.regexp_matches(d.adbin::pg_catalog.text, ':([A-Za-z_]*type[A-Za-z_]*) ([0-9]+)', 'g') AS u(u)
                                       JOIN pg_catalog.pg_type ty ON ty.oid = u.u[2]::pg_catalog.oid
                                      WHERE u.u[1] !~ 'typmod' AND (ty.oid >= '16384'::pg_catalog.oid OR ty.typtype <> 'b' OR ty.typelem <> 0))
                     AND NOT EXISTS (SELECT 1 FROM pg_catalog.regexp_matches(d.adbin::pg_catalog.text, 'funcid ([0-9]+)', 'g') AS u(u)
                                       JOIN pg_catalog.pg_proc p ON p.oid = u.u[1]::pg_catalog.oid
                                       JOIN pg_catalog.pg_type ty ON ty.oid = ANY (p.proargtypes)
                                      WHERE ty.typtype = 'p'))/*-added*/)
     UNION ALL
     -- Postgres's type cache finds a type's equality, ordering and hashing in its default
     -- operator classes: a built-in function over a value of the type, an ORDER BY, or a
     -- comparison of arrays or rows of it runs them (design section 23.17, T1).
     SELECT 'opclass', oc.oid, 'default operator class ' || pg_catalog.quote_ident(ocn.nspname) || '.' || pg_catalog.quote_ident(oc.opcname)
       FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = oc.opcnamespace
      WHERE n.kind IN ('type', 'etype') AND n.obj >= '16384'::pg_catalog.oid AND oc.opcintype = n.obj AND oc.opcdefault
     /*+added*/UNION ALL
     -- A built-in type can ship without a default class (json does), and a superuser can add
     -- one. The type cache takes a btree or hash class for the type itself, or for a type a
     -- value of it is taken as without a conversion: the target of an implicit binary cast, or a
     -- pseudo-type ("any", anyelement, anynonarray, anycompatible and the like). Only such a class that is not built in is
     -- followed: Postgres's own run nothing else.
     SELECT 'opclass', oc.oid, 'default operator class ' || pg_catalog.quote_ident(ocn.nspname) || '.' || pg_catalog.quote_ident(oc.opcname)
       FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = oc.opcnamespace JOIN pg_catalog.pg_am am ON am.oid = oc.opcmethod
      WHERE n.kind IN ('type', 'etype') AND oc.opcdefault AND oc.oid >= '16384'::pg_catalog.oid AND am.amname IN ('btree', 'hash')
        AND ((oc.opcintype = n.obj AND n.obj < '16384'::pg_catalog.oid)
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_type ps WHERE ps.oid = oc.opcintype AND ps.typtype = 'p')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_cast k WHERE k.castsource = n.obj AND k.casttarget = oc.opcintype AND k.castmethod = 'b' AND k.castcontext = 'i'))
     UNION ALL
     -- An expression can use a class that is not a default one (design section 31.7): a row
     -- comparison takes its functions from the family that holds its operators, and a long IN
     -- from any hash family that holds the equality. So for each type an expression reaches,
     -- every added btree or hash member that can serve it is followed. A default class of the
     -- type is followed above, with all of its family.
     SELECT m.kind, m.member, 'operator family ' || m.family_name
       FROM added m
      WHERE n.kind = 'etype' AND (m.l = n.obj OR m.r = n.obj
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_type ps WHERE ps.oid IN (m.l, m.r) AND ps.typtype = 'p')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_cast k WHERE k.castsource = n.obj AND k.casttarget IN (m.l, m.r) AND k.castmethod = 'b' AND k.castcontext = 'i'))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass oc WHERE oc.opcfamily = m.family AND oc.opcdefault AND oc.opcintype = n.obj
                           AND (n.obj >= '16384'::pg_catalog.oid OR oc.oid >= '16384'::pg_catalog.oid))
     /*-added*/UNION ALL
     SELECT 'opclass', oc.oid, 'operator class ' || pg_catalog.quote_ident(ocn.nspname) || '.' || pg_catalog.quote_ident(oc.opcname)
       FROM pg_catalog.pg_index i CROSS JOIN LATERAL pg_catalog.unnest(i.indclass::pg_catalog.oid[]) AS u(opc)
       JOIN pg_catalog.pg_opclass oc ON oc.oid = u.opc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = oc.opcnamespace
      WHERE n.kind = 'index' AND i.indexrelid = n.obj
     UNION ALL
     SELECT 'am', ic.relam, 'access method ' || pg_catalog.quote_ident(am.amname)
       FROM pg_catalog.pg_class ic JOIN pg_catalog.pg_am am ON am.oid = ic.relam WHERE n.kind = 'index' AND ic.oid = n.obj
     UNION ALL
     SELECT 'proc', ap.amproc::pg_catalog.oid, '' FROM pg_catalog.pg_amproc ap WHERE n.kind = 'opfamily' AND ap.amprocfamily = n.obj
     UNION ALL
     SELECT 'operator', ao.amopopr, '' FROM pg_catalog.pg_amop ao WHERE n.kind = 'opfamily' AND ao.amopfamily = n.obj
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
     -- The planner calls an operator's selectivity estimators when it plans a clause that
     -- uses it (design section 23.16, S1).
     SELECT 'proc', f.f, 'the estimators of operator ' || pg_catalog.quote_ident(onsp.nspname) || '.' || o.oprname
       FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace onsp ON onsp.oid = o.oprnamespace
      CROSS JOIN LATERAL (VALUES (o.oprrest::pg_catalog.oid), (o.oprjoin::pg_catalog.oid)) AS f(f)
      WHERE n.kind IN ('operator', 'call operator') AND o.oid = n.obj AND f.f <> 0
     UNION ALL
     SELECT 'proc', f.f, '' FROM pg_catalog.pg_type t CROSS JOIN LATERAL (VALUES (t.typinput::pg_catalog.oid), (t.typoutput::pg_catalog.oid)@subscript) AS f(f)
      WHERE n.kind IN ('type', 'etype') AND t.oid = n.obj AND f.f <> 0
     UNION ALL
     SELECT 'check', c.oid, 'domain ' || pg_catalog.format_type(t.oid, NULL) || ', check constraint ' || pg_catalog.quote_ident(c.conname)
       FROM pg_catalog.pg_type t JOIN pg_catalog.pg_constraint c ON c.contypid = t.oid AND c.contype = 'c'
      WHERE n.kind IN ('type', 'etype') AND t.oid = n.obj AND t.typtype = 'd'
     UNION ALL
     SELECT n.kind, t.typbasetype, '' FROM pg_catalog.pg_type t WHERE n.kind IN ('type', 'etype') AND t.oid = n.obj AND t.typtype = 'd'
     UNION ALL
     SELECT n.kind, t.typelem, '' FROM pg_catalog.pg_type t WHERE n.kind IN ('type', 'etype') AND t.oid = n.obj AND t.typelem <> 0
     UNION ALL
     -- The fields of every row type, a table's or a view's too: a cast to it runs record
     -- input, and so the input and checks of each field's type (design section 22.11).
     SELECT n.kind, a.atttypid, '' FROM pg_catalog.pg_type t
       JOIN pg_catalog.pg_attribute a ON a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.kind IN ('type', 'etype') AND t.oid = n.obj AND t.typrelid <> 0
     UNION ALL
     SELECT n.kind, r.rngsubtype, '' FROM pg_catalog.pg_range r WHERE n.kind IN ('type', 'etype') AND r.rngtypid = n.obj
     UNION ALL
     -- A multirange type runs its range type's functions.
     SELECT n.kind, r.rngtypid, '' FROM pg_catalog.pg_range r WHERE n.kind IN ('type', 'etype') AND r.rngmultitypid = n.obj
     UNION ALL
     -- What a function an expression calls returns: a range constructor's range type runs
     -- its canonical function (design section 19).
     SELECT 'etype', p.prorettype, '' FROM pg_catalog.pg_proc p WHERE n.kind = 'call' AND p.oid = n.obj
     UNION ALL
     -- The types of an index's own columns, which an expression index computes: a GiST
     -- index on a range runs the range type's subtype_diff function (design section 19).
     SELECT 'type', a.atttypid, '' FROM pg_catalog.pg_attribute a WHERE n.kind = 'index' AND a.attrelid = n.obj AND a.attnum > 0
     UNION ALL
     SELECT 'proc', f.f, '' FROM pg_catalog.pg_range r CROSS JOIN LATERAL (VALUES (r.rngcanonical::pg_catalog.oid), (r.rngsubdiff::pg_catalog.oid)) AS f(f)
      WHERE n.kind IN ('type', 'etype') AND r.rngtypid = n.obj AND f.f <> 0
     UNION ALL
     -- A range compares its bounds with its subtype's operator class (design section 22.11).
     SELECT 'opclass', oc.oid, 'operator class ' || pg_catalog.quote_ident(ocn.nspname) || '.' || pg_catalog.quote_ident(oc.opcname)
       FROM pg_catalog.pg_range r JOIN pg_catalog.pg_opclass oc ON oc.oid = r.rngsubopc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = oc.opcnamespace
      WHERE n.kind IN ('type', 'etype') AND r.rngtypid = n.obj
     UNION ALL
     SELECT 'operator', op.o, '' FROM pg_catalog.pg_constraint c
      CROSS JOIN LATERAL pg_catalog.unnest(COALESCE(c.conpfeqop, '{}') || COALESCE(c.conppeqop, '{}') || COALESCE(c.conffeqop, '{}') || COALESCE(c.conexclop, '{}')) AS op(o)
      WHERE n.kind = 'constraint' AND c.oid = n.obj
     UNION ALL
     SELECT 'index', c.conindid, 'index ' || pg_catalog.quote_ident(ic.relname) FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class ic ON ic.oid = c.conindid
      WHERE n.kind = 'constraint' AND c.oid = n.obj
     /*+key*/UNION ALL
     -- A foreign key between columns of two types converts one in its checks, with the cast's
     -- function, or with the types' output and input functions (design section 31.8).
     SELECT CASE WHEN f.f <> 0 THEN 'cast function' ELSE 'type' END, CASE WHEN f.f <> 0 THEN f.f ELSE ty.t END,
            'cast from ' || pg_catalog.format_type(k.src, NULL) || ' to ' || pg_catalog.format_type(k.dst, NULL)
       FROM key_cast k CROSS JOIN LATERAL (VALUES (k.func)) AS f(f) CROSS JOIN LATERAL (VALUES (k.src), (k.dst)) AS ty(t)
      WHERE n.kind = 'constraint' AND k.con = n.obj AND k.method <> 'b'
     /*-key*//*+lookup*/UNION ALL
     -- The cast a lookup by primary key could make (lookup_cast, above).
     SELECT CASE WHEN k.func <> 0 THEN 'cast function' ELSE 'type' END, CASE WHEN k.func <> 0 THEN k.func ELSE ty.t END,
            'cast from ' || pg_catalog.format_type(k.src, NULL) || ' to ' || pg_catalog.format_type(k.dst, NULL)
       FROM lookup_cast k CROSS JOIN LATERAL (VALUES (k.src), (k.dst)) AS ty(t)
      WHERE n.kind = 'index' AND n.depth = 0 AND k.index = n.obj
     /*-lookup*/UNION ALL
     -- A foreign key's checks query the other table, through any of its indexes.
     SELECT 'index', i.indexrelid, 'index ' || pg_catalog.quote_ident(ic.relname) || ' of ' || pg_catalog.quote_ident(onsp.nspname) || '.' || pg_catalog.quote_ident(oc.relname)
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN c.conrelid = $1::pg_catalog.oid THEN c.confrelid ELSE c.conrelid END
       JOIN pg_catalog.pg_namespace onsp ON onsp.oid = oc.relnamespace
       JOIN pg_catalog.pg_index i ON i.indrelid = oc.oid
       JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
      WHERE n.kind = 'constraint' AND c.oid = n.obj AND c.contype = 'f' AND i.indexrelid <> c.conindid
     UNION ALL
     -- The other table's statistics, which the planner folds when it plans the key's check
     -- (design section 23.16, S1), and, when it is partitioned, its partition key: its
     -- expressions and the operator classes that compare its values. A partition is
     -- reached through the copy of the key Postgres records for it.
     SELECT 'stats', st.oid, 'statistics ' || pg_catalog.quote_ident(st.stxname) || ' of ' || pg_catalog.quote_ident(onsp.nspname) || '.' || pg_catalog.quote_ident(oc.relname)
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN c.conrelid = $1::pg_catalog.oid THEN c.confrelid ELSE c.conrelid END
       JOIN pg_catalog.pg_namespace onsp ON onsp.oid = oc.relnamespace
       JOIN pg_catalog.pg_statistic_ext st ON st.stxrelid = oc.oid
      WHERE n.kind = 'constraint' AND c.oid = n.obj AND c.contype = 'f'
     UNION ALL
     SELECT 'partkey', pt.partrelid, 'the partition key of ' || pg_catalog.quote_ident(onsp.nspname) || '.' || pg_catalog.quote_ident(oc.relname)
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class oc ON oc.oid = CASE WHEN c.conrelid = $1::pg_catalog.oid THEN c.confrelid ELSE c.conrelid END
       JOIN pg_catalog.pg_namespace onsp ON onsp.oid = oc.relnamespace
       JOIN pg_catalog.pg_partitioned_table pt ON pt.partrelid = oc.oid
      WHERE n.kind = 'constraint' AND c.oid = n.obj AND c.contype = 'f'
     UNION ALL
     SELECT 'opclass', ocl.oid, 'operator class ' || pg_catalog.quote_ident(ocn.nspname) || '.' || pg_catalog.quote_ident(ocl.opcname)
       FROM pg_catalog.pg_partitioned_table pt CROSS JOIN LATERAL pg_catalog.unnest(pt.partclass::pg_catalog.oid[]) AS u(opc)
       JOIN pg_catalog.pg_opclass ocl ON ocl.oid = u.opc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = ocl.opcnamespace
      WHERE n.kind = 'partkey' AND pt.partrelid = n.obj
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
tree(origin, via, body, events) AS (
  SELECT n.origin, n.via, c.conbin::pg_catalog.text, n.events FROM node n JOIN pg_catalog.pg_constraint c ON c.oid = n.obj WHERE n.kind = 'check' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, d.adbin::pg_catalog.text, n.events FROM node n JOIN pg_catalog.pg_attrdef d ON d.oid = n.obj WHERE n.kind = 'generated' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, COALESCE(i.indexprs::pg_catalog.text, '') || ' ' || COALESCE(i.indpred::pg_catalog.text, ''), n.events
    FROM node n JOIN pg_catalog.pg_index i ON i.indexrelid = n.obj WHERE n.kind = 'index' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, tg.tgqual::pg_catalog.text, n.events FROM node n JOIN pg_catalog.pg_trigger tg ON tg.oid = n.obj WHERE n.kind = 'when' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, COALESCE(st.stxexprs::pg_catalog.text, ''), n.events FROM node n JOIN pg_catalog.pg_statistic_ext st ON st.oid = n.obj WHERE n.kind = 'stats' AND n.depth < 13
  UNION ALL
  SELECT n.origin, n.via, COALESCE(pt.partexprs::pg_catalog.text, ''), n.events FROM node n JOIN pg_catalog.pg_partitioned_table pt ON pt.partrelid = n.obj WHERE n.kind = 'partkey' AND n.depth < 13
),
-- A key's cast calls its function, as an expression would. A function that takes a pseudo-type
-- (quote_literal, to_jsonb) can find another cast of the value's type when it runs, one made
-- after the review too, so none is accepted there (design section 31.9).
found(origin, via, proc, called, events, any_type) AS (
  SELECT n.origin, n.via, n.obj, n.kind IN ('call', 'cast function'), n.events,
         n.kind = 'cast function' AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc cp JOIN pg_catalog.pg_type ty ON ty.oid = ANY (cp.proargtypes)
                                               WHERE cp.oid = n.obj AND ty.typtype = 'p')
    FROM node n WHERE n.kind IN ('call', 'proc', 'cast function') AND n.depth < 13
  UNION ALL
  SELECT t.origin, t.via, m.m[1]::pg_catalog.oid, true, t.events, false
    FROM tree t CROSS JOIN LATERAL pg_catalog.regexp_matches(t.body, ':(?:funcid|opfuncid|hashfuncid|negfuncid) ([0-9]+)', 'g') AS m(m)
),
-- The types a STABLE built-in function called directly may take and return (design
-- section 22.3): values that cannot name a table, a type or other code.
plain(types) AS (
  SELECT '{pg_catalog.bool, pg_catalog.int2, pg_catalog.int4, pg_catalog.int8, pg_catalog.numeric,
           pg_catalog.float4, pg_catalog.float8, pg_catalog.date, pg_catalog.time, pg_catalog.timetz,
           pg_catalog.timestamp, pg_catalog.timestamptz, pg_catalog.interval}'::pg_catalog.regtype[]::pg_catalog.oid[]
)
SELECT origin, via, function, not_built_in, digest, extension, counts, volatility, events FROM (
  SELECT DISTINCT ON (f.origin, p.oid) f.origin, f.via, f.events,
         pg_catalog.quote_ident(pn.nspname) || '.' || pg_catalog.quote_ident(p.proname) || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS function,
         NOT k.built_in AS not_built_in,
         "#,
    function_digest_sql!(),
    r#" AS digest,
         COALESCE(a.extension, '') AS extension,
         j.counts,
         CASE WHEN j.counts AND k.built_in THEN CASE WHEN f.any_type THEN 'c' ELSE p.provolatile::pg_catalog.text END ELSE '' END AS volatility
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
   -- Counted: not built in; or built in, called directly, and neither IMMUTABLE nor STABLE
   -- with only plain types for its result and every argument (design section 22.3).
   CROSS JOIN LATERAL (
     SELECT NOT k.built_in
            -- Immutable, but it runs the hash functions of the partition key of the table it is
            -- given, which a value can name when it runs (design section 31.5).
            OR (p.proname = 'satisfies_hash_partition' AND pn.nspname = 'pg_catalog')
            OR f.any_type
            OR (f.called AND NOT (p.provolatile = 'i'
                                  OR (p.provolatile = 's'
                                      AND p.prorettype = ANY (pl.types)
                                      AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(COALESCE(p.proallargtypes, p.proargtypes::pg_catalog.oid[])) AS arg(t)
                                                       WHERE arg.t <> ALL (pl.types))))) AS counts
       FROM plain pl
   ) j
   WHERE j.counts OR a.extension IS NOT NULL
   ORDER BY f.origin, p.oid, j.counts DESC, pg_catalog.length(f.via), f.via
) found_code
UNION ALL
-- A SQL/JSON expression (JSON_OBJECT, JSON_VALUE, ...; Postgres 16 and later). It finds
-- a cast to json, or a RETURNING domain's checks, when it runs, and neither pg_depend nor the
-- tree's function fields name them, so none is followed. Every such node's name begins with
-- JSON (primnodes.h of 16, 17 and 18). Text a user chose cannot look like one: Postgres
-- escapes a brace and a space in it. One node is let through: the predicate IS JSON, which only
-- parses the value of its argument (design section 31.6). What is inside the argument is in the
-- same text, and is found there as anywhere.
SELECT t.origin, pg_catalog.min(t.via), 'a SQL/JSON expression', false, '', '', true, 'j', pg_catalog.max(t.events)
  FROM tree t WHERE t.body ~ '[{]JSON(?!ISPREDICATE :)[A-Z]+ :' GROUP BY t.origin
UNION ALL
-- Where the search stopped at its limit: one row per origin, with no function.
SELECT n.origin, pg_catalog.min(n.via), '', false, '', '', true, '', pg_catalog.max(n.events) FROM node n WHERE n.depth = 13 GROUP BY n.origin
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

pub use crate::model::NOT_IN_THIS_RELEASE;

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

/// The search for code for a server of this major version: from Postgres 14 on, a
/// type's subscripting handler is followed too (design section 22.11).
pub fn code_query(major: u32) -> String {
    CODE_QUERY.replace("@subscript", if major >= 14 { ", (t.typsubscript::pg_catalog.oid)" } else { "" })
}

/// The steps the search for code follows (CODE_QUERY).
pub const CODE_SEARCH_STEPS: u32 = 12;

/// Why a table whose search for code stopped at its limit is unsupported.
pub fn code_search_stopped_reason(origin: &str) -> String {
    code_search_stopped_reason_for(origin, "updated")
}

/// The same, for the action whose verb is given ("updated", "inserted", "deleted").
pub fn code_search_stopped_reason_for(origin: &str, verb: &str) -> String {
    format!("the search for code that runs when a row is {verb} stopped at its limit of {CODE_SEARCH_STEPS} steps, from {origin}; what runs beyond that is not known")
}

/// The sentence for code that runs unseen, with the end that says what follows from it,
/// for the action whose verb is given ("updated", "inserted", "deleted").
pub fn unseen_code_reason_for(code: &ShapeCode, verb: &str) -> String {
    format!("{}; what it does when a row is {verb} is not seen in the preview, so changing this table is {NOT_IN_THIS_RELEASE}", code.sentence())
}

/// Decides whether Chopmark can change the table exactly, with every reason if not.
/// Nothing overrides a reason (design section 21.1): the same rules hold at init,
/// at serve start, at propose, in the preview and at apply. `chosen` are the tables
/// given to Chopmark, as (schema, name): a column in a foreign key whose other end is
/// not one of them is locked (design section 22.5).
pub fn compatibility(info: Option<&TableInfo>, chosen: &[(String, String)]) -> Compatibility {
    let mut out = Compatibility {
        supported: false,
        reasons: Vec::new(),
        locked_columns: Vec::new(),
        insert: ActionSupport::default(),
        delete: ActionSupport::default(),
        null_columns: Vec::new(),
    };
    let Some(info) = info else {
        out.reasons.push("the table was not found".into());
        out.insert.reasons = out.reasons.clone();
        out.delete.reasons = out.reasons.clone();
        return out;
    };
    // Reasons that stop every action come first, then the triggers of each action, then
    // the rest of the reasons that stop every action, in release 0.2's order.
    let mut before: Vec<String> = Vec::new();
    if info.relkind != "r" {
        before.push(format!("it is {}", relkind_name(&info.relkind)));
    }
    if info.is_partition {
        before.push("it is a partition of another table".into());
    }
    if info.persistence == "t" {
        before.push("it is a temporary table".into());
    }
    // An unlogged table is emptied by Postgres after a crash, so a change reported
    // applied can vanish (design sections 19 and 21.1).
    if info.persistence == "u" {
        before.push(format!(
            "it is unlogged: Postgres empties an unlogged table after a crash, so a change Chopmark reported applied can vanish; changing an unlogged table is {NOT_IN_THIS_RELEASE}"
        ));
    }
    if info.primary_key.is_empty() {
        before.push("it has no primary key".into());
    }
    if info.row_security || info.force_row_security {
        before.push("row-level security is enabled on it".into());
    }
    if !info.rules.is_empty() {
        before.push(format!("it has rules ({}), which can rewrite an update into other statements", info.rules.join(", ")));
    }
    for column in &info.columns {
        if !column.support.supported {
            before.push(format!("column \"{}\": {}", column.name, column.support.reason.clone().unwrap_or_default()));
        }
    }
    // Reasons after the triggers, for the actions whose events they concern (bit: 4
    // INSERT, 8 DELETE, 16 UPDATE). What a trigger's condition calls counts only for the
    // trigger's events (design section 23.15, R6).
    let after = |bit: u32| -> Vec<String> {
        // Each action's own verb (design section 23.16, S8).
        let verb = match bit {
            4 => "inserted",
            8 => "deleted",
            _ => "updated",
        };
        let mut out = Vec::new();
        let applies = |events: Option<&u32>| events.copied().unwrap_or(ALL_EVENTS) & bit != 0;
        // The search for code stopped short, so what runs beyond that is not known
        // (design section 20, item 5).
        for (i, origin) in info.code_search_stopped.iter().enumerate() {
            if applies(info.code_search_stopped_events.get(i)) {
                out.push(code_search_stopped_reason_for(origin, verb));
            }
        }
        // A partition key of a table at the other end of a key, over a type that is not
        // built in (design section 23.17, T2): every action.
        out.extend(info.partition_key_types.iter().cloned());
        // Code other than triggers that runs when a row is written (design section 18, finding 1).
        for (i, code) in info.code.iter().enumerate() {
            if applies(info.code_events.get(i)) {
                out.push(unseen_code_reason_for(code, verb));
            }
        }
        // No inheritance parent and no inheritance child (design section 21.1). Reading a
        // tree is checked apart, with what the roles can reach (privileges.rs, finding 3).
        if !info.relatives.is_empty() {
            out.push(format!(
                "it is part of an inheritance tree ({}); changing a table with an inheritance parent or child is {NOT_IN_THIS_RELEASE}",
                info.relatives.join(", ")
            ));
        }
        out
    };
    // Any trigger that can fire on the action: row, statement or constraint, enabled or
    // not (a disabled one can be enabled at any time). The triggers Postgres makes for
    // foreign keys are internal and not read (read_table). Design sections 21.1 and 23 (D2).
    let triggers = |event: &str, fires: &dyn Fn(&TriggerInfo) -> bool| -> Vec<String> {
        info.triggers.iter().filter(|t| fires(t)).map(|trigger| trigger_sentence(&trigger.name, event, trigger_kind(trigger))).collect()
    };
    let with = |middle: Vec<String>, bit: u32| -> Vec<String> { before.iter().cloned().chain(middle).chain(after(bit)).collect() };
    out.reasons = with(triggers("update", &|t: &TriggerInfo| t.on_update), 16);
    out.insert.reasons = with(triggers("insert", &|t: &TriggerInfo| t.on_insert), 4);
    out.delete.reasons = with(triggers("delete", &|t: &TriggerInfo| t.on_delete), 8);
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
    // A foreign key's check runs as the other table's owner, so whether it passes tells
    // the agent about rows of that table. A column in a key whose other end is a table
    // the agent was not given, or a chosen table with row-level security enabled (the
    // check ignores it: design section 23, A6), is locked, either way and whatever the
    // key's action (design section 22.5). The same table, or a chosen one, changes nothing.
    for key in &info.key_reach {
        if key.reaches_only_readable(info.schema.as_str(), info.name.as_str(), chosen) {
            continue;
        }
        let way = if key.incoming { "which points at it from" } else { "which points to" };
        for column in &key.columns {
            if out.locked(column).is_some() {
                continue;
            }
            out.locked_columns.push((
                column.clone(),
                format!(
                    "part of the foreign key \"{}\", {way} {}, {}",
                    key.constraint,
                    table_label(&key.other_schema, &key.other_name),
                    key.out_of_reach()
                ),
            ));
        }
    }
    // A generated column is recomputed from the columns it reads, so changing one of them
    // changes it: a locked generated column locks every column it reads, with its own
    // reason (design section 22.11). Postgres forbids a generated column to read another,
    // so one pass is enough.
    for (generated, source) in &info.generated_from {
        let Some(why) = out.locked(generated).map(str::to_string) else { continue };
        if out.locked(source).is_none() {
            out.locked_columns.push((source.clone(), format!("read by the generated column \"{generated}\", which is {why}")));
        }
    }
    // Inserts (design section 23, A4): a key of this table whose other end the agent
    // cannot read whole runs its check only when every column of the key is null, so each
    // must be proven null. A generated or identity column in such a key cannot be.
    for key in info.key_reach.iter().filter(|k| !k.incoming) {
        if key.reaches_only_readable(info.schema.as_str(), info.name.as_str(), chosen) {
            continue;
        }
        let other = table_label(&key.other_schema, &key.other_name);
        for column in &key.columns {
            let Some(c) = info.columns.iter().find(|c| c.name.as_str() == column) else { continue };
            let fed = crate::defaults::judge(c).agent_may_give.is_err();
            if c.generated || !c.identity.is_empty() || fed {
                // A column fed by a sequence cannot be given (null included) and takes a
                // number when left out (design section 23.15, R7).
                out.insert.reasons.push(format!(
                    "column \"{column}\" is {} and part of the foreign key \"{}\", which points to {other}, {}; an inserted row would always run that check, so inserting into this table is {NOT_IN_THIS_RELEASE}",
                    if c.generated {
                        "generated"
                    } else if !c.identity.is_empty() {
                        "an identity column"
                    } else {
                        "fed by a sequence"
                    },
                    key.constraint,
                    key.out_of_reach()
                ));
            } else if out.must_be_null(column).is_none() {
                out.null_columns.push((
                    column.clone(),
                    format!("part of the foreign key \"{}\", which points to {other}, {}; the check does not run when the key's columns are null", key.constraint, key.out_of_reach()),
                ));
            }
        }
    }
    // Deletes (design section 23, D6, A6, A7): every key that references this table, not
    // validated ones and partitions' copies included, must come from this table or from a
    // chosen table without row-level security, and must do nothing to its rows on delete
    // (NO ACTION or RESTRICT). Otherwise the delete would change rows the review does not
    // show, or its success would tell about rows the agent cannot read.
    for key in info.key_reach.iter().filter(|k| k.incoming) {
        let other = table_label(&key.other_schema, &key.other_name);
        if !key.reaches_only_readable(info.schema.as_str(), info.name.as_str(), chosen) {
            let why = if key.other_row_security {
                "a table with row-level security enabled; the key's check ignores it and runs as that table's owner"
            } else {
                "a table the agent was not given; the key's check runs as that table's owner"
            };
            out.delete.reasons.push(format!(
                "the foreign key \"{}\" of {other} points at it, and {other} is {why}, so whether a delete passes the check would tell the agent about rows it cannot read; deleting from such a table is {NOT_IN_THIS_RELEASE}",
                key.constraint
            ));
        } else if let Some(action) = delete_action(&key.on_delete) {
            out.delete.reasons.push(format!(
                "the foreign key \"{}\" of {other} points at it with {action}, so a delete would change rows the review does not show; deleting from a table referenced with ON DELETE CASCADE, SET NULL or SET DEFAULT is {NOT_IN_THIS_RELEASE}",
                key.constraint
            ));
        }
    }
    out.supported = out.reasons.is_empty();
    out.insert.supported = out.insert.reasons.is_empty();
    out.delete.supported = out.delete.reasons.is_empty();
    out
}

/// Why the writer may not take an action init did not grant it on the table, as a
/// sentence (design section 23, D2), or None when it was granted.
pub fn not_granted(settings: &TableSettings, action: crate::model::Action) -> Option<String> {
    let label = table_label(&settings.schema, &settings.name);
    if settings.granted().contains(&action) {
        return None;
    }
    let verb = match action {
        crate::model::Action::Update => format!("update {label}"),
        crate::model::Action::Insert => format!("insert into {label}"),
        crate::model::Action::Delete => format!("delete from {label}"),
    };
    Some(match settings.actions {
        None => format!(
            "Chopmark was set up for {label} by an earlier version, which granted its writer role updates only, so it may not {verb}. To grant it, run chopmark init --replace (with the same --dir)"
        ),
        Some(_) => format!(
            "init did not grant Chopmark's writer role {} on {label} (the table did not support it when init ran, or --actions left it out), so it may not {verb}. To grant it, run chopmark init --replace (with the same --dir)",
            action.privilege()
        ),
    })
}

/// Whether the writer can take the action on the table now: supported, and granted at
/// init. Err holds every reason.
pub fn action_state(compat: &Compatibility, settings: &TableSettings, action: crate::model::Action) -> Result<(), Vec<String>> {
    let support = compat.action(action);
    if !support.supported {
        return Err(support.reasons);
    }
    match not_granted(settings, action) {
        Some(why) => Err(vec![why]),
        None => Ok(()),
    }
}

/// What kind of trigger it is, as its reason says.
pub fn trigger_kind(trigger: &TriggerInfo) -> &'static str {
    if trigger.constraint {
        "a constraint trigger"
    } else if trigger.row_level {
        "a row trigger"
    } else {
        "a statement-level trigger"
    }
}

/// The reason a trigger stops an action, as serve prints it and describe gives it.
pub fn trigger_sentence(name: &str, event: &str, kind: &str) -> String {
    format!("trigger \"{name}\" runs on {event} ({kind}); changing a table with a trigger that runs on {event} is {NOT_IN_THIS_RELEASE}")
}

/// Every trigger reason `compatibility` can give for this table, each with its parts, so
/// the Database page draws a trigger's reason from them and never reads the sentence back
/// (plan step R6). The sentence is the one `compatibility` writes, by the same function.
pub fn trigger_reasons(info: &TableInfo) -> Vec<(String, crate::engine::TriggerReason)> {
    let mut out = Vec::new();
    for trigger in &info.triggers {
        let kind = trigger_kind(trigger);
        for (action, fires) in [(crate::model::Action::Update, trigger.on_update), (crate::model::Action::Insert, trigger.on_insert), (crate::model::Action::Delete, trigger.on_delete)] {
            if fires {
                let sentence = trigger_sentence(&trigger.name, action.as_str(), kind);
                out.push((sentence, crate::engine::TriggerReason { name: trigger.name.clone(), shown: crate::sql::shown_name(&trigger.name), events: vec![action], kind }));
            }
        }
    }
    out
}

/// One table as serve lists it (design section 25): the actions the writer can take on
/// it now, and each reason it cannot take the others, once, with the actions it stops.
pub fn serve_state(compat: &Compatibility, settings: &TableSettings) -> (Vec<crate::model::Action>, Vec<(Vec<crate::model::Action>, String)>) {
    let mut can = Vec::new();
    let mut why: Vec<(Vec<crate::model::Action>, String)> = Vec::new();
    for action in crate::model::Action::ALL {
        match action_state(compat, settings, action) {
            Ok(()) => can.push(action),
            Err(reasons) => {
                for reason in reasons {
                    match why.iter_mut().find(|(_, r)| *r == reason) {
                        Some((actions, _)) => actions.push(action),
                        None => why.push((vec![action], reason)),
                    }
                }
            }
        }
    }
    (can, why)
}

fn delete_action(action: &str) -> Option<&'static str> {
    match action {
        "a" | "r" => None,
        "c" => Some("ON DELETE CASCADE"),
        "n" => Some("ON DELETE SET NULL"),
        "d" => Some("ON DELETE SET DEFAULT"),
        _ => Some("an ON DELETE action Chopmark does not know"),
    }
}

/// The chosen tables at the other end of the table's foreign keys, itself left out: the
/// tables whose indexes a key's check can use when Chopmark changes a row (design
/// section 22.11). Keys to other tables cannot run: their columns are locked (22.5).
pub fn chosen_partners(info: &TableInfo, chosen: &[(String, String)]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for key in &info.key_reach {
        let pair = (key.other_schema.clone(), key.other_name.clone());
        let same = pair.0 == info.schema.as_str() && pair.1 == info.name.as_str();
        // A chosen table with row-level security counts as not chosen (design section 23,
        // A6): its keys never run their checks, so it is not locked.
        if !same && key.reaches_only_readable(info.schema.as_str(), info.name.as_str(), chosen) && !out.contains(&pair) {
            out.push(pair);
        }
    }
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
    /// The table's extended statistics objects (design section 23.16, S1): one added,
    /// removed or changed after the review makes the change stale. Written in every new
    /// record, empty or not; absent in a record made before, which is not compared on it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statistics: Option<Vec<ShapeStatistics>>,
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

impl TableShape {
    /// The shape a record holds (plan 3.1: the core keeps it as JSON it never reads).
    pub fn from_record(shape: &crate::model::Shape) -> Result<TableShape, serde_json::Error> {
        serde_json::from_str(shape.text())
    }
}

/// A Postgres record as it is read: its shape must be a `TableShape`, as release 0.3.0's typed
/// record required (else the record cannot be read, with the error 0.3.0 gave, found by
/// reading `text`, the whole record, again), and the shape is kept as 0.3.0 would write it
/// again, so a record saved after a status change has exactly 0.3.0's bytes.
pub fn settle_record(change: &mut crate::model::Change, text: &str) -> Result<(), serde_json::Error> {
    #[derive(serde::Deserialize)]
    struct Typed {
        #[allow(dead_code)]
        shape: TableShape,
    }
    let typed = match TableShape::from_record(&change.shape) {
        Ok(shape) => shape,
        Err(e) => return Err(serde_json::from_str::<Typed>(text).err().unwrap_or(e)),
    };
    change.shape = crate::model::Shape::of(&typed).map_err(serde::de::Error::custom)?;
    Ok(())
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
        statistics: Some(info.statistics.clone()),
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
            None => return Some(format!("code that runs when a row is written was added: {}", code.sentence())),
            Some(before) if before != code => {
                return Some(format!("the function {} that {} runs was replaced since the review", code.function, code.origin));
            }
            Some(_) => {}
        }
    }
    if let Some(removed) = stored.code.iter().find(|c| !now.code.iter().any(|n| same_place(c, n))) {
        return Some(format!("code that ran when a row is written was removed: {}", removed.sentence()));
    }
    // The same for functions of extensions treated as built in (design section 19).
    for code in &now.extension_code {
        match stored.extension_code.iter().find(|c| same_place(c, code)) {
            None => return Some(format!("code of an extension that runs when a row is written was added: {}", code.extension_sentence())),
            Some(before) if before != code => {
                return Some(format!("the function {} of the extension {} that {} runs was changed since the review", code.function, code.extension, code.origin));
            }
            Some(_) => {}
        }
    }
    if let Some(removed) = stored.extension_code.iter().find(|c| !now.extension_code.iter().any(|n| same_place(c, n))) {
        return Some(format!("code of an extension that ran when a row is written was removed: {}", removed.extension_sentence()));
    }
    // Extended statistics (design section 23.16, S1), compared only when the record has
    // them, by schema and name both ways, then whole (design section 23.17, T8).
    if let Some(before) = &stored.statistics {
        let after = now.statistics.clone().unwrap_or_default();
        let same = |a: &ShapeStatistics, b: &ShapeStatistics| a.schema == b.schema && a.name == b.name;
        if let Some(added) = after.iter().find(|x| !before.iter().any(|b| same(b, x))) {
            return Some(format!("the statistics object {} was added since the review", added.label()));
        }
        if let Some(removed) = before.iter().find(|b| !after.iter().any(|x| same(b, x))) {
            return Some(format!("the statistics object {} was removed since the review", removed.label()));
        }
        if let Some(changed) = after.iter().find(|x| !before.contains(x)).or_else(|| before.iter().find(|b| !after.contains(b))) {
            return Some(format!("the statistics object {} was changed since the review", changed.label()));
        }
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

pub use crate::model::DatabaseIdentity;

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
/// Also says whether the server is a standby (in recovery), asked in the same query
/// (design section 22.6): a standby is never the judge of a change.
pub async fn read_identity(conn: &mut Conn, info: &ConnInfo) -> Result<(DatabaseIdentity, u32, bool), PgError> {
    let result = conn
        .catalog_query(
            "SELECT pg_catalog.current_database(),
                    (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()),
                    pg_catalog.current_setting('server_version_num'),
                    pg_catalog.current_setting('server_version'),
                    pg_catalog.pg_is_in_recovery()",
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
        t(&row[4]),
    ))
}

/// Why Chopmark will not use a standby server (design section 22.6).
pub fn standby_sentence(label: &str) -> String {
    format!(
        "{label} is a standby server (Postgres says it is in recovery). A standby cannot be written, and its data can lag behind the primary's, so Chopmark previews, applies and decides outcomes only on the primary"
    )
}

/// Describes how two identities differ, or returns None when they name the same database.
///
/// Four values must agree: the database's name and oid, the server's system
/// identifier, and the installation id init wrote. A value missing on either
/// side is a difference, never a match (design section 16.1, "Identity"). A
/// byte-for-byte copy of the whole cluster carries all of them, and cannot be
/// told from the original (docs/NOTES.md says so).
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
            identity: String::new(),
            default: DefaultInfo::default(),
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
        }
    }

    fn settings() -> TableSettings {
        TableSettings { schema: "public".into(), name: "t".into(), actions: None, sequences: vec![] }
    }

    fn trigger(name: &str, row_level: bool, constraint: bool, on_update: bool, enabled: &str) -> TriggerInfo {
        TriggerInfo {
            name: name.into(),
            row_level,
            constraint,
            on_update,
            on_insert: !on_update,
            on_delete: false,
            enabled: enabled.into(),
            definition: String::new(),
            function_digest: String::new(),
        }
    }

    #[test]
    fn plain_table_is_supported() {
        assert!(compatibility(Some(&table()), &[]).supported);
        let missing = compatibility(None, &[]);
        assert_eq!(missing.reasons, vec!["the table was not found"]);
    }

    #[test]
    fn any_trigger_that_can_fire_on_update_makes_a_table_unsupported_and_nothing_overrides_it() {
        // Design section 21.1: row, statement or constraint; a disabled one counts too,
        // since it can be enabled at any time. A trigger on insert only does not fire on update.
        let mut info = table();
        info.triggers.push(trigger("touch", true, false, true, "O"));
        info.triggers.push(trigger("audit", false, false, true, "O"));
        info.triggers.push(trigger("deferred", true, true, true, "O"));
        info.triggers.push(trigger("asleep", true, false, true, "D"));
        info.triggers.push(trigger("on_insert", true, false, false, "O"));
        let c = compatibility(Some(&info), &[]);
        assert!(!c.supported);
        assert_eq!(
            c.reasons,
            vec![
                "trigger \"touch\" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release",
                "trigger \"audit\" runs on update (a statement-level trigger); changing a table with a trigger that runs on update is not supported in this release",
                "trigger \"deferred\" runs on update (a constraint trigger); changing a table with a trigger that runs on update is not supported in this release",
                "trigger \"asleep\" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release",
            ]
        );
        info.triggers.retain(|t| t.name == "on_insert");
        assert!(compatibility(Some(&info), &[]).supported);
    }

    #[test]
    fn the_parts_of_a_trigger_reason_are_built_beside_its_sentence() {
        // Plan step R6: the Database page draws a trigger's reason from parts the engine gives,
        // never by reading the sentence back. Every trigger sentence compatibility gives, for
        // every event and kind, is one trigger_reasons gives with its parts, and the parts are
        // what the page's old reading of the sentence (audit C11) found, a name holding the
        // sentence's own words included.
        let mut info = table();
        let names = ["touch", "x\" runs on", "Quoted \"Name\""];
        for (i, name) in names.iter().enumerate() {
            for (row_level, constraint) in [(true, false), (false, false), (true, true)] {
                let mut t = trigger(&format!("{name}{i}{row_level}{constraint}"), row_level, constraint, true, "O");
                (t.on_insert, t.on_delete) = (true, true);
                info.triggers.push(t);
            }
        }
        let c = compatibility(Some(&info), &[]);
        let parts = trigger_reasons(&info);
        let mut given = 0;
        for action in crate::model::Action::ALL {
            for reason in c.action_reasons(action).iter().filter(|r| r.starts_with("trigger \"")) {
                let (_, found) = parts.iter().find(|(sentence, _)| sentence == reason).expect(reason);
                let (name, event, kind) = crate::engine::trigger_parts(reason).expect(reason);
                assert_eq!((found.name.as_str(), found.events.as_slice(), found.kind), (name.as_str(), &[action][..], kind), "{reason}");
                assert_eq!(event, action.as_str());
                assert_eq!(found.shown, crate::sql::shown_name(&name));
                given += 1;
            }
        }
        assert_eq!(given, names.len() * 3 * 3, "every trigger, on every event, of every kind");
        assert_eq!(parts.len(), given, "and no part without its sentence");
    }

    #[test]
    fn every_reason_is_given() {
        let mut info = table();
        info.primary_key.clear();
        info.columns.push(column("ratio", false));
        let c = compatibility(Some(&info), &[]);
        assert_eq!(c.reasons, vec!["it has no primary key", "column \"ratio\": type double precision is not one whose text form Chopmark has validated"]);
    }

    #[test]
    fn table_settings_hold_only_the_table_and_an_earlier_one_reads_as_such() {
        // Design section 21.2: the fields an earlier build wrote are not read as settings.
        let earlier: TableSettings =
            serde_json::from_str(r#"{"schema":"public","name":"t","automaticColumns":["u"],"acknowledgedTriggers":["x"],"acceptUnseenEffects":true}"#).unwrap();
        assert_eq!(earlier, settings());
        assert_eq!(serde_json::to_string(&settings()).unwrap(), r#"{"schema":"public","name":"t"}"#);
    }

    #[test]
    fn statistics_are_compared_by_schema_and_name_both_ways() {
        // Design section 23.17, T8.
        let st = |schema: &str, kinds: &str| ShapeStatistics { schema: schema.into(), name: "s".into(), keys: "1 2".into(), kinds: kinds.into(), expressions: String::new() };
        let shape = |stats: Vec<ShapeStatistics>| TableShape { statistics: Some(stats), ..table_shape(&table()) };
        let both = shape(vec![st("other", "{d}"), st("public", "{d}")]);
        assert_eq!(shape_difference(&both, &shape(vec![st("public", "{d}")])).unwrap(), "the statistics object other.s was removed since the review");
        assert_eq!(shape_difference(&shape(vec![st("public", "{d}")]), &both).unwrap(), "the statistics object other.s was added since the review");
        assert_eq!(shape_difference(&both, &shape(vec![st("other", "{d,f}"), st("public", "{d}")])).unwrap(), "the statistics object other.s was changed since the review");
        assert!(shape_difference(&both, &both).is_none());
        // A record made before release 0.3.0 has none, and is not compared on them.
        assert!(shape_difference(&TableShape { statistics: None, ..table_shape(&table()) }, &both).is_none());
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
        ShapeCode {
            origin: origin.into(),
            via: String::new(),
            function: function.into(),
            not_built_in,
            digest: "d1".into(),
            extension: String::new(),
            volatility: if not_built_in { String::new() } else { "v".into() },
        }
    }

    #[test]
    fn code_that_runs_unseen_makes_a_table_unsupported_and_nothing_overrides_it() {
        // Design sections 18, finding 1, and 21.1.
        let mut info = table();
        info.code.push(code("check constraint bumps", "public.bump_side()", true));
        info.code.push(ShapeCode { via: "domain public.d, check constraint d_check".into(), ..code("column v", "pg_catalog.nextval(regclass)", false) });
        let c = compatibility(Some(&info), &[]);
        assert!(!c.supported);
        assert_eq!(
            c.reasons,
            vec![
                "check constraint bumps runs public.bump_side(), which is not built into Postgres; what it does when a row is updated is not seen in the preview, so changing this table is not supported in this release",
                "column v (domain public.d, check constraint d_check) runs pg_catalog.nextval(regclass), a built-in function marked volatile (Postgres marks the functions that can change things so); what it does when a row is updated is not seen in the preview, so changing this table is not supported in this release",
            ]
        );
    }

    #[test]
    fn a_stable_built_in_that_counts_is_named_with_its_reason() {
        // Design section 22.3: the catalog query decides what counts; the reason names it.
        let mut info = table();
        info.code.push(ShapeCode { volatility: "s".into(), ..code("check constraint shown", "pg_catalog.to_char(timestamp with time zone, text)", false) });
        let c = compatibility(Some(&info), &[]);
        assert!(!c.supported);
        assert_eq!(
            c.reasons,
            vec![
                "check constraint shown runs pg_catalog.to_char(timestamp with time zone, text), a built-in function marked stable whose result or arguments are not all plain numbers, dates, times or booleans (such a function can run code that a value names when it runs); what it does when a row is updated is not seen in the preview, so changing this table is not supported in this release"
            ]
        );
        let ext = ShapeCode { volatility: "s".into(), extension: "pg_trgm".into(), ..code("check constraint c", "public.show_trgm(text)", false) };
        assert!(ext.sentence().contains("a function of the extension pg_trgm, marked stable"), "{}", ext.sentence());
    }

    #[test]
    fn an_unlogged_table_is_unsupported_and_a_change_of_persistence_is_a_shape_difference() {
        // Design sections 19 and 21.1: a crash empties an unlogged table after a change was reported applied.
        let mut info = table();
        info.persistence = "u".into();
        let c = compatibility(Some(&info), &[]);
        assert!(!c.supported);
        assert_eq!(
            c.reasons,
            vec!["it is unlogged: Postgres empties an unlogged table after a crash, so a change Chopmark reported applied can vanish; changing an unlogged table is not supported in this release"]
        );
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
        let c = compatibility(Some(&info), &[]);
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
        assert!(shape_difference(&a, &b).unwrap().starts_with("code of an extension that ran when a row is written was removed: index docs_trgm runs public.gin_extract_value_trgm"));
        assert!(shape_difference(&b, &a).unwrap().starts_with("code of an extension that runs when a row is written was added"));
        // A volatile function of an extension, called directly, is named as such.
        let volatile = ShapeCode { extension: "uuid-ossp".into(), ..code("check constraint v", "public.uuid_generate_v4()", false) };
        assert!(volatile.sentence().ends_with("runs public.uuid_generate_v4(), a function of the extension uuid-ossp, marked volatile (Postgres marks the functions that can change things so)"));
        // Records made before slice 7 serialise as they did.
        assert!(!serde_json::to_string(&table_shape(&table())).unwrap().contains("extension"));
    }

    #[test]
    fn a_table_in_an_inheritance_tree_is_unsupported_whatever_was_chosen() {
        // Design sections 18, finding 3, and 21.1: no inheritance parent and no inheritance child.
        let mut info = table();
        info.relatives = vec!["public.kid".into(), "public.grandkid".into()];
        let c = compatibility(Some(&info), &[]);
        assert!(!c.supported);
        assert_eq!(
            c.reasons,
            vec!["it is part of an inheritance tree (public.kid, public.grandkid); changing a table with an inheritance parent or child is not supported in this release"]
        );
    }

    #[test]
    fn code_added_removed_or_replaced_and_a_changed_tree_are_shape_differences() {
        let a = table_shape(&table());
        let mut b = a.clone();
        b.code.push(code("index i", "public.f(text)", true));
        assert_eq!(
            shape_difference(&a, &b).unwrap(),
            "code that runs when a row is written was added: index i runs public.f(text), which is not built into Postgres"
        );
        assert!(shape_difference(&b, &a).unwrap().starts_with("code that ran when a row is written was removed: index i"));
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
            "f.called AND NOT (p.provolatile = 'i'",
            "p.provolatile = 's'",
            "p.prorettype = ANY (pl.types)",
            "COALESCE(p.proallargtypes, p.proargtypes::pg_catalog.oid[])",
            "'{pg_catalog.bool, pg_catalog.int2, pg_catalog.int4, pg_catalog.int8, pg_catalog.numeric,",
            "pg_catalog.float4, pg_catalog.float8, pg_catalog.date, pg_catalog.time, pg_catalog.timetz,",
            "pg_catalog.timestamp, pg_catalog.timestamptz, pg_catalog.interval}'::pg_catalog.regtype[]::pg_catalog.oid[]",
            "r.rngmultitypid = n.obj",
            "n.kind = 'call' AND p.oid = n.obj",
            "n.kind = 'index' AND a.attrelid = n.obj",
            "a.attrelid = t.typrelid",
            "t.typrelid <> 0",
            "oc.oid = r.rngsubopc",
            "'[{]JSON(?!ISPREDICATE :)[A-Z]+ :'",
            "OR (p.proname = 'satisfies_hash_partition' AND pn.nspname = 'pg_catalog')",
            "ps.oid = oc.opcintype AND ps.typtype = 'p'",
            "h.prosrc IN ('bthandler', 'hashhandler') AND (fa.oid >= '16384'::pg_catalog.oid OR x.member >= '16384'::pg_catalog.oid)",
            "FROM added m\n      WHERE n.kind = 'etype' AND (m.l = n.obj OR m.r = n.obj",
            "n.kind = 'opfamily' AND ap.amprocfamily = n.obj",
            "a.attgenerated = 's'\n                     AND d.adbin::pg_catalog.text !~ '[{](?!(VAR|CONST|FUNCEXPR|OPEXPR|RELABELTYPE) :)'",
            "n.kind = 'opfamily' AND ao.amopfamily = n.obj",
            // The cast in a foreign key's checks, and in a search by primary key.
            "n.kind = 'constraint' AND k.con = n.obj AND k.method <> 'b'",
            "n.kind = 'index' AND n.depth = 0 AND k.index = n.obj",
            "i.indrelid = $1::pg_catalog.oid AND i.indisprimary",
            // Its function is called, and may not take a pseudo-type.
            "n.kind IN ('call', 'cast function')",
            "OR f.any_type\n",
            "CASE WHEN f.any_type THEN 'c'",
            "oc.opcdefault AND oc.oid >= '16384'::pg_catalog.oid AND am.amname IN ('btree', 'hash')",
        ] {
            assert!(CODE_QUERY.contains(part), "{part}");
        }
        // Design section 22.11: a row type is followed whatever its relation's kind, and a
        // type's subscripting handler from Postgres 14 on.
        assert!(!CODE_QUERY.contains("relkind = 'c'"));
        assert!(code_query(14).contains("(t.typsubscript::pg_catalog.oid)") && code_query(16).contains("typsubscript"));
        assert!(!code_query(13).contains("typsubscript") && !code_query(13).contains("@subscript"));
        // Ruling P3-A2: what a generated column's expression uses is read where Postgres 15 and
        // later record it (its pg_attrdef row, normal dependencies) and where Postgres 14 records
        // it (the column itself in pg_class, automatic dependencies).
        assert!(CODE_QUERY.contains("WHEN 'generated' THEN 'pg_catalog.pg_attrdef'::pg_catalog.regclass"));
        assert!(CODE_QUERY.contains(
            "JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = ad.adrelid AND d.objsubid = ad.adnum\n      WHERE n.kind = 'generated' AND ad.oid = n.obj AND d.deptype = 'a'"
        ));
        // The function digest (design section 19, item 4): the full definition, with
        // aggregates (which pg_get_functiondef refuses) read from pg_aggregate, the owner,
        // the access list and the row version.
        for part in ["p.prokind = 'a'", "pg_catalog.pg_aggregate ag", "pg_catalog.pg_get_functiondef(p.oid)", "p.proowner", "p.proacl", "p.xmin"] {
            assert!(FUNCTION_DIGEST_SQL.contains(part), "{part}");
        }
        assert!(CODE_QUERY.contains(FUNCTION_DIGEST_SQL));
    }

    #[test]
    fn the_parts_a_table_does_not_need_are_left_out_whole() {
        let none = Parts { added: false, key: false, lookup: false };
        for query in [CODE_QUERY, DEFAULTS_QUERY, FOREIGN_KEYS_QUERY] {
            let short = none.of(query);
            for left in ["/*", "added(", "added m", "key_cast", "lookup_cast", "FROM reach", "'cast function' ELSE"] {
                assert!(!short.contains(left), "{left}");
            }
            let whole = Parts { added: true, key: true, lookup: true }.of(query);
            assert!(!whole.contains("/*"));
            // Nothing is dropped but the marks.
            let marks: usize = ["added", "key", "lookup"].iter().map(|n| query.matches(&format!("/*+{n}*/")).count() * (n.len() + 5) * 2).sum();
            assert_eq!(whole.len() + marks, query.len());
        }
        assert!(Parts { added: true, key: false, lookup: false }.of(CODE_QUERY).contains("FROM added m"));
        assert!(Parts { added: false, key: true, lookup: false }.of(CODE_QUERY).contains("FROM key_cast k"));
        assert!(Parts { added: false, key: false, lookup: true }.of(CODE_QUERY).contains("FROM lookup_cast k"));
    }

    #[test]
    fn a_keys_cast_by_a_function_of_any_type_is_said_as_what_it_is() {
        let code = ShapeCode {
            origin: "foreign key k".into(),
            via: "cast from ts.mood to character".into(),
            function: "pg_catalog.quote_literal(anyelement)".into(),
            not_built_in: false,
            digest: String::new(),
            extension: String::new(),
            volatility: CAST_OF_ANY_TYPE.into(),
        };
        assert!(CODE_QUERY.contains(&format!("WHEN f.any_type THEN '{CAST_OF_ANY_TYPE}'")));
        assert_eq!(
            code.sentence(),
            "foreign key k (cast from ts.mood to character) runs pg_catalog.quote_literal(anyelement), a built-in function that takes a value of any type and can find another cast of that type when it runs, which can be a user's"
        );
    }

    #[test]
    fn a_sql_json_expression_is_said_as_what_it_is() {
        let code = ShapeCode {
            origin: "check constraint c".into(),
            via: String::new(),
            function: "a SQL/JSON expression".into(),
            not_built_in: false,
            digest: String::new(),
            extension: String::new(),
            volatility: SQL_JSON.into(),
        };
        assert!(CODE_QUERY.contains(&format!("'{}', false, '', '', true, '{SQL_JSON}'", code.function)));
        assert_eq!(
            code.sentence(),
            "check constraint c holds a SQL/JSON expression, which can run a cast, a function or a domain's check that Postgres does not record for it"
        );
        let hash = ShapeCode { function: "pg_catalog.satisfies_hash_partition(oid, integer, integer, \"any\")".into(), volatility: "i".into(), ..code };
        assert_eq!(
            hash.sentence(),
            "check constraint c runs pg_catalog.satisfies_hash_partition(oid, integer, integer, \"any\"), a built-in function that runs the hash functions of the table it is given, which can be a user's"
        );
    }

    #[test]
    fn a_column_another_table_references_with_an_action_is_locked_but_the_table_stays_supported() {
        let mut info = table();
        info.referenced_by.push(ReferenceInfo { constraint: "c".into(), table: "public.child".into(), columns: vec!["updated_at".into()], action: "c".into() });
        let c = compatibility(Some(&info), &[]);
        assert!(c.supported, "{:?}", c.reasons);
        assert!(c.locked("updated_at").unwrap().starts_with("referenced by public.child (constraint \"c\") with ON UPDATE CASCADE"));
        assert_eq!(c.locked("v"), None);
    }

    #[test]
    fn a_key_to_a_table_the_agent_was_not_given_locks_its_columns_either_way() {
        // Design section 22.5.
        let reach = |constraint: &str, incoming: bool, other: &str, column: &str| KeyReach {
            constraint: constraint.into(),
            incoming,
            other_schema: "public".into(),
            other_name: other.into(),
            columns: vec![column.into()],
            other_row_security: false,
            on_delete: "a".into(),
        };
        let mut info = table();
        info.key_reach = vec![
            reach("out_fk", false, "secrets", "code"),
            reach("in_fk", true, "audit", "handle"),
            reach("kid_fk", false, "parents", "parent_id"),
            reach("self_fk", true, "t", "id"),
        ];
        let c = compatibility(Some(&info), &[("public".into(), "parents".into())]);
        assert!(c.supported, "{:?}", c.reasons);
        assert_eq!(
            c.locked("code"),
            Some(
                "part of the foreign key \"out_fk\", which points to public.secrets, a table the agent was not given; the key's check runs as that table's owner, so its result would tell the agent about rows it cannot read"
            )
        );
        assert!(c.locked("handle").unwrap().starts_with("part of the foreign key \"in_fk\", which points at it from public.audit, a table the agent was not given"));
        assert_eq!(c.locked("parent_id"), None, "the other end is a chosen table");
        assert_eq!(c.locked("id"), None, "the same table");
        // Not chosen any more: locked.
        assert!(compatibility(Some(&info), &[]).locked("parent_id").is_some());
    }

    fn key(constraint: &str, incoming: bool, other: &str, columns: &[&str], row_security: bool, on_delete: &str) -> KeyReach {
        KeyReach {
            constraint: constraint.into(),
            incoming,
            other_schema: "public".into(),
            other_name: other.into(),
            columns: columns.iter().map(|c| c.to_string()).collect(),
            other_row_security: row_security,
            on_delete: on_delete.into(),
        }
    }

    #[test]
    fn a_chosen_peer_with_row_security_counts_as_a_table_not_given() {
        // Design section 23, A6: a key's check ignores row-level security.
        let mut info = table();
        info.key_reach = vec![key("out_fk", false, "vault", &["v"], true, "a"), key("in_fk", true, "notes", &["id"], true, "a")];
        let chosen = vec![("public".to_string(), "vault".to_string()), ("public".to_string(), "notes".to_string())];
        let c = compatibility(Some(&info), &chosen);
        assert!(c.supported);
        assert!(c.locked("v").unwrap().starts_with("part of the foreign key \"out_fk\", which points to public.vault, a table with row-level security enabled"));
        assert!(c.locked("id").unwrap().contains("which points at it from public.notes, a table with row-level security enabled"));
        assert!(c.must_be_null("v").unwrap().contains("row-level security"), "an inserted row must hold null in it");
        assert!(!c.delete.supported && c.delete.reasons[0].contains("public.notes is a table with row-level security enabled"), "{:?}", c.delete.reasons);
        assert!(chosen_partners(&info, &chosen).is_empty(), "a peer with row security is not locked: its keys never run");
        // Without row security the same keys change nothing.
        info.key_reach.iter_mut().for_each(|k| k.other_row_security = false);
        let c = compatibility(Some(&info), &chosen);
        assert!(c.locked_columns.is_empty() && c.null_columns.is_empty() && c.delete.supported);
        assert_eq!(chosen_partners(&info, &chosen).len(), 2);
    }

    #[test]
    fn support_is_decided_per_action_by_the_triggers_of_each() {
        // Design section 23, D2.
        let mut info = table();
        let mut on_insert = trigger("stamp", true, false, false, "O");
        on_insert.on_insert = true;
        let mut on_delete = trigger("keep", false, false, false, "D");
        on_delete.on_insert = false;
        on_delete.on_delete = true;
        info.triggers = vec![on_insert, on_delete];
        let c = compatibility(Some(&info), &[]);
        assert!(c.supported, "{:?}", c.reasons);
        assert_eq!(c.insert.reasons, vec!["trigger \"stamp\" runs on insert (a row trigger); changing a table with a trigger that runs on insert is not supported in this release"]);
        assert_eq!(
            c.delete.reasons,
            vec!["trigger \"keep\" runs on delete (a statement-level trigger); changing a table with a trigger that runs on delete is not supported in this release"]
        );
        // What stops every action stops each of them.
        info.triggers.clear();
        info.primary_key.clear();
        let c = compatibility(Some(&info), &[]);
        for action in crate::model::Action::ALL {
            assert_eq!(c.action(action).reasons, vec!["it has no primary key"]);
        }
    }

    #[test]
    fn a_delete_needs_every_key_that_points_at_the_table_readable_and_doing_nothing_on_delete() {
        // Design section 23, D6 and A7.
        let chosen = vec![("public".to_string(), "kids".to_string())];
        let reasons = |keys: Vec<KeyReach>| {
            let mut info = table();
            info.key_reach = keys;
            compatibility(Some(&info), &chosen).delete.reasons
        };
        assert!(reasons(vec![key("kids_fk", true, "kids", &["id"], false, "a"), key("self_fk", true, "t", &["id"], false, "r")]).is_empty());
        let not_given = reasons(vec![key("audit_fk", true, "audit", &["id"], false, "a")]);
        assert!(not_given[0].starts_with("the foreign key \"audit_fk\" of public.audit points at it, and public.audit is a table the agent was not given"), "{not_given:?}");
        for (code, words) in [("c", "ON DELETE CASCADE"), ("n", "ON DELETE SET NULL"), ("d", "ON DELETE SET DEFAULT")] {
            let said = reasons(vec![key("kids_fk", true, "kids", &["id"], false, code)]);
            assert!(said[0].contains(&format!("points at it with {words}, so a delete would change rows the review does not show")), "{said:?}");
        }
        // A key onto itself that cascades changes rows too.
        assert!(!reasons(vec![key("self_fk", true, "t", &["id"], false, "c")]).is_empty());
        // Keys that point out of the table do not matter to a delete.
        assert!(reasons(vec![key("out_fk", false, "elsewhere", &["v"], false, "c")]).is_empty());
    }

    #[test]
    fn an_insert_must_prove_null_every_column_of_a_key_out_of_reach() {
        // Design section 23, A4.
        let mut info = table();
        info.columns.push(column("ref_a", true));
        info.columns.push(column("ref_b", true));
        info.key_reach = vec![key("pair_fk", false, "secrets", &["ref_a", "ref_b"], false, "a")];
        let c = compatibility(Some(&info), &[]);
        assert!(c.insert.supported);
        assert!(c.must_be_null("ref_a").unwrap().starts_with("part of the foreign key \"pair_fk\", which points to public.secrets, a table the agent was not given"));
        assert!(c.must_be_null("ref_b").is_some());
        // A generated or identity column in such a key cannot be proven null.
        info.columns[3].generated = true;
        info.columns[4].identity = "d".into();
        let c = compatibility(Some(&info), &[]);
        assert!(!c.insert.supported);
        assert!(c.insert.reasons[0].starts_with("column \"ref_a\" is generated and part of the foreign key \"pair_fk\""), "{:?}", c.insert.reasons);
        assert!(c.insert.reasons[1].starts_with("column \"ref_b\" is an identity column and part of the foreign key"), "{:?}", c.insert.reasons);
        assert!(c.supported && c.delete.supported, "updates and deletes are not stopped by it");
    }

    #[test]
    fn what_a_trigger_condition_calls_counts_only_for_the_events_it_fires_on() {
        // Design section 23.15, R6.
        let mut info = table();
        info.code = vec![code("the condition of trigger t", "public.f()", true), code("check constraint c", "public.g()", true)];
        info.code_events = vec![16, ALL_EVENTS];
        info.code_search_stopped = vec!["the condition of trigger u".into()];
        info.code_search_stopped_events = vec![16 | 4];
        let c = compatibility(Some(&info), &[]);
        assert_eq!(c.reasons.len(), 3, "{:?}", c.reasons);
        assert_eq!(c.insert.reasons.len(), 2, "{:?}", c.insert.reasons);
        assert_eq!(c.delete.reasons.len(), 1, "{:?}", c.delete.reasons);
        assert!(c.delete.reasons[0].starts_with("check constraint c runs public.g()"));
    }

    #[test]
    fn a_column_fed_by_a_sequence_in_a_key_out_of_reach_makes_a_table_not_insertable() {
        // Design section 23.15, R7: it can be neither given null nor left out.
        let mut info = table();
        let mut fed = column("ref", true);
        fed.default.source = "column".into();
        fed.default.sequences = vec![SequenceInfo { oid: "1".into(), schema: "public".into(), name: "s".into(), ..SequenceInfo::default() }];
        info.columns.push(fed);
        info.key_reach = vec![key("ref_fk", false, "hidden", &["ref"], false, "a")];
        let c = compatibility(Some(&info), &[]);
        assert!(!c.insert.supported);
        assert!(c.insert.reasons[0].starts_with("column \"ref\" is fed by a sequence and part of the foreign key \"ref_fk\""), "{:?}", c.insert.reasons);
    }

    #[test]
    fn what_was_granted_is_recorded_and_a_configuration_of_release_0_2_grants_updates_only() {
        use crate::model::Action;
        let old: TableSettings = serde_json::from_str(r#"{"schema":"public","name":"t"}"#).unwrap();
        assert_eq!(old.granted(), vec![Action::Update]);
        assert!(not_granted(&old, Action::Insert).unwrap().contains("run chopmark init --replace"));
        assert!(not_granted(&old, Action::Update).is_none());
        let narrowed = TableSettings { actions: Some(vec![Action::Delete]), ..settings() };
        assert_eq!(serde_json::to_string(&narrowed).unwrap(), r#"{"schema":"public","name":"t","actions":["delete"]}"#);
        assert!(not_granted(&narrowed, Action::Update).unwrap().starts_with("init did not grant Chopmark's writer role UPDATE on public.t"));
        let c = compatibility(Some(&table()), &[]);
        let (can, why) = serve_state(&c, &narrowed);
        assert_eq!(can, vec![Action::Delete]);
        assert_eq!(why.len(), 2, "{why:?}");
        assert_eq!(why[0].0, vec![Action::Update]);
        assert!(why[0].1.starts_with("init did not grant Chopmark's writer role UPDATE on public.t"), "{why:?}");
        assert_eq!(why[1].0, vec![Action::Insert]);
        assert!(why[1].1.starts_with("init did not grant Chopmark's writer role INSERT on public.t"), "{why:?}");
    }

    #[test]
    fn a_locked_generated_column_locks_the_columns_it_reads() {
        // Design section 22.11.
        let mut info = table();
        info.key_reach = vec![KeyReach {
            constraint: "g_fk".into(),
            incoming: false,
            other_schema: "public".into(),
            other_name: "codes".into(),
            columns: vec!["g".into()],
            other_row_security: false,
            on_delete: "a".into(),
        }];
        info.generated_from = vec![("g".into(), "x".into()), ("g".into(), "y".into()), ("free".into(), "z".into())];
        let c = compatibility(Some(&info), &[]);
        assert!(c.locked("x").unwrap().starts_with("read by the generated column \"g\", which is part of the foreign key \"g_fk\", which points to public.codes"));
        assert!(c.locked("y").is_some());
        assert_eq!(c.locked("z"), None, "a generated column that is not locked locks nothing");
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
