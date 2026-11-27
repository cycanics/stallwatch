#!/usr/bin/env python3
"""PreToolUse gate for stallwatch's diagnosing fork: read-only tools only.

This is the second of two layers. The first is Claude Code's own permission
system: the fork runs in `dontAsk` mode with only Read, Grep, Glob and Bash
present and a short allow list, so anything not approved there is denied
whatever this gate says. This gate never approves anything: it either stays
silent (exit 0, no output: the permission layer decides) or refuses (exit 2,
reason on stderr). It is registered with `"onFailure": "block"`, so a gate
that cannot start (no python3) or crashes blocks the call too.

Bash is passed on only when the whole command is made of plain words, single
quotes and double quotes holding no expansion, joined by `|`, `||`, `&&`,
`;` or newlines, every command of it is on the read-only list, and its
arguments pass that command's own check. Anything the lexer does not fully
understand (backslashes, `$`, backticks, redirections other than
`2>/dev/null`, `2>&1` and `>/dev/null`, parentheses, braces, `#`, `&`,
control characters, an unterminated quote) is refused, so text the lexer
reads one way cannot be read another way by bash.

Kept to Python 3.8 (macOS's command line tools ship 3.9).
"""
import json
import re
import sys

PASS_TOOLS = {"Read", "Grep", "Glob", "StructuredOutput"}

REASON = ("diagnose-only fork: only read-only commands (ps, ls, stat, tail, head, wc, cat, grep, "
          "pgrep, lsof, find with plain predicates) joined by | ; && ||, no $, backslashes, "
          "backticks or redirections, and the Read, Grep and Glob tools")

# Redirections that write nowhere, recognised only as whole words.
SAFE_REDIRECTS = ("2>/dev/null", "1>/dev/null", ">/dev/null", "2>&1")
BOUNDARY = " \t\n;|&"
# Unquoted characters that change what bash does with the text: refused.
UNQUOTED_BAD = set("\\$`<>(){}#&")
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


# Programs that cannot change anything whatever their arguments, plus two
# with an argument check. `sort` (-o, --output=, abbreviated --outp=,
# --compress-program=) and `uniq` (second file argument) are left out.
READ_ONLY = {
    "ps": any_args, "ls": any_args, "stat": any_args, "tail": any_args, "head": any_args,
    "wc": any_args, "cat": any_args, "grep": any_args, "egrep": any_args, "fgrep": any_args,
    "pgrep": any_args, "pstree": any_args, "readlink": any_args, "cut": any_args, "tr": any_args,
    "id": any_args, "uptime": any_args, "echo": any_args, "lsof": any_args, "pwd": any_args,
    "uname": any_args, "du": any_args, "df": any_args,
    "find": find_args, "date": date_args,
}


def bash_allowed(command):
    try:
        segments = lex(str(command))
    except Refused:
        return False
    for words in segments:
        check = READ_ONLY.get(words[0])
        if check is None or not check(words[1:]):
            return False
    return True


def allowed(tool, tool_input):
    if tool in PASS_TOOLS:
        return True
    if tool == "Bash":
        if not isinstance(tool_input, dict):
            return False
        if tool_input.get("run_in_background"):
            return False
        return bash_allowed(tool_input.get("command", ""))
    return False


def main():
    try:
        data = json.load(sys.stdin)
        ok = isinstance(data, dict) and allowed(str(data.get("tool_name", "")), data.get("tool_input") or {})
    except Exception:
        ok = False
    if ok:
        return 0  # silent: Claude Code's permission rules decide
    sys.stderr.write(REASON + "\n")
    return 2  # blocks the call whatever any allow rule says


if __name__ == "__main__":
    try:
        code = main()
    except BaseException:
        code = 2
    sys.exit(code)
