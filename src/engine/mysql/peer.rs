// init's first contact with a MySQL socket: whether the process that listens there may be sent
// the owner's login (design section 32).
//
// Any user of this machine who can write to a socket's folder can listen at its path while MySQL
// is stopped or uses another one, and a full login sends the password to whoever listens. So
// before init logs in it reads which user serves the socket, from the operating system. It goes
// on alone only when that is init's own user. For another user a person must confirm, also when
// it is the one the configuration in place records: a configuration can come with a repository.
// A user other than the recorded one is refused. The question is put to the person on the
// controlling terminal itself, and what was typed before it is thrown away. The user agreed on
// here is then demanded of every connection, the login's included (wire.rs).

use super::url::{MySqlUrl, Place};
use super::wire;
use crate::config::config_path;
use crate::init_common::DATABASE_HEADING;
use crate::term::{Line, Printer, Refusal, Style, error, render, wrap};
use std::fs::File;
use std::io::{self, IsTerminal, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Decision {
    /// Log in, demanding this user id of the socket's server.
    GoOn(u32),
    /// Another user serves it: a person must confirm first.
    Ask,
    /// Another user serves it, and there is no terminal to ask in.
    RefuseUnasked,
    /// The configuration in place records this other user id.
    RefuseRecorded(u32),
}

/// `own`: init's user id. `peer`: that of the process at the socket. `recorded`: the one in the
/// configuration init replaces. `explicit`: the address's own socket-peer-uid, the operator's
/// statement, which the connection itself then holds the socket to. A recorded id can only
/// refuse: it never takes the place of the question.
fn decide(own: u32, peer: u32, recorded: Option<u32>, explicit: Option<u32>, terminal: bool) -> Decision {
    match (explicit, recorded) {
        (Some(uid), _) => Decision::GoOn(uid),
        (None, Some(uid)) if uid != peer => Decision::RefuseRecorded(uid),
        _ if peer == own => Decision::GoOn(peer),
        _ if terminal => Decision::Ask,
        _ => Decision::RefuseUnasked,
    }
}

/// The controlling terminal of this process, whatever its standard streams are.
struct Terminal(File);

impl Terminal {
    /// None when there is none, as in a script that no person started.
    fn open() -> Option<Terminal> {
        File::options().read(true).write(true).custom_flags(libc::O_NOCTTY).open("/dev/tty").ok().map(Terminal)
    }

    /// Shows the text and the question, and reads the line typed after them. What was typed
    /// before is thrown away: it cannot be an answer to a question nobody had seen.
    fn ask(&mut self, text: &[Line], question: &str) -> io::Result<String> {
        let fd = self.0.as_raw_fd();
        // SAFETY: tcflush only drops the input that waits on a descriptor this struct owns.
        if unsafe { libc::tcflush(fd, libc::TCIFLUSH) } != 0 {
            return Err(io::Error::last_os_error());
        }
        write!(self.0, "{}{question}", render(text, Style::of_terminal(fd)))?;
        let mut line = Vec::new();
        let mut one = [0u8; 1];
        loop {
            match self.0.read(&mut one) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(_) if one[0] == b'\n' => return Ok(String::from_utf8_lossy(&line).trim().to_string()),
                Ok(_) => line.push(one[0]),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
    }
}

/// The socket's user id in the configuration in place, if it holds one. Read as plain JSON: a
/// configuration of another version still says which user it was.
fn recorded_uid(dir: &Path) -> Option<u32> {
    let config: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(config_path(dir)).ok()?).ok()?;
    ["readerUrl", "writerUrl"].into_iter().find_map(|field| match MySqlUrl::parse(config.get(field)?.as_str()?).ok()?.place {
        Place::Socket { peer_uid, .. } => peer_uid,
        Place::Tls { .. } => None,
    })
}

/// "mysql (user id 74)", with the name this system gives the id.
fn shown_user(uid: u32) -> String {
    match user_name(uid) {
        Some(name) => format!("{name} (user id {uid})"),
        None => format!("a user without a name here (user id {uid})"),
    }
}

fn user_name(uid: u32) -> Option<String> {
    let mut buffer = vec![0u8; 16 * 1024];
    // SAFETY: passwd is a plain C struct, for which zero is a valid value.
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer is valid for the call, and the length is the buffer's.
    let failed = unsafe { libc::getpwuid_r(uid, &mut entry, buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
    if failed != 0 || found.is_null() || entry.pw_name.is_null() {
        return None;
    }
    // SAFETY: on success pw_name is a C string inside `buffer`, which is still alive.
    let name = unsafe { std::ffi::CStr::from_ptr(entry.pw_name) }.to_string_lossy().into_owned();
    (!name.is_empty()).then_some(name)
}

/// The address with the user id every connection must find at its socket. Reads the peer's user
/// id without sending anything, says who it is, and asks where a person must decide. Every
/// refusal comes before any byte of a login. An address without a socket, or one that says the
/// user id itself, is returned as it is.
pub async fn agree(url: MySqlUrl, dir: &Path) -> Result<MySqlUrl, Refusal> {
    let Place::Socket { path, peer_uid } = &url.place else { return Ok(url) };
    let path = path.clone();
    let explicit = *peer_uid;
    let peer = match explicit {
        Some(uid) => uid,
        None => wire::socket_peer_uid(&path, Duration::from_secs(10))
            .await
            .map_err(|e| Refusal(error(&format!("Could not reach the socket {path}."), &format!("{e} Nothing was changed."))))?,
    };
    // SAFETY: geteuid only reads the process's user id; it cannot fail.
    let own = unsafe { libc::geteuid() };
    let recorded = recorded_uid(dir);
    let user = shown_user(peer);
    let way_on = format!("If that is the user MySQL runs as, add socket-peer-uid={peer} to the connection string and run init again. No login was sent, and nothing was changed.");
    let heading = || {
        if !DATABASE_HEADING.swap(true, Ordering::SeqCst) {
            Printer::out().lines(&[Line::blank(), Line::heading("Database")]);
        }
    };
    // Said when the user is the recorded one, so that it does not pass for a proof.
    let known = if recorded == Some(peer) {
        " That user id is the one recorded in this data directory's configuration. That does not prove it is MySQL's: a configuration can come with a repository."
    } else {
        ""
    };
    let mut terminal = Terminal::open();
    let uid = match decide(own, peer, recorded, explicit, terminal.is_some()) {
        Decision::GoOn(uid) => {
            if explicit.is_none() {
                heading();
                Printer::out().lines(&wrap(&format!("The socket {path} is served by {user}, the user init runs as."), 2, 2));
            }
            uid
        }
        Decision::Ask => {
            // On the terminal, and not in a file that standard output goes to.
            if io::stdout().is_terminal() {
                heading();
            }
            let text = format!(
                "The socket {path} is served by {user}, not by the user init runs as, {}.{known} init is about to log in there, and that can give your database password to the program that listens. Go on only if MySQL runs as that user.",
                shown_user(own)
            );
            let declined = |first: &str| Refusal(error(first, &way_on));
            let answer = terminal
                .as_mut()
                .and_then(|t| t.ask(&wrap(&text, 2, 2), "  Type yes to log in there, anything else to stop: ").ok())
                .ok_or_else(|| declined("init stopped: no answer was typed."))?;
            if answer != "yes" {
                return Err(declined("init stopped before it logged in."));
            }
            peer
        }
        Decision::RefuseUnasked => {
            return Err(Refusal(error(
                &format!("The socket {path} is served by {user}, not by the user init runs as, {}.", shown_user(own)),
                &format!("{}{}A login there can give your database password to the program that listens, and there is no terminal to ask you in. {way_on}", known.trim_start(), if known.is_empty() { "" } else { " " }),
            )));
        }
        Decision::RefuseRecorded(before) => {
            return Err(Refusal(error(
                &format!("The socket {path} is served by {user}, not by {}, the user recorded when Chopmark was set up.", shown_user(before)),
                &format!("It may be another program that took the socket's path. {way_on}"),
            )));
        }
    };
    Ok(url.with_peer_uid(uid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn who_may_be_sent_the_owners_login() {
        use Decision::*;
        const OWN: u32 = 501;
        const MYSQL: u32 = 74;
        const THIRD: u32 = 666;
        for (peer, recorded, explicit, with_terminal, without) in [
            // R4-1: init's own user.
            (OWN, None, None, GoOn(OWN), GoOn(OWN)),
            // R4-2: another user, root included.
            (MYSQL, None, None, Ask, RefuseUnasked),
            (0, None, None, Ask, RefuseUnasked),
            // R4-3: not the recorded user, init's own user included; never asked.
            (THIRD, Some(MYSQL), None, RefuseRecorded(MYSQL), RefuseRecorded(MYSQL)),
            (OWN, Some(MYSQL), None, RefuseRecorded(MYSQL), RefuseRecorded(MYSQL)),
            (MYSQL, Some(OWN), None, RefuseRecorded(OWN), RefuseRecorded(OWN)),
            // R4-6: another user is asked about, or refused without a terminal, also when it is
            // the recorded one: a configuration can come with a repository. init's own user goes on.
            (MYSQL, Some(MYSQL), None, Ask, RefuseUnasked),
            (0, Some(0), None, Ask, RefuseUnasked),
            (OWN, Some(OWN), None, GoOn(OWN), GoOn(OWN)),
            // R4-3 and R4-4: the address says it. The connection then demands that id, so a
            // wrong one is refused there, whatever was recorded.
            (MYSQL, None, Some(MYSQL), GoOn(MYSQL), GoOn(MYSQL)),
            (MYSQL, Some(OWN), Some(MYSQL), GoOn(MYSQL), GoOn(MYSQL)),
            (MYSQL, Some(MYSQL), Some(MYSQL), GoOn(MYSQL), GoOn(MYSQL)),
            (THIRD, None, Some(MYSQL), GoOn(MYSQL), GoOn(MYSQL)),
        ] {
            assert_eq!(decide(OWN, peer, recorded, explicit, true), with_terminal, "{peer} {recorded:?} {explicit:?}, a terminal");
            assert_eq!(decide(OWN, peer, recorded, explicit, false), without, "{peer} {recorded:?} {explicit:?}, no terminal");
        }
    }

    #[test]
    fn a_user_is_shown_with_its_name_and_id() {
        assert_eq!(shown_user(0), "root (user id 0)");
        assert_eq!(shown_user(3_999_999_999), "a user without a name here (user id 3999999999)");
    }

    #[test]
    fn the_recorded_user_is_read_from_the_configuration_in_place() {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(recorded_uid(&dir), None);
        for (text, uid) in [
            (r#"{"readerUrl": "mysql://r:p@localhost/app?socket=%2Fs&socket-peer-uid=74", "writerUrl": "x"}"#, Some(74)),
            (r#"{"readerUrl": "postgres://r:p@127.0.0.1/app", "writerUrl": "postgres://w:p@127.0.0.1/app"}"#, None),
            (r#"{"readerUrl": "mysql://r:p@127.0.0.1/app?ssl-mode=VERIFY_IDENTITY"}"#, None),
            ("not json", None),
        ] {
            std::fs::write(config_path(&dir), text).unwrap();
            assert_eq!(recorded_uid(&dir), uid, "{text}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
