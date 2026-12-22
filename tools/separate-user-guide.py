#!/usr/bin/env python3
# Helpers for tools/separate-user-linux.sh, which follows the Linux steps of
# docs/SEPARATE-USER.md on a real machine. Two commands:
#
#   blocks <guide> <folder>
#       Takes the commands of the guide's Linux steps out of the guide itself, checks
#       that each still has the shape the script expects, and writes each to a file in
#       <folder> (with a second file, <name>.lines, that holds its line numbers). Prints
#       every one. Exits 2, saying what changed, when one is missing or changed shape:
#       then read the new text, and change the script with it.
#
#   terminal <raw> <plain> <questions> -- <command> [<argument>...]
#       Runs a command in a new pseudo-terminal, as in a terminal window, and types the
#       answers to its questions, in order. <questions> holds one line per question: a
#       regular expression that the end of what the program has printed must match, a
#       tab, and the name of the environment variable that holds the answer. Each answer
#       is typed one second after its question appears, the time a person takes to read
#       it, and then Enter. Answers are never printed, and their variables are taken out
#       of the command's environment. Everything the terminal showed is written to <raw>,
#       and the same without terminal codes to <plain>. Exits with the command's status,
#       or 3 when a question did not come.
#
# Python 3.9 or later, standard library only. Run with python3 -I.

from __future__ import annotations

import errno
import json
import os
import re
import sys

# ---- blocks ---------------------------------------------------------------------------


class Changed(Exception):
    """The guide no longer has what the script expects."""


def fail(message: str) -> None:
    raise Changed(message)


def parse(lines: list[str]) -> list[tuple[str, int, list[tuple[int, str]]]]:
    """The guide's sections: (heading, its line number, body). A heading is a line that
    starts with '## ' outside a code block. The body is a list of (line number, text)."""
    sections: list[tuple[str, int, list[tuple[int, str]]]] = [('', 0, [])]
    fenced = False
    for number, text in enumerate(lines, 1):
        if text.lstrip().startswith('```'):
            fenced = not fenced
        elif not fenced and text.startswith('## '):
            sections.append((text[3:].strip(), number, []))
            continue
        sections[-1][2].append((number, text))
    return sections


def code_blocks(body: list[tuple[int, str]]) -> list[dict]:
    """The fenced code blocks of a section, each with the line number of its opening fence,
    its language, its lines (the fence's indent taken off) and the last line of prose
    before it."""
    blocks = []
    before = ''
    i = 0
    while i < len(body):
        number, text = body[i]
        if text.lstrip().startswith('```'):
            indent = len(text) - len(text.lstrip())
            language = text.strip()[3:].strip()
            content = []
            i += 1
            while i < len(body) and not body[i][1].lstrip().startswith('```'):
                n, t = body[i]
                content.append((n, t[indent:] if t[:indent].strip() == '' else t))
                i += 1
            end = body[i][0] if i < len(body) else number
            blocks.append({'fence': number, 'end': end, 'language': language, 'lines': content, 'before': before})
            i += 1
            continue
        if text.strip():
            before = text.strip()
        i += 1
    return blocks


def prose(body: list[tuple[int, str]]) -> list[tuple[int, str]]:
    """The lines of a section that are not code."""
    out = []
    fenced = False
    for number, text in body:
        if text.lstrip().startswith('```'):
            fenced = not fenced
        elif not fenced:
            out.append((number, text))
    return out


def find_section(sections, heading: str):
    found = [s for s in sections if s[0] == heading]
    if len(found) != 1:
        names = '; '.join(s[0] for s in sections if s[0])
        fail(f'The guide has {len(found)} sections headed "## {heading}", not one. Its sections: {names}')
    return found[0]


def linux_blocks(sections, heading: str, count: int) -> list[dict]:
    """The code blocks of a section whose paragraph before each starts with "On Linux", in
    order; there must be `count` of them."""
    section = find_section(sections, heading)
    found = [b for b in code_blocks(section[2]) if b['before'].startswith('On Linux')]
    if len(found) != count:
        fail(f'Section "{heading}" (line {section[1]}) has {len(found)} code blocks after a paragraph that starts "On Linux", not {count}.')
    return found


def linux_block(sections, heading: str) -> dict:
    """The one code block of a section whose paragraph before it starts with "On Linux"."""
    return linux_blocks(sections, heading, 1)[0]


def only_block(sections, heading: str) -> dict:
    section = find_section(sections, heading)
    found = code_blocks(section[2])
    if len(found) != 1:
        fail(f'Section "{heading}" (line {section[1]}) has {len(found)} code blocks, not one.')
    return found[0]


