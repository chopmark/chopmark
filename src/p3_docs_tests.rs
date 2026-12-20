// The words of the docs for round P3 of 0.4.0 (P3-rulings-postgres-13-15.md, Addendum 3, rulings C1
// to C10; Addendum 4, D1 and D2). They read files only, and each case names the ruling whose
// sentence it keeps true.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The CHANGELOG's section for the coming release (from "## Unreleased" to the next "## ").
fn unreleased() -> String {
    let log = read("CHANGELOG.md");
    let start = log.find("## Unreleased").expect("CHANGELOG.md has an Unreleased section");
    let rest = &log[start + 3..];
    rest[..rest.find("\n## ").unwrap_or(rest.len())].to_string()
}

/// The bullet of NOTES that starts with `start`.
fn notes_bullet(start: &str) -> String {
    let notes = read("docs/NOTES.md");
    notes.lines().find(|l| l.starts_with(&format!("- {start}"))).unwrap_or_else(|| panic!("NOTES has no bullet starting {start:?}")).to_string()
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
    assert!(read("README.md").contains("Chopmark never guesses the server's version"));
}

#[test]
fn c9_the_changelog_says_when_an_old_server_is_refused_and_no_longer_that_nothing_changes_on_16() {
    let log = unreleased();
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
    let log = unreleased();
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
