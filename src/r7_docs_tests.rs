// The words of the docs for round seven of the fixes after 0.4.1. Each sentence named here was false, or
// left out what a reader needs: which reads of a record check its digest, what an undo rests on, what
// gets past the check by name, whose grant a REVOKE takes back, and what to do before an upgrade. They
// read files only. The behaviour: conformance/test/record-undo.test.ts, read-name-check.test.ts and
// message-right.test.ts.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");
const NAME: &str = "pg_logical_emit_message";

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The bullet of `path` that starts with `start`, with the lines indented under it.
fn bullet(path: &str, start: &str) -> String {
    let text = read(path);
    let mut lines = text.lines().skip_while(|l| !l.trim_start().starts_with(start));
    let first = lines.next().unwrap_or_else(|| panic!("{path} has no bullet that starts with: {start}"));
    let indent = first.len() - first.trim_start().len();
    let under = lines.take_while(|l| !l.is_empty() && l.len() - l.trim_start().len() > indent);
    std::iter::once(first).chain(under).collect::<Vec<_>>().join("\n")
}

/// The paragraphs of `path` that hold `word`.
fn lines_with(path: &str, word: &str) -> String {
    let out: Vec<String> = read(path).lines().filter(|l| l.contains(word)).map(str::to_string).collect();
    assert!(!out.is_empty(), "{path} does not name {word}");
    out.join("\n")
}

fn design_35_4() -> String {
    bullet("docs/DESIGN.md", "- **35.4 ")
}

/// What `said`, a part of `path`, lacks: each thing in words, with the texts of which one says it.
fn lacks(path: &str, said: &str, wanted: &[(&str, &[&str])]) {
    let small = said.to_lowercase();
    let missing: Vec<&str> = wanted.iter().filter(|(_, any)| !any.iter().any(|w| small.contains(w))).map(|(what, _)| *what).collect();
    assert!(missing.is_empty(), "{path} does not say: {}\n{said}", missing.join("; "));
}

