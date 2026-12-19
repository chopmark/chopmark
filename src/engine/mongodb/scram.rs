// SCRAM-SHA-256 for MongoDB, as pure functions (engines plan 7.2 row 17, 7.8, 7.11; RFC 5802
// and RFC 7677). The wire client (a later job, once a server exists) sends what these make
// and hands them what the server sent; nothing here touches a socket.
//
// What a login must prove, and where it is checked:
//   - only SCRAM-SHA-256 is ever chosen: SCRAM-SHA-1, PLAIN (which carries the password),
//     X.509, AWS, OIDC and GSSAPI are refused (`choose`);
//   - the server's first message is read strictly, attribute by attribute in the order RFC
//     5802 gives (r, s, i), before any proof is computed: a mandatory extension (m=), a
//     server error (e=), a nonce that does not extend the client's, a salt that is not
//     canonical base64 or is empty, an iteration count that is not plain digits, under
//     4096 (the least RFC 7677 allows and the least Chopmark takes on Postgres), or over
//     MOST_ITERATIONS (1,000,000: a server asking for more would hold Chopmark to a slow login), and
//     anything after the iteration count, are each refused with no proof computed or sent;
//   - the server's final message must be exactly v=<base64 of the 32-byte ServerSignature
//     this login expects>, compared in constant time; anything else (no signature, e=, an
//     extension, a signature twice) is refused, so a server that does not know the
//     password is never believed (`verify_server_final`).
//
// The password (R44): MongoDB prepares a SCRAM-SHA-256 password with SASLprep (RFC 4013)
// before deriving its keys. Chopmark takes passwords of printable ASCII (U+0020 to U+007E)
// only, which SASLprep leaves exactly as they are (no character of them is mapped,
// normalised differently, prohibited or bidirectional), and refuses any other with a
// sentence. A password is never used unprepared and never prepared differently from the
// server. Chopmark's own accounts get passwords init makes, which are printable ASCII.
//
// The user name is written with "=" as "=3D" and "," as "=2C" (RFC 5802, 5.1).

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{KeyInit, Mac};
use sha2::{Digest, Sha256};

/// The one mechanism Chopmark uses.
pub const MECHANISM: &str = "SCRAM-SHA-256";
/// The fewest iterations taken (RFC 7677, section 4; Postgres's LEAST_SCRAM_ITERATIONS).
pub const LEAST_ITERATIONS: u32 = 4096;
/// The most iterations taken: about a second of work optimised. MongoDB's default is
/// 15000; a server asking for more holds Chopmark to a slow login (G1-20).
pub const MOST_ITERATIONS: u32 = 1_000_000;

type HmacSha256 = hmac::Hmac<Sha256>;

fn hmac(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(message);
    mac.finalize().into_bytes().into()
}

/// PBKDF2-HMAC-SHA-256 with one block of output: Hi() of RFC 5802.
fn hi(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let keyed = <HmacSha256 as KeyInit>::new_from_slice(password).expect("HMAC takes a key of any length");
    let mut mac = keyed.clone();
    mac.update(salt);
    mac.update(&1u32.to_be_bytes());
    let mut u: [u8; 32] = mac.finalize().into_bytes().into();
    let mut out = u;
    for _ in 1..iterations {
        let mut mac = keyed.clone();
        mac.update(&u);
        u = mac.finalize().into_bytes().into();
        for (o, x) in out.iter_mut().zip(u.iter()) {
            *o ^= x;
        }
    }
    out
}

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

/// Which mechanism to use from those the server offers for the user
/// (`saslSupportedMechs`): SCRAM-SHA-256, or a refusal naming what was offered.
pub fn choose(offered: &[String]) -> Result<&'static str, String> {
    if offered.iter().any(|m| m == MECHANISM) {
        return Ok(MECHANISM);
    }
    let list = if offered.is_empty() { "none".to_string() } else { offered.iter().map(|m| crate::refusal::json_string(m)).collect::<Vec<_>>().join(", ") };
    Err(format!(
        "The server offers no SCRAM-SHA-256 login for this user (it offers {list}). Chopmark logs in only with SCRAM-SHA-256, where the server proves that it knows the password; it sent no password. Create the user with mechanisms: [\"SCRAM-SHA-256\"]."
    ))
}

