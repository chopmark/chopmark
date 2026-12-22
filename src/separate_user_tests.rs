// Ruling P1-3 of the 0.4.0 hardening round (the words about where the passwords are kept become
// true), the parts that read the repository's own files. Written by the round's test author
// before the build:
//
// - no sentence of README.md or of a Markdown file under docs/ says that the agent never sees
//   (cannot read, does not know) the configuration, its secret or the passwords, unless the same
//   sentence says when that holds: Chopmark under another operating-system user, or on another
//   machine;
// - docs/NOTES.md says, where it speaks of the lock secret in config.json, both when it is out of
//   the agent's reach and when it is not;
// - the guide "Running Chopmark as a separate user" is docs/SEPARATE-USER.md, and README.md and
//   docs/DESIGN.md link to it.
//
// Init's paragraph is checked from outside, by the conformance suites (init-closing.test.ts, on
// Postgres and on MySQL), and the proof tool's list by tools/prove-refactor.test.ts.
//
// The fix round after the audit (Addendum 2 of the P1 rulings) adds: the claim check reads the
// CHANGELOG and the program's own words too (B6); the guide runs serve as a service of the
// separate user, sets it up in a plain terminal with /usr/bin/sudo, makes a role account on macOS,
// lists the new things it does not protect against and says once, near the top, that another
// machine is the real boundary (B1); its migration step asks for a new passphrase and ends the
// roles' sessions on Postgres, and "only guess through the review page" carries its condition
// (B3); the docs claim nothing about other calls after an internal error, and NOTES says when to
// restart serve (B4); the setup ends with sudo -k (B8), and, since ruling W7 of the guide's
// rulings, the guide states no sudo timing as a fact of the system: it says the length differs
// and that sudo -k ends it at once.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

/// The guide the ruling asks for, from the repository's root.
const GUIDE: &str = "docs/SEPARATE-USER.md";

/// README.md and every Markdown file under docs/, as (path from the root, text).
fn documents() -> Vec<(String, String)> {
    fn walk(dir: &std::path::Path, from_root: &str, out: &mut Vec<(String, String)>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir).expect("a folder of the repository").flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if path.is_dir() {
                walk(&path, &format!("{from_root}/{name}"), out);
            } else if name.ends_with(".md") {
                out.push((format!("{from_root}/{name}"), std::fs::read_to_string(&path).expect("a Markdown file")));
            }
        }
    }
    let root = std::path::Path::new(ROOT);
    let mut out = vec![("README.md".to_string(), std::fs::read_to_string(root.join("README.md")).expect("README.md"))];
    // Ruling B6 (P1A-13): the CHANGELOG too.
    out.push(("CHANGELOG.md".to_string(), std::fs::read_to_string(root.join("CHANGELOG.md")).expect("CHANGELOG.md")));
    walk(&root.join("docs"), "docs", &mut out);
    out
}

