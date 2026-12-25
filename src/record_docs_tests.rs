// The words of round eight of the fixes after 0.4.1: what the docs leave out of the limits of a record's
// digest and of the REVOKE that Chopmark prints, and the short reasons the Agent page gives for a read
// that was refused. The behaviour: conformance/test/record-undo.test.ts and message-right.test.ts.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The one line of `path` that starts with `start`: a bullet, or a paragraph.
fn line(path: &str, start: &str) -> String {
    let text = read(path);
    text.lines().find(|l| l.trim_start().starts_with(start)).unwrap_or_else(|| panic!("{path} has no line that starts with: {start}")).to_string()
}

/// The docs that say what the digest does not see.
fn on_the_digest() -> [(&'static str, String); 3] {
    [
        ("CHANGELOG.md", line("CHANGELOG.md", "- **A change record that was edited")),
        ("docs/NOTES.md", line("docs/NOTES.md", "- A change's digest is")),
        ("docs/INTERFACE.md", line("docs/INTERFACE.md", "- The change digest is")),
    ]
}

/// The sentences of a text, in small letters.
fn sentences(text: &str) -> Vec<String> {
    text.split(". ").map(str::to_lowercase).collect()
}

#[test]
fn r8_status_docs_name_a_status_set_to_applied() {
    // The twin of a rejected change set back to waiting: its undo can be proposed and approved.
    for (path, said) in on_the_digest() {
        let named = sentences(&said).iter().any(|s| s.contains("status") && s.contains("applied") && s.contains("undo") && (s.contains(" set ") || s.contains("edited") || s.contains("changed to")));
        assert!(named, "{path} does not say that a record whose status was set to applied in its file is not called changed, and that its undo can be approved: {said}");
    }
}

#[test]
fn r8_mark_1_interface_does_not_say_that_a_mark_keeps_an_edited_record_from_being_called_changed() {
    let [_, _, (path, said)] = on_the_digest();
    let wrong: Vec<String> = sentences(&said).into_iter().filter(|s| s.contains("mark of the rules") && s.contains("not called changed") && !s.contains("waiting") && !s.contains("pending")).collect();
    assert!(wrong.is_empty(), "{path} says it of every change, and it holds for a waiting one only: {wrong:?}");
}

#[test]
fn r8_docs_say_that_rows_read_back_count_only_when_there_are_as_many_as_the_change_has() {
    // As section 36.1 of the design says.
    for (path, said) in on_the_digest().into_iter().skip(1) {
        let agrees = sentences(&said).iter().any(|s| (s.contains("readback") || s.contains("read back") || s.contains("appliedrows")) && ["as many rows", "same number of rows", "another number of rows", "number of rows"].iter().any(|w| s.contains(w)));
        assert!(agrees, "{path} does not say that rows read back which differ count as a change of the record only when there are as many as the change has: {said}");
    }
}

#[test]
fn r8_grantor_1_docs_name_a_grantor_that_is_a_superuser_now() {
    for (path, said) in [
        ("SECURITY.md", line("SECURITY.md", "**What the agent can reach.**")),
        ("docs/NOTES.md", line("docs/NOTES.md", "- Chopmark rolls every read back")),
        ("docs/INTERFACE.md", read("docs/INTERFACE.md").lines().filter(|l| l.contains("pg_logical_emit_message")).collect::<Vec<_>>().join("\n")),
    ] {
        let named = sentences(&said).iter().any(|s| {
            ["is a superuser", "is now a superuser", "became a superuser", "made a superuser", "superuser now", "superuser since", "superuser afterwards"].iter().any(|w| s.contains(w)) && ["gave", "grant", "revoke"].iter().any(|w| s.contains(w))
        });
        assert!(named, "{path} does not say that the REVOKE of a grant is another one where the role that made the grant is a superuser now");
    }
}

#[test]
fn r8_words_1_the_short_reasons_say_that_a_read_names_a_function() {
    // A statement that only mentions such a name is refused too, so "calls" can be false.
    let calls: Vec<&str> = crate::agent::KINDS.iter().map(|(_, short)| *short).filter(|short| short.contains("the read calls")).collect();
    assert!(calls.is_empty(), "the Agent page says that the read calls what it may only name: {calls:?}");
}
