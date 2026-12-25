// chopmark serve: holds the two roles' connection strings, serves MCP and the
// review page on the loopback address, and resolves unknown outcomes in the
// background.

use crate::config::{config_path, load_config, save_config};
use crate::engine::{AnyEngine, ListedObject};
use crate::service::ChangeService;
use crate::term::{Line, Printer, Refusal, count, wrap};
use crate::util::{now_ms, random_token};
use crate::web::{Web, bind, serve as serve_http};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// Why serve does not start on this kind of system, if it does not (design section 15.1, finding 8).
pub const NO_EXCLUSIVE_LOCK: &str = "Chopmark serve does not run on Windows yet: it cannot yet hold the exclusive lock on its data directory that stops two servers from sharing it and reporting a wrong outcome. Run it on macOS or Linux (on Windows, inside WSL).";

pub fn platform_refusal(has_exclusive_lock: bool) -> Option<&'static str> {
    (!has_exclusive_lock).then_some(NO_EXCLUSIVE_LOCK)
}

/// What serve prints, all at once, when it is ready (design section 25): the title, a
/// note about the configuration when there is one, the database, the tables with what
/// the writer can do, what everyone may reach, the changes it found, the agent's
/// address, and, last, the review page, whose line programs wait for.
#[allow(clippy::too_many_arguments)]
fn ready_lines(
    note: Vec<Line>,
    label: &str,
    server: &str,
    tables: &[ListedObject],
    reach: Vec<Line>,
    changes: (usize, usize, u64),
    base_url: &str,
    ports: (u16, u16),
) -> Vec<Line> {
    let (interrupted, removed, retention_days) = changes;
    let (port, init_port) = ports;
    let mut out = vec![Line::heading(format!("Chopmark {}", env!("CARGO_PKG_VERSION"))), Line::blank()];
    out.extend(note);
    out.extend([Line::heading("Database"), Line::plain(format!("  {}, {server}", crate::term::label(label))), Line::blank(), Line::heading("Tables for the agent")]);
    if tables.is_empty() {
        out.push(Line::plain("  none"));
    }
    // Names from the configuration: shown whole on their line, a character that does not show as its token.
    let labels: Vec<String> = tables.iter().map(|t| crate::term::visible(&t.label)).collect();
    let left = crate::term::column_width(&labels, crate::init_common::TABLE_COLUMN_CAP);
    for (t, label) in tables.iter().zip(&labels) {
        let value = if !t.can.is_empty() {
            t.can.iter().map(|a| a.as_str()).collect::<Vec<_>>().join(", ")
        } else if t.found {
            "nothing (it can read the table)".to_string()
        } else {
            "nothing".to_string()
        };
        out.extend(crate::term::row(2, label, &value, left));
        for (actions, reason) in &t.why {
            out.extend(crate::init_common::note(&format!("{}: {reason}", crate::init_common::stopped(actions)), left));
        }
    }
    out.extend(reach);
    if interrupted > 0 || removed > 0 {
        out.extend([Line::blank(), Line::heading("Changes")]);
    }
    if interrupted > 0 {
        let said = if interrupted == 1 {
            "1 change was being applied when Chopmark last stopped; its outcome is unknown until recovery finishes.".to_string()
        } else {
            format!("{interrupted} changes were being applied when Chopmark last stopped; their outcome is unknown until recovery finishes.")
        };
        out.extend(wrap(&said, 2, 2));
    }
    if removed > 0 {
        out.extend(wrap(&format!("Removed {} older than {retention_days} days.", count(removed, "decided change", "decided changes")), 2, 2));
    }
    // In serve nothing is bold but the headings (design section 25).
    out.extend([Line::blank(), Line::heading("Agent"), Line::plain(format!("  {base_url}/mcp"))]);
    if port != init_port {
        out.extend(wrap(&format!("Not the port init wrote ({init_port}): give your agent this address."), 2, 2));
    }
    out.extend([
        Line::plain("  Your agent connects here, with the agent token from init."),
        Line::blank(),
        Line::plain("Ready. Stop with Ctrl+C."),
        // Printed last, and never styled: it means the server is ready, and programs wait for it.
        Line::plain(format!("Review page: {base_url}")),
    ]);
    out
}

