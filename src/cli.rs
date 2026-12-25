// The command line (interface section 1). The grammar is small and its error
// texts are part of the contract, so it is parsed here directly.

use crate::term::{Line, columns, row, wrap};
use std::collections::BTreeSet;

/// The help text (`chopmark help`), as lines for the terminal (design section 25):
/// headings, then rows of two columns, each line at most 80 columns. `name` is how
/// the person runs Chopmark ("chopmark", or the npm launcher's words).
pub fn help(version: &str, name: &str) -> Vec<Line> {
    // One left column for every section of options and variables, as wide as the widest.
    let rows = |list: &[(&str, &str)]| list.iter().flat_map(|(a, b)| row(2, a, b, 22)).collect::<Vec<_>>();
    let mut out = vec![
        Line::heading(format!("Chopmark {version}")),
        Line::plain("Review and approve an agent's exact Postgres row changes."),
        Line::blank(),
        Line::heading("Usage"),
    ];
    let usage = [
        (format!("{name} init [options]"), "set Chopmark up: roles, schema, passphrase".to_string()),
        (format!("{name} serve [options]"), "serve the MCP endpoint and the review page".to_string()),
        (format!("{name} mcp [options]"), "connect an agent over stdio to a running serve".to_string()),
        (format!("{name} demo [options]"), "try it on a throwaway database".to_string()),
        (format!("{name} help"), "this help (also --help, -h)".to_string()),
        (format!("{name} version"), "the version (also --version)".to_string()),
    ];
    // The left column leaves room for the widest right text on one line of 78 columns (two spaces
    // before, three between). With the npm launcher's longer name, a left text wider than that
    // is followed by its right text whole, and no row wraps.
    let widest_right = usage.iter().map(|(_, r)| crate::term::width(r)).max().unwrap_or(0);
    out.extend(columns(2, &usage, 78usize.saturating_sub(2 + 3 + widest_right)));
    out.extend([Line::blank(), Line::heading("Options for init and serve")]);
    out.extend(rows(&[("--dir <path>", "data directory (default ./.chopmark)")]));
    out.extend([Line::blank(), Line::heading("Options for init")]);
    out.extend(rows(&[
        ("--tables <list>", "tables to give Chopmark, as schema.table (or asked)"),
        ("--actions <list>", "update,insert,delete or fewer (default: all three)"),
        ("--role-prefix <name>", "roles <name>_reader and _writer (default chopmark)"),
        ("--port <n>", "port for serve (default 7420)"),
        ("--approver <label>", "name recorded on receipts (default: your user name)"),
        ("--retention-days <n>", "keep decided changes this many days (default 30)"),
        ("--client claude", "write the MCP client configuration for Claude Code"),
        ("--client-config <path>", "where to write it (default ./.mcp.json)"),
        ("--apply", "run the SQL without asking you to type \"apply\""),
        ("--replace", "set up again over an existing configuration"),
    ]));
    out.extend([Line::blank(), Line::heading("Options for serve")]);
    out.extend(rows(&[("--port <n>", "port (default: CHOPMARK_PORT, else init's port)")]));
    // The stdio bridge (ruling S1-10). It takes this one option, parsed apart (bridge.rs).
    out.extend([Line::blank(), Line::heading("Options for mcp")]);
    out.extend(rows(&[("--url <address>", "serve's MCP address (default: CHOPMARK_MCP_URL)")]));
    // The demo's two options are read apart too (`demo_options`).
    out.extend([Line::blank(), Line::heading("Options for demo")]);
    out.extend(rows(&[
        ("--pg-bin <folder>", "folder of the Postgres programs (default: searched)"),
        ("--port <n>", "port (default: the first free one, 7421 to 7430)"),
    ]));
    out.extend([Line::blank(), Line::heading("Environment")]);
    out.extend(rows(&[
        ("CHOPMARK_DATABASE_URL", "connection string for init (else asked, hidden)"),
        ("CHOPMARK_PASSPHRASE", "approval passphrase for init (else asked, hidden)"),
        ("CHOPMARK_DIR", "data directory"),
        ("CHOPMARK_PORT", "port for serve"),
        ("CHOPMARK_MCP_URL", "serve's address for mcp (default port 7420)"),
        ("CHOPMARK_AGENT_TOKEN", "agent token for mcp (never as an argument)"),
        ("CHOPMARK_AGENT_TOKEN_FILE", "a file that holds the agent token, for mcp"),
        ("CHOPMARK_LIMIT_*", "override a limit: CHOPMARK_LIMIT_MAX_ROWS=100"),
        ("NO_COLOR", "no bold or green in the terminal"),
    ]));
    out.extend([Line::blank(), Line::heading("In this release")]);
    out.extend(wrap(
        "Chopmark updates, inserts and deletes rows of plain tables, one kind of change at a time. A table with a trigger that runs on an action cannot take that action; an unlogged table, a table in an inheritance tree, or a table where code Chopmark cannot show runs when a row is written can be read but not changed. A delete is refused when another table's key would cascade, or would tell about rows the agent cannot read. A database on another machine is reached only with sslmode=verify-full.",
        2,
        2,
    ));
    // Which engines this build was made with (plan section 4).
    out.extend(wrap(&format!("Databases this build supports: {}.", crate::engine::built_in().join(", ")), 2, 2));
    out
}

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
            return Err(UsageError(format!("Unexpected argument {}.", crate::refusal::json_string(arg))));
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

