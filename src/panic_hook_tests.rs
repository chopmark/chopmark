// Ruling B7 of the P1 fix round (Addendum 2, P1A-7): serve sets a panic hook that writes a panic's
// message through the same filter as the line call_tool writes for a caught panic (no control
// characters, at most 500 characters), so no unfiltered copy reaches serve's log; ruling C3 adds
// the characters that do not show or turn the text around them. Written by the test author before
// the build. The builder adds the seam and declares this module in main.rs:
//
//     #[cfg(test)]
//     mod panic_hook_tests;
//
// The seam, in src/serve.rs:
//
//     /// Serve's panic hook: each panic's message, filtered as call_tool's line is, as one line
//     /// handed to `write`. It does not call the hook it replaces.
//     pub fn panic_hook(write: fn(&str)) -> Box<dyn Fn(&std::panic::PanicHookInfo<'_>) + Send + Sync + 'static>
//
// and serve's start sets it: `std::panic::set_hook(panic_hook(...))`, with a `write` that prints
// the line to standard error.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// Every panic message of this test holds this, so that panics of other tests that run meanwhile
/// (the process has one hook) are told apart.
const MARK: &str = "chopmark unit test B7 panic";

static WRITTEN: Mutex<Vec<String>> = Mutex::new(Vec::new());
static EARLIER_HOOK_SAW_IT: AtomicBool = AtomicBool::new(false);

fn capture(line: &str) {
    if line.contains(MARK) {
        WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).push(line.to_string());
    }
}

fn message_of(info: &std::panic::PanicHookInfo<'_>) -> String {
    let payload = info.payload();
    payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_default()
}

#[test]
fn b7_serves_panic_hook_writes_one_filtered_line_and_no_unfiltered_copy() {
    let _turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
    WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).clear();
    let before = std::panic::take_hook();
    // The hook serve's replaces: in serve it is the default one, which writes the message as it
    // is. Here it only notes whether it was called for this test's panic.
    std::panic::set_hook(Box::new(|info| {
        if message_of(info).contains(MARK) {
            EARLIER_HOOK_SAW_IT.store(true, Ordering::SeqCst);
        }
    }));
    std::panic::set_hook(crate::serve::panic_hook(capture));
    let raw = format!("{MARK} \u{1b}[31mred\u{7}\nsecond line\r{}", "A".repeat(2_000));
    let caught = std::panic::catch_unwind(|| panic!("{raw}"));
    let _ = std::panic::take_hook();
    std::panic::set_hook(before);
    assert!(caught.is_err());
    assert!(!EARLIER_HOOK_SAW_IT.load(Ordering::SeqCst), "serve's hook handed the panic on to the hook it replaced, which writes it unfiltered");
    let written = WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).clone();
    assert_eq!(written.len(), 1, "one line for one panic: {written:?}");
    let line = written[0].strip_suffix('\n').unwrap_or(&written[0]);
    assert!(!line.chars().any(char::is_control), "the line holds a control character: {line:?}");
    assert!(line.contains(&format!("{MARK} [31mred")) && line.contains("second line"), "the message is in the line, filtered: {line:?}");
    assert!(line.chars().filter(|c| *c == 'A').count() + MARK.chars().count() <= 500, "more than 500 characters of the message: {} characters", line.chars().count());
    assert!(line.chars().count() <= 700, "the line is {} characters", line.chars().count());
}

#[test]
fn b7_serve_sets_the_hook_at_start() {
    let serve = include_str!("serve.rs");
    let program = &serve[..serve.find("\n#[cfg(test)]\nmod tests").unwrap_or(serve.len())];
    assert!(program.contains("std::panic::set_hook(panic_hook("), "serve does not set its panic hook");
}

#[test]
fn c3_hidden_and_text_direction_characters_are_not_logged() {
    // Ruling C3: the filter also removes the characters that do not show or that turn the text
    // around it, by the program's own rule for untrusted text (the pages' table of characters that
    // do not show, `page::unseen_characters`, with every control character); the 500 stays.
    let _turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
    WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).clear();
    let hidden = [
        '\u{202E}', '\u{202A}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}', '\u{200E}', '\u{200F}', '\u{061C}', // text direction
        '\u{200B}', '\u{200C}', '\u{200D}', '\u{2060}', '\u{FEFF}', '\u{00AD}', '\u{2028}', '\u{2029}', '\u{3164}', '\u{2800}', '\u{E000}', // hidden
    ];
    let mut raw = format!("{MARK} c3 visible-1 ");
    for c in hidden {
        raw.push(c);
        raw.push('x');
    }
    raw.push_str(" visible-2");
    let before = std::panic::take_hook();
    std::panic::set_hook(crate::serve::panic_hook(capture));
    let caught = std::panic::catch_unwind(|| panic!("{raw}"));
    let _ = std::panic::take_hook();
    std::panic::set_hook(before);
    assert!(caught.is_err());
    let written: Vec<String> = WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|l| l.contains(" c3 ")).cloned().collect();
    assert_eq!(written.len(), 1, "one line for one panic: {written:?}");
    let line = written[0].strip_suffix('\n').unwrap_or(&written[0]);
    for c in hidden {
        assert!(!line.contains(c), "U+{:04X} is in the logged line: {line:?}", c as u32);
    }
    assert!(crate::page::unseen_characters(line).is_empty(), "the logged line holds characters that do not show: {:?}", crate::page::unseen_characters(line));
    assert!(line.contains("visible-1") && line.contains("visible-2"), "the visible text is kept: {line:?}");
}

#[test]
fn p1a_22_the_hooks_line_keeps_the_name_of_the_thread_that_panicked() {
    // Ruling P2-4 (P1A-22): the hook's line keeps the thread name, which tells serve's runtime
    // threads from the threads of heavy work; filtered as the message is (a thread name is the
    // program's own, but the filter is one rule for every part of the line).
    let _turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
    WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).clear();
    let before = std::panic::take_hook();
    std::panic::set_hook(crate::serve::panic_hook(capture));
    for name in ["chopmark-p1a22-worker", "chopmark-p1a22-\u{1b}[2Jcleared"] {
        let joined = std::thread::Builder::new().name(name.to_string()).spawn(move || panic!("{MARK} p1a22 in {}", name.len())).unwrap().join();
        assert!(joined.is_err(), "the thread panicked");
    }
    let _ = std::panic::take_hook();
    std::panic::set_hook(before);
    let written: Vec<String> = WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|l| l.contains(" p1a22 ")).cloned().collect();
    assert_eq!(written.len(), 2, "one line for each panic: {written:?}");
    assert!(written.iter().any(|l| l.contains("chopmark-p1a22-worker")), "the thread's name is not in the line: {written:?}");
    let other = written.iter().find(|l| !l.contains("chopmark-p1a22-worker")).unwrap();
    assert!(other.contains("chopmark-p1a22-") && other.contains("cleared"), "the second thread's name is not in the line: {other:?}");
    for line in &written {
        let line = line.strip_suffix('\n').unwrap_or(line);
        assert!(!line.chars().any(char::is_control), "the line holds a control character: {line:?}");
    }
}