/// A fresh client nonce: 24 random bytes in base64, 32 printable characters, no ",".
pub fn new_nonce() -> String {
    STANDARD.encode(crate::util::random_bytes::<24>())
}

/// RFC 5802's saslname: "=" as "=3D", "," as "=2C".
fn sasl_name(user: &str) -> String {
    user.replace('=', "=3D").replace(',', "=2C")
}

/// The client's first message: the GS2 header "n,," (no channel binding) and the bare
/// message "n=<user>,r=<nonce>".
pub fn client_first(user: &str, nonce: &str) -> String {
    format!("n,,n={},r={nonce}", sasl_name(user))
}

/// The password as SASLprep gives it, or a refusal (see the module's header).
fn prepared(password: &str) -> Result<&str, String> {
    match password.chars().find(|c| !(' '..='~').contains(c)) {
        None => Ok(password),
        Some(c) => Err(format!(
            "The password holds a character outside printable ASCII (U+{:04X}). MongoDB prepares such passwords with SASLprep (RFC 4013), which Chopmark does not do, so it cannot log in with it the way the server checks it; it sent nothing. Use a password of printable ASCII letters, digits, spaces and symbols.",
            c as u32
        )),
    }
}

/// From the bare client-first message, its nonce.
fn client_nonce(client_first_bare: &str) -> Result<&str, String> {
    let mut parts = client_first_bare.split(',');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(n), Some(r), None) if n.starts_with("n=") && r.starts_with("r=") && r.len() > 2 => Ok(&r[2..]),
        _ => Err("The client's first message is not n=<user>,r=<nonce>.".into()),
    }
}

fn refuse(why: &str) -> String {
    format!("The server's SCRAM message {why}. Chopmark sent no proof and closed the connection.")
}

/// The client's final message and the ServerSignature the server must send back, from the
/// server's first message (R41). Every check of the module's header runs before the proof
/// is computed.
pub fn client_final(password: &str, client_first_bare: &str, server_first: &str) -> Result<(String, [u8; 32]), String> {
    let password = prepared(password)?;
    let ours = client_nonce(client_first_bare)?;
    if server_first.starts_with("e=") {
        return Err(refuse(&format!("is an error: {}", crate::refusal::json_string(&server_first[2..].chars().take(100).collect::<String>()))));
    }
    if server_first.starts_with("m=") {
        return Err(refuse("asks for an extension Chopmark does not know (m=)"));
    }
    let attributes: Vec<&str> = server_first.split(',').collect();
    let [r, s, i] = attributes.as_slice() else {
        return Err(refuse("is not exactly r=<nonce>,s=<salt>,i=<iterations>"));
    };
    let (Some(nonce), Some(salt), Some(iterations)) = (r.strip_prefix("r="), s.strip_prefix("s="), i.strip_prefix("i=")) else {
        return Err(refuse("is not r=<nonce>,s=<salt>,i=<iterations>, in that order"));
    };
    if !nonce.starts_with(ours) || nonce.len() == ours.len() {
        return Err(refuse("carries a nonce that does not extend Chopmark's own, so it may answer another login"));
    }
    if !nonce.bytes().all(|c| (0x21..=0x7E).contains(&c) && c != b',') {
        return Err(refuse("carries a nonce with characters RFC 5802 does not allow"));
    }
    let salt = STANDARD.decode(salt).ok().filter(|d| !d.is_empty() && STANDARD.encode(d) == *salt).ok_or_else(|| refuse("carries a salt that is not base64, or is empty"))?;
    let iterations: u32 = if !iterations.is_empty() && iterations.len() <= 10 && iterations.bytes().all(|c| c.is_ascii_digit()) && !(iterations.len() > 1 && iterations.starts_with('0')) {
        iterations.parse().map_err(|_| refuse(&format!("asks for {} iterations, which is not a count Chopmark reads", crate::refusal::json_string(iterations))))?
    } else {
        return Err(refuse(&format!("asks for {} iterations, which is not a count Chopmark reads", crate::refusal::json_string(iterations))));
    };
    if iterations < LEAST_ITERATIONS {
        return Err(refuse(&format!(
            "asks for {iterations} iterations, fewer than {LEAST_ITERATIONS}, the least the standard allows. A server that asks for so few may be trying to learn the password"
        )));
    }
    if iterations > MOST_ITERATIONS {
        return Err(refuse(&format!("asks for {iterations} iterations, more than the {MOST_ITERATIONS} Chopmark computes")));
    }
    let mut salted = hi(password.as_bytes(), &salt, iterations);
    let mut client_key = hmac(&salted, b"Client Key");
    let mut stored_key = sha256(&client_key);
    let without_proof = format!("c=biws,r={nonce}");
    let auth_message = format!("{client_first_bare},{server_first},{without_proof}");
    let mut client_signature = hmac(&stored_key, auth_message.as_bytes());
    let mut proof = client_key;
    for (p, s) in proof.iter_mut().zip(client_signature.iter()) {
        *p ^= s;
    }
    let mut server_key = hmac(&salted, b"Server Key");
    let server_signature = hmac(&server_key, auth_message.as_bytes());
    let message = format!("{without_proof},p={}", STANDARD.encode(proof));
    // The salted password is as good as the password for this server, and the keys lead to
    // it: none outlives this call (G1-20). No unsafe code, so this is a best effort the
    // optimiser is asked, through `black_box`, not to drop.
    for secret in [&mut salted, &mut client_key, &mut stored_key, &mut client_signature, &mut proof, &mut server_key] {
        secret.fill(0);
        std::hint::black_box(&secret);
    }
    Ok((message, server_signature))
}

