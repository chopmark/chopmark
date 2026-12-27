// The words of the docs for ruling R-EMIT-4: a read can leave something behind. Postgres's function
// pg_logical_emit_message can send a message to the programs that read the database's change
// stream, a rollback does not take it back, and by default everyone may call it. SECURITY.md,
// docs/NOTES.md and docs/INTERFACE.md say so, and no longer say, or let a reader think, that a read
// leaves nothing. They read files only. The behaviour: conformance/test/logical-message.test.ts.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");
const NAME: &str = "pg_logical_emit_message";

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The paragraph or bullet of `path` that names the function, in small letters.
fn paragraph(path: &str) -> String {
    let text = read(path);
    text.lines().find(|l| l.contains(NAME)).unwrap_or_else(|| panic!("{path} does not name {NAME}")).to_lowercase()
}

/// What each of the three docs says in the paragraph that names the function.
fn says_it(path: &str) {
    let said = paragraph(path);
    for (what, any) in [
        ("that a read can send a message", &["message"][..]),
        ("who can receive it", &["change stream", "logical replication", "logical decoding"][..]),
        ("that rolling back does not undo it", &["rollback", "roll back", "rolled back", "rolling back"][..]),
        ("that everyone has the right by default", &["everyone", "public"][..]),
        ("that the right can be taken away", &["revoke", "take it away", "taken away", "takes it away"][..]),
    ] {
        assert!(any.iter().any(|w| said.contains(w)), "{path} does not say {what}: {said}");
    }
}

#[test]
fn r_emit_4_security_says_a_read_can_send_a_message() {
    says_it("SECURITY.md");
}

#[test]
fn r_emit_4_notes_says_a_read_can_send_a_message() {
    says_it("docs/NOTES.md");
}

#[test]
fn r_emit_4_interface_says_a_read_can_send_a_message() {
    says_it("docs/INTERFACE.md");
}

#[test]
fn r_emit_4_security_does_not_say_the_role_can_only_read() {
    // Too strong: the role can also run every function granted to everyone, this one among them.
    let text = read("SECURITY.md");
    assert!(!text.contains("Its database role can only read, and only the tables you chose."), "SECURITY.md says that the agent's role can only read");
}

#[test]
fn r_emit_4_interface_says_the_refusal_by_name_is_a_first_check() {
    let text = read("docs/INTERFACE.md");
    let start = text.find("\n### `read`\n").expect("the section on read");
    let section = &text[start..start + 5 + text[start + 5..].find("\n### ").unwrap_or(text.len() - start - 5)];
    let line = section.lines().find(|l| l.contains(NAME)).unwrap_or_else(|| panic!("the section on read does not name {NAME}"));
    assert!(line.contains("first check"), "{line}");
    assert!(line.contains("not a complete one"), "{line}");
}

// Round six (rulings R6-UPGRADE-2 and R6-DOC-1 to R6-DOC-3): the REVOKE makes a later upgrade to
// Postgres 17 stop unless the right is given back first; a message is not the one thing a rollback
// leaves; and what gets past the check by name is a name put together while the statement runs.

/// The top-level bullet of docs/NOTES.md that names the function, with the lines indented under it.
fn notes_bullet() -> String {
    let text = read("docs/NOTES.md");
    let mut lines = text.lines().skip_while(|l| !l.contains(NAME));
    let mut out = lines.next().expect("docs/NOTES.md names the function").to_string();
    for line in lines.take_while(|l| l.starts_with(' ') || l.is_empty()) {
        out.push('\n');
        out.push_str(line);
    }
    out
}

/// The section of docs/INTERFACE.md on read.
fn read_section() -> String {
    let text = read("docs/INTERFACE.md");
    let start = text.find("\n### `read`\n").expect("the section on read");
    let end = text[start + 5..].find("\n### ").map_or(text.len(), |at| start + 5 + at);
    text[start..end].to_string()
}

/// `path` says once, in one sentence, what to do before an upgrade.
fn says_what_to_do_before_an_upgrade(path: &str) {
    let text = read(path);
    let said: Vec<&str> = text
        .lines()
        .flat_map(|l| l.split(". "))
        .filter(|s| s.to_lowercase().contains("upgrade") && s.contains("Postgres 17") && s.to_lowercase().contains("grant"))
        .collect();
    assert_eq!(said.len(), 1, "{path}: sentences on what to do before an upgrade to Postgres 17: {said:?}");
    let sentence = said[0].to_lowercase();
    assert!(sentence.contains("back") && sentence.contains("everyone"), "{path} does not say to grant the right back to everyone: {sentence}");
    assert!(sentence.contains("again"), "{path} does not say to take the right away again afterwards: {sentence}");
    assert!(sentence.contains("fail"), "{path} does not say that the upgrade fails otherwise: {sentence}");
}

