// How Chopmark writes MySQL SQL (plan 6.2, rows 2 and 3; audit M3-11).
//
// Identifiers come only from the catalog (or from the configuration, which init filled from
// the catalog) and are always quoted with backticks, each backtick inside doubled. A name is
// never written without quotes, so no name can be read as a keyword or end the statement.
//
// Values. MySQL's text protocol has no parameters, so every value is written by Chopmark as
// `CONVERT(X'<hex of its UTF-8 bytes>' USING utf8mb4)`, followed by `COLLATE <the column's
// collation>` for a character column. Only hex digits come from the text, so nothing in it
// can be read as SQL, whatever the session's sql_mode says about quotes and backslashes. A
// hex literal alone can act as a number in a numeric context; CONVERT makes it a string, and
// MySQL converts a string into each validated type as it converts a quoted literal (FACT-06,
// 1012 type and text pairs on 26.10). NULL is written NULL.
//
// Statements (audit M3-11). Every statement the preview and apply send, and every catalog,
// marker and grant read they make on the same connection, is an `Sql`, and only this module
// can make one (its field is private). Each is built here from constant text, names in
// backticks (`quote`), values in hex (`value`, `text`, `same_name`) and numbers Chopmark
// computed; nothing else goes in. The modules that send on a preview's or an apply's
// connection (apply.rs, preview.rs, marker.rs, catalog.rs, grants.rs) send only through
// `send`, which takes an `Sql`; a unit test below reads their source and fails if any of them
// sends a text of its own. Two statements of every connection are made in conn.rs from the same
// kind of parts (the fixed session settings, with a number of seconds, and USE with a quoted
// name), and the client itself sends START TRANSACTION, COMMIT, ROLLBACK and KILL <number>.

use super::conn;
use super::wire::{Conn, OkPacket, Reply, ResultSet, WireError};
use crate::util::hex;

/// A name in backticks, each backtick inside doubled.
pub fn quote(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

/// `database`.`table`
pub fn qualified(database: &str, name: &str) -> String {
    format!("{}.{}", quote(database), quote(name))
}

/// How a name is shown to a person and the agent (ASSUMPTIONS A12).
pub fn shown_name(name: &str) -> String {
    crate::engine::words::mysql_shown_name(name)
}

/// A table as shown: app.customers, app.`Odd Name`.
pub fn table_label(database: &str, name: &str) -> String {
    crate::engine::words::mysql_shown_object(database, name)
}

/// A text as a SQL expression that cannot be misread: CONVERT(X'..' USING utf8mb4).
pub fn text(value: &str) -> String {
    format!("CONVERT(X'{}' USING utf8mb4)", hex(value.as_bytes()))
}

/// A text compared byte for byte with a catalog column: the bytes of both, so that no
/// collation (information_schema's are case-insensitive on some systems) can match another name.
pub fn same_name(column: &str, value: &str) -> String {
    format!("CAST({column} AS BINARY) = X'{}'", hex(value.as_bytes()))
}

/// A collation name as COLLATE takes it: only letters, digits and `_`, as MySQL's are.
/// None for anything else, which the caller refuses.
pub fn collation(name: &str) -> Option<&str> {
    (!name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).then_some(name)
}

/// A cell's value as SQL: NULL, or the text, in the column's collation when it has one (and
/// so in that collation's character set, the first part of its name: ascii_bin is ascii's).
pub fn value(cell: Option<&str>, column_collation: Option<&str>) -> String {
    match cell {
        None => "NULL".into(),
        Some(t) => match column_collation.and_then(collation) {
            Some(c) => {
                let charset = c.split('_').next().unwrap_or("utf8mb4");
                format!("CONVERT(X'{}' USING {charset}) COLLATE {c}", hex(t.as_bytes()))
            }
            None => text(t),
        },
    }
}

// ---- statements ---------------------------------------------------------------------------

/// A statement Chopmark sends on a preview's or an apply's connection. Only this module makes
/// one (see the top of this file).
pub struct Sql(String);

impl Sql {
    /// The statement's text, as it is sent.
    pub fn text(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Sql {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.text())
    }
}

/// A column, its value and its collation: one part of a key, a SET list or an inserted row.
pub type Part<'a> = (&'a str, Option<&'a str>, Option<&'a str>);