/// Accepts exactly v=<base64 of the 32 bytes expected> (R42), compared in constant time.
pub fn verify_server_final(server_final: &str, expected: &[u8; 32]) -> Result<(), String> {
    let refused = |why: &str| {
        Err(format!(
            "The server's last SCRAM message {why}, so it has not proved that it knows the password. It may not be the server it claims to be; Chopmark closed the connection."
        ))
    };
    if server_final.starts_with("e=") {
        return refused("is an error instead of its signature");
    }
    let Some(v) = server_final.strip_prefix("v=") else {
        return refused("carries no signature");
    };
    let Some(got) = STANDARD.decode(v).ok().filter(|d| d.len() == 32 && STANDARD.encode(d) == v) else {
        return refused("does not carry a 32-byte signature, alone, in base64");
    };
    let mut diff = 0u8;
    for (a, b) in got.iter().zip(expected.iter()) {
        diff |= a ^ b;
    }
    if std::hint::black_box(diff) != 0 {
        return refused("carries a signature that is not the one for this password");
    }
    Ok(())
}

// ---- the conversation over saslStart and saslContinue ----------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Started,
    ProofSent,
    Proved,
    Done,
    Failed,
}

/// One SCRAM-SHA-256 login over MongoDB's `saslStart` and `saslContinue`, as pure checks the
/// wire client runs on each reply's `payload` and `done` (audit G1, "what only a server can
/// settle", item 8). The login is complete only when the server has proved it knows the
/// password: a reply that says `done: true` before its signature was checked (to `saslStart`,
/// or without `v=`) is refused; after the signature, the server either says `done: true`
/// (`skipEmptyExchange`) or the client sends one empty `saslContinue`, whose reply must be
/// empty and `done: true`. A call out of turn, or after a refusal, is refused.
pub struct Conversation {
    bare: String,
    expected: Option<[u8; 32]>,
    stage: Stage,
}

impl Conversation {
    /// Begins a login: the conversation and the `saslStart` payload.
    pub fn start(user: &str) -> (Conversation, String) {
        Conversation::start_with_nonce(user, &new_nonce())
    }

    pub fn start_with_nonce(user: &str, nonce: &str) -> (Conversation, String) {
        let first = client_first(user, nonce);
        let bare = first.strip_prefix("n,,").unwrap_or(&first).to_string();
        (Conversation { bare, expected: None, stage: Stage::Started }, first)
    }