def shown(block: dict) -> str:
    return '\n'.join(f'  {n:4} | {t}' for n, t in block['lines'])


def expect_lines(name: str, block: dict, patterns: list[str]) -> None:
    """Each line of the block must match its pattern, and there must be as many lines."""
    lines = block['lines']
    if len(lines) != len(patterns):
        fail(f'{name}: the block at line {block["fence"]} has {len(lines)} lines; this script expects {len(patterns)}:\n{shown(block)}')
    for (n, text), pattern in zip(lines, patterns):
        if not re.fullmatch(pattern, text):
            fail(f'{name}: line {n} of the guide reads\n    {text}\nand no longer has the shape this script expects:\n    {pattern}')


def expect_placeholders(name: str, text: str, allowed: set[str]) -> None:
    """The guide's placeholders (<like this>) in a block must be those the script fills in."""
    found = set(re.findall(r'<[^<>\s\'][^<>\n]*>', text))
    if found != allowed:
        fail(f'{name}: the block holds the placeholders {sorted(found)}; this script fills in {sorted(allowed)}.')


def spans(text: str) -> list[str]:
    return re.findall(r'`([^`]+)`', text)


def expect_sentence(sections, heading: str, pattern: str) -> tuple[int, re.Match]:
    """A sentence of a section's prose the script relies on, with its line number."""
    section = find_section(sections, heading)
    for number, text in prose(section[2]):
        m = re.search(pattern, text)
        if m:
            return number, m
    fail(f'Section "{heading}" (line {section[1]}) no longer says what this script relies on:\n    {pattern}')
    raise AssertionError  # not reached


