// Opening a connection as one of Chopmark's MySQL accounts (plan 6.4, 6.5, 6.7).
//
// Every connection the adapter uses is new, and goes through `open`:
//   1. the client connects over a proven channel (a socket whose peer is the recorded user,
//      or verified TLS) and logs in (wire.rs);
//   2. the login's reply must show no transaction open (an init_connect that opened one is
//      refused, ruling 7);
//   3. the fixed settings are set in one statement (settings.rs);
//   4. CURRENT_USER() must be exactly the account Chopmark logged in as: an anonymous
//      account matched first, or a server started with --skip-grant-tables (which lets any
//      password in), is refused (plan 6.2 row 38; the client's audit);
//   5. every fixed setting reads back as set, and the reply shows autocommit on and no
//      transaction open;
//   6. the settings of the account's role are set and read back the same way (settings.rs: the
//      reader's bounds on what one read may hold, rulings R4-1 and C1; the writer's idle time,
//      ruling R4-4);
//   7. for Chopmark's own accounts, USER() names the account's user and @@proxy_user is NULL:
//      MySQL did not map the login through a proxy (audit M4).
//   8. the run of the server is read (ruling R4-5: wire.rs, ServerRun), last, and for an apply
//      only after it holds the change's named lock.
// Nothing else is sent before these pass.
//
// conn.rs also makes the statements of the accounts' self-check (grants.rs, audit M4): who the
// session is, and what it can see in information_schema. Like the session settings, each is
// constant text with no value in it.

use super::settings;
use super::url::MySqlUrl;
use super::wire::{Budgets, Conn, ConnectSpec, OverBudget, Reply, ResultSet, WireError};
use std::sync::Arc;
use std::time::Duration;

/// The most one message from MySQL may hold (INTERFACE section 9, as for Postgres).
pub const MAX_MESSAGE: usize = 8 * 1024 * 1024;

/// One of Chopmark's accounts (or init's), with its channel checked and its TLS
/// configuration built, ready to connect any number of times.
#[derive(Clone)]
pub struct Account {
    pub spec: Arc<ConnectSpec>,
    /// The user Chopmark logs in as.
    pub user: String,
    /// The host part MySQL must match it with (CURRENT_USER()); None: init's own account,
    /// whose host is read, not expected.
    pub host: Option<String>,
    /// The database the address names. The login does not ask for it: Chopmark first checks
    /// whom MySQL matched the login to (CURRENT_USER()), then uses the database.
    pub database: Option<String>,
    /// Which of Chopmark's sessions this account's connections are (settings.rs).
    pub role: settings::Role,
}

impl Account {
    /// From a connection string, refusing any the client would not honour, before connecting.
    pub fn new(url: &str, host: Option<String>) -> Result<Account, String> {
        let parsed = MySqlUrl::parse(url)?;
        Account::from_url(parsed, host)
    }

    pub fn from_url(parsed: MySqlUrl, host: Option<String>) -> Result<Account, String> {
        let mut parsed = parsed;
        let user = parsed.user.clone();
        let database = parsed.database.take();
        let mut spec = ConnectSpec::new(parsed)?;
        spec.budgets = Budgets { max_packet: MAX_MESSAGE, ..Budgets::default() };
        Ok(Account { spec: Arc::new(spec), user, host, database, role: settings::Role::Other })
    }

    /// The same account, whose connections are the reader's or the writer's sessions.
    pub fn with_role(mut self, role: settings::Role) -> Account {
        self.role = role;
        self
    }

    /// The account as MySQL writes it in CURRENT_USER(): user@host.
    pub fn expected_current_user(&self) -> Option<String> {
        self.host.as_ref().map(|h| format!("{}@{h}", self.user))
    }
}

/// Why a connection could not be opened.
#[derive(Debug)]
pub enum OpenError {
    /// The client could not connect or log in, or the conversation broke.
    Wire(WireError),
    /// Chopmark refused what it found: a sentence.
    Refused(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::Wire(e) => e.fmt(f),
            OpenError::Refused(s) => f.write_str(s),
        }
    }
}

impl From<WireError> for OpenError {
    fn from(e: WireError) -> OpenError {
        OpenError::Wire(e)
    }
}

