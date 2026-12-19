// Small pure helpers: random bytes, ids, digests, encodings and ISO times.

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

/// Runs work that can take a while on one thread (reading, parsing and drawing a large record)
/// so that it does not hold one of serve's runtime threads: on the multi-thread runtime the
/// thread hands its other tasks on first (`block_in_place`), so the review page, the agent's
/// other calls and recovery go on meanwhile (ruling G2). Elsewhere (a test's runtime, no
/// runtime) it simply runs. What it returns is the same either way.
pub fn off_runtime<R>(work: impl FnOnce() -> R) -> R {
    match tokio::runtime::Handle::try_current() {
        Ok(h) if h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => tokio::task::block_in_place(work),
        _ => work(),
    }
}

/// The text of a fault (a panic's message), as serve writes it to its log (rulings E6, B7 and C3):
/// every control character is dropped, and so is every character the pages name as one a person
/// cannot see or that turns the text around it (`page::unseen_characters`); then at most 500
/// characters are kept. So the text is one line, shows as it is, and stays short. One rule for
/// every such line.
pub fn for_the_log(text: &str) -> String {
    let unseen = crate::page::unseen_characters(text);
    text.chars().filter(|c| !c.is_control() && !unseen.contains(c)).take(500).collect()
}

/// At most this many of the agent's large records are read and drawn, or checked and saved, at
/// once, off the runtime's threads (`agent_heavy`): so the agent's calls cannot hold the
/// machine's cores, or serve's memory, by asking at once for many large records (ruling G2).
static AGENT_HEAVY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

/// A record at least this large counts as large for `agent_heavy`.
pub const LARGE_RECORD: u64 = 256 * 1024;

/// `off_runtime` for work the agent's calls ask for on a large record: it waits its turn, without
/// holding a thread, behind at most AGENT_HEAVY others. The review page's own work does not wait
/// here.
pub async fn agent_heavy<R>(work: impl FnOnce() -> R) -> R {
    let _turn = AGENT_HEAVY.acquire().await;
    off_runtime(work)
}

/// At most this many of the agent's large requests (a body of LARGE_RECORD bytes or more) are
/// parsed and answered at once (ruling P2-1): the JSON of one such body takes many times its size
/// in memory while the request is answered, so four sent at once would hold four times that.
static AGENT_LARGE_REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

/// The turn of one large request of the agent's, waited for without holding a thread, and held
/// until the request is answered. A request never waits for it while it holds another turn.
pub async fn large_request_turn() -> Option<tokio::sync::SemaphorePermit<'static>> {
    AGENT_LARGE_REQUESTS.acquire().await.ok()
}

/// A change's page is a heavy render when its record on disk is at least this large (ruling A4
/// of the second Postgres round; the same line as the agent's large records).
pub const HEAVY_PAGE_RECORD: u64 = 256 * 1024;

/// At most this many heavy renders of a change's page run at once (ruling A4).
pub const HEAVY_PAGE_RENDERS: usize = 2;

static PAGE_HEAVY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(HEAVY_PAGE_RENDERS);

/// `off_runtime` for drawing a heavy page (ruling A4): it waits its turn, without holding a
/// thread, behind at most HEAVY_PAGE_RENDERS others; the person gets the page when its turn
/// comes, with no error. Reading the record, drawing the page and the page itself are made
/// inside the turn, so eight loads at once hold the memory of two.
pub async fn page_heavy<R>(work: impl FnOnce() -> R) -> R {
    let _turn = PAGE_HEAVY.acquire().await;
    off_runtime(work)
}

/// Writes one line of serve's log (the line and a newline, in one write) to standard error, and
/// ignores a failed write: a log that cannot be written never ends serve (ruling P1A-17).
pub fn log_line(line: &str) {
    use std::io::Write;
    let mut text = String::with_capacity(line.len() + 1);
    text.push_str(line);
    text.push('\n');
    let _ = std::io::stderr().lock().write_all(text.as_bytes());
}

/// Fills a buffer from the operating system's random source. A machine
/// without one cannot run Chopmark safely, so this stops the process.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("the operating system's random source failed");
    out
}

