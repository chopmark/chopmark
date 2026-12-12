// chopmark init (design sections 4, 8 and 9; interface section 1).
//
// Order: connect; build the roles' connection strings and read them back, so
// that one Chopmark would refuse stops init before anything is changed (design
// section 19, item 2); check that the connecting user can create what is needed
// (before anything else is asked); choose tables; compatibility report; print
// the role and schema SQL and run it only after the developer types "apply";
// check, inside that same transaction, what the roles can actually reach, and
// roll back on anything Chopmark did not grant; set the approval passphrase;
// check that both roles can log in; then, as the last steps, write Chopmark's
// configuration and data directory, moving aside the records of another
// database (replace.rs, design section 17, finding 2); optionally write the MCP
// client configuration (and keep it out of git); print the exact next commands.

use crate::catalog::{
    Compatibility, TableInfo, TableSettings, compatibility, list_tables, read_identity, read_installation_id, read_table, table_label,
};
use crate::config::{Config, Limits, Roles, config_path, process_env, save_config, write_atomic, write_new_private};
use crate::passphrase::{MIN_PASSPHRASE_LENGTH, hash_passphrase, long_enough};
use crate::pg::{Conn, ConnInfo, Login, PgError, role_url};
use crate::privileges::{problem_lines, public_lines};
use crate::prompt::Io;
use crate::sql::{Ident, qualified, quote_ident, quote_literal, quote_own_name};
use crate::util::{now_iso, random_token, sha256_hex, shell_word};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub struct InitOptions {
    pub dir: PathBuf,
    /// --dir as typed, for printing commands.
    pub dir_given: Option<String>,
    pub cwd: PathBuf,
    pub database_url: Option<String>,
    pub passphrase: Option<String>,
    pub tables: Option<Vec<String>>,
    pub automatic: Vec<String>,
    pub acknowledge_triggers: Vec<String>,
    pub accept_unseen_effects: Vec<String>,
    pub role_prefix: String,
    pub port: u16,
    pub approver: String,
    pub retention_days: u64,
    pub client: Option<String>,
    pub client_config: Option<String>,
    pub apply: bool,
    pub replace: bool,
    /// --allow-unencrypted-remote-database (design section 15.2).
    pub allow_unencrypted_remote: bool,
    /// The program's absolute path, for printing commands that work as printed.
    pub program: String,
    /// Options given that a printed command should repeat: (name, value).
    pub repeat: Vec<(String, String)>,
}

struct Statement {
    show: String,
    run: String,
}

fn split_name(value: &str, parts: usize, flag: &str) -> Result<Vec<String>, String> {
    let pieces: Vec<String> = value.split('.').map(str::to_string).collect();
    if pieces.len() != parts || pieces.iter().any(|p| p.is_empty()) {
        return Err(format!("{flag} expects {}, got {}.", if parts == 2 { "schema.table" } else { "schema.table.name" }, crate::preview::json_string(value)));
    }
    Ok(pieces)
}

