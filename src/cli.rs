// The command line (interface section 1). The grammar is small and its error
// texts are part of the contract, so it is parsed here directly.

use std::collections::BTreeSet;

pub const USAGE: &str = "chopmark {VERSION}: review and approve an agent's exact Postgres row changes.

Usage:
  chopmark init  [options]   set up roles, the chopmark schema, the passphrase and the configuration
  chopmark serve [options]   serve the MCP endpoint and the review page on localhost
  chopmark help | version

Common options:
  --dir <path>                       data directory (default ./.chopmark, or CHOPMARK_DIR)

init options:
  --tables <schema.table,...>        tables to give Chopmark (otherwise asked)
  --role-prefix <name>               names the roles <name>_reader and <name>_writer (default chopmark)
  --port <n>                         port for serve (default 7420)
  --approver <label>                 name recorded on receipts (default: your user name)
  --retention-days <n>               keep decided changes this long (default 30)
  --client claude                    write the MCP client configuration for Claude Code
  --client-config <path>             where to write it (default ./.mcp.json)
  --actions <update,insert,delete>   the changes the writer may make (default: each one the table supports)
  --apply                            run the SQL without asking you to type \"apply\"
  --replace                          set up again over an existing configuration

serve options:
  --port <n>                         port (default: the one chosen at init, or CHOPMARK_PORT)

Environment:
  CHOPMARK_DATABASE_URL   connection string for init (otherwise a hidden prompt)
  CHOPMARK_PASSPHRASE     approval passphrase for init (otherwise a hidden prompt)
  CHOPMARK_DIR            data directory
  CHOPMARK_PORT           port for serve
  CHOPMARK_LIMIT_*        override a limit, for example CHOPMARK_LIMIT_MAX_ROWS=100

In this release Chopmark updates, inserts and deletes rows of plain tables, one kind of
change at a time. A table with a trigger that runs on an action cannot take that action;
an unlogged table, a table in an inheritance tree, or a table where code Chopmark cannot
show runs when a row is written can be read but not changed. A delete is refused when
another table's key would cascade, or would tell about rows the agent cannot read. A
database on another machine is reached only with sslmode=verify-full.
";

#[derive(Debug, PartialEq)]
pub struct UsageError(pub String);

const VALUE_OPTIONS: [&str; 9] = ["dir", "tables", "role-prefix", "port", "approver", "retention-days", "client", "client-config", "actions"];
const FLAG_OPTIONS: [&str; 2] = ["apply", "replace"];

/// Options of earlier builds that this release refuses by name, each with the reason
/// (design section 21.2). They are not parsed: nothing they asked for exists any more.
const REMOVED_OPTIONS: [(&str, &str); 4] = [
    ("acknowledge-trigger", "changing a table with a trigger that runs on update is"),
    ("automatic", "changing a table whose columns a trigger sets on update is"),
    ("accept-unseen-effects", "changing a table where code Chopmark cannot show runs on update is"),
    (
        "allow-unencrypted-remote-database",
        "a database on another machine is reached only with sslmode=verify-full, and an unencrypted connection to one is",
    ),
];

#[derive(Debug, Default)]
pub struct Parsed {
    pub command: String,
    /// Every value option as given, in order.
    pub values: Vec<(String, String)>,
    pub flags: BTreeSet<String>,
}

pub fn parse(argv: &[String]) -> Result<Parsed, UsageError> {
    let mut parsed = Parsed { command: argv.first().cloned().unwrap_or_else(|| "help".into()), ..Parsed::default() };
    let rest = argv.get(1..).unwrap_or(&[]);
    let mut i = 0;
    while i < rest.len() {
        let arg = &rest[i];
        let Some(option) = arg.strip_prefix("--") else {
            return Err(UsageError(format!("Unexpected argument {}.", crate::preview::json_string(arg))));
        };
        let (name, inline) = match option.split_once('=') {
            Some((n, v)) => (n.to_string(), Some(v.to_string())),
            None => (option.to_string(), None),
        };
        if let Some((_, why)) = REMOVED_OPTIONS.iter().find(|(removed, _)| *removed == name) {
            return Err(UsageError(format!("The option --{name} was removed: {why} not supported in this release.")));
        }
        if FLAG_OPTIONS.contains(&name.as_str()) {
            if inline.is_some() {
                return Err(UsageError(format!("--{name} takes no value.")));
            }
            parsed.flags.insert(name);
        } else if VALUE_OPTIONS.contains(&name.as_str()) {
            let value = match inline {
                Some(v) => v,
                None => {
                    i += 1;
                    rest.get(i).cloned().ok_or_else(|| UsageError(format!("--{name} needs a value.")))?
                }
            };
            parsed.values.push((name, value));
        } else {
            return Err(UsageError(format!("Unknown option --{name}.")));
        }
        i += 1;
    }
    Ok(parsed)
}

impl Parsed {
    pub fn has(&self, name: &str) -> bool {
        self.values.iter().any(|(n, _)| n == name)
    }

    /// A list option: comma-separated, repeatable; empty items dropped.
    pub fn list(&self, name: &str) -> Vec<String> {
        self.values
            .iter()
            .filter(|(n, _)| n == name)
            .flat_map(|(_, v)| v.split(',').map(|x| x.trim().to_string()).collect::<Vec<_>>())
            .filter(|x| !x.is_empty())
            .collect()
    }

