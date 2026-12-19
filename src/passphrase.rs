// The approval passphrase, stored only as a slow salted hash (scrypt), and the
// limit on wrong attempts.

use crate::util::{base64_std, base64_std_decode, random_bytes, same_secret};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use unicode_normalization::UnicodeNormalization;

pub const MIN_PASSPHRASE_LENGTH: usize = 12;

/// Cost parameters: N = 2^17, r = 8, p = 1, 32-byte key (about 128 MiB and a fraction of a second).
const LOG_N: u8 = 17;
const R: u32 = 8;
const P: u32 = 1;
const KEY_LENGTH: usize = 32;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PassphraseHash {
    pub algorithm: String,
    #[serde(rename = "N")]
    pub n: u64,
    pub r: u32,
    pub p: u32,
    #[serde(rename = "keyLength")]
    pub key_length: usize,
    pub salt: String,
    pub hash: String,
}

fn derive(passphrase: &str, salt: &[u8], log_n: u8, r: u32, p: u32, key_length: usize) -> Result<Vec<u8>, String> {
    let normalized: String = passphrase.nfc().collect();
    let params = scrypt::Params::new(log_n, r, p).map_err(|_| "The stored passphrase hash has invalid cost parameters.".to_string())?;
    let mut key = vec![0u8; key_length];
    scrypt::scrypt(normalized.as_bytes(), salt, &params, &mut key).map_err(|_| "The stored passphrase hash has an invalid key length.".to_string())?;
    Ok(key)
}

/// The length JavaScript would report (UTF-16 code units), so the rule reads the same everywhere.
pub fn long_enough(passphrase: &str) -> bool {
    passphrase.encode_utf16().count() >= MIN_PASSPHRASE_LENGTH
}

pub fn hash_passphrase(passphrase: &str) -> Result<PassphraseHash, String> {
    hash_with(passphrase, LOG_N, R, P)
}

fn hash_with(passphrase: &str, log_n: u8, r: u32, p: u32) -> Result<PassphraseHash, String> {
    if !long_enough(passphrase) {
        return Err(format!("The passphrase must be at least {MIN_PASSPHRASE_LENGTH} characters."));
    }
    let salt = random_bytes::<16>();
    let key = derive(passphrase, &salt, log_n, r, p, KEY_LENGTH)?;
    Ok(PassphraseHash { algorithm: "scrypt".into(), n: 1u64 << log_n, r, p, key_length: KEY_LENGTH, salt: base64_std(&salt), hash: base64_std(&key) })
}

pub fn verify_passphrase(passphrase: &str, stored: &PassphraseHash) -> bool {
    if stored.algorithm != "scrypt"
        || !stored.n.is_power_of_two()
        || stored.n < 2
        || stored.n > 1 << 22
        || stored.r == 0
        || stored.r > 64
        || stored.p == 0
        || stored.p > 16
    {
        return false;
    }
    let (Some(salt), Some(expected)) = (base64_std_decode(&stored.salt), base64_std_decode(&stored.hash)) else { return false };
    if expected.is_empty() || expected.len() > 1024 {
        return false;
    }
    match derive(passphrase, &salt, stored.n.trailing_zeros() as u8, stored.r, stored.p, expected.len()) {
        Ok(key) => same_secret(&key, &expected),
        Err(_) => false,
    }
}

/// Counts wrong attempts in a sliding window and refuses all attempts while too many have failed.
///
/// An attempt is counted when it begins, before the slow passphrase check, and
/// taken back only when the passphrase was right. So many guesses sent at once
/// cannot all pass the check before the first failure is counted.
pub struct AttemptLimiter {
    max_failures: usize,
    window_ms: i64,
    /// (time, ticket) of each attempt that failed or is still being checked, oldest first.
    attempts: VecDeque<(i64, u64)>,
    next_ticket: u64,
}

impl AttemptLimiter {
    pub fn new(max_failures: u64, window_seconds: u64) -> AttemptLimiter {
        AttemptLimiter {
            max_failures: max_failures as usize,
            window_ms: (window_seconds as i64).saturating_mul(1000),
            attempts: VecDeque::new(),
            next_ticket: 0,
        }
    }

    fn prune(&mut self, now: i64) {
        while self.attempts.front().is_some_and(|(at, _)| now - at >= self.window_ms) {
            self.attempts.pop_front();
        }
    }