/// Why serve refuses a configuration's engine: one this build was made without, or an id it
/// does not know. Ids are matched exactly ("PostgreSQL" is not "postgresql").
fn engine_not_built_in(config: &crate::config::Config) -> Option<String> {
    config.engine.as_deref().filter(|e| !crate::engine::built_in_ids().contains(e)).map(crate::engine::without)
}

/// Serve's panic hook (rulings B7 and C3): each panic's message, and where it happened, filtered
/// as call_tool's line is (`util::for_the_log`: no control character, no character that does not
/// show or that turns the text around it, at most 500 characters), handed to `write` as one line.
/// The line names the thread that panicked, filtered the same way (ruling P1A-22), which tells
/// serve's runtime threads from the threads of heavy work. It does not call the hook it
/// replaces, which would write the message as it is.
pub fn panic_hook(write: fn(&str)) -> Box<dyn Fn(&std::panic::PanicHookInfo<'_>) + Send + Sync + 'static> {
    Box::new(move |info| {
        let payload = info.payload();
        let said = payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "a panic with no message".to_string());
        let place = info.location().map(|l| format!(" (at {}:{})", crate::util::for_the_log(l.file()), l.line())).unwrap_or_default();
        let thread = std::thread::current();
        let name = crate::util::for_the_log(thread.name().unwrap_or("<unnamed>"));
        write(&format!("chopmark: a panic in thread '{name}': {}{place}", crate::util::for_the_log(&said)));
    })
}

