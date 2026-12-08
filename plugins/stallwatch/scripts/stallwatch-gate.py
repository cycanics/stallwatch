#!/usr/bin/env python3
"""Read-only gate for stallwatch's checker subagent: read-only tools only.

It is run twice for each call of the checker, which may only have Read,
Grep, Glob and Bash in the first place: by the mod's own `tool.call` hook
(input on stdin, a nonzero exit refuses the call, and a gate that cannot run
refuses it too), and as the checker's own PreToolUse hook, registered with
`"onFailure": "block"`. It never approves anything: it either stays silent
(exit 0, no output) or refuses (exit 2, reason on stderr).

Bash is passed on only when the whole command is made of plain words, single
quotes and double quotes holding no expansion, joined by `|`, `||`, `&&`,
`;` or newlines, every command of it is on the read-only list, and its
arguments pass that command's own check. Anything the lexer does not fully
understand (backslashes, `$`, backticks, redirections other than
`2>/dev/null`, `2>&1` and `>/dev/null`, parentheses, braces, `#`, `&`,
unquoted glob and tilde characters `* ? [ ] ~`, control characters, an
unterminated quote) is refused, so text the lexer reads one way cannot be
read another way by bash: every word bash passes on is the word read here.

A call that may open what it names (Read, Grep, Glob, and every program
on the list but those that never open a file they are named, see
NEVER_OPENS) is refused on a path that is not a regular file or a
directory (a FIFO, a socket, a device), or that is under /proc/*/fd,
/proc/*/fdinfo, /dev/fd, /dev/stdin, /dev/stdout, /dev/stderr or /dev/tty:
opening those takes bytes out of the pipes the checker is looking at, or
unblocks their writers. A path counts wherever it sits in a word: the whole
word, the value of `--opt=value`, or the rest of a short-option word after
any of its letters (getopt reads `-iffifo` as `-i -f fifo`). Paths are
resolved as the kernel resolves them, symlinks before `..`, and found with
os.stat, never opened. Options that make a program open files named inside
another file (`wc --files0-from`) are refused: those names are not in the
command. Paths under /net (macOS's automounter) are refused for every
program.

Kept to Python 3.8 (macOS's command line tools ship 3.9).
"""
import json
import os
import re
import stat
import sys

REASON = ("stallwatch checker, diagnose-only: only read-only commands (ps, ls, stat, tail, head, wc, cat, grep, "
          "pgrep, lsof, find with plain predicates) joined by | ; && ||, no $, backslashes, "
          "backticks, redirections or unquoted * ? [ ~ (quote patterns), and the Read, Grep and Glob tools. "
          "Pipes, FIFOs, sockets, devices and /proc/<pid>/fd are never read: look at them with ls -l or stat")

# Redirections that write nowhere, recognised only as whole words.
SAFE_REDIRECTS = ("2>/dev/null", "1>/dev/null", ">/dev/null", "2>&1")
BOUNDARY = " \t\n;|&"
# Unquoted characters that change what bash does with the text: refused.
UNQUOTED_BAD = set("\\$`<>(){}#&")
# Unquoted, bash expands these against the file system or $HOME: the words
# it passes on would not be the words read here. Refused; quote them.
UNQUOTED_GLOB = set("*?[]~")
# Inside double quotes, these still expand or escape in bash.
DQUOTED_BAD = set("\\$`")


class Refused(Exception):
    pass


def lex(command):
    """Splits a command into simple commands, each a list of words with the
    quotes removed. Raises Refused for anything outside the subset."""
    segments = [[]]
    word = None  # None: between words
    i, n = 0, len(command)

    def end_word():
        nonlocal word
        if word is not None:
            segments[-1].append(word)
            word = None

    def new_segment():
        end_word()
        segments.append([])

    while i < n:
        ch = command[i]
        if ord(ch) < 32 and ch not in "\t\n" or ord(ch) == 127:
            raise Refused("control character")
        if ch in " \t":
            end_word()
            i += 1
            continue
        if ch in "\n;":
            new_segment()
            i += 1
            continue
        if ch == "|":
            if command.startswith("|&", i):
                raise Refused("|&")
            new_segment()
            i += 2 if command.startswith("||", i) else 1
            continue
        if word is None:
            hit = next((r for r in SAFE_REDIRECTS if command.startswith(r, i)
                        and (i + len(r) == n or command[i + len(r)] in BOUNDARY)), None)
            if hit:
                i += len(hit)
                continue
        if ch == "&":
            if command.startswith("&&", i):
                new_segment()
                i += 2
                continue
            raise Refused("background or redirection with &")
        if ch in UNQUOTED_BAD:
            raise Refused("unquoted " + ch)
        if ch in UNQUOTED_GLOB:
            raise Refused("unquoted glob or tilde " + ch)
        if ch == "'":
            close = command.find("'", i + 1)
            if close < 0:
                raise Refused("unterminated quote")
            word = (word or "") + command[i + 1:close]
            i = close + 1
            continue
        if ch == '"':
            close = command.find('"', i + 1)
            if close < 0:
                raise Refused("unterminated quote")
            inner = command[i + 1:close]
            if any(c in DQUOTED_BAD for c in inner):
                raise Refused("expansion inside double quotes")
            if any(ord(c) < 32 and c not in "\t\n" for c in inner):
                raise Refused("control character")
            word = (word or "") + inner
            i = close + 1
            continue
        word = (word or "") + ch
        i += 1
    end_word()
    for seg in segments:
        if not seg:
            raise Refused("empty command")
    return segments