/// The text of every string literal in the program's own source (src/, outside its test modules
/// and test files), each with its file: the words the program shows the agent and the person
/// (the MCP instructions and tools, init, serve, the pages). A line continuation (a backslash at
/// a line's end) joins the lines as Rust does; other escapes keep the character after them.
fn program_words() -> Vec<(String, String)> {
    fn literals(text: &str) -> Vec<String> {
        let chars: Vec<char> = text.chars().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            let next = chars.get(i + 1).copied();
            if c == '/' && next == Some('/') {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            } else if c == '/' && next == Some('*') {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i += 2;
            } else if c == '\'' {
                // A character literal ('x', '\n', '\u{..}') is skipped; a lifetime is one character.
                if next == Some('\\') {
                    // Past the quote, the backslash and the escaped character ('\'' included).
                    i += 3;
                    while i < chars.len() && chars[i] != '\'' {
                        i += 1;
                    }
                    i += 1;
                } else if chars.get(i + 2) == Some(&'\'') {
                    i += 3;
                } else {
                    i += 1;
                }
            } else if c == 'r' && (next == Some('"') || next == Some('#')) && !chars.get(i.wrapping_sub(1)).is_some_and(|p| p.is_alphanumeric() || *p == '_') {
                let mut hashes = 0;
                let mut j = i + 1;
                while chars.get(j) == Some(&'#') {
                    hashes += 1;
                    j += 1;
                }
                if chars.get(j) != Some(&'"') {
                    i += 1;
                    continue;
                }
                let end: String = std::iter::once('"').chain(std::iter::repeat_n('#', hashes)).collect();
                let rest: String = chars[j + 1..].iter().collect();
                match rest.find(&end) {
                    Some(at) => {
                        out.push(rest[..at].to_string());
                        i = j + 1 + rest[..at].chars().count() + end.chars().count();
                    }
                    None => break,
                }
            } else if c == '"' {
                let mut s = String::new();
                i += 1;
                while i < chars.len() && chars[i] != '"' {
                    if chars[i] == '\\' {
                        i += 1;
                        if chars.get(i) == Some(&'\n') {
                            while i < chars.len() && chars[i].is_whitespace() {
                                i += 1;
                            }
                            continue;
                        }
                        if let Some(e) = chars.get(i) {
                            s.push(match e {
                                'n' => '\n',
                                't' => '\t',
                                other => *other,
                            });
                        }
                        i += 1;
                    } else {
                        s.push(chars[i]);
                        i += 1;
                    }
                }
                i += 1;
                out.push(s);
            } else {
                i += 1;
            }
        }
        out
    }
    fn walk(dir: &std::path::Path, out: &mut Vec<(String, String)>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir).expect("a folder of the source").flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if path.is_dir() {
                walk(&path, out);
            } else if name.ends_with(".rs") && !name.ends_with("_tests.rs") && !name.starts_with("tests_") {
                let text = std::fs::read_to_string(&path).expect("a source file");
                // The test module at a file's end is not the program's.
                let program = ["\n#[cfg(test)]\nmod tests", "\n#[cfg(test)]\npub(crate) mod tests", "\n#[cfg(test)]\npub mod tests"]
                    .iter()
                    .filter_map(|m| text.find(m))
                    .min()
                    .map_or(text.as_str(), |at| &text[..at]);
                let shown = path.strip_prefix(ROOT).unwrap_or(&path).display().to_string();
                out.extend(literals(program).into_iter().map(|l| (shown.clone(), l)));
            }
        }
    }
    let mut out = Vec::new();
    walk(&std::path::Path::new(ROOT).join("src"), &mut out);
    out
}

/// The sentences of one line of Markdown. A sentence ends at ".", "!" or "?" when a space and
/// then a capital letter, a backtick, an asterisk or an opening bracket follow. A semicolon does
/// not end one.
fn sentences(line: &str) -> Vec<&str> {
    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let mut out = Vec::new();
    let mut start = 0;
    for i in 0..chars.len() {
        let (at, c) = chars[i];
        if matches!(c, '.' | '!' | '?')
            && chars.get(i + 1).is_some_and(|(_, n)| *n == ' ')
            && chars.get(i + 2).is_some_and(|(_, n)| n.is_uppercase() || matches!(n, '`' | '*' | '(' | '['))
        {
            out.push(&line[start..at + 1]);
            start = chars[i + 2].0;
        }
    }
    out.push(&line[start..]);
    out
}

/// Words that say the agent is kept from something (lower case).
const CLAIMS: [&str; 41] = [
    "never see",
    "never read",
    "never get",
    "never know",
    "never learn",
    "never hold",
    "never has",
    "cannot see",
    "cannot read",
    "cannot know",
    "cannot get",
    "cannot learn",
    "cannot access",
    "can't see",
    "can't read",
    "can not see",
    "can not read",
    "does not see",
    "does not read",
    "does not know",
    "does not get",
    "doesn't see",
    "doesn't read",
    "doesn't know",
    "do not see",
    "do not know",
    "don't see",
    "don't know",
    "but not the secret",
    "but not the lock secret",
    "but not the password",
    "hidden from the agent",
    "kept from the agent",
    "withheld from the agent",
    "not visible to the agent",
    "not readable by the agent",
    "not available to the agent",
    "has no access",
    "have no access",
    "out of the agent's reach",
    "beyond the agent's reach",
];