fn yes(answer: &str) -> bool {
    matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

/// Column names that are often set by a trigger on every update. Only a suggestion; the developer decides.
pub fn looks_automatic(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let stem_suffix = |stems: &[&str], suffixes: &[&str]| stems.iter().any(|s| suffixes.iter().any(|x| n == format!("{s}{x}")));
    stem_suffix(&["updated", "modified", "changed"], &["", "_at", "_on", "_time"])
        || stem_suffix(&["last_updated", "last_modified"], &["", "_at"])
        || n == "version"
        || n == "row_version"
}

fn t(cell: &Option<String>) -> bool {
    cell.as_deref() == Some("t")
}

async fn one_row(conn: &mut Conn, sql: &str, params: &[Option<&str>]) -> Result<Vec<Option<String>>, String> {
    let result = conn.query(sql, params).await.map_err(|e| e.to_string())?;
    result.rows.into_iter().next().ok_or_else(|| "A catalog query returned no row.".to_string())
}

pub async fn run_init(options: InitOptions, io: &Io) -> i32 {
    match init(&options, io).await {
        Ok(code) => code,
        Err(message) => {
            io.err(&format!("chopmark init: {message}"));
            1
        }
    }
}

async fn init(options: &InitOptions, io: &Io) -> Result<i32, String> {
    let dir = &options.dir;
    if config_path(dir).exists() && !options.replace {
        return Err(format!("{} already exists. Pass --replace to set Chopmark up again (the old roles' passwords are replaced).", config_path(dir).display()));
    }
    let roles = Roles { reader: format!("{}_reader", options.role_prefix), writer: format!("{}_writer", options.role_prefix) };
    quote_own_name(&roles.reader)?;
    quote_own_name(&roles.writer)?;
    if let Some(p) = &options.passphrase
        && !long_enough(p)
    {
        return Err(format!("The passphrase in CHOPMARK_PASSPHRASE must be at least {MIN_PASSPHRASE_LENGTH} characters. Nothing was changed."));
    }

    // The connection string: from the environment, or a hidden prompt.
    let url = match &options.database_url {
        Some(u) => u.clone(),
        None => {
            if !io.interactive {
                return Err("No connection string. Set CHOPMARK_DATABASE_URL or run init in a terminal.".into());
            }
            io.ask_hidden("Postgres connection string (postgres://user:password@host:port/database; hidden): ")?
        }
    };
    let url = url.trim().to_string();
    let mut info = ConnInfo::parse_with(&url, options.allow_unencrypted_remote)?;
    // The owner's connection: the login rules for it are those of design section 16.1.
    info.login = Login::Owner;
    let limits = Limits::default().with_environment(&process_env)?;
    // init --replace must not change what a running serve uses (design section 16.1):
    // it takes the same lock, for as long as it runs.
    let _lock = if options.dir.exists() { Some(crate::serve::lock_data_dir(&options.dir)?) } else { None };
    // A move of another database's records left half-finished is settled first (design section 17).
    if let Some(why) = crate::replace::pending(&options.dir) {
        return Err(why);
    }
    // Said from the parsed fields that are not secret; the connection string itself is
    // never printed, redacted or not (design section 18, finding 6).
    let mut admin = Conn::connect(&info, "init", Duration::from_secs(10)).await.map_err(|e| format!("Could not connect to {}: {e}", info.describe()))?;
    // A person is watching init, and its SQL may wait on other sessions' locks: no deadline, as before.
    admin.set_reply_timeout(None);
    admin.set_catalog_budget(limits.catalog_max_bytes);
    let result = init_with(&mut admin, &info, options, &roles, &limits, io).await;
    admin.close().await;
    result
}

async fn init_with(admin: &mut Conn, info: &ConnInfo, options: &InitOptions, roles: &Roles, limits: &Limits, io: &Io) -> Result<i32, String> {
    let (database, version_num) = read_identity(admin, info).await.map_err(|e| e.to_string())?;
    if version_num < 130000 {
        return Err(format!("Postgres {} is too old; Chopmark needs 13 or later.", database.server_version));
    }
    io.out(&format!("Connected to {} (Postgres {}).", database.label, database.server_version));

    // The roles' connection strings, built now and read back as serve will read them:
    // one that Chopmark would refuse stops init here, before any SQL runs (design
    // section 19, item 2). They say where the database is and how to reach it, and
    // nothing else of the developer's (finding 11). The root certificate is the one
    // this connection uses, the per-user file included.
    let reader_password = random_token();
    let writer_password = random_token();
    let root_cert = crate::tls::effective_root(info.root_cert.as_deref())
        .filter(|_| info.ssl_mode != crate::pg::SslMode::Disable)
        .map(|r| if r == crate::tls::SYSTEM_ROOTS { r } else { crate::config::absolute(Path::new(&r)).to_string_lossy().into_owned() });
    let reader_url = role_url(info, &roles.reader, &reader_password, root_cert.as_deref());
    let writer_url = role_url(info, &roles.writer, &writer_password, root_cert.as_deref());
    let read_back = |url: &str| ConnInfo::parse_with(url, options.allow_unencrypted_remote).map_err(|e| role_string_refused(info, root_cert.as_deref(), &e));
    let reader_info = read_back(&reader_url)?;
    let writer_info = read_back(&writer_url)?;

    // 1. Can this user create what Chopmark needs? Said before anything else is asked.
    let me = one_row(admin, "SELECT CURRENT_USER, r.rolsuper, r.rolcreaterole FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER", &[]).await?;
    let me_name = me[0].clone().unwrap_or_default();
    let superuser = t(&me[1]);
    if me_name == roles.reader || me_name == roles.writer {
        return Err(format!("Connect as the database owner or an administrator, not as {me_name}."));
    }
    let existing = admin
        .query(
            "SELECT rolname, (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) FROM pg_catalog.pg_roles WHERE rolname = $1 OR rolname = $2",
            &[Some(&roles.reader), Some(&roles.writer)],
        )
        .await
        .map_err(|e| e.to_string())?;
    let existing_roles: Vec<String> = existing.rows.iter().filter_map(|r| r[0].clone()).collect();
    let mut problems = Vec::new();
    let mut checks = Vec::new();
    if !superuser && !t(&me[2]) {
        problems.push(format!(
            "{me_name} cannot create roles. A superuser can allow it with: ALTER ROLE {} CREATEROLE;",
            quote_ident(&Ident::from_catalog(me_name.clone()))
        ));
    } else {
        checks.push("can create roles".to_string());
    }
    for row in &existing.rows {
        if t(&row[1]) {
            problems.push(format!(
                "role {} already exists with SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; Chopmark will not run as such a role. Drop it or choose another --role-prefix.",
                row[0].clone().unwrap_or_default()
            ));
        }
    }
    for role in &existing_roles {
        if superuser {
            continue;
        }
        let ok = one_row(admin, "SELECT pg_catalog.pg_has_role(CURRENT_USER, $1, 'USAGE WITH ADMIN OPTION')", &[Some(role)]).await?;
        if !t(&ok[0]) {
            problems.push(format!("role {role} already exists and {me_name} cannot change it (no ADMIN OPTION)."));
        }
    }
    let schema = one_row(
        admin,
        "SELECT (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = 'chopmark'), pg_catalog.to_regclass('chopmark.applied'), pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE')",
        &[],
    )
    .await?;
    if schema[0].is_none() {
        if !t(&schema[2]) {
            problems.push(format!("{me_name} cannot create the schema \"chopmark\" (needs CREATE on database {}).", database.database));
        } else {
            checks.push("can create the schema \"chopmark\"".into());
        }
    } else {
        let own = one_row(
            admin,
            "SELECT pg_catalog.has_schema_privilege('chopmark', 'CREATE'), pg_catalog.has_schema_privilege('chopmark', 'USAGE WITH GRANT OPTION')",
            &[],
        )
        .await?;
        if !t(&own[0]) || !t(&own[1]) {
            problems.push(format!("the schema \"chopmark\" exists and {me_name} cannot create in it or grant on it."));
        } else {
            checks.push("can use the existing schema \"chopmark\"".into());
        }
        if schema[1].is_some() {
            let grant = one_row(admin, "SELECT pg_catalog.has_table_privilege('chopmark.applied', 'INSERT WITH GRANT OPTION')", &[]).await?;
            if !t(&grant[0]) {
                problems.push(format!("chopmark.applied exists and {me_name} cannot grant on it."));
            }
        }
    }
    // The writer must be able to read the server's system identifier: it is part of
    // how Chopmark tells this database from another (design section 16.1, "Identity").
    let control = one_row(
        admin,
        "SELECT pg_catalog.has_function_privilege('public', 'pg_catalog.pg_control_system()', 'EXECUTE'),
                pg_catalog.has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE WITH GRANT OPTION')",
        &[],
    )
    .await?;
    let grant_control = !t(&control[0]);
    if grant_control {
        if t(&control[1]) {
            checks.push("can let the writer read the server's system identifier (pg_control_system() is not granted to everyone)".into());
        } else {
            problems.push(format!(
                "{me_name} cannot let the writer read the server's system identifier: pg_control_system() is not granted to everyone, and {me_name} cannot grant it. Chopmark needs it to tell this server from another. Run init as a superuser, or have one run: GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC;"
            ));
        }
    }
    io.out("");
    io.out(&format!("Checking what {me_name} can do:"));
    for line in &checks {
        io.out(&format!("  yes: {line}"));
    }
    for line in &problems {
        io.out(&format!("  NO:  {line}"));
    }
    if !problems.is_empty() {
        io.out("");
        io.out("Nothing was changed. Connect as a user who can do the above (the database owner usually can, with CREATEROLE).");
        return Ok(1);
    }

    // 2. Which tables.
    let ask_questions = io.interactive && options.tables.is_none();
    let chosen: Vec<(String, String)> = match &options.tables {
        Some(list) => list.iter().map(|t| split_name(t, 2, "--tables").map(|p| (p[0].clone(), p[1].clone()))).collect::<Result<_, _>>()?,
        None if io.interactive => {
            let visible = list_tables(admin).await.map_err(|e| e.to_string())?;
            if visible.is_empty() {
                return Err("This user can see no tables.".into());
            }
            io.out("");
            io.out("Tables:");
            for (i, tb) in visible.iter().enumerate() {
                let kind = match tb.relkind.as_str() {
                    "r" => "",
                    "v" => " (view)",
                    "p" => " (partitioned)",
                    "f" => " (foreign)",
                    _ => " (materialized view)",
                };
                io.out(&format!("  {:>3}. {}{kind}", i + 1, table_label(&tb.schema, &tb.name)));
            }
            let answer = io.ask("Tables to give Chopmark (numbers or schema.table, separated by commas): ")?;
            let mut out = Vec::new();
            for part in answer.split(',').map(str::trim).filter(|p| !p.is_empty()) {
                let by_number = part.parse::<usize>().ok().and_then(|n| n.checked_sub(1)).and_then(|i| visible.get(i));
                let by_name = visible.iter().find(|tb| table_label(&tb.schema, &tb.name) == part);
                let tb = by_number.or(by_name).ok_or_else(|| format!("No table {}.", crate::preview::json_string(part)))?;
                out.push((tb.schema.clone(), tb.name.clone()));
            }
            out
        }
        None => return Err("Name the tables with --tables schema.table,... (standard input is not a terminal).".into()),
    };
    if chosen.is_empty() {
        return Err("Choose at least one table.".into());
    }
    let mut unique: Vec<(String, String)> = Vec::new();
    for c in chosen {
        if !unique.contains(&c) {
            unique.push(c);
        }
    }

    // 3. Settings per table, and the compatibility report.
    let automatic: Vec<Vec<String>> = options.automatic.iter().map(|v| split_name(v, 3, "--automatic")).collect::<Result<_, _>>()?;
    let acknowledged: Vec<Vec<String>> = options.acknowledge_triggers.iter().map(|v| split_name(v, 3, "--acknowledge-trigger")).collect::<Result<_, _>>()?;
    let accepted: Vec<Vec<String>> = options.accept_unseen_effects.iter().map(|v| split_name(v, 2, "--accept-unseen-effects")).collect::<Result<_, _>>()?;
    let mut entries: Vec<(TableSettings, Option<TableInfo>, Compatibility)> = Vec::new();
    let mut sources: TriggerSources = BTreeMap::new();
    for (schema, name) in &unique {
        let label = table_label(schema, name);
        let info = read_table(admin, schema, name).await.map_err(|e| e.to_string())?;
        let table_sources = match &info {
            Some(i) => trigger_sources(admin, i).await?,
            None => Vec::new(),
        };
        let of = |list: &Vec<Vec<String>>| list.iter().filter(|p| p[0] == *schema && p[1] == *name).map(|p| p[2].clone()).collect::<Vec<_>>();
        let mut settings = TableSettings {
            schema: schema.clone(),
            name: name.clone(),
            automatic_columns: of(&automatic),
            acknowledged_triggers: of(&acknowledged),
            accept_unseen_effects: accepted.iter().any(|p| p[0] == *schema && p[1] == *name),
        };
        if ask_questions && let Some(info) = &info {
            for trigger in info.triggers.iter().filter(|tr| tr.on_update && tr.row_level && !tr.constraint) {
                if settings.acknowledged_triggers.contains(&trigger.name) {
                    continue;
                }
                io.out("");
                io.out(&format!("Trigger \"{}\" on {label} runs on every update:", trigger.name));
                io.out(&format!("  {}", trigger.definition));
                io.out("  Chopmark cannot see inside it. The preview shows what it did, and apply checks it did the same.");
                if yes(&io.ask("  Acknowledge it? Only if it changes nothing but the row being written. [y/N] ")?) {
                    settings.acknowledged_triggers.push(trigger.name.clone());
                }
            }
            let unseen: Vec<&str> = info.triggers.iter().filter(|tr| tr.on_update && (!tr.row_level || tr.constraint)).map(|tr| tr.name.as_str()).collect();
            let unlogged = info.persistence == "u";
            if (!unseen.is_empty() || !info.code.is_empty() || unlogged) && !settings.accept_unseen_effects {
                io.out("");
                if unlogged {
                    io.out(&format!("{label}: {}.", crate::catalog::UNLOGGED_REASON));
                }
                if !unseen.is_empty() {
                    io.out(&format!("{label} has statement-level or constraint triggers ({}). Their effects are not shown in a review.", unseen.join(", ")));
                }
                for code in &info.code {
                    io.out(&format!("{label}: {}. What it does is not shown in a review.", code.sentence()));
                }
                settings.accept_unseen_effects = yes(&io.ask("  Accept unseen effects for this table? This is printed on every review of it. [y/N] ")?);
            }
            if !settings.acknowledged_triggers.is_empty() && settings.automatic_columns.is_empty() {
                let suggested = automatic_candidates(&settings, Some(info), &table_sources);
                let hint = if suggested.is_empty() { String::new() } else { format!(" [likely: {}]", suggested.join(", ")) };
                let answer = io.ask(&format!("  Columns of {label} the database sets by itself on every update (comma-separated, Enter for none){hint}: "))?;
                settings.automatic_columns = answer.split(',').map(|a| a.trim().to_string()).filter(|a| !a.is_empty()).collect();
            }
        }
        let compat = compatibility(info.as_ref(), &settings, &unique);
        sources.insert(label, table_sources);
        entries.push((settings, info, compat));
    }

    io.out("");
    io.out("Compatibility report");
    for (settings, info, report) in &entries {
        let label = table_label(&settings.schema, &settings.name);
        io.out(&format!(
            "  {label}: {}",
            if report.supported { "supported" } else { "NOT SUPPORTED (the agent can read it; Chopmark will refuse changes to it)" }
        ));
        for reason in &report.reasons {
            io.out(&format!("    - {reason}"));
        }
        for warning in &report.warnings {
            io.out(&format!("    ! {warning}"));
        }
        if !settings.automatic_columns.is_empty() {
            io.out(&format!("    automatic columns: {} (checked before writing; set by the database at write time)", settings.automatic_columns.join(", ")));
        }
        if !settings.acknowledged_triggers.is_empty() {
            io.out(&format!("    acknowledged triggers: {}", settings.acknowledged_triggers.join(", ")));
        }
        // What an acknowledgement covers (design section 20, item 2).
        if !settings.acknowledged_triggers.is_empty() || settings.accept_unseen_effects {
            io.out(&format!("    {}", crate::catalog::ACKNOWLEDGEMENT_COVERS));
        }
        // Functions of extensions, treated as built in, that run on update (design section 19).
        let places = info.as_ref().map(crate::catalog::extension_places).unwrap_or_default();
        if !places.is_empty() {
            io.out(&format!("    extensions whose code runs when a row is updated: {}", places.join("; ")));
        }
        for (column, why) in &report.locked_columns {
            io.out(&format!("    column \"{column}\" cannot be changed: {why}"));
        }
        if !report.unacknowledged_triggers.is_empty() {
            io.out(&format!(
                "    to acknowledge: {}",
                report.unacknowledged_triggers.iter().map(|n| format!("--acknowledge-trigger {label}.{n}")).collect::<Vec<_>>().join(" ")
            ));
        }
        let candidates = automatic_candidates(settings, info.as_ref(), sources.get(&label).map(Vec::as_slice).unwrap_or(&[]));
        if !candidates.is_empty() {
            io.out(&format!(
                "    possible automatic columns (set by a trigger on every update?): {}",
                candidates.iter().map(|c| format!("--automatic {label}.{c}")).collect::<Vec<_>>().join(" ")
            ));
        }
    }

    // 4. Can this user grant what the roles need on these tables?
    let mut grant_problems = Vec::new();
    let mut schemas_needing_usage: BTreeMap<String, Ident> = BTreeMap::new();
    for (settings, info, report) in &entries {
        let Some(info) = info else { continue };
        let label = table_label(&settings.schema, &settings.name);
        let p = one_row(
            admin,
            "SELECT pg_catalog.has_table_privilege($1::pg_catalog.oid, 'SELECT WITH GRANT OPTION'), pg_catalog.has_table_privilege($1::pg_catalog.oid, 'UPDATE WITH GRANT OPTION')",
            &[Some(&info.oid)],
        )
        .await?;
        if !t(&p[0]) {
            grant_problems.push(format!("cannot grant SELECT on {label}"));
        }
        if report.supported && !t(&p[1]) {
            grant_problems.push(format!("cannot grant UPDATE on {label}"));
        }
        let usage = one_row(
            admin,
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
                             WHERE n.nspname = $1 AND a.grantee = 0 AND a.privilege_type = 'USAGE'),
                    pg_catalog.has_schema_privilege($1, 'USAGE WITH GRANT OPTION')",
            &[Some(&settings.schema)],
        )
        .await?;
        if !t(&usage[0]) {
            if !t(&usage[1]) {
                grant_problems.push(format!("cannot grant USAGE on schema {}", settings.schema));
            }
            schemas_needing_usage.insert(settings.schema.clone(), info.schema.clone());
        }
    }
    let connect = one_row(
        admin,
        "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_database d, pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
                         WHERE d.datname = pg_catalog.current_database() AND a.grantee = 0 AND a.privilege_type = 'CONNECT'),
                pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CONNECT WITH GRANT OPTION')",
        &[],
    )
    .await?;
    let grant_connect = !t(&connect[0]);
    if grant_connect && !t(&connect[1]) {
        grant_problems.push(format!("cannot grant CONNECT on database {}", database.database));
    }
    if !grant_problems.is_empty() {
        io.out("");
        for p in &grant_problems {
            io.out(&format!("  NO:  {me_name} {p}"));
        }
        io.out("Nothing was changed. Run init as the owner of these tables, or a user holding these privileges WITH GRANT OPTION.");
        return Ok(1);
    }

    // 5. The SQL, shown in full and run only after "apply".
    let tables: Vec<(&TableInfo, bool)> = entries.iter().filter_map(|(_, info, report)| info.as_ref().map(|i| (i, report.supported))).collect();
    let statements = build_statements(
        admin,
        roles,
        &existing_roles,
        &[(roles.reader.clone(), reader_password.clone()), (roles.writer.clone(), writer_password.clone())],
        &Ident::from_catalog(database.database.clone()),
        grant_connect,
        grant_control,
        &schemas_needing_usage.into_values().collect::<Vec<_>>(),
        &tables,
    )
    .await?;
    io.out("");
    io.out(&format!("Chopmark will run this SQL as {me_name}:"));
    io.out("");
    for s in &statements {
        io.out(&format!("  {};", s.show));
    }
    io.out("");
    if !options.apply {
        let answer = io
            .ask("Type apply to run it, anything else to stop: ")
            .map_err(|_| "No answer was typed. Nothing was changed. (Pass --apply to run the SQL without being asked.)".to_string())?;
        if answer != "apply" {
            io.out("Nothing was changed.");
            return Ok(1);
        }
    }
    // The approval passphrase, before any SQL runs, so that a mistyped one changes nothing.
    let passphrase = match &options.passphrase {
        Some(p) => p.clone(),
        None => {
            if !io.interactive {
                return Err("No passphrase. Set CHOPMARK_PASSPHRASE or run init in a terminal. Nothing was changed.".into());
            }
            io.out("");
            io.out(&format!(
                "Choose the approval passphrase (at least {MIN_PASSPHRASE_LENGTH} characters). You type it on the review page to see and approve changes."
            ));
            let first = io.ask_hidden("Passphrase: ")?;
            let again = io.ask_hidden("Passphrase again: ")?;
            if again != first {
                return Err("The two passphrases differ. Nothing was changed; run init again.".into());
            }
            if !long_enough(&first) {
                return Err(format!("The passphrase must be at least {MIN_PASSPHRASE_LENGTH} characters. Nothing was changed; run init again."));
            }
            first
        }
    };
    let passphrase_hash = tokio::task::spawn_blocking(move || hash_passphrase(&passphrase)).await.map_err(|e| e.to_string())??;

    // The SQL, then (in the same transaction) what the roles can actually reach, and the
    // database's installation id. Whether records of another database must be moved aside
    // is decided now, and that the folder for them can be made is checked before the
    // COMMIT is sent (design section 16.1); the move itself is one of the last steps,
    // after both roles have logged in (section 17, finding 2).
    let chosen: Vec<(String, String)> = tables.iter().map(|(t, _)| (t.schema.to_string(), t.name.to_string())).collect();
    let mut database = database;
    let ran: Result<(crate::privileges::Access, Option<crate::replace::Plan>), String> = async {
        let sql = |e: PgError| format!("The SQL failed and was rolled back: {e}");
        admin.execute("BEGIN").await.map_err(sql)?;
        for s in &statements {
            admin.execute(&s.run).await.map_err(sql)?;
        }
        // The marker tables, which CREATE TABLE IF NOT EXISTS keeps as they were when
        // they exist already, must be as init makes them (design section 18, finding 2).
        let marker = crate::marker::check(admin).await.map_err(sql)?;
        if !marker.is_empty() {
            admin.execute("ROLLBACK").await.map_err(sql)?;
            return Err(crate::marker::init_refusal(&marker));
        }
        let access = crate::privileges::check(admin, &roles.reader, &roles.writer, &chosen).await.map_err(sql)?;
        if !access.problems.is_empty() {
            admin.execute("ROLLBACK").await.map_err(sql)?;
            return Ok((access, None));
        }
        database.installation_id = read_installation_id(admin).await.map_err(sql)?;
        let plan = crate::replace::plan(&options.dir, &database)
            .and_then(|plan| {
                if let Some(p) = &plan {
                    crate::replace::probe(p)?;
                }
                Ok(plan)
            })
            .map_err(|e| format!("{e} Nothing was changed: the SQL was rolled back."))?;
        admin.execute("COMMIT").await.map_err(sql)?;
        Ok((access, plan))
    }
    .await;
    let (access, plan) = match ran {
        Ok(x) => x,
        Err(e) => {
            if admin.transaction_status() != b'I' {
                let _ = admin.execute("ROLLBACK").await;
            }
            return Err(e);
        }
    };
    if !access.problems.is_empty() {
        io.out("Checking what the roles can reach, as Postgres decides it:");
        for line in problem_lines(&access.problems) {
            io.out(&line);
        }
        io.out("Nothing was changed: the SQL was rolled back. The agent's roles must reach nothing but the tables you chose. Remove the above, then run init again.");
        return Ok(1);
    }
    io.out("Done: roles, grants, chopmark.applied and chopmark.installation are in place.");
    let reach = public_lines(&access);
    if !reach.is_empty() {
        io.out("");
        for line in reach {
            io.out(&line);
        }
    }

    // The roles must be able to log in, with the connection strings built at the start.
    for (role, role_info) in [(&roles.reader, &reader_info), (&roles.writer, &writer_info)] {
        match Conn::connect(role_info, "init check", Duration::from_secs(10)).await {
            Ok(mut c) => {
                // The writer reads the identity that serve, apply and recovery will compare.
                if role == &roles.writer {
                    c.set_catalog_budget(limits.catalog_max_bytes);
                    let seen = read_identity(&mut c, role_info).await.map_err(|e| e.to_string());
                    c.close().await;
                    let (seen, _) = seen?;
                    if seen.system_identifier.is_none() {
                        return Err(format!(
                            "The role {role} cannot read the server's system identifier, which Chopmark needs to tell this server from another. Give it EXECUTE on pg_catalog.pg_control_system(), then run init again with --replace."
                        ));
                    }
                    if database.system_identifier.is_none() {
                        database.system_identifier = seen.system_identifier;
                    }
                } else {
                    c.close().await;
                }
            }
            Err(e) => {
                return Err(format!(
                    "The role {role} was created but cannot log in: {e}. The server must accept password (SCRAM) logins for it from this machine (see pg_hba.conf). Fix that, then run init again with --replace."
                ));
            }
        }
    }

    let token = random_token();
    // The secret apply's lock keys are derived with (design section 17): kept when this
    // directory was set up for the same database, so that a change whose outcome is still
    // unknown is recovered under the key its apply took; otherwise a new one.
    let old: Option<Config> = std::fs::read_to_string(config_path(&options.dir)).ok().and_then(|t| serde_json::from_str(&t).ok());
    let lock_secret = old
        .filter(|old| crate::catalog::identity_difference(&old.database, &database).is_none())
        .and_then(|old| old.lock_secret)
        .unwrap_or_else(random_token);
    let settings_list: Vec<TableSettings> = entries.iter().map(|(s, _, _)| s.clone()).collect();
    let config = Config {
        version: 1,
        created_at: now_iso(),
        database: database.clone(),
        reader_url,
        writer_url,
        roles: roles.clone(),
        tables: settings_list,
        port: options.port,
        token_sha256: sha256_hex(&token),
        passphrase: passphrase_hash,
        approver_label: options.approver.clone(),
        retention_days: options.retention_days,
        limits: Some(serde_json::to_value(limits).map_err(|e| e.to_string())?),
        allow_unencrypted_remote_database: options.allow_unencrypted_remote,
        lock_secret: Some(lock_secret),
    };
    // The last two steps on the data directory: the records of another database are
    // moved aside and the new configuration saved, together (replace.rs).
    match &plan {
        Some(plan) => {
            let mut text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
            text.push('\n');
            crate::replace::finish(&options.dir, plan, &database.label, text.as_bytes())?;
        }
        None => save_config(&options.dir, &config)?,
    }
    io.out("");
    io.out(&format!("Configuration written to {} (it holds the roles' passwords; keep it private).", config_path(&options.dir).display()));
    if let Some(plan) = &plan {
        io.out(&plan.message());
    }

    // 9. The MCP client configuration, kept out of git.
    let mcp_url = format!("http://localhost:{}/mcp", options.port);
    if options.client.as_deref() == Some("claude") {
        let path = options.cwd.join(options.client_config.as_deref().unwrap_or(".mcp.json"));
        write_client_config(&path, &mcp_url, &token)?;
        io.out(&format!("Claude Code configuration written to {} (server \"chopmark\").", path.display()));
        io.out("  It contains the agent token, which allows reading and proposing on this machine. Do not commit it.");
        io.out(&format!("  {}", ignore_in_git(&path)?));
    } else {
        io.out("");
        io.out("MCP client settings (shown once):");
        io.out(&format!("  URL:    {mcp_url}"));
        io.out(&format!("  Header: Authorization: Bearer {token}"));
    }

    // 10. What to do next, as commands that work as printed.
    next_steps(options, &entries, &sources, io);
    Ok(0)
}