fn condition(key: &[Part]) -> String {
    key.iter().map(|(c, v, co)| format!("{} = {}", quote(c), value(*v, *co))).collect::<Vec<_>>().join(" AND ")
}

/// Sends statements made here: the only way apply.rs, preview.rs, marker.rs, catalog.rs and
/// grants.rs reach the server.
pub mod send {
    use super::*;

    pub async fn select(conn: &mut Conn, sql: &Sql) -> Result<ResultSet, WireError> {
        conn.select(&sql.0).await
    }

    pub async fn rows(conn: &mut Conn, sql: &Sql) -> Result<Vec<Vec<Option<String>>>, WireError> {
        conn::rows(conn, &sql.0).await
    }

    pub async fn run(conn: &mut Conn, sql: &Sql) -> Result<u64, WireError> {
        conn::run(conn, &sql.0).await
    }

    pub async fn query(conn: &mut Conn, sql: &Sql) -> Result<Reply, WireError> {
        conn.query(&sql.0).await
    }

    pub async fn execute(conn: &mut Conn, sql: &Sql) -> Result<OkPacket, WireError> {
        conn.execute(&sql.0).await
    }
}

/// SET TRANSACTION ISOLATION LEVEL READ COMMITTED (for the next transaction).
pub fn read_committed() -> Sql {
    Sql("SET TRANSACTION ISOLATION LEVEL READ COMMITTED".into())
}

/// A statement that opens a table, taking its metadata lock for the transaction, and reads no
/// row; `for_update`: the lock a write takes (preview.rs, `touch`).
pub fn touch(schema: &str, name: &str, for_update: bool) -> Sql {
    Sql(format!("SELECT 1 FROM {} WHERE FALSE{}", qualified(schema, name), if for_update { " FOR UPDATE" } else { "" }))
}

/// Every column of the row with this key; `lock`: FOR UPDATE.
pub fn select_row(schema: &str, name: &str, columns: &[&str], key: &[Part], lock: bool) -> Sql {
    Sql(format!(
        "SELECT {} FROM {} WHERE {}{}",
        columns.iter().map(|c| quote(c)).collect::<Vec<_>>().join(", "),
        qualified(schema, name),
        condition(key),
        if lock { " FOR UPDATE" } else { "" }
    ))
}

/// Every column of the rows with these keys, in one statement, with no lock: one consistent
/// snapshot under READ COMMITTED (recovery, ruling R3-4).
pub fn select_rows(schema: &str, name: &str, columns: &[&str], keys: &[Vec<Part>]) -> Sql {
    let any: Vec<String> = keys.iter().map(|k| format!("({})", condition(k))).collect();
    Sql(format!("SELECT {} FROM {} WHERE {}", columns.iter().map(|c| quote(c)).collect::<Vec<_>>().join(", "), qualified(schema, name), any.join(" OR ")))
}

/// The named lock of one apply (ruling R3-2): `name` is fixed text and hex digits only
/// (apply.rs, `lock_name`), and the timeout is 0.
pub fn get_lock(name: &str) -> Sql {
    debug_assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    Sql(format!("SELECT GET_LOCK('{safe}', 0)"))
}

/// The same, waiting up to `seconds` for it (ruling H4: the turn on tables with expressions of
/// their owner).
pub fn get_lock_waiting(name: &str, seconds: u64) -> Sql {
    debug_assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    Sql(format!("SELECT GET_LOCK('{safe}', {seconds})"))
}

/// Whether a named lock is free: 1 free, 0 held, NULL on an error (ruling K1).
pub fn is_free_lock(name: &str) -> Sql {
    debug_assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    Sql(format!("SELECT IS_FREE_LOCK('{safe}')"))
}

