// The words of the docs for round P3 of 0.4.0 (P3-rulings-postgres-13-15.md, Addendum 3, rulings C1
// to C10; Addendum 4, D1 and D2). They read files only, and each case names the ruling whose
// sentence it keeps true.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The CHANGELOG's section for this build's release (from its heading, `## Unreleased` or
/// `## <version> (<date>)`, to the next "## "), found as p2_docs_tests finds it.
fn this_release() -> String {
    let log = read("CHANGELOG.md");
    let start = crate::p2_docs_tests::this_release_start(&log);
    let rest = &log[start + 3..];
    rest[..rest.find("\n## ").unwrap_or(rest.len())].to_string()
}

/// The bullet of NOTES that starts with `start`.
fn notes_bullet(start: &str) -> String {
    let notes = read("docs/NOTES.md");
    notes.lines().find(|l| l.starts_with(&format!("- {start}"))).unwrap_or_else(|| panic!("NOTES has no bullet starting {start:?}")).to_string()
}

/// NOTES' section "What this stops and what it does not", from its heading to the next heading of
/// its level. Ruling R16 of the owner's decisions (21 December 2026): the README's long list of that
/// name moved there word for word, and the pins that read it in the README read it here.
fn notes_limits() -> String {
    let notes = read("docs/NOTES.md");
    let heading = "\n## What this stops and what it does not\n";
    let start = notes.find(heading).unwrap_or_else(|| panic!("NOTES has no heading {:?}", heading.trim())) + 1;
    let rest = &notes[start..];
    let end = rest[3..].find("\n## ").map(|i| i + 3).unwrap_or(rest.len());
    rest[..end].to_string()
}

#[test]
fn c9_notes_says_where_no_schema_is_reported_the_roles_can_create_nothing_lasting_in_a_schema_they_did_not_make() {
    let notes = read("docs/NOTES.md");
    assert!(notes.contains("Where no schema is reported, the roles can create no lasting object in a schema they did not make."));
    assert!(!notes.contains("the roles can create no lasting object in a schema;"), "the sentence of before, true only without CREATE on the database for everyone");
}

#[test]
fn c9_notes_says_postgres_16_makes_the_operator_a_member_only_when_it_is_not_a_superuser() {
    let notes = read("docs/NOTES.md");
    assert!(notes.contains("from Postgres 16 on, Postgres makes it one when it creates a role, but only when the role that runs init is not a superuser"));
    assert!(!notes.contains("Postgres makes it one when it creates a role, and before 16 nothing does"));
}

#[test]
fn c1_notes_says_what_the_grant_lets_the_roles_do_and_when_chopmark_sees_an_object() {
    let bullet = notes_bullet("Where everyone (PUBLIC) may create objects in a schema");
    for words in [
        "A role whose search path holds that schema, a superuser included, then runs it with its own rights.",
        "Chopmark sees an object its roles own only at its next check, and the check runs when Chopmark is used",
        "A check on a timer is planned for 0.4.1.",
        "under a heading of their own (\"Schemas anyone may create in\")",
    ] {
        assert!(bullet.contains(words), "{words:?} is not in: {bullet}");
    }
}

#[test]
fn c7_the_docs_say_who_can_run_the_statement_and_no_longer_that_the_owner_always_can() {
    let bullet = notes_bullet("Where everyone (PUBLIC) may create objects in a schema");
    assert!(bullet.contains("A REVOKE takes back only the grants of the role it runs as, and a superuser's acts as the owner."), "{bullet}");
    assert!(bullet.contains("where another role gave it, the report names that role, and that role must run it"), "{bullet}");
    for doc in ["docs/NOTES.md", "README.md", "CHANGELOG.md", "docs/INTERFACE.md"] {
        assert!(!read(doc).contains("for the schema's owner to run"), "{doc}");
        assert!(!read(doc).contains("the schema's owner can take that from everyone with the statement given for it"), "{doc}");
    }
    let interface = read("docs/INTERFACE.md");
    assert!(interface.contains("so <role> must run:` (with more than one such role"));
    assert!(interface.contains("no superuser is offered there, since a superuser's REVOKE would remove nothing"));
}