/// What the configuration holds that the claim could be about (lower case). A singular "a
/// database password" is not one: the passphrase's sentence ("It is not a database password,
/// and the agent never sees it.") is about the passphrase, which the configuration does not hold.
const SUBJECTS: [&str; 13] = [
    "config.json",
    "configuration",
    "secret",
    "locksecret",
    "passwords",
    "writer's password",
    "reader's password",
    "roles' password",
    "role's password",
    "accounts' password",
    "account's password",
    "connection string",
    "credentials",
];

/// What says when such a claim holds (lower case).
const CONDITIONS: [&str; 7] = ["operating-system user", "operating system user", "another machine", "other machine", "separate user", "same user", "another user account"];

/// Whether a sentence says the agent is kept from the configuration's secrets without saying
/// when that holds.
fn unconditional_claim(sentence: &str) -> bool {
    let s = sentence.to_lowercase();
    s.contains("agent") && CLAIMS.iter().any(|c| s.contains(c)) && SUBJECTS.iter().any(|w| s.contains(w)) && !CONDITIONS.iter().any(|w| s.contains(w))
}

#[test]
fn p1_3_the_claim_check_catches_the_claim_and_lets_it_pass_with_its_condition() {
    // The sentences of 19 December (commit d9d854a) that make the claim, as they are.
    for claim in [
        "- Apply and recovery take a database lock (a Postgres advisory lock) whose key is derived from the change id and a secret kept in `.chopmark/config.json`, which the agent never sees; so the agent cannot take the lock first and make an approved change fail for want of it.",
        "This is a courtesy, not a boundary: what keeps the agent from delaying an apply is that the lock key is derived with a secret the agent never sees (section 10).",
        "Fix: the key is derived from the change id together with a secret the agent never sees, kept with the configuration.",
        "The agent knows the change id but not the secret, so it cannot take the lock before an apply does.",
        "The agent cannot read the roles' passwords.",
        "Chopmark keeps the connection strings out of the agent's reach.",
    ] {
        assert!(unconditional_claim(claim), "not caught: {claim}");
    }
    // The same with the condition, and sentences that make no such claim.
    for fine in [
        "- Apply and recovery take a database lock whose key is derived from the change id and a secret kept in `.chopmark/config.json`, which an agent never sees when Chopmark runs as another operating-system user or on another machine; an agent that runs as the same user can read it.",
        "The agent knows the change id; it knows the secret too when it runs as the same operating-system user as Chopmark.",
        "It is not a database password, and the agent never sees it.",
        "In this slice, \"a script approving silently\" is stopped only as far as the passphrase stays secret from the agent: passphrase approval is the weaker mode, and passkey approval is not built yet.",
        "And a reader of `.chopmark/config.json` holds `lock_secret`, and change records carry no seal: such a local user can write any status.",
    ] {
        assert!(!unconditional_claim(fine), "caught, though it is fine: {fine}");
    }
    assert_eq!(sentences("One. Two `x`. three. (Four) five? Six"), vec!["One.", "Two `x`. three.", "(Four) five?", "Six"]);
}

#[test]
fn p1_3_no_sentence_of_readme_or_docs_says_the_agent_never_sees_the_configuration_without_saying_when() {
    // Ruling P1-3: a sentence that says the agent never sees the secret in config.json is false
    // for an agent that runs as the same operating-system user. Each such sentence says when it
    // holds (Chopmark under another operating-system user, or on another machine), or goes.
    let mut found = Vec::new();
    for (path, text) in documents() {
        for (n, line) in text.lines().enumerate() {
            for sentence in sentences(line) {
                if unconditional_claim(sentence) {
                    let shown: String = sentence.chars().take(240).collect();
                    found.push(format!("{path}:{}: {shown}", n + 1));
                }
            }
        }
    }
    assert!(found.is_empty(), "{} sentence(s) say the agent never sees the configuration's secrets, without saying when that holds:\n{}", found.len(), found.join("\n"));
}