/// `program`: how the person started Chopmark, for the commands the review app's Setup
/// pages give (design section 26.13). `arenas`: what main's limit on glibc's malloc arenas did.
pub async fn serve(dir: &Path, port: Option<u16>, program: &crate::term::Program, arenas: crate::arena::Arenas) -> Result<(), Refusal> {
    if let Some(why) = platform_refusal(cfg!(unix)) {
        return Err(why.into());
    }
    // From here on, a panic's message reaches serve's log only filtered (ruling B7).
    // A log line that cannot be written is dropped: it never ends serve (ruling P1A-17).
    std::panic::set_hook(panic_hook(crate::util::log_line));
    // No name of Chopmark's in the directory is another entry's (ruling R6-16).
    if let Some(why) = crate::config::entry_has_another_name(dir) {
        return Err(why.into());
    }
    // An install of an engine this build was made without is refused before any file is
    // touched, serve.lock included (audit R1-1); engine ids are matched exactly (R1-7).
    if let Some(why) = engine_not_built_in(&load_config(dir)?.0) {
        return Err(why.into());
    }
    // One serve per data directory: a second one would mark the first one's
    // in-flight change as interrupted and could report a wrong outcome.
    let _lock = lock_data_dir(dir)?;
    // Records are read, written and removed in the changes folder: never through a link
    // (design section 32).
    if let Some(why) = crate::config::odd_changes(dir) {
        return Err(why.into());
    }
    // init --replace stopped while moving another database's records aside: settle that
    // first, or this directory's configuration and records may not belong together
    // (design section 17, finding 2).
    if let Some(why) = crate::replace::pending(dir) {
        return Err(Refusal(crate::term::error_with_lines(&why)));
    }
    // Read again, under the lock. Nothing is printed before the port is bound, so an
    // error is never preceded by the title.
    let (mut config, limits) = load_config(dir)?;
    // Read again under the lock: still an engine this build was made with.
    if let Some(why) = engine_not_built_in(&config) {
        return Err(why.into());
    }
    let out = Printer::out();
    let mut note = Vec::new();
    // Design section 22.2: the role that ran init is the only one that may be a member of
    // Chopmark's roles and own the marker tables. An earlier build did not record it.
    if config.operator.is_none() {
        return Err(format!(
            "{} does not name the role that ran init (it was written by an earlier version of Chopmark), so Chopmark cannot tell which role may be a member of its roles and own its marker tables. Chopmark will not start with it. Set Chopmark up again with chopmark init --replace (with the same --dir).",
            config_path(dir).display()
        )
        .into());
    }
    // The data directory lets only its owner in, before anything more is written there. What that
    // changed on macOS is said at once, so that it is said also when serve stops below.
    crate::config::close_data_dir(dir).map_err(|e| format!("Could not make {} private: {e}.", dir.display()))?;
    if let Some(said) = crate::access_list::closed() {
        out.lines(&wrap(&said, 0, 2));
        out.line(Line::blank());
    }
    // A configuration from before slice 5 has no secret for apply's lock keys (design
    // section 17): one is made now, saved with the configuration, and never shown.
    if config.lock_secret.is_none() {
        config.lock_secret = Some(random_token());
        save_config(dir, &config)?;
        note = wrap(
            &format!(
                "This configuration had no secret for the keys of the database locks apply takes (it was made by an earlier version of Chopmark), so serve made one and saved it in {}.",
                config_path(dir).display()
            ),
            0,
            0,
        );
        note.push(Line::blank());
    }
    let init_port = config.port;
    let port = port.unwrap_or(config.port);
    // The init commands the Database and Agent pages give: with the program's name as the
    // person typed it, this data directory, and the port this serve listens on.
    let cwd = std::env::current_dir().unwrap_or_else(|_| dir.to_path_buf());
    let commands = crate::init_common::setup_commands(program, dir, &cwd, &config, port);

    // Both roles must log in, and the database must be the one init saw. A role's
    // connection string an earlier build wrote can ask for what this release refuses
    // (design section 21.3: another machine with any mode but verify-full); then the
    // advice is to set Chopmark up again. The strings themselves are never shown.
    let refused = |why: String| {
        format!(
            "The connection strings of Chopmark's roles in {} would be refused: {why} Set Chopmark up again with chopmark init --replace (with the same --dir).",
            config_path(dir).display()
        )
    };
    // The engine parses the roles' connection strings first, connecting to nothing, then
    // checks the database: both roles log in, the database is the one init saw and not a
    // standby, the marker tables are as init made them, and the roles reach nothing more
    // than they were given. Its refusal is printed as it is.
    let engine = AnyEngine::open(&config, &limits).map_err(refused)?;
    let report = engine.check_at_start(&config).await?;
    // What the marker table lacks, said once, before the ready line (ruling P2-2): a table
    // release 0.3.0 made, or a sealed installation's table that lost its seal column.
    if let Some(said) = report.marker_note {
        note.extend(wrap(said, 0, 0));
        note.push(Line::blank());
    }

    let base_url = format!("http://localhost:{port}");
    let label = config.database.label.clone();
    let server = report.server.clone();
    let retention_days = config.retention_days;
    let service = Arc::new(ChangeService::new(config, limits, dir, base_url.clone(), engine)?);
    let interrupted = service.mark_interrupted()?;
    let removed = service.sweep(retention_days, now_ms())?;

    // The agent's address holds the port: with another port, its settings must change too.
    let listeners = bind(port).await.map_err(|e| {
        // The port-in-use sentence of web.rs, shortened: its first sentence, then what to do.
        Refusal(match e.split_once(", perhaps by another Chopmark. ") {
            Some((first, _)) => crate::term::error(
                &format!("{first}."),
                "Perhaps another Chopmark. Stop it, or use --port <n> and give your agent http://localhost:<n>/mcp.",
            ),
            None => crate::term::error_text(&format!("{e} With --port <n>, give your agent http://localhost:<n>/mcp.")),
        })
    })?;
    let connections = limits_connections(&service);
    serve_http(Arc::new(Web::new(service.clone(), port, commands)), listeners, connections);
    // The handlers for Ctrl+C and SIGTERM are in place before the ready lines are printed, so
    // a stop sent as soon as "Review page:" is read is always answered with "Stopping." and
    // never ends the process by the signal's default action.
    let stop = stop_signals();

    // Said once, at start, and serve goes on (docs/NOTES.md).
    if arenas == crate::arena::Arenas::Refused {
        crate::util::log_line(crate::arena::REFUSED);
    }
    out.lines(&ready_lines(note, &label, &server, &report.objects, report.reach_lines, (interrupted, removed, retention_days), &base_url, (port, init_port)));

    let recovering = service.clone();
    tokio::spawn(async move {
        let interval = Duration::from_millis(recovering.limits.recovery_interval_ms.max(1));
        loop {
            if let Err(e) = recovering.recover_unknown().await {
                Printer::err().error(&format!("Recovery failed: {e}"));
            }
            tokio::time::sleep(interval).await;
        }
    });
    let sweeping = service.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            let _ = sweeping.sweep(retention_days, now_ms());
        }
    });

    stop.await;
    // After a blank line, so that on a terminal it is not on the line Ctrl+C echoed.
    out.lines(&[Line::blank(), Line::plain("Stopping.")]);
    Ok(())
}

