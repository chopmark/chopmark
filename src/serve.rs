// chopmark serve: holds the two roles' connection strings, serves MCP and the
// review page on the loopback address, and resolves unknown outcomes in the
// background.

use crate::catalog::{compatibility, identity_difference, read_identity, read_installation_id, read_table, table_label};
use crate::config::{config_path, load_config, save_config};
use crate::model::Action;
use crate::pg::Conn;
use crate::privileges::{Expected, problem_parts, public_lines};
use crate::service::{ChangeService, GrantedToEveryone};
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

/// One chosen table as serve lists it: its label, the actions the writer can take on
/// it now, each reason it cannot take the others, and whether the table was found.
struct Listed {
    label: String,
    can: Vec<Action>,
    why: Vec<(Vec<Action>, String)>,
    found: bool,
}

/// What serve prints, all at once, when it is ready (design section 25): the title, a
/// note about the configuration when there is one, the database, the tables with what
/// the writer can do, what everyone may reach, the changes it found, the agent's
/// address, and, last, the review page, whose line programs wait for.
#[allow(clippy::too_many_arguments)]
fn ready_lines(
    note: Vec<Line>,
    label: &str,
    version: &str,
    tables: &[Listed],
    reach: Vec<Line>,
    changes: (usize, usize, u64),
    base_url: &str,
    ports: (u16, u16),
) -> Vec<Line> {
    let (interrupted, removed, retention_days) = changes;
    let (port, init_port) = ports;
    let mut out = vec![Line::heading(format!("Chopmark {}", env!("CARGO_PKG_VERSION"))), Line::blank()];
    out.extend(note);
    out.extend([Line::heading("Database"), Line::plain(format!("  {label}, Postgres {version}")), Line::blank(), Line::heading("Tables for the agent")]);
    if tables.is_empty() {
        out.push(Line::plain("  none"));
    }
    let labels: Vec<String> = tables.iter().map(|t| t.label.clone()).collect();
    let left = crate::term::column_width(&labels, crate::init::TABLE_COLUMN_CAP);
    for t in tables {
        let value = if !t.can.is_empty() {
            t.can.iter().map(|a| a.as_str()).collect::<Vec<_>>().join(", ")
        } else if t.found {
            "nothing (it can read the table)".to_string()
        } else {
            "nothing".to_string()
        };
        out.extend(crate::term::row(2, &t.label, &value, left));
        for (actions, reason) in &t.why {
            out.extend(crate::init::note(&format!("{}: {reason}", crate::init::stopped(actions)), left));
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

/// `program`: how the person started Chopmark, for the commands the review app's Setup
/// pages give (design section 26.13).
pub async fn serve(dir: &Path, port: Option<u16>, program: &crate::term::Program) -> Result<(), Refusal> {
    if let Some(why) = platform_refusal(cfg!(unix)) {
        return Err(why.into());
    }
    load_config(dir)?;
    // One serve per data directory: a second one would mark the first one's
    // in-flight change as interrupted and could report a wrong outcome.
    let _lock = lock_data_dir(dir)?;
    // init --replace stopped while moving another database's records aside: settle that
    // first, or this directory's configuration and records may not belong together
    // (design section 17, finding 2).
    if let Some(why) = crate::replace::pending(dir) {
        return Err(Refusal(crate::term::error_with_lines(&why)));
    }
    // Read again, under the lock. Nothing is printed before the port is bound, so an
    // error is never preceded by the title.
    let (mut config, limits) = load_config(dir)?;
    let out = Printer::out();
    let mut note = Vec::new();
    // Design section 22.2: the role that ran init is the only one that may be a member of
    // Chopmark's roles and own the marker tables. An earlier build did not record it.
    let Some(operator) = config.operator.clone() else {
        return Err(format!(
            "{} does not name the role that ran init (it was written by an earlier version of Chopmark), so Chopmark cannot tell which role may be a member of its roles and own its marker tables. Chopmark will not start with it. Set Chopmark up again with chopmark init --replace (with the same --dir).",
            config_path(dir).display()
        )
        .into());
    };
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
    let commands = crate::init::setup_commands(program, dir, &cwd, &config, port);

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
    let reader_info = config.reader().map_err(refused)?;
    let writer_info = config.writer().map_err(refused)?;
    let mut reader =
        Conn::connect(&reader_info, "serve check", Duration::from_secs(10)).await.map_err(|e| format!("Could not connect as {}: {e}", config.roles.reader))?;
    reader.set_catalog_budget(limits.catalog_max_bytes);
    let mut summary: Vec<Listed> = Vec::new();
    let chosen: Vec<(String, String)> = config.tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect();
    let checked: Result<(), String> = async {
        for settings in &config.tables {
            let info = read_table(&mut reader, &settings.schema, &settings.name).await.map_err(|e| e.to_string())?;
            let compat = compatibility(info.as_ref(), &chosen);
            let (can, why) = crate::catalog::serve_state(&compat, settings);
            summary.push(Listed { label: table_label(&settings.schema, &settings.name), can, why, found: info.is_some() });
        }
        Ok(())
    }
    .await;
    reader.close().await;
    checked?;
    let mut writer =
        Conn::connect(&writer_info, "serve check", Duration::from_secs(10)).await.map_err(|e| format!("Could not connect as {}: {e}", config.roles.writer))?;
    writer.set_catalog_budget(limits.catalog_max_bytes);
    // The identity as the writer reads it (the writer applies changes, and only it may read
    // the installation id); then what both roles can reach (finding 4, section 16.1).
    let expected = Expected::new(config.roles.reader.clone(), config.roles.writer.clone(), operator, &config.tables);
    let checked = async {
        let (mut identity, _, standby) = read_identity(&mut writer, &writer_info).await?;
        if standby {
            return Ok(Err(crate::catalog::standby_sentence(&identity.label)));
        }
        // The owners and the shape of the marker tables are read from the catalogs first;
        // chopmark.installation itself is read only when both are as init made them, so
        // that nothing someone else left there runs (design section 22.11).
        let access = expected.check(&mut writer).await?;
        let marker = crate::marker::check(&mut writer).await?;
        let fit = marker.is_empty() && access.problems.is_empty();
        if fit {
            identity.installation_id = read_installation_id(&mut writer).await?;
        }
        Ok::<_, crate::pg::PgError>(Ok((identity, access, marker, fit)))
    }
    .await;
    writer.close().await;
    // A standby is never the judge (design section 22.6).
    let (mut identity, access, marker, fit) =
        checked.map_err(|e| e.to_string())?.map_err(|standby| format!("Chopmark will not start: {standby}. Connect it to the primary."))?;
    // Not read: the marker or reach refusal below says why; the other values still count here.
    if !fit {
        identity.installation_id = config.database.installation_id.clone();
    }
    if let Some(difference) = identity_difference(&config.database, &identity) {
        return Err(format!("This is not the database Chopmark was set up for: {difference}.").into());
    }
    // Recovery reads outcomes from the marker table (design section 18, finding 2).
    if !marker.is_empty() {
        return Err(Refusal(crate::marker::serve_refusal(&marker)));
    }
    if !access.problems.is_empty() {
        let (texts, fixes) = problem_parts(&access.problems);
        return Err(Refusal(crate::term::listed_error(
            "Chopmark's roles can reach more than the tables they were given, so it will not start.",
            &texts,
            "",
            if fixes.is_empty() { "" } else { "An administrator can remove that:" },
            &fixes,
        )));
    }

    let base_url = format!("http://localhost:{port}");
    let label = config.database.label.clone();
    let version = identity.server_version.clone();
    let retention_days = config.retention_days;
    let service = Arc::new(ChangeService::new(config, limits, dir, base_url.clone(), GrantedToEveryone::from_access(&access))?);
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

    out.lines(&ready_lines(note, &label, &version, &summary, public_lines(&access), (interrupted, removed, retention_days), &base_url, (port, init_port)));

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

/// Holds an exclusive lock on `<dir>/serve.lock` for as long as the returned file is open.
/// The operating system releases it when the process ends, however it ends.
#[cfg(unix)]
pub fn lock_data_dir(dir: &Path) -> Result<std::fs::File, String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    let path = dir.join("serve.lock");
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("Could not open {}: {e}", path.display()))?;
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

    #[test]
    fn serve_ends_with_the_review_page_and_says_what_it_found_in_sentences() {
        use crate::term::{Style, render};
        let plain = Style { styled: false, utf8: true, width: 78 };
        let tables = vec![
            Listed { label: "public.customers".into(), can: Action::ALL.to_vec(), why: vec![], found: true },
            Listed {
                label: "public.\"a\u{1b}[2J\nReview page: http://localhost:1\"".into(),
                can: vec![Action::Insert, Action::Delete],
                why: vec![(vec![Action::Update], "trigger \"t\" runs on update".into())],
                found: true,
            },
            Listed { label: "public.gone".into(), can: vec![], why: vec![(Action::ALL.to_vec(), "the table was not found".into())], found: false },
        ];
        let lines = ready_lines(vec![], "app on 127.0.0.1:5432", "16.4", &tables, vec![], (1, 2, 30), "http://localhost:7420", (7420, 7420));
        let text = render(&lines, plain);
        assert!(text.starts_with("Chopmark 0.3.0\n\nDatabase\n  app on 127.0.0.1:5432, Postgres 16.4\n\nTables for the agent\n  public.customers   update, insert, delete\n"), "{text}");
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
        let one = render(&ready_lines(vec![], "app", "16", &tables[..1], vec![], (2, 1, 7), "http://localhost:1", (1, 7420)), plain);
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
}