/// Said when a connection string for one of Chopmark's roles would be refused, so that
/// init stops before anything is changed (design section 19, item 2). `root_cert` is
/// the root certificate the roles' strings would name.
fn role_string_refused(info: &ConnInfo, root_cert: Option<&str>, why: &str) -> String {
    if info.ssl_mode == crate::pg::SslMode::Prefer
        && info.root_cert.is_none()
        && let Some(root) = root_cert
    {
        return format!(
            "This connection string asks for sslmode=prefer, and the per-user root certificate file {root} exists. The roles' connection strings would name that file, as PostgreSQL's own client uses it, but with sslmode=prefer the server can turn encryption off, so the certificate might never be checked, and Chopmark refuses that. Use sslmode=verify-ca or verify-full to check the server against that file, or sslmode=disable. Nothing was changed."
        );
    }
    format!("The connection strings for Chopmark's roles, made from this one, would be refused: {why} Nothing was changed.")
}

/// A row trigger that runs on update, and the columns its function assigns, when
/// Chopmark can read that from the catalog (PL/pgSQL `NEW.column := ...`).
#[derive(Clone, Debug)]
pub struct TriggerSource {
    pub trigger: String,
    pub language: String,
    /// None: the function is not PL/pgSQL, so Chopmark cannot read it.
    pub sets: Option<Vec<String>>,
}

