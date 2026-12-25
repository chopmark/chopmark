// A folder held open, for `chopmark demo` (design section 37.6). What is read, looked at or removed
// in it is named relative to the open folder and never through a link. So it is the folder that
// was checked, whatever stands at its path by then.

use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::File;
use std::io::{Error, Read, Result};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::Path;

/// How many folders a removal holds open, one in the other; a deeper one is moved up first.
const DEEPEST: usize = 32;
/// The name such a folder gets: this, then 16 hexadecimal digits.
pub const DEEP: &str = "deep-";
/// After how many entries a removal lets a signal in.
const BREATH: usize = 64;

/// What tells one file or folder from every other that is there now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Id {
    pub device: u64,
    pub inode: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Folder,
    File,
    Link,
    /// A named pipe, a socket or a device.
    Other,
}

/// What an entry is; of a link, the link itself.
#[derive(Clone, Copy, Debug)]
pub struct Entry {
    pub id: Id,
    pub kind: Kind,
    pub owner: u32,
    /// When it was last changed, in seconds since 1970.
    pub changed: i64,
}

impl Entry {
    fn of(stat: &libc::stat) -> Entry {
        let kind = match stat.st_mode & libc::S_IFMT {
            libc::S_IFDIR => Kind::Folder,
            libc::S_IFREG => Kind::File,
            libc::S_IFLNK => Kind::Link,
            _ => Kind::Other,
        };
        // The numbers have other types on other systems; only whether two are equal counts.
        #[allow(clippy::unnecessary_cast)]
        let id = Id { device: stat.st_dev as u64, inode: stat.st_ino as u64 };
        Entry { id, kind, owner: stat.st_uid, changed: stat.st_mtime }
    }
}

/// How a removal ended.
#[derive(Debug)]
pub enum Removal {
    Done,
    /// Another folder, or a link, stands where the checked one stood: nothing more was removed.
    Swapped,
    Failed(Error),
}

pub struct HeldFolder {
    fd: OwnedFd,
    pub entry: Entry,
}

fn name_of(name: &OsStr) -> Result<CString> {
    // One name, not a path: a slash would lead out of the folder.
    if name.is_empty() || name == "." || name == ".." || name.as_bytes().contains(&b'/') {
        return Err(Error::other("not the name of an entry"));
    }
    CString::new(name.as_bytes()).map_err(Error::other)
}

fn done(result: i32) -> Result<()> {
    if result == 0 { Ok(()) } else { Err(Error::last_os_error()) }
}

/// Nothing there is as good as removed.
fn gone(result: Result<()>) -> Result<()> {
    result.or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
}

const FOLDER: i32 = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

impl HeldFolder {
    /// Opens a folder by its path. The path's last part may not be a link.
    pub fn open(path: &Path) -> Result<HeldFolder> {
        let path = CString::new(path.as_os_str().as_bytes()).map_err(Error::other)?;
        // SAFETY: the path ends with a zero and outlives the call.
        HeldFolder::of(unsafe { libc::open(path.as_ptr(), FOLDER) })
    }

    fn of(fd: i32) -> Result<HeldFolder> {
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: the system has just given this descriptor, and nothing else has it.
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        let mut stat = std::mem::MaybeUninit::<libc::stat>::zeroed();
        // SAFETY: the descriptor is open, and the buffer is one stat long.
        done(unsafe { libc::fstat(fd.as_raw_fd(), stat.as_mut_ptr()) })?;
        // SAFETY: the call filled it; and zeroes are valid for a struct of numbers.
        let entry = Entry::of(&unsafe { stat.assume_init() });
        Ok(HeldFolder { fd, entry })
    }

    /// What an entry is, without following it when it is a link.
    pub fn entry(&self, name: &OsStr) -> Result<Entry> {
        let name = name_of(name)?;
        let mut stat = std::mem::MaybeUninit::<libc::stat>::zeroed();
        // SAFETY: the descriptor is open, the name ends with a zero, and the buffer is one stat long.
        done(unsafe { libc::fstatat(self.fd.as_raw_fd(), name.as_ptr(), stat.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW) })?;
        // SAFETY: the call filled it; and zeroes are valid for a struct of numbers.
        Ok(Entry::of(&unsafe { stat.assume_init() }))
    }