/// HTTP connections served at one time (maxHttpConnections).
fn limits_connections(service: &ChangeService) -> usize {
    service.limits.max_http_connections.clamp(1, 65_536) as usize
}

/// Installs the handlers for Ctrl+C and SIGTERM now, and returns what waits for either. The
/// handlers are registered when this is called, not when the result is first awaited.
#[cfg(unix)]
fn stop_signals() -> impl std::future::Future<Output = ()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt()).expect("a SIGINT handler");
    let mut term = signal(SignalKind::terminate()).expect("a SIGTERM handler");
    async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = term.recv() => {}
        }
    }
}

/// Elsewhere only Ctrl+C, and its handler is registered when the result is first awaited, not
/// when this is called (serve refuses to start there, so this never runs today; audit D11).
#[cfg(not(unix))]
fn stop_signals() -> impl std::future::Future<Output = ()> {
    let ctrl_c = tokio::signal::ctrl_c();
    async move {
        let _ = ctrl_c.await;
    }
}

/// Opens the lock file, or makes it, never through a link: the data directory can have come
/// with a cloned repository, and the lock's holder writes into the file. What was opened is
/// what is checked, not the path again. Nothing is written here.
#[cfg(unix)]
fn open_lock_file(path: &Path) -> Result<std::fs::File, String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    const WAY_ON: &str = "Chopmark's lock file is a plain file of its own, and Chopmark does not write into anything else. Look at what is there, and remove it if you did not put it there. Nothing was changed.";
    let refused = |what: &str| format!("{} is {what}. {WAY_ON}", path.display());
    // O_NONBLOCK: a named pipe is not waited on.
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    // The file can appear or go between the two opens, when another chopmark starts.
    let mut tries = 0;
    let mut made = false;
    let file = loop {
        tries += 1;
        let opened = match options.clone().open(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => options.clone().create_new(true).open(path).inspect(|_| made = true),
            other => other,
        };
        match opened {
            Ok(file) => break file,
            Err(e) if tries < 10 && matches!(e.kind(), std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::NotFound) => continue,
            // Refused already; the path is looked at only for the words.
            Err(e) => {
                let what = std::fs::symlink_metadata(path).ok().and_then(|m| crate::config::not_a_plain_file(m.file_type()));
                return Err(what.map_or_else(|| format!("Could not open {}: {e}. Nothing was changed.", path.display()), refused));
            }
        }
    };
    // A file made here is still empty (ruling R-ACL-1); one that was there keeps its list.
    if made {
        crate::access_list::clear_made(&file).map_err(|e| format!("Could not make {} private: {e}.", path.display()))?;
    }
    let found = file.metadata().map_err(|e| format!("Could not look at {}: {e}. Nothing was changed.", path.display()))?;
    if let Some(what) = crate::config::not_a_plain_file(found.file_type()) {
        return Err(refused(what));
    }
    if found.nlink() > 1 {
        return Err(refused("a hard link: the same file has another name too"));
    }
    // SAFETY: geteuid only reads the process's user id; it cannot fail.
    let own = unsafe { libc::geteuid() };
    if found.uid() != own {
        return Err(refused(&format!("a file of another user (user id {}, and Chopmark runs as {own})", found.uid())));
    }
    Ok(file)
}