#[test]
fn p1_3_notes_says_when_the_lock_secret_is_out_of_the_agents_reach_and_when_it_is_not() {
    // Ruling P1-3: NOTES.md's sentence "is rewritten to say when it is true (Chopmark under
    // another operating-system user, or on another machine) and when it is not". Its item is the
    // one that speaks of the advisory lock and config.json.
    let notes = std::fs::read_to_string(format!("{ROOT}/docs/NOTES.md")).expect("docs/NOTES.md");
    let items: Vec<&str> = notes.lines().filter(|l| l.contains("config.json") && l.to_lowercase().contains("advisory lock")).collect();
    assert!(!items.is_empty(), "docs/NOTES.md no longer has an item about the advisory lock and config.json");
    for item in items {
        let lower = item.to_lowercase();
        let separate = ["another operating-system user", "separate operating-system user", "another machine"].iter().any(|w| lower.contains(w));
        let same = ["same operating-system user", "same user"].iter().any(|w| lower.contains(w));
        assert!(separate && same, "this item does not say both when the secret is out of the agent's reach (another operating-system user, another machine) and when it is not (the same user):\n{item}");
    }
}

#[test]
fn p1_3_the_separate_user_guide_is_there_and_readme_and_design_link_to_it() {
    let guide = std::fs::read_to_string(format!("{ROOT}/{GUIDE}")).unwrap_or_else(|e| panic!("{GUIDE}, the guide \"Running Chopmark as a separate user\" (ruling P1-3), cannot be read: {e}"));
    assert_eq!(guide.lines().next(), Some("# Running Chopmark as a separate user"), "the guide's title");
    // What the ruling says the guide covers: macOS and Linux; what the agent keeps (the MCP
    // address and its token) and loses (the file); the review page; and what the setup does not
    // protect against (an agent with administrator rights, a container the agent controls).
    for word in ["macOS", "Linux", "MCP", "token", "config.json", "review page", "administrator", "container"] {
        assert!(guide.contains(word), "{GUIDE} does not mention {word:?}");
    }
    let readme = std::fs::read_to_string(format!("{ROOT}/README.md")).expect("README.md");
    assert!(readme.contains("](docs/SEPARATE-USER.md"), "README.md does not link to {GUIDE}");
    let design = std::fs::read_to_string(format!("{ROOT}/docs/DESIGN.md")).expect("docs/DESIGN.md");
    assert!(design.contains("](SEPARATE-USER.md"), "docs/DESIGN.md does not link to {GUIDE}");
}

// ---- the fix round after the audit (Addendum 2 of the P1 rulings) ------------------------------------

#[test]
fn b6_no_word_of_the_program_says_the_agent_never_sees_the_configuration_without_saying_when() {
    // Ruling B6 (P1A-6, P1A-13): the claim check reads the program's own words too.
    let words = program_words();
    // The reader finds the words the agent and the person get.
    for (file, sample) in [("src/mcp.rs", "Call describe first."), ("src/init_common.rs", "configuration file"), ("src/engine/words.rs", "Proposes one change to one table")] {
        assert!(words.iter().any(|(f, w)| f == file && w.contains(sample)), "the reader of the program's words did not find {sample:?} in {file}");
    }
    let mut found = Vec::new();
    for (file, text) in &words {
        for line in text.lines() {
            for sentence in sentences(line) {
                if unconditional_claim(sentence) {
                    found.push(format!("{file}: {}", sentence.chars().take(240).collect::<String>()));
                }
            }
        }
    }
    assert!(found.is_empty(), "{} of the program's sentences say the agent never sees the configuration's secrets, without saying when that holds:\n{}", found.len(), found.join("\n"));
}

