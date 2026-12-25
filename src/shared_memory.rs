// The shared memory a Postgres leaves when it is killed, for `chopmark demo` (design section 37.6).
// Postgres makes one small System V segment for a cluster, writes its id into postmaster.pid, and
// takes the inode number of the cluster's folder as its key. Nothing removes the segment of a killed
// one until the machine starts again. A file can name any segment, so what a segment is, is asked
// of the system, and only one that is wholly the cluster's own is removed.

use crate::processes;

/// The segment a cluster's postmaster.pid names, and the inode number of that cluster's folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Segment {
    pub id: i32,
    inode: u64,
}

/// Why a segment is in use: a process is attached to it.
pub const ATTACHED: &str = "a program still uses it";

/// What is so now of a segment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// There is none of this id.
    Gone,
    /// It is the cluster's, and nothing uses it.
    Free,
    /// It is the cluster's, and a process still has it or its maker still runs.
    Used(&'static str),
    /// It is not the cluster's.
    Foreign(&'static str),
}

/// What the system says of a segment.
#[derive(Clone, Copy)]
struct Facts {
    owner: u32,
    key: i32,
    attached: u64,
    maker: i32,
}

impl Segment {
    /// The seventh line of a postmaster.pid is the segment's key and its id.
    pub fn named(pid_file: &str, inode: u64) -> Option<Segment> {
        let id = pid_file.lines().nth(6)?.split_whitespace().nth(1)?.parse().ok()?;
        Some(Segment { id, inode })
    }

    pub fn state(&self) -> State {
        match facts(self.id) {
            Ok(Some(facts)) => judge(&facts, self.inode, processes::effective_user(), processes::is_there),
            Ok(None) => State::Gone,
            Err(()) => State::Foreign("this user may not look at it"),
        }
    }

    /// Removes the segment when it is the cluster's and nothing uses it; the state found.
    pub fn remove(&self) -> State {
        let state = self.state();
        if state == State::Free {
            // SAFETY: this command takes no buffer.
            unsafe { libc::shmctl(self.id, libc::IPC_RMID, std::ptr::null_mut()) };
        }
        state
    }
}

fn judge(facts: &Facts, inode: u64, user: u32, is_there: impl Fn(i32) -> bool) -> State {
    if facts.owner != user {
        State::Foreign("it belongs to another user")
    } else if facts.key as u32 != inode as u32 {
        // Postgres keeps the low 32 bits.
        State::Foreign("it was not made for this folder's database")
    } else if facts.attached != 0 {
        State::Used(ATTACHED)
    } else if is_there(facts.maker) {
        State::Used("the program that made it still runs")
    } else {
        State::Free
    }
}

/// Asks the system for a segment; None when there is none of this id.
fn facts(id: i32) -> Result<Option<Facts>, ()> {
    let mut out = std::mem::MaybeUninit::<libc::shmid_ds>::zeroed();
    // SAFETY: the buffer is one shmid_ds long, which is what this command fills.
    if unsafe { libc::shmctl(id, libc::IPC_STAT, out.as_mut_ptr()) } != 0 {
        return match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::EINVAL | libc::EIDRM) => Ok(None),
            _ => Err(()),
        };
    }
    // SAFETY: the call filled it; and zeroes are valid for a struct of numbers and a pointer.
    let found = unsafe { out.assume_init() };
    #[cfg(target_os = "macos")]
    let key = found.shm_perm._key;
    #[cfg(not(target_os = "macos"))]
    let key = found.shm_perm.__key;
    #[allow(clippy::unnecessary_cast)]
    Ok(Some(Facts { owner: found.shm_perm.uid, key, attached: found.shm_nattch as u64, maker: found.shm_cpid }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_segment_is_free_only_when_every_condition_holds() {
        let inode = 0x1_0bae_11b7;
        let own = Facts { owner: 501, key: 0x0bae_11b7, attached: 0, maker: 77 };
        let judged = |facts: &Facts, runs: bool| judge(facts, inode, 501, |pid| runs && pid == 77);
        assert_eq!(judged(&own, false), State::Free);
        assert!(matches!(judged(&own, true), State::Used(_)));
        assert!(matches!(judged(&Facts { attached: 1, ..own }, false), State::Used(_)));
        assert!(matches!(judged(&Facts { key: 0x0bae_11b8, ..own }, false), State::Foreign(_)));
        assert!(matches!(judged(&Facts { owner: 0, ..own }, false), State::Foreign(_)));
    }

    #[test]
    fn the_segment_is_read_from_the_seventh_line_of_postmaster_pid() {
        let file = "123\n/a/cluster\n1\n5432\n/a\n\n 195957175 716963842\nready   \n";
        assert_eq!(Segment::named(file, 5), Some(Segment { id: 716_963_842, inode: 5 }));
        for none in ["", "123\n", "1\n2\n3\n4\n5\n6\n7\n", "1\n2\n3\n4\n5\n6\n7 x\n"] {
            assert_eq!(Segment::named(none, 5), None, "{none:?}");
        }
    }

    #[test]
    fn what_the_system_says_of_a_segment_is_read_right() {
        // SAFETY: a new segment of its own (no key that another program could ask for).
        let id = unsafe { libc::shmget(libc::IPC_PRIVATE, 56, 0o600 | libc::IPC_CREAT) };
        assert!(id >= 0, "{}", std::io::Error::last_os_error());
        let found = facts(id);
        let segment = Segment { id, inode: 5 };
        let state = segment.remove();
        // SAFETY: this command takes no buffer, and the segment is this test's own.
        unsafe { libc::shmctl(id, libc::IPC_RMID, std::ptr::null_mut()) };
        let found = found.unwrap().unwrap();
        assert_eq!((found.owner, found.attached, found.maker), (processes::effective_user(), 0, std::process::id() as i32));
        assert!(matches!(state, State::Foreign(_)), "a segment with another key was taken for the cluster's");
        assert_eq!(segment.state(), State::Gone);
    }
}