/// Who holds that named lock now (ruling R4-3): the holder's connection id (NULL when none
/// does), and the user that connection runs as in this account's own view of the process list
/// (NULL when this account does not see it: without the PROCESS privilege an account sees only
/// its own threads). `name` as for `get_lock`.
pub fn lock_holder(name: &str) -> Sql {
    debug_assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    Sql(format!("SELECT CAST(h.id AS CHAR), (SELECT p.USER FROM information_schema.PROCESSLIST p WHERE p.ID = h.id) FROM (SELECT IS_USED_LOCK('{safe}') AS id) AS h"))
}

/// Every column of the row with this key, read with FOR SHARE (audit M4-1, M4-4: recovery and
/// apply compare the change's rows with its images under the lock the marker read takes).
pub fn select_row_shared(schema: &str, name: &str, columns: &[&str], key: &[Part]) -> Sql {
    Sql(format!("{} FOR SHARE", select_row(schema, name, columns, key, false).0))
}

/// UPDATE of these columns of the row with this key.
pub fn update_row(schema: &str, name: &str, set: &[Part], key: &[Part]) -> Sql {
    let list: Vec<String> = set.iter().map(|(c, v, co)| format!("{} = {}", quote(c), value(*v, *co))).collect();
    Sql(format!("UPDATE {} SET {} WHERE {}", qualified(schema, name), list.join(", "), condition(key)))
}

/// INSERT of one row with these columns.
pub fn insert_row(schema: &str, name: &str, cells: &[Part]) -> Sql {
    let names: Vec<String> = cells.iter().map(|(c, _, _)| quote(c)).collect();
    let values: Vec<String> = cells.iter().map(|(_, v, co)| value(*v, *co)).collect();
    Sql(format!("INSERT INTO {} ({}) VALUES ({})", qualified(schema, name), names.join(", "), values.join(", ")))
}

/// One row of chopmark.applied by its change id: digest, seal, applied_at; `lock`: FOR SHARE.
pub fn marker_read(change_id: &str, lock: bool) -> Sql {
    Sql(format!(
        "SELECT digest, mac, applied_at FROM `chopmark`.`applied` WHERE change_id = {}{}",
        value(Some(change_id), Some("ascii_bin")),
        if lock { " FOR SHARE" } else { "" }
    ))
}

/// The marker row of a change, with its seal, at the server's time.
pub fn marker_insert(change_id: &str, digest: &str, approver: &str, seal: &str) -> Sql {
    Sql(format!(
        "INSERT INTO `chopmark`.`applied` (change_id, digest, approver, applied_at, mac) VALUES ({}, {}, {}, UTC_TIMESTAMP(6), {})",
        value(Some(change_id), Some("ascii_bin")),
        value(Some(digest), Some("ascii_bin")),
        value(Some(approver), Some("utf8mb4_bin")),
        value(Some(seal), Some("ascii_bin"))
    ))
}

/// The installation id.
pub fn installation_id() -> Sql {
    Sql("SELECT id FROM `chopmark`.`installation` WHERE only_row = 1".into())
}

/// The server, the database and the flags that make it a judge of outcomes (catalog::Identity).
pub fn identity() -> Sql {
    Sql("SELECT @@server_uuid, @@version, DATABASE(), @@global.read_only, @@global.super_read_only, @@global.innodb_flush_log_at_trx_commit, @@global.log_bin, @@global.sync_binlog".into())
}

/// The binary log's state and format (ruling R14 of the owner's decisions), as init and the start
/// of serve read them.
pub fn binlog_format() -> Sql {
    Sql("SELECT @@global.log_bin, @@global.binlog_format".into())
}

/// CURRENT_USER() and every fixed session setting (settings.rs, from constants only).
pub fn session_check() -> Sql {
    Sql(super::settings::check_sql())
}

/// The number a server's init_connect may have set for the next AUTO_INCREMENT value (preview.rs).
pub fn insert_id() -> Sql {
    Sql("SELECT @@session.insert_id".into())
}