/// The guide's text.
fn guide() -> String {
    std::fs::read_to_string(format!("{ROOT}/{GUIDE}")).unwrap_or_else(|e| panic!("{GUIDE} cannot be read: {e}"))
}

/// The lines of a Markdown text that are code: inside ``` fences, or indented by four spaces
/// outside a list.
fn code_lines(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        } else if fenced || (line.starts_with("    ") && !line.trim_start().starts_with("- ")) {
            out.push(line.trim());
        }
    }
    out
}

/// The sentences of a Markdown text that are not code, each with its line's sentences joined.
fn prose_sentences(text: &str) -> Vec<String> {
    let code: std::collections::HashSet<&str> = code_lines(text).into_iter().collect();
    text.lines().filter(|l| !code.contains(l.trim()) && !l.trim_start().starts_with("```")).flat_map(|l| sentences(l).into_iter().map(str::to_string)).collect()
}

/// The section of the guide whose heading holds `heading`, to the next heading of its level.
fn section(text: &str, heading: &str) -> String {
    let start = text.lines().position(|l| l.starts_with("## ") && l.to_lowercase().contains(heading)).unwrap_or_else(|| panic!("{GUIDE} has no section {heading:?}"));
    text.lines().skip(start + 1).take_while(|l| !l.starts_with("## ")).collect::<Vec<_>>().join("\n")
}

#[test]
fn b1_the_guide_runs_serve_as_a_service_of_the_separate_user() {
    // Ruling B1 (P1A-1): serve runs as a system service under the separate user, a launchd daemon
    // on macOS (UserName), a systemd unit on Linux (User=). No shell of the separate user stays open
    // in the person's terminal, and no sudo is typed at each start.
    let g = guide();
    for word in ["launchd", "UserName", "systemd", "User="] {
        assert!(g.contains(word), "{GUIDE} does not name {word:?} (ruling B1)");
    }
    for line in code_lines(&g) {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let runs_sudo = tokens.iter().any(|t| *t == "sudo" || *t == "/usr/bin/sudo");
        assert!(!(runs_sudo && tokens.iter().any(|t| matches!(*t, "-i" | "-s" | "--login" | "--shell" | "-iu" | "-ui"))), "{GUIDE} opens a shell as another user: {line}");
        assert!(!(tokens.first() == Some(&"su") || tokens.windows(2).any(|w| w[0].ends_with("sudo") && w[1] == "su")), "{GUIDE} opens a shell with su: {line}");
    }
    let lower = g.to_lowercase();
    for gone in ["leave it running", "open a shell as the new user", "shell of the new user", "open the new user's shell"] {
        assert!(!lower.contains(gone), "{GUIDE} still tells the person to keep a shell of the separate user ({gone:?})");
    }
}

#[test]
fn b1_the_one_time_setup_is_done_in_a_plain_terminal_with_sudo_by_its_full_path() {
    // Ruling B1: the setup is done in a plain terminal window, not in tmux, screen or a terminal
    // other programs can script, and calls /usr/bin/sudo by its full path; one sentence each says
    // why (the checks for "why" look for its words: a guard, not a proof).
    let g = guide();
    assert!(g.contains("/usr/bin/sudo"), "{GUIDE} does not call /usr/bin/sudo by its full path");
    for line in code_lines(&g) {
        assert!(!line.split_whitespace().any(|t| t == "sudo"), "{GUIDE} calls sudo by its name, not /usr/bin/sudo: {line}");
    }
    let prose = prose_sentences(&g);
    let tmux = prose.iter().find(|s| s.contains("tmux") && s.contains("screen")).unwrap_or_else(|| panic!("{GUIDE} does not name tmux and screen"));
    assert!(["type", "read", "script", "control"].iter().any(|w| tmux.to_lowercase().contains(w)), "the sentence on tmux and screen does not say why: {tmux}");
    assert!(
        prose.iter().any(|s| s.to_lowercase().contains("full path") && ["fake", "$path", "startup", "replace", "instead", "another program"].iter().any(|w| s.to_lowercase().contains(w))),
        "{GUIDE} does not say why sudo is called by its full path"
    );
}

