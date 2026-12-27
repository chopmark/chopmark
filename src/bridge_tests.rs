// The stdio bridge's HTTP client against scripted peers (ruling S1-8), and its check of the address
// (ruling S1-3), written by the test author before the build (engines/T13/RULINGS-T13.md, sections 3
// to 7). The builder declares this module in main.rs (`#[cfg(test)] mod bridge_tests;`) together
// with `src/bridge.rs`, the seam of section 7.
//
// Each peer is a plain thread with a blocking socket on 127.0.0.1, so its timing is real time and
// never the runtime's. The bounds are short for the tests (2 s for an answer to start, 2 s for the
// rest, a 64 KiB head, a 1 MiB answer); one test checks the ruled values.

use crate::bridge::{Bounds, Bridge, DEFAULT_URL, MAX_REQUEST, endpoint};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

const TOKEN: &str = "unit-test-token_0123456789-abcdef";

fn bounds() -> Bounds {
    Bounds { connect: Duration::from_secs(1), answer_head: Duration::from_secs(2), answer_body: Duration::from_secs(2), head_bytes: 64 * 1024, answer_bytes: 1024 * 1024 }
}

// ---- the sentences (RULINGS-T13.md, section 5) -----------------------------------------------------

const TAIL: &str = "if the request proposed a change, the person's review page shows whether it was recorded.";

fn not_serve(url: &str) -> String {
    format!(
        "The answer from {url} to this request is not one that chopmark serve's MCP endpoint gives, so chopmark mcp did not pass it on. If chopmark serve is not at that address, set CHOPMARK_MCP_URL to the address it prints under Agent. If it is, it may have carried the request out: {TAIL}"
    )
}

fn cut(url: &str) -> String {
    format!("The connection to {url} ended before a whole answer to this request arrived, so chopmark mcp has no answer to pass on. If chopmark serve is at that address, it may have carried the request out: {TAIL}")
}

fn slow(url: &str, head: u64, body: u64) -> String {
    format!(
        "{url} did not finish its answer to this request in time (chopmark mcp waits {head} seconds for an answer to start, then {body} seconds for the rest), so chopmark mcp stopped waiting. If chopmark serve is at that address, it may still carry the request out: {TAIL}"
    )
}

fn big_answer(url: &str, mib: u64) -> String {
    format!("The answer from {url} to this request is larger than {mib} MiB, the most chopmark mcp passes on, so it was not passed on. If chopmark serve is at that address, it may have carried the request out: {TAIL}")
}

fn down(url: &str, command: &str) -> String {
    format!(
        "Nothing answers at {url}, so chopmark serve is not running at that address, and this request was not sent. To start serve, run {command} in a terminal, with the --dir you gave chopmark init if you gave one. If serve is running at another address, set CHOPMARK_MCP_URL to the address it prints under Agent. chopmark mcp tries again with the next request."
    )
}

fn refused_token(url: &str) -> String {
    format!(
        "chopmark serve at {url} refused the agent token, so it did not carry out this request. The token chopmark mcp was given is not this installation's: it may be from an earlier chopmark init, since init --replace makes a new one. Give chopmark mcp the agent token from the latest chopmark init, then start the MCP client again."
    )
}

fn busy(url: &str) -> String {
    format!("chopmark serve at {url} is serving as many connections as it allows, so it did not take this request. Send it again in a few seconds.")
}

fn refused_address(which: &str, reason: &str) -> String {
    format!("chopmark mcp will not use {which}: {reason}. It talks only to chopmark serve on this machine, over http, at localhost, 127.0.0.1 or [::1], as in http://localhost:7420/mcp.")
}

// ---- peers ------------------------------------------------------------------------------------------

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Reads one whole request: the head, and as many body bytes as its Content-Length says.
fn read_request(stream: &mut TcpStream) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut buf = [0u8; 65536];
    loop {
        if let Some(end) = find(&bytes, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
            let length = head.lines().find_map(|l| l.strip_prefix("content-length:")).map(|v| v.trim().parse::<usize>().expect("a length")).unwrap_or(0);
            if bytes.len() >= end + 4 + length {
                return bytes;
            }
        }
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => return bytes,
            Ok(n) => bytes.extend_from_slice(&buf[..n]),
        }
    }
}

/// A peer that takes one connection, reads one whole request, then runs `script`. Its port, and a
/// handle that gives back the request's bytes.
fn peer(script: impl FnOnce(&mut TcpStream) + Send + 'static) -> (u16, std::thread::JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("the bridge connects");
        stream.set_read_timeout(Some(Duration::from_secs(10))).expect("a timeout");
        let request = read_request(&mut stream);
        script(&mut stream);
        request
    });
    (port, handle)
}

/// A peer that answers `bytes` at once and closes.
fn answering(bytes: Vec<u8>) -> (u16, std::thread::JoinHandle<Vec<u8>>) {
    peer(move |s| {
        let _ = s.write_all(&bytes);
    })
}

fn url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/mcp")
}

fn bridge_to(port: u16, token: Result<String, String>) -> Bridge {
    let ep = endpoint(&url(port), "CHOPMARK_MCP_URL", &[]).expect("127.0.0.1 is accepted");
    Bridge::new(ep, token, "chopmark", bounds())
}