/// The account's role state (grants.rs).
pub fn role_state() -> Sql {
    Sql("SELECT CURRENT_ROLE(), @@global.mandatory_roles, @@lower_case_table_names".into())
}

/// SHOW GRANTS of the account itself.
pub fn show_grants() -> Sql {
    Sql("SHOW GRANTS".into())
}

/// The condition that finds one table in a catalog view: by the catalog's own comparison (so
/// its index is used) and by the bytes (so only that exact name matches).
fn table_is(schema_column: &str, table_column: &str, schema: &str, name: &str) -> String {
    format!("{schema_column} = {} AND {table_column} = {} AND {} AND {}", text(schema), text(name), same_name(schema_column, schema), same_name(table_column, name))
}

/// The catalog reads of one table (catalog.rs, `read_table`).
pub mod catalog {
    use super::*;

    pub fn table(schema: &str, name: &str) -> Sql {
        Sql(format!("SELECT TABLE_TYPE, ENGINE, CREATE_OPTIONS FROM information_schema.TABLES WHERE {}", table_is("TABLE_SCHEMA", "TABLE_NAME", schema, name)))
    }

    pub fn columns(schema: &str, name: &str) -> Sql {
        Sql(format!(
            "SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION, CHARACTER_SET_NAME, COLLATION_NAME \
             FROM information_schema.COLUMNS WHERE {} ORDER BY ORDINAL_POSITION",
            table_is("TABLE_SCHEMA", "TABLE_NAME", schema, name)
        ))
    }

    pub fn indexes(schema: &str, name: &str) -> Sql {
        Sql(format!(
            "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, EXPRESSION, SUB_PART FROM information_schema.STATISTICS WHERE {} ORDER BY INDEX_NAME, SEQ_IN_INDEX",
            table_is("TABLE_SCHEMA", "TABLE_NAME", schema, name)
        ))
    }

    /// The indexes as the narrow read needs them (narrow.rs; addendum B4): with whether MySQL's
    /// optimiser may use each one, and which way each part is stored.
    pub fn indexes_for_read(schema: &str, name: &str) -> Sql {
        Sql(format!(
            // Only a B-tree keeps its rows in order and finds one key (audit M7-33): a FULLTEXT,
            // SPATIAL or HASH index orders nothing and is no key of the read's.
            "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, EXPRESSION, SUB_PART, COLLATION, IS_VISIBLE FROM information_schema.STATISTICS WHERE {} AND INDEX_TYPE = 'BTREE' ORDER BY INDEX_NAME, SEQ_IN_INDEX",
            table_is("TABLE_SCHEMA", "TABLE_NAME", schema, name)
        ))
    }

    fn keys(condition: &str) -> Sql {
        Sql(format!(
            "SELECT k.CONSTRAINT_NAME, k.TABLE_SCHEMA, k.TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE \
             FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r \
               ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME \
             WHERE {condition} AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION"
        ))
    }

    /// The foreign keys the table declares.
    pub fn keys_declared(schema: &str, name: &str) -> Sql {
        keys(&table_is("k.TABLE_SCHEMA", "k.TABLE_NAME", schema, name))
    }

    /// The foreign keys that point to the table, as far as the account can see them.
    pub fn keys_pointing(schema: &str, name: &str) -> Sql {
        keys(&table_is("k.REFERENCED_TABLE_SCHEMA", "k.REFERENCED_TABLE_NAME", schema, name))
    }

    pub fn triggers(schema: &str, name: &str) -> Sql {
        Sql(format!(
            "SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING, DEFINER, SHA2(ACTION_STATEMENT, 256) FROM information_schema.TRIGGERS WHERE {} ORDER BY TRIGGER_NAME",
            table_is("EVENT_OBJECT_SCHEMA", "EVENT_OBJECT_TABLE", schema, name)
        ))
    }

