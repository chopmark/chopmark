// chopmark init, the parts every engine shares (plan step R7): the options, how a path
// and the next commands are said, the run and its errors, the terminal's columns and notes,
// the MCP client file and git. The Postgres flow is in engine/postgres/init.rs; each engine's
// init is built from these.

use crate::config::{
    Config, Found, TableSettings, config_path, ensure_data_dir, folded, other_name, own_gitignore, parent_of, read_plain, renew_own_gitignore, same_file, write_atomic,
    write_atomic_keeping, write_new_private,
};
use crate::prompt::Io;
use crate::term::{Line, Printer, Program, Refusal, visible, wrap};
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
    // No name of Chopmark's in the data directory is another entry's (ruling R6-16).
    let result = match crate::config::entry_has_another_name(&options.dir) {
        Some(why) => Err(why.into()),
        None => crate::engine::init(&options, io).await,
    };
    match result {
        Ok(code) => code,
        Err(Refusal(lines)) => {
            if STARTED.load(std::sync::atomic::Ordering::SeqCst) {
                Printer::err().line(Line::blank());
            }
            Printer::err().lines(&lines);
            // The data directory was closed before init stopped: said here, or it is never said.
            if let Some(said) = crate::access_list::closed() {
                Printer::err().line(Line::blank());
                Printer::err().lines(&wrap(&said, 0, 2));
            }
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

/// A thing to fix: what it is, and the lines to copy.
type Step = (String, Vec<String>);

/// The row of the Files section for the .gitignore: what init did to it, and in a few
/// words what that means for the client file; then, when the line is for the person to add, or
/// git does not clearly keep the client file out, how to fix that (design sections 22.8 and 32).
pub(crate) fn git_lines(git: &GitIgnore, client: &Path, cwd: &Path) -> (String, Vec<Step>) {
    let name = client.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut steps = Vec::new();
    // What happened, in three or four words (design section 25).
    let mut value = match &git.did {
        Did::Created => "created".to_string(),
        Did::Added => "updated".to_string(),
        Did::Listed => "unchanged".to_string(),
        Did::Left(left) => {
            let what_to_do = match left {
                Left::Odd(_) | Left::Name(_) => "init did not read or change it, and git may not read it either. Put a plain file there with this line, so that git does not record the agent token:",
                _ => "init did not change it. Add this line to it, so that git does not record the agent token:",
            };
            steps.push((format!("{} {}. {what_to_do}", shown_path(&git.file, cwd), left.sentence()), vec![format!("/{name}")]));
            left.row()
        }
    };
    let left = matches!(git.did, Did::Left(_));
    match &git.says {
        // Said only when git says so (design section 22.8).
        GitSays::Tracked { .. } => value.push_str(&format!("; {name} is tracked")),
        // init did nothing to the file, so the row says no more.
        _ if left => {}
        GitSays::Ignored => value.push_str(&format!("; {name} ignored")),
        GitSays::NotRepository => value.push_str("; no git repository"),
        GitSays::Unsure(unsure) if unsure.why == NO_GIT => value.push_str("; git could not run"),
        GitSays::Unsure(_) => value.push_str("; git did not answer"),
        GitSays::NotIgnored => value.push_str(&format!("; {name} not ignored")),
    }
    match &git.says {
        GitSays::Tracked { .. } => steps.extend(git.tracked.iter().map(|(top, held)| {
            let what = format!("git tracks {}, so the next commit of it would record the agent token: a .gitignore entry does not apply to a tracked file.", visible(&held_name(held)));
            untrack_step(what, "Stop tracking it before you commit, or move the client file with --client-config:", top, held, cwd)
        })),
        // The token is not in the entry that has the other name.
        GitSays::NotIgnored | GitSays::Unsure(_) if other_name(parent_of(client), &name).is_ok_and(|other| other.is_some()) => {}
        GitSays::NotIgnored if left => {
            steps.push((format!("git does not ignore {name}, so {name} could be committed, and it is the file for the agent token. Do not commit it."), vec![]));
        }
        GitSays::NotIgnored => {
            steps.push((format!("Another rule in .gitignore undoes the entry, so {name} could be committed. Remove that rule, or do not commit {name}."), vec![]));
        }
        GitSays::Unsure(unsure) => steps.push(unsure.step(&shown_path(client, cwd), "the agent token", cwd)),
        GitSays::Ignored | GitSays::NotRepository => {}
    }
    (value, steps)
}

/// The last part of a path as git holds it, for a sentence.
fn held_name(held: &Path) -> String {
    held.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// What to do about one tracked path that is the file. A command only where the person sees every
/// character of it, so that what they paste names exactly that path (ruling R6-17).
fn untrack_step(what: String, then: &str, top: &Path, held: &Path, cwd: &Path) -> Step {
    let command = untrack_command(top, held, cwd);
    if command.chars().any(|c| crate::term::hidden(c) || c == char::REPLACEMENT_CHARACTER) {
        return (format!("{what} Its path holds a character that does not show as it is, so init prints no command for it. Remove that file from git by hand before you commit, and keep it on the disk."), vec![]);
    }
    (format!("{what} {then}"), vec![command])
}

/// The command that makes git stop tracking `held`, a path from the repository's folder `top` as
/// git holds it, for a person whose shell is in `cwd`.
fn untrack_command(top: &Path, held: &Path, cwd: &Path) -> String {
    let real = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    // From `cwd` git finds this same repository, and the path is below `cwd`.
    let from_here = real
        .strip_prefix(top)
        .ok()
        .filter(|_| real.ancestors().take_while(|d| *d != top).all(|d| !holds_git_entry(d) && !looks_like_a_repository(d)))
        .and_then(|below| held.strip_prefix(below).ok());
    let path = from_here.unwrap_or(held).to_string_lossy().into_owned();
    let mut parts = vec!["git".to_string()];
    if from_here.is_none() {
        parts.extend(["-C".into(), shell_word(&top.display().to_string())]);
    }
    if path.starts_with(':') || path.contains(['*', '?', '[', '\\']) {
        parts.push("--literal-pathspecs".into());
    }
    let path = if path.starts_with('-') { format!("./{path}") } else { path };
    parts.extend(["rm".into(), "--cached".into(), shell_word(&path)]);
    parts.join(" ")
}

/// What to fix when git does not clearly keep the configuration out, which holds the roles'
/// passwords: git tracks it, so that the data directory's own .gitignore does not apply to it,
/// does not ignore it, or gave no clear answer. `who` is what the engine calls the two: roles,
/// accounts.
fn config_steps(asked: &Asked, options: &InitOptions, who: &str) -> Vec<Step> {
    let shown = shown_path(&config_path(&options.dir), &options.cwd);
    match &asked.says {
        GitSays::Tracked { .. } => asked
            .tracked
            .iter()
            .map(|(top, held)| {
                // Named as git holds it where that is another name of the file.
                let named = if shown.ends_with(&held_name(held)) { shown.clone() } else { held.display().to_string() };
                let what = format!(
                    "git tracks {}, so the next commit of it would record the {who}' passwords, which it holds: a .gitignore entry does not apply to a tracked file.",
                    visible(&named)
                );
                untrack_step(what, "Stop tracking it before you commit:", top, held, &options.cwd)
            })
            .collect(),
        GitSays::NotIgnored => vec![(format!("{shown} is not ignored by git, so it could be committed, and it holds the {who}' passwords. Do not commit it."), vec![])],
        GitSays::Unsure(unsure) => vec![unsure.step(&shown, &format!("the {who}' passwords"), &options.cwd)],
        GitSays::Ignored | GitSays::NotRepository => vec![],
    }
}

/// The last steps on the data directory: Chopmark's own .gitignore, then the new configuration,
/// with the records of another database moved aside when there is a `plan`. True when another
/// .gitignore was replaced. The SQL has been committed by now, so an error says what that means
/// (ruling R-MSG-2). `who` is what the engine calls its two roles.
pub(crate) fn save_setup(dir: &Path, plan: Option<&crate::replace::Plan>, label: &str, text: &str, who: &str) -> Result<bool, Refusal> {
    let save = || {
        ensure_data_dir(dir).map_err(|e| format!("Could not create {}: {e}.", dir.display()))?;
        let renewed = renew_own_gitignore(dir)?;
        match plan {
            Some(plan) => crate::replace::finish(dir, plan, label, text.as_bytes())?,
            None => write_atomic(&config_path(dir), text.as_bytes()).map_err(|e| format!("Could not write {}: {e}.", config_path(dir).display()))?,
        }
        Ok(renewed)
    };
    save().map_err(|why: String| Refusal(crate::term::error_text(&after_sql(dir, text, who, &why))))
}

/// `why` a step on the data directory failed after init's SQL, with what became of the passwords.
/// Where the new configuration (`text`) is in place already, the directory does hold them, and
/// `why` stays as it is.
pub(crate) fn after_sql(dir: &Path, text: &str, who: &str, why: &str) -> String {
    if in_place(&config_path(dir), text) {
        return why.to_string();
    }
    format!("{why} The {who}' passwords were already changed in the database, and the data directory does not hold them. Once this is put right, run init --replace again.")
}

/// What init did with the files of the project, for its closing text.
pub(crate) struct ProjectFiles {
    /// The Files section, with its heading and what there is to fix.
    pub files: Vec<Line>,
    /// The Agent section, when init could not write the client file.
    pub by_hand: Option<Vec<Line>>,
    /// The client file, when init wrote it.
    pub client: Option<PathBuf>,
}

/// Writes the client file and the .gitignore beside it, once the configuration is saved, and
/// asks git about both. The setup is done by now, so a file init cannot use never ends it: init
/// says what to add by hand (ruling R6-11). `who` is what the engine calls its two roles;
/// `renewed` says that the data directory's .gitignore was replaced.
pub(crate) fn project_files(options: &InitOptions, who: &str, renewed: bool, mcp_url: &str, token: &str) -> ProjectFiles {
    let cwd = &options.cwd;
    let mut rows = vec![(shown_path(&config_path(&options.dir), cwd), format!("the {who}' passwords; keep it private and out of git"))];
    if renewed {
        rows.push((shown_path(&own_gitignore(&options.dir), cwd), "replaced: it was not the one Chopmark writes".into()));
    }
    // What git does say comes before what it does not.
    let of_config = ask_every(&config_path(&options.dir));
    let sure = !matches!(of_config.says, GitSays::Unsure(_));
    let mut of_config = config_steps(&of_config, options, who);
    let mut steps: Vec<Step> = if sure { std::mem::take(&mut of_config) } else { vec![] };
    let (mut by_hand, mut client) = (None, None);
    if options.client.as_deref() == Some("claude") {
        let path = cwd.join(options.client_config.as_deref().unwrap_or(".mcp.json"));
        let shown = shown_path(&path, cwd);
        match write_client_config(&path, mcp_url, token) {
            Written::Whole => rows.push((shown, "settings with the agent token; keep it out of git".into())),
            Written::Left(left) => {
                rows.push((shown.clone(), left.row()));
                by_hand = Some(entry_lines(&shown, &left, mcp_url, token));
            }
        }
        let git = ignore_in_git(&path);
        let (value, more) = git_lines(&git, &path, cwd);
        rows.push((shown_path(&git.file, cwd), value));
        steps.extend(more);
        client = by_hand.is_none().then_some(path);
    }
    steps.extend(of_config);
    let mut files = vec![Line::blank(), Line::heading("Files")];
    files.extend(crate::term::columns(2, &rows, 32));
    // What macOS's access-control lists would have let in (rulings R-ACL-2 and R-ACL-4).
    let lists = [crate::access_list::closed(), crate::access_list::left_out().map(str::to_string)];
    files.extend(lists.into_iter().flatten().flat_map(|said| wrap(&said, 2, 2)));
    if !steps.is_empty() {
        files.extend(crate::term::fix(&steps));
    }
    ProjectFiles { files, by_hand, client }
}

/// The Agent section for a client file init left as it is: the whole entry, to add by hand.
fn entry_lines(shown: &str, left: &Left, mcp_url: &str, token: &str) -> Vec<Line> {
    let entry = serde_json::json!({ "mcpServers": { "chopmark": client_entry(mcp_url, token) } });
    let what_to_do = match left {
        Left::Name(_) => "init did not read or change that entry, and wrote no agent token there: what keeps the right name out of git need not keep the other out. Look at the entry, and rename or remove it. Then put a file there under the exact name with this entry, or add the entry to your client's settings.",
        Left::Odd(_) => "init did not read or change it. Put a plain file there with this entry, or add the entry to your client's settings.",
        _ => "init did not change it. Add this entry to it by hand, or to your client's settings.",
    };
    let mut out = vec![Line::blank(), Line::heading("Agent")];
    out.extend(wrap(&format!("{shown} {}. {what_to_do} Shown once: Chopmark keeps only a hash of the agent token.", left.sentence()), 2, 2));
    out.extend(format!("{entry:#}").lines().map(|l| Line::plain(format!("    {l}"))));
    out.push(Line::plain("  Lost the agent token: run init again with --replace."));
    out
}

fn client_entry(mcp_url: &str, token: &str) -> serde_json::Value {
    serde_json::json!({ "type": "http", "url": mcp_url, "headers": { "Authorization": format!("Bearer {token}") } })
}

/// Why init left a file of the project as it is (design section 32). Nothing the file holds is in
/// it.
#[derive(Debug, PartialEq)]
pub enum Left {
    /// Not a plain file: what it is. It was neither read nor changed.
    Odd(&'static str),
    /// Another entry, of this name, is what the disk finds under the file's name (ruling R6-16).
    Name(String),
    /// It holds something init cannot add to: what it is not.
    Content(&'static str),
    Unread(String),
    Unwritten(String),
}

impl Left {
    /// For the Files section.
    fn row(&self) -> String {
        match self {
            Left::Odd(what) => format!("{what}; left as it is"),
            Left::Name(held) => format!("not written: {} is in its place", visible(held)),
            Left::Content(what) => format!("not {what}; left as it is"),
            Left::Unread(e) => format!("could not be read ({e}); left as it is"),
            Left::Unwritten(e) => format!("could not be written ({e})"),
        }
    }

    /// After the file's name.
    fn sentence(&self) -> String {
        match self {
            Left::Odd(what) => format!("is {what}"),
            Left::Name(held) => format!("was not written: the entry {} is in its place, and this disk takes the two names for one", visible(held)),
            Left::Content(what) => format!("is not {what}"),
            Left::Unread(e) => format!("could not be read ({e})"),
            Left::Unwritten(e) => format!("could not be written ({e})"),
        }
    }
}

/// What became of the client file.
#[derive(Debug, PartialEq)]
pub(crate) enum Written {
    Whole,
    Left(Left),
}

/// Whether a write that gave an error still left the new text in place: only the last flush of
/// the folder failed.
fn in_place(path: &Path, text: &str) -> bool {
    matches!(read_plain(path), Ok(Found::Plain { content, .. }) if content == text.as_bytes())
}

/// Writes the Claude Code entry, keeping other servers in an existing file. Only a plain file is
/// read and replaced: a cloned repository can bring a link of that name (design section 32).
pub(crate) fn write_client_config(path: &Path, mcp_url: &str, token: &str) -> Written {
    let mut current = serde_json::Map::new();
    match other_name(parent_of(path), &path.file_name().unwrap_or_default().to_string_lossy()) {
        Ok(None) => {}
        Ok(Some(held)) => return Written::Left(Left::Name(held)),
        Err(e) => return Written::Left(Left::Unread(e.to_string())),
    }
    let found = match read_plain(path) {
        Ok(found) => found,
        Err(e) => return Written::Left(Left::Unread(e.to_string())),
    };
    match &found {
        Found::Missing => {}
        Found::Odd(what) => return Written::Left(Left::Odd(what)),
        Found::Plain { content, .. } => match serde_json::from_slice::<serde_json::Value>(content) {
            Ok(serde_json::Value::Object(map)) => current = map,
            _ => return Written::Left(Left::Content("a JSON object")),
        },
    }
    let mut servers = match current.remove("mcpServers") {
        Some(serde_json::Value::Object(m)) => m,
        Some(_) => return Written::Left(Left::Content("a file init can add to: its \"mcpServers\" is no JSON object")),
        None => serde_json::Map::new(),
    };
    servers.insert("chopmark".into(), client_entry(mcp_url, token));
    current.insert("mcpServers".into(), serde_json::Value::Object(servers));
    let text = format!("{:#}\n", serde_json::Value::Object(current));
    // Private either way: the file holds the agent token, so it does not keep an open mode.
    let written = std::fs::create_dir_all(parent_of(path))
        .and_then(|_| if matches!(found, Found::Missing) { write_new_private(path, text.as_bytes()) } else { write_atomic(path, text.as_bytes()) });
    match written {
        Err(e) if !in_place(path, &text) => Written::Left(Left::Unwritten(e.to_string())),
        _ => Written::Whole,
    }
}

/// What git says about a file with a secret (design sections 22.8 and 32). Only `Ignored` and
/// `NotRepository` go without a warning.
#[derive(Debug, PartialEq)]
pub(crate) enum GitSays {
    /// The repository in the folder `top` tracks the file, as `held` (from `top`).
    Tracked { top: PathBuf, held: PathBuf },
    /// Ignored, and tracked by no repository the file is under.
    Ignored,
    NotIgnored,
    /// No folder from the file's up to the root holds a `.git` entry or looks like a repository.
    NotRepository,
    /// Anything short of a clear answer.
    Unsure(Unsure),
}

/// What every repository the file is under says of it: the answer, and each path they track that is
/// the file, with the repository's folder (ruling R6-15). `Tracked` names the first of them.
#[derive(Debug)]
pub(crate) struct Asked {
    says: GitSays,
    tracked: Vec<(PathBuf, PathBuf)>,
}

/// Why git gave no clear answer, and for which folder.
#[derive(Debug, PartialEq)]
pub(crate) struct Unsure {
    why: String,
    folder: PathBuf,
    /// The folder only looks like a repository: git would take its settings from files that can
    /// have come with a clone, and one of them names a program that git runs.
    planted: bool,
}

const NO_GIT: &str = "git could not be run";
const NO_ANSWER: &str = "git did not answer";

impl Unsure {
    /// The cautious warning (rulings R6-10 and R6-14): what could not be confirmed, why, and what
    /// the file holds. No command: a person would run it where init itself does not trust what git
    /// reads, and in a folder that looks like a repository git runs programs the folder names.
    fn step(&self, shown: &str, holds: &str, cwd: &Path) -> Step {
        let what = format!("init could not confirm that {} is kept out of git: {}. It is the file for {holds}", visible(shown), visible(&self.why));
        let then = if self.planted {
            let folder = if std::fs::canonicalize(cwd).is_ok_and(|c| c == self.folder) { "this folder" } else { "that folder" };
            format!(
                ": do not commit it before you have checked. Any git command run in {folder} would use the folder's own configuration, which can name programs for git to run, and it can have come with a cloned repository. Look at the folder first, or check from a folder you trust."
            )
        } else {
            ": do not commit it before you have checked that git ignores it and does not track it.".to_string()
        };
        (what + &then, vec![])
    }
}

fn holds_git_entry(dir: &Path) -> bool {
    !matches!(dir.join(".git").symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

/// Whether git could take the folder itself for a repository, a bare one: what git looks for is
/// there. A cloned repository can hold such files in any of its folders.
fn looks_like_a_repository(dir: &Path) -> bool {
    seen_of_a_repository(dir).is_some()
}

/// What git would take the folder for a bare repository by, in words.
fn seen_of_a_repository(dir: &Path) -> Option<&'static str> {
    let there = |name: &str| dir.join(name).symlink_metadata().is_ok();
    match (there("HEAD"), there("objects") && there("refs"), there("commondir")) {
        (true, true, _) => Some("HEAD, objects and refs"),
        (true, false, true) => Some("HEAD and commondir"),
        _ => None,
    }
}

/// Asks git whether the file is kept out of every repository it is under. Each folder above it
/// that holds a `.git` entry is asked from that folder itself: from the file's own folder git can
/// find another repository, or refuse, when files that came with a clone make a folder between
/// look like one. Nothing is changed.
pub(crate) fn ask_every(path: &Path) -> Asked {
    let mut tracked = Vec::new();
    let says = ask_each(path, &mut tracked);
    Asked { says: tracked.first().map_or(says, |(top, held)| GitSays::Tracked { top: top.clone(), held: held.clone() }), tracked }
}

#[cfg(test)]
pub(crate) fn ask_git(path: &Path) -> GitSays {
    ask_every(path).says
}

/// The answer of the repositories that do not track the file; what the others track goes to `tracked`.
fn ask_each(path: &Path, tracked: &mut Vec<(PathBuf, PathBuf)>) -> GitSays {
    let name = PathBuf::from(path.file_name().unwrap_or_default());
    let folder = match std::fs::canonicalize(parent_of(path)) {
        Ok(folder) => folder,
        Err(e) => return GitSays::Unsure(Unsure { why: format!("its folder could not be read ({e})"), folder: parent_of(path).to_path_buf(), planted: false }),
    };
    let file = folder.join(name_on_disk(&folder, &name));
    let (mut innermost, mut ignored, mut unsure) = (true, None, None);
    for top in folder.ancestors() {
        let below = file.strip_prefix(top).unwrap_or(&file).to_path_buf();
        if !holds_git_entry(top) {
            if innermost
                && unsure.is_none()
                && let Some(seen) = seen_of_a_repository(top)
            {
                let why = format!("the folder {} looks like a git repository itself (it holds {seen})", top.display());
                unsure = Some(Unsure { why, folder: top.to_path_buf(), planted: true });
            }
            continue;
        }
        match ask_repository(top, &file, &below, ignored.is_none()) {
            Ok(Answer::Tracked(held)) => tracked.extend(held.into_iter().map(|held| (top.to_path_buf(), held))),
            Ok(Answer::Untracked(answer)) => ignored = ignored.or(answer),
            // One without files of its own around a repository that has them records nothing.
            Ok(Answer::Bare) if !innermost => {}
            other => {
                // The folder that has the `.git` entry is the better one to ask in.
                if unsure.as_ref().is_none_or(|u: &Unsure| u.planted) {
                    let why = other.err().unwrap_or_else(|| NO_ANSWER.into());
                    unsure = Some(Unsure { why, folder: top.to_path_buf(), planted: false });
                }
            }
        }
        innermost = false;
    }
    match (ignored, unsure) {
        (Some(false), _) => GitSays::NotIgnored,
        (_, Some(unsure)) => GitSays::Unsure(unsure),
        (Some(true), None) => GitSays::Ignored,
        (None, None) => GitSays::NotRepository,
    }
}

/// The name the file has in its folder: on a disk that does not tell letter case apart, an
/// existing file keeps the case it had, and git reads that.
fn name_on_disk(folder: &Path, name: &Path) -> PathBuf {
    let names = || std::fs::read_dir(folder).into_iter().flatten().flatten().map(|e| PathBuf::from(e.file_name()));
    if names().any(|n| n == name) {
        return name.to_path_buf();
    }
    names().find(|n| same_file(&folder.join(n), &folder.join(name))).unwrap_or_else(|| name.to_path_buf())
}

/// What one repository says of the file.
enum Answer {
    /// Every path it tracks that is the file.
    Tracked(Vec<PathBuf>),
    /// Whether it is ignored, when that was asked.
    Untracked(Option<bool>),
    /// The repository has no files of its own.
    Bare,
}

/// Asks the repository in the folder `top` about `file`, which is `below` it. An error is why
/// there is no clear answer.
fn ask_repository(top: &Path, file: &Path, below: &Path, ask_ignored: bool) -> Result<Answer, String> {
    let ask = |question: &[&std::ffi::OsStr], input: &[u8]| {
        let mut command = std::process::Command::new("git");
        // No program a repository names is run, and a repository that is only a folder in another
        // one is not used. A repository named in the environment is not the one asked about.
        command.arg("-C").arg(top).args(["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"]).args(question);
        for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_LITERAL_PATHSPECS", "GIT_NOGLOB_PATHSPECS"] {
            command.env_remove(name);
        }
        command.env("GIT_OPTIONAL_LOCKS", "0").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
        let mut child = command.spawn().map_err(|_| NO_GIT.to_string())?;
        if let Some(mut stdin) = child.stdin.take() {
            // git can end before it has read this; its exit code says so.
            let _ = std::io::Write::write_all(&mut stdin, input);
        }
        child.wait_with_output().map_err(|_| NO_ANSWER.to_string())
    };
    let words = |line: &'static str| line.split(' ').map(std::ffi::OsStr::new).collect::<Vec<_>>();
    // The repository git finds here must be this folder's: git goes on upwards past a broken
    // `.git`, and a repository can keep its files elsewhere.
    let found = ask(&words("rev-parse --show-toplevel"), b"")?;
    if !found.status.success() {
        let bare = ask(&words("rev-parse --is-bare-repository"), b"")?;
        return if bare.status.success() && bare.stdout == b"true\n" { Ok(Answer::Bare) } else { Err(NO_ANSWER.into()) };
    }
    let found = path_of(found.stdout.strip_suffix(b"\n").unwrap_or(&found.stdout));
    if std::fs::canonicalize(&found).ok().as_deref() != Some(top) {
        return Err(format!("git answers for {} there, not for {}", found.display(), top.display()));
    }
    // Every tracked path whose name could be this one; the disk says which are this file. git
    // itself folds only ASCII letters, and a disk folds more (`ſ` for `s`), so git also lists each
    // name that is not all ASCII.
    let mut question = words("ls-files -z --");
    let pattern = any_case_pattern(below);
    question.extend([std::ffi::OsStr::new(&pattern), std::ffi::OsStr::new(":(glob)**/*[! -~]*")]);
    let listed = ask(&question, b"")?;
    if !listed.status.success() {
        return Err(NO_ANSWER.into());
    }
    let (on_disk, wanted, depth) = (file.symlink_metadata().is_ok(), folded(&below.to_string_lossy()), below.components().count());
    let mut held: Vec<PathBuf> = Vec::new();
    for path in listed.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(path_of) {
        let name = folded(&path.to_string_lossy());
        // An accent can be written in two ways, which only the disk compares.
        let alike = name == wanted || (!(name.is_ascii() && wanted.is_ascii()) && path.components().count() == depth);
        // A path in conflict is listed once for each side.
        if alike && !held.contains(&path) && (path == below || same_file(&top.join(&path), file) || (!on_disk && name == wanted)) {
            held.push(path);
        }
    }
    if !held.is_empty() {
        return Ok(Answer::Tracked(held));
    }
    if !ask_ignored {
        return Ok(Answer::Untracked(None));
    }
    // The next question makes git open each .gitignore from the repository's folder to the file's.
    if !ignore_files_are_plain(file, top) {
        return Err("a .gitignore that git would read for it is not a plain file".into());
    }
    // Asked with the rule that decides: an older git reports a rule that undoes another (`!name`)
    // as a match too. "./" keeps a name that starts with ":" a name.
    let mut input = b"./".to_vec();
    input.extend(bytes_of(below));
    input.push(0);
    let rule = ask(&words("check-ignore --stdin -z --verbose"), &input)?;
    match rule.status.code() {
        // The source, the line, the rule, the path.
        Some(0) => match rule.stdout.split(|b| *b == 0).nth(2) {
            Some(rule) => Ok(Answer::Untracked(Some(!rule.starts_with(b"!")))),
            None => Err(NO_ANSWER.into()),
        },
        Some(1) => Ok(Answer::Untracked(Some(false))),
        _ => Err(NO_ANSWER.into()),
    }
}

/// The pathspec for every path that ends in the file's name, whatever its letter case. git folds
/// only ASCII letters, so any other character matches anything here.
fn any_case_pattern(file: &Path) -> String {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let folded: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '*' }).collect();
    format!(":(icase,glob)**/{folded}")
}

#[cfg(unix)]
fn path_of(bytes: &[u8]) -> PathBuf {
    PathBuf::from(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(bytes))
}

#[cfg(not(unix))]
fn path_of(bytes: &[u8]) -> PathBuf {
    PathBuf::from(String::from_utf8_lossy(bytes).into_owned())
}

#[cfg(unix)]
fn bytes_of(path: &Path) -> Vec<u8> {
    std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str()).to_vec()
}

#[cfg(not(unix))]
fn bytes_of(path: &Path) -> Vec<u8> {
    path.to_string_lossy().replace('\\', "/").into_bytes()
}

/// Whether each .gitignore from the file's folder up to `top` is a plain file, or not there: git
/// would wait on a named pipe, and an older git follows a link.
fn ignore_files_are_plain(file: &Path, top: &Path) -> bool {
    file.ancestors().skip(1).take_while(|dir| dir.starts_with(top)).all(|dir| dir.join(".gitignore").symlink_metadata().map_or(true, |m| m.is_file()))
}

/// What init did to the .gitignore beside the client file.
#[derive(Debug, PartialEq)]
pub enum Did {
    Created,
    Added,
    /// It lists the file already.
    Listed,
    Left(Left),
}

/// The .gitignore beside the client file, what init did to it, and what git
/// says about the client file afterwards (design section 22.8).
#[derive(Debug)]
pub struct GitIgnore {
    pub file: PathBuf,
    pub did: Did,
    says: GitSays,
    tracked: Vec<(PathBuf, PathBuf)>,
}

/// Adds the client file to the .gitignore beside it (creating it if absent), so the
/// token is not committed, then asks git what it makes of the file (design section
/// 22.8). init says that git will not pick the file up only when git says so, and
/// warns in every other case where git could, since a .gitignore entry does not apply to a
/// tracked file.
pub fn ignore_in_git(path: &Path) -> GitIgnore {
    let (file, did) = add_to_gitignore(path);
    let Asked { says, tracked } = ask_every(path);
    GitIgnore { file, did, says, tracked }
}

/// Adds `/<name>` to the .gitignore beside the file, and says what it did. A plain file is
/// replaced, with its mode; anything else is left alone (design section 32), and so is a file
/// that is not UTF-8 text.
pub(crate) fn add_to_gitignore(path: &Path) -> (PathBuf, Did) {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let entry = format!("/{name}");
    let ignore = path.parent().unwrap_or(Path::new(".")).join(".gitignore");
    let existing = match read_plain(&ignore) {
        Err(e) => return (ignore, Did::Left(Left::Unread(e.to_string()))),
        Ok(Found::Odd(what)) => return (ignore, Did::Left(Left::Odd(what))),
        Ok(Found::Missing) => None,
        Ok(Found::Plain { content, mode }) => Some((content, mode)),
    };
    // A person may have added the line to a file init cannot change.
    if let Some((content, _)) = &existing
        && String::from_utf8_lossy(content).lines().map(str::trim).any(|l| l == name || l == entry)
    {
        return (ignore, Did::Listed);
    }
    let mut text = match existing.as_ref().map(|(content, _)| String::from_utf8(content.clone())) {
        Some(Err(_)) => return (ignore, Did::Left(Left::Content("UTF-8 text"))),
        Some(Ok(text)) => text,
        None => String::new(),
    };
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str("# The agent token for Chopmark (written by chopmark init)\n");
    text.push_str(&entry);
    text.push('\n');
    let (written, did) = match &existing {
        Some((_, mode)) => (write_atomic_keeping(&ignore, text.as_bytes(), *mode), Did::Added),
        // A new file only: an entry that appeared since is not written through.
        None => (
            std::fs::File::create_new(&ignore).and_then(|mut file| {
                std::io::Write::write_all(&mut file, text.as_bytes()).inspect_err(|_| {
                    let _ = std::fs::remove_file(&ignore);
                })
            }),
            Did::Created,
        ),
    };
    match written {
        Err(e) if !in_place(&ignore, &text) => (ignore, Did::Left(Left::Unwritten(e.to_string()))),
        _ => (ignore, did),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_link_to_nothing_stays_a_link_as_client_file_and_as_gitignore_and_nothing_is_written_through() {
        let root = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        let (outside, dir) = (root.join("outside"), root.join("data"));
        std::fs::create_dir_all(&dir).unwrap();
        let client = root.join(".mcp.json");
        symlink(&outside, &client).unwrap();
        assert_eq!(write_client_config(&client, "http://localhost:1/mcp", "token"), Written::Left(Left::Odd("a link")));
        assert!(!outside.exists() && client.symlink_metadata().unwrap().is_symlink());
        // The project's .gitignore.
        symlink(&outside, root.join(".gitignore")).unwrap();
        assert_eq!(add_to_gitignore(&client), (root.join(".gitignore"), Did::Left(Left::Odd("a link"))));
        // The data directory's own.
        symlink(&outside, dir.join(".gitignore")).unwrap();
        crate::config::ensure_data_dir(&dir).unwrap();
        assert!(crate::config::renew_own_gitignore(&dir).is_err());
        for link in [root.join(".gitignore"), dir.join(".gitignore")] {
            assert!(!outside.exists() && link.symlink_metadata().unwrap().is_symlink());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// git in `dir`, with none of the person's own settings.
    fn git(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git").arg("-C").arg(dir).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1").status().unwrap();
        assert!(status.success(), "{args:?}");
    }

    fn scratch() -> PathBuf {
        let root = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::canonicalize(&root).unwrap()
    }

    /// Files a repository can hold in a folder that make git take it for a bare repository.
    fn like_a_repository(dir: &Path) {
        for folder in ["objects", "refs"] {
            std::fs::create_dir_all(dir.join(folder)).unwrap();
        }
        std::fs::write(dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    }

    fn tracked(top: &Path, held: &str) -> GitSays {
        GitSays::Tracked { top: top.to_path_buf(), held: held.into() }
    }

    #[test]
    fn git_is_asked_about_the_configuration_also_where_the_data_directory_looks_like_a_repository() {
        let root = scratch();
        let dir = root.join(".chopmark");
        crate::config::ensure_data_dir(&dir).unwrap();
        let file = config_path(&dir);
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(ask_git(&file), GitSays::NotRepository);
        git(&root, &["init", "--quiet"]);
        assert_eq!(ask_git(&file), GitSays::Ignored);
        git(&root, &["add", "--force", ".chopmark/config.json"]);
        assert_eq!(ask_git(&file), tracked(&root, ".chopmark/config.json"));
        like_a_repository(&dir);
        assert_eq!(ask_git(&file), tracked(&root, ".chopmark/config.json"));
        git(&root, &["rm", "--quiet", "--cached", ".chopmark/config.json"]);
        // Ignored where it is, but the folder could be taken for a repository of its own.
        assert!(matches!(ask_git(&file), GitSays::Unsure(u) if u.planted && u.folder == dir));
        // git is not made to open a .gitignore that is not a plain file.
        std::fs::remove_file(dir.join(".gitignore")).unwrap();
        assert_eq!(ask_git(&file), GitSays::NotIgnored);
        assert!(std::process::Command::new("mkfifo").arg(root.join(".gitignore")).status().unwrap().success());
        assert!(matches!(ask_git(&file), GitSays::Unsure(_)));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_tracked_name_in_other_letter_case_is_the_same_file_only_where_the_disk_says_so() {
        let root = scratch();
        git(&root, &["init", "--quiet"]);
        std::fs::create_dir(root.join("Sub")).unwrap();
        std::fs::write(root.join("Sub/.MCP.JSON"), "{}").unwrap();
        git(&root, &["add", "--force", "--all"]);
        let folds = root.join("sub/.mcp.json").exists();
        if folds {
            assert_eq!(ask_git(&root.join("sub/.mcp.json")), tracked(&root, "Sub/.MCP.JSON"));
        } else {
            // Another file: git tracks its neighbour, not this one.
            std::fs::write(root.join("Sub/.mcp.json"), "{}").unwrap();
            assert_eq!(ask_git(&root.join("Sub/.mcp.json")), GitSays::NotIgnored);
        }
        // Names with characters that mean something in a pathspec, or that git does not fold.
        for name in ["a[1]*.json", "Éa.json", ":x.json"] {
            std::fs::write(root.join(name), "{}").unwrap();
            assert_eq!(ask_git(&root.join(name)), GitSays::NotIgnored, "{name}");
            git(&root, &["--literal-pathspecs", "add", name]);
            assert!(matches!(ask_git(&root.join(name)), GitSays::Tracked { .. }), "{name}");
        }
        assert_eq!(any_case_pattern(Path::new("x/a[1].json")), ":(icase,glob)**/a*1*.json");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn no_git_repository_is_said_only_without_a_git_entry_above_and_without_a_folder_that_looks_like_one() {
        let root = scratch();
        let project = root.join("project");
        std::fs::create_dir(&project).unwrap();
        let file = project.join(".mcp.json");
        assert_eq!(ask_git(&file), GitSays::NotRepository);
        for part in ["HEAD", "objects", "refs"] {
            assert!(!looks_like_a_repository(&project), "without {part}");
            if part == "HEAD" { std::fs::write(project.join(part), "x").unwrap() } else { std::fs::create_dir(project.join(part)).unwrap() }
        }
        assert!(looks_like_a_repository(&project));
        let GitSays::Unsure(unsure) = ask_git(&file) else { panic!("a clear answer") };
        let (text, commands) = unsure.step(".mcp.json", "the agent token", &project);
        assert!(text.starts_with("init could not confirm that .mcp.json is kept out of git: the folder ") && text.contains("the agent token"), "{text}");
        // It gives no command: git run there would run a program the folder names.
        assert!(commands.is_empty(), "{commands:?}");
        assert!(text.contains("it holds HEAD, objects and refs") && text.contains("Any git command run in this folder would use the folder's own configuration") && text.contains("check from a folder you trust"), "{text}");
        std::fs::remove_dir_all(project.join("refs")).unwrap();
        // A `.git` that leads nowhere, in the folder or above it.
        std::fs::write(root.join(".git"), "gitdir: not-there\n").unwrap();
        assert!(matches!(ask_git(&file), GitSays::Unsure(u) if !u.planted && u.why == NO_ANSWER && u.folder == root));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_repository_above_another_is_asked_whether_it_tracks_the_file_and_nothing_else() {
        let root = scratch();
        let inner = root.join("a b/inner");
        std::fs::create_dir_all(&inner).unwrap();
        let file = inner.join(".mcp.json");
        std::fs::write(&file, "{}").unwrap();
        git(&root, &["init", "--quiet"]);
        git(&root, &["add", "--all"]);
        git(&inner, &["init", "--quiet"]);
        std::fs::write(inner.join(".gitignore"), "/.mcp.json\n").unwrap();
        let says = ask_git(&file);
        assert_eq!(says, tracked(&root, "a b/inner/.mcp.json"));
        let GitSays::Tracked { top, held } = says else { unreachable!() };
        // From the inner folder git finds the inner repository, so the command names the other.
        assert_eq!(untrack_command(&top, &held, &inner), format!("git -C {} rm --cached 'a b/inner/.mcp.json'", root.display()));
        assert_eq!(untrack_command(&top, &held, &root.join("a b")), "git rm --cached inner/.mcp.json");
        git(&root, &["rm", "--quiet", "--cached", "a b/inner/.mcp.json"]);
        // The file's own repository ignores it, and the one above cannot take it in.
        assert_eq!(ask_git(&file), GitSays::Ignored);
        let _ = std::fs::remove_dir_all(&root);
        // A bare repository above its working folder records nothing.
        let root = scratch();
        git(&root, &["init", "--quiet", "--bare", ".bare"]);
        std::fs::write(root.join(".git"), "gitdir: ./.bare\n").unwrap();
        let work = root.join("work");
        std::fs::create_dir(&work).unwrap();
        git(&work, &["init", "--quiet"]);
        std::fs::write(work.join(".gitignore"), "/.mcp.json\n").unwrap();
        assert_eq!(ask_git(&work.join(".mcp.json")), GitSays::Ignored);
        let _ = std::fs::remove_dir_all(&root);
    }
}
