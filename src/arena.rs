// glibc's malloc arenas, on Linux with glibc only (docs/NOTES.md).
//
// glibc keeps freed memory in one arena per thread, and serve's large, short-lived buffers
// leave each arena mostly empty and still held. With one arena, serve holds much less. On
// every other platform there is nothing to do, and nothing here changes what the program does.

/// What `limit_to_one` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arenas {
    /// glibc's malloc keeps one arena from now on.
    One,
    /// The person set MALLOC_ARENA_MAX: their value stands.
    TheirValue,
    /// glibc did not accept the limit (mallopt returned 0).
    Refused,
    /// Not Linux with glibc: nothing to do.
    NothingToDo,
}

/// serve's line on standard error, at start, when glibc did not accept the limit.
pub const REFUSED: &str = "chopmark: glibc did not accept the limit of one malloc arena. serve goes on with glibc's defaults, which can hold much more memory.";

/// main's first act, before any other thread exists: on Linux with glibc, glibc's malloc keeps
/// one arena, unless the person set MALLOC_ARENA_MAX. Elsewhere it does nothing.
pub fn limit_to_one() -> Arenas {
    limit(cfg!(all(target_os = "linux", target_env = "gnu")))
}

fn limit(glibc: bool) -> Arenas {
    if !glibc {
        return Arenas::NothingToDo;
    }
    if std::env::var_os("MALLOC_ARENA_MAX").is_some() {
        return Arenas::TheirValue;
    }
    if one_arena() { Arenas::One } else { Arenas::Refused }
}

/// As glibc's malloc.h defines it.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const M_ARENA_MAX: core::ffi::c_int = -8;

#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe extern "C" {
    fn mallopt(param: core::ffi::c_int, value: core::ffi::c_int) -> core::ffi::c_int;
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn one_arena() -> bool {
    // Sound: mallopt takes and returns plain integers, and main calls this once, before any other thread exists.
    unsafe { mallopt(M_ARENA_MAX, 1) != 0 }
}

/// Never reached: `limit` returns first on every platform but Linux with glibc.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn one_arena() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elsewhere_there_is_nothing_to_do() {
        assert_eq!(limit(false), Arenas::NothingToDo);
    }

    // Other tests' threads may run meanwhile; mallopt takes glibc's lock on its main arena,
    // and only the answer is checked here.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    #[test]
    fn glibc_accepts_one_arena() {
        let expected = if std::env::var_os("MALLOC_ARENA_MAX").is_some() { Arenas::TheirValue } else { Arenas::One };
        assert_eq!(limit_to_one(), expected);
    }
}