pub type TriggerSources = BTreeMap<String, Vec<TriggerSource>>;

async fn trigger_sources(admin: &mut Conn, info: &TableInfo) -> Result<Vec<TriggerSource>, String> {
    let rows = admin
        .query(
            "SELECT tg.tgname, l.lanname, p.prosrc
               FROM pg_catalog.pg_trigger tg
               JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
               JOIN pg_catalog.pg_language l ON l.oid = p.prolang
              WHERE tg.tgrelid = $1::pg_catalog.oid AND NOT tg.tgisinternal AND tg.tgconstraint = 0
                AND (tg.tgtype & 1) <> 0 AND (tg.tgtype & 16) <> 0
              ORDER BY tg.tgname",
            &[Some(&info.oid)],
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows
        .rows
        .iter()
        .map(|r| {
            let language = r[1].clone().unwrap_or_default();
            let sets = (language == "plpgsql").then(|| {
                assigned_new_columns(r[2].as_deref().unwrap_or("")).into_iter().filter(|c| info.column_index(c).is_some() && !info.is_primary_key(c)).collect()
            });
            TriggerSource { trigger: r[0].clone().unwrap_or_default(), language, sets }
        })
        .collect())
}

/// The text with comments and string literals blanked out, byte for byte, so positions stay the same.
pub fn blank_comments_and_strings(source: &str) -> String {
    let b = source.as_bytes();
    let mut out = b.to_vec();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'-' && b.get(i + 1) == Some(&b'-') {
            while i < b.len() && b[i] != b'\n' {
                out[i] = b' ';
                i += 1;
            }
        } else if b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
            while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                out[i] = b' ';
                i += 1;
            }
            for _ in 0..2 {
                if i < b.len() {
                    out[i] = b' ';
                    i += 1;
                }
            }
        } else if b[i] == b'\'' {
            out[i] = b' ';
            i += 1;
            while i < b.len() {
                if b[i] == b'\'' && b.get(i + 1) == Some(&b'\'') {
                    out[i] = b' ';
                    out[i + 1] = b' ';
                    i += 2;
                } else if b[i] == b'\'' {
                    out[i] = b' ';
                    i += 1;
                    break;
                } else {
                    out[i] = b' ';
                    i += 1;
                }
            }
        } else {
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_default()
}

