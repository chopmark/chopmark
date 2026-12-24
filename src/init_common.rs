// chopmark init, the parts every engine shares (plan step R7): the options, how a path
// and the next commands are said, the run and its errors, the terminal's columns and notes,
// the MCP client file and git. The Postgres flow is in engine/postgres/init.rs; each engine's
// init is built from these.

use crate::config::{Config, TableSettings, write_atomic, write_new_private};
use crate::prompt::Io;
use crate::term::{Line, Printer, Program, Refusal, wrap};
use crate::util::shell_word;
use std::path::{Path, PathBuf};

pub struct InitOptions {
    pub dir: PathBuf,
    pub cwd: PathBuf,
    pub database_url: Option<String>,
    pub passphrase: Option<String>,
    pub tables: Option<Vec<String>>,
    pub role_prefix: String,
    pub port: u16,
    pub approver: String,
    pub retention_days: u64,
    pub client: Option<String>,
    pub client_config: Option<String>,
    pub apply: bool,
    pub replace: bool,
    /// The actions the writer may take (--actions; design section 23, D2): each is
    /// granted on a table only when the table supports it.
    pub actions: Vec<crate::model::Action>,
    /// How the person started Chopmark, for printing commands that work as printed.
    pub program: Program,
}

/// A path as the person reads it: from the folder init runs in when it is inside it
/// (`.chopmark/config.json`), else whole.
pub fn shown_path(path: &Path, cwd: &Path) -> String {
    crate::term::relative_to(path, cwd).unwrap_or_else(|| path.display().to_string())
}

/// Whether the data directory is the default one, `./.chopmark` (real paths compared).
pub(crate) fn default_dir(options: &InitOptions) -> bool {
    crate::term::relative_to(&options.dir, &options.cwd).as_deref() == Some(".chopmark")
}

/// The commands the review app's Setup pages give (design section 26.13), for a Chopmark
/// that is set up already and serving on `port` from the folder `cwd`: init again for
/// Claude Code (it writes .mcp.json with a new agent token; --replace, since the setup is
/// there; the same data directory, tables and roles, and this port, so the settings it writes
/// reach this serve), and init again to change the rules. Neither holds a secret: the
/// connection string, the passphrase and the token are asked for or made by init itself.
///
/// The page invites the person to paste the command into a terminal (design section 26.14,
/// audit D1). A table whose schema or name holds a character the terminal shows as a token,
/// one that does not show or a look-alike letter (`page::needs_plain_tokens`) could act on
/// the terminal when pasted, or make the command read differently from what is copied, so
/// then the command names no table at all and init asks which tables to give Chopmark, as
/// it already does for a name `--tables` cannot carry. `asks_tables` says so.
pub(crate) fn setup_commands(program: &Program, dir: &Path, cwd: &Path, config: &Config, port: u16) -> crate::setup::Commands {
    let role_prefix = config.roles.reader.strip_suffix("_reader").filter(|p| config.roles.writer == format!("{p}_writer")).unwrap_or("chopmark").to_string();
    let options = InitOptions {
        dir: dir.to_path_buf(),
        cwd: cwd.to_path_buf(),
        database_url: None,
        passphrase: None,
        tables: None,
        role_prefix,
        port,
        approver: config.approver_label.clone(),
        retention_days: config.retention_days,
        client: Some("claude".into()),
        client_config: None,
        apply: false,
        replace: true,
        actions: crate::model::Action::ALL.to_vec(),
        program: program.clone(),
    };
    let unsafe_name = config.tables.iter().any(|t| crate::page::needs_plain_tokens(&t.schema) || crate::page::needs_plain_tokens(&t.name));
    let tables: &[TableSettings] = if unsafe_name { &[] } else { &config.tables };
    let connect = next_init_command(&options, tables);
    // Whether the command leaves the tables to init's question: a name it may not carry, or
    // one --tables cannot (next_init_command's own rule), with tables chosen.
    let asks_tables = !config.tables.is_empty() && connect == next_init_command(&options, &[]);
    let mut change = vec![program.command.clone(), "init".to_string(), "--replace".to_string()];
    if !default_dir(&options) {
        change.push("--dir".into());
        change.push(shell_word(&shown_path(dir, cwd)));
    }
    crate::setup::Commands { init: format!("{} init", program.command), connect, change: change.join(" "), asks_tables }
}

