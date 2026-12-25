// init --replace onto another database (design sections 16.1 and 17, finding 2).
//
// When the data directory holds change records of another database, they are
// moved aside into a folder of their own, so that serve never shows or applies
// them. The move and the new configuration are the last steps of init, done
// together after everything else has succeeded (the SQL committed, both roles
// logged in):
//
//   1. write the marker <dir>/moving-aside.json, naming both databases and the folder;
//   2. write the new configuration beside the old one, as <dir>/config.json.next;
//   3. make the folder, and copy the old configuration into it;
//   4. move <dir>/changes into the folder;
//   5. rename config.json.next over config.json, and flush the folder;
//   6. remove the marker.
//
// Each file is flushed, and its folder after it. A failure at any step before the
// configuration is replaced puts back what the steps before it did, so the
// directory is exactly as it was; a failure after it (the flush, or removing the
// marker) puts nothing back and keeps the marker (design section 18, finding 5). A process
// killed between steps leaves the marker: serve and init refuse to start on it,
// say what was done, and print the commands that finish it or undo it.
//
// Before the SQL is committed, init only checks that the folder can be made (it
// makes it and removes it again), so that a move that could never be made
// changes nothing in the database either.

use crate::catalog::{DatabaseIdentity, identity_difference};
use crate::config::{Config, Found, changes_dir, config_path, not_a_plain_file, odd_changes, own_gitignore, read_plain, sync_dir, write_new_private};
use crate::util::{iso_from_ms, ms_from_iso, now_iso, shell_word};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Written first and removed last: a move that did not finish is detectable.
pub const MARKER: &str = "moving-aside.json";
/// The new configuration, until it is renamed over the old one.
pub const STAGED: &str = "config.json.next";

/// The format of the marker this build writes, and the only one it takes.
const MARKER_FORMAT: u32 = 1;

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Marker {
    format: u32,
    started_at: String,
    /// The folder the records go to (absolute).
    folder: String,
    /// The database the directory was set up for.
    from: String,
    /// The database init --replace sets it up for.
    to: String,
}

/// Records of another database, to be moved aside.
#[derive(Debug)]
pub struct Plan {
    folder: PathBuf,
    records: usize,
    from: String,
    /// The name of the database the records were for.
    from_database: String,
    why: String,
}

impl Plan {
    /// What init says once the records were moved: how many, of which database (its
    /// label and its name) and how it differs from this one, and the folder they are in now.
    pub fn moved(&self) -> (usize, &str, &str, &str, &Path) {
        (self.records, &self.from, &self.from_database, &self.why, &self.folder)
    }
}

/// The first of `base`, `base-2`, `base-3`, ... that names nothing in `dir`.
fn free_name(dir: &Path, base: &str) -> Result<PathBuf, String> {
    for n in 1..=1000 {
        let path = dir.join(if n == 1 { base.to_string() } else { format!("{base}-{n}") });
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(path),
            Err(e) => return Err(format!("Could not look at {}: {e}.", path.display())),
            Ok(_) => continue,
        }
    }
    Err(format!("Every name from {base} to {base}-1000 is taken in {}.", dir.display()))
}

/// Whether the data directory holds change records of a database other than
/// `now`, and where they would go. Reads only.
pub fn plan(dir: &Path, now: &DatabaseIdentity) -> Result<Option<Plan>, String> {
    let config_file = config_path(dir);
    let changes = changes_dir(dir);
    if !config_file.exists() || !changes.exists() {
        return Ok(None);
    }
    let records = fs::read_dir(&changes)
        .map_err(|e| format!("Could not read {}: {e}.", changes.display()))?
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
        .count();
    if records == 0 {
        return Ok(None);
    }
    let old: Option<Config> = fs::read_to_string(&config_file).ok().and_then(|t| serde_json::from_str(&t).ok());
    let (from, from_database, why) = match &old {
        Some(old) => match old.database.shown_difference(now, identity_difference) {
            Some(difference) => (old.database.label.clone(), old.database.database.clone(), difference),
            None => return Ok(None),
        },
        None => ("unknown".to_string(), String::new(), "the old configuration could not be read".to_string()),
    };
    let stamp = now_iso();
    let stamp = format!("{}Z", stamp.get(..19).unwrap_or("").replace(':', "-"));
    let folder = free_name(dir, &format!("moved-aside-{stamp}"))?;
    Ok(Some(Plan { folder, records, from, from_database, why }))
}

/// Before the COMMIT: the folder can be made here (it is made and removed again).
pub fn probe(plan: &Plan) -> Result<(), String> {
    make_private_dir(&plan.folder).map_err(|e| format!("Could not create a folder in {} to move the old records aside: {e}.", parent(&plan.folder).display()))?;
    fs::remove_dir(&plan.folder).map_err(|e| format!("Could not remove the folder {} made as a test: {e}.", plan.folder.display()))
}

