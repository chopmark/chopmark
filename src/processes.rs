// The processes of this user, for `chopmark demo` (ruling R-DEMO-11): what each was started with and
// the folder it works in, as the system itself gives them. A process id written in a file proves
// nothing, since the system gives a number out again; what a process is, is read here each time.
// On macOS from the kernel's process calls, on Linux from /proc. No program is run for it.

use std::ffi::OsString;
use std::path::PathBuf;

/// A process that is alive and runs as this user.
#[derive(Debug)]
pub struct Process {
    pub pid: i32,
    /// The words it was started with; None when the system does not tell.
    pub args: Option<Vec<OsString>>,
}

/// Every process of this user but this one; None when they cannot be listed here.
pub fn mine() -> Option<Vec<Process>> {
    let own = std::process::id() as i32;
    Some(sys::all()?.into_iter().filter(|pid| *pid != own).filter_map(one).collect())
}

/// The process of this id, when it is alive and runs as this user.
pub fn one(pid: i32) -> Option<Process> {
    (pid > 0 && sys::owner(pid)? == effective_user()).then(|| Process { pid, args: sys::args(pid) })
}

/// The folder a process works in.
pub fn folder(pid: i32) -> Option<PathBuf> {
    sys::folder(pid)
}

pub fn effective_user() -> u32 {
    // SAFETY: geteuid only reads the process's user id; it cannot fail.
    unsafe { libc::geteuid() }
}

/// Sends a signal to a process, or to a process group when `pid` is negative. False when there is
/// none, or it may not be sent.
pub fn signal(pid: i32, signal: i32) -> bool {
    // 0 and -1 mean "my own group" and "everyone": never sent.
    if matches!(pid, 0 | -1) {
        return false;
    }
    // SAFETY: kill takes two numbers and touches no memory of this process.
    unsafe { libc::kill(pid, signal) == 0 }
}

#[cfg(target_os = "macos")]
mod sys {
    use std::ffi::{CStr, OsStr, OsString, c_void};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::path::PathBuf;

    pub fn all() -> Option<Vec<i32>> {
        // SAFETY: with no buffer the call only says how many processes there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        // Room for those that start in between.
        let mut pids = vec![0i32; usize::try_from(count).ok().filter(|n| *n > 0)? + 256];
        let bytes = i32::try_from(std::mem::size_of_val(pids.as_slice())).ok()?;
        // SAFETY: the buffer is `bytes` long, and any bytes are valid numbers.
        let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(usize::try_from(count).ok().filter(|n| *n > 0)?);
        Some(pids)
    }

    /// Fills one of the kernel's structs about a process; None when there is no such process, or
    /// the kernel does not tell.
    ///
    /// SAFETY of a call: `T` must be the struct `flavor` stands for, made of numbers only.
    unsafe fn info<T>(pid: i32, flavor: i32) -> Option<T> {
        let mut out = std::mem::MaybeUninit::<T>::zeroed();
        let size = std::mem::size_of::<T>() as i32;
        // SAFETY: the buffer is `size` bytes long, and the kernel writes no more than that.
        let written = unsafe { libc::proc_pidinfo(pid, flavor, 0, out.as_mut_ptr().cast::<c_void>(), size) };
        // SAFETY: the kernel filled the whole struct; and zeroes are valid for one of numbers.
        (written == size).then(|| unsafe { out.assume_init() })
    }

    /// The effective user of a process that is alive.
    pub fn owner(pid: i32) -> Option<u32> {
        // SAFETY: PROC_PIDTBSDINFO stands for proc_bsdinfo, which is made of numbers.
        let info: libc::proc_bsdinfo = unsafe { info(pid, libc::PROC_PIDTBSDINFO) }?;
        (info.pbi_status != libc::SZOMB).then_some(info.pbi_uid)
    }

    pub fn args(pid: i32) -> Option<Vec<OsString>> {
        // The kernel's own limit on a process's arguments and environment is 1 MiB.
        let mut buffer = vec![0u8; 1024 * 1024];
        let mut length = buffer.len();
        let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        // SAFETY: the name has three parts; the buffer is `length` bytes long, and the kernel
        // writes at most that and sets `length` to what it wrote; nothing is set (null, 0).
        let failed = unsafe { libc::sysctl(name.as_mut_ptr(), 3, buffer.as_mut_ptr().cast(), &mut length, std::ptr::null_mut(), 0) } != 0;
        if failed { None } else { super::words(&buffer[..length.min(buffer.len())]) }
    }