/// 32 random bytes in base64url without padding: 43 characters.
pub fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<32>())
}

/// A random (version 4) UUID in lower case.
pub fn uuid_v4() -> String {
    let mut b = random_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// True for a lower-case UUID as Chopmark writes them.
pub fn is_change_id(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != 36 {
        return false;
    }
    b.iter().enumerate().all(|(i, c)| match i {
        8 | 13 | 18 | 23 => *c == b'-',
        _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
    })
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

pub fn sha256_hex(text: &str) -> String {
    hex(&sha256(text.as_bytes()))
}

/// HMAC-SHA-256 of `message` under `key`.
pub fn keyed_hash(key: &[u8], message: &[u8]) -> [u8; 32] {
    use hmac::{KeyInit, Mac};
    let mut mac = <hmac::Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(message);
    mac.finalize().into_bytes().into()
}

pub fn base64_std(data: &[u8]) -> String {
    STANDARD.encode(data)
}

pub fn base64_std_decode(text: &str) -> Option<Vec<u8>> {
    STANDARD.decode(text).ok()
}

/// Compares two secrets in time that does not depend on where they differ:
/// both are hashed first, so lengths do not leak either.
pub fn same_secret(a: &[u8], b: &[u8]) -> bool {
    let (x, y) = (sha256(a), sha256(b));
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= x[i] ^ y[i];
    }
    std::hint::black_box(diff) == 0
}

/// Milliseconds since 1970-01-01T00:00:00Z.
pub fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    }
}

/// The current time as ISO 8601 in UTC with milliseconds, like `2026-12-12T10:11:12.345Z`.
pub fn now_iso() -> String {
    iso_from_ms(now_ms())
}

pub fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    let (hh, mm, ss, mss) = (rem / 3_600_000, (rem / 60_000) % 60, (rem / 1000) % 60, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{mss:03}Z")
}

/// A future whose panic is caught where it is polled: the value, or what the panic said. What
/// the future held is dropped with it. Recovery runs each change's round in one (audit P2A-9).
pub struct CatchPanic<F>(pub std::pin::Pin<Box<F>>);

impl<F: std::future::Future> std::future::Future for CatchPanic<F> {
    type Output = Result<F::Output, String>;

    fn poll(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        let inner = self.0.as_mut();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| inner.poll(cx))) {
            Ok(std::task::Poll::Ready(v)) => std::task::Poll::Ready(Ok(v)),
            Ok(std::task::Poll::Pending) => std::task::Poll::Pending,
            Err(payload) => {
                let said = payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "a panic with no message".to_string());
                std::task::Poll::Ready(Err(said))
            }
        }
    }
}

/// Reads `YYYY-MM-DDTHH:MM:SS[.fff]Z` back into milliseconds. Anything else is None, and nothing
/// panics (audit P2A-9): the text is read as bytes, so no position can fall inside a character,
/// and any text that is not plain ASCII is not a time.
pub fn ms_from_iso(text: &str) -> Option<i64> {
    if !text.is_ascii() {
        return None;
    }
    let b = text.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || *b.last()? != b'Z' {
        return None;
    }
    let num = |s: &[u8]| -> Option<i64> {
        if !s.is_empty() && s.iter().all(u8::is_ascii_digit) { std::str::from_utf8(s).ok()?.parse().ok() } else { None }
    };
    let (y, mo, d) = (num(&b[0..4])?, num(&b[5..7])?, num(&b[8..10])?);
    let (h, mi, s) = (num(&b[11..13])?, num(&b[14..16])?, num(&b[17..19])?);
    let mut ms = 0;
    let rest = &b[19..b.len() - 1];
    if !rest.is_empty() {
        let frac = rest.strip_prefix(b".")?;
        if frac.is_empty() || frac.len() > 9 || !frac.iter().all(u8::is_ascii_digit) {
            return None;
        }
        let mut digits = [b'0'; 3];
        for (i, c) in frac.iter().take(3).enumerate() {
            digits[i] = *c;
        }
        ms = num(&digits)?;
    }
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    Some(days_from_civil(y, mo, d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + s * 1000 + ms)
}

/// A moment as the clock on this machine shows it (design section 24: the pages show
/// local times, as the person's own clock does).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalTime {
    pub year: i64,
    pub month: i64,
    pub day: i64,
    pub hour: i64,
    pub minute: i64,
    pub second: i64,
    /// 0 is Sunday.
    pub weekday: i64,
    /// Days since 1970-01-01 in local time, for comparing dates.
    pub days: i64,
}

