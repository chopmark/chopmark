// SCRAM-SHA-256 and OP_MSG framing as pure functions (engines plan 7.2 row 17, 7.8, 7.11;
// cases MG-U-15 and MG-U-16 of conformance/test/mongodb/TESTCASES.md). Written by T3 before
// the build. The functions live in `src/engine/mongodb/{scram,opmsg}.rs` (plan 9.2, job B4);
// this file sits here because T3 owns only `src/engine/documents/` (plan 9.2), and the
// builder may move it beside them. Wire it in with the same cfg as those modules, for example:
//
//     #[cfg(all(test, feature = "mongodb"))] mod tests_wire;
//
// The first section names the functions the tests assume (ASSUMPTIONS.md, R40 to R52); a
// builder who chose other names changes them there, and only there.
//
// What these must catch: a login that never checks the server's signature, or accepts a
// wrong one, an empty one, or none (the server would then be anyone); a server that asks for
// a handful of iterations to make the password cheap to guess; a server nonce that is not
// built on the client's; a downgrade to SCRAM-SHA-1 or PLAIN (PLAIN carries the password); a
// user name with ',' or '=' that rewrites the message; a password used unprepared where
// MongoDB prepares it. On the wire: a reply to another request taken as this one's; a reply
// with flags Chopmark never asked for (more to come, exhaust, a checksum it does not verify);
// sections it does not expect; lengths that lie; a reply larger than the budget allocated
// before it is refused.

// ---- the functions the tests assume --------------------------------------------------------

use crate::engine::mongodb::{opmsg, scram};

fn client_first(user: &str, nonce: &str) -> String {
    scram::client_first(user, nonce)
}
/// (client-final-message, the ServerSignature the server must send).
fn client_final(password: &str, client_first_bare: &str, server_first: &str) -> Result<(String, [u8; 32]), String> {
    scram::client_final(password, client_first_bare, server_first)
}
fn verify_server_final(server_final: &str, expected: &[u8; 32]) -> Result<(), String> {
    scram::verify_server_final(server_final, expected)
}
fn choose(mechanisms: &[&str]) -> Result<&'static str, String> {
    scram::choose(&mechanisms.iter().map(|m| m.to_string()).collect::<Vec<_>>())
}
fn new_nonce() -> String {
    scram::new_nonce()
}
fn encode(request_id: i32, body: &[u8]) -> Vec<u8> {
    opmsg::encode(request_id, body)
}
fn frame_length(header: &[u8; 16], budget: usize) -> Result<usize, String> {
    opmsg::frame_length(header, budget)
}
fn decode_reply(frame: &[u8], request_id: i32, budget: usize) -> Result<Vec<u8>, String> {
    opmsg::decode_reply(frame, request_id, budget)
}

// ---- SCRAM-SHA-256 (RFC 5802, RFC 7677) ----------------------------------------------------

use super::tests_kit::{b64, dbl, doc, hex, st};

/// RFC 7677, section 3: user "user", password "pencil".
const NONCE: &str = "rOprNGfwEbeRWgbNEkqO";
const SERVER_FIRST: &str = "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";
const CLIENT_FINAL: &str = "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=";
const SERVER_FINAL: &str = "v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=";

fn bare() -> String {
    client_first("user", NONCE).strip_prefix("n,,").expect("the GS2 header n,, (no channel binding)").to_string()
}