/// The init command to run again, with the options of this run. The connection string
/// is not printed: it may hold a password, and comes from CHOPMARK_DATABASE_URL or the
/// prompt.
pub(crate) fn next_init_command(options: &InitOptions, tables: &[TableSettings]) -> String {
    let quote = shell_word;
    // Options at their defaults are left out; --dir only when it is not ./.chopmark.
    let mut parts = vec![options.program.command.clone(), "init".to_string()];
    if !default_dir(options) {
        parts.push("--dir".into());
        parts.push(quote(&shown_path(&options.dir, &options.cwd)));
    }
    // --tables takes schema.table with no dot or comma inside a name; other names are
    // asked again.
    if !tables.is_empty() && tables.iter().all(|t| ![&t.schema, &t.name].iter().any(|x| x.contains('.') || x.contains(',') || x.is_empty())) {
        parts.push("--tables".into());
        parts.push(quote(&tables.iter().map(|t| format!("{}.{}", t.schema, t.name)).collect::<Vec<_>>().join(",")));
    }
    if options.role_prefix != "chopmark" {
        parts.push("--role-prefix".into());
        parts.push(quote(&options.role_prefix));
    }
    if options.port != crate::config::DEFAULT_PORT {
        parts.push("--port".into());
        parts.push(options.port.to_string());
    }
    if options.actions.len() != crate::model::Action::ALL.len() {
        parts.push("--actions".into());
        parts.push(options.actions.iter().map(|a| a.as_str()).collect::<Vec<_>>().join(","));
    }
    if let Some(client) = &options.client {
        parts.push("--client".into());
        parts.push(quote(client));
    }
    if let Some(path) = &options.client_config {
        parts.push("--client-config".into());
        parts.push(quote(&shown_path(&options.cwd.join(path), &options.cwd)));
    }
    if options.replace {
        parts.push("--replace".into());
    }
    parts.join(" ")
}

/// Set once init has printed its title: an error after it starts after a blank line.
pub(crate) static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Set once the heading Database is printed, with the first line under it.
pub(crate) static DATABASE_HEADING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub async fn run_init(options: InitOptions, io: &Io) -> i32 {
    match crate::engine::init(&options, io).await {
        Ok(code) => code,
        Err(Refusal(lines)) => {
            if STARTED.load(std::sync::atomic::Ordering::SeqCst) {
                Printer::err().line(Line::blank());
            }
            Printer::err().lines(&lines);
            1
        }
    }
}

/// What stops init, as an error: the first line, each problem on its own lines, what
/// that means, then how to fix it: each problem's own fix with its SQL alone on a line,
/// and the way that fixes them all. `otherwise` is that way as a sentence of its own; after
/// numbered fixes it is said as the alternative ("Or connect ..."), and alone under "To fix"
/// it never starts with "Or" (ruling P3-2).
pub(crate) fn stops(first: &str, problems: &[(String, Option<(String, String)>)], after: &str, otherwise: &str) -> Vec<Line> {
    let mut out = crate::term::error(first, "");
    for (text, _) in problems {
        out.extend(wrap(text, 2, 4));
    }
    out.extend(wrap(after, 2, 2));
    let steps: Vec<(String, Vec<String>)> = problems.iter().filter_map(|(_, fix)| fix.clone()).map(|(text, sql)| (text, vec![sql])).collect();
    if steps.is_empty() {
        out.extend([Line::blank(), Line::heading("To fix")]);
        out.extend(wrap(otherwise, 2, 2));
    } else {
        out.extend(crate::term::fix(&steps));
        out.extend(wrap(&alternative(otherwise), 2, 2));
    }
    out
}

/// A sentence said as the alternative to the fixes before it: "Connect as ..." becomes
/// "Or connect as ...".
pub(crate) fn alternative(sentence: &str) -> String {
    let mut chars = sentence.chars();
    match chars.next() {
        Some(first) => format!("Or {}{}", first.to_lowercase(), chars.as_str()),
        None => String::new(),
    }
}

/// "No update", "No insert or delete", or "Not supported" when the reason stops all three.
pub(crate) fn stopped(actions: &[crate::model::Action]) -> String {
    if actions.len() == crate::model::Action::ALL.len() {
        return "Not supported".into();
    }
    let names: Vec<&str> = actions.iter().map(|a| a.as_str()).collect();
    match names.as_slice() {
        [one] => format!("No {one}"),
        [rest @ .., last] => format!("No {} or {last}", rest.join(", ")),
        [] => String::new(),
    }
}