def blocks(guide: str, folder: str) -> int:
    with open(guide, encoding='utf-8') as f:
        lines = f.read().split('\n')
    sections = parse(lines)
    out: list[tuple[str, str, str]] = []  # (name, where, text)

    def keep(name: str, where: str, text: str) -> None:
        out.append((name, where, text))

    def where(block: dict) -> str:
        first = block['lines'][0][0] if block['lines'] else block['fence']
        last = block['lines'][-1][0] if block['lines'] else block['fence']
        return f'{first}' if first == last else f'{first}-{last}'

    def text_of(block: dict) -> str:
        return '\n'.join(t for _, t in block['lines']) + '\n'

    # The table of <target>: the Linux rows.
    targets = [(n, m.group(1), m.group(2)) for n, t in enumerate(lines, 1) for m in [re.fullmatch(r'\| (Linux, [^|]+?) \| `([^`]+)` \|', t)] if m]
    if not targets:
        fail('The table of <target> has no row for Linux.')
    keep('targets', ', '.join(str(n) for n, _, _ in targets), ''.join(f'{machine}\t{target}\n' for _, machine, target in targets))

    # Step 1: the user.
    b = linux_block(sections, '1. Make the user')
    expect_lines('Step 1', b, [r'/usr/bin/sudo /usr/sbin/useradd (?:\S+ )*--home-dir=/var/lib/chopmark (?:\S+ )*chopmark'])
    expect_placeholders('Step 1', text_of(b), set())
    keep('make-user', where(b), text_of(b))

    # Step 2: the program. The two downloads are named by the file each one fetches. Then the
    # check of the program and every folder above it, its rule, and what to do when a folder
    # above is open to others.
    heading = '2. Install Chopmark'
    b, folders = linux_blocks(sections, heading, 2)
    # The download folder only an administrator can enter (ruling W8): no line changes into it,
    # and every file in it is named by its full path; the checksums are checked by root's own
    # shell, which changes into the folder for that one command.
    expect_lines('Step 2', b, [
        r'/usr/bin/sudo /usr/bin/install -d (?:\S+ )*/opt/chopmark',
        r'/usr/bin/sudo /usr/bin/install -d (?:\S+ )*/opt/chopmark/download',
        r'/usr/bin/sudo /usr/bin/curl -q (?:\S+ )*-o /opt/chopmark/download/chopmark-<version>-<target>\.tar\.gz https://github\.com/chopmark/chopmark/releases/download/v<version>/chopmark-<version>-<target>\.tar\.gz',
        r'/usr/bin/sudo /usr/bin/curl -q (?:\S+ )*-o /opt/chopmark/download/SHA256SUMS https://github\.com/chopmark/chopmark/releases/download/v<version>/SHA256SUMS',
        r"/usr/bin/sudo /bin/sh -c 'cd /opt/chopmark/download && /usr/bin/sha256sum -c SHA256SUMS --ignore-missing'",
        r'/usr/bin/sudo /bin/tar (?:\S+ )*-xzf /opt/chopmark/download/chopmark-<version>-<target>\.tar\.gz -C /opt/chopmark/download',
        r'/usr/bin/sudo /usr/bin/install (?:\S+ )*/opt/chopmark/download/chopmark-<version>-<target>/chopmark /opt/chopmark/chopmark',
    ])
    expect_placeholders('Step 2', text_of(b), {'<version>', '<target>'})
    n, _ = expect_sentence(sections, heading, r'The check must say `OK` for the archive\.')
    keep('install', where(b), text_of(b))
    keep('install-ok', str(n), 'OK\n')
    expect_lines('Step 2, the folders', folders, [r'/bin/ls -ld(?: /\S*)+'])
    listed = folders['lines'][0][1].split()[2:]
    if '/opt/chopmark/chopmark' not in listed or '/opt/chopmark/download' not in listed:
        fail(f'Step 2, the folders: line {folders["fence"] + 1} no longer lists both the program and the download folder:\n{shown(folders)}')
    expect_placeholders('Step 2, the folders', text_of(folders), set())
    keep('folders-check', where(folders), text_of(folders))
    n, _ = expect_sentence(sections, heading, r'Every line must name `root` in its third column, the owner\. The first column must have no `w` in its 6th and 9th places')
    keep('folders-rule', str(n), 'owner root (third column); no w at the 6th or 9th place of the first column\n')
    n, m = expect_sentence(sections, heading, r'The last line is the download folder: its first column must begin with `(d[-rwx]{9})`, so that no one else can enter it')
    keep('download-rule', str(n), m.group(1) + '\n')
    remedy = [x for x in code_blocks(find_section(sections, heading)[2]) if any('<folder>' in t for _, t in x['lines'])]
    if len(remedy) != 1:
        fail(f'Step 2: {len(remedy)} code blocks name <folder>, not one (the command for a folder open to others).')
    expect_lines('Step 2, a folder open to others', remedy[0], [r'/usr/bin/sudo /bin/chmod go-w <folder>'])
    keep('folders-remedy', where(remedy[0]), text_of(remedy[0]))
    n, m = expect_sentence(sections, heading, r'`(/usr/bin/sudo /bin/rm -rf /opt/chopmark)` on Linux, and do this step again from its first command\.')
    keep('folders-remove', str(n), m.group(1) + '\n')
    n, _ = expect_sentence(sections, heading, r'Do not go on until every line is clean\.')
    keep('folders-clean', str(n), 'every line is clean\n')

    # Step 3: init as the new user.
    b = linux_block(sections, '3. Run init as the new user')
    expect_lines('Step 3', b, [r'cd /', r'/usr/bin/sudo -H -u chopmark /opt/chopmark/chopmark init --dir /var/lib/chopmark/data'])
    expect_placeholders('Step 3', text_of(b), set())
    keep('init', where(b), text_of(b))

    # Step 4: the agent's settings, with the port and the token to fill in.
    b = only_block(sections, '4. Give the agent the address and the token')
    if b['language'] != 'json':
        fail(f'Step 4: the block at line {b["fence"]} is marked {b["language"]!r}, not json.')
    text = text_of(b)
    expect_placeholders('Step 4', text, {'<the agent token>'})
    n, m = expect_sentence(sections, '4. Give the agent the address and the token', r'Use the port `init` printed if it is not (\d+)\.')
    port = m.group(1)
    if f'"url": "http://localhost:{port}/mcp"' not in text or '"Authorization": "Bearer <the agent token>"' not in text:
        fail(f'Step 4: the block no longer names http://localhost:{port}/mcp and "Authorization": "Bearer <the agent token>":\n{shown(b)}')
    try:
        json.loads(text.replace('<the agent token>', 'x'))
    except ValueError as e:
        fail(f'Step 4: the block is not JSON once the token is filled in: {e}')
    keep('agent-settings.json', where(b), text)
    keep('default-port', str(n), port + '\n')

    # Step 5: the systemd unit, then the commands that start it.
    b = linux_block(sections, '5. Start serve as a service')
    lines5 = [t for _, t in b['lines']]
    if not lines5 or not re.fullmatch(r"/usr/bin/sudo /usr/bin/tee /etc/systemd/system/chopmark\.service > /dev/null <<'EOF'", lines5[0]):
        fail(f'Step 5: the block no longer starts by writing /etc/systemd/system/chopmark.service with tee:\n{shown(b)}')
    if 'EOF' not in lines5:
        fail(f'Step 5: the unit in the block has no closing EOF line:\n{shown(b)}')
    eof = lines5.index('EOF')
    unit = lines5[1:eof]
    for needed in ['User=chopmark', 'ExecStart=/opt/chopmark/chopmark serve --dir /var/lib/chopmark/data', 'WantedBy=multi-user.target']:
        if needed not in unit:
            fail(f'Step 5: the unit no longer has the line {needed}:\n{shown(b)}')
    after = {'fence': b['fence'], 'lines': b['lines'][eof + 1:]}
    expect_lines('Step 5', after, [
        r'/usr/bin/sudo /bin/systemctl daemon-reload',
        r'/usr/bin/sudo /bin/systemctl enable --now chopmark',
        r'/bin/systemctl status chopmark',
    ])
    expect_placeholders('Step 5', text_of(b), set())
    keep('unit', where(b), text_of(b))
    n, m = expect_sentence(sections, '5. Start serve as a service', r'`(/bin/journalctl -u chopmark)` shows it to members of the groups ([^.]*)\.')
    keep('journal', str(n), m.group(1) + '\n')
    keep('journal-groups', str(n), ' '.join(spans(m.group(2))) + '\n')
    n, m = expect_sentence(sections, '5. Start serve as a service', r"The log's last line, `(Review page: http://localhost:\d+)`, says serve is ready\.")
    keep('ready', str(n), m.group(1) + '\n')

    # Step 6: closing the setup, and what the guide says sudo -k does.
    b = only_block(sections, '6. Close the setup')
    expect_lines('Step 6', b, [r'/usr/bin/sudo -k'])
    keep('close', where(b), text_of(b))
    n, _ = expect_sentence(sections, '6. Close the setup', r'`/usr/bin/sudo -k` ends it at once, whatever the length\.')
    keep('close-says', str(n), 'sudo -k ends what sudo remembers\n')

    # Step 8: the check as yourself, the line for Linux.
    b = only_block(sections, '8. Check that it worked')
    linux = [(n, t) for n, t in b['lines'] if '/var/lib/chopmark/data' in t]
    if len(linux) != 1 or not re.fullmatch(r'/bin/ls /var/lib/chopmark/data', linux[0][1]):
        fail(f'Step 8: the block no longer has one line /bin/ls /var/lib/chopmark/data:\n{shown(b)}')
    n, _ = expect_sentence(sections, '8. Check that it worked', r'The one for your system must say `Permission denied`\.')
    keep('check', str(linux[0][0]), linux[0][1] + '\n')
    keep('check-says', str(n), 'Permission denied\n')

    # Upgrades and init --replace: the commands marked "on Linux", and the words of step 2.
    heading = 'Upgrades and init --replace'
    section = find_section(sections, heading)
    items = {}
    for n, t in prose(section[2]):
        m = re.match(r'(\d)\. ', t)
        if m:
            items[m.group(1)] = (n, t)
    if sorted(items) != ['1', '2', '3']:
        fail(f'"{heading}" no longer has three numbered items 1, 2 and 3.')
    for number, name, pattern in [('1', 'upgrade-stop', r'/usr/bin/sudo /bin/systemctl stop chopmark'), ('3', 'upgrade-start', r'/usr/bin/sudo /bin/systemctl start chopmark')]:
        n, t = items[number]
        found = re.findall(r'`([^`]+)` on Linux', t)
        if len(found) != 1 or not re.fullmatch(pattern, found[0]):
            fail(f'"{heading}", item {number} (line {n}): its command for Linux is not {pattern}:\n    {t}')
        keep(name, str(n), found[0] + '\n')
    n, t = items['2']
    if not re.fullmatch(r"2\. Install the new release with step 2's commands, from the first through the `install` that puts the program in its folder\. "
                        r'They name every file by its full path, so they work from your home folder, where a new window starts\. '
                        r'Or run `init --replace` with the command of step 3, `--replace` added\.', t):
        fail(f'"{heading}", item 2 (line {n}) no longer reads as this script follows it:\n    {t}')
    keep('upgrade-words', str(n), t + '\n')
    n, m = expect_sentence(sections, heading, r'(After `init --replace`, give your agent the new token, as in step 4\. From then on Chopmark refuses the old one\.)')
    keep('upgrade-token', str(n), m.group(1) + '\n')

    os.makedirs(folder, exist_ok=True)
    for name, place, text in out:
        with open(os.path.join(folder, name), 'w', encoding='utf-8') as f:
            f.write(text)
        with open(os.path.join(folder, name + '.lines'), 'w', encoding='utf-8') as f:
            f.write(place + '\n')
    print(f'Taken from {guide}:')
    for name, place, text in out:
        print(f'\n-- {name}' + (f' (guide line {place})' if place else ''))
        for line in text.rstrip('\n').split('\n'):
            print(f'   | {line}')
    return 0