/// The offset of this machine's local time from UTC at that moment, in seconds, from the
/// operating system's time zone rules. 0 where they cannot be read.
pub fn local_offset_seconds(ms: i64) -> i64 {
    #[cfg(unix)]
    {
        let t: libc::time_t = ms.div_euclid(1000) as libc::time_t;
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        // localtime_r is the thread-safe form; it reads the zone rules (TZ or /etc/localtime).
        if unsafe { libc::localtime_r(&t, &mut tm) }.is_null() {
            return 0;
        }
        tm.tm_gmtoff as i64
    }
    #[cfg(not(unix))]
    {
        let _ = ms;
        0
    }
}

/// A moment in milliseconds since 1970, as local time with the given offset.
pub fn local_time_with_offset(ms: i64, offset_seconds: i64) -> LocalTime {
    let local = ms + offset_seconds * 1000;
    let days = local.div_euclid(86_400_000);
    let rem = local.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    LocalTime {
        year,
        month,
        day,
        hour: rem / 3_600_000,
        minute: (rem / 60_000) % 60,
        second: (rem / 1000) % 60,
        weekday: (days + 4).rem_euclid(7),
        days,
    }
}

pub fn local_time(ms: i64) -> LocalTime {
    local_time_with_offset(ms, local_offset_seconds(ms))
}

/// Reads a time as Postgres writes a `timestamptz` under the fixed session settings (ISO
/// dates; `2026-12-17 05:58:05.910032+00`, the offset as `+HH`, `+HH:MM` or `+HH:MM:SS`)
/// into milliseconds, the fraction cut to whole milliseconds. Anything else is None.
pub fn ms_from_pg_time(text: &str) -> Option<i64> {
    // Such a time is plain ASCII; anything else is not one, and no slice below can then fall
    // inside a character (audit P2A-9).
    if !text.is_ascii() {
        return None;
    }
    let b = text.as_bytes();
    if b.len() < 22 || b[4] != b'-' || b[7] != b'-' || b[10] != b' ' || b[13] != b':' || b[16] != b':' || !text.is_char_boundary(19) {
        return None;
    }
    let sign_at = text[19..].find(['+', '-']).map(|i| i + 19)?;
    let (fraction, offset) = (&text[19..sign_at], &text[sign_at..]);
    let utc = ms_from_iso(&format!("{}T{}{fraction}Z", &text[0..10], &text[11..19]))?;
    let parts: Vec<&str> = offset[1..].split(':').collect();
    if parts.len() > 3 || parts.iter().any(|p| p.len() != 2 || !p.bytes().all(|c| c.is_ascii_digit())) {
        return None;
    }
    let n = |i: usize| parts.get(i).map_or(0, |p| p.parse::<i64>().unwrap_or(0));
    let seconds = n(0) * 3600 + n(1) * 60 + n(2);
    Some(if offset.starts_with('-') { utc + seconds * 1000 } else { utc - seconds * 1000 })
}

/// `2026-12-17 11:28:05 +05:30`: a moment in this machine's local time, in whole seconds,
/// with its offset from UTC.
#[cfg_attr(not(test), allow(dead_code))]
pub fn local_full(ms: i64) -> String {
    let offset = local_offset_seconds(ms);
    let t = local_time_with_offset(ms, offset);
    let (sign, a) = if offset < 0 { ('-', -offset) } else { ('+', offset) };
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02} {sign}{:02}:{:02}", t.year, t.month, t.day, t.hour, t.minute, t.second, a / 3600, (a % 3600) / 60)
}