    fn refuse(&mut self, why: &str) -> String {
        self.stage = Stage::Failed;
        format!("The server's SCRAM reply {why}. Chopmark closed the connection.")
    }

    /// The reply to `saslStart`: the payload of the `saslContinue` that carries the proof.
    pub fn on_server_first(&mut self, password: &str, payload: &str, done: bool) -> Result<String, String> {
        if self.stage != Stage::Started {
            return Err(self.refuse("came out of turn"));
        }
        if done {
            return Err(self.refuse("ends the login before the server proved it knows the password (done: true to saslStart)"));
        }
        match client_final(password, &self.bare, payload) {
            Ok((message, expected)) => {
                self.expected = Some(expected);
                self.stage = Stage::ProofSent;
                Ok(message)
            }
            Err(e) => {
                self.stage = Stage::Failed;
                Err(e)
            }
        }
    }

    /// The reply that carries the server's signature: Ok(true) when the login is complete,
    /// Ok(false) when one empty `saslContinue` must follow.
    pub fn on_server_final(&mut self, payload: &str, done: bool) -> Result<bool, String> {
        let (Stage::ProofSent, Some(expected)) = (self.stage, self.expected) else {
            return Err(self.refuse("came out of turn"));
        };
        if let Err(e) = verify_server_final(payload, &expected) {
            self.stage = Stage::Failed;
            return Err(e);
        }
        self.stage = if done { Stage::Done } else { Stage::Proved };
        Ok(done)
    }

    /// The reply to the empty `saslContinue`: empty, and `done: true`.
    pub fn on_last(&mut self, payload: &str, done: bool) -> Result<(), String> {
        if self.stage != Stage::Proved {
            return Err(self.refuse("came out of turn"));
        }
        if !payload.is_empty() || !done {
            return Err(self.refuse("goes on after the login was proved and complete"));
        }
        self.stage = Stage::Done;
        Ok(())
    }

