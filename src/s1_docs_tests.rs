// Ruling S1-10 of the stdio bridge (S1-rulings-stdio-bridge.md; engines/T13/RULINGS-T13.md, section
// 8), written by the test author before the build: `chopmark help` lists the new command, exactly as
// the refactor proof's list of expected differences names it; the interface and the README gain a
// section on connecting an agent over stdio, with the exact client settings, and say that the HTTP
// form still works. They read files and the help text only.

const ROOT: &str = env!("CARGO_MANIFEST_DIR");

fn read(path: &str) -> String {
    std::fs::read_to_string(format!("{ROOT}/{path}")).unwrap_or_else(|e| panic!("{path} cannot be read: {e}"))
}

/// The client settings for the bridge, exactly as the docs give them.
const SETTINGS: &str = r#"{ "mcpServers": { "chopmark": { "type": "stdio", "command": "chopmark", "args": ["mcp"], "env": { "CHOPMARK_AGENT_TOKEN": "<token>" } } } }"#;

/// The sentence both docs say about the HTTP form.
const STILL_WORKS: &str = "The HTTP settings still work: chopmark mcp carries the same messages to the same endpoint.";

/// The lines inside ``` fences.
fn code_lines(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        } else if fenced {
            out.push(line.trim().to_string());
        }
    }
    out
}

/// The lines of `text` from the line `heading` to the next heading of the same or a higher level
/// (lines inside ``` fences are not headings).
fn section(text: &str, heading: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.iter().position(|l| *l == heading).unwrap_or_else(|| panic!("no heading {heading:?}"));
    let level = heading.chars().take_while(|c| *c == '#').count();
    let mut fenced = false;
    let mut end = lines.len();
    for (i, line) in lines.iter().enumerate().skip(start + 1) {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        let hashes = line.chars().take_while(|c| *c == '#').count();
        if !fenced && hashes > 0 && hashes <= level && line[hashes..].starts_with(' ') {
            end = i;
            break;
        }
    }
    lines[start..end].join("\n")
}

/// The help text as `chopmark help` prints it through a pipe.
fn help() -> String {
    crate::term::render(&crate::cli::help(env!("CARGO_PKG_VERSION"), "chopmark"), crate::term::Style::PLAIN)
}

#[test]
fn s1_10_help_holds_exactly_the_lines_the_proof_names() {
    let list: serde_json::Value = serde_json::from_str(&read("tests/fixtures/proof-expected-0.4.0.json")).expect("the list is JSON");
    let entries: Vec<&serde_json::Value> = list["sentences"].as_array().expect("sentences").iter().filter(|e| e["ruling"] == "S1-10").collect();
    assert_eq!(entries.len(), 3, "the list names the help's three changes under ruling S1-10");
    let text = help();
    for entry in entries {
        assert_eq!(entry["items"], serde_json::json!([{ "case": "REF-7", "item": "REF-7 chopmark help" }]), "{entry}");
        let old = entry["old"].as_str().expect("old");
        let new = entry["new"].as_str().expect("new");
        assert!(new.starts_with(old) && new.len() > old.len(), "each change adds lines after its place: {entry}");
        assert_eq!(text.matches(new).count(), 1, "the help does not hold, once, {new:?}:\n{text}");
        for line in new.lines() {
            assert!(line.chars().count() <= 78, "{} columns: {line}", line.chars().count());
        }
    }
}

#[test]
fn s1_10_help_names_the_command_its_option_and_its_three_variables() {
    let text = help();
    for said in [
        "  chopmark mcp [options]     connect an agent over stdio to a running serve\n",
        "\nOptions for mcp\n  --url <address>          serve's MCP address (default: CHOPMARK_MCP_URL)\n",
        "  CHOPMARK_MCP_URL         serve's address for mcp (default port 7420)\n",
        "  CHOPMARK_AGENT_TOKEN     agent token for mcp (never as an argument)\n",
        "  CHOPMARK_AGENT_TOKEN_FILE   a file that holds the agent token, for mcp\n",
    ] {
        assert!(text.contains(said), "the help does not say {said:?}:\n{text}");
    }
    // Nothing else moved: the rows of the other commands are where they were.
    assert!(text.contains("  chopmark serve [options]   serve the MCP endpoint and the review page\n  chopmark mcp [options]"), "{text}");
    assert!(text.contains("  Databases this build supports: "), "the line of plan step R9 stays");
}

