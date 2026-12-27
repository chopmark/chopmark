// Chopmark's own configuration and data directory (interface section 4).
//
//   <dir>/.gitignore     "*", so the directory is never committed by accident
//   <dir>/config.json    connection strings for the two roles, hashes, settings (mode 0600)
//   <dir>/changes/       one JSON file per change (mode 0600)

use crate::model::DatabaseIdentity;
use crate::passphrase::PassphraseHash;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 7420;
pub const DEFAULT_RETENTION_DAYS: u64 = 30;

/// The default for catalogMaxBytes.
pub const DEFAULT_CATALOG_BUDGET: u64 = 16 * 1024 * 1024;

/// A table given to Chopmark at init. Nothing else is decided per table: no option
/// makes an unsupported table supported (design section 21.1). The settings an
/// earlier build kept here are not read; a configuration that holds them is refused
/// when serve starts (config.rs).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TableSettings {
    pub schema: String,
    pub name: String,
    /// What init granted the writer on the table (design section 23, D2): the actions,
    /// each only when the table supported it at init and --actions named it. Absent in a
    /// configuration release 0.2 wrote: that release granted UPDATE only, so such a table
    /// takes updates and nothing else until init is run again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<crate::model::Action>>,
    /// The sequences init granted the writer for inserts: USAGE on a column's own
    /// sequence that a preview may take numbers from, SELECT on one whose position is
    /// only read (design section 23, A3).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sequences: Vec<SequenceGrant>,
}

impl TableSettings {
    /// The actions the writer was granted on the table.
    pub fn granted(&self) -> Vec<crate::model::Action> {
        self.actions.clone().unwrap_or_else(|| vec![crate::model::Action::Update])
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct SequenceGrant {
    pub schema: String,
    pub name: String,
    /// "USAGE" or "SELECT".
    pub privilege: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub max_rows: u64,
    pub max_image_bytes: u64,
    pub read_max_rows: u64,
    pub read_max_bytes: u64,
    pub read_timeout_ms: u64,
    pub lock_timeout_ms: u64,
    pub statement_timeout_ms: u64,
    pub recovery_lock_timeout_ms: u64,
    pub recovery_interval_ms: u64,
    pub passphrase_max_failures: u64,
    pub passphrase_window_seconds: u64,
    /// Changes waiting for review at one time (design section 15.1, finding 13).
    pub max_pending_changes: u64,
    /// Bytes of the records of changes waiting for review, together.
    pub max_pending_bytes: u64,
    /// Database operations run for the agent at one time.
    pub max_concurrent_database_work: u64,
    /// The most an answer about the catalogs (or about privileges) may hold (design section 16.1).
    pub catalog_max_bytes: u64,
    /// The longest read goes without asking again what the roles can reach.
    pub privilege_check_interval_ms: u64,
    /// HTTP connections served at one time; more are closed at once.
    pub max_http_connections: u64,
    /// Rows of insert previews, in one hour, that may leave a column fed by a sequence to
    /// the database (design section 23, A3): each takes a number Postgres does not give back.
    #[serde(default = "default_sequence_values")]
    pub max_sequence_values_per_hour: u64,
    /// MySQL only: the time the whole of one preview, or one apply, of a change may take, from
    /// before it connects (rulings H3, H4). Past it Chopmark sends no further statement of the
    /// change and ends its session. Never written to config.json by init, so the file a Postgres
    /// install writes is as before.
    #[serde(default = "default_write_timeout", skip_serializing)]
    pub write_timeout_ms: u64,
}

fn default_sequence_values() -> u64 {
    5000
}

fn default_write_timeout() -> u64 {
    60_000
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_rows: 500,
            max_image_bytes: 4 * 1024 * 1024,
            read_max_rows: 1000,
            read_max_bytes: 1024 * 1024,
            read_timeout_ms: 5000,
            lock_timeout_ms: 3000,
            statement_timeout_ms: 15000,
            recovery_lock_timeout_ms: 1000,
            recovery_interval_ms: 2000,
            passphrase_max_failures: 5,
            passphrase_window_seconds: 600,
            max_pending_changes: 100,
            max_pending_bytes: 64 * 1024 * 1024,
            max_concurrent_database_work: 4,
            catalog_max_bytes: DEFAULT_CATALOG_BUDGET,
            privilege_check_interval_ms: 60_000,
            max_http_connections: 64,
            max_sequence_values_per_hour: default_sequence_values(),
            write_timeout_ms: default_write_timeout(),
        }
    }
}

/// Every limit with its environment variable, `CHOPMARK_LIMIT_<NAME>`.
const LIMIT_NAMES: [&str; 19] = [
    "maxRows",
    "maxImageBytes",
    "readMaxRows",
    "readMaxBytes",
    "readTimeoutMs",
    "lockTimeoutMs",
    "statementTimeoutMs",
    "recoveryLockTimeoutMs",
    "recoveryIntervalMs",
    "passphraseMaxFailures",
    "passphraseWindowSeconds",
    "maxPendingChanges",
    "maxPendingBytes",
    "maxConcurrentDatabaseWork",
    "catalogMaxBytes",
    "privilegeCheckIntervalMs",
    "maxHttpConnections",
    "maxSequenceValuesPerHour",
    "writeTimeoutMs",
];

