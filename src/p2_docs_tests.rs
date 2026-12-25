// The words of the docs for the second Postgres round of 0.4.0 (P2-rulings-postgres-0.4.0.md),
// written by the test author before the build. They read files only.
//
// - P2-1: "A change that 0.3.0 accepted and 0.4.0 refuses is a change in behaviour. The CHANGELOG
//   says so with the number."
// - P2-2: rows written by 0.3.0 keep the released rule, a stated limit written in NOTES; the
//   CHANGELOG names the step for an existing installation (init --replace).
// - P2-3: "The guide docs/SEPARATE-USER.md and NOTES are brought in line: the manual step becomes a
//   check."

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The sentences of a text: a sentence ends at ".", "!" or "?" before a space and a capital letter,
/// a backtick, an asterisk or an opening bracket (as separate_user_tests.rs reads them).
fn sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let chars: Vec<(usize, char)> = line.char_indices().collect();
        let mut start = 0;
        for i in 0..chars.len() {
            let (at, c) = chars[i];
            if matches!(c, '.' | '!' | '?')
                && chars.get(i + 1).is_some_and(|(_, n)| *n == ' ')
                && chars.get(i + 2).is_some_and(|(_, n)| n.is_uppercase() || matches!(n, '`' | '*' | '(' | '['))
            {
                out.push(line[start..at + 1].to_string());
                start = chars[i + 2].0;
            }
        }
        out.push(line[start..].to_string());
    }
    out
}

/// The lines inside ``` fences, or indented by four spaces outside a list.
fn code_lines(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        } else if fenced || (line.starts_with("    ") && !line.trim_start().starts_with("- ")) {
            out.push(line.trim().to_string());
        }
    }
    out
}

/// The CHANGELOG's headings of level 2 ("## "), each with the byte at which its line starts.
fn changelog_headings(log: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut at = 0;
    for line in log.split_inclusive('\n') {
        if line.starts_with("## ") {
            out.push((at, line.trim_end()));
        }
        at += line.len();
    }
    out
}

/// The CHANGELOG's headings of this build's release: `## Unreleased` where the file has one (the
/// release is still being written), else those that name the version in Cargo.toml, as
/// `## 0.4.0 (22 December 2026)` names 0.4.0. A CHANGELOG in order has exactly one.
fn this_release_headings(log: &str) -> Vec<(usize, &str)> {
    let all = changelog_headings(log);
    let unreleased: Vec<(usize, &str)> = all.iter().copied().filter(|(_, h)| *h == "## Unreleased").collect();
    if !unreleased.is_empty() {
        return unreleased;
    }
    let named = format!("## {}", env!("CARGO_PKG_VERSION"));
    let dated = format!("{named} ");
    all.into_iter().filter(|(_, h)| *h == named || h.starts_with(&dated)).collect()
}

/// The byte at which the heading of this build's release starts in the CHANGELOG (r8_docs_tests
/// reads the section from here too).
pub(crate) fn this_release_start(log: &str) -> usize {
    match this_release_headings(log).first() {
        Some((at, _)) => *at,
        None => panic!(
            "CHANGELOG.md has no section for this build's release: no heading \"## Unreleased\", and none that starts \"## {}\"",
            env!("CARGO_PKG_VERSION")
        ),
    }
}

/// The byte at which the heading of release 0.4.0 starts in the CHANGELOG. The rulings these files
/// pin are rulings of 0.4.0, so their words stay in that section, whatever release this build is.
pub(crate) fn release_040_start(log: &str) -> usize {
    let mine: Vec<usize> = changelog_headings(log).into_iter().filter(|(_, h)| h.starts_with("## 0.4.0 ")).map(|(at, _)| at).collect();
    assert_eq!(mine.len(), 1, "CHANGELOG.md must have exactly one heading that starts \"## 0.4.0 \"");
    mine[0]
}

/// The CHANGELOG's section for release 0.4.0 (from its heading to the next "## ").
fn release_040() -> String {
    let log = read("CHANGELOG.md");
    let start = release_040_start(&log);
    let rest = &log[start + 3..];
    rest[..rest.find("\n## ").unwrap_or(rest.len())].to_string()
}