    /// Whether the server has proved itself and the login is complete.
    pub fn done(&self) -> bool {
        self.stage == Stage::Done
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BARE: &str = "n=user,r=rOprNGfwEbeRWgbNEkqO";
    const R: &str = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";

    #[test]
    fn pbkdf2_matches_rfc_7914s_test_vector() {
        // RFC 7914, section 11: PBKDF2-HMAC-SHA256 ("passwd", "salt", 1), first 32 bytes.
        let got = hi(b"passwd", b"salt", 1);
        assert_eq!(crate::util::hex(&got), "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc");
    }

    #[test]
    fn each_refusal_says_why_and_that_nothing_was_sent() {
        let s = "W22ZaJ0SNY7soEsUEjb6gQ==";
        for (server_first, says) in [
            (format!("r={R},s={s},i=4096,x=1"), "not exactly r=<nonce>"),
            (format!("r={R},s={s},i=10000001"), "more than the 1000000"),
            (format!("r={R},s={s},i=04096"), "not a count"),
            (format!("r={R}\u{7f},s={s},i=4096"), "RFC 5802 does not allow"),
            (format!("r={R},s=W2==,i=4096"), "not base64"),
            ("e=other".to_string(), "is an error"),
        ] {
            let e = client_final("pencil", BARE, &server_first).unwrap_err();
            assert!(e.contains(says) && e.contains("sent no proof"), "{server_first}: {e}");
        }
        assert!(client_final("pencil", "n=user", &format!("r={R},s={s},i=4096")).is_err());
        assert!(client_final("pässword", BARE, &format!("r={R},s={s},i=4096")).unwrap_err().contains("U+00E4"));
        assert!(verify_server_final("v=", &[0; 32]).unwrap_err().contains("closed the connection"));
        assert!(choose(&[]).unwrap_err().contains("offers none"));
        assert!(choose(&["PLAIN".into()]).unwrap_err().contains("\"PLAIN\""));
    }

    #[test]
    fn a_space_is_part_of_a_password() {
        let s = "W22ZaJ0SNY7soEsUEjb6gQ==";
        let a = client_final("pen cil", BARE, &format!("r={R},s={s},i=4096")).unwrap();
        let b = client_final("pencil", BARE, &format!("r={R},s={s},i=4096")).unwrap();
        assert_ne!(a, b);
    }

    const FIRST: &str = "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";
    const FINAL: &str = "v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=";

    #[test]
    fn a_conversation_is_complete_only_after_the_signature() {
        // With skipEmptyExchange: done with the signature.
        let (mut c, first) = Conversation::start_with_nonce("user", "rOprNGfwEbeRWgbNEkqO");
        assert_eq!(first, "n,,n=user,r=rOprNGfwEbeRWgbNEkqO");
        assert!(c.on_server_first("pencil", FIRST, false).unwrap().ends_with("p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ="));
        assert!(!c.done());
        assert_eq!(c.on_server_final(FINAL, true), Ok(true));
        assert!(c.done());
        // Without it: one empty exchange.
        let (mut c, _) = Conversation::start_with_nonce("user", "rOprNGfwEbeRWgbNEkqO");
        c.on_server_first("pencil", FIRST, false).unwrap();
        assert_eq!(c.on_server_final(FINAL, false), Ok(false));
        assert!(!c.done());
        assert!(c.on_last("", true).is_ok() && c.done());
    }

    #[test]
    fn a_conversation_refuses_done_before_the_proof_and_anything_out_of_turn() {
        let fresh = || {
            let (mut c, _) = Conversation::start_with_nonce("user", "rOprNGfwEbeRWgbNEkqO");
            c.on_server_first("pencil", FIRST, false).unwrap();
            c
        };
        let (mut c, _) = Conversation::start_with_nonce("user", "rOprNGfwEbeRWgbNEkqO");
        assert!(c.on_server_first("pencil", FIRST, true).unwrap_err().contains("done: true to saslStart"));
        assert!(c.on_server_final(FINAL, true).is_err(), "refused once, refused for good");
        let mut c = fresh();
        assert!(c.on_server_final("", true).is_err() && !c.done(), "done without a signature");
        let mut c = fresh();
        assert!(c.on_server_final("v=AAAA", true).is_err() && !c.done());
        let mut c = fresh();
        assert!(c.on_last("", true).is_err(), "out of turn");
        let mut c = fresh();
        c.on_server_final(FINAL, false).unwrap();
        assert!(c.on_last("x", true).is_err() && !c.done());
        let mut c = fresh();
        c.on_server_final(FINAL, false).unwrap();
        assert!(c.on_last("", false).is_err() && !c.done());
    }

    #[test]
    fn a_server_asking_for_more_than_a_million_iterations_is_refused() {
        let e = client_final("pencil", BARE, &format!("r={R},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=1000001")).unwrap_err();
        assert!(e.contains("more than the 1000000"), "{e}");
    }

    /// Random server messages: refused or (only when they are exactly r=…,s=…,i=… with this
    /// login's nonce extended) answered; never a panic. Iteration counts stay at 4096 or
    /// fail, so the run is short.
    #[test]
    fn fuzz_server_messages_never_panic() {
        let pieces: &[&str] = &["r=", "s=", "i=", "m=", "e=", ",", "=", R, "rOprNGfwEbeRWgbNEkqO", "W22ZaJ0SNY7soEsUEjb6gQ==", "4096", "0", "x", "é", "\u{0}", "v="];
        let mut x: u64 = 0x5C4A_0000_0000_0005;
        let mut answered = 0;
        for _ in 0..20_000 {
            let mut m = String::new();
            for _ in 0..(x % 9) {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                m.push_str(pieces[(x % pieces.len() as u64) as usize]);
            }
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            if client_final("pencil", BARE, &m).is_ok() {
                answered += 1;
                assert!(m.starts_with(&format!("r={R}")) || m.starts_with("r=rOprNGfwEbeRWgbNEkqO"), "{m}");
            }
            let _ = verify_server_final(&m, &[0; 32]);
        }
        assert!(answered < 20_000);
    }
}
