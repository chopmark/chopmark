// Ruling R-ACL-1, on macOS: a file or folder Chopmark makes carries no access-control-list entry,
// also in a folder whose entries are inherited, and a temporary file has none when its content is
// there. The mode bits say 0600, and an inherited "allow read" entry lets another user read the
// file all the same. The rest is in conformance/test/file-access-lists.test.ts. `chmod +a` and
// `ls -le` are macOS's own; each folder is the test's own, in the temporary folder.

use crate::config::{Disk, Steps, changes_dir, ensure_data_dir, write_atomic, write_atomic_keeping, write_atomic_with, write_new_private};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The entry of the review of 0.4.1, for an account every Mac has.
const ENTRY: &str = "user:nobody allow list,search,read,readattr,readextattr,readsecurity,file_inherit,directory_inherit";

/// A new folder whose entry every file and folder made in it inherits.
pub fn inheriting_folder() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("chopmark-acl-{}", crate::util::random_token()));
    fs::create_dir(&dir).unwrap();
    inherit(&dir);
    // The premise: a plain file made here has the entry.
    let plain = dir.join("plain");
    fs::write(&plain, "x").unwrap();
    assert_eq!(entries(&plain).len(), 1, "a file made in this folder inherits its entry");
    fs::remove_file(&plain).unwrap();
    dir
}

/// Gives an existing folder the entry.
pub fn inherit(dir: &Path) {
    assert!(Command::new("/bin/chmod").arg("+a").arg(ENTRY).arg(dir).status().unwrap().success());
}

/// The entries of a file's or a folder's own access-control list, as `ls -le` prints them.
pub fn entries(path: &Path) -> Vec<String> {
    let out = Command::new("/bin/ls").arg("-led").arg(path).output().unwrap();
    assert!(out.status.success(), "ls -led {}", path.display());
    String::from_utf8_lossy(&out.stdout).lines().skip(1).map(|l| l.trim().to_string()).collect()
}

fn none() -> Vec<String> {
    Vec::new()
}

#[test]
fn r_acl_1_a_new_private_file_has_no_entry() {
    let dir = inheriting_folder();
    let path = dir.join("secret");
    write_new_private(&path, b"secret").unwrap();
    assert_eq!(entries(&path), none());
    assert_eq!(fs::read(&path).unwrap(), b"secret");
    assert_eq!(entries(&dir).len(), 1, "the folder's own entry stays (ruling R-ACL-2)");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn r_acl_1_a_replaced_file_has_no_entry_nor_has_its_temporary_file() {
    /// The real file system, looking at the temporary file before it gets its name.
    struct Looking(Vec<String>);
    impl Steps for Looking {
        fn write_file(&mut self, path: &Path, content: &[u8]) -> std::io::Result<()> {
            Disk.write_file(path, content)
        }
        fn rename(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.0 = entries(from);
            Disk.rename(from, to)
        }
        fn sync_dir(&mut self, dir: &Path) -> std::io::Result<()> {
            Disk.sync_dir(dir)
        }
        fn remove(&mut self, path: &Path) {
            Disk.remove(path);
        }
    }
    let dir = inheriting_folder();
    let path = dir.join("record.json");
    let mut steps = Looking(vec!["not looked at".into()]);
    write_atomic_with(&mut steps, &path, b"one").unwrap();
    assert_eq!(steps.0, none(), "the temporary file");
    assert_eq!(entries(&path), none());
    write_atomic(&path, b"two").unwrap();
    assert_eq!(entries(&path), none());
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn r_acl_1_the_data_directory_and_its_changes_folder_have_no_entry_when_made() {
    let parent = inheriting_folder();
    let dir = parent.join(".chopmark");
    ensure_data_dir(&dir).unwrap();
    assert_eq!((entries(&dir), entries(&changes_dir(&dir))), (none(), none()));
    assert_eq!(entries(&parent).len(), 1, "the parent's own entry stays (ruling R-ACL-2)");
    fs::remove_dir_all(&parent).unwrap();
}

#[test]
fn r_acl_1_where_nothing_is_inherited_nothing_changes() {
    // Control: the modes and the contents are what they were.
    use std::os::unix::fs::PermissionsExt;
    let parent = std::env::temp_dir().join(format!("chopmark-acl-{}", crate::util::random_token()));
    let dir = parent.join(".chopmark");
    ensure_data_dir(&dir).unwrap();
    let path = dir.join("config.json");
    write_atomic(&path, b"one").unwrap();
    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o7777;
    assert_eq!((mode(&dir), mode(&changes_dir(&dir)), mode(&path)), (0o700, 0o700, 0o600));
    write_atomic_keeping(&path, b"two", 0o640).unwrap();
    assert_eq!((mode(&path), fs::read(&path).unwrap()), (0o640, b"two".to_vec()));
    assert_eq!(entries(&path), none());
    fs::remove_dir_all(&parent).unwrap();
}