/// Holds an exclusive lock on `<dir>/serve.lock` for as long as the returned file is open.
/// The operating system releases it when the process ends, however it ends.
#[cfg(unix)]
pub fn lock_data_dir(dir: &Path) -> Result<std::fs::File, String> {
    use std::io::Write;
    use std::os::unix::io::AsRawFd;
    let path = dir.join("serve.lock");
    let mut file = open_lock_file(&path)?;
    // SAFETY: flock on a descriptor this function owns; it only takes or refuses an advisory lock.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::WouldBlock {
            return Err(format!("Another chopmark serve is already using {}. Stop it first, or give this one its own --dir.", dir.display()));
        }
        return Err(format!("Could not lock {}: {error}", path.display()));
    }
    let _ = file.set_len(0);
    let _ = writeln!(file, "{}", std::process::id());
    Ok(file)
}

#[cfg(not(unix))]
pub fn lock_data_dir(_dir: &Path) -> Result<(), String> {
    // No exclusive lock is built for this system yet, so serve refuses before it gets here.
    Err(NO_EXCLUSIVE_LOCK.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Action;

    #[test]
    fn serve_ends_with_the_review_page_and_says_what_it_found_in_sentences() {
        use crate::term::{Style, render};
        let plain = Style { styled: false, utf8: true, width: 78 };
        let tables = vec![
            ListedObject { label: "public.customers".into(), can: Action::ALL.to_vec(), why: vec![], found: true },
            ListedObject {
                label: "public.\"a\u{1b}[2J\nReview page: http://localhost:1\"".into(),
                can: vec![Action::Insert, Action::Delete],
                why: vec![(vec![Action::Update], "trigger \"t\" runs on update".into())],
                found: true,
            },
            ListedObject { label: "public.gone".into(), can: vec![], why: vec![(Action::ALL.to_vec(), "the table was not found".into())], found: false },
        ];
        let lines = ready_lines(vec![], "app on 127.0.0.1:5432", "Postgres 16.4", &tables, vec![], (1, 2, 30), "http://localhost:7420", (7420, 7420));
        let text = render(&lines, plain);
        assert!(
            text.starts_with(&format!(
                "Chopmark {}\n\nDatabase\n  app on 127.0.0.1:5432, Postgres 16.4\n\nTables for the agent\n  public.customers   update, insert, delete\n",
                env!("CARGO_PKG_VERSION")
            )),
            "{text}"
        );
        assert!(text.contains("\n                     No update: trigger \"t\" runs on update\n"), "{text}");
        assert!(text.contains("\n  public.gone        nothing\n                     Not supported: the table was not found\n"), "{text}");
        assert!(text.contains("\nChanges\n  1 change was being applied when Chopmark last stopped; its outcome is\n  unknown until recovery finishes.\n  Removed 2 decided changes older than 30 days.\n"), "{text}");
        assert!(
            text.ends_with("\nAgent\n  http://localhost:7420/mcp\n  Your agent connects here, with the agent token from init.\n\nReady. Stop with Ctrl+C.\nReview page: http://localhost:7420\n"),
            "{text}"
        );
        assert_eq!(text.lines().filter(|l| l.starts_with("Review page:")).count(), 1, "{text}");
        assert!(!text.contains('\u{1b}'));
        assert!(!text.contains("Bearer"), "one name: agent token");
        // Styled, the last line is still exactly what programs wait for.
        let styled = render(&lines, Style { styled: true, ..plain });
        assert!(styled.ends_with("\nReview page: http://localhost:7420\n"), "{styled}");
        assert!(!styled.contains("\x1b[2m"), "no dim");
        assert_eq!(styled.matches("\x1b[1m").count(), 5, "only the headings are bold: {styled}");
        let one = render(&ready_lines(vec![], "app", "Postgres 16", &tables[..1], vec![], (2, 1, 7), "http://localhost:1", (1, 7420)), plain);
        assert!(one.contains("\n  http://localhost:1/mcp\n  Not the port init wrote (7420): give your agent this address.\n"), "{one}");
        assert!(one.contains("  2 changes were being applied when Chopmark last stopped; their outcome is\n  unknown until recovery finishes.\n  Removed 1 decided change older than 7 days.\n"), "{one}");
    }

    #[test]
    fn serve_refuses_where_it_cannot_hold_an_exclusive_lock() {
        assert_eq!(platform_refusal(false), Some(NO_EXCLUSIVE_LOCK));
        assert_eq!(platform_refusal(true), None);
        // On this machine (Unix), serve has its lock and starts.
        assert_eq!(platform_refusal(cfg!(unix)), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_lock_is_taken_on_a_plain_file_of_its_own_and_nothing_else() {
        use std::os::unix::fs::{MetadataExt, symlink};
        let root = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        let outside = root.join("outside.txt");
        let lock = root.join("data/serve.lock");
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::write(&outside, "canary").unwrap();
        let refused = |words: &str| {
            let said = lock_data_dir(&root.join("data")).unwrap_err();
            // No message here: the refusal names a file's owner, and a scanner
            // reads a printed user id as a secret written to a log.
            assert!(said.starts_with(&format!("{} is {words}", lock.display())));
            assert_eq!(std::fs::read_to_string(&outside).unwrap(), "canary");
        };
        symlink(&outside, &lock).unwrap();
        refused("a link.");
        std::fs::remove_file(&lock).unwrap();
        symlink(root.join("nothing"), &lock).unwrap();
        refused("a link.");
        assert!(!root.join("nothing").exists());
        std::fs::remove_file(&lock).unwrap();
        std::fs::hard_link(&outside, &lock).unwrap();
        refused("a hard link: ");
        std::fs::remove_file(&lock).unwrap();
        std::fs::create_dir(&lock).unwrap();
        refused("a folder, not a plain file.");
        std::fs::remove_dir(&lock).unwrap();
        // Made new, private; then held; then, left behind, taken again.
        let held = lock_data_dir(&root.join("data")).unwrap();
        assert_eq!(std::fs::metadata(&lock).unwrap().mode() & 0o7777, 0o600);
        assert!(lock_data_dir(&root.join("data")).unwrap_err().starts_with("Another chopmark serve"));
        drop(held);
        std::fs::write(&lock, "a longer text than a process id\n").unwrap();
        drop(lock_data_dir(&root.join("data")).unwrap());
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), format!("{}\n", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// serve's refusal of a configuration naming `engine`, and whether serve.lock was made.
    async fn serve_with_engine(engine: &str) -> (String, bool) {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        let mut config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        config.version = 2;
        config.engine = Some(engine.into());
        save_config(&dir, &config).unwrap();
        let program = crate::term::Program::from(None, Some("/x/chopmark"), false, None);
        let said = match serve(&dir, Some(1), &program, crate::arena::Arenas::NothingToDo).await {
            Err(Refusal(lines)) => crate::term::render(&lines, crate::term::Style::PLAIN),
            Ok(()) => "served".into(),
        };
        let said = said.split_whitespace().collect::<Vec<_>>().join(" ");
        let locked = dir.join("serve.lock").exists();
        let _ = std::fs::remove_dir_all(&dir);
        (said, locked)
    }

    #[tokio::test]
    async fn r1_1_another_engines_configuration_is_refused_before_serve_lock_is_written() {
        // Audit R1-1: refused before any file is touched, the lock file included.
        let (said, locked) = serve_with_engine("mongodb").await;
        assert!(said.contains("made without MongoDB support"), "{said}");
        assert!(!locked, "serve.lock was written");
    }

    #[tokio::test]
    async fn r1_7_an_engine_id_in_a_configuration_is_matched_exactly() {
        // Audit R1-7: "PostgreSQL" is not the id "postgresql": the build does not know it.
        let (said, locked) = serve_with_engine("PostgreSQL").await;
        assert!(said.contains("does not know the database engine \"PostgreSQL\""), "{said}");
        assert!(!said.contains("connection strings"), "{said}");
        assert!(!locked, "serve.lock was written");
    }
}