#[test]
fn b1_on_macos_the_separate_user_is_a_role_account_with_no_password_login() {
    // Ruling B1 (P1A-14): sysadminctl ... -roleAccount, with no password login.
    let g = guide();
    let add: Vec<&str> = code_lines(&g).into_iter().filter(|l| l.contains("sysadminctl") && l.contains("-addUser")).collect();
    assert!(!add.is_empty(), "{GUIDE} makes no user with sysadminctl -addUser");
    for line in add {
        assert!(line.contains("-roleAccount"), "the macOS user is not a role account: {line}");
        assert!(!line.contains("-password"), "the macOS role account is given a password: {line}");
    }
}

#[test]
fn b1_the_guide_lists_the_new_things_it_does_not_protect_against() {
    // Ruling B1: an agent that can type into or read a terminal in which the person acts as the
    // separate user or types an administrator password; one that changes the person's shell
    // startup files to catch that password; one that is itself an administrator.
    let s = section(&guide(), "does not protect against").to_lowercase();
    assert!(s.contains("terminal") && (s.contains("type into") || s.contains("types into")) && s.contains("read"), "no item for an agent that can type into or read a terminal");
    assert!(s.contains("startup file"), "no item for an agent that changes the shell's startup files");
    assert!(s.contains("administrator"), "no item for an agent that is an administrator");
    assert!(s.contains("container"), "the item for a container the agent controls is gone");
}

#[test]
fn b1_another_machine_is_the_real_boundary_said_once_near_the_top() {
    let g = guide();
    let said: Vec<String> = prose_sentences(&g).into_iter().filter(|s| s.contains("real boundary")).collect();
    assert_eq!(said.len(), 1, "{GUIDE} says \"real boundary\" {} times, not once: {said:?}", said.len());
    assert!(said[0].contains("another machine") && said[0].to_lowercase().contains("separate user"), "the sentence does not say a separate user raises the bar and another machine is the real boundary: {}", said[0]);
    let at = g.find("real boundary").unwrap();
    let first_step = g.find("\n## 1.").unwrap_or_else(|| panic!("{GUIDE} has no step 1"));
    assert!(at < first_step, "the sentence comes after the first step, not near the top");
}

#[test]
fn b8_w7_the_guide_states_no_sudo_timing_as_a_fact_says_sudo_k_ends_it_and_the_setup_ends_with_sudo_k() {
    // Ruling W7 of the guide's rulings (it replaces B8's two defaults): the time sudo remembers
    // the password cannot be read from every sudo program a current system ships (sudo-rs), so
    // the guide says that it differs and states no number of minutes; it says that sudo -k ends it
    // at once, and the setup ends with sudo -k, as before.
    let g = guide();
    let prose = prose_sentences(&g);
    let remembers: Vec<&String> = prose.iter().filter(|s| s.contains("sudo remembers your password")).collect();
    assert!(!remembers.is_empty(), "{GUIDE} does not say that sudo remembers the password");
    assert!(
        prose.iter().any(|s| s.contains("How long depends on the sudo program and its settings") && s.contains("differs between systems")),
        "{GUIDE} does not say that how long sudo remembers it differs between systems"
    );
    for s in prose.iter().filter(|s| s.contains("sudo") && s.contains("minute")) {
        panic!("{GUIDE} states a sudo timing as a fact of the system: {s}");
    }
    assert!(prose.iter().any(|s| s.contains("sudo -k") && s.contains("ends it at once")), "{GUIDE} does not say that sudo -k ends it at once");
    assert!(code_lines(&g).iter().any(|l| l.split_whitespace().collect::<Vec<_>>().windows(2).any(|w| w[0].ends_with("sudo") && w[1] == "-k")), "the setup does not end with sudo -k");
}

