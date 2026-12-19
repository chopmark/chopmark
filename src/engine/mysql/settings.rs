// The session settings Chopmark fixes on every MySQL connection (plan 6.7; ruling 7).
//
// Any account may set its own session value of every one of these (FACT-13), and the
// server's globals, an administrator's init_connect, or a client's login flags can start a
// session with any value. So each connection sets them all in one statement right after the
// login, then reads every one back and compares it with what Chopmark set; the check runs
// again before each image read and after the last statement of a preview or apply.
//
// Before anything is set, the login's own reply must show no transaction open: init_connect
// runs for Chopmark's accounts (they lack CONNECTION_ADMIN) before Chopmark's first
// statement, and one that opened a transaction would have `SET autocommit = 1` or a later
// START TRANSACTION commit it. Such a server is refused.
//
// sql_mode is compared as a set: MySQL reads it back in its own order. No variable is set to
// DEFAULT, which for a session variable means the server's global value, whatever it is.
//
// insert_id (plan 6.2 row 39; audit M2-16) cannot be fixed: it has no DEFAULT, and any value set
// is the number the next insert takes, 0 included (with NO_AUTO_VALUE_ON_ZERO, the row's key
// would be 0; checked on 26.10). So an insert's preview reads it first and refuses a session
// where it is not 0 (preview.rs), and a key of 0 from LAST_INSERT_ID() is refused too.

/// The sql_mode Chopmark runs under: errors instead of silent changes, no zero dates, and
/// 0 stays 0 in an AUTO_INCREMENT column. Neither ANSI_QUOTES nor NO_BACKSLASH_ESCAPES: what
/// Chopmark writes reads the same either way (names in backticks, values as hex).
pub const SQL_MODE: &str = "STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO";

/// Whole seconds MySQL waits for a row or metadata lock: lockTimeoutMs rounded up, at least 1.
pub fn lock_seconds(ms: u64) -> u64 {
    ms.div_ceil(1000).max(1)
}

/// The one statement that sets every fixed value.
pub fn set_statement(lock_seconds: u64) -> String {
    format!(
        "SET SESSION sql_mode = '{SQL_MODE}', time_zone = '+00:00', character_set_client = utf8mb4, character_set_connection = utf8mb4, \
         character_set_results = utf8mb4, collation_connection = utf8mb4_0900_bin, foreign_key_checks = 1, unique_checks = 1, \
         sql_select_limit = 18446744073709551615, max_join_size = 18446744073709551615, sql_auto_is_null = 0, timestamp = DEFAULT, explicit_defaults_for_timestamp = ON, \
         sql_safe_updates = 0, autocommit = 1, completion_type = 'NO_CHAIN', innodb_lock_wait_timeout = {lock_seconds}, lock_wait_timeout = {lock_seconds}, \
         div_precision_increment = 4, lc_time_names = 'en_US', group_concat_max_len = 1024, max_execution_time = 0"
    )
}

/// The variables read back, in the order of `CHECK_SQL`, each with what it must read.
pub fn expected(lock_seconds: u64) -> Vec<(&'static str, String)> {
    let max = "18446744073709551615".to_string();
    vec![
        ("sql_mode", SQL_MODE.to_string()),
        ("time_zone", "+00:00".into()),
        ("character_set_client", "utf8mb4".into()),
        ("character_set_connection", "utf8mb4".into()),
        ("character_set_results", "utf8mb4".into()),
        ("collation_connection", "utf8mb4_0900_bin".into()),
        ("foreign_key_checks", "1".into()),
        ("unique_checks", "1".into()),
        ("sql_select_limit", max.clone()),
        ("max_join_size", max),
        ("sql_auto_is_null", "0".into()),
        ("explicit_defaults_for_timestamp", "1".into()),
        ("sql_safe_updates", "0".into()),
        ("autocommit", "1".into()),
        ("completion_type", "NO_CHAIN".into()),
        ("innodb_lock_wait_timeout", lock_seconds.to_string()),
        ("lock_wait_timeout", lock_seconds.to_string()),
        ("div_precision_increment", "4".into()),
        ("lc_time_names", "en_US".into()),
        ("group_concat_max_len", "1024".into()),
        ("max_execution_time", "0".into()),
        // Whether NOW() is the clock's time: a fixed @@timestamp would make every time a
        // preview fills the same, and not the time it ran.
        ("timestamp", "1".into()),
    ]
}