/// The widest name the column of tables is made wide enough for: wider would leave
/// fewer than 20 of 78 columns for the actions and the reasons.
pub const TABLE_COLUMN_CAP: usize = 53;

/// A note under a row of tables: in the column of the actions, wrapped so that it
/// continues under its own first character.
pub fn note(text: &str, left_width: usize) -> Vec<Line> {
    let column = 2 + left_width + 3;
    wrap(text, column, column)
}

/// The paragraph every init that succeeds ends with, on every engine (ruling P1-3, with B1 of
/// Addendum 2): who else can read the database passwords, and the fix, which promises no more
/// than the guide holds. It names no path, so it holds for any data directory.
pub const SEPARATE_USER: &str = "An agent running as the same operating-system user as Chopmark can read the database passwords in its configuration file and use them. Running Chopmark as a separate user stops that; the guide has the steps and their limits: https://github.com/chopmark/chopmark/blob/main/docs/SEPARATE-USER.md";

/// The blank line and the paragraph of ruling P1-3, the last lines init prints.
pub fn separate_user_lines() -> Vec<Line> {
    let mut out = vec![Line::blank()];
    out.extend(wrap(SEPARATE_USER, 2, 2));
    out
}

/// The row of the Files section for the .gitignore: what init did to it, and in a few
/// words what that means for the client file; then, when git tracks the client file,
/// how to fix that (design section 22.8).
pub(crate) fn git_lines(git: &GitIgnore, client: &Path, cwd: &Path) -> (String, Vec<Line>) {
    let name = client.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // What happened, in three or four words (design section 25).
    let did = match &git.did {
        Did::Created => "created",
        Did::Added => "updated",
        Did::Listed => "unchanged",
    };
    let mut value = format!("{did}; ");
    let mut after = Vec::new();
    match &git.says {
        // Said only when git says so (design section 22.8).
        GitSays::Ignored => value.push_str(&format!("{name} ignored")),
        GitSays::NotRepository => value.push_str("no git repository"),
        GitSays::NoGit(_) => value.push_str("git could not run"),
        GitSays::Unknown => value.push_str("git did not answer"),
        GitSays::NotIgnored => {
            value.push_str(&format!("{name} not ignored"));
            after = crate::term::fix(&[(
                format!("Another rule in .gitignore undoes the entry, so {name} could be committed. Remove that rule, or do not commit {name}."),
                vec![],
            )]);
        }
        GitSays::Tracked => {
            value.push_str(&format!("{name} is tracked"));
            // The command runs from the folder init ran in.
            let folder = client.parent().unwrap_or(Path::new("."));
            let command = if folder == cwd {
                format!("git rm --cached {}", shell_word(&name))
            } else {
                format!("git -C {} rm --cached {}", shell_word(&folder.display().to_string()), shell_word(&name))
            };
            after = crate::term::fix(&[(
                format!(
                    "git tracks {name}, so the next commit of it would record the agent token: a .gitignore entry does not apply to a tracked file. Stop tracking it before you commit, or move the client file with --client-config:"
                ),
                vec![command],
            )]);
        }
    }
    (value, after)
}

/// Writes the Claude Code entry, keeping other servers in an existing file.
pub(crate) fn write_client_config(path: &Path, mcp_url: &str, token: &str) -> Result<(), String> {
    let mut current = serde_json::Map::new();
    if path.exists() {
        let text = std::fs::read_to_string(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(serde_json::Value::Object(map)) => current = map,
            _ => return Err(format!("{} exists but is not a JSON object; not changing it.", path.display())),
        }
    }
    let mut servers = match current.remove("mcpServers") {
        Some(serde_json::Value::Object(m)) => m,
        Some(_) => return Err(format!("{} has an \"mcpServers\" entry that is not an object; not changing it.", path.display())),
        None => serde_json::Map::new(),
    };
    servers.insert("chopmark".into(), serde_json::json!({ "type": "http", "url": mcp_url, "headers": { "Authorization": format!("Bearer {token}") } }));
    current.insert("mcpServers".into(), serde_json::Value::Object(servers));
    let mut text = serde_json::to_string_pretty(&serde_json::Value::Object(current)).map_err(|e| e.to_string())?;
    text.push('\n');
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    }
    // Any entry of that name is replaced, never written through: a link to nothing included.
    let written = if path.symlink_metadata().is_ok() { write_atomic(path, text.as_bytes()) } else { write_new_private(path, text.as_bytes()) };
    written.map_err(|e| format!("Could not write {}: {e}", path.display()))
}