/// A result's rows as text cells, refusing any cell that is not UTF-8 (every column Chopmark
/// reads this way is utf8mb4 text or a number).
pub fn text_rows(rs: &ResultSet) -> Result<Vec<Vec<Option<String>>>, WireError> {
    rs.rows
        .iter()
        .map(|row| {
            row.iter()
                .map(|c| match c {
                    None => Ok(None),
                    Some(b) => String::from_utf8(b.clone()).map(Some).map_err(|_| WireError::Refused("MySQL sent a value that is not UTF-8 where Chopmark expected text.".into())),
                })
                .collect()
        })
        .collect()
}

/// Runs a SELECT Chopmark wrote and gives its rows as text.
pub async fn rows(conn: &mut Conn, sql: &str) -> Result<Vec<Vec<Option<String>>>, WireError> {
    let rs = conn.select(sql).await?;
    text_rows(&rs)
}

/// A statement that returns no rows; how many rows it matched (CLIENT_FOUND_ROWS).
pub async fn run(conn: &mut Conn, sql: &str) -> Result<u64, WireError> {
    match conn.query(sql).await? {
        Reply::Done(ok) => Ok(ok.affected_rows),
        Reply::Rows(_) => Err(WireError::Refused("The statement returned rows where Chopmark expected none.".into())),
    }
}

/// What a catalog read that failed says: one over catalogMaxBytes names the limit.
pub fn catalog_said(e: &WireError, limit: u64) -> String {
    match e {
        WireError::TooLarge(_) => format!(
            "MySQL's answer about the tables and privileges is larger than catalogMaxBytes ({limit} bytes), so Chopmark stopped reading it. Raise catalogMaxBytes in config.json (or CHOPMARK_LIMIT_CATALOG_MAX_BYTES) if the tables really are that large"
        ),
        other => other.to_string(),
    }
}

/// Budgets for reading the catalogs and privileges: at most `catalog` bytes, stop past it.
pub fn catalog_budgets(catalog: u64) -> Budgets {
    Budgets { max_packet: MAX_MESSAGE, max_result_bytes: catalog, max_row_bytes: catalog.min(MAX_MESSAGE as u64), over: OverBudget::Stop, ..Budgets::default() }
}

/// Opens a connection as `account` and fixes its session (see the top of this file).
/// `reply` bounds every reply on it.
pub async fn open(account: &Account, lock_timeout_ms: u64, reply: Duration) -> Result<Conn, OpenError> {
    let mut conn = open_before_lock(account, lock_timeout_ms, reply).await?;
    // Which run of the server this connection is on (ruling R4-5): what lets Chopmark tell its
    // own thread from another session that has the same id after a restart.
    match conn.read_server_run().await {
        Ok(_) => Ok(conn),
        Err(e) => {
            conn.close().await;
            Err(e.into())
        }
    }
}

/// The same, without reading the run of the server: for the apply, whose first statement after
/// the session's own setup is the change's named lock (ruling R3-2). The caller reads the run
/// (`Conn::read_server_run`) as soon as it holds the lock; until then the connection's thread
/// cannot be shown to be Chopmark's own, and is never killed.
pub async fn open_before_lock(account: &Account, lock_timeout_ms: u64, reply: Duration) -> Result<Conn, OpenError> {
    let mut conn = Conn::connect(account.spec.clone()).await?;
    conn.set_reply_timeout(reply);
    match fix(&mut conn, account, lock_timeout_ms).await {
        Ok(()) => Ok(conn),
        Err(e) => {
            conn.close().await;
            Err(e)
        }
    }
}

