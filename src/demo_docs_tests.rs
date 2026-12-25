// The words about `chopmark demo` (ruling R-DEMO-14): the README's "Try it", the interface's
// contract, the limits in NOTES, and the CHANGELOG. Written before the build. They read files only;
// the behaviour is pinned by conformance/test/demo*.test.ts and src/demo.rs.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The part of a Markdown file from the first heading (of any level) that `is` accepts to the next
/// heading of its level or a higher one, code blocks left alone; None when there is no such heading.
fn part(text: &str, is: impl Fn(&str) -> bool) -> Option<String> {
    let mut out: Option<(usize, Vec<&str>)> = None;
    let mut code = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            code = !code;
        }
        let level = line.chars().take_while(|c| *c == '#').count();
        let heading = !code && level > 0 && line[level..].starts_with(' ');
        match &mut out {
            Some((own, _)) if heading && level <= *own => break,
            Some((_, lines)) => lines.push(line),
            None if heading && is(line[level..].trim()) => out = Some((level, vec![line])),
            None => {}
        }
    }
    out.map(|(_, lines)| lines.join("\n"))
}

/// The README's "Try it".
fn try_it() -> String {
    part(&read("README.md"), |h| h == "Try it").expect("README.md has no part \"Try it\"")
}

/// The interface's part about the command.
fn interface() -> String {
    part(&read("docs/INTERFACE.md"), |h| h.contains("chopmark demo")).expect("docs/INTERFACE.md has no part whose heading names `chopmark demo`")
}

/// Whether one sentence (or table row) of the text holds a word of every group, in any letter case.
fn says(text: &str, groups: &[&[&str]]) -> bool {
    text.lines().flat_map(|line| line.split(". ")).any(|sentence| {
        let sentence = sentence.to_lowercase();
        groups.iter().all(|group| group.iter().any(|word| sentence.contains(word)))
    })
}

#[test]
fn demo_d1_the_readme_has_try_it_above_install_with_the_command() {
    let readme = read("README.md");
    let part = try_it();
    let at = |heading: &str| readme.lines().position(|l| l == heading).unwrap_or_else(|| panic!("README.md has no line {heading:?}"));
    assert!(at("## Try it") < at("## Install"), "\"Try it\" is not above \"Install\"");
    assert!(part.lines().any(|l| l.trim() == "npx -y chopmark demo"), "the command does not stand alone on a line: {part}");
}

#[test]
fn demo_d2_try_it_says_where_to_run_it_and_not_through_an_agent() {
    let part = try_it();
    assert!(says(&part, &[&["run it"], &["folder you trust"]]), "it does not say to run it from a folder you trust: {part}");
    assert!(says(&part, &[&["yourself"], &["not through your agent"]]), "it does not say to run it yourself, not through your agent: {part}");
    assert!(says(&part, &[&["postgres"], &["needs", "on your machine", "on the machine", "installed"]]), "it does not say that Postgres programs must be there: {part}");
}

#[test]
fn demo_d3_try_it_promises_no_time() {
    // No figure was measured, so none is given.
    let part = try_it().to_lowercase();
    for word in ["second", "minute", "instant"] {
        assert!(!part.contains(word), "\"Try it\" says {word:?}: {part}");
    }
}

#[test]
fn demo_d4_the_interface_describes_the_command_its_options_and_its_ports() {
    let text = read("docs/INTERFACE.md");
    let usage = part(&text, |h| h == "1. Command line").expect("docs/INTERFACE.md has no part \"1. Command line\"");
    let block = usage.split("```").nth(1).unwrap_or_default().to_string();
    assert!(block.lines().any(|l| l.starts_with("chopmark demo ") && l.contains("--pg-bin") && l.contains("--port")), "the usage block has no line for it: {block}");
    let part = interface();
    for fact in ["--pg-bin", "--port", "7421", "7430", "SIGINT", "SIGTERM", "SIGHUP"] {
        assert!(part.contains(fact), "the part about the demo does not name {fact}");
    }
}

