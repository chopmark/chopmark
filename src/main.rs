// chopmark: review and approve an agent's exact Postgres row changes.

mod apply;
mod canonical;
mod catalog;
mod cli;
mod config;
mod init;
mod marker;
mod mcp;
mod model;
mod page;
mod passphrase;
mod pg;
mod preview;
mod privileges;
mod prompt;
mod read;
mod replace;
mod rows;
mod serve;
mod service;
mod sql;
mod store;
mod tls;
mod util;
mod view;
mod web;

use cli::{USAGE, UsageError, parse, port, positive};
use std::path::PathBuf;

fn os_user() -> String {
    std::env::var("USER").or_else(|_| std::env::var("USERNAME")).or_else(|_| std::env::var("LOGNAME")).unwrap_or_else(|_| "unknown".into())
}

/// The program's absolute path, for commands printed to be run as they are
/// (design section 15.3). When it cannot be found, the name as it was started.
fn program_name(argv0: Option<&String>) -> String {
    match std::env::current_exe() {
        Ok(path) => path.to_string_lossy().into_owned(),
        Err(_) => argv0.cloned().unwrap_or_else(|| "chopmark".into()),
    }
}

enum Failure {
    Usage(UsageError),
    Error(String),
}

impl From<UsageError> for Failure {
    fn from(e: UsageError) -> Failure {
        Failure::Usage(e)
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

async fn run(argv: Vec<String>) -> Result<i32, Failure> {
    let program = program_name(argv.first());
    let parsed = parse(argv.get(1..).unwrap_or(&[]))?;
    let dir_given = parsed.single("dir")?;
    let dir = match &dir_given {
        Some(d) => config::absolute(&PathBuf::from(d)),
        None => config::default_dir(),
    };
    match parsed.command.as_str() {
        "help" | "--help" | "-h" => {
            print!("{}", USAGE.replace("{VERSION}", env!("CARGO_PKG_VERSION")));
            Ok(0)
        }
        "version" | "--version" => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(0)
        }
        "init" => {
            let client = parsed.single("client")?;
            if client.as_deref().is_some_and(|c| c != "claude") {
                return Err(UsageError("--client supports only \"claude\" in this version.".into()).into());
            }
            let port_value = port(parsed.single("port")?, "--port")?;
            let retention = positive(parsed.single("retention-days")?, "--retention-days")?;
            let mut repeat = Vec::new();
            for name in ["role-prefix", "port", "approver", "retention-days", "client", "client-config"] {
                if let Some(v) = parsed.single(name)? {
                    repeat.push((name.to_string(), v));
                }
            }
            let options = init::InitOptions {
                dir,
                dir_given,
                cwd: std::env::current_dir().map_err(|e| Failure::Error(format!("Could not read the current directory: {e}")))?,
                database_url: env_nonempty("CHOPMARK_DATABASE_URL"),
                passphrase: env_nonempty("CHOPMARK_PASSPHRASE"),
                tables: if parsed.has("tables") { Some(parsed.list("tables")) } else { None },
                automatic: parsed.list("automatic"),
                acknowledge_triggers: parsed.list("acknowledge-trigger"),
                accept_unseen_effects: parsed.list("accept-unseen-effects"),
                role_prefix: parsed.single("role-prefix")?.unwrap_or_else(|| "chopmark".into()),
                port: port_value.unwrap_or(config::DEFAULT_PORT),
                approver: parsed.single("approver")?.unwrap_or_else(os_user),
                retention_days: retention.unwrap_or(config::DEFAULT_RETENTION_DAYS),
                client,
                client_config: parsed.single("client-config")?,
                apply: parsed.flag("apply"),
                replace: parsed.flag("replace"),
                allow_unencrypted_remote: parsed.flag("allow-unencrypted-remote-database"),
                program,
                repeat,
            };
            Ok(init::run_init(options, &prompt::Io::console()).await)
        }
        "serve" => {
            let chosen = port(parsed.single("port")?.or_else(|| env_nonempty("CHOPMARK_PORT")), "--port")?;
            serve::serve(&dir, chosen).await.map_err(Failure::Error)?;
            Ok(0)
        }
        other => Err(UsageError(format!("Unknown command {}.", preview::json_string(other))).into()),
    }
}

fn main() {
    let argv: Vec<String> = std::env::args().collect();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().expect("a tokio runtime");
    let code = match runtime.block_on(run(argv)) {
        Ok(code) => code,
        Err(Failure::Usage(e)) => {
            eprintln!("chopmark: {}\nRun \"chopmark help\" for usage.", e.0);
            2
        }
        Err(Failure::Error(message)) => {
            eprintln!("chopmark: {message}");
            1
        }
    };
    runtime.shutdown_timeout(std::time::Duration::from_millis(200));
    std::process::exit(code);
}