/// Columns a PL/pgSQL trigger function assigns with `NEW.column := ...` (or `=`)
/// at the start of a statement. Read from the source text; a guide for the
/// printed command, never a decision Chopmark makes on its own.
pub fn assigned_new_columns(source: &str) -> Vec<String> {
    let cleaned = blank_comments_and_strings(source);
    let lower = cleaned.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80;
    let mut out: Vec<String> = Vec::new();
    let mut from = 0;
    while let Some(pos) = lower[from..].find("new") {
        let at = from + pos;
        from = at + 3;
        if (at > 0 && word(bytes[at - 1])) || bytes.get(at + 3).is_some_and(|c| word(*c)) {
            continue;
        }
        let before = lower[..at].trim_end();
        let starts = before.is_empty()
            || before.ends_with(';')
            || ["begin", "then", "else", "loop"]
                .iter()
                .any(|w| before.ends_with(w) && !before.as_bytes()[..before.len() - w.len()].last().is_some_and(|c| word(*c)));
        if !starts {
            continue;
        }
        let Some(after_dot) = cleaned[at + 3..].trim_start().strip_prefix('.') else { continue };
        let after_dot = after_dot.trim_start();
        let (name, rest) = if let Some(quoted) = after_dot.strip_prefix('"') {
            let mut name = String::new();
            let mut chars = quoted.char_indices().peekable();
            let mut end = None;
            while let Some((i, c)) = chars.next() {
                if c == '"' {
                    if chars.peek().is_some_and(|(_, n)| *n == '"') {
                        name.push('"');
                        chars.next();
                    } else {
                        end = Some(i + 1);
                        break;
                    }
                } else {
                    name.push(c);
                }
            }
            let Some(end) = end else { continue };
            (name, &quoted[end..])
        } else {
            let end = after_dot.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).unwrap_or(after_dot.len());
            if end == 0 {
                continue;
            }
            (after_dot[..end].to_lowercase(), &after_dot[end..])
        };
        let rest = rest.trim_start();
        if (rest.starts_with(":=") || (rest.starts_with('=') && !rest.starts_with("=="))) && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

fn automatic_candidates(settings: &TableSettings, info: Option<&TableInfo>, sources: &[TriggerSource]) -> Vec<String> {
    let Some(info) = info else { return Vec::new() };
    let mut out: Vec<String> = Vec::new();
    for source in sources {
        for column in source.sets.iter().flatten() {
            if !settings.automatic_columns.contains(column) && !out.contains(column) {
                out.push(column.clone());
            }
        }
    }
    // A trigger Chopmark cannot read: suggest by name only.
    if sources.iter().any(|s| s.sets.is_none()) {
        for column in info.columns.iter().map(|c| c.name.to_string()) {
            if looks_automatic(&column) && !settings.automatic_columns.contains(&column) && !out.contains(&column) {
                out.push(column);
            }
        }
    }
    out
}

fn next_steps(options: &InitOptions, entries: &[(TableSettings, Option<TableInfo>, Compatibility)], sources: &TriggerSources, io: &Io) {
    let unsupported: Vec<&(TableSettings, Option<TableInfo>, Compatibility)> = entries.iter().filter(|(_, _, c)| !c.supported).collect();
    if !unsupported.is_empty() {
        io.out("");
        io.out("Some tables are not supported: the agent can read them, but Chopmark will refuse changes to them.");
        let mut fixable = false;
        for (settings, info, compat) in &unsupported {
            let label = table_label(&settings.schema, &settings.name);
            if !compat.fixed_reasons.is_empty() {
                io.out(&format!(
                    "  {label} cannot be supported by any option of init: {}. Change the table, or leave it as it is.",
                    compat.fixed_reasons.join("; ")
                ));
                continue;
            }
            fixable = true;
            for reason in compat.reasons.iter().filter(|r| r.starts_with("the automatic column")) {
                io.out(&format!("  {label}: {reason}; the command below leaves that --automatic out"));
            }
            for trigger in &compat.unacknowledged_triggers {
                io.out(&format!(
                    "  {label}: acknowledge trigger \"{trigger}\" only if it changes nothing but the row being written: --acknowledge-trigger {label}.{trigger}"
                ));
            }
            if !compat.unseen_effect_triggers.is_empty() && !settings.accept_unseen_effects {
                io.out(&format!(
                    "  {label}: triggers {} run once per statement or as constraints; their effects are not shown in reviews. To allow changes anyway: --accept-unseen-effects {label}",
                    compat.unseen_effect_triggers.join(", ")
                ));
            }
            if !compat.unseen_effect_code.is_empty() && !settings.accept_unseen_effects {
                io.out(&format!(
                    "  {label}: code that Chopmark cannot show runs when its rows are updated ({}). Allow changes anyway only if that code changes nothing but the row being written: --accept-unseen-effects {label}",
                    compat.unseen_effect_code.iter().map(|c| format!("{} runs {}", c.origin, c.function)).collect::<Vec<_>>().join("; ")
                ));
            }
            let suggests_acknowledging = !compat.unacknowledged_triggers.is_empty()
                || (!settings.accept_unseen_effects && !(compat.unseen_effect_triggers.is_empty() && compat.unseen_effect_code.is_empty()));
            if suggests_acknowledging {
                io.out(&format!("  {label}: {}", crate::catalog::ACKNOWLEDGEMENT_COVERS));
            }
            if compat.unlogged && !settings.accept_unseen_effects {
                io.out(&format!("  {label}: {}. To allow changes anyway: --accept-unseen-effects {label}", crate::catalog::UNLOGGED_REASON));
            }
            if !compat.missing_relatives.is_empty() {
                io.out(&format!(
                    "  {label}: give Chopmark the rest of its inheritance tree too ({}); the command below adds them to --tables",
                    compat.missing_relatives.join(", ")
                ));
            }
            let table_sources = sources.get(&label).map(Vec::as_slice).unwrap_or(&[]);
            for source in table_sources {
                match &source.sets {
                    Some(columns) => {
                        for column in columns.iter().filter(|c| !settings.automatic_columns.contains(c)) {
                            io.out(&format!(
                                "  {label}: trigger \"{}\" sets \"{column}\" on update (read from its source), so the command below declares it automatic: --automatic {label}.{column}",
                                source.trigger
                            ));
                        }
                    }
                    None => io.out(&format!(
                        "  {label}: Chopmark cannot read which columns trigger \"{}\" sets (it is written in {}). If it sets a column on every update, add --automatic {label}.<column> to the command below; otherwise apply will refuse each change, because that column will not match the review.",
                        source.trigger, source.language
                    )),
                }
            }
            if table_sources.iter().any(|s| s.sets.is_none()) {
                let read: Vec<&String> = table_sources.iter().flat_map(|s| s.sets.iter().flatten()).collect();
                let by_name = info
                    .iter()
                    .flat_map(|i| i.columns.iter().map(|c| c.name.to_string()))
                    .filter(|c| looks_automatic(c) && !settings.automatic_columns.contains(c) && !read.contains(&c));
                for column in by_name {
                    io.out(&format!("  {label}: if a trigger sets \"{column}\" on every update, also add --automatic {label}.{column}"));
                }
            }
        }
        if fixable {
            io.out("To set Chopmark up again with those options, run this (it asks for the connection string and passphrase again unless CHOPMARK_DATABASE_URL and CHOPMARK_PASSPHRASE are set):");
            io.out(&format!("  {}", rerun_command(options, entries, sources)));
        }
    }
    io.out("");
    let default_dir = options.cwd.join(".chopmark");
    let serve = if options.dir == default_dir {
        format!("{} serve", shell_word(&options.program))
    } else {
        format!("{} serve --dir {}", shell_word(&options.program), shell_word(&options.dir.to_string_lossy()))
    };
    io.out(&format!("Next: {serve}"));
}

/// The init command again, with --replace and the options that make the fixable tables supported.
pub fn rerun_command(options: &InitOptions, entries: &[(TableSettings, Option<TableInfo>, Compatibility)], sources: &TriggerSources) -> String {
    let mut words: Vec<String> = vec![options.program.clone(), "init".into(), "--replace".into()];
    if let Some(d) = &options.dir_given {
        words.extend(["--dir".into(), d.clone()]);
    }
    // Every chosen table, then the rest of the inheritance trees of those that need them (design section 18, finding 3).
    let mut tables: Vec<String> = entries.iter().map(|(s, _, _)| table_label(&s.schema, &s.name)).collect();
    for (_, _, compat) in entries {
        if compat.fixed_reasons.is_empty() {
            for relative in &compat.missing_relatives {
                if !tables.contains(relative) {
                    tables.push(relative.clone());
                }
            }
        }
    }
    words.extend(["--tables".into(), tables.join(",")]);
    for (settings, info, compat) in entries {
        let label = table_label(&settings.schema, &settings.name);
        let fixing = !compat.supported && compat.fixed_reasons.is_empty();
        let mut automatic: Vec<String> = Vec::new();
        for column in &settings.automatic_columns {
            let valid = info.as_ref().is_some_and(|i| i.column_index(column).is_some() && !i.is_primary_key(column));
            if valid || !fixing {
                automatic.push(column.clone());
            }
        }
        if fixing {
            for source in sources.get(&label).map(Vec::as_slice).unwrap_or(&[]) {
                for column in source.sets.iter().flatten() {
                    if !automatic.contains(column) {
                        automatic.push(column.clone());
                    }
                }
            }
        }
        for column in automatic {
            words.extend(["--automatic".into(), format!("{label}.{column}")]);
        }
        let mut triggers = settings.acknowledged_triggers.clone();
        if fixing {
            triggers.extend(compat.unacknowledged_triggers.iter().cloned());
        }
        for trigger in triggers {
            words.extend(["--acknowledge-trigger".into(), format!("{label}.{trigger}")]);
        }
        if settings.accept_unseen_effects || (fixing && (!compat.unseen_effect_triggers.is_empty() || !compat.unseen_effect_code.is_empty() || compat.unlogged)) {
            words.extend(["--accept-unseen-effects".into(), label.clone()]);
        }
    }
    for (name, value) in &options.repeat {
        words.extend([format!("--{name}"), value.clone()]);
    }
    if options.allow_unencrypted_remote {
        words.push("--allow-unencrypted-remote-database".into());
    }
    if options.apply {
        words.push("--apply".into());
    }
    words.iter().map(|w| shell_word(w)).collect::<Vec<_>>().join(" ")
}

#[allow(clippy::too_many_arguments)]
async fn build_statements(
    admin: &mut Conn,
    roles: &Roles,
    existing_roles: &[String],
    passwords: &[(String, String)],
    database: &Ident,
    grant_connect: bool,
    grant_control: bool,
    schemas: &[Ident],
    tables: &[(&TableInfo, bool)],
) -> Result<Vec<Statement>, String> {
    let mut out = Vec::new();
    let plain = |out: &mut Vec<Statement>, sql: String| out.push(Statement { show: sql.clone(), run: sql });
    let reader = quote_own_name(&roles.reader)?;
    let writer = quote_own_name(&roles.writer)?;
    let attributes = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS";
    for (role, password) in passwords {
        // An existing role was checked to have none of the elevated attributes; Postgres 16 lets only a
        // superuser restate them, so ALTER sets just the login, inheritance and password.
        let exists = existing_roles.contains(role);
        let (verb, role_attributes) = if exists { ("ALTER", "LOGIN NOINHERIT") } else { ("CREATE", attributes) };
        // The server gets only a SCRAM-SHA-256 verifier (4096 iterations, 16-byte salt), never the password.
        let verifier = postgres_protocol::password::scram_sha_256(password.as_bytes());
        let literal = quote_literal(&verifier, admin.standard_conforming_strings())?;
        let name = quote_own_name(role)?;
        out.push(Statement {
            show: format!(
                "{verb} ROLE {name} WITH {role_attributes} PASSWORD '(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)'"
            ),
            run: format!("{verb} ROLE {name} WITH {role_attributes} PASSWORD {literal}"),
        });
        if exists {
            let granted = admin
                .query(
                    "SELECT DISTINCT n.nspname, c.relname
                       FROM pg_catalog.pg_class c
                       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
                      WHERE a.grantee = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = $1)
                        AND NOT (n.nspname = 'chopmark' AND c.relname IN ('applied', 'installation'))
                      ORDER BY 1, 2",
                    &[Some(role)],
                )
                .await
                .map_err(|e| e.to_string())?;
            for g in &granted.rows {
                let (schema, table) = (Ident::from_catalog(g[0].clone().unwrap_or_default()), Ident::from_catalog(g[1].clone().unwrap_or_default()));
                plain(&mut out, format!("REVOKE ALL ON TABLE {} FROM {name}", qualified(&schema, &table)));
            }
        }
    }
    if grant_connect {
        plain(&mut out, format!("GRANT CONNECT ON DATABASE {} TO {reader}, {writer}", quote_ident(database)));
    }
    if grant_control {
        // pg_control_system() is not granted to everyone here; the writer reads the system identifier with it.
        plain(&mut out, format!("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO {writer}"));
    }
    for schema in schemas {
        plain(&mut out, format!("GRANT USAGE ON SCHEMA {} TO {reader}, {writer}", quote_ident(schema)));
    }
    for (info, writable) in tables {
        let table = qualified(&info.schema, &info.name);
        plain(&mut out, format!("GRANT SELECT ON TABLE {table} TO {reader}"));
        if *writable {
            plain(&mut out, format!("GRANT SELECT, UPDATE ON TABLE {table} TO {writer}"));
        }
    }
    plain(&mut out, "CREATE SCHEMA IF NOT EXISTS chopmark".into());
    plain(&mut out, "REVOKE ALL ON SCHEMA chopmark FROM PUBLIC".into());
    plain(
        &mut out,
        "CREATE TABLE IF NOT EXISTS chopmark.applied (\n     change_id  pg_catalog.text PRIMARY KEY,\n     digest     pg_catalog.text NOT NULL,\n     applied_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),\n     approver   pg_catalog.text NOT NULL,\n     xact_id    pg_catalog.xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id()\n   )".into(),
    );
    plain(&mut out, "COMMENT ON TABLE chopmark.applied IS 'One row per change Chopmark applied, written in the same transaction as the change.'".into());
    plain(
        &mut out,
        "CREATE TABLE IF NOT EXISTS chopmark.installation (\n     only_row   pg_catalog.bool PRIMARY KEY DEFAULT true CHECK (only_row),\n     id         pg_catalog.text NOT NULL,\n     created_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now()\n   )".into(),
    );
    plain(&mut out, "INSERT INTO chopmark.installation (id) VALUES (pg_catalog.gen_random_uuid()::pg_catalog.text) ON CONFLICT (only_row) DO NOTHING".into());
    plain(
        &mut out,
        "COMMENT ON TABLE chopmark.installation IS 'A random id for this database, so that Chopmark never applies a change reviewed on another database.'"
            .into(),
    );
    plain(&mut out, "REVOKE ALL ON TABLE chopmark.installation FROM PUBLIC".into());
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.installation FROM {reader}"));
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.installation FROM {writer}"));
    plain(&mut out, format!("GRANT SELECT ON TABLE chopmark.installation TO {writer}"));
    plain(&mut out, "REVOKE ALL ON TABLE chopmark.applied FROM PUBLIC".into());
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.applied FROM {reader}"));
    plain(&mut out, format!("REVOKE ALL ON SCHEMA chopmark FROM {reader}"));
    plain(&mut out, format!("GRANT USAGE ON SCHEMA chopmark TO {writer}"));
    plain(&mut out, format!("REVOKE ALL ON TABLE chopmark.applied FROM {writer}"));
    plain(&mut out, format!("GRANT INSERT, SELECT ON TABLE chopmark.applied TO {writer}"));
    Ok(out)
}