def any_args(_args):
    return True


FIND_OK = {
    "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex",
    "-regextype", "-type", "-xtype", "-newer", "-anewer", "-cnewer", "-mtime", "-mmin",
    "-atime", "-amin", "-ctime", "-cmin", "-size", "-maxdepth", "-mindepth", "-user",
    "-group", "-uid", "-gid", "-perm", "-empty", "-readable", "-writable", "-executable",
    "-links", "-inum", "-samefile", "-print", "-print0", "-printf", "-ls", "-prune", "-quit",
    "-true", "-false", "-o", "-or", "-a", "-and", "-not", "-depth", "-mount", "-xdev",
    "-follow", "-daystart", "-noleaf", "-nouser", "-nogroup",
    "-L", "-H", "-P", "-E", "-x", "-d", "-s",
}
FIND_NEWER_XY = re.compile(r"^-newer[aBcmt][aBcmt]$")
FIND_NUMBER = re.compile(r"^-[0-9]+[a-zA-Z]?$")  # the value of -mmin -5, -size -10k


def find_args(args):
    # Every option word must be a predicate that only tests or prints to
    # stdout: no -exec, -execdir, -ok, -okdir, -delete, -fprint, -fprintf, -fls.
    for a in args:
        if a.startswith("-") and a not in FIND_OK and not FIND_NEWER_XY.match(a) and not FIND_NUMBER.match(a):
            return False
    return True


def date_args(args):
    # `date -s` / `date MMDDhhmm` set the clock: only formats and -u.
    return all(a in ("-u", "--utc", "-R", "-I") or a.startswith("+") for a in args)


def grep_args(args):
    # A recursive grep opens every FIFO and device it meets on some systems
    # (BSD grep reads them by default): no -r, -R, --recursive, -d recurse.
    for a in args:
        if a in ("--recursive", "--dereference-recursive", "recurse") or a.endswith("=recurse"):
            return False
        if a.startswith("-") and not a.startswith("--") and ("r" in a[1:] or "R" in a[1:]):
            return False
    return True


def wc_args(args):
    # `--files0-from=list` opens the files named in `list`, which this gate
    # never sees: refused, and so is any abbreviation of it (`--f`, `--fi`).
    return not any(a.startswith("--f") for a in args)


# Programs that cannot change anything whatever their arguments, plus those
# with an argument check. `sort` (-o, --output=, abbreviated --outp=,
# --compress-program=) and `uniq` (second file argument) are left out.
READ_ONLY = {
    "ps": any_args, "ls": any_args, "stat": any_args, "tail": any_args, "head": any_args,
    "wc": wc_args, "cat": any_args, "grep": grep_args, "egrep": grep_args, "fgrep": grep_args,
    "pgrep": any_args, "pstree": any_args, "readlink": any_args, "cut": any_args, "tr": any_args,
    "id": any_args, "uptime": any_args, "echo": any_args, "lsof": any_args, "pwd": any_args,
    "uname": any_args, "du": any_args, "df": any_args,
    "find": find_args, "date": date_args,
}

# The programs of the list that never open a file they are named, by any
# option: they look at names and metadata only (ls, stat, find with its
# plain predicates, lsof, readlink), or take no paths at all. They may be
# pointed at a pipe. Every other program, and any program added to the list
# later, is taken to open whatever its words name: cat, head, tail, wc,
# grep, cut, pgrep -F, du -X / --exclude-from / --files0-from, and df,
# which opens each operand. tests/test_gate.py runs every option of every
# program on the list against a FIFO with a blocked writer to keep this true.
NEVER_OPENS = {"ps", "ls", "stat", "find", "lsof", "readlink", "pstree", "id", "uptime", "echo", "pwd", "uname", "tr"}

