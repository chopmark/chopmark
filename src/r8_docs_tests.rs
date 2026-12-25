// Ruling R8 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md): MySQL ships
// inside the 0.4.0 download as an opt-in preview. The parts that read the repository's own files:
// the release build, the docs, the listing files and the npm package, and CI. They read files only.
// The builder declares this module in main.rs, beside the other docs tests:
// `#[cfg(test)] mod r8_docs_tests;`.
//
// What the binary says is pinned elsewhere: init's notice and the help line by the conformance
// suite (preview-notice.test.ts on both engines, with the words in conformance/test/helpers/build.ts),
// the help line also by `cli::tests::help_fits_80_columns_and_names_the_program_as_it_was_started`.
//
// A build from source without the cargo feature still serves Postgres alone, and a sentence that
// says so may stay; what may not stay is a sentence that says the download, the npm packages or
// the release are without MySQL.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The part of a Markdown file from the heading line that starts with `heading` to the next heading
/// of the same level (or the end), as in m7_docs_tests.
fn section(path: &str, heading: &str) -> String {
    let text = read(path);
    let level = heading.chars().take_while(|c| *c == '#').count();
    let start = text.lines().position(|l| l.starts_with(heading)).unwrap_or_else(|| panic!("{path} has no heading starting {heading:?}"));
    let marker = format!("{} ", "#".repeat(level));
    text.lines().skip(start).enumerate().take_while(|(i, l)| *i == 0 || !l.starts_with(&marker)).map(|(_, l)| l).collect::<Vec<_>>().join("\n")
}

/// The CHANGELOG's section for this build's release (from its heading, `## Unreleased` or
/// `## <version> (<date>)`, to the next "## "), found as p2_docs_tests finds it.
fn this_release() -> String {
    let log = read("CHANGELOG.md");
    let start = crate::p2_docs_tests::this_release_start(&log);
    let heading = log[start..].lines().next().unwrap_or_default();
    section("CHANGELOG.md", heading)
}

/// The CHANGELOG's section for release 0.4.0, the release this ruling is of.
fn release_040() -> String {
    let log = read("CHANGELOG.md");
    let start = crate::p2_docs_tests::release_040_start(&log);
    let heading = log[start..].lines().next().unwrap_or_default();
    section("CHANGELOG.md", heading)
}

/// The sentences of a Markdown text: each line on its own (a heading, a bullet, a paragraph),
/// cut after a full stop, question or exclamation mark that a space follows.
fn sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let mut current = String::new();
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            current.push(c);
            if matches!(c, '.' | '?' | '!') && chars.peek().is_none_or(|n| n.is_whitespace()) {
                if !current.trim().is_empty() {
                    out.push(current.trim().to_string());
                }
                current.clear();
            }
        }
        if !current.trim().is_empty() {
            out.push(current.trim().to_string());
        }
    }
    out
}

/// Whether a text names a release's status as a preview ("(preview)", "is a preview", "as an opt-in
/// preview", "in preview", "MySQL preview"), and not the preview of a change, which every engine runs.
fn names_a_preview(text: &str) -> bool {
    let t = text.to_lowercase();
    ["(preview)", "is a preview", "is an opt-in preview", "as a preview", "as an opt-in preview", "in preview", "mysql preview", "a preview of mysql"].iter().any(|w| t.contains(w))
}

/// Whether a sentence says that MySQL is a preview.
fn says_mysql_preview(sentence: &str) -> bool {
    sentence.contains("MySQL") && names_a_preview(sentence)
}

/// What init says on a MySQL connection before it asks for apply (the conformance helpers'
/// MYSQL_PREVIEW), as INTERFACE quotes it.
const PREVIEW: [&str; 2] = ["MySQL support in this release is a preview.", "Its limits are written in docs/NOTES.md and at https://chopmark.dev/docs/mysql/."];

/// The help text's last line on a build with MySQL support, and on one without.
const SUPPORTED_WITH_MYSQL: &str = "Databases this build supports: PostgreSQL, MySQL (preview).";
const SUPPORTED_POSTGRES_ONLY: &str = "Databases this build supports: PostgreSQL.";

/// Words that say the release, its download or its npm packages are without MySQL, or that MySQL
/// is out of the build people get: false once R8 is built.
const GONE: [&str; 7] = [
    "not in the released download",
    "not in the release download",
    "The npm packages and the downloads on the GitHub release are the default build",
    "are the default build, without MySQL",
    "the downloads on the GitHub release are the default build",
    "MySQL is built only with",
    "it is not released",
];