/// maxImageBytes -> CHOPMARK_LIMIT_MAX_IMAGE_BYTES
pub fn limit_variable(name: &str) -> String {
    let mut out = String::from("CHOPMARK_LIMIT_");
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('_');
        }
        out.push(c.to_ascii_uppercase());
    }
    out
}

impl Limits {
    fn slot(&mut self, name: &str) -> &mut u64 {
        match name {
            "maxRows" => &mut self.max_rows,
            "maxImageBytes" => &mut self.max_image_bytes,
            "readMaxRows" => &mut self.read_max_rows,
            "readMaxBytes" => &mut self.read_max_bytes,
            "readTimeoutMs" => &mut self.read_timeout_ms,
            "lockTimeoutMs" => &mut self.lock_timeout_ms,
            "statementTimeoutMs" => &mut self.statement_timeout_ms,
            "recoveryLockTimeoutMs" => &mut self.recovery_lock_timeout_ms,
            "recoveryIntervalMs" => &mut self.recovery_interval_ms,
            "passphraseMaxFailures" => &mut self.passphrase_max_failures,
            "maxPendingChanges" => &mut self.max_pending_changes,
            "maxPendingBytes" => &mut self.max_pending_bytes,
            "maxConcurrentDatabaseWork" => &mut self.max_concurrent_database_work,
            "catalogMaxBytes" => &mut self.catalog_max_bytes,
            "privilegeCheckIntervalMs" => &mut self.privilege_check_interval_ms,
            "maxHttpConnections" => &mut self.max_http_connections,
            "maxSequenceValuesPerHour" => &mut self.max_sequence_values_per_hour,
            "writeTimeoutMs" => &mut self.write_timeout_ms,
            _ => &mut self.passphrase_window_seconds,
        }
    }

    /// Applies CHOPMARK_LIMIT_* variables (positive whole numbers) over these limits.
    pub fn with_environment(mut self, env: &dyn Fn(&str) -> Option<String>) -> Result<Limits, String> {
        for name in LIMIT_NAMES {
            let var = limit_variable(name);
            let Some(raw) = env(&var) else { continue };
            if raw.is_empty() {
                continue;
            }
            match raw.parse::<u64>() {
                Ok(n) if n > 0 && raw.bytes().all(|c| c.is_ascii_digit()) => *self.slot(name) = n,
                _ => return Err(format!("{var} must be a positive whole number.")),
            }
        }
        Ok(self)
    }
}

pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Roles {
    pub reader: String,
    pub writer: String,
    /// MySQL: the host part of both accounts (the host init was seen as), since a MySQL
    /// account is a user at a host. Absent for Postgres, so its configuration is unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 1 for Postgres; 2 for an install of another engine, which names it in `engine`.
    pub version: u32,
    /// The database engine. Absent for Postgres, so a Postgres configuration is byte for
    /// byte what release 0.3.0 writes and 0.3.0 can still load it (plan 3.3). Another engine's
    /// configuration is version 2, which 0.3.0 refuses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    pub created_at: String,
    pub database: DatabaseIdentity,
    pub reader_url: String,
    pub writer_url: String,
    pub roles: Roles,
    pub tables: Vec<TableSettings>,
    pub port: u16,
    /// SHA-256 of the agent's bearer token. The token itself goes only to the MCP client.
    pub token_sha256: String,
    pub passphrase: PassphraseHash,
    pub approver_label: String,
    pub retention_days: u64,
    #[serde(default)]
    pub limits: Option<serde_json::Value>,
    /// The secret apply's database lock keys are derived with (design section 17): 32
    /// random bytes in base64url. Never sent to the agent, never printed. A
    /// configuration from before slice 5 has none until serve makes one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_secret: Option<String>,
    /// The role init connected as (design section 22.2): the only role that may be a
    /// member of the reader or the writer, and the owner of the marker tables. A
    /// configuration an earlier build wrote has none, and serve refuses it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator: Option<String>,
    /// This installation's chopmark.applied has the seal column (Postgres, ruling A3): set by
    /// every init that adds or finds it. From then on a marker table without the column is
    /// not taken for one release 0.3.0 made: the column is gone. Written last, only when
    /// true, so a configuration never sealed is written as 0.3.0 wrote it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub marker_sealed: bool,
    /// When init last found this sealed installation's marker table without the seal column
    /// and put the column back (ruling B1): a missing marker row for an attempt made before
    /// then proves nothing. ISO time in UTC; written after `markerSealed`, only when set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker_lost_at: Option<String>,
}

