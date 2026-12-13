// chopmark serve: holds the two roles' connection strings, serves MCP and the
// review page on the loopback address, and resolves unknown outcomes in the
// background.

use crate::catalog::{compatibility, identity_difference, read_identity, read_installation_id, read_table, table_label};
use crate::config::{config_path, load_config, save_config};
use crate::pg::Conn;
use crate::privileges::{Expected, problem_lines, public_lines};
use crate::service::{ChangeService, GrantedToEveryone};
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

pub async fn serve(dir: &Path, port: Option<u16>) -> Result<(), String> {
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
        return Err(why);
    }
    // Read again, under the lock.
    let (mut config, limits) = load_config(dir)?;
    // Design section 22.2: the role that ran init is the only one that may be a member of
    // Chopmark's roles and own the marker tables. An earlier build did not record it.
    let Some(operator) = config.operator.clone() else {
        return Err(format!(
            "{} does not name the role that ran init (it was written by an earlier version of Chopmark), so Chopmark cannot tell which role may be a member of its roles and own its marker tables. Chopmark will not start with it. Set Chopmark up again with chopmark init --replace (with the same --dir).",
            config_path(dir).display()
        ));
    };
    // A configuration from before slice 5 has no secret for apply's lock keys (design
    // section 17): one is made now, saved with the configuration, and never shown.
    if config.lock_secret.is_none() {
        config.lock_secret = Some(random_token());
        save_config(dir, &config)?;
        println!(
            "This configuration had no secret for the keys of the database locks apply takes (it was made by an earlier version of Chopmark), so serve made one and saved it in {}.",
            config_path(dir).display()
        );
    }
    let port = port.unwrap_or(config.port);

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
    let mut summary = Vec::new();
    let chosen: Vec<(String, String)> = config.tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect();
    let checked: Result<(), String> = async {
        for settings in &config.tables {
            let info = read_table(&mut reader, &settings.schema, &settings.name).await.map_err(|e| e.to_string())?;
            let compat = compatibility(info.as_ref(), &chosen);
            let label = table_label(&settings.schema, &settings.name);
            summary.push(if compat.supported { label } else { format!("{label} (unsupported: {})", compat.reasons.join("; ")) });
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
    let expected = Expected {
        reader: config.roles.reader.clone(),
        writer: config.roles.writer.clone(),
        operator,
        chosen,
    };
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
        return Err(format!("This is not the database Chopmark was set up for: {difference}."));
    }
    // Recovery reads outcomes from the marker table (design section 18, finding 2).
    if !marker.is_empty() {
        return Err(crate::marker::serve_refusal(&marker));
    }
    if !access.problems.is_empty() {
        let mut lines = vec!["Chopmark's roles can reach more than the tables they were given, so it will not start:".to_string()];
        lines.extend(problem_lines(&access.problems));
        return Err(lines.join("\n"));
    }

    let base_url = format!("http://localhost:{port}");
    let label = config.database.label.clone();
    let retention_days = config.retention_days;
    let service = Arc::new(ChangeService::new(config, limits, dir, base_url.clone(), GrantedToEveryone::from_access(&access))?);
    let interrupted = service.mark_interrupted()?;
    let removed = service.sweep(retention_days, now_ms())?;

    let listeners = bind(port).await?;
    let connections = limits_connections(&service);
    serve_http(Arc::new(Web::new(service.clone(), port)), listeners, connections);

    println!("Connected: {label} / {}", if summary.is_empty() { "(no tables)".to_string() } else { summary.join(", ") });
    let reach = public_lines(&access);
    if !reach.is_empty() {
        println!("{}", reach.join("\n"));
    }
    if interrupted > 0 {
        println!("{interrupted} change(s) were being applied when Chopmark last stopped; their outcome is unknown until recovery finishes.");
    }
    if removed > 0 {
        println!("Removed {removed} decided change(s) older than {retention_days} days.");
    }
    println!("MCP endpoint: {base_url}/mcp (bearer token required)");
    // Printed last: it means the server is ready.
    println!("Review page: {base_url}");

    let recovering = service.clone();
    tokio::spawn(async move {
        let interval = Duration::from_millis(recovering.limits.recovery_interval_ms.max(1));
        loop {
            if let Err(e) = recovering.recover_unknown().await {
                eprintln!("chopmark: recovery failed: {e}");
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

    wait_for_stop().await;
    println!("Stopping.");
    Ok(())
}

/// HTTP connections served at one time (maxHttpConnections).
fn limits_connections(service: &ChangeService) -> usize {
    service.limits.max_http_connections.clamp(1, 65_536) as usize
}

#[cfg(unix)]
async fn wait_for_stop() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("a SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}

#[cfg(not(unix))]
async fn wait_for_stop() {
    let _ = tokio::signal::ctrl_c().await;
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
    fn serve_refuses_where_it_cannot_hold_an_exclusive_lock() {
        assert_eq!(platform_refusal(false), Some(NO_EXCLUSIVE_LOCK));
        assert_eq!(platform_refusal(true), None);
        // On this machine (Unix), serve has its lock and starts.
        assert_eq!(platform_refusal(cfg!(unix)), None);
    }
}
