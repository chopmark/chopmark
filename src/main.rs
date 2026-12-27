// chopmark: review and approve an agent's exact Postgres row changes.

mod access_list;
mod agent;
mod app;
mod arena;
mod bridge;
mod canonical;
mod cli;
mod config;
// The demo makes a Postgres reached over a Unix socket.
#[cfg(unix)]
mod demo;
mod detail;
mod engine;
mod flags;
#[cfg(unix)]
mod held_folder;
mod init_common;
mod mcp;
mod model;
mod page;
mod passphrase;
#[cfg(unix)]
mod processes;
mod prompt;
mod refusal;
mod replace;
mod serve;
mod service;
mod setup;
mod store;
#[cfg(unix)]
mod shared_memory;
mod style;
mod term;
mod tls;
mod unicode_tables;
mod util;
mod view;
mod web;
#[cfg(test)]
mod separate_user_tests;
#[cfg(test)]
mod panic_hook_tests;
#[cfg(test)]
mod p2_docs_tests;
#[cfg(test)]
mod p3_docs_tests;
#[cfg(test)]
mod p2_e8_tests;
#[cfg(test)]
mod log_line_tests;
#[cfg(test)]
mod p2_addendum_tests;
#[cfg(test)]
mod s1_docs_tests;
#[cfg(test)]
mod bridge_tests;
#[cfg(test)]
mod page_states_tests;
#[cfg(test)] mod m7_docs_tests;
#[cfg(test)] mod r8_docs_tests;
#[cfg(test)]
mod message_docs_tests;
#[cfg(test)]
mod r7_docs_tests;
#[cfg(test)]
mod record_docs_tests;
#[cfg(test)]
mod demo_docs_tests;
#[cfg(test)]
mod record_digest_tests;
#[cfg(all(test, target_os = "macos"))]
mod acl_tests;

// The Postgres modules keep their old paths (crate::pg, crate::catalog, ...) after their
// move into src/engine/postgres/ (plan step R2).
pub(crate) use engine::postgres::sql;
#[cfg(feature = "postgres")]
pub(crate) use engine::postgres::{apply, catalog, defaults, marker, pg, preview, privileges, read, rows};

use cli::{UsageError, parse, port, positive};
use std::path::PathBuf;
use term::{Printer, Program, Refusal};

fn os_user() -> String {
    std::env::var("USER").or_else(|_| std::env::var("USERNAME")).or_else(|_| std::env::var("LOGNAME")).unwrap_or_else(|_| "unknown".into())
}

/// How the person started Chopmark, for the commands it prints (design sections 15.3
/// and 25): the npm launcher's words when it gives them in CHOPMARK_INVOKED_AS (one of
/// a fixed set); else `chopmark` when the first `chopmark` on PATH is this program;
/// else its path from the current folder when it is under it; else its absolute path.
fn program_name(argv0: Option<&std::ffi::OsString>) -> Program {
    let invoked_as = std::env::var("CHOPMARK_INVOKED_AS").ok();
    let exe = std::env::current_exe().ok();
    let path = match &exe {
        Some(path) => path.to_string_lossy().into_owned(),
        None => argv0.map_or_else(|| "chopmark".into(), |a| a.to_string_lossy().into_owned()),
    };
    let on_path = exe.as_deref().is_some_and(first_on_path_is);
    let cwd = std::env::current_dir().ok();
    Program::from(invoked_as.as_deref(), Some(&path), on_path, cwd.as_deref())
}

/// Whether the `chopmark` a shell would run from PATH is this program.
fn first_on_path_is(exe: &std::path::Path) -> bool {
    let Some(paths) = std::env::var_os("PATH") else { return false };
    let Ok(me) = std::fs::canonicalize(exe) else { return false };
    for dir in std::env::split_paths(&paths).filter(|d| !d.as_os_str().is_empty()) {
        let candidate = dir.join("chopmark");
        if std::fs::metadata(&candidate).is_ok_and(|m| runnable(&m)) {
            return std::fs::canonicalize(&candidate).is_ok_and(|found| found == me);
        }
    }
    false
}

