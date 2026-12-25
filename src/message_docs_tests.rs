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
