// `chopmark demo`: a trial on a throwaway database, in one command (rulings R-DEMO-1 to R-DEMO-14).
//
// Written by the test author before the build: these are only the shapes the unit tests below need,
// and each function answers nothing yet. What the command does is pinned from outside by
// conformance/test/demo*.test.ts. These functions hold the decisions a test cannot reach from
// outside: it does not become root, and it cannot hide the Postgres of the machine it runs on.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Why the demo does not run as this effective user id, or None when it may.
pub fn refuse_root(_euid: u32) -> Option<String> {
    None
}

/// Whether a child process of the demo may be given the environment variable of this name.
pub fn keeps_variable(_name: &OsStr) -> bool {
    true
}

/// The usual places of Postgres programs that are there below `root` ("/" but in tests).
pub fn usual_places(_root: &Path) -> Vec<PathBuf> {
    Vec::new()
}

/// The folders of a PATH that the demo searches after the usual places, in order.
pub fn path_places(_path: &OsStr) -> Vec<PathBuf> {
    Vec::new()
}

/// The Postgres the demo uses.
#[derive(Debug, PartialEq)]
pub struct Found {
    /// The folder that holds `initdb`, `pg_ctl` and `postgres`.
    pub folder: PathBuf,
    pub major: u32,
}

/// Chooses among `places`, in order. `version` runs a folder's `postgres --version` and gives what
/// it wrote; it is asked only of a folder that holds all three programs. The error is the whole
/// refusal, as text.
pub fn choose(_places: &[PathBuf], _version: &dyn Fn(&Path) -> Option<String>) -> Result<Found, String> {
    Err(String::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::os::unix::fs::PermissionsExt;

    /// A folder of the test's own, removed when the test ends, also when it fails.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Scratch {
            let folder = std::env::temp_dir().join(format!("chopmark-demo-unit-{}", crate::util::uuid_v4()));
            std::fs::create_dir(&folder).unwrap();
            Scratch(folder)
        }

        /// A folder below this one with these programs in it: empty files a user may run.
        fn with(&self, folder: &str, programs: &[&str]) -> PathBuf {
            let folder = self.0.join(folder);
            std::fs::create_dir_all(&folder).unwrap();
            for program in programs {
                let file = folder.join(program);
                std::fs::write(&file, "").unwrap();
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            folder
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const ALL: [&str; 3] = ["initdb", "pg_ctl", "postgres"];

    /// What `postgres --version` writes, by the name of the folder: "17.2" for a folder named so.
    fn by_name(folder: &Path) -> Option<String> {
        Some(format!("postgres (PostgreSQL) {}\n", folder.file_name()?.to_str()?))
    }

    #[test]
    fn demo_u1_root_is_refused_with_what_to_do_and_nobody_else_is() {
        let said = refuse_root(0).expect("root is refused");
        assert!(said.contains("root"), "{said}");
        assert!(said.to_lowercase().contains("ordinary user") || said.to_lowercase().contains("another user") || said.to_lowercase().contains("your own user"), "it does not say who should run it: {said}");
        for euid in [1, 501, 1000, 65534] {
            assert_eq!(refuse_root(euid), None, "user id {euid}");
        }
    }

    #[test]
    fn demo_u2_no_variable_of_chopmark_or_postgres_reaches_a_child() {
        use std::os::unix::ffi::OsStrExt;
        for name in ["CHOPMARK_DATABASE_URL", "CHOPMARK_DIR", "CHOPMARK_AGENT_TOKEN", "CHOPMARK_LIMIT_MAX_ROWS", "CHOPMARK_", "CHOPMARK_NOT_THOUGHT_OF", "PGHOST", "PGDATA", "PGSERVICEFILE", "PGCTLTIMEOUT", "PG_COLOR", "PG", "PGNOT_THOUGHT_OF"] {
            assert!(!keeps_variable(OsStr::new(name)), "{name} is kept");
        }
        // A name that is not text is judged by its first bytes too.
        assert!(!keeps_variable(OsStr::from_bytes(b"PGHOST\xff")), "PGHOST and a byte that is no text is kept");
        for name in ["PATH", "HOME", "TMPDIR", "LANG", "TERM", "NO_COLOR", "MY_PGHOST", "CHOPMARKS", "pghost"] {
            assert!(keeps_variable(OsStr::new(name)), "{name} is taken away");
        }
    }

    #[test]
    fn demo_u3_the_usual_places_are_homebrews_on_both_macs_postgres_app_and_debians() {
        let root = Scratch::new();
        let there: Vec<PathBuf> = [
            "opt/homebrew/opt/postgresql@16/bin",
            "usr/local/opt/postgresql@15/bin",
            "Applications/Postgres.app/Contents/Versions/17/bin",
            "usr/lib/postgresql/14/bin",
            "usr/lib/postgresql/18/bin",
        ]
        .iter()
        .map(|place| root.with(place, &ALL))
        .collect();
        let found = usual_places(&root.0);
        for place in &there {
            assert!(found.contains(place), "{} is not among {found:?}", place.display());
        }
        for place in &found {
            assert!(place.starts_with(&root.0), "{} is not below the root", place.display());
        }
    }

    #[test]
    fn demo_u4_path_is_searched_without_relative_entries_and_without_node_modules() {
        let path = OsStr::new("/home/a/project/node_modules/.bin:./node_modules/.bin:node_modules/.bin::.:bin:../bin:/usr/bin:/home/a/node_modules:/home/a/node_modules_of_mine/bin:/opt/pg/bin");
        assert_eq!(path_places(path), ["/usr/bin", "/home/a/node_modules_of_mine/bin", "/opt/pg/bin"].map(PathBuf::from));
        assert_eq!(path_places(OsStr::new("")), Vec::<PathBuf>::new());
    }

    #[test]
    fn demo_u5_an_entry_of_path_that_leads_into_node_modules_is_left_out() {
        // Two ways to write the same folder: with "..", and through a link.
        let root = Scratch::new();
        let planted = root.with("project/node_modules/.bin", &ALL);
        let good = root.with("good", &ALL);
        let link = root.0.join("innocent");
        std::os::unix::fs::symlink(&planted, &link).unwrap();
        let dotted = root.0.join("good/../project/node_modules/.bin");
        let path = std::env::join_paths([&link, &dotted, &good]).unwrap();
        assert_eq!(path_places(&path), [good]);
    }

    #[test]
    fn demo_u6_the_newest_version_from_14_to_18_is_taken_wherever_it_stands() {
        let root = Scratch::new();
        let places: Vec<PathBuf> = ["15.9", "19.1", "17.2", "13.18", "16.4"].iter().map(|name| root.with(name, &ALL)).collect();
        assert_eq!(choose(&places, &by_name), Ok(Found { folder: places[2].clone(), major: 17 }));
        // Of two with the same major version, the first: a usual place comes before PATH.
        let (first, second) = (root.with("first/16.3", &ALL), root.with("second/16.9", &ALL));
        assert_eq!(choose(&[first.clone(), second], &by_name), Ok(Found { folder: first, major: 16 }));
    }

    #[test]
    fn demo_u7_the_version_is_read_from_what_each_package_writes() {
        let root = Scratch::new();
        let place = root.with("pg", &ALL);
        for (text, major) in [
            ("postgres (PostgreSQL) 17.2 (Homebrew)\n", 17),
            ("postgres (PostgreSQL) 16.4 (Ubuntu 16.4-1.pgdg24.04+1)\n", 16),
            ("postgres (PostgreSQL) 14.0\n", 14),
            ("postgres (PostgreSQL) 18.1 (Postgres.app)\n", 18),
        ] {
            assert_eq!(choose(&[place.clone()], &|_| Some(text.into())), Ok(Found { folder: place.clone(), major }), "{text}");
        }
        // No answer, or one that names no version: the folder does not count, and nothing panics.
        let good = root.with("16.4", &ALL);
        for answer in [None, Some(String::new()), Some("postgres (PostgreSQL) devel\n".to_string())] {
            let version = |folder: &Path| if folder == place { answer.clone() } else { by_name(folder) };
            assert_eq!(choose(&[place.clone(), good.clone()], &version), Ok(Found { folder: good.clone(), major: 16 }), "{answer:?}");
        }
    }

    #[test]
    fn demo_u8_a_folder_without_all_three_programs_does_not_count_and_is_not_asked() {
        let root = Scratch::new();
        let mut places: Vec<PathBuf> = [["initdb", "pg_ctl"], ["initdb", "postgres"], ["pg_ctl", "postgres"]].iter().enumerate().map(|(i, two)| root.with(&format!("part{i}/18.1"), two)).collect();
        // One that has all three names, but one is a folder and one may not be run.
        let odd = root.with("odd/18.1", &["initdb"]);
        std::fs::create_dir(odd.join("pg_ctl")).unwrap();
        std::fs::write(odd.join("postgres"), "").unwrap();
        places.push(odd);
        places.push(root.0.join("not-there/18.1"));
        let whole = root.with("whole/15.3", &ALL);
        places.push(whole.clone());
        let asked = RefCell::new(Vec::new());
        let version = |folder: &Path| {
            asked.borrow_mut().push(folder.to_path_buf());
            by_name(folder)
        };
        assert_eq!(choose(&places, &version), Ok(Found { folder: whole.clone(), major: 15 }));
        assert_eq!(*asked.borrow(), [whole]);
    }

    #[test]
    fn demo_u9_without_postgres_the_refusal_names_the_places_searched_and_how_to_install_it() {
        let root = Scratch::new();
        let places = [root.with("empty", &[]), root.with("half", &["initdb"])];
        let said = choose(&places, &|_| panic!("no folder here has all three programs")).unwrap_err();
        for place in &places {
            assert!(said.contains(place.to_str().unwrap()), "{} is not named: {said}", place.display());
        }
        assert!(said.contains("brew install postgresql@"), "{said}");
        assert!(said.contains("apt install postgresql"), "{said}");
        // The apt package also starts a Postgres of its own; a person should know before they run it.
        assert!(said.contains("service"), "{said}");
        assert!(said.contains("--pg-bin"), "{said}");
    }

    #[test]
    fn demo_u10_with_only_older_versions_the_refusal_names_the_newest_found_and_the_minimum() {
        let root = Scratch::new();
        let places = [root.with("12.20", &ALL), root.with("13.18", &ALL)];
        let said = choose(&places, &by_name).unwrap_err();
        // In words, since a folder's name can hold the numbers.
        assert!(said.contains("Postgres 13"), "{said}");
        assert!(said.contains("Postgres 14") || said.contains(" 14 or later"), "{said}");
        assert!(said.contains("install"), "it does not say what to do: {said}");
    }
}