async fn fix(conn: &mut Conn, account: &Account, lock_timeout_ms: u64) -> Result<(), OpenError> {
    // 2. Nothing may be open before Chopmark's first statement.
    match conn.status() {
        Some(s) if s.in_transaction() => {
            return Err(OpenError::Refused(
                "MySQL opened a transaction on Chopmark's new connection before Chopmark sent anything (the server's init_connect, most likely). Chopmark does not work inside a transaction it did not start, so it refused the connection and sent nothing".into(),
            ));
        }
        Some(_) => {}
        None => return Err(OpenError::Refused("MySQL's reply to the login did not say whether a transaction is open".into())),
    }
    let lock = settings::lock_seconds(lock_timeout_ms);
    // 3. The settings, in one statement.
    run(conn, &settings::set_statement(lock)).await?;
    // 4 and 5. Who MySQL says this is, and the settings as they now read.
    let read = rows(conn, &settings::check_sql()).await?;
    let Some(row) = read.first().filter(|r| !r.is_empty()) else {
        return Err(OpenError::Refused("MySQL gave no answer to the check of its session settings".into()));
    };
    let current = row.first().cloned().flatten().unwrap_or_default();
    if let Some(expected) = account.expected_current_user() {
        if current != expected {
            return Err(OpenError::Refused(current_user_refusal(&account.user, &expected, &current)));
        }
    } else if current.rsplit_once('@').map(|(u, _)| u) != Some(account.user.as_str()) {
        return Err(OpenError::Refused(current_user_refusal(&account.user, &account.user, &current)));
    }
    if let Some(why) = settings::difference(&row[1..], lock) {
        return Err(OpenError::Refused(format!("Chopmark could not fix its session on MySQL: {why}")));
    }
    // The role's own settings (the reader's bounds on what a read may hold, the writer's idle
    // time), set and read back the same way.
    if let (Some(set), Some(check)) = (settings::role_statement(account.role), settings::role_check_sql(account.role)) {
        run(conn, &set).await?;
        let read = rows(conn, &check).await?;
        let row = read.into_iter().next().unwrap_or_default();
        if let Some(why) = settings::role_difference(account.role, &row) {
            return Err(OpenError::Refused(format!("Chopmark could not fix its session on MySQL: {why}")));
        }
    }
    // 7. No proxy (audit M4).
    if account.host.is_some() {
        let me = identity(conn).await?;
        if let Some(why) = me.surprise(&account.user) {
            return Err(OpenError::Refused(format!("MySQL logged Chopmark in as {}, but {why}. Chopmark refuses to work through it", crate::term::value(&account.user))));
        }
    }
    if let Some(database) = &account.database {
        run(conn, &format!("USE {}", super::sql::quote(database))).await?;
    }
    match conn.status() {
        Some(s) if !s.in_transaction() && s.autocommit() => Ok(()),
        _ => Err(OpenError::Refused("after Chopmark set its session, MySQL did not show autocommit on with no transaction open".into())),
    }
}

/// Said when MySQL matched the login to another account than Chopmark's.
pub fn current_user_refusal(user: &str, expected: &str, current: &str) -> String {
    let shown = |s: &str| crate::refusal::json_string(s);
    let user = crate::term::value(user);
    format!(
        "MySQL logged Chopmark in as {user}, but CURRENT_USER() is {} where it must be {}: MySQL matched the login to another account (an anonymous account such as ''@'localhost' is matched before one at '%'), or mapped it to another account through a proxy (a PROXY grant, with check_proxy_users on), or the server runs without its privilege tables (--skip-grant-tables), which lets any password in. Chopmark refuses to work through it",
        shown(current),
        shown(expected)
    )
}

/// Who MySQL says a session is: CURRENT_USER(), USER() and @@proxy_user.
pub struct Identity {
    pub current: String,
    pub user: String,
    pub proxy_user: Option<String>,
}

impl Identity {
    /// What is wrong with it for one of Chopmark's accounts, logged in as `user`: a phrase.
    pub fn surprise(&self, user: &str) -> Option<String> {
        if let Some(proxy) = &self.proxy_user {
            return Some(format!("@@proxy_user is {}: MySQL mapped the login to another account through a proxy (a PROXY grant)", crate::refusal::json_string(proxy)));
        }
        let name = |s: &str| s.rsplit_once('@').map(|(u, _)| u.to_string()).unwrap_or_default();
        if name(&self.user) != user || name(&self.current) != user {
            return Some(format!(
                "USER() is {} and CURRENT_USER() is {}: the session is not the account's own (a proxy, or another account matched)",
                crate::refusal::json_string(&self.user),
                crate::refusal::json_string(&self.current)
            ));
        }
        None
    }
}

pub async fn identity(conn: &mut Conn) -> Result<Identity, WireError> {
    let read = rows(conn, "SELECT CURRENT_USER(), USER(), @@session.proxy_user").await?;
    let row = read.into_iter().next().unwrap_or_default();
    let get = |i: usize| row.get(i).cloned().flatten();
    Ok(Identity { current: get(0).unwrap_or_default(), user: get(1).unwrap_or_default(), proxy_user: get(2) })
}

/// What an account can see in information_schema, beyond information_schema and
/// performance_schema themselves: databases, tables and views, and routines (sys's own,
/// which every account sees, left out); and the tables of performance_schema it can see,
/// which grants.rs compares with those MySQL shows every account (audit M5-20).
pub struct Seen {
    pub schemas: Vec<String>,
    pub tables: Vec<(String, String)>,
    pub routines: Vec<(String, String)>,
    pub performance: Vec<String>,
    pub lower_case_names: bool,
}