/// What a configuration written by an earlier build holds that this release does not
/// support (design sections 21.2 and 21.4): automatic columns, acknowledged triggers,
/// tables with "accept unseen effects", and --allow-unencrypted-remote-database. Empty
/// lists and false, which earlier builds wrote for every plain table, hold nothing.
fn earlier_settings(raw: &serde_json::Value) -> Vec<String> {
    let mut held = Vec::new();
    let mut automatic = Vec::new();
    let mut acknowledged = Vec::new();
    let mut accepted = Vec::new();
    for table in raw.get("tables").and_then(|t| t.as_array()).into_iter().flatten() {
        let label = format!(
            "{}.{}",
            table.get("schema").and_then(|v| v.as_str()).unwrap_or("?"),
            table.get("name").and_then(|v| v.as_str()).unwrap_or("?")
        );
        let names = |field: &str| -> Vec<String> {
            table.get(field).and_then(|v| v.as_array()).into_iter().flatten().map(|n| crate::term::value(&format!("{label}.{}", n.as_str().unwrap_or("?")))).collect()
        };
        automatic.extend(names("automaticColumns"));
        acknowledged.extend(names("acknowledgedTriggers"));
        if table.get("acceptUnseenEffects").and_then(|v| v.as_bool()) == Some(true) {
            accepted.push(crate::term::value(&label));
        }
    }
    if !acknowledged.is_empty() {
        held.push(format!("acknowledged triggers ({})", acknowledged.join(", ")));
    }
    if !automatic.is_empty() {
        held.push(format!("automatic columns ({})", automatic.join(", ")));
    }
    if !accepted.is_empty() {
        held.push(format!("accept unseen effects ({})", accepted.join(", ")));
    }
    if raw.get("allowUnencryptedRemoteDatabase").and_then(|v| v.as_bool()) == Some(true) {
        held.push("an unencrypted connection to a database on another machine (--allow-unencrypted-remote-database)".into());
    }
    held
}

pub fn default_dir() -> PathBuf {
    match std::env::var("CHOPMARK_DIR") {
        Ok(d) if !d.is_empty() => absolute(Path::new(&d)),
        _ => absolute(Path::new(".chopmark")),
    }
}

/// Why `command` (init or serve) does not use the default data directory: `.chopmark` in the
/// current folder is itself a link, which a cloned repository can hold. A directory the person
/// names, with --dir or CHOPMARK_DIR, may be a link.
pub fn default_dir_is_a_link(dir: &Path, command: &str) -> Option<String> {
    let named = std::env::var("CHOPMARK_DIR").is_ok_and(|d| !d.is_empty());
    let link = fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_symlink());
    (!named && link).then(|| {
        format!(
            "{} is a link, so {command} will not use it as the data directory. It can come with a cloned repository, and Chopmark would keep its passwords in the folder it points to. If you made the link, run {command} again with --dir and the real path of that folder. If not, remove the link. Nothing was changed.",
            dir.display()
        )
    })
}

/// The entry of `folder` that the disk takes for `name` though its name is another one, such as
/// `CONFIG.JSON` for `config.json` (ruling R6-16): the folder is listed, and the entry is told by
/// its device and inode. None when the entry has exactly this name, or there is none. A secret
/// written there would be under a name that an ignore rule for the right one need not match.
pub fn other_name(folder: &Path, name: &str) -> std::io::Result<Option<String>> {
    let path = folder.join(name);
    let there = || path.symlink_metadata().is_ok();
    if !there() {
        return Ok(None);
    }
    let mut same = Vec::new();
    for entry in fs::read_dir(folder)? {
        let held = entry?.file_name();
        if held == name {
            return Ok(None);
        }
        if same_file(&folder.join(&held), &path) {
            same.push(held.to_string_lossy().into_owned());
        }
    }
    // Another hard link to the file has the same inode: the name that folds to this one is meant.
    if let Some(at) = same.iter().position(|held| folded(held) == folded(name)) {
        return Ok(Some(same.swap_remove(at)));
    }
    match same.pop() {
        Some(held) => Ok(Some(held)),
        None if there() => Err(std::io::Error::other(format!("no entry of {} has the name {name}, and yet one is found under it", folder.display()))),
        None => Ok(None),
    }
}

/// A name without its letter case, as a disk may take it: `ſ` for `s` and `ﬁ` for `fi` as well.
pub fn folded(name: &str) -> String {
    name.to_uppercase().to_lowercase()
}

/// Whether two paths name one entry of the disk, a link not followed.
#[cfg(unix)]
pub fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    matches!((a.symlink_metadata(), b.symlink_metadata()), (Ok(a), Ok(b)) if (a.dev(), a.ino()) == (b.dev(), b.ino()))
}

#[cfg(not(unix))]
pub fn same_file(a: &Path, b: &Path) -> bool {
    folded(&a.to_string_lossy()) == folded(&b.to_string_lossy())
}

/// Why `command` (init or serve) does not use the default data directory: the disk finds another
/// entry under the name `.chopmark`.
pub fn default_dir_has_another_name(dir: &Path, command: &str) -> Option<String> {
    if std::env::var("CHOPMARK_DIR").is_ok_and(|d| !d.is_empty()) {
        return None;
    }
    let folder = parent_of(dir);
    let name = dir.file_name()?.to_str()?;
    Some(match other_name(folder, name) {
        Ok(None) => return None,
        Ok(Some(held)) => format!(
            "{} is in the place of {name}: this disk takes the two names for one. So {command} will not use it as the data directory: git and other programs can tell the names apart, and what keeps {name} out of git need not keep the other out. It can come with a cloned repository. If you made it, rename it to {name}, or name it with --dir. If not, look at what is there, and remove it. Nothing was changed.",
            folder.join(held).display()
        ),
        Err(e) => format!("Could not read the names in {}: {e}. Nothing was changed.", folder.display()),
    })
}