    pub fn single(&self, name: &str) -> Result<Option<String>, UsageError> {
        let all: Vec<&String> = self.values.iter().filter(|(n, _)| n == name).map(|(_, v)| v).collect();
        if all.len() > 1 {
            return Err(UsageError(format!("--{name} was given more than once.")));
        }
        Ok(all.first().map(|v| v.to_string()))
    }

    pub fn flag(&self, name: &str) -> bool {
        self.flags.contains(name)
    }
}

/// The actions --actions names (design section 23, D2): update, insert and delete, each
/// at most once, at least one.
pub fn actions(list: &[String]) -> Result<Vec<crate::model::Action>, UsageError> {
    let mut out: Vec<crate::model::Action> = Vec::new();
    for name in list {
        let Some(action) = crate::model::Action::parse(name) else {
            return Err(UsageError(format!(
                "--actions takes update, insert and delete, separated by commas; {} is not one of them.",
                crate::preview::json_string(name)
            )));
        };
        if out.contains(&action) {
            return Err(UsageError(format!("--actions names {} twice.", action.as_str())));
        }
        out.push(action);
    }
    if out.is_empty() {
        return Err(UsageError("--actions needs at least one of update, insert and delete.".into()));
    }
    out.sort();
    Ok(out)
}

pub fn positive(text: Option<String>, name: &str) -> Result<Option<u64>, UsageError> {
    let Some(text) = text else { return Ok(None) };
    match text.parse::<u64>() {
        Ok(n) if n > 0 && text.bytes().all(|c| c.is_ascii_digit()) => Ok(Some(n)),
        _ => Err(UsageError(format!("{name} must be a positive whole number."))),
    }
}

pub fn port(text: Option<String>, name: &str) -> Result<Option<u16>, UsageError> {
    match positive(text, name)? {
        None => Ok(None),
        Some(n) if n <= 65535 => Ok(Some(n as u16)),
        Some(_) => Err(UsageError(format!("{name} must be at most 65535."))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn values_take_both_forms_and_lists_repeat() {
        let p = parse(&args(&["init", "--tables", "public.a, public.b", "--tables=public.c", "--port=7999", "--apply"])).unwrap();
        assert_eq!(p.command, "init");
        assert_eq!(p.list("tables"), vec!["public.a", "public.b", "public.c"]);
        assert_eq!(p.single("port").unwrap().as_deref(), Some("7999"));
        assert!(p.flag("apply") && !p.flag("replace"));
        assert_eq!(p.list("approver"), Vec::<String>::new());
    }

    #[test]
    fn usage_errors_are_named() {
        assert_eq!(parse(&args(&["init", "--nope"])).unwrap_err().0, "Unknown option --nope.");
        assert_eq!(parse(&args(&["init", "--dir"])).unwrap_err().0, "--dir needs a value.");
        assert_eq!(parse(&args(&["init", "--apply=yes"])).unwrap_err().0, "--apply takes no value.");
        assert_eq!(parse(&args(&["init", "stray"])).unwrap_err().0, "Unexpected argument \"stray\".");
        let twice = parse(&args(&["serve", "--port", "1", "--port", "2"])).unwrap();
        assert_eq!(twice.single("port").unwrap_err().0, "--port was given more than once.");
    }

    #[test]
    fn removed_options_are_refused_by_name_with_the_reason() {
        // Design section 21.2: each is refused by name, in either form, and the
        // message says it is not supported in this release.
        for (option, reason) in [
            ("--acknowledge-trigger", "a trigger that runs on update"),
            ("--automatic", "a trigger sets"),
            ("--accept-unseen-effects", "code Chopmark cannot show"),
            ("--allow-unencrypted-remote-database", "sslmode=verify-full"),
        ] {
            let inline = format!("{option}=public.t.x");
            for argv in [vec!["init", option, "public.t.x"], vec!["init", "--tables", "public.t", inline.as_str()], vec!["serve", option]] {
                let message = parse(&args(&argv)).unwrap_err().0;
                assert!(message.starts_with(&format!("The option {option} was removed: ")), "{argv:?}: {message}");
                assert!(message.contains(reason), "{argv:?}: {message}");
                assert!(message.ends_with("not supported in this release."), "{argv:?}: {message}");
            }
        }
        // The help text no longer offers them.
        for option in ["--acknowledge-trigger", "--automatic", "--accept-unseen-effects", "--allow-unencrypted-remote-database"] {
            assert!(!USAGE.contains(option), "{option}");
        }
    }

    #[test]
    fn numbers_and_ports_are_checked() {
        assert_eq!(port(Some("7420".into()), "--port").unwrap(), Some(7420));
        assert_eq!(port(Some("65536".into()), "--port").unwrap_err().0, "--port must be at most 65535.");
        for bad in ["0", "-1", "7e3", "", " 1"] {
            assert!(positive(Some(bad.into()), "--retention-days").is_err(), "{bad:?}");
        }
        assert_eq!(parse(&args(&[])).unwrap().command, "help");
    }
}