/// Why the entry `name` in the data directory stops Chopmark: it is there and is not a plain
/// file. Chopmark made no such entry, and never writes through one.
fn odd_entry(dir: &Path, name: &str) -> Option<String> {
    let path = dir.join(name);
    let what = not_a_plain_file(fs::symlink_metadata(&path).ok()?.file_type())?;
    Some(format!(
        "{} is {what}. init --replace keeps a plain file of its own under that name for a moment, and Chopmark does not write into anything else. Look at what is there, and remove it if you did not put it there. Nothing was changed.",
        path.display()
    ))
}

/// The same for the data directory's own .gitignore, which init writes.
fn odd_gitignore(dir: &Path) -> Option<String> {
    let path = own_gitignore(dir);
    let what = not_a_plain_file(fs::symlink_metadata(&path).ok()?.file_type())?;
    Some(format!(
        "{} is {what}. Chopmark keeps a plain file of its own there, which keeps the data directory out of git, and does not write into anything else. Look at what is there, and remove it if you did not put it there. Nothing was changed.",
        path.display()
    ))
}

/// What init checks in the data directory once it holds the lock, before it connects to the
/// database: no link or other odd entry has a name it writes, `changes` is a real folder, and
/// no move was left half-finished.
pub fn before_init(dir: &Path) -> Option<Vec<String>> {
    odd_changes(dir).or_else(|| odd_gitignore(dir)).or_else(|| odd_entry(dir, STAGED)).map(|why| vec![why]).or_else(|| pending(dir))
}

/// Whether `name` is one `plan` gives a folder: moved-aside-<YYYY-MM-DDTHH-MM-SSZ>, then
/// nothing or `-<n>` from 2 on.
fn is_own_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("moved-aside-") else { return false };
    let form = b"0000-00-00T00-00-00Z";
    let Some((stamp, more)) = rest.split_at_checked(form.len()) else { return false };
    let stamped = stamp.bytes().zip(form).all(|(c, f)| if *f == b'0' { c.is_ascii_digit() } else { c == *f });
    let numbered = |n: &str| n.parse::<u16>().is_ok_and(|v| v >= 2 && v.to_string() == n);
    stamped && (more.is_empty() || more.strip_prefix('-').is_some_and(numbered))
}

/// The folder a marker names, when it is one Chopmark makes in this data directory; its path is
/// made from `dir`, so that no other path the file holds is printed. The directory itself may be
/// written in another way than now (`--dir ../data`), so then the two are compared as resolved.
fn own_folder(dir: &Path, named: &str) -> Option<PathBuf> {
    let named = Path::new(named);
    let (parent, name) = (named.parent()?, named.file_name()?.to_str()?);
    let here = || Some(fs::canonicalize(parent).ok()? == fs::canonicalize(dir).ok()?);
    (named.is_absolute() && is_own_name(name) && (parent == dir || here()?)).then(|| dir.join(name))
}

/// The marker, when its form is the one Chopmark writes: these fields and no other, this format,
/// and a time as `now_iso` writes it. None otherwise, whatever the reason: a reason could hold the
/// file's text (ruling R6-13).
fn read_marker(path: &Path) -> Option<Marker> {
    let Ok(Found::Plain { content, .. }) = read_plain(path) else { return None };
    let marker: Marker = serde_json::from_slice(&content).ok()?;
    let own_time = ms_from_iso(&marker.started_at).is_some_and(|ms| iso_from_ms(ms) == marker.started_at);
    (marker.format == MARKER_FORMAT && own_time).then_some(marker)
}

/// The label of the database a configuration in the data directory is for, when it is the one
/// Chopmark makes from that database's name and its place, and neither holds a space: a sentence
/// is not printed as a name.
fn label_in(path: &Path) -> Option<String> {
    let Ok(Found::Plain { content, .. }) = read_plain(path) else { return None };
    let database = serde_json::from_slice::<Config>(&content).ok()?.database;
    let place = database.label.strip_prefix(database.database.as_str())?.strip_prefix(" on ")?;
    let one_word = |text: &str| !text.is_empty() && !text.contains(char::is_whitespace);
    let own = one_word(&database.database) && (place == "localhost (socket)" || (one_word(place) && place == format!("{}:{}", database.host, database.port)));
    own.then_some(database.label)
}

/// The new configuration beside the old one. A plain file an interrupted run left is removed
/// and made anew, never written into; anything else of that name is an error.
fn write_staged(path: &Path, content: &[u8]) -> io::Result<()> {
    if fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        fs::remove_file(path)?;
    }
    write_new_private(path, content)
}

fn parent(path: &Path) -> &Path {
    crate::config::parent_of(path)
}

fn make_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// The steps, in order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    WriteMarker,
    WriteStaged,
    MakeFolder,
    MoveRecords,
    /// The rename of config.json.next over config.json.
    SaveConfig,
    /// The flush of the folder after that rename (design section 18, finding 5).
    FlushConfig,
    RemoveMarker,
}

pub const STEPS: [Step; 7] =
    [Step::WriteMarker, Step::WriteStaged, Step::MakeFolder, Step::MoveRecords, Step::SaveConfig, Step::FlushConfig, Step::RemoveMarker];

