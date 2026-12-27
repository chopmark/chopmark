// `chopmark demo`: a trial on a throwaway database, in one command (design section 37, rulings
// R-DEMO-1 to R-DEMO-14).
//
// It finds the Postgres programs that are on the machine, makes a cluster in a private folder in
// the temporary folder, reached over a Unix socket only, and runs this same program's real `init`
// and `serve` on it as child processes. Then it proposes one sample change over MCP, as any agent
// would, prints where to review it, and waits. When it ends it stops both and removes the folder.
//
// Three rules hold everywhere here:
//   - no child gets a variable of Chopmark's or Postgres's from the person's environment, and the
//     demo reads none itself: with one, it could reach a real database (`command_for`);
//   - each child is kept in `Demo` from the moment it runs, and has a process group of its own, so
//     that the end finds every one, and Ctrl+C reaches the demo alone, which stops them in order;
//   - only `Demo::end` stops what the demo started and removes its folder, whatever ended it.
//
// And one for what a killed demo left (`clear_leftover`): anyone may have made the folder. So it is
// held open, nothing in it is followed when it is a link or read when it is not a small plain file,
// and a process or a segment of shared memory counts as its own only by what the system says of it.

use crate::bridge::{Bounds, Bridge};
use crate::config::{make_private_dir, write_new_private};
use crate::held_folder::{Entry, HeldFolder, Kind, Removal};
use crate::pg::{Conn, ConnInfo};
use crate::processes;
use crate::shared_memory::{ATTACHED, Segment, State};
use crate::term::{Line, Printer, Refusal, count, error_text, plain_lines, wrap};
use crate::util::{hex, random_bytes, random_token, shell_word};
use serde_json::{Value, json};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{BufRead, IsTerminal, Read};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio::signal::unix::{Signal, SignalKind, signal};
use tokio::sync::mpsc;

/// The versions of Postgres the demo uses: those Chopmark is tested on.
const OLDEST: u32 = 14;
const NEWEST: u32 = 18;
const PROGRAMS: [&str; 3] = ["initdb", "pg_ctl", "postgres"];
/// The ports it picks from. Never 7420, where the person's own Chopmark is.
const PORTS: std::ops::RangeInclusive<u16> = 7421..=7430;

/// The demo's folder: this, then 12 hexadecimal digits. In it:
const NAME: &str = "chopmark-demo-";
const NAME_DIGITS: usize = 12;
/// the lock, held for as long as the demo runs;
const LOCK: &str = "lock";
/// the mark that a demo made the folder, written once the lock is held, and removed last;
const MARKER: &str = "chopmark-demo.txt";
const MARKER_TEXT: &str = "chopmark demo made this folder and removes it when it ends.\nIf that demo was killed, the next one removes it.\n";
/// the cluster, and Chopmark's data directory.
const CLUSTER: &str = "cluster";
const DATA: &str = "data";
/// Postgres's own file in the cluster, with its process id and its shared memory; it writes a few
/// lines, the longest a path.
const PID_FILE: &str = "postmaster.pid";
const PID_FILE_MOST: u64 = 16 * 1024;
/// What else a demo has directly in its folder, the `.gitignore` from init. A link in place of one
/// was not made by a demo. With an entry that is not in this list, the lock, the marker, the cluster
/// and the data directory, a folder is not removed (`demo_makes`): a file made here belongs in it.
const OTHERS: [&str; 11] = [".gitignore", "owner-password", "agent-token", "mcp.json", "initdb.log", "postgres.log", "init.log", "serve.log", "stop.log", ".s.PGSQL.5432", ".s.PGSQL.5432.lock"];
/// How old a folder without a marker must be before it counts as left: a demo makes its folder a
/// moment before the marker.
const YOUNG_SECONDS: i64 = 60;

/// The folders on every child's PATH, after that of the Postgres programs.
const SYSTEM_PATH: [&str; 4] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/// How long a `postgres` has to say its version.
const PROBE_SECONDS: u64 = 5;

/// How long each part of the end may take, in seconds, before the next, harder one. `most_seconds`
/// adds them up, and docs/INTERFACE.md gives the sums.
const STEP_ENDS: u64 = 20;
const STEP_TERM: u64 = 5;
const SERVE_TERM: u64 = 10;
const SHUTDOWN: u64 = 25;
const PG_CTL_ENDS: u64 = 2;
const POSTGRES_INT: u64 = 10;
const POSTGRES_QUIT: u64 = 5;
/// After SIGKILL, for the system to collect what was killed.
const KILLED: u64 = 5;
const MEMORY_FREE: u64 = 10;
const REMOVAL_AGAIN: u64 = 2;
/// After this long the demo says that it is still stopping.
const STILL_AFTER: Duration = Duration::from_secs(2);

/// The longest the end can take, by what runs: the limits above, one after the other.
const fn most_seconds(step: bool, serve: bool, server: bool) -> u64 {
    let step = if step { STEP_ENDS + STEP_TERM + KILLED } else { 0 };
    let serve = if serve { SERVE_TERM + KILLED } else { 0 };
    // pg_ctl that does not end is killed too.
    let server = if server { SHUTDOWN + PG_CTL_ENDS + KILLED + POSTGRES_INT + POSTGRES_QUIT + KILLED } else { 0 };
    step + serve + server + MEMORY_FREE + REMOVAL_AGAIN
}

/// The socket's name in the folder, and the longest path a socket can have on macOS and Linux.
const SOCKET: &str = "/.s.PGSQL.5432";
const SOCKET_PATH: usize = 103;

const ADMIN: &str = "demo_admin";
const OWNER: &str = "demo_owner";
const DATABASE: &str = "demo";
const CLIENT: &str = "chopmark demo sample";
const SAMPLE_REASON: &str = "Sample from chopmark demo: move customer 1 to the pro plan and clear the note.";
const UNDO_REASON: &str = "Undo from chopmark demo: put customer 1 back as it was.";

const NO_TERMINAL: &str = "chopmark demo needs a terminal, for what it shows and for what you type. It shows an approval passphrase, which must go to a person, not into a file or to an agent. Run it yourself in a terminal window. Nothing was changed.";
const INSTALL: &str = "Install Postgres with `brew install postgresql@17` on macOS, or with `sudo apt install postgresql` on Debian and Ubuntu (that package also starts a Postgres service of its own). If the programs are in another folder, name it with --pg-bin. Then run the demo again. Nothing was changed.";

// ---- the environment (R-DEMO-2) ------------------------------------------------------------------

/// Whether a child process of the demo may be given the environment variable of this name.
pub fn keeps_variable(name: &OsStr) -> bool {
    let name = name.as_bytes();
    !name.starts_with(b"CHOPMARK_") && !name.starts_with(b"PG")
}

/// A command with this environment less Chopmark's and Postgres's variables, and with a PATH of the
/// Postgres folder and the system's own folders alone. Every process the demo starts begins here.
/// Postgres's programs run others by name (initdb runs `locale`), and the person's PATH can hold a
/// project's `node_modules/.bin`.
fn command_for(program: &Path, postgres: &Path) -> Command {
    let mut command = Command::new(program);
    command.env_clear().envs(std::env::vars_os().filter(|(name, _)| keeps_variable(name))).env("PATH", child_path(postgres)).stdin(Stdio::null());
    command
}

fn child_path(postgres: &Path) -> OsString {
    let system = || SYSTEM_PATH.iter().map(PathBuf::from);
    // A folder with a colon in its name cannot stand on a PATH: its programs are then found only by
    // their whole path, which is how the demo starts them.
    std::env::join_paths(std::iter::once(postgres.to_path_buf()).chain(system())).unwrap_or_else(|_| SYSTEM_PATH.join(":").into())
}

// ---- refusals before anything is made (R-DEMO-12) ------------------------------------------------

/// Why the demo does not run as this effective user id, or None when it may.
pub fn refuse_root(euid: u32) -> Option<String> {
    (euid == 0).then(|| "chopmark demo does not run as root. Postgres does not run as root, and the demo does not switch users. Run it as an ordinary user. Nothing was changed.".to_string())
}

/// The temporary folder the demo uses: the person's, or /tmp when a socket's path there would be
/// too long, or is one that a connection string or a terminal cannot carry.
fn base_folder() -> Result<PathBuf, String> {
    let folder = crate::config::absolute(&std::env::temp_dir());
    if !folder.is_dir() {
        return Err(format!("The temporary folder {} is not there. Set TMPDIR to a folder that is, and run the demo again. Nothing was changed.", shown(&folder)));
    }
    let base = if socket_fits(&folder) { folder } else { PathBuf::from("/tmp") };
    match repository_of(&base) {
        Some(top) => Err(format!(
            "The temporary folder {} is inside a git repository ({}). The demo keeps passwords in its folder there while it runs, and git could record them. Set TMPDIR to a folder outside any repository, and run the demo again. Nothing was changed.",
            shown(&base),
            shown(&top)
        )),
        None => Ok(base),
    }
}

fn socket_fits(base: &Path) -> bool {
    let Some(text) = base.to_str() else { return false };
    let length = text.trim_end_matches('/').len() + 1 + NAME.len() + NAME_DIGITS + SOCKET.len();
    length <= SOCKET_PATH && !text.chars().any(|c| c == ',' || crate::term::hidden(c))
}

/// The nearest folder from this one up that holds a `.git`.
fn repository_of(folder: &Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    real.ancestors().find(|a| a.join(".git").symlink_metadata().is_ok()).map(Path::to_path_buf)
}

/// A path in a sentence.
fn shown(path: &Path) -> String {
    crate::term::name(&path.to_string_lossy())
}

// ---- finding Postgres (R-DEMO-13) ----------------------------------------------------------------

/// The Postgres the demo uses.
#[derive(Debug, PartialEq)]
pub struct Found {
    /// The folder that holds `initdb`, `pg_ctl` and `postgres`.
    pub folder: PathBuf,
    pub major: u32,
}

/// The usual places of Postgres programs that are there below `root` ("/" but in tests): Homebrew
/// on both kinds of Mac, Postgres.app, and Debian's packages.
pub fn usual_places(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for (parent, before) in [
        ("opt/homebrew/opt", "postgresql@"),
        ("usr/local/opt", "postgresql@"),
        ("Applications/Postgres.app/Contents/Versions", ""),
        ("usr/lib/postgresql", ""),
    ] {
        let names = std::fs::read_dir(root.join(parent)).into_iter().flatten().flatten().map(|e| e.file_name());
        let mut versions: Vec<(u32, OsString)> = names.filter_map(|n| Some((n.to_str()?.strip_prefix(before)?.parse().ok()?, n))).collect();
        versions.sort();
        out.extend(versions.into_iter().map(|(_, name)| root.join(parent).join(name).join("bin")).filter(|bin| bin.is_dir()));
    }
    out
}

