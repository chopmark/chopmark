// macOS's access-control lists, on what Chopmark makes for itself (design section 34.5, rulings
// R-ACL-1 to R-ACL-4). A folder there can carry entries that every file made in it inherits, and an
// inherited "allow read" lets another user read a file whatever its mode says. So Chopmark takes the
// entries off each private file and folder it makes, on the open descriptor and before the first
// byte is written (config.rs, `write_new`; serve.rs, `open_lock_file`), and off its data directory,
// whose mode it sets as well. It changes no other list. Elsewhere there are no such lists, and
// nothing here does anything.

use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// What the entries of a list do. Only one that allows can let another user in (design section
/// 35, ruling R6-ACL-2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub enum Entries {
    None,
    /// Every entry denies something.
    Deny,
    /// At least one allows something.
    Allow,
}

/// Whether something this process made had inherited entries, which were left out, and whether one
/// of them allowed something.
static LEFT_OUT: AtomicBool = AtomicBool::new(false);
static LEFT_OUT_ALLOWED: AtomicBool = AtomicBool::new(false);
/// The data directory whose entries were taken off, and what they did, until that is said.
static CLOSED: Mutex<Option<(PathBuf, Entries)>> = Mutex::new(None);

/// Takes every entry off a file or folder this process has just made.
pub fn clear_made(file: &File) -> io::Result<()> {
    let had = sys::clear(file)?;
    if had == Entries::Allow {
        LEFT_OUT_ALLOWED.store(true, Ordering::SeqCst);
    }
    if had != Entries::None {
        LEFT_OUT.store(true, Ordering::SeqCst);
    }
    Ok(())
}

/// Takes every entry off the data directory, which was there already.
pub fn clear_data_dir(dir: &Path) -> io::Result<()> {
    let had = sys::clear(&File::open(dir)?)?;
    if had != Entries::None {
        *CLOSED.lock().unwrap_or_else(|e| e.into_inner()) = Some((dir.to_path_buf(), had));
    }
    Ok(())
}

/// Takes every entry off a file or folder this process made and is about to remove: an entry that
/// denies deleting, inherited or copied, would keep it there (ruling R6-ACL-1). It goes by the
/// path, because an entry can deny opening it, and follows no link. What fails here is seen when
/// the removal fails.
pub fn clear_to_remove(path: &Path) {
    let _ = sys::clear_path(path);
}

/// Gives `to`, the new form of the person's file `from`, the entries of `from` and no others.
pub fn keep(from: &File, to: &File) -> io::Result<()> {
    sys::copy(from, to)
}

/// What init says, once, when it left inherited entries out (ruling R-ACL-4).
pub fn left_out() -> Option<&'static str> {
    LEFT_OUT.load(Ordering::SeqCst).then(|| left_out_words(LEFT_OUT_ALLOWED.load(Ordering::SeqCst)))
}

fn left_out_words(allowed: bool) -> &'static str {
    if allowed {
        "What is made here inherits access-control list entries from the folder it is in, which can let other users read it, so Chopmark left them out of its own private files."
    } else {
        "What is made here inherits access-control list entries from the folder it is in, and each of them denies something. Chopmark left them out of its own private files."
    }
}

/// What init and serve say, once, when they took entries off the data directory (ruling R-ACL-2).
pub fn closed() -> Option<String> {
    let (dir, had) = CLOSED.lock().unwrap_or_else(|e| e.into_inner()).take()?;
    Some(closed_words(&dir, had))
}