    /// The same; None when nothing is there.
    pub fn find(&self, name: &OsStr) -> Result<Option<Entry>> {
        match self.entry(name) {
            Ok(entry) => Ok(Some(entry)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Opens a folder in this one, when it is the one `entry` described.
    pub fn folder(&self, name: &OsStr, entry: &Entry) -> Result<HeldFolder> {
        let name = name_of(name)?;
        // SAFETY: the descriptor is open, and the name ends with a zero and outlives the call.
        let folder = HeldFolder::of(unsafe { libc::openat(self.fd.as_raw_fd(), name.as_ptr(), FOLDER) })?;
        if folder.entry.id == entry.id { Ok(folder) } else { Err(Error::other("a folder in it was replaced meanwhile")) }
    }

    /// Opens a plain file in this folder for reading and writing. It never waits: not on a named
    /// pipe, which it does not open, nor on one put there at that moment.
    pub fn file(&self, name: &OsStr) -> Result<File> {
        let plain = || Error::other("not a plain file");
        if self.entry(name)?.kind != Kind::File {
            return Err(plain());
        }
        let name = name_of(name)?;
        let flags = libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC | libc::O_NOCTTY;
        // SAFETY: the descriptor is open, and the name ends with a zero and outlives the call.
        let fd = unsafe { libc::openat(self.fd.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: the system has just given this descriptor, and nothing else has it.
        let file = unsafe { File::from_raw_fd(fd) };
        if file.metadata()?.is_file() { Ok(file) } else { Err(plain()) }
    }

    /// Reads a plain file of at most `most` bytes; a larger one is an error, and is not read whole.
    pub fn read(&self, name: &OsStr, most: u64) -> Result<Vec<u8>> {
        let file = self.file(name)?;
        let large = || Error::other("larger than what a demo writes");
        if file.metadata()?.len() > most {
            return Err(large());
        }
        let mut bytes = Vec::new();
        file.take(most + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > most { Err(large()) } else { Ok(bytes) }
    }

    /// The names of what is in the folder.
    pub fn names(&self) -> Result<Vec<OsString>> {
        // A descriptor of its own, since the listing closes it and has its own place in the folder.
        // SAFETY: the descriptor is open, and the name is a constant that ends with a zero.
        let fd = unsafe { libc::openat(self.fd.as_raw_fd(), c".".as_ptr(), FOLDER) };
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: the descriptor is an open folder that nothing else has; on success the listing owns it.
        let listing = unsafe { libc::fdopendir(fd) };
        if listing.is_null() {
            let error = Error::last_os_error();
            // SAFETY: the listing did not take the descriptor, so it is still this function's.
            unsafe { libc::close(fd) };
            return Err(error);
        }
        let mut names = Vec::new();
        loop {
            // SAFETY: the listing is open and only this thread uses it. A failure looks like the
            // end; then a name is missing here, and the folder is found not empty when it is removed.
            let entry = unsafe { libc::readdir(listing) };
            if entry.is_null() {
                break;
            }
            // SAFETY: the entry is valid until the next call, and its name ends with a zero.
            let name = unsafe { CStr::from_ptr((&raw const (*entry).d_name).cast()) }.to_bytes();
            if name != b"." && name != b".." {
                names.push(OsString::from_vec(name.to_vec()));
            }
        }
        // SAFETY: the listing is open, and is not used after this.
        unsafe { libc::closedir(listing) };
        Ok(names)
    }

    fn unlink(&self, name: &OsStr, flags: i32) -> Result<()> {
        let name = name_of(name)?;
        // SAFETY: the descriptor is open, and the name ends with a zero and outlives the call.
        done(unsafe { libc::unlinkat(self.fd.as_raw_fd(), name.as_ptr(), flags) })
    }

    /// Removes an entry that is no folder; of a link, the link.
    pub fn remove_file(&self, name: &OsStr) -> Result<()> {
        gone(self.unlink(name, 0))
    }

    /// Removes a folder that is empty; the system refuses any other.
    pub fn remove_empty(&self, name: &OsStr) -> Result<()> {
        gone(self.unlink(name, libc::AT_REMOVEDIR))
    }

    /// Moves a folder of `from` into this one, under a new name.
    fn take(&self, from: &HeldFolder, name: &OsStr) -> Result<()> {
        let name = name_of(name)?;
        let new = name_of(OsStr::new(&format!("{DEEP}{}", crate::util::hex(&crate::util::random_bytes::<8>()))))?;
        // SAFETY: both descriptors are open, and both names end with a zero and outlive the call.
        done(unsafe { libc::renameat(from.fd.as_raw_fd(), name.as_ptr(), self.fd.as_raw_fd(), new.as_ptr()) })
    }

    /// Removes one entry and all in it. Every folder on the way is opened from the one above it,
    /// not through a link, and must be the one that was looked at and on the same device: one that
    /// was replaced by a link or by another folder ends the removal with an error.
    async fn remove_entry(&self, name: OsString, steps: &mut usize) -> Result<()> {
        let mut open: Vec<(HeldFolder, OsString, Vec<OsString>)> = Vec::new();
        let mut next = Some(name);
        loop {
            *steps += 1;
            if (*steps).is_multiple_of(BREATH) {
                tokio::task::yield_now().await;
            }
            let at = open.last().map_or(self, |(folder, ..)| folder);
            if let Some(name) = next.take() {
                match at.find(&name)? {
                    None => {}
                    Some(found) if found.kind != Kind::Folder => at.remove_file(&name)?,
                    Some(found) if found.id.device != self.entry.id.device => return Err(Error::other("another disk is mounted in it")),
                    Some(_) if open.len() >= DEEPEST => self.take(at, &name)?,
                    Some(found) => {
                        let folder = at.folder(&name, &found)?;
                        let names = folder.names()?;
                        open.push((folder, name, names));
                    }
                }
            }
            let Some((_, _, names)) = open.last_mut() else { return Ok(()) };
            next = names.pop();
            if next.is_none()
                && let Some((_, name, _)) = open.pop()
            {
                open.last().map_or(self, |(folder, ..)| folder).remove_empty(&name)?;
            }
        }
    }

    /// Removes `checked`, which is the folder `name` in this one, and all in it; what `last` names
    /// goes last. Before each entry it looks whether that name still stands for the checked folder;
    /// when it does not, it removes nothing more.
    pub async fn remove(&self, name: &OsStr, checked: &HeldFolder, last: &[&str]) -> Removal {
        let is_checked = || self.entry(name).is_ok_and(|e| e.kind == Kind::Folder && e.id == checked.entry.id);
        let mut steps = 0;
        // Another round for what a removal moved up from deep below.
        for _ in 0..10_000 {
            let names = match checked.names() {
                Ok(names) => names,
                Err(e) => return Removal::Failed(e),
            };
            let (end, first): (Vec<OsString>, Vec<OsString>) = names.into_iter().partition(|n| last.iter().any(|l| n == l));
            let ending = first.is_empty();
            let now = if ending { last.iter().map(OsString::from).filter(|l| end.contains(l)).collect() } else { first };
            for entry in now {
                if !is_checked() {
                    return Removal::Swapped;
                }
                if let Err(e) = checked.remove_entry(entry, &mut steps).await {
                    return Removal::Failed(e);
                }
            }
            if ending {
                // Between this look and the call another folder can still come there: the call
                // removes an empty one only.
                return match is_checked() {
                    false => Removal::Swapped,
                    true => self.remove_empty(name).map_or_else(Removal::Failed, |()| Removal::Done),
                };
            }
        }
        Removal::Failed(Error::other("more kept coming into it"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    struct Ground(PathBuf);

    impl Ground {
        fn new() -> Ground {
            let path = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("chopmark-held-unit-{}", crate::util::hex(&crate::util::random_bytes::<8>())));
            std::fs::create_dir(&path).unwrap();
            std::fs::create_dir(path.join("outside")).unwrap();
            std::fs::write(path.join("outside/keep"), "keep").unwrap();
            Ground(path)
        }
    }

    impl Drop for Ground {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn a_removal_takes_links_as_links_and_folders_deeper_than_it_holds_open() {
        let g = Ground::new();
        let folder = g.0.join("a");
        let mut deep = folder.join("deep");
        for _ in 0..3 * DEEPEST {
            deep.push("d");
        }
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("file"), "x").unwrap();
        symlink(g.0.join("outside"), deep.join("link")).unwrap();
        symlink(g.0.join("outside"), folder.join("link")).unwrap();
        std::fs::write(folder.join("lock"), "").unwrap();
        let base = HeldFolder::open(&g.0).unwrap();
        let held = HeldFolder::open(&folder).unwrap();
        assert!(matches!(base.remove(OsStr::new("a"), &held, &["lock"]).await, Removal::Done));
        assert!(!folder.exists());
        assert_eq!(std::fs::read_to_string(g.0.join("outside/keep")).unwrap(), "keep");
    }

    #[tokio::test]
    async fn a_folder_that_is_no_longer_the_one_checked_is_not_removed() {
        let g = Ground::new();
        let folder = g.0.join("a");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("own"), "x").unwrap();
        let base = HeldFolder::open(&g.0).unwrap();
        let held = HeldFolder::open(&folder).unwrap();
        std::fs::rename(&folder, g.0.join("moved")).unwrap();
        symlink(g.0.join("outside"), &folder).unwrap();
        assert!(matches!(base.remove(OsStr::new("a"), &held, &[]).await, Removal::Swapped));
        std::fs::remove_file(&folder).unwrap();
        std::fs::rename(g.0.join("outside"), &folder).unwrap();
        assert!(matches!(base.remove(OsStr::new("a"), &held, &[]).await, Removal::Swapped));
        assert!(folder.join("keep").exists() && g.0.join("moved/own").exists());
    }

    #[test]
    fn a_folder_in_it_that_was_replaced_is_not_opened() {
        // What stands between the look at a subfolder and its removal.
        let g = Ground::new();
        std::fs::create_dir_all(g.0.join("a/sub")).unwrap();
        let held = HeldFolder::open(&g.0.join("a")).unwrap();
        let sub = OsStr::new("sub");
        let looked = held.entry(sub).unwrap();
        assert!(held.folder(sub, &looked).is_ok());
        std::fs::rename(g.0.join("a/sub"), g.0.join("sub")).unwrap();
        symlink(g.0.join("outside"), g.0.join("a/sub")).unwrap();
        assert!(held.folder(sub, &looked).is_err(), "a link was followed");
        std::fs::remove_file(g.0.join("a/sub")).unwrap();
        std::fs::rename(g.0.join("outside"), g.0.join("a/sub")).unwrap();
        assert!(held.folder(sub, &looked).is_err(), "another folder was taken for it");
    }

    #[test]
    fn only_a_plain_file_of_the_size_allowed_is_read() {
        let g = Ground::new();
        let held = HeldFolder::open(&g.0.join("outside")).unwrap();
        assert_eq!(held.read(OsStr::new("keep"), 4).unwrap(), b"keep");
        assert!(held.read(OsStr::new("keep"), 3).is_err());
        symlink("keep", g.0.join("outside/link")).unwrap();
        let pipe = CString::new(g.0.join("outside/pipe").as_os_str().as_bytes()).unwrap();
        // SAFETY: the path ends with a zero and outlives the call.
        assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
        for name in ["link", "pipe", "../outside/keep", "..", "none"] {
            assert!(held.read(OsStr::new(name), 100).is_err(), "{name}");
        }
        assert!(HeldFolder::open(&g.0.join("outside/link")).is_err());
    }
}