/// Why init and serve do not use this data directory: the disk finds another entry under one of
/// the names Chopmark uses in it. Asked before anything in the directory is opened.
pub fn entry_has_another_name(dir: &Path) -> Option<String> {
    ["config.json", "changes", "serve.lock", ".gitignore"].into_iter().find_map(|name| {
        Some(match other_name(dir, name) {
            Ok(None) => return None,
            Ok(Some(held)) => format!(
                "{} is in the place of {name}: this disk takes the two names for one. Chopmark uses only the exact name in its data directory: git and other programs can tell the names apart, and what keeps {name} out of git need not keep the other out. Look at what is there. Rename it to {name} if it is Chopmark's, and remove it if you did not put it there. Nothing was changed.",
                dir.join(held).display()
            ),
            Err(e) => format!("Could not read the names in {}: {e}. Nothing was changed.", dir.display()),
        })
    })
}

pub fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().map(|d| d.join(path)).unwrap_or_else(|_| path.to_path_buf()) }
}

pub fn config_path(dir: &Path) -> PathBuf {
    dir.join("config.json")
}

pub fn changes_dir(dir: &Path) -> PathBuf {
    dir.join("changes")
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

/// Why the data directory cannot be used: `changes` in it is there and is not a real folder.
/// Records are read, written and removed in it, so a link that came with a cloned repository
/// would let all three happen elsewhere (design section 32).
pub fn odd_changes(dir: &Path) -> Option<String> {
    let path = changes_dir(dir);
    let kind = fs::symlink_metadata(&path).ok()?.file_type();
    if kind.is_dir() {
        return None;
    }
    let what = if kind.is_symlink() { "a link, not a folder" } else { "not a folder" };
    Some(format!(
        "{} is {what}. Chopmark keeps its change records in a real folder of its own there, and reads, writes and removes nothing through anything else. Look at what is there, and remove it if you did not put it there. To keep the records on another disk, move the whole data directory and name it with --dir. Nothing was changed.",
        path.display()
    ))
}

/// Makes a folder that only its owner can use, with no access-control list entry of the folder
/// above it (ruling R-ACL-1). Nothing is in it before that is so.
pub fn make_private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)?;
    let closed = || {
        set_mode(path, 0o700)?;
        #[cfg(unix)]
        crate::access_list::clear_made(&fs::File::open(path)?)?;
        Ok(())
    };
    closed().inspect_err(|_| {
        #[cfg(unix)]
        crate::access_list::clear_to_remove(path);
        let _ = fs::remove_dir(path);
    })
}

/// Lets only its owner into a data directory that is there: its mode, and on macOS its
/// access-control list (ruling R-ACL-2), which `access_list::closed` then has a sentence for.
pub fn close_data_dir(dir: &Path) -> std::io::Result<()> {
    set_mode(dir, 0o700)?;
    #[cfg(unix)]
    crate::access_list::clear_data_dir(dir)?;
    Ok(())
}

/// Creates the data directory and its changes folder, and flushes both folders
/// and the folder above, so that no record is ever written into a folder a
/// crash could lose (design section 15.1, finding 7).
pub fn ensure_data_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(parent_of(dir))?;
    match make_private_dir(dir) {
        Err(_) if dir.is_dir() => close_data_dir(dir)?,
        made => made?,
    }
    let changes = changes_dir(dir);
    match fs::symlink_metadata(&changes) {
        Ok(found) if found.is_dir() => {}
        // Looked at before (`odd_changes`); it is not followed when it appears since.
        Ok(_) => return Err(std::io::Error::other(format!("{} is not a folder", changes.display()))),
        Err(_) => make_private_dir(&changes)?,
    }
    let ignore = own_gitignore(dir);
    // Any entry of that name is left alone, a link to nothing included; init replaces a plain
    // file that is not its own (`renew_own_gitignore`).
    if fs::symlink_metadata(&ignore).is_err() {
        write_new_private(&ignore, OWN_GITIGNORE)?;
    }
    sync_dir(parent_of(dir))?;
    sync_dir(dir)?;
    sync_dir(&changes)
}

/// What the data directory's own .gitignore holds: git takes nothing in the directory.
const OWN_GITIGNORE: &[u8] = b"# Chopmark data: connection strings and row images. Never commit.\n*\n";

pub fn own_gitignore(dir: &Path) -> PathBuf {
    dir.join(".gitignore")
}