#[test]
#[ignore = "not built yet"]
fn mg_u_15_the_rfc_7677_example_gives_its_proof_and_its_server_signature() {
    assert_eq!(client_first("user", NONCE), "n,,n=user,r=rOprNGfwEbeRWgbNEkqO");
    let (final_message, expected) = client_final("pencil", &bare(), SERVER_FIRST).unwrap();
    assert_eq!(final_message, CLIENT_FINAL);
    // Python's hashlib gives the same: HMAC(HMAC(PBKDF2("pencil", salt, 4096), "Server Key"), AuthMessage).
    assert_eq!(b64(&expected), "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=");
    assert!(verify_server_final(SERVER_FINAL, &expected).is_ok());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_15_a_server_that_skips_forges_or_garbles_its_signature_is_refused() {
    let (_, expected) = client_final("pencil", &bare(), SERVER_FIRST).unwrap();
    let mut flipped = SERVER_FINAL.to_string();
    flipped.replace_range(2..3, "7");
    for (what, reply) in [
        ("no signature at all", String::new()),
        ("an empty v", "v=".to_string()),
        ("one character changed", flipped),
        ("another password's signature", format!("v={}", b64(&[0u8; 32]))),
        ("31 bytes", format!("v={}", b64(&expected[..31]))),
        ("33 bytes", format!("v={}", b64(&[expected.as_slice(), &[0]].concat()))),
        ("not base64", "v=!!!!".to_string()),
        ("a server error", "e=other-error".to_string()),
        ("the signature with an extension after it", format!("{SERVER_FINAL},x=1")),
        ("the signature twice", format!("{SERVER_FINAL},{SERVER_FINAL}")),
        ("the client's own proof sent back", "v=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=".to_string()),
    ] {
        assert!(verify_server_final(&reply, &expected).is_err(), "{what}: accepted");
    }
}

#[test]
#[ignore = "not built yet"]
fn mg_u_15_a_server_first_message_that_weakens_or_breaks_the_exchange_is_refused_with_no_proof() {
    let with = |r: &str, s: &str, i: &str| format!("r={r},s={s},i={i}");
    let r = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
    let s = "W22ZaJ0SNY7soEsUEjb6gQ==";
    // Fewer iterations than 4096, the least RFC 7677 allows and the least Chopmark takes on
    // Postgres (pg.rs, LEAST_SCRAM_ITERATIONS).
    let few = client_final("pencil", &bare(), &with(r, s, "4095")).unwrap_err();
    assert!(few.contains("4095"), "{few}");
    for i in ["1", "0", "-1", "abc", "", "4294967296", "4096 "] {
        assert!(client_final("pencil", &bare(), &with(r, s, i)).is_err(), "iterations {i:?}");
    }
    assert!(client_final("pencil", &bare(), &with(r, s, "600000")).is_ok());
    // The server's nonce must start with the client's and add to it.
    assert!(client_final("pencil", &bare(), &with("someoneElsesNonce", s, "4096")).is_err());
    assert!(client_final("pencil", &bare(), &with(NONCE, s, "4096")).is_err(), "the server added nothing");
    // The salt must be base64 and not empty.
    assert!(client_final("pencil", &bare(), &with(r, "!!", "4096")).is_err());
    assert!(client_final("pencil", &bare(), &with(r, "", "4096")).is_err());
    // A mandatory extension, attributes out of order, a missing one, a server error.
    assert!(client_final("pencil", &bare(), &format!("m=ext,{}", with(r, s, "4096"))).is_err());
    assert!(client_final("pencil", &bare(), &format!("s={s},r={r},i=4096")).is_err());
    assert!(client_final("pencil", &bare(), &format!("r={r},i=4096")).is_err());
    assert!(client_final("pencil", &bare(), "e=invalid-proof").is_err());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_15_only_scram_sha_256_is_chosen_and_names_are_escaped_and_nonces_are_fresh() {
    assert_eq!(choose(&["SCRAM-SHA-256", "SCRAM-SHA-1"]), Ok("SCRAM-SHA-256"));
    assert_eq!(choose(&["SCRAM-SHA-1", "SCRAM-SHA-256"]), Ok("SCRAM-SHA-256"));
    for offered in [vec!["SCRAM-SHA-1"], vec!["PLAIN"], vec!["MONGODB-X509"], vec!["MONGODB-AWS"], vec!["MONGODB-OIDC"], vec!["GSSAPI"], vec![]] {
        assert!(choose(&offered).is_err(), "{offered:?}");
    }
    // RFC 5802: "," and "=" in a user name are written "=2C" and "=3D".
    assert_eq!(client_first("a=b,c", NONCE), "n,,n=a=3Db=2Cc,r=rOprNGfwEbeRWgbNEkqO");
    let (a, b) = (new_nonce(), new_nonce());
    assert_ne!(a, b);
    assert!(a.len() >= 24 && a.chars().all(|c| c.is_ascii_graphic() && c != ','), "{a}");
}

#[test]
#[ignore = "not built yet"]
fn mg_u_15_the_password_is_prepared_as_mongodb_prepares_it_or_refused_never_used_another_way() {
    // MongoDB prepares a SCRAM-SHA-256 password with SASLprep (RFC 4013). Chopmark either does
    // the same, giving the proof of the prepared password, or refuses the password with a
    // sentence (ASSUMPTIONS.md, R44). A proof of the unprepared text is never sent.
    let pencil = client_final("pencil", &bare(), SERVER_FIRST).unwrap().0;
    match client_final("pen\u{00AD}cil", &bare(), SERVER_FIRST) {
        Ok((m, _)) => assert_eq!(m, pencil, "soft hyphen: mapped to nothing (RFC 4013, 2.1)"),
        Err(why) => assert!(!why.is_empty()),
    }
    match client_final("pen\u{00A0}cil", &bare(), SERVER_FIRST) {
        Ok((m, _)) => assert_eq!(m, client_final("pen cil", &bare(), SERVER_FIRST).unwrap().0, "a no-break space is a space"),
        Err(why) => assert!(!why.is_empty()),
    }
    assert!(client_final("pen\u{0007}cil", &bare(), SERVER_FIRST).is_err(), "a control character is prohibited");
    assert!(client_final("\u{0627}1", &bare(), SERVER_FIRST).is_err(), "RFC 4013's bidi example");
}

// ---- OP_MSG framing ----------------------------------------------------------------------

const OP_MSG: i32 = 2013;
const BUDGET: usize = 1024 * 1024;

fn ok_body() -> Vec<u8> {
    doc(&[("ok", dbl(1.0))])
}

/// A reply frame built by hand: header, flags, sections, optional tail.
fn frame(response_to: i32, op_code: i32, flags: u32, sections: &[u8], tail: &[u8]) -> Vec<u8> {
    let len = 16 + 4 + sections.len() + tail.len();
    let mut f = (len as i32).to_le_bytes().to_vec();
    f.extend(99i32.to_le_bytes());
    f.extend(response_to.to_le_bytes());
    f.extend(op_code.to_le_bytes());
    f.extend(flags.to_le_bytes());
    f.extend(sections);
    f.extend(tail);
    f
}

fn kind0(body: &[u8]) -> Vec<u8> {
    let mut s = vec![0u8];
    s.extend(body);
    s
}

#[test]
#[ignore = "not built yet"]
fn mg_u_16_a_request_is_framed_exactly_and_a_plain_reply_is_read() {
    let body = doc(&[("hello", dbl(1.0)), ("$db", st("admin"))]);
    let f = encode(7, &body);
    let mut expected = ((21 + body.len()) as i32).to_le_bytes().to_vec();
    expected.extend(7i32.to_le_bytes());
    expected.extend(0i32.to_le_bytes());
    expected.extend(OP_MSG.to_le_bytes());
    expected.extend(0u32.to_le_bytes());
    expected.push(0);
    expected.extend(&body);
    assert_eq!(hex(&f), hex(&expected));
    let reply = frame(7, OP_MSG, 0, &kind0(&ok_body()), &[]);
    assert_eq!(decode_reply(&reply, 7, BUDGET).unwrap(), ok_body());
    let header: [u8; 16] = reply[..16].try_into().unwrap();
    assert_eq!(frame_length(&header, BUDGET), Ok(reply.len()));
}

#[test]
#[ignore = "not built yet"]
fn mg_u_16_a_reply_chopmark_did_not_ask_for_is_refused() {
    let body = kind0(&ok_body());
    let crc = [0u8; 4];
    let mut two = kind0(&ok_body());
    two.extend(kind0(&ok_body()));
    let mut kind1 = kind0(&ok_body());
    let seq_doc = ok_body();
    kind1.push(1);
    kind1.extend(((4 + 10 + seq_doc.len()) as i32).to_le_bytes());
    kind1.extend(b"documents\0");
    kind1.extend(&seq_doc);
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("a reply to another request", frame(8, OP_MSG, 0, &body, &[])),
        ("OP_REPLY", frame(7, 1, 0, &body, &[])),
        ("OP_COMPRESSED", frame(7, 2012, 0, &body, &[])),
        ("OP_QUERY", frame(7, 2004, 0, &body, &[])),
        ("checksumPresent, with a checksum", frame(7, OP_MSG, 1, &body, &crc)),
        ("moreToCome", frame(7, OP_MSG, 1 << 1, &body, &[])),
        ("exhaustAllowed", frame(7, OP_MSG, 1 << 16, &body, &[])),
        ("an unknown required flag", frame(7, OP_MSG, 1 << 5, &body, &[])),
        ("an unknown optional flag", frame(7, OP_MSG, 1 << 20, &body, &[])),
        ("no section", frame(7, OP_MSG, 0, &[], &[])),
        ("two body sections", frame(7, OP_MSG, 0, &two, &[])),
        ("a document sequence", frame(7, OP_MSG, 0, &kind1, &[])),
        ("section kind 2", frame(7, OP_MSG, 0, &[[2u8].as_slice(), &ok_body()].concat(), &[])),
        ("section kind 3", frame(7, OP_MSG, 0, &[[3u8].as_slice(), &ok_body()].concat(), &[])),
        ("bytes after the body", frame(7, OP_MSG, 0, &body, &[0])),
        ("a body that is not BSON", frame(7, OP_MSG, 0, &[0, 9, 0, 0, 0, 1, 0, 0, 0, 0], &[])),
        ("a body cut short", frame(7, OP_MSG, 0, &body[..body.len() - 3], &[])),
    ];
    for (what, f) in cases {
        let outcome = std::panic::catch_unwind(|| decode_reply(&f, 7, BUDGET));
        assert!(matches!(outcome, Ok(Err(_))), "{what}: not refused cleanly");
    }
    // A messageLength that disagrees with the frame.
    let mut lying = frame(7, OP_MSG, 0, &body, &[]);
    let n = lying.len() as i32;
    lying[..4].copy_from_slice(&(n + 4).to_le_bytes());
    assert!(decode_reply(&lying, 7, BUDGET).is_err());
    lying[..4].copy_from_slice(&(n - 1).to_le_bytes());
    assert!(decode_reply(&lying, 7, BUDGET).is_err());
}

#[test]
#[ignore = "not built yet"]
fn mg_u_16_a_length_over_the_budget_is_refused_from_the_header_before_anything_is_allocated() {
    let header = |len: i32, op: i32| -> [u8; 16] {
        let mut h = [0u8; 16];
        h[..4].copy_from_slice(&len.to_le_bytes());
        h[8..12].copy_from_slice(&7i32.to_le_bytes());
        h[12..16].copy_from_slice(&op.to_le_bytes());
        h
    };
    assert_eq!(frame_length(&header(BUDGET as i32, OP_MSG), BUDGET), Ok(BUDGET));
    for len in [BUDGET as i32 + 1, i32::MAX, 48_000_001, -1, i32::MIN, 0, 15, 20] {
        assert!(frame_length(&header(len, OP_MSG), BUDGET).is_err(), "messageLength {len}");
    }
    assert!(frame_length(&header(100, 1), BUDGET).is_err(), "not OP_MSG");
    assert!(frame_length(&header(100, 2012), BUDGET).is_err(), "compressed");
    // A whole reply over the budget is refused too, though well formed.
    let big = frame(7, OP_MSG, 0, &kind0(&doc(&[("s", st(&"x".repeat(2000)))])), &[]);
    assert!(decode_reply(&big, 7, 1000).is_err());
}