    pub fn folder(pid: i32) -> Option<PathBuf> {
        // SAFETY: PROC_PIDVNODEPATHINFO stands for proc_vnodepathinfo, which is made of numbers.
        let info: libc::proc_vnodepathinfo = unsafe { info(pid, libc::PROC_PIDVNODEPATHINFO) }?;
        let path = info.pvi_cdir.vip_path.as_flattened();
        // SAFETY: c_char and u8 have the same size and alignment, and the slice lives as long as `info`.
        let path = unsafe { std::slice::from_raw_parts(path.as_ptr().cast::<u8>(), path.len()) };
        let path = CStr::from_bytes_until_nul(path).ok()?.to_bytes();
        (!path.is_empty()).then(|| PathBuf::from(OsStr::from_bytes(path)))
    }

    pub fn word(bytes: &[u8]) -> OsString {
        OsString::from_vec(bytes.to_vec())
    }
}

/// The arguments in what macOS gives: their number, the program's path, zeroes, then each argument
/// and a zero. The environment follows; it is not read.
#[cfg(target_os = "macos")]
fn words(bytes: &[u8]) -> Option<Vec<OsString>> {
    let (count, rest) = bytes.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let rest = &rest[rest.iter().position(|b| *b == 0)?..];
    let rest = &rest[rest.iter().position(|b| *b != 0)?..];
    let args: Vec<OsString> = rest.split(|b| *b == 0).take(count).map(sys::word).collect();
    (args.len() == count).then_some(args)
}

#[cfg(target_os = "linux")]
mod sys {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::PathBuf;

    pub fn all() -> Option<Vec<i32>> {
        Some(std::fs::read_dir("/proc").ok()?.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect())
    }

    /// The effective user of a process that is alive: the owner of its folder. A process that ended
    /// and was not yet collected has the state Z after its name, which stands in brackets.
    pub fn owner(pid: i32) -> Option<u32> {
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        let after = stat.iter().rposition(|b| *b == b')')? + 2;
        if matches!(stat.get(after)?, b'Z' | b'X') {
            return None;
        }
        Some(std::fs::metadata(format!("/proc/{pid}")).ok()?.uid())
    }

    pub fn args(pid: i32) -> Option<Vec<OsString>> {
        let mut line = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
        if line.last() == Some(&0) {
            line.pop();
        }
        Some(line.split(|b| *b == 0).map(|word| OsString::from_vec(word.to_vec())).collect())
    }

    pub fn folder(pid: i32) -> Option<PathBuf> {
        std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
    }
}

/// On other systems nothing is told, so a leftover is named and left.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod sys {
    pub fn all() -> Option<Vec<i32>> {
        None
    }

    pub fn owner(_pid: i32) -> Option<u32> {
        None
    }

    pub fn args(_pid: i32) -> Option<Vec<std::ffi::OsString>> {
        None
    }

    pub fn folder(_pid: i32) -> Option<std::path::PathBuf> {
        None
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;

    #[test]
    fn a_process_is_seen_with_its_words_and_its_folder_until_it_ends() {
        let folder_of_it = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        // The shell stays, since the line has a second command, and keeps its own words.
        let words = ["-c", "read line; exit 0", "a name", "two  spaces", ""];
        let mut child = std::process::Command::new("/bin/sh").args(words).current_dir(&folder_of_it).stdin(std::process::Stdio::piped()).spawn().unwrap();
        let pid = child.id() as i32;
        // Until the shell has replaced the copy of this process, its words are this process's.
        let mut found = None;
        for _ in 0..200 {
            found = mine().unwrap().into_iter().find(|p| p.pid == pid).and_then(|p| p.args);
            if found.as_ref().is_some_and(|args| args.len() == 6) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let args = found.expect("the process is listed with its words");
        assert_eq!(args[1..], words.map(OsString::from));
        assert_eq!(folder(pid).as_deref(), Some(folder_of_it.as_path()));
        assert!(mine().unwrap().iter().all(|p| p.pid != std::process::id() as i32));
        // Ended, and not yet collected: it is no longer alive.
        assert!(signal(pid, libc::SIGKILL));
        for _ in 0..200 {
            if one(pid).is_none() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(one(pid).is_none(), "a process that ended counts as alive");
        child.wait().unwrap();
        // The first process runs as root.
        if effective_user() != 0 {
            assert!(one(1).is_none(), "another user's process is taken for this user's");
        }
    }

    #[test]
    fn no_signal_goes_to_this_group_or_to_everyone() {
        assert!(!signal(0, 0) && !signal(-1, 0));
    }
}