/// Writes the Claude Code entry, keeping other servers in an existing file.
fn write_client_config(path: &Path, mcp_url: &str, token: &str) -> Result<(), String> {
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
    let written = if path.exists() { write_atomic(path, text.as_bytes()) } else { write_new_private(path, text.as_bytes()) };
    written.map_err(|e| format!("Could not write {}: {e}", path.display()))
}

/// Adds the client file to the .gitignore beside it (creating it if absent), so the token is not committed.
pub fn ignore_in_git(path: &Path) -> Result<String, String> {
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
        return Ok(format!("{} already lists {name}, so git will not pick it up.", ignore.display()));
    }
    let mut text = existing.clone().unwrap_or_default();
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str("# The agent token for Chopmark (written by chopmark init)\n");
    text.push_str(&entry);
    text.push('\n');
    std::fs::write(&ignore, text).map_err(|e| format!("Could not write {}: {e}", ignore.display()))?;
    Ok(if existing.is_some() {
        format!("Added {entry} to {}, so git will not pick it up.", ignore.display())
    } else {
        format!("Created {} with {entry}, so git will not pick it up.", ignore.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggests_common_automatic_column_names_only() {
        for name in ["updated_at", "Modified", "changed_on", "last_updated", "last_modified_at", "version", "row_version", "updated_time"] {
            assert!(looks_automatic(name), "{name}");
        }
        for name in ["created_at", "updates", "versions", "plan", "last_seen"] {
            assert!(!looks_automatic(name), "{name}");
        }
    }

    #[test]
    fn the_rerun_command_adds_what_options_can_fix_and_keeps_the_rest() {
        use crate::catalog::{ColumnInfo, TriggerInfo, TypeSupport};
        let column = |name: &str| ColumnInfo {
            name: Ident::from_catalog(name.into()),
            type_oid: "25".into(),
            type_name: "text".into(),
            not_null: false,
            generated: false,
            support: TypeSupport { supported: true, reason: None },
        };
        let info = TableInfo {
            schema: Ident::from_catalog("public".into()),
            name: Ident::from_catalog("audited".into()),
            oid: "1".into(),
            relkind: "r".into(),
            is_partition: false,
            persistence: "p".into(),
            row_security: false,
            force_row_security: false,
            rules: vec![],
            columns: vec![column("id"), column("v"), column("updated_at")],
            primary_key: vec![Ident::from_catalog("id".into())],
            triggers: vec![TriggerInfo {
                name: "touch".into(),
                row_level: true,
                constraint: false,
                on_update: true,
                enabled: "O".into(),
                definition: String::new(),
                function_digest: String::new(),
                function: String::new(),
            }],
            referenced_by: vec![],
            foreign_keys: vec![],
            code: vec![],
            extension_code: vec![],
            relatives: vec![],
            code_search_stopped: vec![],
        };
        let settings = TableSettings {
            schema: "public".into(),
            name: "audited".into(),
            automatic_columns: vec!["nope".into(), "updated_at".into()],
            acknowledged_triggers: vec![],
            accept_unseen_effects: false,
        };
        let compat = compatibility(Some(&info), &settings, &[("public".to_string(), "audited".to_string())]);
        assert!(!compat.supported && compat.fixed_reasons.is_empty());
        let options = InitOptions {
            dir: PathBuf::from("/work/my project/.chopmark"),
            dir_given: Some("/work/my project/.chopmark".into()),
            cwd: PathBuf::from("/work"),
            database_url: None,
            passphrase: None,
            tables: None,
            automatic: vec![],
            acknowledge_triggers: vec![],
            accept_unseen_effects: vec![],
            role_prefix: "app".into(),
            port: 7420,
            approver: "me".into(),
            retention_days: 30,
            client: None,
            client_config: None,
            apply: false,
            replace: false,
            allow_unencrypted_remote: false,
            program: "/opt/tools/chopmark".into(),
            repeat: vec![("role-prefix".into(), "app".into()), ("approver".into(), "Ada L.".into())],
        };
        let none = TriggerSources::new();
        assert_eq!(
            rerun_command(&options, &[(settings.clone(), Some(info.clone()), compat.clone())], &none),
            "/opt/tools/chopmark init --replace --dir '/work/my project/.chopmark' --tables public.audited --automatic public.audited.updated_at --acknowledge-trigger public.audited.touch --role-prefix app --approver 'Ada L.'"
        );
        // A column the trigger's source assigns is declared automatic too (design section 15.3).
        let mut settings = settings;
        settings.automatic_columns.clear();
        let compat = compatibility(Some(&info), &settings, &[("public".to_string(), "audited".to_string())]);
        let read = TriggerSources::from([(
            "public.audited".to_string(),
            vec![TriggerSource { trigger: "touch".into(), language: "plpgsql".into(), sets: Some(vec!["updated_at".into()]) }],
        )]);
        assert_eq!(
            rerun_command(&options, &[(settings, Some(info), compat)], &read),
            "/opt/tools/chopmark init --replace --dir '/work/my project/.chopmark' --tables public.audited --automatic public.audited.updated_at --acknowledge-trigger public.audited.touch --role-prefix app --approver 'Ada L.'"
        );
    }

    #[test]
    fn reads_the_columns_a_plpgsql_trigger_assigns() {
        let source = r#"
DECLARE x int;
BEGIN
  -- NEW.commented := 1;
  NEW.updated_at := clock_timestamp();
  IF NEW.v = OLD.v THEN NEW."Version" = OLD."Version" + 1; END IF;
  x := 'NEW.in_a_string := 1';
  new . touched_on:=current_date;
  RETURN NEW;
END"#;
        assert_eq!(assigned_new_columns(source), vec!["updated_at", "Version", "touched_on"]);
        assert_eq!(assigned_new_columns("BEGIN RETURN NEW; END"), Vec::<String>::new());
        assert_eq!(assigned_new_columns("BEGIN NEW.v := upper(NEW.v); RETURN NEW; END"), vec!["v"]);
    }

    #[test]
    fn adds_the_client_file_to_gitignore_once() {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(".mcp.json");
        assert!(ignore_in_git(&file).unwrap().starts_with("Created"));
        assert!(ignore_in_git(&file).unwrap().contains("already lists"));
        std::fs::write(dir.join(".gitignore"), "node_modules/").unwrap();
        assert!(ignore_in_git(&file).unwrap().starts_with("Added"));
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "node_modules/\n# The agent token for Chopmark (written by chopmark init)\n/.mcp.json\n"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