/// What happens before a step: it runs, it fails, or the process stops there as a
/// killed one would (no cleanup). Only tests use anything but Go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum Hook {
    Go,
    Fail,
    Die,
}

/// Moves the records aside and saves the new configuration (`config_text`, for the database labelled `to`).
pub fn finish(dir: &Path, plan: &Plan, to: &str, config_text: &[u8]) -> Result<(), String> {
    finish_with(dir, plan, to, config_text, &mut |_| Hook::Go)
}

pub fn finish_with(dir: &Path, plan: &Plan, to: &str, config_text: &[u8], hook: &mut dyn FnMut(Step) -> Hook) -> Result<(), String> {
    let marker = dir.join(MARKER);
    let staged = dir.join(STAGED);
    let changes = changes_dir(dir);
    let shown_to = crate::term::label(to);
    let moved = plan.folder.join("changes");
    // Only what this run made is removed again.
    let (mut marker_made, mut staged_made, mut folder_made) = (false, false, false);
    // Set once config.json has been replaced: from then on nothing may be put back
    // (design section 18, finding 5).
    let mut replaced = false;
    for step in STEPS {
        let result: io::Result<()> = match hook(step) {
            Hook::Die => return Err(format!("stopped before {step:?}, as a killed process would")),
            Hook::Fail => Err(io::Error::other(format!("{step:?} made to fail"))),
            Hook::Go => match step {
                Step::WriteMarker => serde_json::to_string_pretty(&Marker {
                    format: MARKER_FORMAT,
                    started_at: now_iso(),
                    folder: plan.folder.to_string_lossy().into_owned(),
                    from: plan.from.clone(),
                    to: to.to_string(),
                })
                .map_err(io::Error::other)
                .and_then(|text| write_new_private(&marker, format!("{text}\n").as_bytes()))
                .and_then(|_| {
                    marker_made = true;
                    sync_dir(dir)
                }),
                Step::WriteStaged => write_staged(&staged, config_text).and_then(|_| {
                    staged_made = true;
                    sync_dir(dir)
                }),
                Step::MakeFolder => make_private_dir(&plan.folder).and_then(|_| {
                    folder_made = true;
                    let old = fs::read(config_path(dir))?;
                    write_new_private(&plan.folder.join("config.json"), &old)?;
                    sync_dir(&plan.folder)?;
                    sync_dir(dir)
                }),
                Step::MoveRecords => fs::rename(&changes, &moved).and_then(|_| sync_dir(&plan.folder)).and_then(|_| sync_dir(dir)),
                Step::SaveConfig => fs::rename(&staged, config_path(dir)).map(|_| replaced = true),
                Step::FlushConfig => sync_dir(dir),
                Step::RemoveMarker => fs::remove_file(&marker).and_then(|_| sync_dir(dir)),
            },
        };
        let Err(error) = result else { continue };
        if step == Step::RemoveMarker {
            return Err(format!(
                "This data directory is now set up for {shown_to}, and the old records are in {}, but Chopmark could not remove {} ({error}). Remove that file; until then serve will not start.",
                plan.folder.display(),
                marker.display()
            ));
        }
        if replaced {
            // The new configuration is in place: putting the old records back would leave
            // them beside a configuration for another database, and the archived old
            // configuration and the marker are what say how to finish or undo the move.
            return Err(format!(
                "This data directory is now set up for {shown_to}, and the old records and configuration are in {}, but Chopmark could not flush {} after saving the configuration ({error}), so a crash could still undo that save. The marker {} stays: serve will not start until it is settled, and says how.",
                plan.folder.display(),
                dir.display(),
                marker.display()
            ));
        }
        // Put back what the steps before this one did; the configuration was not replaced.
        if !changes.exists() && moved.exists() && fs::rename(&moved, &changes).is_err() {
            return Err(format!(
                "Chopmark could not finish moving the old records aside ({error}), nor put them back. Nothing else in the data directory was changed; serve will say how to finish or undo the move."
            ));
        }
        if folder_made {
            let _ = fs::remove_file(plan.folder.join("config.json"));
            let _ = fs::remove_dir(&plan.folder);
        }
        if staged_made {
            let _ = fs::remove_file(&staged);
        }
        if marker_made {
            let _ = fs::remove_file(&marker);
        }
        let _ = sync_dir(dir);
        return Err(format!(
            "Chopmark could not move the old records aside and save the new configuration ({error}). The data directory {} is as it was, still set up for {}.",
            dir.display(),
            crate::term::label(&plan.from)
        ));
    }
    Ok(())
}