#[test]
fn b3_the_migration_step_asks_for_a_new_passphrase_and_ends_the_roles_sessions() {
    // Ruling B3 (P1A-3): choose a new passphrase (the stored form of the old one may have been
    // read); on Postgres, end the two roles' open sessions after init, with the exact statement and
    // who can run it; MySQL's init --replace ends them itself.
    let g = guide();
    assert!(g.to_lowercase().contains("new passphrase"), "{GUIDE}'s migration step does not ask for a new passphrase");
    assert!(
        code_lines(&g).iter().any(|l| l.contains("pg_terminate_backend") && l.contains("pg_stat_activity") && l.contains("usename")),
        "{GUIDE} does not give the statement that ends the roles' sessions on Postgres"
    );
    let prose = prose_sentences(&g);
    assert!(prose.iter().any(|s| s.contains("superuser") || s.contains("pg_signal_backend")), "{GUIDE} does not say who can end the roles' sessions");
    assert!(prose.iter().any(|s| s.contains("MySQL") && s.contains("--replace") && (s.contains("session") || s.contains("connection"))), "{GUIDE} does not say that MySQL's init --replace ends the sessions itself");
}

#[test]
fn b3_only_guess_through_the_review_page_carries_its_condition() {
    // Ruling B3: "the agent can only guess through the review page" holds only for a passphrase
    // that was never stored where the agent could read it, and says so.
    for (path, text) in documents() {
        for (n, line) in text.lines().enumerate() {
            for s in sentences(line) {
                if s.contains("only guess") {
                    assert!(s.contains("never") && s.contains("stored"), "{path}:{}: the sentence lacks its condition (a passphrase never stored where the agent could read it): {s}", n + 1);
                }
            }
        }
    }
}

#[test]
fn b4_no_doc_claims_other_calls_go_on_unharmed_and_notes_says_when_to_restart_serve() {
    // Ruling B4 (P1A-4): after a panic in a tool call nothing is known about later calls (a
    // poisoned lock makes each of them end the same way). NOTES says: if every later call ends
    // the same way, restart serve.
    let mut found = Vec::new();
    for (path, text) in documents() {
        for (n, line) in text.lines().enumerate() {
            for s in sentences(line) {
                let lower = s.to_lowercase();
                if lower.contains("call") && ["not affected", "not disturbed", "unaffected"].iter().any(|w| lower.contains(w)) {
                    found.push(format!("{path}:{}: {}", n + 1, s.chars().take(240).collect::<String>()));
                }
            }
        }
    }
    assert!(found.is_empty(), "sentences that say other calls are not affected:\n{}", found.join("\n"));
    let notes = std::fs::read_to_string(format!("{ROOT}/docs/NOTES.md")).expect("docs/NOTES.md");
    assert!(
        notes.lines().flat_map(sentences).any(|s| {
            let lower = s.to_lowercase();
            lower.contains("restart") && lower.contains("serve") && ["every later call", "each later call", "same way"].iter().any(|w| lower.contains(w))
        }),
        "docs/NOTES.md does not say to restart serve if every later call ends the same way"
    );
}

// ---- the guide, after the auditor's re-check (Addendum 5 of the P1 rulings) --------------------------

/// The guide's command lines: its code lines, and each inline code span of its prose that holds
/// `sudo`.
fn command_lines(text: &str) -> Vec<String> {
    let code = code_lines(text);
    let mut out: Vec<String> = code.iter().map(|l| l.to_string()).collect();
    let code: std::collections::HashSet<&str> = code.into_iter().collect();
    for line in text.lines().filter(|l| !code.contains(l.trim()) && !l.trim_start().starts_with("```")) {
        out.extend(line.split('`').skip(1).step_by(2).filter(|span| span.split_whitespace().any(|t| t == "sudo" || t.ends_with("/sudo"))).map(str::to_string));
    }
    out
}

/// sudo's options that take a value, which is not the command.
const SUDO_VALUE_OPTIONS: [&str; 10] = ["-u", "-g", "-U", "-C", "-D", "-h", "-p", "-r", "-t", "-T"];