#[test]
fn r8_01_the_release_build_is_made_with_mysql_support() {
    let script = read("tools/build-release.sh");
    let builds: Vec<&str> = script.lines().map(str::trim).filter(|l| l.starts_with("cargo build")).collect();
    assert!(!builds.is_empty(), "tools/build-release.sh runs no cargo build");
    for line in &builds {
        assert!(line.contains("--release") && line.contains("--locked"), "tools/build-release.sh: {line}");
        // `--features mysql`, or a list of features that holds mysql (`--features postgres,mysql`).
        let features = line.split_whitespace().skip_while(|w| *w != "--features").nth(1).unwrap_or("");
        assert!(features.trim_matches('"').split(',').any(|f| f == "mysql"), "tools/build-release.sh builds without the mysql feature: {line}");
    }
    // Every release target is built by it.
    assert!(read("tools/release-target.sh").lines().any(|l| l.trim() == "tools/build-release.sh"), "tools/release-target.sh does not build with tools/build-release.sh");
}

#[test]
fn r8_02_the_docs_say_mysql_is_in_the_download_as_a_preview() {
    // README, NOTES (its status block and its MySQL section), INTERFACE and the CHANGELOG's section
    // for 0.4.0 each say it.
    for (place, text) in [
        ("README.md", read("README.md")),
        ("docs/NOTES.md, Status of this build", section("docs/NOTES.md", "## Status of this build")),
        ("docs/NOTES.md, MySQL", section("docs/NOTES.md", "## MySQL")),
        ("docs/INTERFACE.md", read("docs/INTERFACE.md")),
        ("CHANGELOG.md, 0.4.0", release_040()),
    ] {
        assert!(sentences(&text).iter().any(|s| says_mysql_preview(s)), "{place}: no sentence says that MySQL is a preview");
    }
    // NOTES' and the CHANGELOG's headings on MySQL say preview, and not that it is out of the default build.
    let heading = read("docs/NOTES.md").lines().find(|l| l.starts_with("## MySQL")).expect("NOTES has a MySQL section").to_string();
    assert!(names_a_preview(&heading) && !heading.contains("not in the default build"), "NOTES' MySQL heading: {heading}");
    let log = release_040();
    let headings: Vec<&str> = log.lines().filter(|l| l.starts_with('#') && l.contains("MySQL")).collect();
    assert!(headings.iter().any(|h| names_a_preview(h)), "the CHANGELOG's section for 0.4.0 has no MySQL heading that says preview: {headings:?}");
    assert!(!headings.iter().any(|h| h.contains("not in the default build")), "the CHANGELOG's MySQL heading still says not in the default build: {headings:?}");
    // The release's notes do not say the build people get has no MySQL code.
    assert!(!log.contains("the default build is unchanged and has no MySQL code"), "the CHANGELOG's section for 0.4.0 still says the default build is unchanged and has no MySQL code");
}

#[test]
fn r8_03_no_doc_says_the_download_is_without_mysql() {
    for (place, text) in [
        ("README.md", read("README.md")),
        ("docs/NOTES.md", read("docs/NOTES.md")),
        ("docs/INTERFACE.md", read("docs/INTERFACE.md")),
        ("docs/DESIGN.md", read("docs/DESIGN.md")),
        ("CHANGELOG.md, 0.4.0", release_040()),
        ("CHANGELOG.md, this build's release", this_release()),
    ] {
        for words in GONE {
            assert!(!text.contains(words), "{place} still says {words:?}");
        }
        for s in sentences(&text) {
            // A sentence on the npm packages or the release's downloads never says they are without
            // MySQL. A sentence on a build from source without the feature may say that build is.
            let about_download = s.contains("npm package") || s.contains("download") || s.contains("GitHub release");
            let without = s.contains("have no MySQL code") || s.contains("has no MySQL code") || s.contains("without MySQL:") || s.contains("without MySQL,") || s.contains("are the default build");
            assert!(!(about_download && without && !s.contains("from source")), "{place} says the download is without MySQL: {s}");
            // The help line of a build without MySQL support is quoted only of such a build.
            if s.contains(SUPPORTED_POSTGRES_ONLY) {
                assert!(s.contains("without"), "{place} quotes the Postgres-only help line as if it were the download's: {s}");
            }
        }
    }
}

#[test]
fn r8_04_the_docs_quote_what_the_binary_says() {
    // The help line of the build in the download, in NOTES and INTERFACE (and DESIGN, which quotes it).
    for doc in ["docs/NOTES.md", "docs/INTERFACE.md", "docs/DESIGN.md"] {
        assert!(read(doc).contains(&format!("`{SUPPORTED_WITH_MYSQL}`")), "{doc} does not quote `{SUPPORTED_WITH_MYSQL}`");
    }
    // init's notice on MySQL, in INTERFACE where init's text is described, and in NOTES' MySQL section.
    let interface = read("docs/INTERFACE.md");
    let notes = section("docs/NOTES.md", "## MySQL");
    for sentence in PREVIEW {
        assert!(interface.contains(sentence), "docs/INTERFACE.md does not quote init's notice: {sentence:?}");
    }
    // NOTES' MySQL section is where the limits are written: it says the address of them too.
    assert!(notes.contains("https://chopmark.dev/docs/mysql/"), "NOTES' MySQL section does not name https://chopmark.dev/docs/mysql/");
}