/// The statement that reads every fixed value back, CURRENT_USER() first.
pub fn check_sql() -> String {
    let mut parts = vec!["CURRENT_USER()".to_string()];
    for (name, _) in expected(1) {
        if name == "timestamp" {
            // Within a minute of the system clock (SYSDATE is not moved by SET timestamp).
            parts.push("IF(ABS(@@session.timestamp - UNIX_TIMESTAMP(SYSDATE(6))) < 60, '1', '0')".into());
        } else {
            parts.push(format!("@@session.{name}"));
        }
    }
    format!("SELECT {}", parts.join(", "))
}

/// Which of Chopmark's sessions a connection is: each has settings of its own on top of the
/// fixed ones, set and read back when the connection is opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    /// The reader: the agent's reads run here (rulings R4-1 and C1).
    Reader,
    /// The writer: previews, applies and recovery (ruling R4-4).
    Writer,
    /// Init's own administrator account: only the fixed settings.
    Other,
}

/// The most memory an internal temporary table of the reader's session may take before MySQL
/// moves it to disk (ruling R4-1): 16 MiB, whatever the server's own value is.
pub const READER_TABLE_BYTES: u64 = 16 * 1024 * 1024;
/// The reader's sort, join and read buffers (ruling C1): MySQL's own defaults, so that a large
/// value an operator set for the whole server does not reach the agent's reads.
pub const READER_BUFFER_BYTES: u64 = 262_144;
/// Seconds after which MySQL ends an idle session of Chopmark's (ruling R4-4, audit M6-11): a
/// writer session whose client is gone without MySQL seeing it leave holds its row locks no
/// longer than this, and a reader session its tables' metadata locks.
pub const WRITER_WAIT_SECONDS: u64 = 60;

/// The settings of one role, each with what it must read back.
pub fn role_expected(role: Role) -> Vec<(&'static str, String)> {
    match role {
        Role::Reader => vec![
            ("tmp_table_size", READER_TABLE_BYTES.to_string()),
            ("max_heap_table_size", READER_TABLE_BYTES.to_string()),
            // Internal temporary tables go to disk at once: in memory, a grouped read of 31
            // groups held 518 MiB whatever tmp_table_size said (measured, TESTCASES N1).
            ("big_tables", "1".into()),
            ("sort_buffer_size", READER_BUFFER_BYTES.to_string()),
            ("join_buffer_size", READER_BUFFER_BYTES.to_string()),
            ("read_rnd_buffer_size", READER_BUFFER_BYTES.to_string()),
            // Addendum 3, D1: every other session variable that bounds what a read may hold, at
            // MySQL's own default, so that no global an operator raised reaches the reader.
            ("read_buffer_size", "131072".into()),
            ("range_optimizer_max_mem_size", "8388608".into()),
            ("max_sort_length", "1024".into()),
            // Found by the builder on MySQL 26.10 (any account may set each one): the sizes of
            // the blocks a statement's memory is taken in,
            ("query_alloc_block_size", "8192".into()),
            ("query_prealloc_size", "8192".into()),
            ("range_alloc_block_size", "4096".into()),
            ("transaction_alloc_block_size", "8192".into()),
            ("transaction_prealloc_size", "4096".into()),
            // the threads one scan may use,
            ("innodb_parallel_read_threads", "4".into()),
            // no copy of every result into a temporary table,
            ("sql_buffer_result", "0".into()),
            // and no trace of the optimiser's work kept in the session.
            ("optimizer_trace", "enabled=off,one_line=off".into()),
            ("optimizer_trace_max_mem_size", "1048576".into()),
            // A read holds its tables' metadata locks from its first statement (read.rs). A
            // reader session whose client is gone without MySQL seeing it leave would keep them,
            // and every ALTER TABLE waiting behind them, for the server's own wait_timeout (8
            // hours by default): the same bound as the writer's.
            ("wait_timeout", WRITER_WAIT_SECONDS.to_string()),
        ],
        Role::Writer => vec![("wait_timeout", WRITER_WAIT_SECONDS.to_string())],
        Role::Other => Vec::new(),
    }
}

/// The statement that sets a role's own settings; None when it has none.
pub fn role_statement(role: Role) -> Option<String> {
    let list = role_expected(role);
    // A value that is not a number is a constant of this file, written as a text.
    let written = |value: &str| if value.bytes().all(|b| b.is_ascii_digit()) { value.to_string() } else { format!("'{value}'") };
    (!list.is_empty()).then(|| format!("SET SESSION {}", list.iter().map(|(name, value)| format!("{name} = {}", written(value))).collect::<Vec<_>>().join(", ")))
}

/// The statement that reads a role's own settings back.
pub fn role_check_sql(role: Role) -> Option<String> {
    let list = role_expected(role);
    (!list.is_empty()).then(|| format!("SELECT {}", list.iter().map(|(name, _)| format!("@@session.{name}")).collect::<Vec<_>>().join(", ")))
}