# Paths that name another process's open files (or the reader's own, which
# differ between this gate and the shell that runs the command): reading
# one takes bytes out of a pipe the checker is looking at.
FD_PATH = re.compile(r"^/(proc/[^/]+/(task/[^/]+/)?(fd|fdinfo)|dev/(fd|stdin|stdout|stderr|tty))(/|$)")
# macOS's automounter: a stat there can mount a network share.
NET_PATH = re.compile(r"^/net(/|$)")


def candidates(word):
    """The paths a word may name: itself, what follows `=` in `--opt=value`,
    and, in a word of short options, the rest of the word after each of its
    letters: getopt hands the rest to the first letter that takes an
    argument, wherever it sits (`-f/dev/stdin`, `-iffifo`, `-lFfifo`)."""
    out = [word]
    if "=" in word:
        out.append(word.split("=", 1)[1])
    if word.startswith("-") and not word.startswith("--"):
        out.extend(word[k:] for k in range(2, len(word)))
    return [c for c in dict.fromkeys(out) if c]


def path_refused(word, cwd, opens):
    """Why a word that may be a path is refused, or None. Nothing is opened:
    the type comes from os.stat, which follows links without reading."""
    for c in candidates(word):
        # Not normalised before it is looked up: `link/..` is the parent of
        # where link points, which os.stat and realpath follow as the kernel
        # does, and normpath would fold away.
        full = c if os.path.isabs(c) else os.path.join(cwd, c)
        names = [os.path.normpath(full)]
        if NET_PATH.match(names[0]):
            return "a path under /net"
        try:
            names.append(os.path.realpath(full))
        except (OSError, ValueError):
            pass
        if any(NET_PATH.match(n) for n in names):
            return "a path under /net"
        if not opens:
            continue
        if any(FD_PATH.match(n) for n in names):
            return "a path that names a process's open files"
        try:
            st = os.stat(full)
        except (OSError, ValueError):
            continue  # nothing there: nothing to read
        if not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)):
            return "not a regular file or directory (a pipe, socket or device)"
    return None


def bash_refusal(command, cwd=None):
    """Why a command is refused, or None when it is passed on."""
    cwd = cwd or os.getcwd()
    try:
        segments = lex(str(command))
    except Refused as r:
        return str(r)
    for words in segments:
        check = READ_ONLY.get(words[0])
        if check is None:
            return "%s is not on the read-only list" % words[0]
        if not check(words[1:]):
            return "%s with these arguments" % words[0]
        opens = words[0] not in NEVER_OPENS
        for w in words[1:]:
            why = path_refused(w, cwd, opens)
            if why:
                return "%s: %s" % (w, why)
    return None


def bash_allowed(command, cwd=None):
    return bash_refusal(command, cwd) is None


# The path arguments of the reading tools.
TOOL_PATHS = {"Read": ("file_path",), "Grep": ("path",), "Glob": ("path",)}


def refusal(tool, tool_input, cwd=None):
    """Why a call is refused, or None when it is passed on."""
    if not isinstance(tool_input, dict):
        return "malformed input"
    cwd = cwd or os.getcwd()
    if tool in TOOL_PATHS:
        for key in TOOL_PATHS[tool]:
            v = tool_input.get(key)
            if v is None:
                continue
            if not isinstance(v, str):
                return "malformed " + key
            why = path_refused(v, cwd, True) if v else None
            if why:
                return "%s: %s" % (v, why)
        return None
    if tool == "StructuredOutput":
        return None
    if tool == "Bash":
        if tool_input.get("run_in_background"):
            return "background commands"
        if tool_input.get("dangerouslyDisableSandbox"):
            return "dangerouslyDisableSandbox"
        command = tool_input.get("command", "")
        if not isinstance(command, str):
            return "malformed command"
        return bash_refusal(command, cwd)
    return "%s is not one of its tools" % (tool or "a nameless tool")


def allowed(tool, tool_input, cwd=None):
    return refusal(tool, tool_input, cwd) is None


def main():
    try:
        data = json.load(sys.stdin)
        if not isinstance(data, dict):
            why = "malformed hook input"
        else:
            cwd = data.get("cwd")
            cwd = cwd if isinstance(cwd, str) and os.path.isabs(cwd) else None
            why = refusal(str(data.get("tool_name", "")), data.get("tool_input") or {}, cwd)
    except Exception:
        why = "malformed hook input"
    if why is None:
        return 0  # silent: the call goes on to the next check
    sys.stderr.write("refused (%s). %s\n" % (why, REASON))
    return 2  # blocks the call whatever any allow rule says


if __name__ == "__main__":
    try:
        code = main()
    except BaseException:
        code = 2
    sys.exit(code)
