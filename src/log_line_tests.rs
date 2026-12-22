// Ruling P2-4 (P1A-17): "The panic hook and the two caught-panic lines write to the log without
// panicking when the write fails. A failed log write never ends serve." Written by the test author
// before the build. The builder adds the seam and declares this module in src/main.rs:
//
//     #[cfg(test)]
//     mod log_line_tests;
//
// The seam, in src/util.rs (RULINGS-T12.md, section 4):
//
//     /// Writes one line of serve's log (the line and a newline, in one write) to standard error,
//     /// and ignores a failed write: a log that cannot be written never ends serve.
//     pub fn log_line(line: &str)
//
// serve sets `std::panic::set_hook(panic_hook(crate::util::log_line))`, and the caught-panic lines
// of the MCP layer (mcp.rs, call_tool) and of MySQL's read (mysql/read.rs) call `log_line`.
//
// Why a second process: standard error is the process's own. The test runs one test of this binary
// again, as a child whose standard error is a pipe the parent has closed, so every write to it
// fails (EPIPE; Rust ignores SIGPIPE). `eprintln!` panics on such a write, and a panic inside the
// panic hook aborts the process: the child would then end on SIGABRT. With `log_line` it ends its
// test and exits 0.

use std::io::Write;
use std::time::{Duration, Instant};

const CHILD: &str = "CHOPMARK_UNIT_P1A17_CHILD";

#[test]
fn p1a_17_child_writes_its_log_lines_while_standard_error_fails() {
    // Runs only as the child of the test below.
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    // Wait until the parent has closed the pipe: a write must fail before the test means anything.
    let started = Instant::now();
    loop {
        if std::io::stderr().write_all(b".").and_then(|_| std::io::stderr().flush()).is_err() {
            break;
        }
        if started.elapsed() > Duration::from_secs(10) {
            println!("P1A17: standard error never failed");
            std::process::exit(3);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let _turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
    // 1. Serve's hook, with serve's writer, on a panic that is caught.
    std::panic::set_hook(crate::serve::panic_hook(crate::util::log_line));
    let caught = std::panic::catch_unwind(|| panic!("p1a17: a panic while standard error fails"));
    assert!(caught.is_err());
    // 2. The writer itself, many times.
    for _ in 0..1000 {
        crate::util::log_line("p1a17: a line while standard error fails");
    }
    // 3. The MCP layer's caught-panic line: a tool call that panics, through the MCP layer.
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-p1a17-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let adapter = crate::engine::fake::FakeEngine { panics: true, reports: Some(crate::engine::POSTGRESQL), ..Default::default() };
        let service = std::sync::Arc::new(crate::service::ChangeService::new(config, crate::config::Limits::default(), &dir, "http://localhost:7420".into(), crate::engine::AnyEngine::Test(adapter)).unwrap());
        let headers = crate::mcp::Headers { accept: Some("application/json, text/event-stream".into()), content_type: Some("application/json".into()), ..Default::default() };
        let body = serde_json::to_vec(&serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "describe", "arguments": {} } })).unwrap();
        let s = service.clone();
        let answered = tokio::spawn(async move { crate::mcp::handle_post(&s, &headers, &body).await }).await.expect("the call's task ends with an answer, not a panic");
        assert_eq!(answered.body.expect("a body")["result"]["isError"], serde_json::json!(true));
        let _ = std::fs::remove_dir_all(&dir);
    });
    println!("P1A17: every log line was written while standard error failed, and nothing panicked");
}

#[test]
fn p1a_17_a_failed_log_write_does_not_panic_or_end_the_process() {
    if std::env::var_os(CHILD).is_some() {
        return;
    }
    let exe = std::env::current_exe().unwrap();
    let mut child = std::process::Command::new(exe)
        .args(["--exact", "log_line_tests::p1a_17_child_writes_its_log_lines_while_standard_error_fails", "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    // Close the read end of the child's standard error at once: every write to it fails from now on.
    drop(child.stderr.take());
    let mut out = String::new();
    std::io::Read::read_to_string(child.stdout.as_mut().unwrap(), &mut out).unwrap();
    let status = child.wait().unwrap();
    assert!(
        status.success(),
        "the child ended with {status:?} (a signal means the process was aborted: a failed write to standard error panicked inside the panic hook). Its output:\n{out}"
    );
    assert!(out.contains("P1A17: every log line was written"), "the child did not get to the end:\n{out}");
}

#[test]
fn p1a_17_serve_mcp_and_mysqls_read_write_their_log_lines_with_log_line() {
    // The three places the ruling names write through `log_line`, and none of them with a macro
    // that panics when the write fails. (MySQL's read may also leave its panic to the MCP layer's
    // catch, ruling P1A-18; then it has no line of its own.)
    let program = |text: &'static str| -> &'static str { &text[..text.find("\n#[cfg(test)]\nmod tests").unwrap_or(text.len())] };
    let serve = program(include_str!("serve.rs"));
    assert!(serve.contains("std::panic::set_hook(panic_hook(crate::util::log_line))"), "serve does not set its hook with log_line, so the child test above does not test serve's hook");
    for (name, text) in [("serve.rs", serve), ("mcp.rs", program(include_str!("mcp.rs"))), ("engine/mysql/read.rs", program(include_str!("engine/mysql/read.rs")))] {
        for writer in ["eprintln!", "eprint!"] {
            assert!(!text.contains(writer), "{name} writes with {writer}, which panics when the write fails");
        }
        if text.contains("stopped on an internal error (a panic)") {
            assert!(text.contains("log_line("), "{name} writes its caught-panic line without log_line");
        }
    }
}