    /// Seconds to wait before another attempt is allowed, or 0.
    pub fn retry_after_seconds(&mut self, now: i64) -> u64 {
        self.prune(now);
        if self.attempts.len() < self.max_failures {
            return 0;
        }
        let oldest = self.attempts[0].0;
        let ms = (oldest + self.window_ms - now).max(1);
        ((ms + 999) / 1000).max(1) as u64
    }

    /// How many more wrong passphrases are allowed before attempts are refused, for the page's
    /// words ("4 tries left."). It reads the count and changes nothing.
    pub fn left(&mut self, now: i64) -> usize {
        self.prune(now);
        self.max_failures.saturating_sub(self.attempts.len())
    }

    /// Starts an attempt: a ticket, counted as a failure until `succeeded`, or the seconds to wait.
    pub fn begin(&mut self, now: i64) -> Result<u64, u64> {
        let wait = self.retry_after_seconds(now);
        if wait > 0 {
            return Err(wait);
        }
        self.next_ticket += 1;
        self.attempts.push_back((now, self.next_ticket));
        Ok(self.next_ticket)
    }

    /// The passphrase was right: this attempt does not count.
    pub fn succeeded(&mut self, ticket: u64) {
        self.attempts.retain(|(_, t)| *t != ticket);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_prototype_derivation() {
        // Node: crypto.scryptSync("correct horse battery".normalize("NFC"), Buffer.from("0123456789abcdef"), 32, {N: 1024, r: 8, p: 1}).
        let key = derive("correct horse battery", b"0123456789abcdef", 10, 8, 1, 32).unwrap();
        assert_eq!(base64_std(&key), "xXt6EAFzAOlee5Hgl8R5+kLA6sDARjRcMGtm6fZJsa8=");
    }

    #[test]
    fn verifies_the_right_passphrase_only_and_normalises_first() {
        let stored = hash_with("caf\u{e9} au lait, please", 10, 8, 1).unwrap();
        assert_eq!(stored.n, 1024);
        assert!(verify_passphrase("caf\u{e9} au lait, please", &stored));
        assert!(verify_passphrase("cafe\u{301} au lait, please", &stored), "NFC: e + combining accent equals é");
        assert!(!verify_passphrase("cafe au lait, please", &stored));
        let mut tampered = stored.clone();
        tampered.n = 1000;
        assert!(!verify_passphrase("caf\u{e9} au lait, please", &tampered));
    }

    #[test]
    fn refuses_short_passphrases() {
        assert!(hash_with("short", 10, 8, 1).is_err());
        assert!(!long_enough("eleven char"));
        assert!(long_enough("twelve chars"));
    }

    #[test]
    fn the_production_cost_is_n_2_17() {
        assert_eq!(1u64 << LOG_N, 131_072);
    }

    #[test]
    fn limits_wrong_attempts_in_a_window() {
        let mut l = AttemptLimiter::new(3, 600);
        assert_eq!(l.retry_after_seconds(0), 0);
        l.begin(0).unwrap();
        l.begin(1000).unwrap();
        assert_eq!(l.retry_after_seconds(1000), 0);
        l.begin(2000).unwrap();
        assert_eq!(l.begin(2000), Err(598));
        assert_eq!(l.retry_after_seconds(599_500), 1);
        assert_eq!(l.retry_after_seconds(600_000), 0, "the first failure left the window");
    }

    #[test]
    fn attempts_count_while_they_are_checked_and_right_ones_are_taken_back() {
        let mut l = AttemptLimiter::new(2, 600);
        // Two guesses arrive together: both are counted before either is checked, so a third waits.
        let a = l.begin(0).unwrap();
        let b = l.begin(0).unwrap();
        assert!(l.begin(0).is_err());
        // One was right: it no longer counts, and one more attempt may begin.
        l.succeeded(a);
        let c = l.begin(10).unwrap();
        assert!(l.begin(10).is_err());
        l.succeeded(b);
        l.succeeded(c);
        assert_eq!(l.retry_after_seconds(10), 0);
    }

    #[test]
    fn the_tries_left_are_read_without_changing_the_count() {
        // Design section 26.3: "Wrong passphrase. 4 tries left."
        let mut l = AttemptLimiter::new(5, 600);
        assert_eq!(l.left(0), 5);
        let t = l.begin(0).unwrap();
        assert_eq!((l.left(1), l.left(1)), (4, 4));
        l.succeeded(t);
        assert_eq!(l.left(2), 5);
        for _ in 0..5 {
            l.begin(3).unwrap();
        }
        assert_eq!(l.left(4), 0);
        assert!(l.begin(4).is_err());
        assert_eq!(l.left(600_004), 5, "the window passed");
    }

}