pub async fn seen(conn: &mut Conn) -> Result<Seen, WireError> {
    let pairs = |r: Vec<Vec<Option<String>>>| r.into_iter().map(|x| (x.first().cloned().flatten().unwrap_or_default(), x.get(1).cloned().flatten().unwrap_or_default())).collect::<Vec<_>>();
    let schemas = rows(conn, "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('information_schema', 'performance_schema')").await?;
    let tables = rows(conn, "SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema')").await?;
    let routines = rows(
        conn,
        "SELECT ROUTINE_SCHEMA, ROUTINE_NAME FROM information_schema.ROUTINES WHERE NOT (ROUTINE_SCHEMA = 'sys' AND DEFINER = 'mysql.sys@localhost' AND SECURITY_TYPE = 'INVOKER')",
    )
    .await?;
    let performance = rows(conn, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'performance_schema'").await?;
    let lower = rows(conn, "SELECT @@lower_case_table_names").await?;
    Ok(Seen {
        schemas: schemas.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect(),
        tables: pairs(tables),
        routines: pairs(routines),
        performance: performance.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect(),
        lower_case_names: lower.first().and_then(|r| r.first().cloned().flatten()).is_some_and(|v| v != "0"),
    })
}

/// Asks the database whether the global flags make it a judge of nothing: read only (a
/// replica, or a server an administrator set read only) or a durability setting that could
/// lose a commit Chopmark called applied. A sentence naming the variable and its value.
pub fn server_refusal(read_only: &str, super_read_only: &str, flush: &str) -> Option<String> {
    if read_only != "0" || super_read_only != "0" {
        let which = if super_read_only != "0" { format!("super_read_only = {super_read_only}, read_only = {read_only}") } else { format!("read_only = {read_only}") };
        return Some(format!("the MySQL server is read only ({which}): it is a replica, or an administrator made it read only, and Chopmark writes and judges outcomes only on a server that takes writes"));
    }
    if flush != "1" {
        return Some(format!(
            "the MySQL server has innodb_flush_log_at_trx_commit = {flush}, not 1, so a crash could lose a commit after MySQL confirmed it, and Chopmark would have told you it was applied. Set it to 1 (SET PERSIST innodb_flush_log_at_trx_commit = 1)"
        ));
    }
    None
}

/// The binary log's part of durability (audit M2-6). With the binary log on, a commit is
/// durable only once its binary log record is on disk: InnoDB rolls back, at the next start, a
/// prepared transaction the binary log does not hold. That record is synced at every commit
/// only with sync_binlog = 1. With the binary log off (log_bin = 0), InnoDB's own log decides,
/// and sync_binlog does not matter. A value that cannot be read counts as the binary log on.
pub fn binlog_refusal(log_bin: &str, sync_binlog: &str) -> Option<String> {
    if log_bin == "0" || sync_binlog == "1" {
        return None;
    }
    Some(format!(
        "the MySQL server has sync_binlog = {sync_binlog}, not 1, while its binary log is on, so a crash of the machine could lose the record of a commit MySQL confirmed, and MySQL would then roll the change back when it starts, after Chopmark told you it was applied. Set it to 1 (SET PERSIST sync_binlog = 1)"
    ))
}

/// Ruling R14 of the owner's decisions (audit M7A-5): why init and serve stop on a server whose
/// binary log is on in STATEMENT format, word for word (conformance mysql/binlog-format.test.ts).
pub const STATEMENT_REFUSED: &str = "MySQL refuses Chopmark's writes when the binary log is on and binlog_format is STATEMENT.";

/// R14: what to set.
pub const SET_ROW: &str = "Set binlog_format to ROW, for example with SET PERSIST binlog_format = 'ROW', then try again.";

/// R14: why MySQL refuses them, said after STATEMENT_REFUSED.
pub const STATEMENT_WHY: &str = "Chopmark writes at READ COMMITTED, and InnoDB logs such writes only as rows, so MySQL refuses each of them in that format.";

/// R14: whether a server refuses Chopmark's writes, from `@@global.log_bin` and
/// `@@global.binlog_format` as read (pure). ROW and MIXED go on (MIXED logs these writes as rows);
/// so does a server whose binary log is off, or one that has no binlog_format (None). A log_bin
/// that cannot be read counts as on, as in `binlog_refusal`.
pub fn statement_format(log_bin: &str, binlog_format: Option<&str>) -> bool {
    log_bin != "0" && binlog_format.is_some_and(|f| f.trim().eq_ignore_ascii_case("STATEMENT"))
}

/// R14: reads `@@global.log_bin` and `@@global.binlog_format` (any account may), and says whether
/// the server refuses Chopmark's writes. A server that knows no binlog_format (MySQL error 1193,
/// an unknown system variable) does not.
pub async fn refuses_statement_format(conn: &mut Conn) -> Result<bool, WireError> {
    match rows(conn, super::sql::binlog_format().text()).await {
        Ok(found) => {
            let row = found.into_iter().next().unwrap_or_default();
            let log_bin = row.first().cloned().flatten().unwrap_or_default();
            Ok(statement_format(&log_bin, row.get(1).cloned().flatten().as_deref()))
        }
        Err(WireError::Server(e)) if e.code == 1193 => Ok(false),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r14_only_a_binary_log_on_in_statement_format_refuses() {
        // Ruling R14 (B19's own test).
        for format in ["STATEMENT", "statement", " STATEMENT "] {
            assert!(statement_format("1", Some(format)), "{format}");
            assert!(statement_format("", Some(format)), "a value that cannot be read counts as the binary log on");
            assert!(!statement_format("0", Some(format)), "the binary log off: the format does not matter");
        }
        for format in [Some("ROW"), Some("MIXED"), None] {
            assert!(!statement_format("1", format), "{format:?}");
        }
        assert!(STATEMENT_REFUSED.ends_with("binlog_format is STATEMENT.") && SET_ROW.contains("SET PERSIST binlog_format = 'ROW'"));
        assert_eq!(super::super::sql::binlog_format().text(), "SELECT @@global.log_bin, @@global.binlog_format");
    }

    #[test]
    fn read_only_and_durability_are_named_with_their_values() {
        assert_eq!(server_refusal("0", "0", "1"), None);
        assert!(server_refusal("1", "0", "1").unwrap().contains("read_only = 1"));
        assert!(server_refusal("1", "1", "1").unwrap().contains("super_read_only = 1"));
        assert!(server_refusal("0", "0", "2").unwrap().contains("innodb_flush_log_at_trx_commit = 2"));
        assert!(server_refusal("0", "0", "0").unwrap().contains("innodb_flush_log_at_trx_commit = 0"));
        let said = current_user_refusal("chopmark_reader", "chopmark_reader@localhost", "@localhost");
        assert!(said.contains("CURRENT_USER()") && said.contains("\"@localhost\"") && said.contains("chopmark_reader@localhost"), "{said}");
        // Audit M4-15: a proxy mapping is named too.
        assert!(said.contains("through a proxy"), "{said}");
    }

    #[test]
    fn m4_a_session_through_a_proxy_or_of_another_user_is_a_surprise() {
        let me = |current: &str, user: &str, proxy: Option<&str>| Identity { current: current.into(), user: user.into(), proxy_user: proxy.map(str::to_string) };
        assert_eq!(me("w@localhost", "w@localhost", None).surprise("w"), None);
        // An account at '%' matched for a login from localhost is still the account's own user.
        assert_eq!(me("w@%", "w@localhost", None).surprise("w"), None);
        assert!(me("w@localhost", "pre@localhost", Some("'pre'@'localhost'")).surprise("w").unwrap().contains("@@proxy_user"));
        assert!(me("x@localhost", "w@localhost", None).surprise("w").unwrap().contains("CURRENT_USER()"));
        assert!(me("w@localhost", "pre@localhost", None).surprise("w").is_some());
    }

    #[test]
    fn m2_6_sync_binlog_must_be_1_while_the_binary_log_is_on() {
        assert_eq!(binlog_refusal("1", "1"), None);
        assert_eq!(binlog_refusal("0", "0"), None, "binary log off: InnoDB's log decides");
        assert_eq!(binlog_refusal("0", "1000"), None);
        for v in ["0", "2", "1000"] {
            assert!(binlog_refusal("1", v).unwrap().contains(&format!("sync_binlog = {v}, not 1, while its binary log is on")));
        }
        assert!(binlog_refusal("", "").is_some(), "unreadable counts as on");
    }
}