#[test]
fn c4_notes_gives_the_query_that_includes_members_and_says_what_holds_from_16_on() {
    let bullet = notes_bullet("On Postgres 14 and 15, any role with CREATEROLE");
    for words in [
        "pg_catalog.pg_has_role(r.oid, c.oid, 'MEMBER')",
        "On 14 and 15 init lists these roles",
        "so every role that can become the role that ran init can change them too",
        "a membership granted and taken away between two checks is not seen",
        "A changed password shows as a failed login",
        "serve writes a line to its log, `chopmark: the server refused a login as <role>: <the server's words>`",
        "`CONNECTION LIMIT -1 VALID UNTIL 'infinity'`",
    ] {
        assert!(bullet.contains(words), "{words:?} is not in: {bullet}");
    }
    let notes = read("docs/NOTES.md");
    assert!(!notes.contains("WHERE rolcreaterole OR rolsuper ORDER BY 1"), "the query that misses members");
    assert!(!notes.contains("a new password is not seen"));
    assert!(!notes.contains("Postgres 16 and later do not have this"));
    // Ruling R16: the README's limits moved to NOTES; neither says it.
    assert!(!notes.contains("16 and later do not have this"));
    assert!(!read("README.md").contains("16 and later do not have this"));
}

#[test]
fn c2_the_docs_say_the_version_is_never_guessed() {
    let notes = read("docs/NOTES.md");
    assert!(notes.contains("- Chopmark never guesses the server's version."));
    assert!(notes.contains("Every later session of serve must name the version serve found at start, or its call is refused."));
    let interface = read("docs/INTERFACE.md");
    for words in [
        "`chopmark: Chopmark could not read the server's version.`",
        "`chopmark: The server named Postgres <version> at login, but its server_version_num is <number> (Postgres <major>).`",
        "but serve found Postgres <major> when it started. Chopmark does not guess which checks a server needs, so it refused this session",
    ] {
        assert!(interface.contains(words), "{words:?} is not in INTERFACE");
    }
    // The words the product says, as the docs quote them.
    assert!(interface.contains(crate::pg::VERSION_UNREAD));
    assert!(interface.contains(crate::pg::VERSION_HINT));
    // Ruling R16 of the owner's decisions: the list of limits moved from the README to NOTES.
    assert!(notes_limits().contains("Chopmark never guesses the server's version"), "NOTES' \"What this stops and what it does not\" does not say it");
}

#[test]
fn c9_the_changelog_says_when_an_old_server_is_refused_and_no_longer_that_nothing_changes_on_16() {
    let log = this_release();
    assert!(log.contains("The refusal of an old server comes before any catalog read when the server gives its version at login, and before any write in every case."));
    assert!(!log.contains("refuses a server older than 14 before it reads any catalog"));
    assert!(!log.contains("Nothing changes on Postgres 16 and later"));
    assert!(read("docs/NOTES.md").contains("On Postgres the refusal of a server older than 14 comes before any catalog is read when the server gives its version at login, and before any write in every case."));
}

#[test]
fn c9_interface_says_only_the_statement_uses_unicode_escapes() {
    let interface = read("docs/INTERFACE.md");
    assert!(interface.contains("Only the statement uses `U&\"...\"`"));
    assert!(interface.contains("each control character and each character that does not show (a zero-width space, a tag character, ...) as its token, `<U+XXXX>` (ruling C8 of round P3)"));
    assert!(!interface.contains("a schema's name, there and in its statement, is written as Postgres's `quote_ident` writes it"));
    assert!(interface.contains("`The agent's read can call these functions.` is said only when a group of functions is printed"));
}

#[test]
fn c3_interface_shows_the_statements_init_runs_on_a_role_that_exists_and_the_settings_check() {
    let interface = read("docs/INTERFACE.md");
    let init = read("src/engine/postgres/init.rs");
    // The ALTER ROLE as the product builds it, and as the interface shows it.
    assert!(init.contains("(\"ALTER\", \"LOGIN NOINHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity'\")"));
    assert!(interface.contains("ALTER ROLE \"<role>\" WITH LOGIN NOINHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD '<SCRAM verifier>';"));
    assert!(init.contains("format!(\"ALTER ROLE {name} RESET ALL\")") && interface.contains("ALTER ROLE \"<role>\" RESET ALL;"));
    assert!(init.contains("format!(\"ALTER ROLE {name} IN DATABASE {} RESET ALL\"") && interface.contains("ALTER ROLE \"<role>\" IN DATABASE \"<db>\" RESET ALL;"));
    assert!(interface.contains("`pg_db_role_setting` for every setting of either role, for every database (`setdatabase` 0) or this one"));
    assert!(interface.contains("a setting changes how the role's sessions run, and Chopmark's roles must have none"));
    let log = this_release();
    assert!(log.contains("restates `CONNECTION LIMIT -1 VALID UNTIL 'infinity'`"));
}