fn ok() -> Result<String, String> {
    Ok(TOKEN.to_string())
}

fn describe(id: u64) -> Vec<u8> {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": "describe", "arguments": {} } }).to_string().into_bytes()
}

/// An answer as serve writes one: 200, JSON, its length.
fn serve_answer(status: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\ndate: Sat, 19 Dec 2026 12:00:00 GMT\r\n\r\n{body}", body.len()).into_bytes()
}

const BODY: &str = r#"{"id":1,"jsonrpc":"2.0","result":{"content":[{"text":"{\n  \"tables\": []\n}","type":"text"}]}}"#;

/// One of the bridge's own answers: exactly {"error":{"code":-32000,"message":...},"id":...,"jsonrpc":"2.0"}, on one line.
fn own_error(answer: Option<Vec<u8>>, id: Value, sentence: &str, what: &str) {
    let bytes = answer.unwrap_or_else(|| panic!("{what}: no answer"));
    assert!(!bytes.contains(&b'\n') && !bytes.contains(&b'\r'), "{what}: the answer is not one line");
    let message: Value = serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("{what}: not JSON ({e}): {}", String::from_utf8_lossy(&bytes)));
    assert_eq!(message, json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": sentence } }), "{what}");
}

// ---- S1-8: the client ------------------------------------------------------------------------------

#[test]
fn s1_8_the_bounds_and_the_default_address_are_the_ruled_ones() {
    assert_eq!(
        Bounds::default(),
        Bounds { connect: Duration::from_secs(5), answer_head: Duration::from_secs(120), answer_body: Duration::from_secs(10), head_bytes: 64 * 1024, answer_bytes: 64 * 1024 * 1024 }
    );
    assert_eq!(DEFAULT_URL, "http://localhost:7420/mcp");
    assert_eq!(MAX_REQUEST, 4 * 1024 * 1024, "serve's request limit (web.rs, MAX_MCP_BODY)");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_the_request_is_the_line_with_the_ruled_headers_and_nothing_else() {
    let (port, request) = answering(serve_answer("200 OK", BODY));
    let line = describe(1);
    let answer = bridge_to(port, ok()).answer(&line).await;
    assert_eq!(answer.as_deref(), Some(BODY.as_bytes()), "serve's body is passed on as it is");
    let request = request.join().expect("the peer");
    let end = find(&request, b"\r\n\r\n").expect("a head");
    let head = String::from_utf8(request[..end].to_vec()).expect("ASCII");
    let mut lines = head.split("\r\n");
    assert_eq!(lines.next(), Some("POST /mcp HTTP/1.1"));
    let headers: Vec<(String, String)> = lines.map(|l| l.split_once(':').map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_string())).expect("a header")).collect();
    let get = |name: &str| headers.iter().filter(|(n, _)| n == name).map(|(_, v)| v.as_str()).collect::<Vec<_>>();
    assert_eq!(get("host"), vec![format!("127.0.0.1:{port}").as_str()]);
    assert_eq!(get("authorization"), vec![format!("Bearer {TOKEN}").as_str()]);
    assert_eq!(get("content-type"), vec!["application/json"]);
    assert_eq!(get("accept"), vec!["application/json, text/event-stream"]);
    assert_eq!(get("content-length"), vec![line.len().to_string().as_str()]);
    for name in ["origin", "cookie", "mcp-protocol-version", "mcp-method", "mcp-name", "mcp-session-id", "transfer-encoding"] {
        assert!(get(name).is_empty(), "the request carries {name}: {head}");
    }
    for (name, value) in &headers {
        assert!(["host", "authorization", "content-type", "accept", "content-length", "connection"].contains(&name.as_str()), "an unruled header {name}: {value}");
    }
    assert_eq!(&request[end + 4..], &line[..], "the body is the line, byte for byte");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_2026_request_mirrors_its_three_headers_and_encodes_one_that_is_not_ascii() {
    let (port, request) = answering(serve_answer("200 OK", BODY));
    let line = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "dëscribe", "arguments": {}, "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } }
    })
    .to_string()
    .into_bytes();
    bridge_to(port, ok()).answer(&line).await.expect("an answer");
    let request = String::from_utf8_lossy(&request.join().expect("the peer")).to_string();
    let head = request.split("\r\n\r\n").next().expect("a head").to_ascii_lowercase();
    assert!(head.contains("\r\nmcp-protocol-version: 2026-07-28\r\n") || head.ends_with("\r\nmcp-protocol-version: 2026-07-28"), "{head}");
    assert!(head.contains("\r\nmcp-method: tools/call"), "{head}");
    // base64 of the name's UTF-8 bytes, as serve decodes it (mcp.rs, decode_header_value).
    let encoded = format!("=?base64?{}?=", base64::Engine::encode(&base64::engine::general_purpose::STANDARD, "dëscribe".as_bytes())).to_ascii_lowercase();
    assert!(head.contains(&format!("\r\nmcp-name: {encoded}")), "{head}");
}

/// An answer as serve writes one, with these header lines added (each with its line end).
fn answer_with(lines: &str) -> Vec<u8> {
    let answer = String::from_utf8(serve_answer("200 OK", BODY)).expect("text");
    answer.replacen("\r\n", &format!("\r\n{lines}"), 1).into_bytes()
}