#[test]
fn demo_d5_the_interface_says_what_the_demo_touches_and_what_it_does_not() {
    let part = interface();
    for (what, groups) in [
        ("one private folder in the temporary folder, mode 0700", &[&["0700"][..], &["temporary folder"][..]][..]),
        ("no CHOPMARK_ or PG variable is passed on", &[&["chopmark_"], &["pg"], &["remove", "take", "drop", "without", "never"]]),
        ("the database has no TCP port", &[&["socket"], &["tcp", "network"]]),
        ("the current folder is not touched", &[&["current folder"], &["not", "never", "nothing"]]),
        ("no agent's settings are touched", &[&["agent"], &["settings"], &["not", "never", "nothing", "no "]]),
        ("what a killed demo leaves is removed by the next one", &[&["next"], &["marker"], &["lock"]]),
    ] {
        assert!(says(&part, groups), "the part about the demo does not say: {what}");
    }
}

#[test]
fn demo_d6_the_interface_lists_the_refusals() {
    let part = interface();
    for (what, groups) in [
        ("root", &[&["root"][..]][..]),
        ("no Postgres programs", &[&["initdb"], &["pg_ctl"], &["postgres"]]),
        ("a version older than 14", &[&["older than 14", "before 14", "14 or later"]]),
        ("no terminal", &[&["terminal"], &["passphrase"]]),
        ("a temporary folder in a git repository", &[&["temporary folder"], &["git repository"]]),
        ("all ports in use", &[&["7421"], &["7430"], &["in use", "busy", "taken"]]),
        ("other options, a usage error", &[&["usage error"], &["--dir"]]),
    ] {
        assert!(says(&part, groups), "the part about the demo does not name this refusal: {what}");
    }
}

#[test]
fn demo_d7_notes_states_the_limits() {
    let notes = read("docs/NOTES.md");
    let about: Vec<&str> = notes.lines().filter(|l| l.contains("chopmark demo")).collect();
    assert!(!about.is_empty(), "docs/NOTES.md does not name `chopmark demo`");
    let about = about.join("\n");
    assert!(says(&about, &[&["postgres"], &["programs"], &["machine"]]), "it does not say that the Postgres programs must be on the machine: {about}");
    assert!(says(&about, &[&["agent"], &["same user", "same operating-system user"]]), "it does not say that the agent runs as the same user: {about}");
}

#[test]
fn demo_d8_the_changelog_has_it_under_added_in_the_unreleased_part() {
    // The unreleased part is all that stands above the newest release's heading ("## 0.4.1 ...").
    let log = read("CHANGELOG.md");
    let end = log.match_indices("\n## ").map(|(at, _)| at + 1).find(|at| log[*at + 3..].starts_with(|c: char| c.is_ascii_digit())).expect("CHANGELOG.md has no release");
    let added = part(&log[..end], |h| h.to_lowercase().contains("added")).expect("the unreleased part of CHANGELOG.md has no heading for what was added");
    assert!(added.contains("chopmark demo"), "{added}");
}

// Round two (rulings R2-LEFT-1 to R2-EMPTY-1): sentences a reviewer found stronger than what the
// command did. Each of these holds a sentence to what the command must do now.

/// Section 37 of the design.
fn design() -> String {
    part(&read("docs/DESIGN.md"), |h| h.starts_with("37.")).expect("docs/DESIGN.md has no section 37")
}