#[test]
fn c5_c6_c10_interface_says_the_refusals_and_the_note_as_init_prints_them() {
    let interface = read("docs/INTERFACE.md");
    for words in [
        "`Drop the role <role>, or run init again with another --role-prefix.`",
        "`The schema \"chopmark\" exists, owned by <owner>, and <user> may not use it (it has no USAGE on it), so init cannot look into it or set it up.`",
        "`! <operator> is a member of <role>[ and <role>]. On Postgres <major> a member can act as the role (SET ROLE), and so can every role that can become <operator>.",
        "`REVOKE \"<role>\" FROM \"<operator>\";`",
        "On Postgres <major>, these other roles can change <reader> and <writer> too: set their passwords, give them settings, or make another role a member of them.",
    ] {
        assert!(interface.contains(words), "{words:?} is not in INTERFACE");
    }
}

// Rulings F1 to F7 of round P3 (Addendum 6), with G1 to G5 (Addendums 7 and 8).

#[test]
fn f2_the_docs_list_every_member_of_the_role_that_ran_init_on_16_and_later() {
    let bullet = notes_bullet("On Postgres 14 and 15, any role with CREATEROLE");
    for words in [
        "`SELECT r.rolname FROM pg_catalog.pg_roles r WHERE pg_catalog.pg_has_role(r.oid, '<the role that ran init>', 'MEMBER') ORDER BY 1;`",
        "a member that holds CREATEROLE itself, whatever the options of its membership, can set their passwords and give them settings",
        "a member that inherits the rights of the role that ran init can make itself or another role a member of them",
        "superusers included",
    ] {
        assert!(bullet.contains(words), "{words:?} is not in: {bullet}");
    }
    assert!(!bullet.contains("'<the role that ran init>', 'SET')"), "the query that misses members without SET");
    // Ruling R16 of the owner's decisions: the list of limits moved from the README to NOTES.
    assert!(
        notes_limits().contains("On 16 and later, every role that is a member of the role that ran init, in any way, can do some or all of this"),
        "NOTES' \"What this stops and what it does not\" does not say it"
    );
    for doc in ["README.md", "docs/NOTES.md"] {
        assert!(!read(doc).contains("On 16 and later, every role that can become the role that ran init can do the same."), "{doc}");
    }
}

#[test]
fn f7_notes_names_exactly_the_settings_chopmark_fixes_and_claims_nothing_more() {
    let bullet = notes_bullet("Every connection, read included, fixes these fifteen settings");
    assert_eq!(crate::pg::SESSION_SETTINGS.len(), 15);
    for setting in &crate::pg::SESSION_SETTINGS {
        assert!(bullet.contains(&format!("`{}`", setting.name)), "{} is not named in: {bullet}", setting.name);
    }
    assert!(bullet.contains("Chopmark does not look for those settings and does not report them."), "{bullet}");
    assert!(!read("docs/NOTES.md").contains("fixes the settings that change how values are written or read as text (time zone"));
}

#[test]
fn f7_notes_says_a_setting_between_two_checks_still_applies_and_what_a_refused_init_writes() {
    let bullet = notes_bullet("On Postgres 14 and 15, any role with CREATEROLE");
    assert!(bullet.contains("Nor is a setting given to either role and taken away between two checks, and it still applies to every session of that role opened in between"), "{bullet}");
    let notes = read("docs/NOTES.md");
    assert!(!notes.contains("the data directory is left exactly as it was"));
    assert!(notes.contains("the data directory is left as it was, but for `serve.lock`: init takes the same lock on the directory that serve takes, and that writes init's process id into the file"));
    // Design section 32: into a plain file of its own, never through a link.
    assert!(notes.contains("init writes it only into a plain file of its own, never through a link (below), so no file elsewhere is touched"));
    assert!(notes.contains("they refuse a `serve.lock` that is a link, a file with a second hard link, a folder, a named pipe, or a file of another user"));
    // As the code does it: init takes serve's lock, which writes the process id.
    let init = read("src/engine/postgres/init.rs");
    let serve = read("src/serve.rs");
    assert!(init.contains("crate::serve::lock_data_dir(&options.dir)") && serve.contains("writeln!(file, \"{}\", std::process::id())"));
    assert!(serve.contains("let mut file = open_lock_file(&path)?;") && serve.contains("custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)") && serve.contains("found.nlink() > 1"));
    let interface = read("docs/INTERFACE.md");
    assert!(interface.contains("Nothing in the data directory is changed before step 11, but for `serve.lock`"));
    assert!(interface.contains("a `serve.lock` that is not a plain file of its own is refused before anything is written, below"));
}

