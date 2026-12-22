// The words of the docs for the audit of the MySQL seal (M7-audit-mysql-seal-reuse.md) and the
// owner's decisions of 21 December 2026, Addendum 2 (R1-rulings-owner-decisions.md): ruling R13 (the
// docs say what is true now) and the NOTES half of ruling R14 (statement-format binary logging is
// refused by name). They read files only. The builder declares this module in main.rs, beside the
// other docs tests: `#[cfg(test)] mod m7_docs_tests;`.
//
// R13 asks three places to say the same: NOTES (its MySQL section), DESIGN section 28, and init's
// closing text (`src/engine/mysql/init.rs`, the paragraph under "Who else can write chopmark.applied").
// init's text is read from the source here: each pinned sentence must sit whole in one string literal
// (a line broken with a trailing backslash is fine; the test joins such lines). The MySQL conformance
// suite pins init's printed text as well (mysql/recovery-witness.test.ts, MY-R13-01).

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The part of a Markdown file from the heading line that starts with `heading` to the next heading
/// of the same level (or the end).
fn section(path: &str, heading: &str) -> String {
    let text = read(path);
    let level = heading.chars().take_while(|c| *c == '#').count();
    let start = text.lines().position(|l| l.starts_with(heading)).unwrap_or_else(|| panic!("{path} has no heading starting {heading:?}"));
    let marker = format!("{} ", "#".repeat(level));
    text.lines().skip(start).enumerate().take_while(|(i, l)| *i == 0 || !l.starts_with(&marker)).map(|(_, l)| l).collect::<Vec<_>>().join("\n")
}

/// The MySQL section of NOTES ("## MySQL ...", whatever follows the word).
fn notes_mysql() -> String {
    section("docs/NOTES.md", "## MySQL")
}

/// DESIGN section 28, the MySQL adapter.
fn design_28() -> String {
    section("docs/DESIGN.md", "## 28. ")
}

/// The source of init for MySQL, with string literals broken by a trailing backslash joined again
/// (Rust drops the line break and the next line's leading spaces), so a sentence can be found whole.
fn init_source() -> String {
    let source = read("src/engine/mysql/init.rs");
    let mut out = String::with_capacity(source.len());
    let mut lines = source.lines().peekable();
    while let Some(line) = lines.next() {
        if let Some(head) = line.strip_suffix('\\') {
            out.push_str(head);
            if let Some(next) = lines.peek() {
                let trimmed = next.trim_start().to_string();
                lines.next();
                out.push_str(&trimmed);
                // A joined line may itself end with a backslash: go round again on it.
                while out.ends_with('\\') {
                    out.pop();
                    match lines.next() {
                        Some(more) => out.push_str(more.trim_start()),
                        None => break,
                    }
                }
            }
            out.push('\n');
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// What R13 asks each of the three places to say, word for word.
const R13_SENTENCES: [&str; 10] = [
    "This build never takes a marker row as proof on MySQL.",
    "The seal travels in the text of the marker INSERT, so any account that can see Chopmark's statements can copy it.",
    "Those statements are in performance_schema's statement tables, and the digest summary keeps a sample after the session ends.",
    "They are in the process list and SHOW ENGINE INNODB STATUS, for an account with PROCESS.",
    "They are in the general log, the slow query log, and any audit or proxy log.",
    "An account with SELECT on chopmark.applied can read the seal before COMMIT, at READ UNCOMMITTED.",
    "An account with RELOAD can make COMMIT fail at will, with FLUSH TABLES WITH READ LOCK.",
    "Any account can hold a change's lock, and so keep recovery waiting.",
    "The mark's token and seal are in the server's logs from init on.",
    "So a change is applied only when Chopmark itself got the server's OK to COMMIT.",
];

/// Words that are false since R12 (no false "applied" needs a lost reply; Chopmark never says
/// "applied" from a marker row on MySQL), in any of the three places.
const R13_GONE: [&str; 7] = [
    "each needing a reply to COMMIT that was lost",
    "act in the window of a lost reply",
    "With a reply to COMMIT lost",
    "is still to be put",
    "Chopmark then says the change was applied",
    "Chopmark then says \"applied\"",
    "Chopmark says \"applied\" at the time that row gives",
];

fn missing(text: &str) -> Vec<&'static str> {
    R13_SENTENCES.iter().copied().filter(|s| !text.contains(s)).collect()
}

fn still_there(text: &str) -> Vec<&'static str> {
    R13_GONE.iter().copied().filter(|s| text.contains(s)).collect()
}

#[test]
fn r13_notes_says_what_is_true_of_the_seal_on_mysql_now() {
    let notes = notes_mysql();
    assert_eq!(missing(&notes), Vec::<&str>::new(), "NOTES' MySQL section lacks these sentences");
    assert_eq!(still_there(&notes), Vec::<&str>::new(), "NOTES' MySQL section still says these");
}

#[test]
fn r13_notes_says_the_question_was_put_and_answered() {
    let notes = read("docs/NOTES.md");
    assert!(
        notes.contains("Audit M7 put the question whether a seal seen in a statement log can be used again on MySQL, and the answer is yes."),
        "NOTES does not say that the question was put, and its answer"
    );
    assert!(!notes.contains("is still to be put"), "NOTES still says the question is still to be put");
}

#[test]
fn r13_design_28_says_what_is_true_of_the_seal_on_mysql_now() {
    let design = design_28();
    assert_eq!(missing(&design), Vec::<&str>::new(), "DESIGN section 28 lacks these sentences");
    assert_eq!(still_there(&design), Vec::<&str>::new(), "DESIGN section 28 still says these");
}

#[test]
fn r13_inits_closing_text_says_what_is_true_of_the_seal_on_mysql_now() {
    let init = init_source();
    assert_eq!(missing(&init), Vec::<&str>::new(), "init's closing text (src/engine/mysql/init.rs) lacks these sentences");
    assert_eq!(still_there(&init), Vec::<&str>::new(), "init's closing text (src/engine/mysql/init.rs) still says these");
    assert!(!init.contains("Two cases it cannot see"), "init still says it cannot see two cases, each needing a lost reply");
}

#[test]
fn r13_no_doc_says_a_lost_reply_by_chance_is_needed_for_a_false_applied() {
    for doc in ["docs/NOTES.md", "docs/DESIGN.md", "README.md", "docs/INTERFACE.md"] {
        let text = read(doc);
        for words in ["each needing a reply to COMMIT that was lost", "act in the window of a lost reply"] {
            assert!(!text.contains(words), "{doc} still says {words:?}");
        }
    }
}

#[test]
fn r14_notes_says_mysql_refuses_statement_format_and_what_init_and_serve_do() {
    let notes = notes_mysql();
    for words in [
        "MySQL refuses Chopmark's writes when the binary log is on and binlog_format is STATEMENT.",
        "init and serve stop on such a server and say to set binlog_format to ROW.",
    ] {
        assert!(notes.contains(words), "NOTES' MySQL section lacks {words:?}");
    }
}