#[test]
fn demo_d9_the_interface_says_when_a_folder_is_left_and_what_is_never_followed() {
    let part = interface();
    for (what, groups) in [
        ("a folder with a link on the way to its cluster or data directory is named and left", &[&["link"][..], &["cluster", "data directory"], &["left", "leave"]][..]),
        ("what it reads there is a plain file of a limited size", &[&["plain file"], &["size", "large", "larger", "bytes", "kib", "mib"]]),
        ("an empty folder with a demo's name is removed", &[&["empty"], &["remove"]]),
        ("the folder that is removed is the one that was checked", &[&["removes the folder it checked"], &["holds open"]]),
        ("the look comes before each entry directly in it", &[&["before each entry directly in it"], &["still stands"]]),
        ("a subfolder that was begun is finished", &[&["subfolder"], &["begun"], &["finished"]]),
        ("a folder with something a demo does not make is named and left, whole", &[&["name that a demo does not make"], &["named and left"], &["nothing in it is removed"]]),
    ] {
        assert!(says(&part, groups), "the part about the demo does not say: {what}");
    }
}

#[test]
fn demo_d10_the_interface_and_the_design_say_how_a_process_is_known() {
    // By the words it was started with: never by the folder it works in, nor by a number in a file.
    for (path, text) in [("docs/INTERFACE.md", interface()), ("docs/DESIGN.md", design())] {
        assert!(says(&text, &[&["words it was started with", "started with"], &["process", "postgres"]]), "{path} does not say that a process is known by the words it was started with");
        assert!(says(&text, &[&["folder it works in", "working folder"], &["never", "not"]]), "{path} does not say that the folder a process works in proves nothing");
    }
}

#[test]
fn demo_d11_the_design_says_how_a_folder_is_removed() {
    let text = design();
    assert!(says(&text, &[&["inode"], &["device"]]), "section 37 does not say that the folder removed is the one checked, by device and inode");
    assert!(says(&text, &[&["link"], &["never follow", "not follow", "follows no", "without following"]]), "section 37 does not say that a removal follows no link");
    // Round three: not before every entry, and not every link leaves the folder.
    assert!(says(&text, &[&["before each entry directly in the folder"], &["device"], &["inode"]]), "section 37 does not say before which entries it looks");
    assert!(says(&text, &[&["subfolder"], &["begun"], &["finished"]]), "section 37 does not say that a subfolder already begun is finished");
    assert!(says(&text, &[&["link deeper down"], &["removed as a link"]]), "section 37 does not say what becomes of a link deeper down");
    assert!(says(&text, &[&["link in place of one of them"], &["named and left"], &["another name"]]), "section 37 does not say when a folder is left");
}

#[test]
fn demo_d12_the_interface_says_what_path_a_child_gets() {
    let part = interface();
    assert!(says(&part, &[&["path"], &["/usr/bin"], &["/usr/sbin"], &["postgres"]]), "the part about the demo does not say that what it starts gets a PATH of the Postgres folder and the system's own folders");
}

#[test]
fn demo_d13_the_documents_say_what_becomes_of_shared_memory() {
    // "Removes everything" is true of files and processes; this is the one thing outside the folder.
    assert!(says(&interface(), &[&["shared memory"], &["remove"]]), "docs/INTERFACE.md does not say that the demo removes its Postgres's shared memory");
    let notes = read("docs/NOTES.md");
    let about: Vec<&str> = notes.lines().filter(|l| l.contains("chopmark demo")).collect();
    assert!(says(&about.join("\n"), &[&["shared memory"], &["killed", "sigkill"]]), "docs/NOTES.md does not say what a killed demo leaves in shared memory");
}

#[test]
fn demo_d15_the_documents_say_what_to_do_with_a_version_managers_shims() {
    for (path, text) in [("docs/INTERFACE.md", interface()), ("docs/NOTES.md", read("docs/NOTES.md"))] {
        assert!(text.contains("shims of a version manager") && text.contains("`pg_config --bindir`"), "{path} does not say it");
    }
}

#[test]
fn demo_d14_the_interface_says_that_a_postgres_that_does_not_answer_is_passed_over() {
    let part = interface();
    assert!(says(&part, &[&["version"], &["seconds"], &["passed over", "passes over", "left out", "skipped"]]), "the part about the demo does not say what happens when `postgres --version` gives no answer");
}