/// The description of a listing file or of the npm package, from its JSON.
fn description(path: &str) -> String {
    let value: serde_json::Value = serde_json::from_str(&read(path)).unwrap_or_else(|e| panic!("{path} is not JSON: {e}"));
    value.get("description").and_then(|d| d.as_str()).unwrap_or_else(|| panic!("{path} has no description")).to_string()
}

#[test]
fn r8_05_the_listing_files_and_the_npm_package_name_postgres_and_mysql_as_a_preview() {
    for path in ["server.json", "gemini-extension.json", "plugins/claude/.claude-plugin/plugin.json", "plugins/cursor/.cursor-plugin/plugin.json", "npm/chopmark/package.json"] {
        let d = description(path);
        let postgres = d.find("Postgres").unwrap_or_else(|| panic!("{path}: the description does not name Postgres: {d}"));
        let mysql = d.find("MySQL").unwrap_or_else(|| panic!("{path}: the description does not name MySQL: {d}"));
        assert!(postgres < mysql, "{path}: the description names MySQL before Postgres: {d}");
        // "MySQL (preview)", "MySQL as a preview", "a preview of MySQL": said close to MySQL.
        let near: String = d.char_indices().filter(|(i, _)| i.abs_diff(mysql) <= 30).map(|(_, c)| c).collect();
        assert!(names_a_preview(&near), "{path}: the description does not say MySQL is a preview: {d}");
    }
    // The MCP registry takes a description of at most 100 characters (its server.schema.json).
    let d = description("server.json");
    assert!(d.chars().count() <= 100, "server.json: the description is {} characters, more than the registry's 100: {d}", d.chars().count());
}

/// The commands of the CI workflow: every line, without a leading `- `, `run:` or `run: |`.
fn ci_commands() -> Vec<String> {
    read(".github/workflows/ci.yml")
        .lines()
        .map(|l| l.trim().trim_start_matches("- ").trim_start_matches("run:").trim().to_string())
        .filter(|l| !l.starts_with('#'))
        .collect()
}

fn features_of(command: &str) -> Vec<String> {
    let words: Vec<&str> = command.split_whitespace().collect();
    let mut out = Vec::new();
    for (i, w) in words.iter().enumerate() {
        if let Some(list) = w.strip_prefix("--features=") {
            out.extend(list.trim_matches('"').split(',').map(str::to_string));
        } else if (*w == "--features" || *w == "-F") && i + 1 < words.len() {
            out.extend(words[i + 1].trim_matches('"').split(',').map(str::to_string));
        } else if *w == "--all-features" {
            out.push("mysql".into());
        }
    }
    out
}

#[test]
fn r8_06_ci_runs_the_unit_tests_with_and_without_mysql_and_builds_the_binary_without_it_for_my_init_06() {
    let commands = ci_commands();
    let tests: Vec<&String> = commands.iter().filter(|c| c.starts_with("cargo test")).collect();
    assert!(tests.iter().all(|c| c.contains("--locked")), "a cargo test of CI without --locked: {tests:?}");
    assert!(tests.iter().any(|c| features_of(c).is_empty()), "CI runs no cargo test without the mysql feature: {tests:?}");
    assert!(tests.iter().any(|c| features_of(c).iter().any(|f| f == "mysql")), "CI runs no cargo test with the mysql feature: {tests:?}");
    // The build without MySQL support, for MY-INIT-06 and MY-R8-04: a release build without the
    // feature, and the MySQL job told where it is.
    let builds: Vec<&String> = commands.iter().filter(|c| c.starts_with("cargo build")).collect();
    assert!(builds.iter().all(|c| c.contains("--locked")), "a cargo build of CI without --locked: {builds:?}");
    assert!(builds.iter().any(|c| c.contains("--release") && !features_of(c).iter().any(|f| f == "mysql")), "CI makes no release build without the mysql feature, which MY-INIT-06 needs: {builds:?}");
    let ci = read(".github/workflows/ci.yml");
    assert!(ci.contains("CHOPMARK_TEST_POSTGRES_ONLY_COMMAND="), "CI does not tell the MySQL suite where the build without MySQL support is");
    // The binary the Postgres suite tests is the release build, which has MySQL support (R8).
    assert!(commands.iter().any(|c| c == "tools/build-release.sh"), "CI no longer makes the release build with tools/build-release.sh");
}