/// Puts Chopmark's own text in the data directory's .gitignore when another plain file is there,
/// such as one of a cloned repository that ignores nothing. True when it was replaced. A
/// directory without one gets it from `ensure_data_dir`, which init calls first on every path.
pub fn renew_own_gitignore(dir: &Path) -> Result<bool, String> {
    let path = own_gitignore(dir);
    match read_plain(&path).map_err(|e| format!("Could not read {}: {e}.", path.display()))? {
        Found::Missing => Ok(false),
        Found::Plain { content, .. } if content == OWN_GITIGNORE => Ok(false),
        Found::Plain { .. } => write_atomic(&path, OWN_GITIGNORE).map(|_| true).map_err(|e| format!("Could not write {}: {e}.", path.display())),
        Found::Odd(what) => Err(format!("{} is {what}.", path.display())),
    }
}

/// What is at a path, a link not followed.
pub enum Found {
    Missing,
    /// Not a plain file: what it is, for a sentence. It was not read.
    Odd(&'static str),
    Plain {
        content: Vec<u8>,
        mode: u32,
    },
}

/// Reads a plain file, never through a link and without waiting on a named pipe. What was
/// opened is what is checked.
pub fn read_plain(path: &Path) -> std::io::Result<Found> {
    use std::io::Read;
    let odd = || fs::symlink_metadata(path).ok().and_then(|m| not_a_plain_file(m.file_type()));
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Found::Missing),
        // Not opened; the path is looked at only for the words.
        Err(e) => return odd().map(Found::Odd).ok_or(e),
    };
    let found = file.metadata()?;
    if let Some(what) = not_a_plain_file(found.file_type()) {
        return Ok(Found::Odd(what));
    }
    let mut content = Vec::new();
    file.read_to_end(&mut content)?;
    Ok(Found::Plain { content, mode: mode_of(&found) })
}

#[cfg(unix)]
fn mode_of(found: &fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    found.permissions().mode() & 0o7777
}

#[cfg(not(unix))]
fn mode_of(_found: &fs::Metadata) -> u32 {
    0
}

/// The folder a path is in; "." for a bare name, whose parent is the empty path
/// (which cannot be opened, so it must not be flushed as it is).
pub fn parent_of(path: &Path) -> &Path {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    }
}

/// Creates a file readable only by its owner, with no access-control list entry of its folder
/// (ruling R-ACL-1). The file is always a new one: an entry that has the name already, a link
/// included, is an error, and nothing is written through it. A file that could not be written
/// whole is removed again.
pub fn write_new_private(path: &Path, content: &[u8]) -> std::io::Result<()> {
    write_new(path, content, crate::access_list::clear_made)
}

/// The three steps in their order: the file is made, empty and private; `list` settles its
/// access-control list on the open descriptor; only then is the content written.
fn write_new(path: &Path, content: &[u8], list: impl FnOnce(&fs::File) -> std::io::Result<()>) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(path)?;
    list(&file).and_then(|_| file.write_all(content)).and_then(|_| file.sync_all()).inspect_err(|_| remove_made(path))
}

/// Removes a file this process made, whatever the access-control list it was given denies (ruling
/// R6-ACL-1: a person's file that may not be deleted cannot be replaced, and the temporary file
/// that took its list could not be removed either).
fn remove_made(path: &Path) {
    #[cfg(unix)]
    crate::access_list::clear_to_remove(path);
    let _ = fs::remove_file(path);
}

/// What an entry that is not a plain file is, for a sentence; None for a plain file.
pub fn not_a_plain_file(kind: fs::FileType) -> Option<&'static str> {
    if kind.is_symlink() {
        return Some("a link");
    }
    if kind.is_file() {
        return None;
    }
    Some(if kind.is_dir() { "a folder, not a plain file" } else { "not a plain file" })
}

/// The file-system steps a durable write is made of, so that their order can
/// be checked by a test.
pub trait Steps {
    /// Writes and flushes a new private file.
    fn write_file(&mut self, path: &Path, content: &[u8]) -> std::io::Result<()>;
    fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()>;
    /// Flushes a folder's entries (names, renames) to the disk.
    fn sync_dir(&mut self, dir: &Path) -> std::io::Result<()>;
    fn remove(&mut self, path: &Path);
}

/// The real file system.
pub struct Disk;

impl Steps for Disk {
    fn write_file(&mut self, path: &Path, content: &[u8]) -> std::io::Result<()> {
        write_new_private(path, content)
    }
    fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
        fs::rename(from, to)
    }
    fn sync_dir(&mut self, dir: &Path) -> std::io::Result<()> {
        sync_dir(dir)
    }
    fn remove(&mut self, path: &Path) {
        remove_made(path);
    }
}

/// The real file system, for a file of the person's that keeps the mode and the access-control
/// list it had (ruling R-ACL-2).
struct Keeping<'a> {
    mode: u32,
    old: &'a Path,
}

impl Steps for Keeping<'_> {
    fn write_file(&mut self, path: &Path, content: &[u8]) -> std::io::Result<()> {
        write_new(path, content, |new| crate::access_list::keep(&fs::File::open(self.old)?, new))?;
        set_mode(path, self.mode).inspect_err(|_| self.remove(path))
    }
    fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
        Disk.rename(from, to)
    }
    fn sync_dir(&mut self, dir: &Path) -> std::io::Result<()> {
        sync_dir(dir)
    }
    fn remove(&mut self, path: &Path) {
        Disk.remove(path);
    }
}