#[cfg(unix)]
fn runnable(m: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    m.is_file() && m.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn runnable(m: &std::fs::Metadata) -> bool {
    m.is_file()
}

enum Failure {
    Usage(UsageError),
    Error(Refusal),
}

impl From<Refusal> for Failure {
    fn from(r: Refusal) -> Failure {
        Failure::Error(r)
    }
}

impl From<UsageError> for Failure {
    fn from(e: UsageError) -> Failure {
        Failure::Usage(e)
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// The usage error for a command line that is not repeated: one that is not text, or that names
/// `mcp` (Addendum 2 of the stdio bridge's rulings, H2).
const NOT_REPEATED: &str = "Chopmark does not understand this command line. It is not repeated here, in case it holds the agent token.";

/// The arguments after the program, read without converting them first: no argument is ever
/// printed where it could be the agent token, and none that is not text makes the program fail.
async fn run(argv: Vec<std::ffi::OsString>, program: &Program, arenas: arena::Arenas) -> Result<i32, Failure> {
    let args = argv.get(1..).unwrap_or(&[]);
    // The stdio bridge takes its own arguments, before the general parser, so that none of them is
    // ever repeated in a message: one could be the agent token (rulings S1-2 and H2).
    if args.first().is_some_and(|c| c == "mcp") {
        return bridge::command(&args[1..], &program.command).await.map_err(|stop| match stop {
            bridge::Stop::Usage(message) => Failure::Usage(UsageError(message)),
            bridge::Stop::Refused(sentence) => Failure::Error(sentence.into()),
        });
    }
    let Some(args) = args.iter().map(|a| a.to_str().map(str::to_string)).collect::<Option<Vec<String>>>() else {
        return Err(UsageError(NOT_REPEATED.into()).into());
    };
    if args.iter().any(|a| bridge::names_token(a)) {
        return Err(UsageError(bridge::USAGE_TOKEN.into()).into());
    }
    let names_mcp = args.iter().any(|a| a == "mcp");
    match general(args, program, arenas).await {
        Err(Failure::Usage(_)) if names_mcp => Err(UsageError(NOT_REPEATED.into()).into()),
        other => other,
    }
}

/// Every command but `mcp`, with the general parser.
async fn general(args: Vec<String>, program: &Program, arenas: arena::Arenas) -> Result<i32, Failure> {
    // Before anything reads a variable of Chopmark's: the demo uses none (ruling R-DEMO-2).
    if args.first().is_some_and(|c| c == "demo") {
        return demo_command(&args[1..]).await;
    }
    let parsed = parse(&args)?;
    let dir = match parsed.single("dir")? {
        Some(d) => config::absolute(&PathBuf::from(d)),
        None => config::default_dir(),
    };
    match parsed.command.as_str() {
        "help" | "--help" | "-h" => {
            Printer::out().lines(&cli::help(env!("CARGO_PKG_VERSION"), &program.name));
            Ok(0)
        }
        "version" | "--version" => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(0)
        }
        "init" => {
            if parsed.single("dir")?.is_none()
                && let Some(why) = config::default_dir_has_another_name(&dir, "init").or_else(|| config::default_dir_is_a_link(&dir, "init"))
            {
                return Err(Failure::Error(why.into()));
            }
            let client = parsed.single("client")?;
            if client.as_deref().is_some_and(|c| c != "claude") {
                return Err(UsageError("--client supports only \"claude\" in this version.".into()).into());
            }
            let port_value = port(parsed.single("port")?, "--port")?;
            let retention = positive(parsed.single("retention-days")?, "--retention-days")?;
            let actions = if parsed.has("actions") { Some(cli::actions(&parsed.list("actions"))?) } else { None };
            let options = init_common::InitOptions {
                dir,
                cwd: std::env::current_dir().map_err(|e| Failure::Error(format!("Could not read the current directory: {e}").into()))?,
                database_url: env_nonempty("CHOPMARK_DATABASE_URL"),
                passphrase: env_nonempty("CHOPMARK_PASSPHRASE"),
                tables: if parsed.has("tables") { Some(parsed.list("tables")) } else { None },
                role_prefix: parsed.single("role-prefix")?.unwrap_or_else(|| "chopmark".into()),
                port: port_value.unwrap_or(config::DEFAULT_PORT),
                approver: parsed.single("approver")?.unwrap_or_else(os_user),
                retention_days: retention.unwrap_or(config::DEFAULT_RETENTION_DAYS),
                client,
                client_config: parsed.single("client-config")?,
                apply: parsed.flag("apply"),
                replace: parsed.flag("replace"),
                actions: actions.unwrap_or_else(|| model::Action::ALL.to_vec()),
                program: program.clone(),
            };
            Ok(init_common::run_init(options, &prompt::Io::console()).await)
        }
        "serve" => {
            if parsed.single("dir")?.is_none()
                && let Some(why) = config::default_dir_has_another_name(&dir, "serve").or_else(|| config::default_dir_is_a_link(&dir, "serve"))
            {
                return Err(Failure::Error(why.into()));
            }
            let chosen = port(parsed.single("port")?.or_else(|| env_nonempty("CHOPMARK_PORT")), "--port")?;
            serve::serve(&dir, chosen, program, arenas).await?;
            Ok(0)
        }
        other => Err(UsageError(format!("Unknown command {}.", refusal::json_string(other))).into()),
    }
}

/// `chopmark demo`: its options are read first, so that a usage error comes before any refusal.
async fn demo_command(args: &[String]) -> Result<i32, Failure> {
    let (pg_bin, port) = cli::demo_options(args)?;
    #[cfg(unix)]
    return Ok(demo::run(demo::Options { pg_bin: pg_bin.map(PathBuf::from), port }).await?);
    #[cfg(not(unix))]
    {
        let _ = (pg_bin, port);
        Err(Failure::Error("chopmark demo runs on macOS and Linux only.".into()))
    }
}

fn main() {
    // First, before any thread starts: on Linux with glibc, glibc's malloc keeps one arena.
    let arenas = arena::limit_to_one();
    let argv: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let program = program_name(argv.first());
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().expect("a tokio runtime");
    let code = match runtime.block_on(run(argv, &program, arenas)) {
        Ok(code) => code,
        Err(Failure::Usage(e)) => {
            // Exit code 2 and the "chopmark:" prefix are the contract (interface section 1).
            Printer::err().lines(&term::error(&e.0, &format!("Run \"{} help\" for usage.", program.command)));
            2
        }
        Err(Failure::Error(Refusal(lines))) => {
            Printer::err().lines(&lines);
            1
        }
    };
    runtime.shutdown_timeout(std::time::Duration::from_millis(200));
    std::process::exit(code);
}