#[test]
fn r6_upgrade_2_notes_says_what_to_do_before_an_upgrade() {
    says_what_to_do_before_an_upgrade("docs/NOTES.md");
}

#[test]
fn r6_upgrade_2_interface_says_what_to_do_before_an_upgrade() {
    says_what_to_do_before_an_upgrade("docs/INTERFACE.md");
}

#[test]
fn r6_doc_1_security_names_what_a_rollback_does_not_take_back() {
    let text = read("SECURITY.md");
    let said = text.lines().find(|l| l.starts_with("**What the agent can reach.**")).expect("the paragraph on what the agent can reach");
    assert!(said.contains("There is no tool that writes to your tables"), "{said}");
    let small = said.to_lowercase();
    assert!(!small.contains("one thing"), "SECURITY.md still says that a rollback leaves one thing: {said}");
    assert!(small.contains("rolls every read back") || small.contains("read is rolled back"), "{said}");
    for (what, any) in [
        ("the message", &["message"][..]),
        ("ending another session of its own role", &["session"][..]),
        ("a transaction id", &["transaction id"][..]),
        ("the statement's text in the server's log", &["server's log", "server log"][..]),
        ("where the full list is", &["docs/notes.md"][..]),
    ] {
        assert!(any.iter().any(|w| small.contains(w)), "SECURITY.md does not name {what}: {said}");
    }
}

#[test]
fn r6_doc_1_notes_holds_the_full_list_of_what_a_rollback_does_not_take_back() {
    let said = notes_bullet();
    let small = said.to_lowercase();
    assert!(!small.contains("one thing"), "docs/NOTES.md still says that a read leaves one thing: {said}");
    for (what, any) in [
        ("the message", &["message"][..]),
        ("ending another session of its own role", &["session"][..]),
        ("the function that ends a session", &["pg_terminate_backend"][..]),
        ("the function that cancels a session's statement", &["pg_cancel_backend"][..]),
        ("a transaction id", &["transaction id"][..]),
        ("the statement's text in the server's log", &["server's log", "server log"][..]),
        ("the lock it can hold while it runs", &["lock"][..]),
        ("what such a lock makes wait", &["alter table"][..]),
        ("an extension everyone may use", &["an extension everyone may use"][..]),
    ] {
        assert!(any.iter().any(|w| small.contains(w)), "docs/NOTES.md does not name {what} beside the message: {said}");
    }
}

/// `said` tells that a name put together while the statement runs gets past the check, and does not
/// give the two routes that were closed or are only examples as if they were all.
fn tells_the_limit_of_the_check(path: &str, said: &str) {
    let small = said.to_lowercase();
    assert!(!small.contains("unicode escapes, or inside"), "{path} gives two routes past the check as if they were all: {said}");
    let limit = ["built while", "built at run time", "put together while", "put together at run time", "joined while", "made at run time", "made while"];
    assert!(limit.iter().any(|w| small.contains(w)), "{path} does not say that a name built while the statement runs gets past the check: {said}");
}

#[test]
fn r6_doc_2_notes_says_what_gets_past_the_check_by_name() {
    tells_the_limit_of_the_check("docs/NOTES.md", &notes_bullet());
}

#[test]
fn r6_doc_2_interface_says_what_gets_past_the_check_by_name() {
    let section = read_section();
    tells_the_limit_of_the_check("docs/INTERFACE.md", &section);
    assert!(!section.contains("outside comments and string literals"), "a name in a comment or a string is refused too");
    for name in ["pg_terminate_backend", "pg_cancel_backend"] {
        assert!(section.contains(name), "the section on read does not name {name}, which read refuses");
    }
}

#[test]
fn r6_doc_3_interface_gives_the_new_words_to_the_agent() {
    let text = read("docs/INTERFACE.md");
    assert!(!text.contains("You have no tool that writes to the database."), "docs/INTERFACE.md still gives the old words");
    assert!(text.contains("You have no tool that changes a table."), "docs/INTERFACE.md does not give the new words");
}