/// `write_atomic`, for a file that is there, with the mode and the access-control list it had.
pub fn write_atomic_keeping(path: &Path, content: &[u8], mode: u32) -> std::io::Result<()> {
    write_atomic_with(&mut Keeping { mode, old: path }, path, content)
}

/// Flushes a folder's entries to the disk.
#[cfg(unix)]
pub fn sync_dir(dir: &Path) -> std::io::Result<()> {
    fs::File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
pub fn sync_dir(_dir: &Path) -> std::io::Result<()> {
    // Windows cannot open a folder this way; serve does not run there (see serve.rs).
    Ok(())
}

/// Writes a file so that readers never see half of it: a temporary file, then a rename.
pub fn write_atomic(path: &Path, content: &[u8]) -> std::io::Result<()> {
    write_atomic_with(&mut Disk, path, content)
}

/// The file's content is flushed before the rename, and the folder after it
/// (design section 15.1, finding 7): only then does the new name survive a crash.
pub fn write_atomic_with(steps: &mut impl Steps, path: &Path, content: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = path.with_file_name(format!("{name}.{}.{}.tmp", std::process::id(), crate::util::hex(&crate::util::random_bytes::<6>())));
    steps.write_file(&tmp, content)?;
    steps.rename(&tmp, path).inspect_err(|_| steps.remove(&tmp))?;
    steps.sync_dir(parent_of(path))
}

pub fn save_config(dir: &Path, config: &Config) -> Result<(), String> {
    ensure_data_dir(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    let mut text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    text.push('\n');
    write_atomic(&config_path(dir), text.as_bytes()).map_err(|e| format!("Could not write {}: {e}", config_path(dir).display()))
}

fn not_a_configuration(path: &Path, e: &serde_json::Error) -> String {
    format!("{} is not a Chopmark configuration{}.", path.display(), json_place(e))
}

/// Where in a file a parse failed, for a message: the parser's own words can hold the file's text
/// (`invalid type: string "..."`), which can have come with a cloned repository, so they are
/// never printed (ruling R6-13). Empty where the parser gives no place.
pub fn json_place(e: &serde_json::Error) -> String {
    if e.line() == 0 { String::new() } else { format!(" (line {}, column {})", e.line(), e.column()) }
}

pub fn load_config(dir: &Path) -> Result<(Config, Limits), String> {
    let path = config_path(dir);
    if !path.exists() {
        return Err(format!("No Chopmark configuration at {}. Run \"chopmark init\" first, or pass --dir.", path.display()));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let raw: serde_json::Value = serde_json::from_str(&text).map_err(|e| not_a_configuration(&path, &e))?;
    let held = earlier_settings(&raw);
    if !held.is_empty() {
        return Err(format!(
            "{} was written by an earlier version of Chopmark and holds settings that are {}: {}. Chopmark will not start with it, and a change reviewed under those settings is never applied. Set Chopmark up again with chopmark init --replace (with the same --dir).",
            path.display(),
            crate::model::NOT_IN_THIS_RELEASE,
            held.join("; ")
        ));
    }
    // Only the text knows the line, so a refused value is read from it again.
    let config: Config = serde_json::from_value(raw).map_err(|e| not_a_configuration(&path, &serde_json::from_str::<Config>(&text).err().unwrap_or(e)))?;
    // Version 1 names no engine (Postgres); version 2 names one (plan 3.3).
    if !matches!((config.version, &config.engine), (1, None) | (2, Some(_))) {
        return Err(format!("Unknown configuration version in {}.", path.display()));
    }
    let limits = limits_of(&config)?.with_environment(&process_env)?;
    Ok((config, limits))
}

/// The stored limits over the defaults; unknown or missing names keep their default.
fn limits_of(config: &Config) -> Result<Limits, String> {
    let mut limits = Limits::default();
    if let Some(serde_json::Value::Object(map)) = &config.limits {
        for name in LIMIT_NAMES {
            if let Some(v) = map.get(name) {
                *limits.slot(name) =
                    v.as_u64().filter(|n| *n > 0).ok_or_else(|| format!("The limit {name} in config.json must be a positive whole number."))?;
            }
        }
    }
    Ok(limits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r1_7_a_version_2_configuration_naming_postgresql_is_served_as_postgres_on_purpose() {
        // Audit R1-7: intended. No build writes it (a Postgres install is version 1 without
        // engine, which release 0.3.0 also reads); one that is written by hand is read as
        // Postgres, and release 0.3.0 refuses it.
        let dir = std::env::temp_dir().join(format!("chopmark-v2pg-{}", crate::util::random_token()));
        let mut config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        config.version = 2;
        config.engine = Some("postgresql".into());
        save_config(&dir, &config).unwrap();
        let (loaded, limits) = load_config(&dir).unwrap();
        assert!(crate::engine::AnyEngine::open(&loaded, &limits).is_ok_and(|e| e.id() == crate::engine::POSTGRESQL));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn version_1_names_no_engine_and_version_2_names_one() {
        // Plan 3.3: a Postgres configuration is version 1 without `engine`, as release 0.3.0
        // writes it; another engine's is version 2 with `engine`, which 0.3.0 refuses.
        let dir = std::env::temp_dir().join(format!("chopmark-versions-{}", crate::util::random_token()));
        let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        save_config(&dir, &config).unwrap();
        let text = std::fs::read_to_string(config_path(&dir)).unwrap();
        assert!(!text.contains("\"engine\""), "{text}");
        assert!(load_config(&dir).is_ok());
        let write = |version: u32, engine: Option<&str>| {
            let mut v: serde_json::Value = serde_json::from_str(&text).unwrap();
            v["version"] = serde_json::json!(version);
            if let Some(e) = engine {
                v["engine"] = serde_json::json!(e);
            }
            std::fs::write(config_path(&dir), serde_json::to_string_pretty(&v).unwrap()).unwrap();
        };
        let unknown = format!("Unknown configuration version in {}.", config_path(&dir).display());
        write(2, Some("mysql"));
        assert_eq!(load_config(&dir).map(|(c, _)| c.engine), Ok(Some("mysql".to_string())));
        write(1, Some("mysql"));
        assert_eq!(load_config(&dir).err(), Some(unknown.clone()));
        write(2, None);
        assert_eq!(load_config(&dir).err(), Some(unknown.clone()));
        write(3, None);
        assert_eq!(load_config(&dir).err(), Some(unknown));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_configuration_that_does_not_parse_is_refused_with_its_place_and_none_of_its_text() {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::random_token()));
        fs::create_dir_all(&dir).unwrap();
        let path = config_path(&dir);
        for (text, place) in [("{ planted", "(line 1, column 3)"), ("{\n \"version\": \"planted words\"}", "(line 2, column 27)"), ("\"planted words\"", "(line 1, column 15)")] {
            fs::write(&path, text).unwrap();
            assert_eq!(load_config(&dir).err(), Some(format!("{} is not a Chopmark configuration {place}.", path.display())));
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Records each step and does it on the real disk.
    struct Recorder(Vec<String>);

    impl Steps for Recorder {
        fn write_file(&mut self, path: &Path, content: &[u8]) -> std::io::Result<()> {
            self.0.push(format!("write {}", path.file_name().unwrap().to_string_lossy().split('.').next().unwrap()));
            Disk.write_file(path, content)
        }
        fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.0.push(format!("rename to {}", to.file_name().unwrap().to_string_lossy()));
            Disk.rename(from, to)
        }
        fn sync_dir(&mut self, dir: &Path) -> std::io::Result<()> {
            self.0.push(format!("sync folder {}", dir.file_name().unwrap().to_string_lossy()));
            Disk.sync_dir(dir)
        }
        fn remove(&mut self, path: &Path) {
            Disk.remove(path)
        }
    }

    #[test]
    fn a_durable_write_flushes_the_folder_after_the_rename() {
        // Finding 7: the rename is an entry in the folder; until the folder is flushed,
        // a crash can bring back the old record, or none.
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        fs::create_dir_all(&dir).unwrap();
        let mut recorder = Recorder(Vec::new());
        write_atomic_with(&mut recorder, &dir.join("record.json"), b"{}").unwrap();
        let folder = dir.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(recorder.0, vec!["write record".to_string(), "rename to record.json".to_string(), format!("sync folder {folder}")]);
        assert_eq!(fs::read(dir.join("record.json")).unwrap(), b"{}");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Records the folders flushed, without touching the disk.
    struct Folders(Vec<PathBuf>);

    impl Steps for Folders {
        fn write_file(&mut self, _: &Path, _: &[u8]) -> std::io::Result<()> {
            Ok(())
        }
        fn rename(&mut self, _: &Path, _: &Path) -> std::io::Result<()> {
            Ok(())
        }
        fn sync_dir(&mut self, dir: &Path) -> std::io::Result<()> {
            self.0.push(dir.to_path_buf());
            Ok(())
        }
        fn remove(&mut self, _: &Path) {}
    }

    #[test]
    fn a_file_named_without_a_folder_flushes_the_current_folder_not_an_empty_path() {
        // Design section 16.1, "Small": Path::new("x.json").parent() is the empty path.
        let mut folders = Folders(Vec::new());
        write_atomic_with(&mut folders, Path::new("record.json"), b"{}").unwrap();
        assert_eq!(folders.0, vec![PathBuf::from(".")]);
        assert_eq!(parent_of(Path::new("data")), Path::new("."));
        assert_eq!(parent_of(Path::new("/a/b")), Path::new("/a"));
        assert!(sync_dir(parent_of(Path::new("record.json"))).is_ok());
    }

    /// A configuration as an earlier build wrote it, with the given table settings and extra fields.
    fn earlier_config(tables: &str, extra: &str) -> String {
        format!(
            r#"{{"version":1,"createdAt":"2026-12-12T00:00:00.000Z",
               "database":{{"label":"app on 127.0.0.1:5432","host":"127.0.0.1","port":"5432","database":"app","databaseOid":"16384","systemIdentifier":"7","serverVersion":"16","installationId":"i"}},
               "readerUrl":"postgresql://r:p@127.0.0.1:5432/app?sslmode=disable","writerUrl":"postgresql://w:p@127.0.0.1:5432/app?sslmode=disable",
               "roles":{{"reader":"r","writer":"w"}},"tables":[{tables}],"port":7420,"tokenSha256":"00",
               "passphrase":{{"algorithm":"scrypt","N":131072,"r":8,"p":1,"keyLength":32,"salt":"","hash":""}},
               "approverLabel":"a","retentionDays":30{extra}}}"#
        )
    }

    #[test]
    fn a_configuration_holding_a_removed_setting_is_refused_with_what_it_holds() {
        // Design section 21.2: an acknowledged trigger, an automatic column or an accepted
        // table; and (21.3, 21.4) an unencrypted connection to another machine.
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        fs::create_dir_all(&dir).unwrap();
        let plain = r#"{"schema":"public","name":"plain"}"#;
        let empty = r#"{"schema":"public","name":"old_but_plain","automaticColumns":[],"acknowledgedTriggers":[],"acceptUnseenEffects":false}"#;
        for (tables, extra, said) in [
            (r#"{"schema":"public","name":"t","automaticColumns":["updated_at"],"acknowledgedTriggers":[],"acceptUnseenEffects":false}"#, "", "automatic columns (public.t.updated_at)"),
            (r#"{"schema":"public","name":"t","automaticColumns":[],"acknowledgedTriggers":["touch"],"acceptUnseenEffects":false}"#, "", "acknowledged triggers (public.t.touch)"),
            (r#"{"schema":"public","name":"t","automaticColumns":[],"acknowledgedTriggers":[],"acceptUnseenEffects":true}"#, "", "accept unseen effects (public.t)"),
            (plain, r#","allowUnencryptedRemoteDatabase":true"#, "an unencrypted connection to a database on another machine (--allow-unencrypted-remote-database)"),
        ] {
            fs::write(config_path(&dir), earlier_config(tables, extra)).unwrap();
            let refused = load_config(&dir).expect_err(said);
            assert!(refused.contains("was written by an earlier version of Chopmark"), "{refused}");
            assert!(refused.contains(said), "{said}: {refused}");
            assert!(refused.contains("not supported in this release"), "{refused}");
            assert!(refused.contains("init --replace"), "{refused}");
        }
        // Empty lists and false, as earlier builds wrote them for a plain table, hold nothing.
        fs::write(config_path(&dir), earlier_config(&format!("{plain},{empty}"), r#","allowUnencryptedRemoteDatabase":false"#)).unwrap();
        let (config, _) = load_config(&dir).unwrap();
        assert_eq!(config.tables.len(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn limit_variables_are_upper_snake_case() {
        assert_eq!(limit_variable("maxImageBytes"), "CHOPMARK_LIMIT_MAX_IMAGE_BYTES");
        assert_eq!(limit_variable("passphraseMaxFailures"), "CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES");
    }

    #[test]
    fn environment_overrides_limits_with_positive_whole_numbers_only() {
        let env = |name: &str| match name {
            "CHOPMARK_LIMIT_MAX_ROWS" => Some("100".to_string()),
            "CHOPMARK_LIMIT_READ_TIMEOUT_MS" => Some(String::new()),
            _ => None,
        };
        let limits = Limits::default().with_environment(&env).unwrap();
        assert_eq!(limits.max_rows, 100);
        assert_eq!(limits.read_timeout_ms, 5000);
        for bad in ["0", "-1", "1.5", "ten", "+3"] {
            let env = move |name: &str| (name == "CHOPMARK_LIMIT_MAX_ROWS").then(|| bad.to_string());
            assert!(Limits::default().with_environment(&env).is_err(), "{bad}");
        }
    }

    #[test]
    fn h4_the_write_time_limit_is_set_as_the_other_limits_are_and_never_written_by_init() {
        // Rulings H3, H4: 60 s by default, CHOPMARK_LIMIT_WRITE_TIMEOUT_MS or config.json's
        // writeTimeoutMs over it; the limits init writes to config.json are as before.
        assert_eq!(Limits::default().write_timeout_ms, 60_000);
        let env = |name: &str| (name == "CHOPMARK_LIMIT_WRITE_TIMEOUT_MS").then(|| "2500".to_string());
        assert_eq!(Limits::default().with_environment(&env).unwrap().write_timeout_ms, 2500);
        let written = serde_json::to_value(Limits::default()).unwrap();
        assert!(written.get("writeTimeoutMs").is_none(), "{written}");
        assert_eq!(written.as_object().unwrap().len(), 18);
        let mut config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        config.limits = Some(serde_json::json!({ "writeTimeoutMs": 1500 }));
        assert_eq!(limits_of(&config).unwrap().write_timeout_ms, 1500);
    }
}