    pub fn checks(schema: &str, name: &str) -> Sql {
        Sql(format!(
            "SELECT c.CONSTRAINT_NAME, c.CHECK_CLAUSE, t.ENFORCED FROM information_schema.TABLE_CONSTRAINTS t \
             JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME \
             WHERE {} AND t.CONSTRAINT_TYPE = 'CHECK' ORDER BY c.CONSTRAINT_NAME",
            table_is("t.TABLE_SCHEMA", "t.TABLE_NAME", schema, name)
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_quoted_with_backticks_doubled_and_shown_plain_only_when_plain() {
        // MY-V-04: a backtick, a space, a dot, upper case, a look-alike letter.
        assert_eq!(quote("we`ird"), "`we``ird`");
        assert_eq!(qualified("app", "odd name"), "`app`.`odd name`");
        assert_eq!(quote("a.b"), "`a.b`");
        assert_eq!(shown_name("customers"), "customers");
        assert_eq!(shown_name("_x1"), "_x1");
        assert_eq!(shown_name("Upper"), "`Upper`");
        assert_eq!(shown_name("1abc"), "`1abc`");
        assert_eq!(shown_name("col`tick"), "`col``tick`");
        assert_eq!(shown_name("uрper"), "`uрper`", "a Cyrillic look-alike is quoted");
        assert_eq!(shown_name(""), "``");
        assert_eq!(table_label("app", "odd name"), "app.`odd name`");
        assert_eq!(table_label("app", "a.b"), "app.`a.b`");
    }

    #[test]
    fn values_are_hex_converted_and_carry_the_columns_collation() {
        // Plan 6.2 row 2: only hex digits come from the agent's text.
        assert_eq!(value(None, None), "NULL");
        assert_eq!(value(Some("NULL"), None), "CONVERT(X'4e554c4c' USING utf8mb4)");
        assert_eq!(value(Some(""), None), "CONVERT(X'' USING utf8mb4)");
        assert_eq!(value(Some("a'b\\c"), Some("utf8mb4_0900_ai_ci")), "CONVERT(X'6127625c63' USING utf8mb4) COLLATE utf8mb4_0900_ai_ci");
        assert_eq!(value(Some("😀"), Some("utf8mb4_bin")), "CONVERT(X'f09f9880' USING utf8mb4) COLLATE utf8mb4_bin");
        // A collation that is not a plain name is never written.
        assert_eq!(value(Some("x"), Some("utf8mb4_bin; DROP")), "CONVERT(X'78' USING utf8mb4)");
        assert_eq!(same_name("TABLE_NAME", "Ab"), "CAST(TABLE_NAME AS BINARY) = X'4162'");
        // The marker table's ascii columns take their own character set.
        assert_eq!(value(Some("ab"), Some("ascii_bin")), "CONVERT(X'6162' USING ascii) COLLATE ascii_bin");
    }

    /// A statement with every name in backticks and every hex literal replaced by a mark: what
    /// is left is the template.
    fn skeleton(sql: &str) -> String {
        let b = sql.as_bytes();
        let mut out = String::new();
        let mut i = 0;
        while i < b.len() {
            if b[i] == b'`' {
                // A quoted name: to the closing backtick, a doubled one inside is part of it.
                i += 1;
                loop {
                    assert!(i < b.len(), "an unclosed name in {sql}");
                    if b[i] == b'`' {
                        if b.get(i + 1) == Some(&b'`') {
                            i += 2;
                            continue;
                        }
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                out.push_str("<name>");
            } else if sql[i..].starts_with("X'") {
                let end = sql[i + 2..].find('\'').expect("a closed hex literal") + i + 2;
                assert!(sql[i + 2..end].bytes().all(|c| c.is_ascii_hexdigit()), "not hex: {sql}");
                out.push_str("<hex>");
                i = end + 1;
            } else {
                out.push(b[i] as char);
                i += 1;
            }
        }
        out
    }

    #[test]
    fn m3_11_every_statement_is_its_template_whatever_the_names_and_values() {
        // Audit M3-11: what a name or a value holds never changes the statement outside a
        // quoted name or a hex literal. Each builder is run with plain inputs and with hostile
        // ones; the skeletons must be the same.
        let plain = ("app", "t", "c", "v");
        let hostile = ("a`p; DROP DATABASE x; --", "t` WHERE TRUE; --", "c`=`c", "' OR 1=1; -- \\ \u{0} `x` X'41' 😀");
        let build = |(schema, name, column, v): (&str, &str, &str, &str)| -> Vec<Sql> {
            let key: [Part; 2] = [(column, Some(v), Some("utf8mb4_bin")), ("id", Some(v), None)];
            vec![
                touch(schema, name, true),
                touch(schema, name, false),
                select_row(schema, name, &[column, "id"], &key, true),
                select_rows(schema, name, &[column, "id"], &[key.to_vec(), key.to_vec()]),
                update_row(schema, name, &[(column, Some(v), Some("utf8mb4_bin")), (column, None, None)], &key),
                insert_row(schema, name, &key),
                marker_read(v, true),
                marker_insert(v, v, v, v),
                catalog::table(schema, name),
                catalog::columns(schema, name),
                catalog::indexes(schema, name),
                catalog::keys_declared(schema, name),
                catalog::keys_pointing(schema, name),
                catalog::triggers(schema, name),
                catalog::checks(schema, name),
            ]
        };
        let (a, b) = (build(plain), build(hostile));
        for (x, y) in a.iter().zip(&b) {
            assert_eq!(skeleton(x.text()), skeleton(y.text()), "\n{}\n{}", x.text(), y.text());
            // Nothing of the hostile text is outside a name or a hex literal.
            assert!(!skeleton(y.text()).contains("DROP") && !skeleton(y.text()).contains("OR 1=1") && !skeleton(y.text()).contains('\u{0}'), "{}", y.text());
        }
        // The statements that take no input hold no value at all.
        for s in [read_committed(), installation_id(), identity(), role_state(), show_grants(), session_check(), insert_id()] {
            assert!(!skeleton(s.text()).contains("<hex>"), "{}", s.text());
        }
    }

    #[test]
    fn r3_4_recovery_reads_its_rows_in_one_statement_with_no_lock() {
        let key = |v: &'static str| vec![("id", Some(v), None)];
        let s = select_rows("app", "m", &["id", "v"], &[key("1"), key("2")]);
        assert_eq!(s.text(), "SELECT `id`, `v` FROM `app`.`m` WHERE (`id` = CONVERT(X'31' USING utf8mb4)) OR (`id` = CONVERT(X'32' USING utf8mb4))");
        assert!(!s.text().contains("FOR SHARE") && !s.text().contains("FOR UPDATE"));
    }

    /// The modules that send on a preview's or an apply's connection, without their tests.
    fn senders() -> Vec<(&'static str, &'static str)> {
        let strip = |s: &'static str| s.split("#[cfg(test)]").next().unwrap_or(s);
        vec![
            ("apply.rs", strip(include_str!("apply.rs"))),
            ("preview.rs", strip(include_str!("preview.rs"))),
            ("marker.rs", strip(include_str!("marker.rs"))),
            ("catalog.rs", strip(include_str!("catalog.rs"))),
            ("grants.rs", strip(include_str!("grants.rs"))),
        ]
    }

    #[test]
    fn m3_11_apply_and_preview_send_only_through_send() {
        // Audit M3-11: no module that sends on a preview's or an apply's connection calls the
        // client with a text of its own; each sends an `Sql`, which only this module makes.
        for (file, code) in senders() {
            for pattern in [".select(", ".query(", ".execute(", "conn::run(", "conn::rows(", "rows(conn", "rows(admin", "run(conn", "run(admin", "Sql("] {
                for (at, _) in code.match_indices(pattern) {
                    let before = &code[..at];
                    assert!(before.ends_with("send::"), "{file} sends a text of its own: ...{}...", &code[at.saturating_sub(40)..(at + 60).min(code.len())]);
                }
            }
        }
    }
}