fn closed_words(dir: &Path, had: Entries) -> String {
    let what = if had == Entries::Allow {
        "which can let other users of this machine in whatever its mode says, so Chopmark took them off"
    } else {
        "each of which denies something, and Chopmark took them off"
    };
    format!("The data directory {} had access-control list entries, {what}; ls -le in it shows which older files still have some.", dir.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r6_acl_2_only_an_entry_that_allows_is_said_to_let_other_users_in() {
        for (allowed, had) in [(true, Entries::Allow), (false, Entries::Deny)] {
            assert_eq!(left_out_words(allowed).contains("let other users"), allowed);
            let closed = closed_words(Path::new("/x/.chopmark"), had);
            assert_eq!(closed.contains("let other users"), allowed);
            assert!(closed.contains("Chopmark took them off; ls -le in it"), "{closed}");
        }
    }
}

#[cfg(target_os = "macos")]
mod sys {
    use super::Entries;
    use std::ffi::{CString, c_char, c_int, c_void};
    use std::fs::File;
    use std::io;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    // <sys/acl.h>, which the libc crate does not declare. An acl_t and an acl_entry_t are pointers.
    unsafe extern "C" {
        fn acl_init(count: c_int) -> *mut c_void;
        fn acl_free(object: *mut c_void) -> c_int;
        fn acl_get_fd(fd: c_int) -> *mut c_void;
        fn acl_set_fd(fd: c_int, list: *mut c_void) -> c_int;
        fn acl_set_link_np(path: *const c_char, kind: c_int, list: *mut c_void) -> c_int;
        fn acl_get_entry(list: *mut c_void, which: c_int, entry: *mut *mut c_void) -> c_int;
        fn acl_get_tag_type(entry: *mut c_void, tag: *mut c_int) -> c_int;
    }
    const ACL_FIRST_ENTRY: c_int = 0;
    const ACL_NEXT_ENTRY: c_int = -1;
    const ACL_TYPE_EXTENDED: c_int = 0x100;
    const ACL_EXTENDED_DENY: c_int = 2;

    /// A list the system allocated, never null, freed once when dropped.
    struct List(*mut c_void);

    impl Drop for List {
        fn drop(&mut self) {
            // SAFETY: the pointer came from acl_init or acl_get_fd, is not null, and only this
            // value holds it, so it is freed once and not used again.
            unsafe { acl_free(self.0) };
        }
    }

    impl List {
        fn empty() -> io::Result<List> {
            // SAFETY: acl_init takes a number and returns a new list, or null.
            let list = unsafe { acl_init(0) };
            if list.is_null() { Err(io::Error::last_os_error()) } else { Ok(List(list)) }
        }

        /// The list of an open file or folder; None when it has none, or its disk keeps none.
        fn of(file: &File) -> io::Result<Option<List>> {
            // SAFETY: the descriptor is open for as long as `file` is borrowed; acl_get_fd only
            // reads, and returns a new list, or null.
            let list = unsafe { acl_get_fd(file.as_raw_fd()) };
            if !list.is_null() {
                return Ok(Some(List(list)));
            }
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::ENOENT | libc::ENOTSUP | libc::EOPNOTSUPP) => Ok(None),
                _ => Err(error),
            }
        }

        /// What its entries do. An entry whose kind cannot be read counts as one that allows.
        fn entries(&self) -> Entries {
            let mut found = Entries::None;
            let mut which = ACL_FIRST_ENTRY;
            loop {
                let mut entry = std::ptr::null_mut();
                // SAFETY: the list is valid while `self` lives, and `entry` is a place for one
                // pointer, which points into the list.
                if unsafe { acl_get_entry(self.0, which, &mut entry) } != 0 {
                    return found;
                }
                let mut tag: c_int = 0;
                // SAFETY: `entry` was set by the call above and the list still lives; `tag` is a
                // place for one acl_tag_t, an enum the size of an int.
                let read = unsafe { acl_get_tag_type(entry, &mut tag) } == 0;
                if !(read && tag == ACL_EXTENDED_DENY) {
                    return Entries::Allow;
                }
                found = Entries::Deny;
                which = ACL_NEXT_ENTRY;
            }
        }

        fn set_on(&self, file: &File) -> io::Result<()> {
            // SAFETY: the descriptor is open and the list valid for the whole call, which copies it.
            if unsafe { acl_set_fd(file.as_raw_fd(), self.0) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
        }
    }

    fn entries(file: &File) -> io::Result<Entries> {
        Ok(List::of(file)?.map_or(Entries::None, |list| list.entries()))
    }

    /// Takes every entry off, and looks again. What the entries there were did.
    pub fn clear(file: &File) -> io::Result<Entries> {
        let had = entries(file)?;
        if had == Entries::None {
            return Ok(had);
        }
        List::empty()?.set_on(file)?;
        if entries(file)? != Entries::None {
            return Err(io::Error::other("its access-control list entries could not be removed"));
        }
        Ok(had)
    }

    /// Takes every entry off what is at the path, a link itself and not what it leads to.
    pub fn clear_path(path: &Path) -> io::Result<()> {
        let path = CString::new(path.as_os_str().as_bytes())?;
        let empty = List::empty()?;
        // SAFETY: the path ends with NUL and the list is valid for the whole call, which copies it.
        if unsafe { acl_set_link_np(path.as_ptr(), ACL_TYPE_EXTENDED, empty.0) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }

    pub fn copy(from: &File, to: &File) -> io::Result<()> {
        match List::of(from)?.filter(|list| list.entries() != Entries::None) {
            Some(list) => list.set_on(to),
            None => clear(to).map(|_| ()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod sys {
    use super::Entries;
    use std::fs::File;
    use std::io;
    use std::path::Path;

    pub fn clear(_file: &File) -> io::Result<Entries> {
        Ok(Entries::None)
    }

    pub fn clear_path(_path: &Path) -> io::Result<()> {
        Ok(())
    }

    pub fn copy(_from: &File, _to: &File) -> io::Result<()> {
        Ok(())
    }
}