#[test]
fn f7_interface_states_the_order_at_serve_start_and_what_later_sessions_compare() {
    let interface = read("docs/INTERFACE.md");
    for words in [
        "The order at serve start is: the reader's login and its reads of the chosen tables, from the catalogs",
        "Then the version each role's login named and `server_version_num` must name the same major version, before the marker tables and what the roles can reach are asked",
        "its login version is compared, and `server_version_num` is not read again",
    ] {
        assert!(interface.contains(words), "{words:?} is not in INTERFACE");
    }
    assert!(!interface.contains("must name the same major version, before anything that differs between versions is asked"));
}

#[test]
fn f1_the_docs_quote_what_serve_s_log_and_the_review_page_say_when_the_version_changes() {
    let note = crate::pg::version_changed_note(Some("14.12"), 15);
    assert!(note.ends_with(crate::pg::VERSION_RESTART));
    for doc in ["docs/INTERFACE.md", "docs/NOTES.md"] {
        let text = read(doc);
        assert!(
            text.contains("`chopmark: The server named Postgres <version> at login, but serve found Postgres <major> when it started, so serve refuses each session whose login does not name Postgres <major>. Stop serve and start it again: it reads the server's version again when it starts. If serve then does not start, something between Chopmark and the server, such as a pooler or proxy, may hide or change the server's version.`"),
            "{doc}"
        );
        assert!(text.contains(crate::pg::VERSION_RESTART), "{doc}");
    }
    let interface = read("docs/INTERFACE.md");
    assert!(interface.contains("the sidebar's label is `Restart serve`"));
    // Ruling K1 of round P3: each such session, not every session; the bars say until serve is
    // started again; the Database page's round trip in that state, and its reload. Ruling R16 of the
    // owner's decisions: the list of limits moved from the README to NOTES.
    assert!(
        notes_limits().contains("serve refuses each session whose login does not name the version it found at start, and its log and the review page say to stop serve and start it again. If serve then does not start, something between Chopmark and the server, such as a pooler or proxy, may hide or change the server's version."),
        "NOTES' \"What this stops and what it does not\" does not say it"
    );
    for doc in ["docs/INTERFACE.md", "docs/NOTES.md", "README.md", "CHANGELOG.md"] {
        assert!(!read(doc).contains("refuses every session"), "{doc}");
    }
    // Ruling U1 of the page states: the bar, the decision bar and the script say it in short; the
    // Database page holds serve's words once.
    let bar = format!("its bar says `<database>: {}`", crate::app::REFUSED_BAR);
    let decide = format!("the decision bar says `<database>: {}` in bold and `{}`", crate::detail::REFUSED_LEAD, crate::detail::REFUSED_DECIDE);
    let another = format!("followed by `{}`", crate::setup::REFUSED_ANOTHER);
    for words in [
        bar.as_str(),
        decide.as_str(),
        another.as_str(),
        "`Sessions refused, checked <hh:mm>`",
        "`Reload this page after serve is started again.`",
    ] {
        assert!(interface.contains(words), "{words:?} is not in INTERFACE");
    }
    assert!(!interface.contains("<those words> You can read"), "the bars no longer repeat serve's words");
    // Rulings U1 and V1: the script's notice is its own short sentence, said once. Ruling R2 of the
    // owner's decisions (21 December 2026): Reject works meanwhile and approving waits, and the
    // script says so (it said that deciding waits).
    assert!(interface.contains("the script says once, in its own words, `<database>: the server's version changed. You can read and reject; approving waits until serve is started again.`; the bar is not a live region of its own"));
    assert!(!interface.contains("Deciding waits until serve is started again."), "R2: a rejection does not wait");
    assert!(interface.contains("the script says `Serve accepts sessions again.`; after a database that did not answer, it says `The database is reachable again.`"));
    assert!(!interface.contains("the script's words for this state are not changed yet"));
}