#[test]
fn s1_10_the_interface_documents_the_command_and_the_stdio_settings() {
    let doc = read("docs/INTERFACE.md");
    let command_line = section(&doc, "## 1. Command line");
    assert!(code_lines(&command_line).iter().any(|l| l == "chopmark mcp   [--url <address>]"), "section 1's list of commands has no line for chopmark mcp");
    assert!(command_line.contains("`Options for serve`, `Options for mcp`, `Environment`"), "the help's sections, as section 1 lists them, do not name Options for mcp");
    for row in ["| `--url <address>` | mcp |", "| `CHOPMARK_MCP_URL` | mcp |", "| `CHOPMARK_AGENT_TOKEN` | mcp |", "| `CHOPMARK_AGENT_TOKEN_FILE` | mcp |"] {
        assert!(command_line.lines().any(|l| l.starts_with(row)), "section 1 has no table row starting {row:?}");
    }
    let mcp = section(&doc, "## 3. MCP");
    let stdio = section(&mcp, "### Over standard input and output: `chopmark mcp`");
    assert!(code_lines(&stdio).iter().any(|l| l == SETTINGS), "the stdio section does not give the settings exactly:\n{SETTINGS}");
    assert!(stdio.contains(STILL_WORKS), "the stdio section does not say: {STILL_WORKS}");
    for said in ["`CHOPMARK_AGENT_TOKEN_FILE`", "`CHOPMARK_MCP_URL`", "`--url`", "`http://localhost:7420/mcp`", "never starts or stops serve", "`chopmark serve`"] {
        assert!(stdio.contains(said), "the stdio section does not say {said:?}");
    }
    // The HTTP settings stay as they were.
    assert!(
        code_lines(&mcp).iter().any(|l| l == r#"{ "mcpServers": { "chopmark": { "type": "http", "url": "http://localhost:<port>/mcp", "headers": { "Authorization": "Bearer <token>" } } } }"#),
        "the HTTP settings are gone from section 3"
    );
}

#[test]
fn s1_10_the_readme_has_a_section_on_connecting_over_stdio() {
    let readme = read("README.md");
    let stdio = section(&readme, "## Connect an agent over stdio");
    assert!(code_lines(&stdio).iter().any(|l| l == SETTINGS), "the README's stdio section does not give the settings exactly:\n{SETTINGS}");
    assert!(stdio.contains("```json"), "the settings are not in a json block");
    assert!(stdio.contains(STILL_WORKS), "the README's stdio section does not say: {STILL_WORKS}");
    for said in ["`chopmark serve`", "`CHOPMARK_AGENT_TOKEN_FILE`"] {
        assert!(stdio.contains(said), "the README's stdio section does not say {said:?}");
    }
}

// ---- Addendum 2 of the S1 rulings: the notes the audit asked the docs to say (RULINGS-T13.md) -------

const D1_STDERR: &str = "Standard error holds only Chopmark's own lines: the refusals at start, the usage errors, the sentence when chopmark mcp cannot read its standard input or write its standard output, and a panic's message should the program fail. It never holds the token or an argument.";
const D2_SIGNAL: &str = "When chopmark mcp is stopped by a signal (SIGTERM or SIGINT), the requests in flight get no answer, though serve may already have carried them out; a client that stops it should wait for its answers first.";
const D3_PORT: &str = "While chopmark serve is not running, any program on this machine can listen on its port and receive the agent token with the next request; start serve before the agent, and if the token may have been taken, run chopmark init --replace to make a new one.";
const D4_FILE: &str = "chopmark mcp does not check the token file's permissions: make it readable by your user only (chmod 600).";

/// The text of a section with its prose lines joined, so a sentence wrapped over lines is found.
fn joined(section: &str) -> String {
    section.split("\n\n").map(|p| p.lines().map(str::trim).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>().join("\n\n")
}

#[test]
fn s1a_docs_the_interface_says_what_standard_error_holds_what_a_signal_drops_the_port_and_the_file() {
    let doc = read("docs/INTERFACE.md");
    let stdio = joined(&section(&section(&doc, "## 3. MCP"), "### Over standard input and output: `chopmark mcp`"));
    for (what, sentence) in [("D1, standard error", D1_STDERR), ("D2, a signal", D2_SIGNAL), ("D3, the port while serve is stopped", D3_PORT), ("D4, the token file", D4_FILE)] {
        assert!(stdio.contains(sentence), "the interface's stdio section does not say ({what}):\n{sentence}");
    }
}

#[test]
fn s1a_docs_the_readme_says_who_can_take_the_token_while_serve_is_stopped() {
    let stdio = joined(&section(&read("README.md"), "## Connect an agent over stdio"));
    assert!(stdio.contains(D3_PORT), "the README's stdio section does not say (D3):\n{D3_PORT}");
}