# ---- terminal -------------------------------------------------------------------------

# How long the program may print nothing while a question is awaited, and how long the
# whole run may take, in seconds.
QUIET_LIMIT = 60
TOTAL_LIMIT = 300

# Terminal codes: OSC strings (such as links), CSI sequences (such as colours), and other
# two-character escapes.
CODES = re.compile(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]')


def plain(data: bytes) -> str:
    return CODES.sub('', data.decode('utf-8', 'replace')).replace('\r', '')


def write_private(path: str, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)


def terminal(raw_path: str, plain_path: str, questions_path: str, command: list[str]) -> int:
    import fcntl
    import pty
    import select
    import signal
    import struct
    import termios
    import time

    questions = []
    with open(questions_path, encoding='utf-8') as f:
        for line in f:
            line = line.rstrip('\n')
            if line:
                pattern, name = line.split('\t')
                questions.append((re.compile(pattern), name))
    names = {name for _, name in questions}
    missing = sorted(n for n in names if n not in os.environ)
    if missing:
        print(f'terminal: no answer in the environment for {", ".join(missing)}', flush=True)
        return 2
    answers = [os.environ[name] for _, name in questions]

    pid, fd = pty.fork()
    if pid == 0:
        try:
            # A terminal window of 80 columns and 24 lines.
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
            env = {k: v for k, v in os.environ.items() if k not in names}
            os.execvpe(command[0], command, env)
        finally:
            os._exit(127)

    raw = bytearray()
    since = 0  # where the output after the last answer starts
    asked = 0
    seen_at = None
    started = last_output = time.monotonic()
    trouble = ''
    while True:
        ready, _, _ = select.select([fd], [], [], 0.2)
        now = time.monotonic()
        if ready:
            try:
                chunk = os.read(fd, 65536)
            except OSError as e:
                if e.errno != errno.EIO:
                    raise
                chunk = b''
            if not chunk:
                break
            raw += chunk
            last_output = now
            seen_at = None
            continue
        if now - started > TOTAL_LIMIT:
            trouble = f'the command did not end within {TOTAL_LIMIT} seconds'
            break
        if asked < len(questions):
            pattern = questions[asked][0]
            if pattern.search(plain(bytes(raw[since:]))):
                if seen_at is None:
                    seen_at = now
                    print(f'terminal: question {asked + 1} of {len(questions)} came (/{pattern.pattern}/); typing its answer and Enter', flush=True)
                elif now - seen_at >= 1.0:
                    os.write(fd, answers[asked].encode('utf-8') + b'\r')
                    asked += 1
                    since = len(raw)
                    seen_at = None
            elif now - last_output > QUIET_LIMIT:
                trouble = f'question {asked + 1} of {len(questions)} did not come: for {QUIET_LIMIT} seconds the program printed nothing, and what it printed last does not end as /{pattern.pattern}/ expects'
                break

    if trouble:
        # Hang up, as closing the window would; then make sure.
        try:
            os.close(fd)
        except OSError:
            pass
        for sig in (signal.SIGHUP, signal.SIGKILL):
            try:
                os.killpg(pid, sig)
            except OSError:
                pass
            time.sleep(2)
    else:
        os.close(fd)
    _, status = os.waitpid(pid, 0)
    write_private(raw_path, bytes(raw))
    write_private(plain_path, plain(bytes(raw)).encode('utf-8'))
    if trouble:
        print(f'terminal: {trouble}', flush=True)
        return 3
    if asked < len(questions):
        print(f'terminal: the command ended before question {asked + 1} of {len(questions)} came', flush=True)
        return 3
    code = os.waitstatus_to_exitcode(status)
    return code if code >= 0 else 128 - code


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[0] == 'blocks':
        try:
            return blocks(argv[1], argv[2])
        except Changed as e:
            print(f'The guide changed, or is not where this script expects it:\n{e}', file=sys.stderr)
            return 2
    if len(argv) >= 6 and argv[0] == 'terminal' and argv[4] == '--':
        return terminal(argv[1], argv[2], argv[3], argv[5:])
    print('usage: separate-user-guide.py blocks <guide> <folder>\n'
          '       separate-user-guide.py terminal <raw> <plain> <questions> -- <command> [<argument>...]', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