/// When init --replace stopped half-way through moving another database's records
/// aside, the sentence that explains it and the commands that finish or undo it, as
/// lines. serve and init refuse to start while this is Some.
pub fn pending(dir: &Path) -> Option<Vec<String>> {
    if let Some(why) = odd_entry(dir, MARKER) {
        return Some(vec![why]);
    }
    let marker_path = dir.join(MARKER);
    if !marker_path.exists() {
        return None;
    }
    let shown = |p: &Path| shell_word(&p.to_string_lossy());
    // One message for every marker Chopmark did not write in this form, with nothing of the file.
    let Some(marker) = read_marker(&marker_path) else {
        return Some(vec![format!(
            "{} is there, which means init --replace stopped while it was moving another database's change records aside, but Chopmark cannot read it as a file it wrote. Look at {}: the records belong in its changes folder, with the configuration of their database. Remove {} when that is so, or when you never ran init --replace here: the file can come with a cloned repository.",
            marker_path.display(),
            dir.display(),
            marker_path.display()
        )]);
    };
    // The file can have come with a cloned repository: commands are printed only for a folder
    // Chopmark makes, in this directory (design section 32).
    let Some(folder) = own_folder(dir, &marker.folder) else {
        return Some(vec![
            format!(
                "{} is not one Chopmark wrote for this data directory: the folder it names is not one init --replace makes here. Chopmark will not start while it is there, and gives no commands for that folder.",
                marker_path.display()
            ),
            "This also happens when the data directory was moved or copied after init --replace was interrupted. Then put it back where it was, and start Chopmark there: it says how to finish.".into(),
            "Otherwise look at the file, and remove it if you did not put it there. Nothing was changed.".into(),
        ]);
    };
    if let Ok(found) = fs::symlink_metadata(&folder)
        && !found.is_dir()
    {
        return Some(vec![
            format!(
                "{} is {}. init --replace stopped while it was moving change records into a folder of that name, and Chopmark made no such entry.",
                folder.display(),
                if found.file_type().is_symlink() { "a link, not a folder" } else { "not a folder" }
            ),
            format!(
                "Chopmark will not start while {} names it, and gives no commands that go through it. Look at what is there, and at where the change records are. Nothing was changed.",
                marker_path.display()
            ),
        ]);
    }
    let staged = dir.join(STAGED);
    let changes = changes_dir(dir);
    let config = config_path(dir);
    let moved = folder.join("changes");
    // A name in the marker is printed only when a configuration here has it too, in the place
    // where the move would have left it.
    let archived = folder.join("config.json");
    let known = |name: &str, places: &[&Path]| places.iter().any(|p| label_in(p).as_deref() == Some(name));
    let from = if known(&marker.from, &[&archived, &config]) { crate::term::label(&marker.from) } else { "the earlier database".to_string() };
    let saved = !staged.exists() && archived.exists();
    let to = if known(&marker.to, &[&staged]) || (saved && known(&marker.to, &[&config])) { crate::term::label(&marker.to) } else { "the new database".to_string() };
    let mut out = vec![format!(
        "init --replace stopped before it finished setting this data directory up for {} (it was set up for {}). Chopmark will not start until that is settled. What is there:",
        to, from
    )];
    let back_folder = |parts: &mut Vec<String>| {
        if folder.join("config.json").exists() {
            parts.push(format!("rm {}", shown(&folder.join("config.json"))));
        }
        if folder.exists() {
            parts.push(format!("rmdir {}", shown(&folder)));
        }
    };
    if !moved.exists() && changes.exists() {
        out.push(format!("  Nothing was moved yet: the change records of {} are still in {}, and the configuration is still theirs.", from, changes.display()));
        let mut parts = Vec::new();
        if staged.exists() {
            parts.push(format!("rm {}", shown(&staged)));
        }
        back_folder(&mut parts);
        parts.push(format!("rm {}", shown(&marker_path)));
        out.push(format!("To go back to {} as it was, run:", from));
        out.push(format!("  {}", parts.join(" && ")));
        out.push(format!("To set it up for {}, go back as above, then run init --replace again.", to));
    } else if moved.exists() && !changes.exists() && staged.exists() {
        out.push(format!(
            "  The change records of {} were moved to {}, but the configuration for {} was not yet saved (it is in {}).",
            from,
            moved.display(),
            to,
            staged.display()
        ));
        let mut parts = vec![format!("mv {} {}", shown(&moved), shown(&changes)), format!("rm {}", shown(&staged))];
        back_folder(&mut parts);
        parts.push(format!("rm {}", shown(&marker_path)));
        out.push(format!("To go back to {} with its change records, run:", from));
        out.push(format!("  {}", parts.join(" && ")));
        out.push(format!("To finish setting up for {} (the records of {} stay in {}), run:", to, from, folder.display()));
        out.push(format!("  mv {} {} && rm {}", shown(&staged), shown(&config), shown(&marker_path)));
    } else if moved.exists() && !staged.exists() {
        out.push(format!(
            "  The change records of {} were moved to {} and the configuration for {} was saved; only removing the marker was left.",
            from,
            moved.display(),
            to
        ));
        out.push(format!("To finish setting up for {}, run:", to));
        out.push(format!("  rm {}", shown(&marker_path)));
    } else {
        out.push(format!(
            "  Chopmark cannot tell how far it got: {} {}, {} {}, {} {}.",
            changes.display(),
            if changes.exists() { "exists" } else { "is missing" },
            moved.display(),
            if moved.exists() { "exists" } else { "is missing" },
            staged.display(),
            if staged.exists() { "exists" } else { "is missing" }
        ));
        out.push(format!(
            "Put the change records of the database that {} names in {}, then remove {}.",
            config.display(),
            changes.display(),
            marker_path.display()
        ));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const RECORD: &str = "0f8fad5b-d9cb-469f-a165-70867728950e.json";

    /// A data directory set up for database A, with one change record.
    fn directory() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        fs::create_dir_all(dir.join("changes")).unwrap();
        fs::write(dir.join("config.json"), "{\"for\": \"A\"}\n").unwrap();
        fs::write(dir.join("changes").join(RECORD), "{\"status\": \"pending\"}\n").unwrap();
        fs::write(dir.join(".gitignore"), "*\n").unwrap();
        fs::write(dir.join("serve.lock"), "1\n").unwrap();
        dir
    }

    fn snapshot(dir: &Path) -> BTreeMap<String, Vec<u8>> {
        fn walk(root: &Path, path: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
            for entry in fs::read_dir(path).unwrap().flatten() {
                let p = entry.path();
                let rel = p.strip_prefix(root).unwrap().to_string_lossy().into_owned();
                if p.is_dir() {
                    out.insert(format!("{rel}/"), Vec::new());
                    walk(root, &p, out);
                } else {
                    out.insert(rel, fs::read(&p).unwrap());
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(dir, dir, &mut out);
        out
    }

    fn the_plan(dir: &Path) -> Plan {
        Plan {
            folder: dir.join("moved-aside-2026-12-12T00-00-00Z"),
            records: 1,
            from: "app on 127.0.0.1:5000".into(),
            from_database: "app".into(),
            why: "database name is ok, expected app".into(),
        }
    }

    const NEW: &[u8] = b"{\"for\": \"B\"}\n";

    /// What pending says, as the text the terminal shows.
    fn pending_text(dir: &Path) -> Option<String> {
        pending(dir).map(|lines| lines.join("\n"))
    }

    /// The command on the line after the one that starts with `label`.
    fn command(said: &str, label: &str) -> Option<String> {
        let lines: Vec<&str> = said.lines().collect();
        let i = lines.iter().position(|l| l.starts_with(label))?;
        Some(lines[i + 1].trim().to_string())
    }

    #[cfg(unix)]
    fn run(command: &str) {
        let status = std::process::Command::new("sh").arg("-c").arg(command).status().unwrap();
        assert!(status.success(), "{command}");
    }

    #[test]
    fn done_without_trouble_the_records_are_aside_and_the_new_configuration_in_place() {
        let dir = directory();
        let plan = the_plan(&dir);
        probe(&plan).unwrap();
        assert!(!plan.folder.exists(), "the probe leaves nothing");
        finish(&dir, &plan, "ok on 127.0.0.1:6000", NEW).unwrap();
        assert_eq!(fs::read(dir.join("config.json")).unwrap(), NEW);
        assert_eq!(fs::read_to_string(plan.folder.join("config.json")).unwrap(), "{\"for\": \"A\"}\n");
        assert!(plan.folder.join("changes").join(RECORD).exists());
        assert!(!dir.join("changes").exists() && !dir.join(MARKER).exists() && !dir.join(STAGED).exists());
        assert_eq!(pending_text(&dir), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Ruling R-ACL-1: the staged configuration, the marker and the folder for the old records, looked
    /// at while the move goes on, in a data directory whose entries are inherited (one an earlier
    /// version made).
    #[cfg(target_os = "macos")]
    #[test]
    fn r_acl_1_what_the_move_makes_has_no_access_list_entry_at_any_step() {
        use crate::acl_tests::{entries, inherit};
        let dir = directory();
        inherit(&dir);
        let plan = the_plan(&dir);
        let mut found = Vec::new();
        finish_with(&dir, &plan, "ok on 127.0.0.1:6000", NEW, &mut |step| {
            for path in [dir.join(MARKER), dir.join(STAGED), plan.folder.clone(), plan.folder.join("config.json")] {
                if path.exists() && !entries(&path).is_empty() {
                    found.push(format!("before {step:?}: {}", path.file_name().unwrap().to_string_lossy()));
                }
            }
            Hook::Go
        })
        .unwrap();
        let config = entries(&config_path(&dir));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(found, Vec::<String>::new());
        assert_eq!(config, Vec::<String>::new(), "the new config.json");
    }

    #[test]
    fn a_failure_at_any_step_before_the_last_leaves_the_directory_exactly_as_it_was() {
        for failing in STEPS {
            let dir = directory();
            let before = snapshot(&dir);
            let plan = the_plan(&dir);
            let result = finish_with(&dir, &plan, "ok on 127.0.0.1:6000", NEW, &mut |step| if step == failing { Hook::Fail } else { Hook::Go });
            let error = result.unwrap_err();
            if failing == Step::RemoveMarker || failing == Step::FlushConfig {
                // The configuration was replaced; only the marker is left, and serve says so (design section 18, finding 5).
                assert!(error.contains("could not remove") || error.contains("could not flush"), "{error}");
                assert_eq!(fs::read(dir.join("config.json")).unwrap(), NEW);
                assert!(pending_text(&dir).unwrap().contains("only removing the marker was left"));
            } else {
                assert!(error.contains("is as it was, still set up for app on 127.0.0.1:5000"), "{failing:?}: {error}");
                assert_eq!(snapshot(&dir), before, "{failing:?} failed and the directory changed");
                assert_eq!(pending_text(&dir), None);
            }
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_kill_at_any_step_is_detected_and_the_commands_serve_prints_undo_or_finish_it() {
        for killed_before in STEPS {
            // Undo, where offered: back to the directory as it was.
            let dir = directory();
            let before = snapshot(&dir);
            let plan = the_plan(&dir);
            assert!(finish_with(&dir, &plan, "ok on 127.0.0.1:6000", NEW, &mut |step| if step == killed_before { Hook::Die } else { Hook::Go }).is_err());
            let said = pending_text(&dir);
            if killed_before == Step::WriteMarker {
                assert_eq!(said, None, "nothing was done");
                assert_eq!(snapshot(&dir), before);
                fs::remove_dir_all(&dir).unwrap();
                continue;
            }
            let said = said.unwrap_or_else(|| panic!("killed before {killed_before:?}: not detected"));
            assert!(said.starts_with("init --replace stopped before it finished setting this data directory up for the new database (it was set up for the earlier database)"), "{said}");
            match killed_before {
                Step::WriteStaged | Step::MakeFolder | Step::MoveRecords => assert!(said.contains("Nothing was moved yet"), "{killed_before:?}: {said}"),
                // The kill between the move and the save (design section 17, finding 2).
                Step::SaveConfig => assert!(said.contains("were moved to") && said.contains("was not yet saved"), "{said}"),
                _ => assert!(said.contains("only removing the marker was left"), "{said}"),
            }
            if let Some(undo) = command(&said, "To go back to the earlier database") {
                run(&undo);
                assert_eq!(snapshot(&dir), before, "killed before {killed_before:?}; after {undo}");
                assert_eq!(pending_text(&dir), None);
            } else {
                assert!(matches!(killed_before, Step::FlushConfig | Step::RemoveMarker), "no way back offered: {said}");
            }
            fs::remove_dir_all(&dir).unwrap();

            // Finish, where offered: set up for B, with A's records aside.
            let dir = directory();
            let plan = the_plan(&dir);
            assert!(finish_with(&dir, &plan, "ok on 127.0.0.1:6000", NEW, &mut |step| if step == killed_before { Hook::Die } else { Hook::Go }).is_err());
            let said = pending_text(&dir).unwrap();
            if let Some(finish) = command(&said, "To finish setting up for the new database") {
                run(&finish);
                assert_eq!(fs::read(dir.join("config.json")).unwrap(), NEW, "killed before {killed_before:?}; after {finish}");
                assert!(plan.folder.join("changes").join(RECORD).exists());
                assert_eq!(pending_text(&dir), None);
            } else {
                assert!(said.contains("run init --replace again"), "{said}");
            }
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn a_failed_flush_after_the_configuration_was_replaced_keeps_the_marker_and_the_old_configuration() {
        // Design section 18, finding 5: the rename succeeded and the folder flush failed.
        // The configuration was replaced, so the cleanup for "not replaced" must not run:
        // it would put the old records back beside the new configuration, delete the
        // archived old configuration and remove the marker, and say all was as it was.
        let dir = directory();
        let plan = the_plan(&dir);
        let error = finish_with(&dir, &plan, "ok on 127.0.0.1:6000", NEW, &mut |step| if step == Step::FlushConfig { Hook::Fail } else { Hook::Go }).unwrap_err();
        assert_eq!(fs::read(dir.join("config.json")).unwrap(), NEW, "the new configuration is in place");
        assert!(!dir.join("changes").exists(), "the old records are not beside the new configuration");
        assert!(plan.folder.join("changes").join(RECORD).exists(), "the old records stay aside");
        assert_eq!(fs::read_to_string(plan.folder.join("config.json")).unwrap(), "{\"for\": \"A\"}\n", "the archived old configuration is kept");
        assert!(dir.join(MARKER).exists(), "the marker stays, so serve checks the state before it starts");
        assert!(!error.contains("is as it was"), "{error}");
        assert!(error.contains("now set up for ok on 127.0.0.1:6000") && error.contains(&plan.folder.display().to_string()), "{error}");
        let said = pending_text(&dir).unwrap();
        assert!(said.contains("only removing the marker was left"), "{said}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn nothing_is_written_through_an_entry_at_the_two_fixed_names() {
        for name in [MARKER, STAGED] {
            let dir = directory();
            let outside = dir.join("outside.txt");
            fs::write(&outside, "canary").unwrap();
            std::os::unix::fs::symlink(&outside, dir.join(name)).unwrap();
            let said = before_init(&dir).unwrap().join("\n");
            assert!(said.starts_with(&format!("{} is a link.", dir.join(name).display())), "{said}");
            // serve looks at the marker alone.
            assert_eq!(pending(&dir).is_some(), name == MARKER);
            // A link that appears only after init looked is not written through either, and stays.
            let before = snapshot(&dir);
            finish(&dir, &the_plan(&dir), "new", b"NEW").unwrap_err();
            assert_eq!(snapshot(&dir), before);
            assert_eq!(fs::read_to_string(&outside).unwrap(), "canary");
            assert!(fs::symlink_metadata(dir.join(name)).unwrap().file_type().is_symlink());
            let _ = fs::remove_dir_all(&dir);
        }
    }

    /// `directory()` with a marker that names `folder`.
    fn with_marker(dir: &Path, folder: &str) {
        let marker = serde_json::json!({ "format": 1, "startedAt": "2026-12-12T00:00:00.000Z", "folder": folder, "from": "A", "to": "B" });
        fs::write(dir.join(MARKER), marker.to_string()).unwrap();
    }

    #[test]
    fn a_marker_chopmark_did_not_write_for_this_directory_gets_the_same_refusal_from_init_and_serve() {
        let dir = directory();
        let own = "moved-aside-2026-12-12T00-00-00Z";
        let at = |name: &str| dir.join(name).to_string_lossy().into_owned();
        for folder in [
            "", "..", "victim", own, &format!("./{own}"), &format!("/{own}"), &format!("/elsewhere/{own}"), &at("changes"), &at("moved-aside-"), &at("moved-aside-x"),
            &at(&format!("{own}-1")), &at(&format!("{own}-02")), &at(&format!("{own}-2x")), &at(&format!("{own}/..")), &at(&format!("{own}/changes")), &at("moved-aside-2026-12-12T00:00:00Z"),
        ] {
            with_marker(&dir, folder);
            let said = pending_text(&dir).unwrap();
            assert!(said.starts_with(&format!("{} is not one Chopmark wrote for this data directory", dir.join(MARKER).display())), "{folder}: {said}");
            assert!(!said.contains("run:") && !said.contains("rm") && !said.contains("mv "), "{folder}: {said}");
            assert!(!said.contains("elsewhere") && !said.contains("victim"), "{folder}: {said}");
            assert_eq!(before_init(&dir), pending(&dir), "{folder}");
        }
        for folder in [at(own), at(&format!("{own}-2")), at(&format!("{own}-1000"))] {
            with_marker(&dir, &folder);
            assert!(pending_text(&dir).unwrap().starts_with("init --replace stopped before it finished"), "{folder}");
        }
        // serve asks the same function, under its lock and before it opens the records.
        let serve = include_str!("serve.rs");
        let place = |words: &str| serve.find(words).unwrap_or_else(|| panic!("{words}"));
        assert!(place("lock_data_dir(dir)?") < place("crate::config::odd_changes(dir)"));
        assert!(place("crate::config::odd_changes(dir)") < place("crate::replace::pending(dir)"));
        assert!(place("crate::replace::pending(dir)") < place("ChangeService::new("));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_directory_named_in_another_way_still_gets_the_commands_and_they_name_it_as_now() {
        let dir = directory();
        let other = dir.with_extension("link");
        std::os::unix::fs::symlink(&dir, &other).unwrap();
        let own = "moved-aside-2026-12-12T00-00-00Z";
        fs::create_dir(dir.join(own)).unwrap();
        with_marker(&dir, &other.join(own).to_string_lossy());
        let said = pending_text(&dir).unwrap();
        assert!(said.contains(&format!("rmdir {}", dir.join(own).display())), "{said}");
        assert!(!said.contains(&other.display().to_string()), "{said}");
        fs::remove_file(&other).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_moved_aside_entry_that_is_a_link_or_a_file_gets_no_commands() {
        let dir = directory();
        let folder = dir.join("moved-aside-2026-12-12T00-00-00Z");
        let outside = dir.with_extension("outside");
        fs::create_dir_all(outside.join("changes")).unwrap();
        fs::write(outside.join("config.json"), "keep").unwrap();
        with_marker(&dir, &folder.to_string_lossy());
        for (what, make) in [
            ("a link, not a folder", Box::new(|| std::os::unix::fs::symlink(&outside, &folder).unwrap()) as Box<dyn Fn()>),
            ("a link, not a folder", Box::new(|| std::os::unix::fs::symlink(outside.join("none"), &folder).unwrap())),
            ("not a folder", Box::new(|| fs::write(&folder, "").unwrap())),
        ] {
            make();
            let said = pending_text(&dir).unwrap();
            assert!(said.starts_with(&format!("{} is {what}.", folder.display())), "{said}");
            assert!(!said.contains("run:") && !said.contains("rm ") && !said.contains("rmdir") && !said.contains("mv "), "{said}");
            assert!(!said.contains(&outside.display().to_string()), "{said}");
            assert_eq!(before_init(&dir), pending(&dir));
            fs::remove_file(&folder).unwrap();
        }
        assert_eq!(fs::read_to_string(outside.join("config.json")).unwrap(), "keep");
        fs::remove_dir_all(&outside).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_marker_chopmark_does_not_write_in_this_form_gets_one_fixed_message_with_nothing_of_it() {
        let dir = directory();
        let path = dir.join(MARKER);
        let folder = dir.join("moved-aside-2026-12-12T00-00-00Z");
        fs::create_dir(&folder).unwrap();
        let genuine = serde_json::json!({ "format": 1, "startedAt": "2026-12-12T00:00:00.000Z", "folder": folder, "from": "A", "to": "B" });
        let with = |field: &str, value: serde_json::Value| {
            let mut marker = genuine.clone();
            marker[field] = value;
            marker.to_string()
        };
        let fixed = format!(
            "{} is there, which means init --replace stopped while it was moving another database's change records aside, but Chopmark cannot read it as a file it wrote. Look at {}: the records belong in its changes folder, with the configuration of their database. Remove {} when that is so, or when you never ran init --replace here: the file can come with a cloned repository.",
            path.display(),
            dir.display(),
            path.display()
        );
        for text in [
            "planted words".to_string(),
            "\"planted words\"".to_string(),
            with("format", "planted words".into()),
            with("format", 2.into()),
            with("format", 0.into()),
            with("startedAt", "planted words".into()),
            with("startedAt", "2026-12-12".into()),
            with("from", 7.into()),
            with("note", "planted words".into()),
        ] {
            fs::write(&path, &text).unwrap();
            assert_eq!(pending(&dir), Some(vec![fixed.clone()]), "{text}");
            assert_eq!(before_init(&dir), pending(&dir), "{text}");
        }
        fs::write(&path, [0xe9, b'x']).unwrap();
        assert_eq!(pending(&dir), Some(vec![fixed]));
        fs::write(&path, genuine.to_string()).unwrap();
        assert!(pending_text(&dir).unwrap().starts_with("init --replace stopped before it finished"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_name_in_the_marker_is_printed_only_when_the_configuration_in_its_place_has_it() {
        let config = |database: &str, label: &str| {
            let mut config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:5000/app?sslmode=disable");
            (config.database.host, config.database.port) = ("127.0.0.1".into(), "5000".into());
            (config.database.database, config.database.label) = (database.into(), label.into());
            serde_json::to_string(&config).unwrap()
        };
        let said = |old: &str, new: &str, from: &str, to: &str| {
            let dir = directory();
            fs::write(dir.join("config.json"), old).unwrap();
            let plan = Plan { from: from.into(), ..the_plan(&dir) };
            finish_with(&dir, &plan, to, new.as_bytes(), &mut |step| if step == Step::SaveConfig { Hook::Die } else { Hook::Go }).unwrap_err();
            let said = pending_text(&dir).unwrap();
            fs::remove_dir_all(&dir).unwrap();
            said
        };
        let (a, b) = ("app on 127.0.0.1:5000", "ok on 127.0.0.1:5000");
        assert!(said(&config("app", a), &config("ok", b), a, b).starts_with(&format!("init --replace stopped before it finished setting this data directory up for {b} (it was set up for {a}).")));
        // The other way round, neither is in its place.
        let swapped = said(&config("app", a), &config("ok", b), b, a);
        assert!(!swapped.contains(a) && !swapped.contains(b), "{swapped}");
        // A label Chopmark does not make from the configuration's own database, and one that is a sentence.
        for (database, label) in [("ok", "planted on 127.0.0.1:5000"), ("ok", "ok on 127.0.0.1:5000. Now run x"), ("ok. Now run x", "ok. Now run x on 127.0.0.1:5000"), ("ok", "ok on elsewhere:1")] {
            let said = said(&config("app", a), &config(database, label), a, label);
            assert!(said.contains(a) && said.contains("up for the new database") && !said.contains(label), "{said}");
        }
    }

    #[test]
    fn a_step_that_fails_once_the_new_configuration_is_in_place_does_not_say_that_the_directory_lacks_the_passwords() {
        for failing in STEPS {
            let dir = directory();
            let why = finish_with(&dir, &the_plan(&dir), "ok on 127.0.0.1:6000", NEW, &mut |step| if step == failing { Hook::Fail } else { Hook::Go }).unwrap_err();
            let said = crate::init_common::after_sql(&dir, std::str::from_utf8(NEW).unwrap(), "roles", &why);
            if matches!(failing, Step::FlushConfig | Step::RemoveMarker) {
                assert_eq!(said, why, "{failing:?}");
            } else {
                assert_eq!(
                    said,
                    format!("{why} The roles' passwords were already changed in the database, and the data directory does not hold them. Once this is put right, run init --replace again."),
                    "{failing:?}"
                );
            }
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn the_folder_gets_a_name_nothing_has() {
        let dir = directory();
        fs::create_dir(dir.join("moved-aside-x")).unwrap();
        fs::write(dir.join("moved-aside-x-2"), "a file").unwrap();
        assert_eq!(free_name(&dir, "moved-aside-x").unwrap(), dir.join("moved-aside-x-3"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
