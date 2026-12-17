// Terminal questions for init, including hidden input for secrets.
//
// Lines are read from standard input whether it is a terminal or a pipe.
// Hidden input turns off echo and signals while a secret is typed, handles
// backspace and Ctrl-C itself, and always restores the terminal.

use std::io::{BufRead, IsTerminal, Read};

pub struct Io {
    pub interactive: bool,
}

impl Io {
    pub fn console() -> Io {
        Io { interactive: std::io::stdin().is_terminal() }
    }

    /// The question, on standard output, with the answer typed after it on the same line.
    fn prompt(&self, question: &str) {
        crate::term::Printer::out().prompt(question);
    }

    fn read_line(&self) -> Result<String, String> {
        let mut line = String::new();
        let n = std::io::stdin().lock().read_line(&mut line).map_err(|e| format!("Could not read standard input: {e}"))?;
        if n == 0 {
            return Err("Standard input ended before an answer was given.".into());
        }
        while line.ends_with('\n') || line.ends_with('\r') {
            line.pop();
        }
        Ok(line)
    }

    /// Asks a question and returns the answer without surrounding space. When standard
    /// input is not a terminal, nothing echoes the answer, so it is written after the
    /// question as a terminal would show it, and what follows starts on its own line.
    pub fn ask(&self, question: &str) -> Result<String, String> {
        self.prompt(question);
        let answer = self.read_line();
        if !self.interactive {
            crate::term::Printer::out().text(answer.as_deref().unwrap_or(""));
        }
        Ok(answer?.trim().to_string())
    }

    /// Asks for a secret. In a terminal nothing typed is shown; from a pipe it is not
    /// written either, only the end of the line.
    pub fn ask_hidden(&self, question: &str) -> Result<String, String> {
        self.prompt(question);
        if !self.interactive {
            let answer = self.read_line();
            crate::term::Printer::out().text("");
            return answer;
        }
        hidden_line()
    }
}

#[cfg(unix)]
fn hidden_line() -> Result<String, String> {
    let fd = libc::STDIN_FILENO;
    // SAFETY: tcgetattr writes a termios struct for a valid descriptor; zeroed is a valid initial value.
    let mut original: libc::termios = unsafe { std::mem::zeroed() };
    if unsafe { libc::tcgetattr(fd, &mut original) } != 0 {
        return Err("Could not read the terminal settings.".into());
    }
    let mut quiet = original;
    quiet.c_lflag &= !(libc::ECHO | libc::ICANON | libc::ISIG);
    quiet.c_cc[libc::VMIN] = 1;
    quiet.c_cc[libc::VTIME] = 0;
    // SAFETY: the struct came from tcgetattr and only flags were changed.
    if unsafe { libc::tcsetattr(fd, libc::TCSAFLUSH, &quiet) } != 0 {
        return Err("Could not change the terminal settings.".into());
    }
    let result = read_secret();
    // SAFETY: restores exactly what tcgetattr returned.
    unsafe { libc::tcsetattr(fd, libc::TCSAFLUSH, &original) };
    println!();
    result
}

#[cfg(unix)]
fn read_secret() -> Result<String, String> {
    let mut bytes: Vec<u8> = Vec::new();
    let mut stdin = std::io::stdin().lock();
    let mut one = [0u8; 1];
    loop {
        match stdin.read(&mut one) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => return Err(format!("Could not read the terminal: {e}")),
        }
        match one[0] {
            b'\r' | b'\n' => break,
            0x03 => return Err("Cancelled.".into()),
            0x04 if bytes.is_empty() => return Err("Cancelled.".into()),
            0x7f | 0x08 => {
                // Remove one whole character, not one byte.
                while let Some(b) = bytes.pop() {
                    if b & 0xc0 != 0x80 {
                        break;
                    }
                }
            }
            b if b < 0x20 => {}
            b => bytes.push(b),
        }
    }
    String::from_utf8(bytes).map_err(|_| "What was typed is not UTF-8 text.".into())
}

#[cfg(not(unix))]
fn hidden_line() -> Result<String, String> {
    Err("Hidden input is not available on this system. Set CHOPMARK_DATABASE_URL and CHOPMARK_PASSPHRASE instead.".into())
}
