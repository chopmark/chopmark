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

/// Whether something this process made had inherited entries, which were left out.
static LEFT_OUT: AtomicBool = AtomicBool::new(false);
/// The data directory whose entries were taken off, until that is said.
static CLOSED: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Takes every entry off a file or folder this process has just made.
pub fn clear_made(file: &File) -> io::Result<()> {
    if sys::clear(file)? {
        LEFT_OUT.store(true, Ordering::SeqCst);
    }
    Ok(())
}

/// Takes every entry off the data directory, which was there already.
pub fn clear_data_dir(dir: &Path) -> io::Result<()> {
    if sys::clear(&File::open(dir)?)? {
        *CLOSED.lock().unwrap_or_else(|e| e.into_inner()) = Some(dir.to_path_buf());
    }
    Ok(())
}

/// Gives `to`, the new form of the person's file `from`, the entries of `from` and no others.
pub fn keep(from: &File, to: &File) -> io::Result<()> {
    sys::copy(from, to)
}

/// What init says, once, when it left inherited entries out (ruling R-ACL-4).
pub fn left_out() -> Option<&'static str> {
    LEFT_OUT.load(Ordering::SeqCst).then_some(
        "What is made here inherits access-control list entries from the folder it is in, which can let other users read it, so Chopmark left them out of its own private files.",
    )
}

/// What init and serve say, once, when they took entries off the data directory (ruling R-ACL-2).
pub fn closed() -> Option<String> {
    let dir = CLOSED.lock().unwrap_or_else(|e| e.into_inner()).take()?;
    Some(format!(
        "The data directory {} had access-control list entries, which can let other users of this machine in whatever its mode says, so Chopmark took them off; ls -le in it shows which older files still have some.",
        dir.display()
    ))
}

#[cfg(target_os = "macos")]
mod sys {
    use std::ffi::{c_int, c_void};
    use std::fs::File;
    use std::io;
    use std::os::fd::AsRawFd;

    // <sys/acl.h>, which the libc crate does not declare. An acl_t and an acl_entry_t are pointers.
    unsafe extern "C" {
        fn acl_init(count: c_int) -> *mut c_void;
        fn acl_free(object: *mut c_void) -> c_int;
        fn acl_get_fd(fd: c_int) -> *mut c_void;
        fn acl_set_fd(fd: c_int, list: *mut c_void) -> c_int;
        fn acl_get_entry(list: *mut c_void, which: c_int, entry: *mut *mut c_void) -> c_int;
    }
    const ACL_FIRST_ENTRY: c_int = 0;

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

        fn has_entries(&self) -> bool {
            let mut entry = std::ptr::null_mut();
            // SAFETY: the list is valid while `self` lives, and `entry` is a place for one pointer,
            // which points into the list and is not used.
            unsafe { acl_get_entry(self.0, ACL_FIRST_ENTRY, &mut entry) == 0 }
        }

        fn set_on(&self, file: &File) -> io::Result<()> {
            // SAFETY: the descriptor is open and the list valid for the whole call, which copies it.
            if unsafe { acl_set_fd(file.as_raw_fd(), self.0) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
        }
    }

    fn has_entries(file: &File) -> io::Result<bool> {
        Ok(List::of(file)?.is_some_and(|list| list.has_entries()))
    }

    /// Takes every entry off, and looks again. Whether there were any.
    pub fn clear(file: &File) -> io::Result<bool> {
        if !has_entries(file)? {
            return Ok(false);
        }
        List::empty()?.set_on(file)?;
        if has_entries(file)? {
            return Err(io::Error::other("its access-control list entries could not be removed"));
        }
        Ok(true)
    }

    pub fn copy(from: &File, to: &File) -> io::Result<()> {
        match List::of(from)?.filter(List::has_entries) {
            Some(list) => list.set_on(to),
            None => clear(to).map(|_| ()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod sys {
    use std::fs::File;
    use std::io;

    pub fn clear(_file: &File) -> io::Result<bool> {
        Ok(false)
    }

    pub fn copy(_from: &File, _to: &File) -> io::Result<()> {
        Ok(())
    }
}