/// What git says about the client file (design section 22.8).
#[derive(Debug, PartialEq)]
pub(crate) enum GitSays {
    Tracked,
    Ignored,
    NotIgnored,
    /// The folder is not in a git repository.
    NotRepository,
    /// git could not be run, with why.
    NoGit(String),
    /// In a repository, but git did not answer the question.
    Unknown,
}

/// Asks git, in the client file's directory, whether the folder is in a repository,
/// whether git tracks the file, and whether it ignores it. Nothing is changed; no hook
/// runs for these questions.
pub(crate) fn ask_git(path: &Path) -> GitSays {
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    let ask = |question: &[&str], about_file: bool| {
        let mut command = std::process::Command::new("git");
        command.arg("-C").arg(dir).args(["-c", "core.fsmonitor=false"]).args(question);
        if about_file {
            command.arg("--").arg(&name);
        }
        command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status()
    };
    match ask(&["rev-parse", "--is-inside-work-tree"], false) {
        Ok(status) if status.success() => {}
        Ok(_) => return GitSays::NotRepository,
        Err(e) => return GitSays::NoGit(e.to_string()),
    }
    match ask(&["ls-files", "--error-unmatch"], true) {
        Ok(status) if status.success() => return GitSays::Tracked,
        Ok(status) if status.code() == Some(1) => {}
        Ok(_) => return GitSays::Unknown,
        Err(e) => return GitSays::NoGit(e.to_string()),
    }
    match ask(&["check-ignore", "-q"], true) {
        Ok(status) if status.success() => GitSays::Ignored,
        Ok(status) if status.code() == Some(1) => GitSays::NotIgnored,
        Ok(_) => GitSays::Unknown,
        Err(e) => GitSays::NoGit(e.to_string()),
    }
}

/// What init did to the .gitignore beside the client file.
#[derive(Debug, PartialEq)]
pub enum Did {
    Created,
    Added,
    /// It lists the file already.
    Listed,
}

/// The .gitignore beside the client file, what init did to it, and what git
/// says about the client file afterwards (design section 22.8).
#[derive(Debug)]
pub struct GitIgnore {
    pub file: PathBuf,
    pub did: Did,
    says: GitSays,
}

/// Adds the client file to the .gitignore beside it (creating it if absent), so the
/// token is not committed, then asks git what it makes of the file (design section
/// 22.8). init says that git will not pick the file up only when git says so, and
/// warns when git tracks it already, since a .gitignore entry does not apply to a
/// tracked file.
pub fn ignore_in_git(path: &Path) -> Result<GitIgnore, String> {
    let (file, did) = add_to_gitignore(path)?;
    Ok(GitIgnore { file, did, says: ask_git(path) })
}

/// Adds `/<name>` to the .gitignore beside the file, and says what it did.
pub(crate) fn add_to_gitignore(path: &Path) -> Result<(PathBuf, Did), String> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let entry = format!("/{name}");
    let ignore = dir.join(".gitignore");
    let existing = match std::fs::read_to_string(&ignore) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Could not read {}: {e}", ignore.display())),
    };
    if let Some(text) = &existing
        && text.lines().map(str::trim).any(|l| l == name || l == entry)
    {
        return Ok((ignore, Did::Listed));
    }
    let mut text = existing.clone().unwrap_or_default();
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str("# The agent token for Chopmark (written by chopmark init)\n");
    text.push_str(&entry);
    text.push('\n');
    std::fs::write(&ignore, text).map_err(|e| format!("Could not write {}: {e}", ignore.display()))?;
    Ok((ignore, if existing.is_some() { Did::Added } else { Did::Created }))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_link_to_nothing_is_not_written_through_as_client_file_or_as_gitignore() {
        let root = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        let (outside, dir) = (root.join("outside"), root.join("data"));
        std::fs::create_dir_all(&dir).unwrap();
        let client = root.join(".mcp.json");
        symlink(&outside, &client).unwrap();
        write_client_config(&client, "http://localhost:1/mcp", "token").unwrap();
        assert!(!outside.exists() && client.symlink_metadata().unwrap().is_file());
        symlink(&outside, dir.join(".gitignore")).unwrap();
        crate::config::ensure_data_dir(&dir).unwrap();
        assert!(!outside.exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}