/// The three docs that tell of the digest to a reader who is not the builder.
fn on_the_digest() -> [(&'static str, String); 3] {
    [
        ("CHANGELOG.md", bullet("CHANGELOG.md", "- **A change record that was edited")),
        ("docs/NOTES.md", bullet("docs/NOTES.md", "- A change's digest is")),
        ("docs/INTERFACE.md", bullet("docs/INTERFACE.md", "- The change digest is")),
    ]
}

#[test]
fn r7_undo_1_design_says_what_an_undo_rests_on() {
    let said = design_35_4();
    assert!(!said.contains("an edit only makes the undo refuse"), "docs/DESIGN.md 35.4 still says that an edit of appliedRows can only make an undo refuse");
    let line = said.lines().find(|l| l.trim_start().starts_with("- `appliedRows`")).expect("the item on appliedRows").to_string();
    lacks(
        "docs/DESIGN.md 35.4, on appliedRows",
        &line,
        &[("that it is compared with the images the digest covers", &["compare", "cross-check", "must equal", "differ"]), ("which image, for an update or an insert", &["after"]), ("which image, for a delete", &["before"]), ("that the undo is refused where they differ", &["refuse"])],
    );
    lacks("docs/DESIGN.md 35.4", &said, &[("that attempt.readBack is no source of an undo's values either", &["readback"])]);
}

#[test]
fn r7_digest_docs_do_not_say_that_every_read_checks_the_digest() {
    for (path, said) in on_the_digest() {
        for wrong in ["whenever it reads a record", "whenever a record is read", "each time its record is read"] {
            assert!(!said.contains(wrong), "{path} says that the digest is checked at every read: {wrong}");
        }
    }
}

#[test]
fn r7_digest_docs_name_which_paths_check_and_which_do_not() {
    for (path, said) in on_the_digest() {
        lacks(
            path,
            &said,
            &[
                ("that showing a change checks it", &["show"]),
                ("that approving one does", &["approv"]),
                ("that the agent's status does", &["`status`"]),
                ("that proposing an undo does", &["propose_undo", "undo is proposed", "proposing an undo", "undo of"]),
                ("that recovery does not", &["recovery"]),
                ("that rejecting does not", &["reject"]),
                ("that closing or dismissing does not", &["clos", "dismiss"]),
                ("that those write nothing to the tables", &["write nothing", "writes nothing", "nothing is written", "none of them writes", "nothing to the database"]),
            ],
        );
    }
}

#[test]
fn r7_digest_docs_say_that_the_status_is_not_covered() {
    // A rejected change whose status is set back to pending by hand fits its digest, and a person can approve it.
    for (path, said) in on_the_digest() {
        let sentences: Vec<&str> = said.split(". ").filter(|s| s.contains("status") && s.contains("reject")).collect();
        assert!(sentences.iter().any(|s| s.contains("again") && s.contains("approv")), "{path} does not say that a rejected change whose status was set back can be approved again: {said}");
    }
}

/// `said` names, beside a name put together at run time, the spelled forms the check does not read.
fn names_the_spelled_forms(path: &str, said: &str) {
    lacks(path, said, &[("that a name spelled with escapes in a string gets past the check", &["escapes in a string", "escapes inside a string", "escaped in a string", "string escapes", "string written with escapes"]), ("the form E'...'", &["`e'"]), ("the form U&'...'", &["`u&'"]), ("adjacent strings", &["adjacent"])]);
}

#[test]
fn r7_uescape_2_notes_names_the_string_forms() {
    names_the_spelled_forms("docs/NOTES.md", &bullet("docs/NOTES.md", "- Chopmark rolls every read back"));
}

#[test]
fn r7_uescape_2_interface_names_the_string_forms() {
    names_the_spelled_forms("docs/INTERFACE.md, on read", &lines_with("docs/INTERFACE.md", "What the check cannot see"));
}

#[test]
fn r7_uescape_1_design_does_not_claim_every_escape_character_for_the_round_six_check() {
    // It tried those from 0x21 to 0x7e. The sentence may stay where the same section says what was missed.
    let said = bullet("docs/DESIGN.md", "- **35.1 ");
    if said.contains("whatever its escape character") {
        lacks("docs/DESIGN.md 35.1", &said, &[("that the first form of the check missed control characters", &["control character"])]);
    }
}

#[test]
fn r7_revoke_1_docs_say_whose_grant_the_statement_takes_back() {
    for (path, said) in [
        ("SECURITY.md", lines_with("SECURITY.md", NAME)),
        ("docs/NOTES.md", bullet("docs/NOTES.md", "- Chopmark rolls every read back")),
        ("docs/INTERFACE.md", lines_with("docs/INTERFACE.md", NAME)),
    ] {
        lacks(path, &said, &[("that a REVOKE takes back only the grants of one role, so a grant that another role made needs its own", &["role that gave it", "role that made it", "role that granted it", "grantor", "who gave it", "another role gave", "another role made"])]);
    }
}

#[test]
fn r7_upgrade_1_docs_say_to_take_away_every_separate_grant() {
    for path in ["SECURITY.md", "docs/NOTES.md", "docs/INTERFACE.md", "CHANGELOG.md"] {
        let text = read(path);
        let near: Vec<&str> = text.lines().filter(|l| l.contains("Postgres 17") && l.to_lowercase().contains("upgrade") && l.to_lowercase().contains("grant")).collect();
        assert!(!near.is_empty(), "{path} says nothing of an upgrade to Postgres 17");
        let said = near.join("\n");
        lacks(
            path,
            &said,
            &[
                ("to give the right back to everyone", &["back to everyone", "everyone the right back"]),
                ("to take away every separate grant of the function", &["every separate grant", "every other grant", "each separate grant", "all other grants", "any other grant", "every grant of its own"]),
                ("to do what Chopmark prints again afterwards", &["again"]),
            ],
        );
    }
}

#[test]
fn r7_prose_1_changelog_says_where_names_are_kept_whole() {
    let said = bullet("CHANGELOG.md", "- **A name with spaces could begin a line of `init`'s own sentences.**");
    lacks("CHANGELOG.md, on names", &said, &[("that serve's sentences on what the roles can reach had the same fault", &["`serve`"])]);
}

#[test]
fn r7_token_1_interface_step_8_says_what_is_shown_and_not_sent() {
    let text = read("docs/INTERFACE.md");
    let step = text.lines().find(|l| l.starts_with("8. Print the section `SQL`")).expect("step 8 of init");
    assert!(!step.contains("the statement exactly as it is sent"), "step 8 says that each statement is shown exactly as it is sent, and then where it is not");
    lacks("docs/INTERFACE.md, step 8", step, &[("that the passwords differ", &["password"]), ("that such a character in a name is written as an escape", &["escape"])]);
}
