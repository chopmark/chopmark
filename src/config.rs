// Chopmark's own configuration and data directory (interface section 4).
//
//   <dir>/.gitignore     "*", so the directory is never committed by accident
//   <dir>/config.json    connection strings for the two roles, hashes, settings (mode 0600)
//   <dir>/changes/       one JSON file per change (mode 0600)

use crate::catalog::{DatabaseIdentity, TableSettings};
use crate::passphrase::PassphraseHash;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 7420;
pub const DEFAULT_RETENTION_DAYS: u64 = 30;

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
            catalog_max_bytes: crate::pg::DEFAULT_CATALOG_BUDGET,
            privilege_check_interval_ms: 60_000,
            max_http_connections: 64,
        }
    }
}

/// Every limit with its environment variable, `CHOPMARK_LIMIT_<NAME>`.
const LIMIT_NAMES: [&str; 17] = [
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
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub version: u32,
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
    /// init was given --allow-unencrypted-remote-database (design section 15.2).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_unencrypted_remote_database: bool,
    /// The secret apply's database lock keys are derived with (design section 17): 32
    /// random bytes in base64url. Never sent to the agent, never printed. A
    /// configuration from before slice 5 has none until serve makes one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_secret: Option<String>,
}

impl Config {
    pub fn reader(&self) -> Result<crate::pg::ConnInfo, String> {
        crate::pg::ConnInfo::parse_with(&self.reader_url, self.allow_unencrypted_remote_database)
    }

    pub fn writer(&self) -> Result<crate::pg::ConnInfo, String> {
        crate::pg::ConnInfo::parse_with(&self.writer_url, self.allow_unencrypted_remote_database)
    }
}

pub fn default_dir() -> PathBuf {
    match std::env::var("CHOPMARK_DIR") {
        Ok(d) if !d.is_empty() => absolute(Path::new(&d)),
        _ => absolute(Path::new(".chopmark")),
    }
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

/// Creates the data directory and its changes folder, and flushes both folders
/// and the folder above, so that no record is ever written into a folder a
/// crash could lose (design section 15.1, finding 7).
pub fn ensure_data_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    set_mode(dir, 0o700)?;
    let changes = changes_dir(dir);
    if !changes.exists() {
        fs::create_dir_all(&changes)?;
        set_mode(&changes, 0o700)?;
    }
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        write_new_private(&ignore, b"# Chopmark data: connection strings and row images. Never commit.\n*\n")?;
    }
    sync_dir(parent_of(dir))?;
    sync_dir(dir)?;
    sync_dir(&changes)
}

/// The folder a path is in; "." for a bare name, whose parent is the empty path
/// (which cannot be opened, so it must not be flushed as it is).
pub fn parent_of(path: &Path) -> &Path {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    }
}

/// Creates (or truncates) a file readable only by its owner.
pub fn write_new_private(path: &Path, content: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(content)?;
    file.sync_all()?;
    Ok(())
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
        let _ = fs::remove_file(path);
    }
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

pub fn load_config(dir: &Path) -> Result<(Config, Limits), String> {
    let path = config_path(dir);
    if !path.exists() {
        return Err(format!("No Chopmark configuration at {}. Run \"chopmark init\" first, or pass --dir.", path.display()));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let config: Config = serde_json::from_str(&text).map_err(|e| format!("{} is not a Chopmark configuration: {e}", path.display()))?;
    if config.version != 1 {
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
}