#[test]
fn f6_the_docs_describe_a_planted_function_as_it_truly_runs() {
    let bullet = notes_bullet("Where everyone (PUBLIC) may create objects in a schema");
    assert!(bullet.contains("create a function there that a call resolves to before the built-in one of the same name, because its argument types fit the call better"), "{bullet}");
    assert!(bullet.contains("one with the built-in's own argument types is never reached, as `pg_catalog` is searched first"), "{bullet}");
    // Ruling K4 of round P3: the product's paragraph says the server picks the planted function, and
    // who can remove the CREATE right that everyone has.
    let note = crate::privileges::create_note("<reader>", "<writer>");
    assert!(note.contains("a function there that the server picks instead of the built-in one of the same name") && note.contains("who can remove the CREATE right that everyone has"), "{note}");
    for doc in ["docs/NOTES.md", "docs/INTERFACE.md", "README.md", "CHANGELOG.md"] {
        let flat = read(doc).split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(!flat.contains("create a function there with the name of a built-in one"), "{doc}");
    }
    // The product's paragraph, as INTERFACE shows it.
    let interface = read("docs/INTERFACE.md").split_whitespace().collect::<Vec<_>>().join(" ");
    let note = crate::privileges::create_note("<reader>", "<writer>");
    assert!(interface.contains(&note), "INTERFACE does not show: {note}");
}

#[test]
fn f3_f6_g1_interface_says_the_new_refusals_as_the_product_says_them() {
    let interface = read("docs/INTERFACE.md");
    let (said, list, remove) = crate::privileges::cancelled_check("x_role", "x_db");
    let placed = |text: &str| text.replace("x_role", "<role>").replace("x_db", "<db>");
    assert!(interface.contains(&placed(&said)), "{said}");
    assert!(interface.contains(&placed(&list)), "{list}");
    assert!(interface.contains(&format!("`{}` and `{}`", placed(&remove[0]), placed(&remove[1]))), "{remove:?}");
    // Ruling K2 of round P3.
    assert!(interface.contains(&format!("`3. {}`, `4. Start serve again.`", crate::privileges::CANCELLED_ELSEWHERE)));
    assert!(interface.contains(&format!("RESET ALL; {}` (rulings F3 and K2 of round P3)", crate::privileges::CANCELLED_ELSEWHERE)));
    assert!(interface.contains("`chopmark: Postgres cancelled one of serve's start-up checks: <the server's message> (SQLSTATE 57014). Chopmark will not start.`"));
    for words in [
        // Ruling K4 of round P3.
        "`A superuser can remove that:` instead: a superuser can always remove a setting. With statements of both kinds, `1. An administrator can remove these settings:`",
        "and then `2. A superuser can remove the others:`",
        "`An administrator can remove these settings with: <SQL> A superuser can remove the others with: <SQL>`",
        "Chopmark's list of the settings any role may change (those whose context is `user`, as on Postgres 15 to 18)",
        "`1. Remove what is listed above. A superuser can run:`",
        "The settings listed are still there: the role running init may not reset them. Nothing was changed in the database: the SQL was rolled back.",
        "`- remove the roles' own settings and limits (each setting, the connection limit, the date the password stops working): Chopmark's roles must have none`",
        // Ruling K3 of round P3.
        "`Run init connected as <owner>, who owns the schema \"chopmark\": that role must be able to log in, and needs CREATEROLE and CREATE on the database (a superuser needs neither). Or have <owner> drop the schema with the statement below, which removes everything in it, a Chopmark installation made there included, and run init again.`, then that statement on a line of its own, `DROP SCHEMA chopmark CASCADE;`",
        "`owner_unseen` and `who_can_remove_unseen`",
    ] {
        assert!(interface.contains(words), "{words:?} is not in INTERFACE");
    }
    for old in ["remove the rest", "the end of validity)", "only a superuser may reset", "only a superuser may, and", "serve's check of Chopmark's roles"] {
        assert!(!interface.contains(old), "{old:?} is still in INTERFACE");
    }
    let log = this_release();
    for words in [
        "\"To fix\" names the schema's owner and the two ways that work",
        "or have that owner drop the schema with the statement given, `DROP SCHEMA chopmark CASCADE;`",
        "That statement is said by \"An administrator\" for a setting on Chopmark's list of the settings any role may change (that of Postgres 15 to 18), and by \"A superuser\", who can always remove a setting, for any other.",
        "serve's log then says so once, with what to do (stop serve and start it again)",
        "`owner_unseen` and `who_can_remove_unseen`",
    ] {
        assert!(log.contains(words), "{words:?} is not in the CHANGELOG");
    }
    assert!(!log.contains("only a superuser may reset"));
}