/// The first of a role's settings that does not read back as set, as a sentence, or None.
pub fn role_difference(role: Role, read: &[Option<String>]) -> Option<String> {
    let expected = role_expected(role);
    if read.len() != expected.len() {
        return Some(format!("MySQL gave {} session values where Chopmark asked for {}", read.len(), expected.len()));
    }
    for ((name, want), got) in expected.iter().zip(read) {
        if got.as_deref() != Some(want.as_str()) {
            let now = match got {
                Some(g) => format!("'{}'", crate::refusal::json_string(g).trim_matches('"')),
                None => "NULL".into(),
            };
            return Some(format!("the session variable {name} is {now}, not '{want}' as Chopmark set it"));
        }
    }
    None
}

fn same_modes(a: &str, b: &str) -> bool {
    let set = |s: &str| {
        let mut v: Vec<String> = s.split(',').map(|m| m.trim().to_ascii_uppercase()).filter(|m| !m.is_empty()).collect();
        v.sort();
        v.dedup();
        v
    };
    set(a) == set(b)
}

/// The first fixed variable that does not read back as Chopmark set it, as a sentence that
/// names it, or None. `read` holds the values in the order of `expected` (after
/// CURRENT_USER(), which the caller checks).
pub fn difference(read: &[Option<String>], lock_seconds: u64) -> Option<String> {
    let expected = expected(lock_seconds);
    if read.len() != expected.len() {
        return Some(format!("MySQL gave {} session values where Chopmark asked for {}", read.len(), expected.len()));
    }
    for ((name, want), got) in expected.iter().zip(read) {
        let ok = match (got, *name) {
            (Some(g), "sql_mode") => same_modes(g, want),
            (Some(g), "timestamp") => g == want,
            (Some(g), _) => g.eq_ignore_ascii_case(want),
            (None, _) => false,
        };
        if !ok {
            let now = match got {
                Some(g) => format!("'{}'", crate::refusal::json_string(g).trim_matches('"')),
                None => "NULL".into(),
            };
            return Some(if *name == "timestamp" {
                "the session variable timestamp is fixed to a time that is not now, so NOW() would not give the time the change ran".to_string()
            } else {
                format!("the session variable {name} is {now}, not '{want}' as Chopmark set it")
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good(lock: u64) -> Vec<Option<String>> {
        expected(lock).into_iter().map(|(_, v)| Some(v)).collect()
    }

    #[test]
    fn my_set_02_each_fixed_variable_at_a_wrong_value_is_refused_by_name() {
        // MY-SET-02 (plan 8.2): the settings check refuses each variable of 6.7 at a wrong
        // value, and names it.
        assert_eq!(difference(&good(3), 3), None);
        // sql_mode is a set: MySQL's own order reads back the same.
        let mut reordered = good(3);
        reordered[0] = Some("NO_AUTO_VALUE_ON_ZERO,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION".into());
        assert_eq!(difference(&reordered, 3), None);
        let wrong: &[(&str, &str)] = &[
            ("sql_mode", ""),
            ("sql_mode", "STRICT_ALL_TABLES"),
            ("sql_mode", "STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO,ANSI_QUOTES"),
            ("sql_mode", "STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO,NO_BACKSLASH_ESCAPES"),
            ("time_zone", "+05:30"),
            ("time_zone", "SYSTEM"),
            ("character_set_client", "latin1"),
            ("character_set_connection", "utf8mb3"),
            ("character_set_results", "latin1"),
            ("collation_connection", "utf8mb4_0900_ai_ci"),
            ("foreign_key_checks", "0"),
            ("unique_checks", "0"),
            ("sql_select_limit", "1"),
            ("max_join_size", "1"),
            ("sql_auto_is_null", "1"),
            ("explicit_defaults_for_timestamp", "0"),
            ("sql_safe_updates", "1"),
            ("autocommit", "0"),
            ("completion_type", "CHAIN"),
            ("completion_type", "RELEASE"),
            ("innodb_lock_wait_timeout", "1000"),
            ("lock_wait_timeout", "31536000"),
            ("div_precision_increment", "30"),
            ("lc_time_names", "de_DE"),
            ("group_concat_max_len", "4"),
            ("max_execution_time", "1"),
        ];
        let names: Vec<&str> = expected(3).iter().map(|(n, _)| *n).collect();
        for (name, value) in wrong {
            let i = names.iter().position(|n| n == name).expect(name);
            let mut read = good(3);
            read[i] = Some(value.to_string());
            let said = difference(&read, 3).unwrap_or_else(|| panic!("{name} = {value} was not refused"));
            assert!(said.contains(&format!("session variable {name} ")), "{name}: {said}");
            read[i] = None;
            assert!(difference(&read, 3).is_some_and(|s| s.contains(name)), "{name} NULL");
        }
        // Every variable of plan 6.7 that reads back is in the list, and every one is tried above
        // (the timestamp check below).
        for (name, _) in expected(3) {
            assert!(name == "timestamp" || wrong.iter().any(|(n, _)| *n == name), "{name} is not tried");
        }
        let mut fixed = good(3);
        let t = names.iter().position(|n| *n == "timestamp").unwrap();
        fixed[t] = Some("0".into());
        assert!(difference(&fixed, 3).unwrap().contains("timestamp"));
        // The lock waits follow lockTimeoutMs, rounded up to whole seconds, at least one.
        assert_eq!(lock_seconds(1), 1);
        assert_eq!(lock_seconds(1000), 1);
        assert_eq!(lock_seconds(1001), 2);
        assert_eq!(lock_seconds(1500), 2);
        assert_eq!(lock_seconds(3000), 3);
        assert!(set_statement(7).contains("innodb_lock_wait_timeout = 7, lock_wait_timeout = 7"));
        assert!(set_statement(7).contains("completion_type = 'NO_CHAIN'"));
        assert!(check_sql().starts_with("SELECT CURRENT_USER(), @@session.sql_mode, "));
        // A value with a quote in it is said safely.
        let mut odd = good(3);
        odd[1] = Some("x'\n".into());
        assert!(!difference(&odd, 3).unwrap().contains('\n'));
    }

    #[test]
    fn r4_1_c1_r4_4_each_role_sets_its_own_values_and_reads_them_back() {
        // The reader (rulings R4-1 and C1): the two table sizes at 16 MiB, internal temporary
        // tables on disk, the three buffers at 256 KiB.
        assert_eq!(
            role_statement(Role::Reader).unwrap(),
            "SET SESSION tmp_table_size = 16777216, max_heap_table_size = 16777216, big_tables = 1, sort_buffer_size = 262144, join_buffer_size = 262144, read_rnd_buffer_size = 262144, \
             read_buffer_size = 131072, range_optimizer_max_mem_size = 8388608, max_sort_length = 1024, query_alloc_block_size = 8192, query_prealloc_size = 8192, range_alloc_block_size = 4096, \
             transaction_alloc_block_size = 8192, transaction_prealloc_size = 4096, innodb_parallel_read_threads = 4, sql_buffer_result = 0, optimizer_trace = 'enabled=off,one_line=off', \
             optimizer_trace_max_mem_size = 1048576, wait_timeout = 60"
        );
        assert!(role_check_sql(Role::Reader).unwrap().starts_with(
            "SELECT @@session.tmp_table_size, @@session.max_heap_table_size, @@session.big_tables, @@session.sort_buffer_size, @@session.join_buffer_size, @@session.read_rnd_buffer_size, @@session.read_buffer_size, @@session.range_optimizer_max_mem_size, @@session.max_sort_length, "
        ));
        assert_eq!(role_expected(Role::Reader).len(), 19);
        // The writer (ruling R4-4): an idle session ends after 60 s.
        assert_eq!(role_statement(Role::Writer).unwrap(), "SET SESSION wait_timeout = 60");
        assert_eq!(role_check_sql(Role::Writer).unwrap(), "SELECT @@session.wait_timeout");
        assert_eq!(role_statement(Role::Other), None);
        assert_eq!(role_check_sql(Role::Other), None);
        for role in [Role::Reader, Role::Writer, Role::Other] {
            let good: Vec<Option<String>> = role_expected(role).into_iter().map(|(_, v)| Some(v)).collect();
            assert_eq!(role_difference(role, &good), None);
            // Each one at the server's own (larger) value, or NULL, is refused by name.
            for i in 0..good.len() {
                let name = role_expected(role)[i].0;
                for wrong in [Some("1073741824".to_string()), Some("7".to_string()), Some("28800".to_string()), Some("enabled=on,one_line=off".to_string()), None] {
                    let mut read = good.clone();
                    read[i] = wrong;
                    let said = role_difference(role, &read).unwrap_or_else(|| panic!("{name} was not refused"));
                    assert!(said.contains(&format!("session variable {name} ")), "{said}");
                }
            }
            // One value too few or too many is refused too.
            let mut short = good.clone();
            short.push(Some("1".into()));
            assert!(role_difference(role, &short).is_some());
        }
    }
}