// Howard Hinnant's algorithms for the proleptic Gregorian calendar.
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Quotes a word for a POSIX shell only when it needs quoting.
pub fn shell_word(word: &str) -> String {
    let plain = !word.is_empty() && word.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-./:=,@%+".contains(&c));
    if plain { word.to_string() } else { format!("'{}'", word.replace('\'', "'\\''")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_keyed_hash_is_hmac_sha256() {
        // RFC 4231, test cases 1 and 2.
        assert_eq!(hex(&keyed_hash(&[0x0b; 20], b"Hi There")), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        assert_eq!(hex(&keyed_hash(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn iso_times_round_trip() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_ms(1_709_210_096_789), "2024-02-29T12:34:56.789Z");
        assert_eq!(ms_from_iso("2024-02-29T12:34:56.789Z"), Some(1_709_210_096_789));
        assert_eq!(ms_from_iso("2024-02-29T12:34:56Z"), Some(1_709_210_096_000));
        assert_eq!(iso_from_ms(-1), "1969-12-31T23:59:59.999Z");
        for ms in [0, 951_782_400_000, 4_102_444_800_123, 1_765_500_000_000] {
            assert_eq!(ms_from_iso(&iso_from_ms(ms)), Some(ms));
        }
        assert_eq!(ms_from_iso("2024-02-29 12:34:56Z"), None);
        assert_eq!(ms_from_iso("not a time"), None);
        assert_eq!(ms_from_iso("2024-13-01T00:00:00.000Z"), None);
    }

    #[test]
    fn uuids_are_version_4_and_recognised() {
        let id = uuid_v4();
        assert!(is_change_id(&id), "{id}");
        assert_eq!(&id[14..15], "4");
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
        assert_ne!(uuid_v4(), id);
        assert!(!is_change_id("0F8FAD5B-D9CB-469F-A165-70867728950E"));
        assert!(!is_change_id("../../etc/passwd"));
        assert!(!is_change_id("0f8fad5b-d9cb-469f-a165-70867728950e.json"));
    }

    #[test]
    fn tokens_are_43_base64url_characters() {
        let t = random_token();
        assert_eq!(t.len(), 43);
        assert!(t.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
    }

    #[test]
    fn secrets_compare_by_value() {
        assert!(same_secret(b"abc", b"abc"));
        assert!(!same_secret(b"abc", b"abd"));
        assert!(!same_secret(b"abc", b"abcd"));
    }

    #[test]
    fn the_databases_commit_time_is_read_in_whole_milliseconds_and_shown_in_local_time() {
        // Design section 24.13 (M5): the receipt's "Committed" in local time, whole seconds.
        let utc = ms_from_iso("2026-12-17T05:58:05.910Z").unwrap();
        assert_eq!(ms_from_pg_time("2026-12-17 05:58:05.910032+00"), Some(utc));
        assert_eq!(ms_from_pg_time("2026-12-17 11:28:05.910032+05:30"), Some(utc));
        assert_eq!(ms_from_pg_time("2026-12-17 00:58:05.91-05"), Some(utc));
        assert_eq!(ms_from_pg_time("2026-12-17 05:58:05+00"), Some(utc - 910));
        for bad in ["", "2026-12-17T05:58:05Z", "2026-12-17 05:58:05", "2026-12-17 05:58:05+0", "2026-12-17 05:58:05.9x+00", "12345-12-17 05:58:05+00"] {
            assert_eq!(ms_from_pg_time(bad), None, "{bad}");
        }
        let shown = local_full(utc);
        let offset = local_offset_seconds(utc);
        let t = local_time_with_offset(utc, offset);
        assert!(shown.starts_with(&format!("{:04}-{:02}-{:02} {:02}:{:02}:05 ", t.year, t.month, t.day, t.hour, t.minute)), "{shown}");
        assert_eq!(shown.len(), "2026-12-17 11:28:05 +05:30".len(), "{shown}");
    }

    #[test]
    fn shell_words_are_quoted_only_when_needed() {
        assert_eq!(shell_word("public.items.set_updated_at"), "public.items.set_updated_at");
        assert_eq!(shell_word("/tmp/a b"), "'/tmp/a b'");
        assert_eq!(shell_word("it's"), "'it'\\''s'");
        assert_eq!(shell_word(""), "''");
    }
}