/// The folders of a PATH that the demo searches after the usual places, in order: no relative
/// entry, and none in a `node_modules`, however it is written. npx puts a project's
/// `node_modules/.bin` on PATH, so a project could otherwise bring an `initdb` of its own.
pub fn path_places(path: &OsStr) -> Vec<PathBuf> {
    let in_modules = |p: &Path| p.components().any(|c| matches!(c, Component::Normal(name) if name.eq_ignore_ascii_case("node_modules")));
    let mut out: Vec<PathBuf> = Vec::new();
    for entry in std::env::split_paths(path) {
        let leads_there = in_modules(&entry) || std::fs::canonicalize(&entry).is_ok_and(|real| in_modules(&real));
        if entry.is_absolute() && !leads_there && !out.contains(&entry) {
            out.push(entry);
        }
    }
    out
}

/// The programs the demo needs that this folder does not have as files a user may run.
fn missing(folder: &Path) -> Vec<String> {
    let runs = |name: &str| std::fs::metadata(folder.join(name)).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0);
    PROGRAMS.iter().filter(|name| !runs(name)).map(|name| name.to_string()).collect()
}

/// The major version in what `postgres --version` writes: "postgres (PostgreSQL) 17.2 (Homebrew)".
fn major_in(text: &str) -> Option<u32> {
    let digits: String = text.split_once("(PostgreSQL) ")?.1.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

fn wrong_version(major: u32, folder: &Path) -> String {
    format!("Postgres {major} in {} is not a version the demo can use. It needs Postgres {OLDEST} to {NEWEST}. {INSTALL}", shown(folder))
}

/// Chooses among `places`, in order: the newest version from 14 to 18, and of two alike the first.
/// `version` runs a folder's `postgres --version` and gives what it wrote; it is asked only of a
/// folder that holds all three programs. The error is the whole refusal, as text.
pub fn choose(places: &[PathBuf], version: &dyn Fn(&Path) -> Option<String>) -> Result<Found, String> {
    let mut best: Option<Found> = None;
    let mut outside: Option<Found> = None;
    for folder in places.iter().filter(|p| missing(p).is_empty()) {
        let Some(major) = version(folder).as_deref().and_then(major_in) else { continue };
        let kept = if (OLDEST..=NEWEST).contains(&major) { &mut best } else { &mut outside };
        if kept.as_ref().is_none_or(|k| major > k.major) {
            *kept = Some(Found { folder: folder.clone(), major });
        }
    }
    match (best, outside) {
        (Some(found), _) => Ok(found),
        (None, Some(found)) => Err(wrong_version(found.major, &found.folder)),
        (None, None) => {
            let looked: Vec<String> = places.iter().map(|p| shown(p)).collect();
            let looked = if looked.is_empty() { String::new() } else { format!(" On this machine that meant: {}.", looked.join(", ")) };
            Err(format!(
                "chopmark demo found no folder with the Postgres programs initdb, pg_ctl and postgres. It looked where Homebrew, Postgres.app and Debian's packages put them, and then on PATH.{looked} {INSTALL}"
            ))
        }
    }
}

/// What a folder's `postgres --version` gave.
enum Answer {
    Text(String),
    Nothing,
    /// It did not end in time, and was killed.
    Silent,
}

/// A program that only answers a question. It is killed, with what it started, when this is dropped:
/// after its answer, when it takes too long, and when a signal ends the demo while it runs.
struct Probe(Child);

impl Drop for Probe {
    fn drop(&mut self) {
        processes::signal(-(self.0.id() as i32), libc::SIGKILL);
        let _ = self.0.wait();
    }
}

async fn version_of(folder: &Path) -> Answer {
    let mut command = command_for(&folder.join("postgres"), folder);
    command.arg("--version").current_dir("/").stdout(Stdio::piped()).stderr(Stdio::null()).process_group(0);
    let Ok(mut probe) = command.spawn().map(Probe) else { return Answer::Nothing };
    let mut status = None;
    if !until(PROBE_SECONDS, || {
        status = probe.0.try_wait().transpose();
        status.is_some()
    })
    .await
    {
        return Answer::Silent;
    }
    let Some(out) = probe.0.stdout.take().filter(|_| matches!(status, Some(Ok(s)) if s.success())) else { return Answer::Nothing };
    // Something it started can still hold the pipe: read what is there, and wait for no more.
    // SAFETY: the descriptor is open for as long as `out` is, and the call takes only numbers.
    unsafe { libc::fcntl(out.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let mut text = Vec::new();
    let _ = out.take(4096).read_to_end(&mut text);
    if text.is_empty() { Answer::Nothing } else { Answer::Text(String::from_utf8_lossy(&text).into_owned()) }
}

/// What to say of programs that ran and gave no version: as a rule they are a version manager's
/// scripts, which call a program that only the person's own PATH leads to (ruling R3-SHIM).
fn no_answer(folder: &Path) -> String {
    format!(
        "The programs in {} did not answer when asked for their version. That happens with the shims of a version manager, since the demo runs programs without your PATH. --pg-bin needs the folder of the real programs; `pg_config --bindir` prints it, where that program exists",
        shown(folder)
    )
}

fn silent(folder: &Path) -> String {
    format!("The postgres in {} did not say its version within {PROBE_SECONDS} seconds, and was stopped", shown(folder))
}

/// The Postgres to use: the one in the folder the person named, or the best one found. With it, a
/// sentence for each folder that was passed over because its `postgres` did not answer.
async fn find(named: Option<&Path>) -> Result<(Found, Vec<String>), String> {
    let Some(folder) = named.map(crate::config::absolute) else {
        let mut places = usual_places(Path::new("/"));
        places.extend(path_places(&std::env::var_os("PATH").unwrap_or_default()));
        return search(&places).await;
    };
    let missing = missing(&folder);
    if !missing.is_empty() {
        return Err(format!("The folder given with --pg-bin, {}, does not hold {} as a program this user can run. {INSTALL}", shown(&folder), crate::term::and_list(&missing)));
    }
    let major = match version_of(&folder).await {
        Answer::Text(text) => major_in(&text),
        Answer::Nothing => return Err(format!("{}. {INSTALL}", no_answer(&folder))),
        Answer::Silent => return Err(format!("{}. {INSTALL}", silent(&folder))),
    };
    match major {
        Some(major) if (OLDEST..=NEWEST).contains(&major) => Ok((Found { folder, major }, Vec::new())),
        Some(major) => Err(wrong_version(major, &folder)),
        None => Err(format!("The postgres in {} did not say which version it is. {INSTALL}", shown(&folder))),
    }
}

/// The best Postgres in these folders, asking each that holds the programs for its version.
async fn search(places: &[PathBuf]) -> Result<(Found, Vec<String>), String> {
    let (mut answers, mut passed) = (Vec::new(), Vec::new());
    for place in places.iter().filter(|p| missing(p).is_empty()) {
        match version_of(place).await {
            Answer::Text(text) => answers.push((place, text)),
            Answer::Nothing => passed.push(format!("{}. That folder is passed over.", no_answer(place))),
            Answer::Silent => passed.push(format!("{}. That folder is passed over.", silent(place))),
        }
    }
    match choose(places, &|folder| answers.iter().find(|(place, _)| *place == folder).map(|(_, text)| text.clone())) {
        Ok(found) => Ok((found, passed)),
        // Programs were found, and none answered: not the refusal that says there are none.
        Err(_) if answers.is_empty() && !passed.is_empty() => Err(format!("{} {INSTALL}", passed.join(" "))),
        Err(why) => Err(passed.into_iter().chain([why]).collect::<Vec<_>>().join(" ")),
    }
}

// ---- the port (R-DEMO-7) -------------------------------------------------------------------------

/// The port for serve, with its listeners: they are kept until serve starts, so that no other
/// program takes it meanwhile. A port is free when serve's own way of listening works on it.
async fn pick_port(named: Option<u16>) -> Result<(u16, Vec<tokio::net::TcpListener>), String> {
    if let Some(port) = named {
        return Ok((port, crate::web::bind(port).await?));
    }
    for port in PORTS {
        if let Ok(held) = crate::web::bind(port).await {
            return Ok((port, held));
        }
    }
    Err(format!(
        "Ports {} to {} are all in use on this machine, and the demo stops no other program. Give it a free port with --port <n>. Nothing was changed.",
        PORTS.start(),
        PORTS.end()
    ))
}

// ---- the folder (R-DEMO-3) -----------------------------------------------------------------------

/// A demo's folder, held open: this demo's own, or one an earlier demo left. The lock is free again
/// when this is dropped, or the demo ends in any way.
struct Folder {
    path: PathBuf,
    name: OsString,
    /// The folder it is in.
    base: HeldFolder,
    held: HeldFolder,
    _lock: File,
}

fn is_demo_name(name: &OsStr) -> bool {
    name.to_str().and_then(|n| n.strip_prefix(NAME)).is_some_and(|d| d.len() == NAME_DIGITS && d.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// Takes the lock without waiting; false when another process has it.
fn lock(file: &File) -> std::io::Result<bool> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

impl Folder {
    fn make(base: &Path) -> Result<Folder, String> {
        let once = || {
            let name = format!("{NAME}{}", hex(&random_bytes::<{ NAME_DIGITS / 2 }>()));
            let path = base.join(&name);
            Folder::make_named(base, name.into()).map_err(|e| (e.kind(), format!("Could not make the demo's folder {}: {e}.", shown(&path))))
        };
        // Another demo that takes a new, still empty folder for a left one can have removed it.
        once().or_else(|(kind, why)| if kind == std::io::ErrorKind::NotFound { once().map_err(|(_, why)| why) } else { Err(why) })
    }

    fn make_named(base: &Path, name: OsString) -> std::io::Result<Folder> {
        let path = base.join(&name);
        let base = HeldFolder::open(&std::fs::canonicalize(base)?)?;
        make_private_dir(&path)?;
        // The lock is held before the marker is there: a demo that starts now and finds the marker
        // finds the lock taken too.
        let filled = || {
            let held = HeldFolder::open(&path)?;
            write_new_private(&path.join(LOCK), b"")?;
            let file = held.file(OsStr::new(LOCK))?;
            if !lock(&file)? {
                return Err(std::io::Error::other("another program holds its lock"));
            }
            write_new_private(&path.join(MARKER), MARKER_TEXT.as_bytes())?;
            Ok((held, file))
        };
        match filled() {
            Ok((held, lock)) => Ok(Folder { path, name, base, held, _lock: lock }),
            Err(e) => {
                for own in [MARKER, LOCK] {
                    let _ = std::fs::remove_file(path.join(own));
                }
                let _ = std::fs::remove_dir(&path);
                Err(e)
            }
        }
    }

    /// Removes the folder, following no link: the one that is held open and was checked, or none.
    /// The marker and the lock go last, so that a folder whose removal was cut short is still one
    /// the next demo removes.
    async fn remove(&self) -> Removal {
        let mut result = self.base.remove(&self.name, &self.held, &[MARKER, LOCK]).await;
        // A process that has just ended can leave a last file behind.
        for _ in 0..REMOVAL_AGAIN * 10 {
            if !matches!(result, Removal::Failed(_)) {
                break;
            }
            pause(100).await;
            result = self.base.remove(&self.name, &self.held, &[MARKER, LOCK]).await;
        }
        result
    }

    /// What Postgres wrote in the cluster about itself, and the inode number of the cluster's folder;
    /// None when there is none. An error when it is not what a Postgres writes: a link on the way, no
    /// plain file, or a large one.
    fn pid_file(&self) -> std::io::Result<Option<(String, u64)>> {
        let cluster = OsStr::new(CLUSTER);
        let Some(entry) = self.held.find(cluster)? else { return Ok(None) };
        let held = self.held.folder(cluster, &entry)?;
        let name = OsStr::new(PID_FILE);
        if held.find(name)?.is_none() {
            return Ok(None);
        }
        let text = held.read(name, PID_FILE_MOST)?;
        Ok(Some((String::from_utf8_lossy(&text).into_owned(), entry.id.inode)))
    }

    /// The shared memory that file names.
    fn segment(&self) -> Option<Segment> {
        let (text, inode) = self.pid_file().ok()??;
        Segment::named(&text, inode)
    }
}

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Waits until `done`, at most so many seconds; whether it was.
async fn until(seconds: u64, mut done: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + Duration::from_secs(seconds);
    loop {
        if done() {
            return true;
        }
        if Instant::now() >= end {
            return false;
        }
        pause(20).await;
    }
}

// ---- what a killed demo left (R-DEMO-11) ---------------------------------------------------------

/// What a process is to a demo's folder.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Role {
    /// Its Postgres: a `postgres` that was started with the folder's cluster as its data directory.
    Postgres,
    /// Its serve: a `chopmark serve` that was started with the folder's data directory.
    Serve,
    /// A step of a demo that was killed while it started; it ends by itself.
    Step,
}

/// What a process is to the folder of this name, by the words it was started with and by nothing
/// else. `is_folder` says whether a path of that name is the folder itself.
fn role(args: &[OsString], name: &OsStr, is_folder: &dyn Fn(&Path) -> bool) -> Option<Role> {
    let program = Path::new(args.first()?).file_name()?;
    // A demo gives whole paths. A relative one belongs to the folder that process works in.
    let after = |option: &str, inside: &str| {
        let value = args.iter().position(|a| a == option).and_then(|at| args.get(at + 1)).map(Path::new);
        value.is_some_and(|v| v.is_absolute() && v.file_name() == Some(OsStr::new(inside)) && v.parent().is_some_and(|p| p.file_name() == Some(name) && is_folder(p)))
    };
    let own = std::env::current_exe().ok();
    let chopmark = program == "chopmark" || own.as_deref().and_then(Path::file_name) == Some(program);
    let word = args.get(1).and_then(|a| a.to_str()).unwrap_or_default();
    if program == "postgres" && after("-D", CLUSTER) {
        Some(Role::Postgres)
    } else if chopmark && word == "serve" && after("--dir", DATA) {
        Some(Role::Serve)
    } else if (matches!(program.to_str(), Some("initdb" | "pg_ctl")) && after("-D", CLUSTER)) || (chopmark && word == "init" && after("--dir", DATA)) {
        Some(Role::Step)
    } else {
        None
    }
}

/// What became of a folder that has a demo's name.
enum Left {
    /// Removed; and why its shared memory was left, when it was.
    Removed(Option<String>),
    /// Nothing is there any more.
    Gone,
    /// It stays, and why.
    Stays(&'static str),
}

const NOT_WHOLE: &str = "an earlier demo's folder, which could not be removed whole";
const SWAPPED: &str = "since it is no longer the folder that was checked";
const MORE: &str = "since it holds something that a demo does not make";
const NOT_A_DEMOS: &str = "which does not hold what a demo puts in its folder";

/// Looks at every folder with a demo's name in these places, and says what it did with each.
async fn clear_leftovers(places: &[PathBuf], out: &Printer) {
    let mut seen = Vec::new();
    for place in places {
        let Ok(real) = std::fs::canonicalize(place) else { continue };
        if seen.contains(&real) {
            continue;
        }
        let Ok(base) = HeldFolder::open(&real) else { continue };
        let mut names: Vec<OsString> = base.names().unwrap_or_default().into_iter().filter(|n| is_demo_name(n)).collect();
        names.sort();
        seen.push(real.clone());
        for name in names {
            // A signal is let in between two folders, however many there are.
            tokio::task::yield_now().await;
            let folder = place.join(&name);
            match clear_leftover(&real, name).await {
                Left::Removed(memory) => {
                    out.line(Line::done(format!("Removed what an earlier demo left: {}", folder.display())));
                    out.lines(&memory.map(|why| wrap(&why, 0, 2)).unwrap_or_default());
                }
                Left::Gone => {}
                Left::Stays(why) => out.lines(&wrap(&format!("Left alone: {}, {why}.", shown(&folder)), 0, 2)),
            }
        }
    }
}

/// Removes one folder, only when it is a real folder of this user with a demo's marker and a free
/// lock and nothing in it is a link that a demo would have made a file or a folder, and after its own
/// Postgres and serve have ended. `real` is the real path of the folder it is in.
async fn clear_leftover(real: &Path, name: OsString) -> Left {
    let Ok(base) = HeldFolder::open(real) else { return Left::Gone };
    let Ok(Some(found)) = base.find(&name) else { return Left::Gone };
    if found.kind != Kind::Folder {
        return Left::Stays("which has a demo's name but is a link or a file, not a folder");
    }
    if found.owner != processes::effective_user() {
        return Left::Stays("a demo's folder of another user");
    }
    let Ok(held) = base.folder(&name, &found) else { return Left::Stays("which could not be opened") };
    let Ok(names) = held.names() else { return Left::Stays("which could not be opened") };
    if names.iter().all(|n| n == LOCK) {
        return clear_empty(&base, &name, &held, !names.is_empty());
    }
    let marked = own_file(&held, MARKER).is_some() && held.read(OsStr::new(MARKER), 4096).is_ok_and(|text| text == MARKER_TEXT.as_bytes());
    let (true, Some(file)) = (marked, own_file(&held, LOCK)) else { return Left::Stays(NOT_A_DEMOS) };
    match lock(&file) {
        Ok(true) => {}
        Ok(false) => return Left::Stays("where another demo is running"),
        Err(_) => return Left::Stays("whose lock could not be taken"),
    }
    let folder = Folder { path: real.join(&name), name, base, held, _lock: file };
    let only_ours = || folder.held.names().is_ok_and(|names| names.iter().all(|n| demo_makes(n)));
    if !only_ours() {
        return Left::Stays(MORE);
    }
    if !is_real(&folder.held) {
        return Left::Stays("since something in it is a link, or not what a demo makes");
    }
    if let Err(why) = stop_leftover(&folder).await {
        return Left::Stays(why);
    }
    // Once more, since the wait can have been long.
    if !only_ours() {
        return Left::Stays(MORE);
    }
    // Read again: the Postgres that was just stopped has removed its own.
    let memory = match clear_segments(folder.segment()).await {
        Memory::Clear => None,
        Memory::InUse(_) if folder.segment().is_some_and(|s| matches!(s.state(), State::Used(ATTACHED))) => return Left::Stays(RUNS),
        Memory::InUse(why) | Memory::Left(why) => Some(why),
    };
    match folder.remove().await {
        Removal::Done => Left::Removed(memory),
        Removal::Swapped => Left::Stays(SWAPPED),
        Removal::Failed(_) => Left::Stays(NOT_WHOLE),
    }
}

/// A demo that was killed between making its folder and marking it leaves the folder empty, or with
/// an empty lock file. Neither call here can remove any content.
fn clear_empty(base: &HeldFolder, name: &OsStr, held: &HeldFolder, has_lock: bool) -> Left {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    if now.saturating_sub(held.entry.changed) <= YOUNG_SECONDS {
        return Left::Stays("which is empty and new: a demo may be starting there");
    }
    if has_lock {
        let empty = own_file(held, LOCK).filter(|file| file.metadata().is_ok_and(|m| m.len() == 0));
        let Some(file) = empty else { return Left::Stays(NOT_A_DEMOS) };
        if !lock(&file).unwrap_or(false) {
            return Left::Stays("where another demo is running");
        }
        if held.remove_file(OsStr::new(LOCK)).is_err() {
            return Left::Stays(NOT_WHOLE);
        }
    }
    if !base.entry(name).is_ok_and(|e| e.id == held.entry.id) {
        return Left::Stays(SWAPPED);
    }
    base.remove_empty(name).map_or(Left::Stays(NOT_WHOLE), |()| Left::Removed(None))
}

/// Opens a plain file of this user's in a demo's folder.
fn own_file(held: &HeldFolder, name: &str) -> Option<File> {
    let entry = held.entry(OsStr::new(name)).ok()?;
    (entry.owner == processes::effective_user()).then(|| held.file(OsStr::new(name)).ok())?
}

/// Whether a demo makes an entry of this name directly in its folder (ruling R3-NAMES). Two forms are
/// there for a moment only: init writes a file under a name of its own first (`config::write_atomic`),
/// and a removal moves a deep folder up (`HeldFolder::take`). A demo killed then leaves one.
fn demo_makes(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else { return false };
    let hex = |text: &str, length: usize| text.len() == length && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let half_written = |file: &str| {
        let own = name.strip_prefix(file).and_then(|n| n.strip_prefix('.')).and_then(|n| n.strip_suffix(".tmp")).and_then(|n| n.split_once('.'));
        own.is_some_and(|(pid, random)| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()) && hex(random, 12))
    };
    [LOCK, MARKER, CLUSTER, DATA].contains(&name)
        || OTHERS.contains(&name)
        || half_written("mcp.json")
        || half_written(".gitignore")
        || name.strip_prefix(crate::held_folder::DEEP).is_some_and(|random| hex(random, 16))
}

/// Whether what a demo makes in its folder is what a demo makes: the cluster and the data directory
/// are folders of this user when they are there, and nothing else of a demo's is a link or a folder.
fn is_real(held: &HeldFolder) -> bool {
    let fits = |name: &str, ok: &dyn Fn(&Entry) -> bool| held.find(OsStr::new(name)).is_ok_and(|e| e.is_none_or(|e| e.owner == processes::effective_user() && ok(&e)));
    [CLUSTER, DATA].iter().all(|n| fits(n, &|e| e.kind == Kind::Folder)) && OTHERS.iter().all(|n| fits(n, &|e| matches!(e.kind, Kind::File | Kind::Other)))
}

const RUNS: &str = "an earlier demo's folder, since a program of it still runs";

/// Stops the serve and the Postgres of a killed demo. What a process is, is read from the system
/// before every signal; a process id in a file is never enough, nor the folder a process works in.
async fn stop_leftover(folder: &Folder) -> Result<(), &'static str> {
    const UNSURE: &str = "an earlier demo's folder, since Chopmark cannot tell whether its programs still run";
    let is_folder = |path: &Path| HeldFolder::open(path).is_ok_and(|f| f.entry.id == folder.held.entry.id);
    let role_of = |args: &[OsString]| role(args, &folder.name, &is_folder);
    // Postgres itself wrote this number. It decides one thing: when that process is there and does
    // not tell what it is, neither does the demo guess.
    let written = folder.pid_file().map_err(|_| "since its postmaster.pid is not a file that Postgres wrote")?;
    let written = written.and_then(|(text, _)| text.lines().next()?.trim().trim_start_matches('-').parse().ok());
    if written.and_then(processes::one).is_some_and(|p| p.args.is_none()) {
        return Err(UNSURE);
    }
    let found: Vec<(i32, Role)> = processes::mine().ok_or(UNSURE)?.iter().filter_map(|p| Some((p.pid, role_of(p.args.as_deref()?)?))).collect();
    if found.iter().any(|(_, role)| *role == Role::Step) {
        return Err(RUNS);
    }
    for (which, signals) in [(Role::Serve, [libc::SIGTERM, libc::SIGKILL]), (Role::Postgres, [libc::SIGINT, libc::SIGQUIT])] {
        for pid in found.iter().filter(|(_, role)| *role == which).map(|(pid, _)| *pid) {
            // By its words alone here: when the folder was moved meanwhile, it still is that process.
            let there = || processes::one(pid).and_then(|p| p.args).is_some_and(|args| role(&args, &folder.name, &|_| true) == Some(which));
            for signal in signals {
                if there() && processes::one(pid).and_then(|p| role_of(&p.args?)) == Some(which) {
                    processes::signal(pid, signal);
                    until(10, || !there()).await;
                }
            }
            if there() {
                return Err(if is_folder(&folder.path) { RUNS } else { SWAPPED });
            }
        }
    }
    Ok(())
}

/// What became of the shared memory of a Postgres.
enum Memory {
    /// There is none any more.
    Clear,
    /// A program still has it after the wait: what to say.
    InUse(String),
    /// It is not the folder's own: what to say.
    Left(String),
}

/// Removes the segments a folder's Postgres made and did not remove, since it was killed. Its child
/// processes end by themselves then; they are attached to the segment until they do, so this waits
/// for that, and signals none of them.
async fn clear_segments(named: impl IntoIterator<Item = Segment>) -> Memory {
    let mut result = Memory::Clear;
    let start = Instant::now();
    for segment in named {
        let mut state = segment.remove();
        // The limit is for all of them together.
        until(MEMORY_FREE.saturating_sub(start.elapsed().as_secs()), || {
            if matches!(state, State::Used(_)) {
                state = segment.remove();
            }
            !matches!(state, State::Used(_))
        })
        .await;
        // A removal that was refused leaves it there.
        let left = |why| format!("Left alone: the shared memory segment {} that the folder's postmaster.pid names, since {why}.", segment.id);
        match state {
            State::Gone => {}
            State::Free if segment.state() == State::Gone => {}
            State::Free => result = Memory::Left(left("it could not be removed")),
            State::Used(why) => result = Memory::InUse(left(why)),
            State::Foreign(why) => result = Memory::Left(left(why)),
        }
    }
    result
}

// ---- how a demo ends -----------------------------------------------------------------------------

/// The three signals that end a demo. Their handlers stay for as long as the process lives, so one
/// that comes during the cleanup does nothing.
struct Stop([Signal; 3]);

impl Stop {
    fn new() -> std::io::Result<Stop> {
        Ok(Stop([signal(SignalKind::interrupt())?, signal(SignalKind::terminate())?, signal(SignalKind::hangup())?]))
    }

    async fn asked(&mut self) {
        let [interrupt, terminate, hangup] = &mut self.0;
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
            _ = hangup.recv() => {}
        }
    }
}

enum Ended {
    /// By a signal, or because the terminal is gone.
    Asked,
    /// Something failed, or a child ended by itself: what to print.
    Failed(Vec<Line>),
}

fn failed(text: impl AsRef<str>) -> Ended {
    Ended::Failed(error_text(text.as_ref()))
}

/// What the person typed, or that there is no terminal any more.
enum Typed {
    Line(String),
    Gone,
}

/// Reads the terminal on a thread of its own, which ends with the process.
fn typed() -> mpsc::UnboundedReceiver<Typed> {
    let (sender, receiver) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        loop {
            let mut line = Vec::new();
            let read = std::io::stdin().lock().read_until(b'\n', &mut line);
            let said = match read {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                // Ctrl+D also ends a read with nothing; then the terminal is still there.
                Ok(0) if std::io::stdin().is_terminal() => {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                Ok(0) | Err(_) => Typed::Gone,
                Ok(_) => Typed::Line(String::from_utf8_lossy(&line).into_owned()),
            };
            let over = matches!(said, Typed::Gone);
            if sender.send(said).is_err() || over {
                return;
            }
        }
    });
    receiver
}

// ---- the demo ------------------------------------------------------------------------------------

pub struct Options {
    pub pg_bin: Option<PathBuf>,
    pub port: Option<u16>,
}

/// One demo and all it started. Whatever is in here when it ends is stopped and removed.
struct Demo {
    base: PathBuf,
    postgres: Found,
    /// What to say of folders of programs that were passed over.
    passed: Vec<String>,
    port: u16,
    /// serve's port, held until serve starts.
    held: Vec<tokio::net::TcpListener>,
    folder: Option<Folder>,
    /// The step that runs now: initdb, or init.
    step: Option<Child>,
    server: Option<Child>,
    serve: Option<Child>,
    /// Whether the person was given the line for their agent.
    showed: bool,
}

/// `chopmark demo`. The error is a refusal: nothing was made.
pub async fn run(options: Options) -> Result<i32, Refusal> {
    if let Some(why) = refuse_root(processes::effective_user()) {
        return Err(why.into());
    }
    if !(std::io::stdin().is_terminal() && std::io::stdout().is_terminal()) {
        return Err(NO_TERMINAL.into());
    }
    // From here on a signal ends the demo in order, also while it starts.
    let mut stop = Stop::new().map_err(|e| format!("Could not listen for signals: {e}. Nothing was changed."))?;
    let prepare = async {
        let base = base_folder()?;
        let (postgres, passed) = find(options.pg_bin.as_deref()).await?;
        let (port, held) = pick_port(options.port).await?;
        Ok::<_, String>(Demo { base, postgres, passed, port, held, folder: None, step: None, server: None, serve: None, showed: false })
    };
    let mut demo = tokio::select! {
        biased;
        () = stop.asked() => {
            Printer::out().lines(&[Line::blank(), Line::plain("Stopped. Nothing was made.")]);
            return Ok(0);
        }
        demo = prepare => demo?,
    };
    let mut ended = tokio::select! {
        biased;
        () = stop.asked() => Ended::Asked,
        ended = demo.go() => ended,
    };
    // A signal for all of the demo's processes can reach a child first. Then the child did not end
    // by itself.
    if matches!(ended, Ended::Failed(_)) && tokio::time::timeout(Duration::from_millis(500), stop.asked()).await.is_ok() {
        ended = Ended::Asked;
    }
    Ok(demo.end(ended).await)
}

impl Demo {
    /// Everything from the title to the end; it comes back only when something failed or the
    /// terminal is gone.
    async fn go(&mut self) -> Ended {
        match self.start().await {
            Ok((client, sample)) => self.watch(client, sample).await,
            Err(ended) => ended,
        }
    }

    /// The demo's folder, once it is made.
    fn folder(&self) -> &Path {
        self.folder.as_ref().map_or(&self.base, |f| &f.path)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.folder().join(name)
    }

    async fn start(&mut self) -> Result<(Client, String), Ended> {
        let out = Printer::out();
        out.lines(&[Line::heading(format!("Chopmark {} demo", env!("CARGO_PKG_VERSION"))), Line::blank()]);
        out.lines(&wrap("A trial on a throwaway database. It does not use your databases, your projects or your agent's settings.", 2, 2));
        out.line(Line::blank());
        for sentence in &self.passed {
            out.lines(&wrap(sentence, 0, 2));
        }
        clear_leftovers(&[self.base.clone(), PathBuf::from("/tmp")], &out).await;
        out.line(Line::done(format!("Postgres {} found.", self.postgres.major)));
        self.folder = Some(Folder::make(&self.base).map_err(failed)?);
        let password = self.make_cluster().await?;
        self.start_postgres().await?;
        out.line(Line::done("Throwaway database started, on a Unix socket only."));
        let url = self.seed(&password).await.map_err(|e| failed(format!("The demo could not fill its throwaway database: {e}")))?;
        out.line(Line::done("Two example tables: public.customers, public.orders."));
        let passphrase = passphrase();
        let client = self.set_up(&url, &passphrase).await?;
        self.start_serve().await?;
        out.line(Line::done("Chopmark is set up on it, by the same init you would run yourself."));
        let operations = json!([{ "key": { "id": "1" }, "set": { "plan": "pro", "note": null } }]);
        let sample = client.propose("propose", json!({ "table": "public.customers", "reason": SAMPLE_REASON, "operations": operations })).await;
        let sample = sample.map_err(|e| failed(format!("The demo could not propose its sample change: {e}")))?;
        out.line(Line::done("A sample change is waiting. This demo sent it, not an agent."));
        self.showed = true;
        out.lines(&self.screen(&sample, &passphrase));
        Ok((client, sample))
    }

    /// Runs a command of the demo in its folder, with what it writes in a log there.
    fn spawn(&self, mut command: Command, log: &str) -> Result<Child, Ended> {
        let path = self.path(log);
        let mut opened = || {
            write_new_private(&path, b"")?;
            let file = File::options().append(true).open(&path)?;
            command.stdout(file.try_clone()?).stderr(file).current_dir(self.folder()).process_group(0).spawn()
        };
        opened().map_err(|e| failed(format!("The demo could not start {}: {e}.", log.trim_end_matches(".log"))))
    }

    /// Runs a step to its end. While it runs it is in `step`, where the demo's end finds it.
    async fn step(&mut self, command: Command, log: &str) -> Result<(), Ended> {
        self.step = Some(self.spawn(command, log)?);
        loop {
            if let Some(status) = self.step.as_mut().map(Child::try_wait).transpose().ok().flatten().flatten() {
                self.step = None;
                return if status.success() { Ok(()) } else { Err(self.log_failure(&format!("{} failed.", log.trim_end_matches(".log")), log, usize::MAX)) };
            }
            pause(10).await;
        }
    }

    /// A failure with the last lines of a log, which goes with the folder.
    fn log_failure(&self, sentence: &str, log: &str, most: usize) -> Ended {
        let mut lines = error_text(&format!("The demo stops: {sentence}"));
        let text = String::from_utf8_lossy(&std::fs::read(self.path(log)).unwrap_or_default()).into_owned();
        let all: Vec<&str> = text.trim_end().lines().collect();
        if !all.is_empty() {
            lines.extend([Line::blank(), Line::heading(format!("What {} wrote", log.trim_end_matches(".log")))]);
            lines.extend(plain_lines(&all[all.len().saturating_sub(most)..].iter().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")));
        }
        Ended::Failed(lines)
    }

    /// A program of Postgres. Its messages are in English, and on macOS a server needs a locale
    /// that is there.
    fn postgres_command(&self, program: &str) -> Command {
        let mut command = command_for(&self.postgres.folder.join(program), &self.postgres.folder);
        command.env("LC_ALL", "C");
        command
    }

    /// Makes the cluster; gives the password of its owner, which stays in memory alone.
    async fn make_cluster(&mut self) -> Result<String, Ended> {
        let (password, file) = (random_token(), self.path("owner-password"));
        write_new_private(&file, format!("{password}\n").as_bytes()).map_err(|e| failed(format!("The demo could not write in its folder: {e}.")))?;
        let mut command = self.postgres_command("initdb");
        command.arg("-D").arg(self.path(CLUSTER)).args(["-U", ADMIN, "--auth=scram-sha-256", "-E", "UTF8", "--locale=C", "--no-sync"]);
        command.arg(joined("--pwfile=", &file));
        self.step(command, "initdb.log").await?;
        let _ = std::fs::remove_file(&file);
        Ok(password)
    }

    /// Starts Postgres as a child of the demo, with a socket in the folder and no TCP listener.
    async fn start_postgres(&mut self) -> Result<(), Ended> {
        let mut command = self.postgres_command("postgres");
        command.arg("-D").arg(self.path(CLUSTER)).args(["-c", "listen_addresses=", "-c", "port=5432", "-c", "unix_socket_permissions=0700", "-c", "fsync=off", "-c", "dynamic_shared_memory_type=mmap", "-c"]);
        // The memory its parallel workers share is in files of the cluster (mmap), so that a killed
        // Postgres leaves none of it outside the folder.
        // The setting below is a list, so the one folder in it is quoted as a list's entry is.
        command.arg(format!("unix_socket_directories=\"{}\"", self.folder().to_string_lossy().replace('"', "\"\"")));
        self.server = Some(self.spawn(command, "postgres.log")?);
        let pid_file = self.path(CLUSTER).join("postmaster.pid");
        let end = Instant::now() + Duration::from_secs(60);
        loop {
            // Its eighth line says how far the server is.
            if std::fs::read_to_string(&pid_file).is_ok_and(|text| text.lines().nth(7).is_some_and(|state| state.trim() == "ready")) {
                return Ok(());
            }
            if over(&mut self.server) {
                return Err(self.log_failure("Postgres did not start.", "postgres.log", 20));
            }
            if Instant::now() > end {
                return Err(self.log_failure("Postgres was not ready after 60 seconds.", "postgres.log", 20));
            }
            pause(20).await;
        }
    }

    fn database_url(&self, user: &str, password: &str, database: &str) -> String {
        let host: String = self.folder().as_os_str().as_bytes().iter().map(|b| format!("%{b:02X}")).collect();
        format!("postgresql://{user}:{password}@/{database}?host={host}&port=5432")
    }

    /// Makes the ordinary role that owns the demo's database, and as that role the two tables.
    /// Gives the connection string for init.
    async fn seed(&self, admin_password: &str) -> Result<String, String> {
        let owner_password = random_token();
        let owner = self.database_url(OWNER, &owner_password, DATABASE);
        let run = async |url: &str, statements: &[&str]| {
            let info = ConnInfo::parse(url)?;
            let mut conn = Conn::connect(&info, "demo", Duration::from_secs(30)).await.map_err(|e| e.to_string())?;
            for sql in statements {
                conn.execute(sql).await.map_err(|e| e.to_string())?;
            }
            conn.close().await;
            Ok::<(), String>(())
        };
        run(
            &self.database_url(ADMIN, admin_password, "postgres"),
            &[&format!("CREATE ROLE {OWNER} LOGIN CREATEROLE NOSUPERUSER PASSWORD '{owner_password}'"), &format!("CREATE DATABASE {DATABASE} OWNER {OWNER}")],
        )
        .await?;
        run(&owner, &TABLES).await?;
        Ok(owner)
    }

    /// Runs the real init, and gives the MCP client that has the token it made.
    async fn set_up(&mut self, url: &str, passphrase: &str) -> Result<Client, Ended> {
        let mut command = self.chopmark("init")?;
        command.args(["--tables", "public.customers,public.orders", "--client", "claude", "--apply", "--client-config"]).arg(self.path("mcp.json"));
        // Its own two variables, as init documents them: an argument could be read by other users.
        command.env("CHOPMARK_DATABASE_URL", url).env("CHOPMARK_PASSPHRASE", passphrase);
        self.step(command, "init.log").await?;
        let token = || -> Option<String> {
            let settings: Value = serde_json::from_slice(&std::fs::read(self.path("mcp.json")).ok()?).ok()?;
            Some(settings["mcpServers"]["chopmark"]["headers"]["Authorization"].as_str()?.strip_prefix("Bearer ")?.to_string())
        };
        let token = token().ok_or_else(|| failed("The demo stops: init wrote no settings with an agent token."))?;
        write_new_private(&self.path("agent-token"), format!("{token}\n").as_bytes()).map_err(|e| failed(format!("The demo could not write in its folder: {e}.")))?;
        let endpoint = crate::bridge::endpoint(&format!("http://127.0.0.1:{}/mcp", self.port), "--url", &[]).map_err(failed)?;
        Ok(Client(Bridge::new(endpoint, Ok(token), "chopmark", Bounds::default())))
    }

    /// This same program, with a command, on the demo's data directory and port.
    fn chopmark(&self, word: &str) -> Result<Command, Ended> {
        let program = std::env::current_exe().map_err(|e| failed(format!("The demo could not find its own program: {e}.")))?;
        let mut command = command_for(&program, &self.postgres.folder);
        command.arg(word).arg("--dir").arg(self.path(DATA)).args(["--port", &self.port.to_string()]);
        Ok(command)
    }

    async fn start_serve(&mut self) -> Result<(), Ended> {
        let command = self.chopmark("serve")?;
        self.held.clear();
        self.serve = Some(self.spawn(command, "serve.log")?);
        let end = Instant::now() + Duration::from_secs(60);
        loop {
            if std::fs::read_to_string(self.path("serve.log")).is_ok_and(|text| text.contains("\nReview page: ")) {
                return Ok(());
            }
            if over(&mut self.serve) {
                return Err(self.log_failure("chopmark serve did not start.", "serve.log", 20));
            }
            if Instant::now() > end {
                return Err(self.log_failure("chopmark serve was not ready after 60 seconds.", "serve.log", 20));
            }
            pause(20).await;
        }
    }

    /// What to do now. A line to copy stands alone and is never wrapped.
    fn screen(&self, sample: &str, passphrase: &str) -> Vec<Line> {
        let token = shell_word(&format!("CHOPMARK_AGENT_TOKEN_FILE={}", self.path("agent-token").display()));
        let (port, version) = (self.port, env!("CARGO_PKG_VERSION"));
        let mut out = vec![
            Line::blank(),
            Line::heading("Review it"),
            Line::plain("  Open"),
            Line::command(4, page(port, sample)),
            Line::plain("  Passphrase, made up for this demo:"),
            Line::command(4, passphrase),
            Line::blank(),
            Line::plain("  You type it twice: to unlock the page, and to approve."),
            Line::plain("  Nothing is written until you approve."),
            Line::blank(),
            Line::heading("Try your own agent (optional)"),
            Line::plain("  Claude Code, in another terminal:"),
            Line::plain(format!(
                "    claude mcp add --env {token} CHOPMARK_MCP_URL=http://localhost:{port}/mcp --transport stdio chopmark-demo -- /bin/sh -c 'cd / && exec npx -y chopmark@{version} mcp'"
            )),
            Line::plain("  Other clients: copy the entry in"),
            Line::plain(format!("    {}", self.path("mcp.json").display())),
            Line::blank(),
        ];
        out.extend(wrap("Stop with Ctrl+C. The database and every file of this demo are then removed.", 0, 0));
        out
    }

    /// Waits: for the outcome of what the demo proposed, for `u`, and for a child that ends.
    async fn watch(&mut self, client: Client, sample: String) -> Ended {
        let out = Printer::out();
        let say = |lines: Vec<Line>| {
            out.line(Line::blank());
            out.lines(&lines);
        };
        let mut typed = typed();
        let mut round = Round { waits_for: Some(sample.clone()), is_undo: false, undo_offered: false };
        let mut asked_at = Instant::now();
        loop {
            pause(100).await;
            if over(&mut self.serve) {
                return self.log_failure("chopmark serve ended by itself.", "serve.log", 20);
            }
            if over(&mut self.server) {
                return self.log_failure("Postgres ended by itself.", "postgres.log", 20);
            }
            match typed.try_recv() {
                Ok(Typed::Gone) => return Ended::Asked,
                Ok(Typed::Line(line)) if line.trim().eq_ignore_ascii_case("u") => {
                    if round.undo_offered {
                        match client.propose("propose_undo", json!({ "change_id": sample, "reason": UNDO_REASON })).await {
                            Ok(undo) => {
                                say(vec![Line::done("The undo is waiting too. It needs your approval like any change:"), Line::command(4, page(self.port, &undo))]);
                                round = Round { waits_for: Some(undo), is_undo: true, undo_offered: false };
                            }
                            Err(why) => say(wrap(&format!("The undo was not proposed: {why}"), 2, 2)),
                        }
                    } else {
                        say(wrap(round.no_undo(), 2, 2));
                    }
                }
                _ => {}
            }
            // An answer that does not come is asked for again; it never ends the demo.
            if asked_at.elapsed() >= Duration::from_secs(1) {
                if let Some(id) = &round.waits_for
                    && let Ok(Ok(status)) = tokio::time::timeout(Duration::from_secs(10), client.call("status", json!({ "change_id": id }), false)).await
                    && let Some(lines) = round.settle(&status)
                {
                    say(lines);
                }
                asked_at = Instant::now();
            }
        }
    }

    // ---- the end (R-DEMO-10) -----------------------------------------------------------------------

    /// Stops what runs, serve before Postgres, removes the folder, and gives the exit code. No
    /// signal interrupts it.
    async fn end(mut self, ended: Ended) -> i32 {
        let out = Printer::out();
        let mut code = 0;
        // After a blank line, so that it is not on the line Ctrl+C echoed.
        out.line(Line::blank());
        if let Ended::Failed(lines) = &ended {
            Printer::err().lines(lines);
            out.line(Line::blank());
            code = 1;
        }
        out.text("Stopping.");
        let most = most_seconds(self.step.is_some(), self.serve.is_some(), self.server.is_some());
        let ran = self.serve.is_some() || self.server.is_some();
        let (memory, removal) = {
            let mut stopping = std::pin::pin!(self.stop_all());
            match tokio::time::timeout(STILL_AFTER, &mut stopping).await {
                Ok(done) => done,
                Err(_) => {
                    out.lines(&wrap(&format!("Still stopping. It can take up to {most} seconds in all."), 0, 0));
                    stopping.await
                }
            }
        };
        if let Memory::InUse(why) | Memory::Left(why) = memory {
            out.lines(&wrap(&why, 0, 2));
        }
        if ran {
            out.line(Line::done("Chopmark and the database are stopped."));
        }
        let path = self.folder.as_ref().map(|f| f.path.display().to_string()).unwrap_or_default();
        match removal {
            None => {}
            Some(Removal::Done) => out.line(Line::done(format!("{path} is removed."))),
            Some(Removal::Swapped) => {
                Printer::err().error(&format!("Another folder stands where the demo's folder was, so it was not removed: {path}"));
                code = 1;
            }
            Some(Removal::Failed(e)) => {
                Printer::err().error(&format!("The demo's folder could not be removed: {e}. Remove it yourself: {path}"));
                code = 1;
            }
        }
        if self.showed {
            out.lines(&[
                Line::blank(),
                Line::plain("  If you added chopmark-demo to an agent, remove it there:"),
                Line::plain("    claude mcp remove chopmark-demo"),
                Line::blank(),
                Line::plain("  On your own database:"),
                Line::plain("    npx chopmark init"),
                Line::plain("    npx chopmark serve"),
            ]);
        }
        code
    }

    /// Everything the end does, without a word: what became of the shared memory, and of the folder
    /// when one was made.
    async fn stop_all(&mut self) -> (Memory, Option<Removal>) {
        self.held.clear();
        // Read now, since initdb removes what it made when it is stopped.
        let mut segments: Vec<Segment> = self.folder.iter().filter_map(Folder::segment).collect();
        if let Some(step) = self.step.take() {
            end_step(step).await;
        }
        if let Some(serve) = self.serve.take() {
            end_child(serve, &[(libc::SIGTERM, SERVE_TERM)]).await;
        }
        self.stop_postgres().await;
        segments.extend(self.folder.iter().filter_map(Folder::segment).filter(|s| !segments.contains(s)).collect::<Vec<_>>());
        let memory = clear_segments(segments).await;
        match &self.folder {
            Some(folder) => (memory, Some(folder.remove().await)),
            None => (memory, None),
        }
    }

    async fn stop_postgres(&mut self) {
        let Some(mut server) = self.server.take() else { return };
        let cluster = self.path(CLUSTER);
        // pg_ctl goes by the process id in this file: only when it is the demo's own child.
        let written = std::fs::read_to_string(cluster.join("postmaster.pid")).ok().and_then(|text| text.lines().next()?.trim().parse::<u32>().ok());
        if matches!(server.try_wait(), Ok(None)) && written == Some(server.id()) {
            let mut command = self.postgres_command("pg_ctl");
            command.args(["stop", "-m", "fast", "-w", "-t", "20", "-D"]).arg(&cluster);
            if let Ok(mut asked) = self.spawn(command, "stop.log") {
                // The server is this process's child, so it is collected here while pg_ctl waits.
                until(SHUTDOWN, || !matches!(server.try_wait(), Ok(None))).await;
                if !until(PG_CTL_ENDS, || !matches!(asked.try_wait(), Ok(None))).await {
                    end_child(asked, &[]).await;
                }
            }
        }
        // Interrupt and quit are Postgres's own fast and immediate stops.
        end_child(server, &[(libc::SIGINT, POSTGRES_INT), (libc::SIGQUIT, POSTGRES_QUIT)]).await;
    }
}

/// Whether a child that was started has ended.
fn over(child: &mut Option<Child>) -> bool {
    child.as_mut().is_some_and(|c| !matches!(c.try_wait(), Ok(None)))
}

/// Ends a step in order. initdb stops when the Postgres it runs has ended, so the signal goes to it
/// alone: that Postgres then ends by itself, and removes its shared memory, which it does not do when
/// it is killed. The whole group is told to go on, since a stopped one would never end.
async fn end_step(mut step: Child) {
    let group = -(step.id() as i32);
    if matches!(step.try_wait(), Ok(None)) {
        processes::signal(-group, libc::SIGTERM);
    }
    until(STEP_ENDS, || group_over(&mut step, || processes::signal(group, libc::SIGCONT))).await;
    end_child(step, &[(libc::SIGTERM, STEP_TERM)]).await;
}

/// Ends a child and what is in its process group: each signal with the seconds it is given, then
/// SIGKILL. Returns when the child was collected and the group is empty.
async fn end_child(mut child: Child, signals: &[(i32, u64)]) {
    let group = -(child.id() as i32);
    for (signal, seconds) in signals {
        // Not yet collected, so its number is still its own.
        if matches!(child.try_wait(), Ok(None)) {
            processes::signal(group, *signal);
            until(*seconds, || !matches!(child.try_wait(), Ok(None))).await;
        }
    }
    until(KILLED, || group_over(&mut child, || processes::signal(group, libc::SIGKILL))).await;
}

/// Whether a child has ended and its process group is empty. `signal` sends the group a signal, and
/// says whether there was a process to send it to. The child is collected first: on Linux one that
/// has ended counts as a process of its group until then, so the group would never be empty.
fn group_over(child: &mut Child, signal: impl FnOnce() -> bool) -> bool {
    let ended = !matches!(child.try_wait(), Ok(None));
    let left = signal();
    ended && !left
}

fn joined(option: &str, path: &Path) -> OsString {
    let mut out = OsString::from(option);
    out.push(path);
    out
}

fn page(port: u16, change: &str) -> String {
    format!("http://localhost:{port}/changes/{change}")
}

// ---- the sample change and its undo (R-DEMO-6, R-DEMO-9) -----------------------------------------

/// The demo as an MCP client of its own serve, with the agent token.
struct Client(Bridge);

impl Client {
    /// Calls a tool; the error is a sentence. `named`: the request says which client sends it. The
    /// revision of MCP that carries the name in each request is used for that, so the name is
    /// right whatever other client connected since. serve keeps the last name for a client that
    /// gives it only when it connects, so the calls that need no name do not send one.
    async fn call(&self, tool: &str, arguments: Value, named: bool) -> Result<Value, String> {
        let mut params = json!({ "name": tool, "arguments": arguments });
        if named {
            params["_meta"] = json!({
                "io.modelcontextprotocol/protocolVersion": crate::mcp::MODERN,
                "io.modelcontextprotocol/clientInfo": { "name": CLIENT, "version": env!("CARGO_PKG_VERSION") },
                "io.modelcontextprotocol/clientCapabilities": {},
            });
        }
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
        let answer = self.0.answer(request.to_string().as_bytes()).await.unwrap_or_default();
        let answer: Value = serde_json::from_slice(&answer).map_err(|_| "chopmark serve gave no answer.".to_string())?;
        if let Some(why) = answer["error"]["message"].as_str() {
            return Err(why.to_string());
        }
        let text = answer["result"]["content"][0]["text"].as_str().unwrap_or_default();
        if answer["result"]["isError"] == json!(true) {
            return Err(text.to_string());
        }
        serde_json::from_str(text).map_err(|_| format!("the answer to {tool} is not one Chopmark gives."))
    }

    /// Proposes a change, and gives its id.
    async fn propose(&self, tool: &str, arguments: Value) -> Result<String, String> {
        let answer = self.call(tool, arguments, true).await?;
        let id = answer["change_id"].as_str().filter(|id| crate::util::is_change_id(id));
        id.map(str::to_string).ok_or_else(|| format!("the answer to {tool} names no change."))
    }
}

/// What the demo waits for.
struct Round {
    /// The change whose outcome is not known yet.
    waits_for: Option<String>,
    is_undo: bool,
    /// The sample was applied and no undo of it waits or was applied.
    undo_offered: bool,
}

impl Round {
    /// What a change's status means here; None while it is not settled.
    fn settle(&mut self, status: &Value) -> Option<Vec<Line>> {
        const OFFER: &str = "Type u and press Enter to propose the undo, or Ctrl+C to stop.";
        let what = if self.is_undo { "undo" } else { "sample change" };
        let rows = status["receipt"]["execution"]["row_digests"].as_array().map_or(0, Vec::len);
        let rows = count(rows, "row", "rows");
        let mut lines = match status["status"].as_str()? {
            "applied" if self.is_undo => vec![Line::done(format!("The undo is applied. {rows} written: customer 1 is as it was."))],
            "applied" => {
                self.undo_offered = true;
                vec![Line::done(format!("Applied. {rows} written."))]
            }
            "rejected" => {
                self.undo_offered = self.is_undo;
                wrap(&format!("You rejected the {what}. Nothing was written."), 2, 2)
            }
            ended @ ("stale" | "not applied") => {
                self.undo_offered = self.is_undo;
                let why = status["status_reason"].as_str().unwrap_or_default();
                wrap(&format!("The {what} was not written; it ended as {ended}. {why}"), 2, 2)
            }
            _ => return None,
        };
        self.waits_for = None;
        lines.extend(wrap(if self.undo_offered { OFFER } else { "The demo goes on until you stop it with Ctrl+C." }, 2, 2));
        Some(lines)
    }

    /// The answer to `u` when there is no undo to propose.
    fn no_undo(&self) -> &'static str {
        match (self.waits_for.is_some(), self.is_undo) {
            (true, false) => "There is nothing to undo yet. Approve the sample change on its page first.",
            (true, true) => "The undo is waiting already. Approve or reject it on its page.",
            (false, false) => "There is nothing to undo: the sample change was not written.",
            (false, true) => "There is nothing more to undo.",
        }
    }
}

const TABLES: [&str; 4] = [
    "CREATE TABLE public.customers (id integer PRIMARY KEY, name text NOT NULL, plan text NOT NULL, note text)",
    "CREATE TABLE public.orders (id integer PRIMARY KEY, customer_id integer NOT NULL REFERENCES public.customers (id), item text NOT NULL, total numeric(10,2) NOT NULL)",
    "INSERT INTO public.customers (id, name, plan, note) VALUES (1, 'Example One', 'free', 'asked about the pro plan'), (2, 'Example Two', 'pro', NULL), (3, 'Example Three', 'free', NULL)",
    "INSERT INTO public.orders (id, customer_id, item, total) VALUES (1, 1, 'notebook', 12.50), (2, 2, 'desk lamp', 39.00), (3, 2, 'chair', 120.00), (4, 3, 'pen', 2.20)",
];

// ---- the passphrase ------------------------------------------------------------------------------

/// Four words of the 256 below, each chosen by one random byte.
fn passphrase() -> String {
    let words: Vec<&str> = WORDS.split_whitespace().collect();
    random_bytes::<4>().map(|b| words[usize::from(b)]).join(" ")
}

const WORDS: &str = "
acorn album amber anchor apple apron arrow aspen autumn bacon badge bagel baker bamboo banjo barley
basil basket beach beacon berry birch biscuit blanket blossom bonnet border bottle breeze brick
bridge bronze brook brush bubble bucket butter button cabin cactus camel canal candle canoe canvas
canyon carbon carpet carrot castle cedar celery cello chalk cherry chess chestnut cider cinnamon
circle citrus clover cobalt cocoa comet compass copper coral cotton cradle crane crayon cricket
crystal cushion dahlia daisy dancer delta desert dolphin domino dragon drum dune eagle earth echo
elbow ember emerald engine fabric falcon feather fennel fern ferry fiddle field finch flint flour
flute forest fossil fountain fox galaxy garden garlic gentle ginger glacier globe goose grape gravel
guitar hammer harbor harp harvest hazel heron hiking honey horizon igloo indigo island ivory jacket
jaguar jasmine jelly jigsaw jungle juniper kayak kettle kitten kiwi ladder lagoon lake lantern lark
laurel lemon lentil lilac linen lizard lobster lotus magnet mango maple marble meadow melon mint
mirror mitten monsoon moss mountain muffin mustard nectar needle nickel noodle nutmeg oasis oat
ocean olive onion orange orchard orchid otter oyster paddle panda papaya parade parrot pasta peach
peanut pebble pelican pencil pepper piano pickle pigeon pillow pine planet plum pocket pond poppy
potato prairie puffin pumpkin puzzle quartz quill rabbit radish raft rain raven ribbon river robin
rocket rose saddle saffron sail salmon sandal satin scarf sesame shell silver sparrow spinach spruce
squash starfish stone summer sunset teapot thistle thunder tiger timber toast tomato topaz tulip
tundra turnip turtle umbrella valley
";

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::os::unix::fs::PermissionsExt;

    /// A folder of the test's own, removed when the test ends, also when it fails.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Scratch {
            let folder = std::env::temp_dir().join(format!("chopmark-demo-unit-{}", crate::util::uuid_v4()));
            std::fs::create_dir(&folder).unwrap();
            Scratch(folder)
        }

        /// A folder below this one with these programs in it: empty files a user may run.
        fn with(&self, folder: &str, programs: &[&str]) -> PathBuf {
            let folder = self.0.join(folder);
            std::fs::create_dir_all(&folder).unwrap();
            for program in programs {
                let file = folder.join(program);
                std::fs::write(&file, "").unwrap();
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            folder
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const ALL: [&str; 3] = ["initdb", "pg_ctl", "postgres"];

    /// What `postgres --version` writes, by the name of the folder: "17.2" for a folder named so.
    fn by_name(folder: &Path) -> Option<String> {
        Some(format!("postgres (PostgreSQL) {}\n", folder.file_name()?.to_str()?))
    }

    #[test]
    fn demo_u1_root_is_refused_with_what_to_do_and_nobody_else_is() {
        let said = refuse_root(0).expect("root is refused");
        assert!(said.contains("root"), "{said}");
        assert!(said.to_lowercase().contains("ordinary user") || said.to_lowercase().contains("another user") || said.to_lowercase().contains("your own user"), "it does not say who should run it: {said}");
        for euid in [1, 501, 1000, 65534] {
            assert_eq!(refuse_root(euid), None, "user id {euid}");
        }
    }

    #[test]
    fn demo_u2_no_variable_of_chopmark_or_postgres_reaches_a_child() {
        use std::os::unix::ffi::OsStrExt;
        for name in ["CHOPMARK_DATABASE_URL", "CHOPMARK_DIR", "CHOPMARK_AGENT_TOKEN", "CHOPMARK_LIMIT_MAX_ROWS", "CHOPMARK_", "CHOPMARK_NOT_THOUGHT_OF", "PGHOST", "PGDATA", "PGSERVICEFILE", "PGCTLTIMEOUT", "PG_COLOR", "PG", "PGNOT_THOUGHT_OF"] {
            assert!(!keeps_variable(OsStr::new(name)), "{name} is kept");
        }
        // A name that is not text is judged by its first bytes too.
        assert!(!keeps_variable(OsStr::from_bytes(b"PGHOST\xff")), "PGHOST and a byte that is no text is kept");
        for name in ["PATH", "HOME", "TMPDIR", "LANG", "TERM", "NO_COLOR", "MY_PGHOST", "CHOPMARKS", "pghost"] {
            assert!(keeps_variable(OsStr::new(name)), "{name} is taken away");
        }
    }

    #[test]
    fn demo_u3_the_usual_places_are_homebrews_on_both_macs_postgres_app_and_debians() {
        let root = Scratch::new();
        let there: Vec<PathBuf> = [
            "opt/homebrew/opt/postgresql@16/bin",
            "usr/local/opt/postgresql@15/bin",
            "Applications/Postgres.app/Contents/Versions/17/bin",
            "usr/lib/postgresql/14/bin",
            "usr/lib/postgresql/18/bin",
        ]
        .iter()
        .map(|place| root.with(place, &ALL))
        .collect();
        let found = usual_places(&root.0);
        for place in &there {
            assert!(found.contains(place), "{} is not among {found:?}", place.display());
        }
        for place in &found {
            assert!(place.starts_with(&root.0), "{} is not below the root", place.display());
        }
    }

    #[test]
    fn demo_u4_path_is_searched_without_relative_entries_and_without_node_modules() {
        let path = OsStr::new("/home/a/project/node_modules/.bin:./node_modules/.bin:node_modules/.bin::.:bin:../bin:/usr/bin:/home/a/node_modules:/home/a/node_modules_of_mine/bin:/opt/pg/bin");
        assert_eq!(path_places(path), ["/usr/bin", "/home/a/node_modules_of_mine/bin", "/opt/pg/bin"].map(PathBuf::from));
        assert_eq!(path_places(OsStr::new("")), Vec::<PathBuf>::new());
    }

    #[test]
    fn demo_u5_an_entry_of_path_that_leads_into_node_modules_is_left_out() {
        // Two ways to write the same folder: with "..", and through a link.
        let root = Scratch::new();
        let planted = root.with("project/node_modules/.bin", &ALL);
        let good = root.with("good", &ALL);
        let link = root.0.join("innocent");
        std::os::unix::fs::symlink(&planted, &link).unwrap();
        let dotted = root.0.join("good/../project/node_modules/.bin");
        let path = std::env::join_paths([&link, &dotted, &good]).unwrap();
        assert_eq!(path_places(&path), [good]);
    }

    #[test]
    fn demo_u6_the_newest_version_from_14_to_18_is_taken_wherever_it_stands() {
        let root = Scratch::new();
        let places: Vec<PathBuf> = ["15.9", "19.1", "17.2", "13.18", "16.4"].iter().map(|name| root.with(name, &ALL)).collect();
        assert_eq!(choose(&places, &by_name), Ok(Found { folder: places[2].clone(), major: 17 }));
        // Of two with the same major version, the first: a usual place comes before PATH.
        let (first, second) = (root.with("first/16.3", &ALL), root.with("second/16.9", &ALL));
        assert_eq!(choose(&[first.clone(), second], &by_name), Ok(Found { folder: first, major: 16 }));
    }

    #[test]
    fn demo_u7_the_version_is_read_from_what_each_package_writes() {
        let root = Scratch::new();
        let place = root.with("pg", &ALL);
        for (text, major) in [
            ("postgres (PostgreSQL) 17.2 (Homebrew)\n", 17),
            ("postgres (PostgreSQL) 16.4 (Ubuntu 16.4-1.pgdg24.04+1)\n", 16),
            ("postgres (PostgreSQL) 14.0\n", 14),
            ("postgres (PostgreSQL) 18.1 (Postgres.app)\n", 18),
        ] {
            assert_eq!(choose(&[place.clone()], &|_| Some(text.into())), Ok(Found { folder: place.clone(), major }), "{text}");
        }
        // No answer, or one that names no version: the folder does not count, and nothing panics.
        let good = root.with("16.4", &ALL);
        for answer in [None, Some(String::new()), Some("postgres (PostgreSQL) devel\n".to_string())] {
            let version = |folder: &Path| if folder == place { answer.clone() } else { by_name(folder) };
            assert_eq!(choose(&[place.clone(), good.clone()], &version), Ok(Found { folder: good.clone(), major: 16 }), "{answer:?}");
        }
    }

    #[test]
    fn demo_u8_a_folder_without_all_three_programs_does_not_count_and_is_not_asked() {
        let root = Scratch::new();
        let mut places: Vec<PathBuf> = [["initdb", "pg_ctl"], ["initdb", "postgres"], ["pg_ctl", "postgres"]].iter().enumerate().map(|(i, two)| root.with(&format!("part{i}/18.1"), two)).collect();
        // One that has all three names, but one is a folder and one may not be run.
        let odd = root.with("odd/18.1", &["initdb"]);
        std::fs::create_dir(odd.join("pg_ctl")).unwrap();
        std::fs::write(odd.join("postgres"), "").unwrap();
        places.push(odd);
        places.push(root.0.join("not-there/18.1"));
        let whole = root.with("whole/15.3", &ALL);
        places.push(whole.clone());
        let asked = RefCell::new(Vec::new());
        let version = |folder: &Path| {
            asked.borrow_mut().push(folder.to_path_buf());
            by_name(folder)
        };
        assert_eq!(choose(&places, &version), Ok(Found { folder: whole.clone(), major: 15 }));
        assert_eq!(*asked.borrow(), [whole]);
    }

    #[test]
    fn demo_u9_without_postgres_the_refusal_names_the_places_searched_and_how_to_install_it() {
        let root = Scratch::new();
        let places = [root.with("empty", &[]), root.with("half", &["initdb"])];
        let said = choose(&places, &|_| panic!("no folder here has all three programs")).unwrap_err();
        for place in &places {
            assert!(said.contains(place.to_str().unwrap()), "{} is not named: {said}", place.display());
        }
        assert!(said.contains("brew install postgresql@"), "{said}");
        assert!(said.contains("apt install postgresql"), "{said}");
        // The apt package also starts a Postgres of its own; a person should know before they run it.
        assert!(said.contains("service"), "{said}");
        assert!(said.contains("--pg-bin"), "{said}");
    }

    #[test]
    fn demo_u10_with_only_older_versions_the_refusal_names_the_newest_found_and_the_minimum() {
        let root = Scratch::new();
        let places = [root.with("12.20", &ALL), root.with("13.18", &ALL)];
        let said = choose(&places, &by_name).unwrap_err();
        // In words, since a folder's name can hold the numbers.
        assert!(said.contains("Postgres 13"), "{said}");
        assert!(said.contains("Postgres 14") || said.contains(" 14 or later"), "{said}");
        assert!(said.contains("install"), "it does not say what to do: {said}");
    }

    #[test]
    fn a_folder_counts_as_a_demos_by_its_whole_name_only() {
        assert!(is_demo_name(OsStr::new("chopmark-demo-0123456789ab")));
        for name in ["chopmark-demo-", "chopmark-demo-0123456789a", "chopmark-demo-0123456789abc", "chopmark-demo-0123456789AB", "chopmark-demo-pg-aB3xYz", "chopmark-demo-unit-0123456789ab", "my-chopmark-demo-0123456789ab"] {
            assert!(!is_demo_name(OsStr::new(name)), "{name}");
        }
    }

    #[test]
    fn a_process_is_a_demos_only_by_what_it_runs_and_the_folder_it_is_given() {
        let folder = Path::new("/nowhere/chopmark-demo-0123456789ab");
        let name = folder.file_name().unwrap();
        let role_of = |line: &[&str]| role(&line.iter().map(OsString::from).collect::<Vec<_>>(), name, &|path| path == folder);
        let (cluster, data) = ("/nowhere/chopmark-demo-0123456789ab/cluster", "/nowhere/chopmark-demo-0123456789ab/data");
        assert_eq!(role_of(&["/opt/pg/bin/postgres", "-D", cluster, "-c", "x"]), Some(Role::Postgres));
        assert_eq!(role_of(&["/x/chopmark", "serve", "--dir", data, "--port", "1"]), Some(Role::Serve));
        assert_eq!(role_of(&["/opt/pg/bin/initdb", "-D", cluster]), Some(Role::Step));
        assert_eq!(role_of(&["/x/chopmark", "init", "--dir", data]), Some(Role::Step));
        for other in [
            &["/opt/pg/bin/postgres", "-D", "/nowhere/other/cluster"][..],
            &["/opt/pg/bin/postgres", "-D", "/nowhere/chopmark-demo-0123456789abc/cluster"],
            &["/opt/pg/bin/postgres", "-D", "/nowhere/chopmark-demo-0123456789ab/../other"],
            &["/opt/pg/bin/postgres", "-D", "/elsewhere/chopmark-demo-0123456789ab/cluster"],
            &["/opt/pg/bin/postgres", "-D", "/nowhere/chopmark-demo-0123456789ab/other"],
            &["/opt/pg/bin/postgres", "-D"],
            &["/opt/pg/bin/postgres", "-D", "src"],
            &["/x/chopmark", "serve", "--dir", "/nowhere/other"],
            &["/x/chopmark", "serve"],
            &["/bin/sh", "-c", "postgres -D /nowhere/chopmark-demo-0123456789ab/cluster"],
            &["tail", "-f", "/nowhere/chopmark-demo-0123456789ab/serve.log"],
            &["vi", "-D", cluster],
            &[],
        ] {
            assert_eq!(role_of(other), None, "{other:?}");
        }
    }

    #[tokio::test]
    async fn a_folder_no_demo_marked_is_removed_only_when_it_is_old_and_holds_nothing() {
        let real = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("chopmark-demo-unit-{}", hex(&random_bytes::<8>())));
        std::fs::create_dir(&real).unwrap();
        // Each: what is in the lock file, whether its lock is held, how old the folder is.
        let mut wrong = Vec::new();
        for (content, held, age, removed) in [
            (None, false, 61 + 5, true),
            (None, false, 0, false),
            // In the future: its age is not known.
            (None, false, -600, false),
            (Some(""), false, 61 + 5, true),
            (Some(""), false, 0, false),
            (Some(""), true, 61 + 5, false),
            (Some("x"), false, 61 + 5, false),
        ] {
            let name = format!("{NAME}{}", hex(&random_bytes::<6>()));
            let folder = real.join(&name);
            std::fs::create_dir(&folder).unwrap();
            let file = content.map(|text| {
                std::fs::write(folder.join(LOCK), text).unwrap();
                File::open(folder.join(LOCK)).unwrap()
            });
            if held {
                assert!(lock(file.as_ref().unwrap()).unwrap());
            }
            let at = std::time::SystemTime::now();
            let at = if age < 0 { at + Duration::from_secs(600) } else { at - Duration::from_secs(age as u64) };
            File::open(&folder).unwrap().set_modified(at).unwrap();
            let left = clear_leftover(&real, name.into()).await;
            if (matches!(left, Left::Removed(None)), folder.exists()) != (removed, !removed) {
                wrong.push((content, held, age));
            }
        }
        std::fs::remove_dir_all(&real).unwrap();
        assert!(wrong.is_empty(), "{wrong:?}");
    }

    #[test]
    fn a_demo_knows_every_name_it_makes_in_its_folder() {
        for own in ["lock", MARKER, "cluster", "data", ".gitignore", "mcp.json", ".s.PGSQL.5432", "mcp.json.123.0123456789ab.tmp", ".gitignore.7.0123456789ab.tmp", "deep-0123456789abcdef"] {
            assert!(demo_makes(OsStr::new(own)), "{own}");
        }
        for other in ["mydb", "Cluster", "data ", "mcp.json.bak", "mcp.json..0123456789ab.tmp", "mcp.json.x.0123456789ab.tmp", "mcp.json.1.0123.tmp", "lock.1.0123456789ab.tmp", "deep-", "deep-mydb"] {
            assert!(!demo_makes(OsStr::new(other)), "{other}");
        }
        assert!(!demo_makes(OsStr::from_bytes(b"\xff")));
        // Every name this file gives an entry of the folder is known.
        let source = include_str!("demo.rs");
        let source = &source[..source.find("\nmod tests {").unwrap()];
        for start in ["self.path(\"", ", \""] {
            for (at, _) in source.match_indices(start) {
                let name = source[at + start.len()..].split('"').next().unwrap();
                if start == "self.path(\"" || (name.ends_with(".log") && !name.contains(' ')) {
                    assert!(demo_makes(OsStr::new(name)), "{name}");
                }
            }
        }
    }

    #[test]
    fn the_longest_end_is_the_sum_the_interface_gives() {
        let interface = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("docs/INTERFACE.md")).unwrap();
        // While initdb runs; while init runs beside Postgres; while the demo waits.
        for (step, serve, server) in [(true, false, false), (true, false, true), (false, true, true)] {
            let said = format!("{} seconds", most_seconds(step, serve, server));
            assert!(interface.contains(&said), "docs/INTERFACE.md does not say {said}");
        }
    }

    #[tokio::test]
    async fn programs_that_need_another_path_are_passed_over_with_what_to_do() {
        let root = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("chopmark-demo-unit-{}", hex(&random_bytes::<8>())));
        let program = |folder: &str, name: &str, script: &str| {
            std::fs::create_dir_all(root.join(folder)).unwrap();
            std::fs::write(root.join(folder).join(name), format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(root.join(folder).join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        for name in PROGRAMS {
            program("shims", name, "exec chopmark-unit-helper \"$@\"");
            program("real", name, "echo 'postgres (PostgreSQL) 16.1'");
        }
        let (shims, real) = (root.join("shims"), root.join("real"));
        let alone = search(std::slice::from_ref(&shims)).await;
        let both = search(&[shims.clone(), real.clone()]).await;
        let named = find(Some(&shims)).await;
        std::fs::remove_dir_all(&root).unwrap();
        for refusal in [alone.unwrap_err(), named.unwrap_err()] {
            assert!(refusal.contains(&no_answer(&shims)) && !refusal.contains("found no folder"), "{refusal}");
        }
        let (found, passed) = both.unwrap();
        assert_eq!(found, Found { folder: real, major: 16 });
        assert!(passed.len() == 1 && passed[0].contains("version manager") && passed[0].contains("pg_config --bindir") && passed[0].contains("passed over"), "{passed:?}");
    }

    #[tokio::test]
    async fn a_child_that_ended_does_not_keep_its_own_group_from_being_empty() {
        let mut child = Command::new("/bin/sh").args(["-c", "exit 0"]).process_group(0).spawn().unwrap();
        let pid = child.id() as i32;
        // As a group is on Linux: a child that has ended, and was not collected, is still in it. For
        // the process alone that is so on macOS too.
        assert!(until(10, || group_over(&mut child, || processes::is_there(pid))).await, "the child was never collected");
    }

    #[test]
    fn a_child_finds_programs_in_the_postgres_folder_and_the_systems_only() {
        assert_eq!(child_path(Path::new("/opt/pg/bin")), "/opt/pg/bin:/usr/bin:/bin:/usr/sbin:/sbin");
        assert_eq!(child_path(Path::new("/opt/a:b/bin")), "/usr/bin:/bin:/usr/sbin:/sbin");
    }

    #[test]
    fn a_folder_whose_socket_could_not_be_reached_is_not_used() {
        assert!(socket_fits(Path::new("/var/folders/ab/0123456789012345678901234567890/T/")));
        assert!(socket_fits(Path::new("/tmp/a b'c")));
        let longest = SOCKET_PATH - 1 - NAME.len() - NAME_DIGITS - SOCKET.len();
        assert!(socket_fits(Path::new(&format!("/{}", "l".repeat(longest - 1)))));
        assert!(!socket_fits(Path::new(&format!("/{}", "l".repeat(longest)))));
        for path in ["/tmp/a,b", "/tmp/a\nb", "/tmp/a\u{200B}b"] {
            assert!(!socket_fits(Path::new(path)), "{path:?}");
        }
    }

    #[test]
    fn the_passphrase_is_four_of_256_different_words() {
        let words: std::collections::BTreeSet<&str> = WORDS.split_whitespace().collect();
        assert_eq!((words.len(), WORDS.split_whitespace().count()), (256, 256));
        // The shortest one init could be given is long enough for it.
        let shortest = words.iter().map(|w| w.len()).min().unwrap();
        assert!(4 * shortest + 3 >= crate::passphrase::MIN_PASSPHRASE_LENGTH);
        assert_eq!(passphrase().split(' ').filter(|w| words.contains(w)).count(), 4);
        assert_ne!(passphrase(), passphrase());
    }

    #[test]
    fn an_undo_is_offered_once_the_sample_is_applied_and_again_after_a_rejected_undo() {
        let settled = |round: &mut Round, status: Value| round.settle(&status).map(|lines| crate::term::render(&lines, crate::term::Style::PLAIN));
        let mut round = Round { waits_for: Some("a".into()), is_undo: false, undo_offered: false };
        for status in ["pending", "approved", "unknown"] {
            assert_eq!(settled(&mut round, json!({ "status": status })), None);
        }
        assert_eq!(settled(&mut round, json!({})), None);
        assert!(!round.undo_offered && round.no_undo().contains("Approve the sample change"));
        let said = settled(&mut round, json!({ "status": "applied", "receipt": { "execution": { "row_digests": [{}] } } })).unwrap();
        assert!(said.contains("Applied. 1 row written.") && said.contains("Type u and press Enter"), "{said}");
        assert!(round.undo_offered && round.waits_for.is_none());
        let mut round = Round { waits_for: Some("b".into()), is_undo: true, undo_offered: false };
        assert!(settled(&mut round, json!({ "status": "rejected" })).unwrap().contains("Type u"));
        assert!(round.undo_offered);
        let mut round = Round { waits_for: Some("a".into()), is_undo: false, undo_offered: false };
        let said = settled(&mut round, json!({ "status": "stale", "status_reason": "The row changed." })).unwrap();
        assert!(said.contains("stale. The row changed.") && !round.undo_offered, "{said}");
    }
}