/// The arguments of `chopmark demo` (ruling R-DEMO-1): `--pg-bin <folder>` and `--port <n>`, each at
/// most once. Anything else is refused by name, so that nobody thinks the demo used a data
/// directory or a database of theirs. A connection string that names a user is not repeated.
pub fn demo_options(args: &[String]) -> Result<(Option<String>, Option<u16>), UsageError> {
    let mut given = Parsed::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((n, v)) if arg.starts_with("--") => (n, Some(v.to_string())),
            _ => (arg.as_str(), None),
        };
        let Some(option) = name.strip_prefix("--").filter(|n| ["pg-bin", "port"].contains(n)) else {
            let shown = if name.starts_with("--") {
                name.to_string()
            } else if name.contains("://") && name.contains('@') {
                "a connection string".to_string()
            } else {
                crate::refusal::json_string(name)
            };
            return Err(UsageError(format!(
                "chopmark demo does not take {shown}. It only makes a new throwaway folder with a database of its own, and takes only --pg-bin <folder> and --port <n>."
            )));
        };
        let value = inline.or_else(|| rest.next().cloned()).filter(|v| !v.is_empty());
        given.values.push((option.to_string(), value.ok_or_else(|| UsageError(format!("{name} needs a value.")))?));
    }
    Ok((given.single("pg-bin")?, port(given.single("port")?, "--port")?))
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
                crate::refusal::json_string(name)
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
    fn the_demo_takes_its_two_options_and_refuses_any_other_by_name() {
        assert_eq!(demo_options(&[]).unwrap(), (None, None));
        assert_eq!(demo_options(&args(&["--port=7500", "--pg-bin", "/a b"])).unwrap(), (Some("/a b".into()), Some(7500)));
        let refused = |list: &[&str]| demo_options(&args(list)).unwrap_err().0;
        assert!(refused(&["--dir=/secret/place"]).starts_with("chopmark demo does not take --dir. It only makes a new throwaway folder"));
        assert_eq!(refused(&["--port"]), "--port needs a value.");
        assert_eq!(refused(&["--pg-bin="]), "--pg-bin needs a value.");
        // A connection string can hold a password.
        let said = refused(&["postgres://me:secret@localhost/x"]);
        assert!(said.contains("a connection string") && !said.contains("secret"), "{said}");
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
        let text = crate::term::render(&help(env!("CARGO_PKG_VERSION"), "chopmark"), crate::term::Style::PLAIN);
        for option in ["--acknowledge-trigger", "--automatic", "--accept-unseen-effects", "--allow-unencrypted-remote-database"] {
            assert!(!text.contains(option), "{option}");
        }
    }

    #[test]
    fn help_fits_80_columns_and_names_the_program_as_it_was_started() {
        for name in ["chopmark", "npx chopmark"] {
            let text = crate::term::render(&help(env!("CARGO_PKG_VERSION"), name), crate::term::Style::PLAIN);
            assert!(text.starts_with(&format!("Chopmark {}\n", env!("CARGO_PKG_VERSION"))), "{text}");
            assert!(text.contains(&format!("\n  {name} init [options]")), "{text}");
            // Every option and variable fits on one line at 78 columns: no word is left alone.
            for line in text.lines() {
                assert!(line.chars().count() <= 78, "{} columns: {line}", line.chars().count());
            }
            // Which databases this build supports, on a line of its own (plan section 4).
            // The engines of this build: PostgreSQL alone by default, with MySQL when its feature is on,
            // named as a preview (ruling R8 of the owner's decisions, 21 December 2026; it said "MySQL").
            let supported = if cfg!(feature = "mysql") { "PostgreSQL, MySQL (preview)" } else { "PostgreSQL" };
            assert!(text.ends_with(&format!("\n  Databases this build supports: {supported}.\n")), "{text}");
            let before_release = text.split("In this release").next().unwrap();
            assert!(!before_release.lines().any(|l| l.starts_with("      ")), "a help row wrapped: {before_release}");
            for option in VALUE_OPTIONS.iter().chain(FLAG_OPTIONS.iter()) {
                assert!(text.contains(&format!("--{option}")), "help does not list --{option}");
            }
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