#[test]
fn e1_every_command_under_sudo_has_its_full_path_and_curl_reads_no_startup_file() {
    // Ruling E1 (P1A-16): every command run under sudo is called by its full path, and curl with
    // -q as its first option, so that nothing of the person's PATH or startup files is used.
    let g = guide();
    let mut found = Vec::new();
    for line in command_lines(&g) {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        for (i, t) in tokens.iter().enumerate() {
            if *t == "sudo" || t.ends_with("/sudo") {
                let mut j = i + 1;
                while tokens.get(j).is_some_and(|o| o.starts_with('-')) {
                    j += if SUDO_VALUE_OPTIONS.contains(&tokens[j]) { 2 } else { 1 };
                }
                if let Some(command) = tokens.get(j)
                    && !command.starts_with('/')
                {
                    found.push(format!("{command} is not called by its full path under sudo: {line}"));
                }
            }
            if (*t == "curl" || t.ends_with("/curl")) && tokens.get(i + 1) != Some(&"-q") {
                found.push(format!("curl's first option is not -q: {line}"));
            }
        }
    }
    assert!(found.is_empty(), "{GUIDE}, ruling E1:\n{}", found.join("\n"));
    assert!(
        prose_sentences(&g).iter().any(|s| s.contains("full path") && s.contains("-q")),
        "{GUIDE} does not say, in one sentence, why every command under sudo has its full path and curl has -q"
    );
    let limits = section(&g, "does not protect against");
    assert!(limits.contains("PATH") && ["earlier", "before", "first"].iter().any(|w| limits.contains(w)), "the list of limits does not name a program placed earlier in the person's PATH");
}

#[test]
fn e2_the_guide_opens_with_the_notice_of_what_has_been_run() {
    // Ruling E2, reworded by ruling W9 of the separate-user guide and ruling R7 of the owner's
    // decisions (21 December 2026): a notice that is true whatever a single run shows. The Linux
    // steps are run from start to end by a job of this repository's CI on every push, with the
    // script named; the macOS steps have not yet been run by a person.
    let g = guide();
    let top = &g[..g.find("\n## ").unwrap_or(g.len())];
    for said in [
        "The Linux steps of this guide are run from start to end by a job of this repository's CI on every push, with the script `tools/separate-user-linux.sh`.",
        "The macOS steps have not yet been run by a person.",
    ] {
        assert!(top.contains(said), "{GUIDE}'s opening lacks the notice sentence {said:?}");
    }
    for old in ["They have not yet been run end to end on a real machine.", "This notice is removed when they have been."] {
        assert!(!top.contains(old), "{GUIDE}'s opening still has the notice of before W9: {old:?}");
    }
    // The script it names is there, and the CI job runs it.
    assert!(std::path::Path::new(&format!("{}/tools/separate-user-linux.sh", env!("CARGO_MANIFEST_DIR"))).exists(), "tools/separate-user-linux.sh is not there");
    let ci = std::fs::read_to_string(format!("{}/.github/workflows/ci.yml", env!("CARGO_MANIFEST_DIR"))).expect("the CI workflow can be read");
    assert!(ci.contains("run: tools/separate-user-linux.sh"), "no CI job runs tools/separate-user-linux.sh");
}

#[test]
fn e3_the_mysql_sentence_reads_as_ruled() {
    let g = guide();
    assert!(g.contains("`init --replace` ends the accounts' sessions, then drops the accounts and makes them again."), "{GUIDE} does not hold E3's sentence");
}

#[test]
fn e4_the_guide_says_the_macos_log_is_readable_by_every_user_and_not_rotated() {
    let prose = prose_sentences(&guide());
    assert!(prose.iter().any(|s| s.contains("log") && s.contains("readable") && s.contains("every user")), "{GUIDE} does not say the log is readable by every user of the machine");
    assert!(
        prose.iter().any(|s| s.contains("log") && ["not rotated", "does not rotate", "never rotated"].iter().any(|w| s.contains(w))),
        "{GUIDE} does not say the log is not rotated"
    );
}