/// A bridge to a peer that gives these answers, one per request, and the heads of the requests.
fn bridge_to_answers(answers: Vec<Vec<u8>>) -> (Bridge, std::thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let heads = std::thread::spawn(move || {
        let one = |answer: Vec<u8>| {
            let (mut stream, _) = listener.accept().expect("the bridge connects");
            let request = read_request(&mut stream);
            stream.write_all(&answer).expect("the answer");
            String::from_utf8_lossy(&request[..find(&request, b"\r\n\r\n").expect("a head")]).to_string()
        };
        answers.into_iter().map(one).collect()
    });
    (bridge_to(port, ok()), heads)
}

/// The Mcp-Session-Id headers of a request's head.
fn sessions(head: &str) -> Vec<&str> {
    head.split("\r\n").filter_map(|l| l.split_once(": ")).filter(|(n, _)| n.eq_ignore_ascii_case("mcp-session-id")).map(|(_, v)| v).collect()
}

const INITIALIZE: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_session_id_of_initialize_goes_with_each_later_request_until_the_next_initialize() {
    let (bridge, heads) = bridge_to_answers(vec![
        answer_with("Mcp-Session-Id: one\r\n"),
        // An id on any other answer is not taken.
        answer_with("mcp-session-id: other\r\n"),
        serve_answer("200 OK", BODY),
        answer_with("mcp-session-id: two\r\n"),
        serve_answer("200 OK", BODY),
        // An `initialize` answered without an id: none is sent after it.
        serve_answer("200 OK", BODY),
        serve_answer("200 OK", BODY),
    ]);
    for line in [INITIALIZE, &describe(2), &describe(3), INITIALIZE, &describe(4), INITIALIZE, &describe(5)] {
        assert_eq!(bridge.answer(line).await.as_deref(), Some(BODY.as_bytes()), "serve's body is passed on as it is");
    }
    let heads = heads.join().expect("the peer");
    let sent: Vec<Vec<&str>> = heads.iter().map(|h| sessions(h)).collect();
    assert_eq!(sent, [vec![], vec!["one"], vec!["one"], vec![], vec!["two"], vec![], vec![]]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_header_that_cannot_be_a_session_id_is_not_sent_back_and_the_answer_is_passed_on() {
    let long = format!("Mcp-Session-Id: {}\r\n", "a".repeat(16 * 1024 + 1));
    let cases = [("two ids", "Mcp-Session-Id: one\r\nMcp-Session-Id: two\r\n"), ("empty", "Mcp-Session-Id:\r\n"), ("a space", "Mcp-Session-Id: a b\r\n"), ("not ASCII", "Mcp-Session-Id: \u{e9}\r\n"), ("too long", &long)];
    for (what, lines) in cases {
        let (bridge, heads) = bridge_to_answers(vec![answer_with(lines), serve_answer("200 OK", BODY)]);
        for line in [INITIALIZE, &describe(2)] {
            assert_eq!(bridge.answer(line).await.as_deref(), Some(BODY.as_bytes()), "{what}");
        }
        assert!(sessions(&heads.join().expect("the peer")[1]).is_empty(), "{what}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_an_answer_in_pieces_is_passed_on_whole() {
    let bytes = serve_answer("200 OK", BODY);
    let (port, _r) = peer(move |s| {
        for piece in bytes.chunks(7) {
            s.write_all(piece).expect("a piece");
            s.flush().expect("flush");
            std::thread::sleep(Duration::from_millis(15));
        }
    });
    assert_eq!(bridge_to(port, ok()).answer(&describe(1)).await.as_deref(), Some(BODY.as_bytes()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_slow_answer_within_the_bounds_is_passed_on() {
    let (port, _r) = peer(|s| {
        std::thread::sleep(Duration::from_millis(1500));
        let _ = s.write_all(&serve_answer("200 OK", BODY));
    });
    assert_eq!(bridge_to(port, ok()).answer(&describe(1)).await.as_deref(), Some(BODY.as_bytes()));
}

/// Runs one request against `script` and checks the answer is `sentence`, given after `at_least` and
/// before `at_least` + 1.5 s.
async fn ends_with(script: impl FnOnce(&mut TcpStream) + Send + 'static, sentence: impl Fn(&str) -> String, at_least: Duration, what: &str) {
    let (port, _r) = peer(script);
    let started = Instant::now();
    let answer = bridge_to(port, ok()).answer(&describe(9)).await;
    let took = started.elapsed();
    own_error(answer, json!(9), &sentence(&url(port)), what);
    assert!(took + Duration::from_millis(50) >= at_least, "{what}: answered after {took:?}, before the bound {at_least:?}");
    assert!(took < at_least + Duration::from_millis(1500), "{what}: answered after {took:?}, long after the bound {at_least:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_peer_that_never_answers_is_given_up_at_the_bound() {
    ends_with(|_s| std::thread::sleep(Duration::from_secs(6)), |u| slow(u, 2, 2), Duration::from_secs(2), "no answer at all").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_head_that_never_ends_is_given_up_at_the_bound() {
    ends_with(
        |s| {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n");
            std::thread::sleep(Duration::from_secs(6));
        },
        |u| slow(u, 2, 2),
        Duration::from_secs(2),
        "a head that stops",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_body_that_stops_is_given_up_at_the_body_bound() {
    ends_with(
        |s| {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{\"id\":9,");
            std::thread::sleep(Duration::from_secs(6));
        },
        |u| slow(u, 2, 2),
        Duration::from_secs(2),
        "a body that stops",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_body_that_trickles_past_the_body_bound_is_given_up() {
    ends_with(
        |s| {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n");
            for _ in 0..60 {
                if s.write_all(b" ").is_err() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        },
        |u| slow(u, 2, 2),
        Duration::from_secs(2),
        "a body of one byte every 100 ms",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_body_shorter_than_its_length_then_closed_is_cut() {
    ends_with(|s| drop(s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{\"id\":9,")), cut, Duration::ZERO, "a body cut short").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_peer_that_closes_before_answering_is_cut() {
    ends_with(|_s| {}, cut, Duration::ZERO, "closed after the request").await;
    ends_with(|s| drop(s.write_all(b"HTTP/1.1 200 OK\r\ncontent-")), cut, Duration::ZERO, "closed inside the head").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_peer_that_closes_as_soon_as_it_accepts_is_cut() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("an address").port();
    let closer = std::thread::spawn(move || {
        let (stream, _) = listener.accept().expect("the bridge connects");
        let _ = stream.shutdown(std::net::Shutdown::Both);
    });
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &cut(&url(port)), "closed on accept");
    closer.join().expect("the peer");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_wrong_or_missing_length_is_not_serves_answer() {
    let cases: [(&str, Vec<u8>); 6] = [
        ("a length shorter than the body", b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 5\r\n\r\n{\"id\":9,\"jsonrpc\":\"2.0\",\"result\":{}}".to_vec()),
        ("two lengths that differ", b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\ncontent-length: 3\r\n\r\n{}".to_vec()),
        ("a length that is not a number", b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: two\r\n\r\n{}".to_vec()),
        ("a negative length", b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: -2\r\n\r\n{}".to_vec()),
        ("no length, the body until the end", b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"id\":9,\"jsonrpc\":\"2.0\",\"result\":{}}".to_vec()),
        ("not HTTP", b"SSH-2.0-OpenSSH_9.9\r\n\r\n".to_vec()),
    ];
    for (what, bytes) in cases {
        let (port, _r) = answering(bytes);
        own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), what);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_chunked_and_streamed_answers_are_not_read_serve_sends_neither() {
    let chunked = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n{:x}\r\n{BODY}\r\n0\r\n\r\n", BODY.len()).into_bytes();
    let both = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\ncontent-length: {}\r\n\r\n{BODY}", BODY.len()).into_bytes();
    let event = format!("event: message\ndata: {BODY}\n\n");
    let stream = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\n\r\n{event}", event.len()).into_bytes();
    for (what, bytes) in [("chunked", chunked), ("chunked and a length", both), ("an event stream", stream)] {
        let (port, _r) = answering(bytes);
        own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), what);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_head_over_its_bound_is_not_read_on() {
    let mut bytes = b"HTTP/1.1 200 OK\r\nx-filler: ".to_vec();
    bytes.extend(std::iter::repeat_n(b'a', 100 * 1024));
    bytes.extend_from_slice(format!("\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{BODY}", BODY.len()).as_bytes());
    let (port, _r) = answering(bytes);
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), "a head of 100 KiB");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_an_answer_over_its_bound_is_refused_from_its_length_without_waiting_for_it() {
    // A length of 2 MiB, over the test's bound of 1 MiB, and no body: refused at once.
    ends_with(
        |s| {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2097152\r\n\r\n");
            std::thread::sleep(Duration::from_secs(6));
        },
        |u| big_answer(u, 1),
        Duration::ZERO,
        "a length over the bound",
    )
    .await;
    // Exactly the bound is passed on.
    let body = format!(r#"{{"id":1,"jsonrpc":"2.0","result":{{"pad":"{}"}}}}"#, "x".repeat(1024 * 1024 - 44));
    assert_eq!(body.len(), 1024 * 1024);
    let (port, _r) = answering(serve_answer("200 OK", &body));
    assert_eq!(bridge_to(port, ok()).answer(&describe(1)).await.map(|b| b.len()), Some(body.len()), "an answer of exactly the bound");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_body_that_is_not_one_json_object_on_one_line_is_not_passed_on() {
    for (what, body) in [("an array", "[1]"), ("a string", "\"x\""), ("a line end inside", "{\"id\":9,\n\"jsonrpc\":\"2.0\",\"result\":{}}"), ("an empty body", ""), ("two objects", "{}{}"), ("not UTF-8", "{\"a\":\"\u{fffd}\"}")] {
        let bytes = if what == "not UTF-8" {
            let mut b = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 9\r\n\r\n".to_vec();
            b.extend_from_slice(b"{\"a\":\"\xff\"}");
            b
        } else {
            serve_answer("200 OK", body)
        };
        let (port, _r) = answering(bytes);
        own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), what);
    }
    // text/plain with a JSON body is not serve's MCP answer either.
    let (port, _r) = answering(format!("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\n\r\n{BODY}", BODY.len()).into_bytes());
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), "text/plain");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_serves_json_answers_pass_through_whatever_their_status() {
    let error = r#"{"error":{"code":-32700,"message":"Parse error: Invalid JSON"},"id":null,"jsonrpc":"2.0"}"#;
    for status in ["400 Bad Request", "404 Not Found", "200 OK"] {
        let (port, _r) = answering(serve_answer(status, error));
        assert_eq!(bridge_to(port, ok()).answer(b"{bad").await.as_deref(), Some(error.as_bytes()), "{status}");
    }
    let (port, _r) = answering(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{BODY}", BODY.len()).into_bytes());
    assert_eq!(bridge_to(port, ok()).answer(&describe(1)).await.as_deref(), Some(BODY.as_bytes()), "a charset parameter");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_8_a_notification_serve_accepted_writes_nothing() {
    let (port, request) = answering(b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\n\r\n".to_vec());
    let line = br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
    assert_eq!(bridge_to(port, ok()).answer(line).await, None);
    assert!(String::from_utf8_lossy(&request.join().expect("the peer")).ends_with(std::str::from_utf8(line).expect("text")), "the notification was sent");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_11_serves_401_and_503_get_their_own_sentences_and_others_do_not() {
    let (port, _r) = answering(b"HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Bearer\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: 34\r\n\r\nA valid bearer token is required.\n".to_vec());
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &refused_token(&url(port)), "serve's 401");
    let busy_body = "Chopmark is serving as many connections as it allows. Try again in a few seconds.\n";
    let (port, _r) = answering(format!("HTTP/1.1 503 Service Unavailable\r\nretry-after: 5\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{busy_body}", busy_body.len()).into_bytes());
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &busy(&url(port)), "serve's 503");
    // A 401 that is not serve's is not said to be a refused token.
    let (port, _r) = answering(b"HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Basic\r\ncontent-length: 4\r\n\r\nno.\n".to_vec());
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), "another 401");
}

// ---- S1-5, S1-2: nothing sent when nothing can be ---------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_5_nothing_listening_is_said_with_the_command_that_starts_serve() {
    let port = {
        let l = TcpListener::bind("127.0.0.1:0").expect("a port");
        l.local_addr().expect("an address").port()
    };
    let started = Instant::now();
    own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &down(&url(port), &format!("chopmark serve --port {port}")), "nothing listening");
    assert!(started.elapsed() < Duration::from_secs(1), "a refused connection is answered at once");
    let ep = endpoint(&url(port), "--url", &[]).expect("accepted");
    own_error(Bridge::new(ep, ok(), "npx chopmark", bounds()).answer(&describe(9)).await, json!(9), &down(&url(port), &format!("npx chopmark serve --port {port}")), "the program as npm starts it");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1_2_a_token_problem_is_each_requests_answer_and_nothing_is_sent() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    listener.set_nonblocking(true).expect("nonblocking");
    let port = listener.local_addr().expect("an address").port();
    let sentence = "the sentence for this token problem";
    let bridge = bridge_to(port, Err(sentence.to_string()));
    for (line, id) in [
        (describe(1), json!(1)),
        (br#"{"jsonrpc":"2.0","id":"x","method":"ping"}"#.to_vec(), json!("x")),
        (br#"{"jsonrpc":"2.0","id":1.5,"method":"ping"}"#.to_vec(), Value::Null),
        (br#"{"jsonrpc":"2.0","id":true,"method":"ping"}"#.to_vec(), Value::Null),
        (br#"{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}"#.to_vec(), Value::Null),
        (b"{bad".to_vec(), Value::Null),
    ] {
        own_error(bridge.answer(&line).await, id, sentence, &String::from_utf8_lossy(&line));
    }
    assert_eq!(bridge.answer(br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).await, None, "a notification gets nothing");
    assert_eq!(bridge.answer(b"").await, None, "a blank line gets nothing");
    assert_eq!(bridge.answer(b"  \t ").await, None, "a line of white space gets nothing");
    std::thread::sleep(Duration::from_millis(100));
    assert!(matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock), "a bridge without a token connected");
}

// ---- S1-3: the address -----------------------------------------------------------------------------

#[test]
fn s1_3_the_three_hosts_are_accepted_and_normalized() {
    let v4 = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let v6 = IpAddr::V6(Ipv6Addr::LOCALHOST);
    let e = endpoint("http://127.0.0.1:7421/mcp", "CHOPMARK_MCP_URL", &[]).expect("127.0.0.1");
    assert_eq!((e.url.as_str(), e.host.as_str(), e.addresses.clone()), ("http://127.0.0.1:7421/mcp", "127.0.0.1:7421", vec![SocketAddr::new(v4, 7421)]));
    let e = endpoint("http://[::1]:7421/mcp", "CHOPMARK_MCP_URL", &[]).expect("[::1]");
    assert_eq!((e.url.as_str(), e.host.as_str(), e.addresses.clone()), ("http://[::1]:7421/mcp", "[::1]:7421", vec![SocketAddr::new(v6, 7421)]));
    let e = endpoint("HTTP://LocalHost:7421/mcp", "--url", &[v6, v4]).expect("localhost");
    assert_eq!((e.url.as_str(), e.host.as_str()), ("http://localhost:7421/mcp", "localhost:7421"));
    assert_eq!(e.addresses, vec![SocketAddr::new(v6, 7421), SocketAddr::new(v4, 7421)]);
    let e = endpoint(DEFAULT_URL, "default", &[v4]).expect("the default");
    assert_eq!((e.url.as_str(), e.host.as_str(), e.addresses.clone()), ("http://localhost:7420/mcp", "localhost:7420", vec![SocketAddr::new(v4, 7420)]));
    let e = endpoint("http://localhost/mcp", "--url", &[v4]).expect("no port");
    assert_eq!((e.url.as_str(), e.host.as_str()), ("http://localhost:80/mcp", "localhost:80"));
}

#[test]
fn s1_3_localhost_is_used_only_where_it_resolves_to_loopback() {
    // 192.0.2.10 is an address of the documentation range (RFC 5737), not of any machine.
    let elsewhere = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10));
    let v4 = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let e = endpoint("http://localhost:7421/mcp", "CHOPMARK_MCP_URL", &[elsewhere, v4]).expect("one loopback result");
    assert_eq!(e.addresses, vec![SocketAddr::new(v4, 7421)], "only the loopback result is used");
    for which in [("CHOPMARK_MCP_URL", "the address in CHOPMARK_MCP_URL"), ("--url", "the address given with --url"), ("default", "its default address, http://localhost:7420/mcp")] {
        let url = if which.0 == "default" { DEFAULT_URL } else { "http://localhost:7421/mcp" };
        for results in [vec![elsewhere], vec![], vec![IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2))]] {
            let refused = endpoint(url, which.0, &results).err().unwrap_or_else(|| panic!("{which:?} {results:?}: accepted"));
            assert_eq!(refused, refused_address(which.1, "localhost does not resolve to 127.0.0.1 or ::1 on this machine"), "{results:?}");
        }
    }
}

#[test]
fn s1_3_anything_else_is_refused_with_the_first_reason_that_applies() {
    const HTTP: &str = "it is not an http:// address";
    const USER: &str = "it names a user or a password";
    const HOST: &str = "its host is not localhost, 127.0.0.1 or [::1]";
    const PORT: &str = "its port is not a number from 1 to 65535";
    const PATH: &str = "its path is not /mcp, with nothing after it";
    let v4 = [IpAddr::V4(Ipv4Addr::LOCALHOST)];
    for (url, reason) in [
        ("https://localhost:7421/mcp", HTTP),
        ("ftp://localhost:7421/mcp", HTTP),
        ("localhost:7421/mcp", HTTP),
        ("//localhost:7421/mcp", HTTP),
        ("", HTTP),
        ("http:localhost:7421/mcp", HTTP),
        ("https://user@0.0.0.0:1/x", HTTP),
        ("http://user:secret@localhost:7421/mcp", USER),
        ("http://user@0.0.0.0:7421/mcp", USER),
        ("http://@localhost:7421/mcp", USER),
        ("http://0.0.0.0:7421/mcp", HOST),
        ("http://[::]:7421/mcp", HOST),
        ("http://127.0.0.2:7421/mcp", HOST),
        ("http://127.1:7421/mcp", HOST),
        ("http://2130706433:7421/mcp", HOST),
        ("http://0x7f000001:7421/mcp", HOST),
        ("http://[::ffff:127.0.0.1]:7421/mcp", HOST),
        ("http://[0:0:0:0:0:0:0:1]:7421/mcp", HOST),
        ("http://localhost.:7421/mcp", HOST),
        ("http://sub.localhost:7421/mcp", HOST),
        ("http://localhost.localdomain:7421/mcp", HOST),
        ("http://example.com:7421/mcp", HOST),
        ("http://192.0.2.10:7421/mcp", HOST),
        ("http://localhost%00.example.com:7421/mcp", HOST),
        ("http://:7421/mcp", HOST),
        ("http://localhost:0/mcp", PORT),
        ("http://localhost:65536/mcp", PORT),
        ("http://localhost:7421x/mcp", PORT),
        ("http://localhost:-1/mcp", PORT),
        ("http://localhost:7421", PATH),
        ("http://localhost:7421/", PATH),
        ("http://localhost:7421/mcp/", PATH),
        ("http://localhost:7421/MCP", PATH),
        ("http://localhost:7421/mcp?token=x", PATH),
        ("http://localhost:7421/mcp#x", PATH),
        ("http://localhost:7421/mcp/../mcp", PATH),
        ("http://localhost:7421/%6dcp", PATH),
    ] {
        for (which, said) in [("CHOPMARK_MCP_URL", "the address in CHOPMARK_MCP_URL"), ("--url", "the address given with --url")] {
            let refused = endpoint(url, which, &v4).err().unwrap_or_else(|| panic!("{url:?} was accepted"));
            assert_eq!(refused, refused_address(said, reason), "{url:?}");
            assert!(!refused.contains("secret") && !refused.contains("token=x"), "{url:?}: the address is repeated");
        }
    }
}

// ---- Addendum 2 of the S1 rulings, after the audit (RULINGS-T13.md, "Addendum 2") ----------------------
//
// H1 (S1A-1): a connection that could not be opened is said to be so, with the system's reason, and the
// request is said not to have been sent; never "may have carried the request out", never "not running".
// H3 (S1A-3): serve's HTTP layer's own refusals get a true sentence with the status; a mirrored header
// value too long to send is refused by the bridge, naming the part.

/// S-NOCONNECT, with the system's reason as a pattern: the sentence around it is exact.
fn no_connect(answer: Option<Vec<u8>>, id: Value, url: &str, what: &str) -> String {
    let bytes = answer.unwrap_or_else(|| panic!("{what}: no answer"));
    let message: Value = serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("{what}: not JSON ({e})"));
    assert_eq!((&message["jsonrpc"], &message["id"], &message["error"]["code"]), (&json!("2.0"), &id, &json!(-32000)), "{what}: {message}");
    let text = message["error"]["message"].as_str().unwrap_or_else(|| panic!("{what}: no message: {message}"));
    let head = format!("chopmark mcp could not open a connection to {url} (");
    let tail = "), so this request was not sent. Send it again in a moment.";
    assert!(text.starts_with(&head) && text.ends_with(tail), "{what}: not S-NOCONNECT: {text}");
    let reason = &text[head.len()..text.len() - tail.len()];
    assert!(!reason.trim().is_empty() && reason.chars().count() <= 200, "{what}: the reason: {reason:?}");
    assert!(!reason.chars().any(char::is_control), "{what}: the reason holds a control character: {reason:?}");
    for false_words in ["not running", "carried", "ended before"] {
        assert!(!text.contains(false_words), "{what}: says {false_words:?}: {text}");
    }
    reason.to_string()
}

/// A bridge whose endpoint connects to `addresses`, in order, under the address `url` (a test-only
/// endpoint: `endpoint()` would never give these addresses; nothing leaves the machine).
fn bridge_at(url: &str, addresses: Vec<SocketAddr>) -> Bridge {
    let host = url.trim_start_matches("http://").trim_end_matches("/mcp").to_string();
    Bridge::new(crate::bridge::Endpoint { url: url.to_string(), host, addresses }, ok(), "chopmark", bounds())
}

/// A port on 127.0.0.1 where nothing listens.
fn closed_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").expect("a port");
    l.local_addr().expect("an address").port()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h1_a_connection_that_fails_on_this_machine_is_not_said_to_be_serve_or_a_cut() {
    // TCP to the limited broadcast address fails at once, in the kernel, and never as a refusal:
    // "address family not supported" on macOS, "network unreachable" or "permission denied" on Linux.
    let url = "http://127.0.0.1:7421/mcp";
    let started = Instant::now();
    let answer = bridge_at(url, vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::BROADCAST), 7421)]).answer(&describe(9)).await;
    no_connect(answer, json!(9), url, "a connect that fails on this machine");
    assert!(started.elapsed() < Duration::from_secs(1), "answered at once");
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h1_an_address_that_cannot_be_assigned_is_not_said_to_be_serve_not_running() {
    // The audit's AddrNotAvailable (as when outgoing ports run out): on macOS, connecting to port 0 gives it.
    let url = "http://127.0.0.1:7421/mcp";
    let answer = bridge_at(url, vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)]).answer(&describe(9)).await;
    let reason = no_connect(answer, json!(9), url, "AddrNotAvailable alone");
    assert!(reason.contains("os error 49") || reason.to_lowercase().contains("assign"), "{reason}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h1_nothing_there_at_every_address_is_still_serve_not_running_there() {
    let first = closed_port();
    let url = format!("http://localhost:{first}/mcp");
    let answer = bridge_at(&url, vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), first), SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), first)]).answer(&describe(9)).await;
    own_error(answer, json!(9), &down(&url, &format!("chopmark serve --port {first}")), "refused at both addresses (or ::1 unreachable)");
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h1_one_address_refused_and_one_unreachable_is_serve_not_running_there() {
    // As localhost on a machine without IPv6: one address refused, the other unreachable from here
    // (here port 0, which macOS answers with AddrNotAvailable). A guard: fix12 says this already.
    let port = closed_port();
    let url = format!("http://localhost:{port}/mcp");
    let refused = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let unreachable = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    own_error(bridge_at(&url, vec![refused, unreachable]).answer(&describe(9)).await, json!(9), &down(&url, &format!("chopmark serve --port {port}")), "refused, then unreachable");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h1_one_address_refused_and_one_failed_is_not_said_to_be_serve_not_running() {
    let port = closed_port();
    let url = format!("http://127.0.0.1:{port}/mcp");
    let refused = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let failed = SocketAddr::new(IpAddr::V4(Ipv4Addr::BROADCAST), port);
    let answer = bridge_at(&url, vec![refused, failed]).answer(&describe(9)).await;
    // On macOS the broadcast address fails ("not supported"); where it is unreachable instead, the
    // refusal decides and serve is said not to be running there. Either way, never a cut.
    let bytes = answer.expect("an answer");
    let message: Value = serde_json::from_slice(&bytes).expect("JSON");
    let text = message["error"]["message"].as_str().expect("a message").to_string();
    if cfg!(target_os = "macos") {
        no_connect(Some(bytes), json!(9), &url, "refused, then failed");
    } else {
        assert!(text.starts_with("chopmark mcp could not open a connection to") || text == down(&url, &format!("chopmark serve --port {port}")), "{text}");
    }
    assert!(!text.contains("ended before") && !text.contains("carried"), "{text}");
}

// ---- H3 --------------------------------------------------------------------------------------------

fn refused_by_serve(url: &str, code: u16, reason: &str) -> String {
    format!(
        "chopmark serve at {url} refused this request with HTTP status {code} before its MCP endpoint saw it: {reason}. Nothing was carried out. Send it again; if it is refused again, send a smaller request."
    )
}

fn too_long(part: &str) -> String {
    format!("This request's {part} is longer than chopmark mcp can send in a header (16 KiB), so it was not sent. Send it with a shorter {part}.")
}

/// An answer as serve's HTTP layer writes a refusal of its own: plain text, one line.
fn serve_text(status: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\ncontent-type: text/plain; charset=utf-8\r\nx-content-type-options: nosniff\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).into_bytes()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h3_serves_http_layer_refusals_get_a_true_sentence_with_the_status() {
    let cases: [(&str, Vec<u8>, u16, &str); 4] = [
        ("serve's 400", serve_text("400 Bad Request", "The request body could not be read.\n"), 400, "it could not read the request's body"),
        ("serve's 408", serve_text("408 Request Timeout", "The request body took too long to arrive.\n"), 408, "the request's body took too long to arrive"),
        ("serve's 413", serve_text("413 Payload Too Large", "The request body is too large.\n"), 413, "the request's body is larger than it takes"),
        ("hyper's 431", b"HTTP/1.1 431 Request Header Fields Too Large\r\ncontent-length: 0\r\ndate: Sun, 20 Dec 2026 01:00:00 GMT\r\n\r\n".to_vec(), 431, "the request's headers are larger than it takes"),
    ];
    for (what, bytes, code, reason) in cases {
        let (port, _r) = answering(bytes);
        let answer = bridge_to(port, ok()).answer(&describe(9)).await;
        own_error(answer, json!(9), &refused_by_serve(&url(port), code, reason), what);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h3_the_same_statuses_with_other_bodies_are_not_said_to_be_serves() {
    for (what, bytes) in [
        ("a 408 of another server", serve_text("408 Request Timeout", "Timeout.\n")),
        ("a 400 of another server", serve_text("400 Bad Request", "Bad request\n")),
        ("a 431 with a body", serve_text("431 Request Header Fields Too Large", "Too large.\n")),
        ("a 413 in HTML", b"HTTP/1.1 413 Payload Too Large\r\ncontent-type: text/html\r\ncontent-length: 9\r\n\r\n<b>no</b>".to_vec()),
    ] {
        let (port, _r) = answering(bytes);
        own_error(bridge_to(port, ok()).answer(&describe(9)).await, json!(9), &not_serve(&url(port)), what);
    }
}

/// A tools/call line of the 2026-07-28 revision with this tool name, method and protocol version.
fn modern(name: &str, method: &str, version: &str) -> Vec<u8> {
    json!({
        "jsonrpc": "2.0", "id": 9, "method": method,
        "params": { "name": name, "arguments": {}, "_meta": { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } }
    })
    .to_string()
    .into_bytes()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h3_a_header_value_over_16_kib_is_not_sent_and_its_part_is_named() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    listener.set_nonblocking(true).expect("nonblocking");
    let port = listener.local_addr().expect("an address").port();
    let bridge = bridge_to(port, ok());
    let long = "x".repeat(16_385);
    for (what, line, part) in [
        ("a tool name of 16,385 bytes", modern(&long, "tools/call", "2026-07-28"), "tool name"),
        ("a tool name of 500 KiB (hyper's 431 over HTTP)", modern(&"x".repeat(500 * 1024), "tools/call", "2026-07-28"), "tool name"),
        // 6,200 two-byte letters: 12,400 bytes, sent as 16,547 bytes of base64 with its wrapper.
        ("a tool name not in ASCII, longer once encoded", modern(&"é".repeat(6_200), "tools/call", "2026-07-28"), "tool name"),
        ("a method of 16,385 bytes", modern("describe", &long, "2026-07-28"), "method"),
        ("a protocol version of 16,385 bytes", modern("describe", "tools/call", &long), "protocol version"),
        ("both the method and the version long: the version, first", modern("describe", &long, &long), "protocol version"),
    ] {
        own_error(bridge.answer(&line).await, json!(9), &too_long(part), what);
    }
    std::thread::sleep(Duration::from_millis(100));
    assert!(matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock), "a request with a header value too long was sent");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn s1a_h3_a_header_value_of_16_kib_and_a_2025_line_are_sent() {
    for (what, line) in [
        ("a tool name of exactly 16,384 bytes", modern(&"x".repeat(16_384), "tools/call", "2026-07-28")),
        // 6,000 two-byte letters: 12,000 bytes, 16,011 as sent.
        ("a tool name not in ASCII, 16,011 bytes once encoded", modern(&"é".repeat(6_000), "tools/call", "2026-07-28")),
        ("a 2025 line mirrors nothing, so its long name is not checked", json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": "x".repeat(20_000), "arguments": {} } }).to_string().into_bytes()),
    ] {
        let (port, request) = answering(serve_answer("200 OK", BODY));
        assert_eq!(bridge_to(port, ok()).answer(&line).await.as_deref(), Some(BODY.as_bytes()), "{what}");
        let request = request.join().expect("the peer");
        assert!(request.ends_with(&line), "{what}: the line was not sent whole");
    }
}