#[test]
fn the_changelog_has_exactly_one_section_for_this_build_s_release_and_it_is_the_first() {
    let log = read("CHANGELOG.md");
    let mine = this_release_headings(&log);
    assert_eq!(
        mine.len(),
        1,
        "CHANGELOG.md must have exactly one section for this build's release (\"## Unreleased\", else one that starts \"## {}\"): {mine:?}",
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(changelog_headings(&log).first(), mine.first(), "the section for this build's release must be the first \"## \" section of CHANGELOG.md");
}

fn any_sentence(text: &str, all: &[&str]) -> bool {
    sentences(text).iter().any(|s| all.iter().all(|w| s.contains(w)))
}

/// Release 0.4.0's section without its MySQL part ("### MySQL, ..." to the next "### "):
/// what it says of MySQL is not said of Postgres.
fn release_040_outside_mysql() -> String {
    let u = release_040();
    match u.find("\n### MySQL") {
        Some(at) => {
            let rest = &u[at + 1..];
            let end = rest[4..].find("\n### ").map(|e| e + 4 + 1).unwrap_or(rest.len());
            format!("{}{}", &u[..at + 1], &rest[end..])
        }
        None => u,
    }
}

#[test]
fn p2_1_the_changelog_says_postgres_now_refuses_a_change_of_more_than_20000_values() {
    let u = release_040_outside_mysql();
    assert!(
        sentences(&u).iter().any(|s| s.contains("20,000") && (s.contains("Postgres") || s.contains("PostgreSQL")) && s.contains("0.3.0")),
        "CHANGELOG.md, 0.4.0 (outside the MySQL part): no sentence says that on Postgres a change of more than 20,000 values, which 0.3.0 accepted, is now refused"
    );
}

#[test]
fn p2_2_notes_states_the_released_rule_for_attempts_made_without_the_seal() {
    let notes = read("docs/NOTES.md");
    assert!(
        sentences(&notes).iter().any(|s| s.contains("0.3.0") && s.contains("seal") && s.contains("digest") && (s.contains("Postgres") || s.contains("PostgreSQL"))),
        "docs/NOTES.md: no sentence states the limit: on Postgres a change whose attempt was made without the seal (by 0.3.0, or before init --replace) is still judged by its marker row's digest alone"
    );
}

#[test]
fn p2_2_the_changelog_names_the_seal_and_the_step_for_an_existing_installation() {
    let u = release_040_outside_mysql();
    assert!(
        any_sentence(&u, &["seal", "chopmark.applied"]) && sentences(&u).iter().any(|s| s.contains("seal") && s.contains("init --replace") && (s.contains("Postgres") || s.contains("PostgreSQL"))),
        "CHANGELOG.md, 0.4.0: no sentence says that the marker row on Postgres is sealed and that an existing installation gets the column with init --replace"
    );
}

#[test]
fn p2_3_the_guide_checks_that_no_session_is_left_instead_of_asking_the_person_to_end_them() {
    let guide = read("docs/SEPARATE-USER.md");
    let said = sentences(&guide);
    assert!(
        !said.iter().any(|s| s.contains("new passwords do not end sessions")),
        "docs/SEPARATE-USER.md still says that new passwords do not end the sessions already open on Postgres; init --replace now ends them"
    );
    assert!(
        said.iter().any(|s| (s.contains("Postgres") || s.contains("PostgreSQL")) && s.contains("--replace") && s.contains("session") && s.contains("end")),
        "docs/SEPARATE-USER.md does not say that init --replace on Postgres ends the roles' open sessions"
    );
    assert!(
        code_lines(&guide).iter().any(|l| l.contains("pg_stat_activity") && l.contains("usename") && l.to_lowercase().contains("count(")),
        "docs/SEPARATE-USER.md does not give the check that no session of the roles is left (a count from pg_stat_activity by usename)"
    );
}

#[test]
fn p2_3_notes_says_init_replace_ends_the_roles_sessions_on_postgres() {
    let notes = read("docs/NOTES.md");
    assert!(
        sentences(&notes).iter().any(|s| s.contains("init --replace") && s.contains("session") && (s.contains("Postgres") || s.contains("PostgreSQL")) && s.contains("end")),
        "docs/NOTES.md does not say that init --replace on Postgres ends the two roles' open sessions"
    );
}

// ---- Addendum 1 (A1, A4, A5) ----------------------------------------------------------------------

/// The CHANGELOG's section "### Upgrading from 0.3.0" under release 0.4.0.
fn upgrading_from_030() -> String {
    let u = release_040();
    let start = u.find("### Upgrading from 0.3.0").expect("CHANGELOG.md, 0.4.0, has no section \"### Upgrading from 0.3.0\"");
    let rest = &u[start + 4..];
    rest[..rest.find("\n### ").unwrap_or(rest.len())].to_string()
}

/// A sentence that says 0.3.0 will refuse the database once init --replace has run under 0.4.0.
fn says_030_refuses(text: &str) -> bool {
    sentences(text).iter().any(|s| s.contains("0.3.0") && (s.contains("refuse") || s.contains("will not start")) && s.contains("init --replace"))
}

/// A sentence that says the seal column must not be dropped to go back.
fn says_do_not_drop(text: &str) -> bool {
    sentences(text).iter().any(|s| {
        let l = s.to_lowercase();
        l.contains("drop") && l.contains("column") && (l.contains("not") || l.contains("never")) && (l.contains("seal") || l.contains("mac"))
    })
}

#[test]
fn a1_the_changelog_its_upgrade_section_and_notes_say_030_refuses_a_sealed_database_and_the_column_stays() {
    let section = upgrading_from_030();
    assert!(says_030_refuses(&section), "CHANGELOG.md, Upgrading from 0.3.0: no sentence says that once init --replace has run under 0.4.0, 0.3.0 will refuse this database");
    assert!(says_do_not_drop(&section), "CHANGELOG.md, Upgrading from 0.3.0: no sentence says the seal column must not be dropped to go back");
    let notes = read("docs/NOTES.md");
    assert!(says_030_refuses(&notes), "docs/NOTES.md: no sentence says that once init --replace has run under 0.4.0, 0.3.0 will refuse this database");
    assert!(says_do_not_drop(&notes), "docs/NOTES.md: no sentence says the seal column must not be dropped to go back");
    assert!(
        sentences(&section).iter().any(|s| s.contains("0.3.0") && (s.contains("not run") || s.contains("before") || s.contains("until")) && s.contains("init --replace")),
        "CHANGELOG.md, Upgrading from 0.3.0: no sentence says that an installation that has not run init --replace can still go back"
    );
    // Addendum 2, B3: one sentence, beside A1's words: going back to 0.3.0 gives up the seal, which 0.3.0 does not check.
    assert!(
        sentences(&section).iter().any(|s| s.contains("0.3.0") && s.contains("seal") && (s.contains("does not check") || s.contains("gives up") || s.contains("give up"))),
        "CHANGELOG.md, Upgrading from 0.3.0: no sentence says that going back to 0.3.0 gives up the seal, since 0.3.0 does not check it"
    );
}

#[test]
fn a4_notes_states_the_numbers_of_the_pages_permit() {
    let notes = read("docs/NOTES.md");
    assert!(
        sentences(&notes).iter().any(|s| s.contains("256 KiB") && s.to_lowercase().contains("page") && (s.contains("two") || s.contains(" 2 "))),
        "docs/NOTES.md: no sentence states that a page whose record is 256 KiB or more is a heavy render and that at most two run at once"
    );
    // Addendum 10, J1: the measured cost of one render and of eight loads in turns, what the turn
    // does and does not bound, and the test's guards; the old bound (384 MiB) had no margin.
    let said = sentences(&notes);
    assert!(
        said.iter().any(|s| s.contains("315 MiB") && s.contains("render") && s.contains("625 MiB")),
        "docs/NOTES.md does not state the measured cost of one heavy render (315 MiB) and of eight loads taken two at a time (625 MiB)"
    );
    assert!(
        said.iter().any(|s| s.contains("turn") && s.contains("at once") && s.contains("not what eight loads cost")),
        "docs/NOTES.md does not say that the turn bounds how many renders run at once, not what eight loads cost in memory"
    );
    assert!(
        said.iter().any(|s| s.contains("709 MiB") && s.contains("1.5 GiB") && s.contains("turns")),
        "docs/NOTES.md does not state the test's guards: answers in turns, growth of at most 709 MiB, under 1.5 GiB"
    );
    assert!(!notes.contains("384 MiB"), "docs/NOTES.md still states the old bound of 384 MiB, which had no margin");
}

#[test]
fn a5_notes_lists_the_states_that_stay_unknown_on_postgres_where_mysql_says_not_applied() {
    let notes = read("docs/NOTES.md");
    let said = sentences(&notes);
    assert!(
        said.iter().any(|s| s.contains("unknown") && s.contains("MySQL") && s.contains("not applied") && (s.contains("Postgres") || s.contains("PostgreSQL"))),
        "docs/NOTES.md: no sentence says which states are unknown on Postgres where MySQL says not applied"
    );
    for state in ["does not carry Chopmark's seal", "another digest"] {
        assert!(
            said.iter().any(|s| s.contains(state) && s.contains("no attempt") && s.contains("unknown")),
            "docs/NOTES.md does not list the state of a row that {state}, beside a record with no attempt, as unknown on Postgres"
        );
    }
}

// ---- Addendum 3 (D-2) ----------------------------------------------------------------------------

#[test]
fn d2_the_changelog_says_a_second_copy_with_no_attempt_on_record_now_ends_unknown_where_030_said_applied() {
    let u = release_040_outside_mysql();
    assert!(
        sentences(&u).iter().any(|s| (s.contains("copy") || s.contains("copies")) && s.contains("unknown") && s.contains("0.3.0") && s.contains("applied") && (s.contains("attempt") || s.contains("record"))),
        "CHANGELOG.md, 0.4.0 (outside the MySQL part): no sentence says that a second copy of one installation, whose own record holds no attempt, now ends unknown where 0.3.0 said applied"
    );
}

// ---- Addendum 4 (E1, E3, E7) ---------------------------------------------------------------------

#[test]
fn e1_notes_and_design_treat_the_seal_as_a_secret_in_logs_and_say_what_the_two_witnesses_do() {
    for path in ["docs/NOTES.md", "docs/DESIGN.md"] {
        let text = read(path);
        let said = sentences(&text);
        assert!(!text.contains("seal is not a secret"), "{path} still says the seal is not a secret (withdrawn by ruling E1)");
        assert!(said.iter().any(|s| s.contains("seal") && s.contains("secret") && s.contains("log")), "{path}: no sentence says the seal must be treated as a secret in logs");
        assert!(text.contains("log_statement") && (text.contains("log_min_duration_statement") || text.contains("pgaudit")), "{path} does not name the server settings that write statement parameters to the log");
        assert!(text.contains("pg_xact_status"), "{path} does not name the status Postgres gives for the attempt's transaction");
        assert!(
            said.iter().any(|s| s.contains("witnesses") && (s.contains("protect") || s.contains("stop"))),
            "{path}: no sentence says what the witnesses (Addendum 6: three) protect against"
        );
        assert!(
            said.iter().any(|s| s.contains("witnesses") && (s.contains("do not") || s.contains("does not") || s.contains("cannot"))),
            "{path}: no sentence says what the witnesses do not protect against"
        );
    }
    // Addendum 6, G3: the limit of Addendum 4 (a status not available, and a seal seen in a log) is
    // replaced; G4's statement of what remains is tested below.
    let notes = sentences(&read("docs/NOTES.md"));
    assert!(
        !notes.iter().any(|s| (s.contains("too old") || s.contains("not available")) && s.contains("applied") && s.contains("log")),
        "docs/NOTES.md still states Addendum 4's limit (a status not available lets a seal seen in a log make a change read applied), which Addendum 6, G3 replaces"
    );
}

// ---- Addendum 6 (G4) -------------------------------------------------------------------------------

#[test]
fn g4_notes_states_what_remains_and_how_xmin_reads() {
    let notes = read("docs/NOTES.md");
    let said = sentences(&notes);
    assert!(
        said.iter().any(|s| s.contains("log") && s.contains("password") && (s.contains("writer") || s.contains("chopmark_writer")) && s.contains("crash") && s.contains("transaction id") && s.contains("applied")),
        "docs/NOTES.md: no sentence states what remains: someone who reads the server's log, holds the writer role's password, and whose own transaction is given the attempt's transaction id after a crash could still make a change read applied"
    );
    assert!(
        said.iter().any(|s| s.contains("xmin") && (s.contains("frozen") || s.contains("freez"))),
        "docs/NOTES.md: no sentence says how xmin reads for a frozen row"
    );
    assert!(
        said.iter().any(|s| s.contains("xmin") && s.contains("restore")),
        "docs/NOTES.md: no sentence says how xmin reads after a dump and restore"
    );
    assert!(
        said.iter().any(|s| s.contains("xmin") && s.contains("13") && s.contains("18")),
        "docs/NOTES.md: no sentence says that this was checked against the documentation of Postgres 13 to 18"
    );
    assert!(
        said.iter().any(|s| s.contains("crash") && s.contains("failover") && s.contains("restore") && s.contains("transaction id")),
        "docs/NOTES.md: no sentence names crash, failover and restore as the cases where a transaction id can be given out again"
    );
}

#[test]
fn e3_interface_and_design_show_no_two_argument_pg_terminate_backend() {
    for path in ["docs/INTERFACE.md", "docs/DESIGN.md", "docs/NOTES.md", "docs/SEPARATE-USER.md"] {
        let text = read(path);
        let mut at = 0;
        while let Some(i) = text[at..].find("pg_terminate_backend(") {
            let start = at + i + "pg_terminate_backend(".len();
            let args = &text[start..start + text[start..].find(')').unwrap_or(0)];
            assert!(!args.contains(','), "{path}: pg_terminate_backend({args}) is the two-argument form, which Postgres 13 does not have");
            at = start;
        }
    }
}

#[test]
fn e7_the_upgrade_section_says_what_init_replace_also_changes_and_what_to_update() {
    let section = upgrading_from_030();
    let said = sentences(&section);
    assert!(
        said.iter().any(|s| s.contains("password") && s.contains("agent token") && s.contains("init --replace")),
        "CHANGELOG.md, Upgrading from 0.3.0: no sentence says that init --replace makes new passwords for the two roles and a new agent token"
    );
    assert!(
        said.iter().any(|s| (s.contains("update") || s.contains("give")) && (s.contains("agent") || s.contains("MCP") || s.contains(".mcp.json")) && s.contains("token")),
        "CHANGELOG.md, Upgrading from 0.3.0: no sentence says what the person must update afterwards (the agent's settings with the new token)"
    );
}
