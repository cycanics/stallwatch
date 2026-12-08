import importlib.machinery
import importlib.util
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "..", "scripts", "stallwatch-gate.py")
spec = importlib.util.spec_from_loader("gate", importlib.machinery.SourceFileLoader("gate", PATH))
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

BASH = shutil.which("bash")


def run_gate(stdin_bytes, python=sys.executable):
    return subprocess.run([python, PATH], input=stdin_bytes, capture_output=True, timeout=20)


class Tools(unittest.TestCase):
    def test_reading_tools_are_passed_on(self):
        for tool in ("Read", "Grep", "Glob", "StructuredOutput"):
            self.assertTrue(gate.allowed(tool, {}), tool)

    def test_other_tools_are_refused(self):
        for tool in ("Edit", "Write", "NotebookEdit", "TaskStop", "Agent", "Task", "WebFetch",
                     "WebSearch", "Monitor", "mcp__x__y", "bash", "", "Read "):
            self.assertFalse(gate.allowed(tool, {}), tool)

    def test_background_bash_is_refused(self):
        self.assertFalse(gate.allowed("Bash", {"command": "ps", "run_in_background": True}))
        self.assertTrue(gate.allowed("Bash", {"command": "ps"}))

    def test_sandbox_off_is_refused(self):
        self.assertFalse(gate.allowed("Bash", {"command": "ps", "dangerouslyDisableSandbox": True}))
        self.assertTrue(gate.allowed("Bash", {"command": "ps", "dangerouslyDisableSandbox": False}))

    def test_odd_inputs_are_refused(self):
        self.assertFalse(gate.allowed("Bash", "ps"))
        self.assertFalse(gate.allowed("Bash", {"command": ["ps"]}))
        self.assertFalse(gate.allowed("Bash", {}))


class ReadOnlyCommands(unittest.TestCase):
    def test_allowed(self):
        for cmd in (
            "ps -eo pid,etimes,cmd",
            'ps -eo pid,cmd | grep -E "worker|sleep" | grep -v grep; echo ---; ls -la /tmp 2>/dev/null | tail -3',
            "cat /proc/123/io",
            "tail -n 5 /tmp/x.output && wc -l /tmp/x.output",
            "find /tmp -name '*.output' -newer /tmp/a",
            "find /tmp -maxdepth 2 -type f -mmin -5 -print",
            "find . -newermt '2026-01-01' -o -name x",
            "stat -c %Y /tmp/x",
            "stat -f '%N %z' /tmp/x",
            "pgrep -a python 2>&1",
            "lsof -nP -p 123",
            "grep 'a;b' /tmp/x",
            'grep -E "worker|sleep" /tmp/x',
            "grep -E 'foo$' /tmp/x",
            "grep -c x /tmp/x || echo none",
            "date",
            "date -u +%s",
            "ls >/dev/null",
            "ps\nls -la",
            "ls '*.output'",
            "grep -E '[a-z]+' /tmp/x",
            "ls -l /proc/1/fd",
            "stat -L -c '%n %F' /proc/1/fd/0",
            "readlink /proc/1/fd/1",
            "find /proc/1/fd -type l",
        ):
            self.assertTrue(gate.bash_allowed(cmd), cmd)

    def test_quoted_operators_are_data(self):
        self.assertTrue(gate.bash_allowed("grep 'a;b|c && d > e' /tmp/x"))
        self.assertTrue(gate.bash_allowed('grep "a;b|c && d > e" /tmp/x'))
        self.assertTrue(gate.bash_allowed("grep '$(rm x)' /tmp/x"))  # single quotes: data in bash too


class Globs(unittest.TestCase):
    """Unquoted glob and tilde characters: bash would pass on other words
    than the gate read (review finding S1)."""

    def test_unquoted_glob_and_tilde_are_refused(self):
        for cmd in ("ls *.output", "cat ~/x", "ls ~", "find . -name x -o [-]delete", "find . -maxdepth 0 [-]exec sh run.sh ';'",
                    "find . -name x -o -delet?", "cat a?", "ls [ab]", "ls a]", "find . -name x -o -dele*"):
            self.assertFalse(gate.bash_allowed(cmd), cmd)

    def test_quoted_glob_and_tilde_are_data(self):
        for cmd in ("ls '*.output'", 'find . -name "[-]delete"', "echo '~'", "grep 'a?' x"):
            self.assertTrue(gate.bash_allowed(cmd), cmd)

    def test_the_review_reproductions_do_nothing(self):
        # the reviewer's two commands, in a directory holding files named -delete and -exec
        d = tempfile.mkdtemp(prefix="gate-s1-")
        try:
            for name in ("-delete", "-exec", "x", "run.sh"):
                with open(os.path.join(d, name), "w") as f:
                    f.write("touch PWNED\n")
            for cmd in ("find . -name x -o [-]delete", "find . -maxdepth 0 [-]exec sh run.sh \";\""):
                self.assertFalse(gate.bash_allowed(cmd, d), cmd)
        finally:
            shutil.rmtree(d, ignore_errors=True)


class Paths(unittest.TestCase):
    """Reads that would take bytes out of a watched pipe (review finding S2)."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="gate-s2-")
        cls.fifo = os.path.join(cls.dir, "fifo")
        os.mkfifo(cls.fifo)
        cls.file = os.path.join(cls.dir, "file")
        with open(cls.file, "w") as f:
            f.write("x\n")
        cls.link = os.path.join(cls.dir, "link")
        os.symlink(cls.fifo, cls.link)
        cls.fdlink = os.path.join(cls.dir, "fdlink")
        os.symlink("/dev/stdin", cls.fdlink)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_reading_a_pipe_or_an_fd_path_is_refused(self):
        pid = os.getpid()
        for cmd in ("cat %s" % self.fifo, "head -c 1 %s" % self.fifo, "tail -n 1 %s" % self.link, "wc -c fifo",
                    "cat %s" % self.fdlink, "grep x %s" % self.fifo, "cut -f1 fifo", "grep -f fifo file",
                    "grep --file=%s x" % self.fifo, "wc --files0-from=fifo", "pgrep -F fifo",
                    "cat /proc/%d/fd/0" % pid, "cat /proc/self/fd/0", "tail /proc/%d/task/%d/fd/0" % (pid, pid),
                    "cat /proc/%d/fdinfo/0" % pid, "cat /dev/fd/0", "head /dev/stdin", "cat /dev/tty",
                    "cat /dev/stdout", "cat /dev/zero", "head -c 1 /dev/urandom", "cat /dev/null",
                    "ls; cat fifo", "ps | grep x fifo"):
            self.assertFalse(gate.bash_allowed(cmd, self.dir), cmd)

    def test_looking_at_a_pipe_is_allowed(self):
        pid = os.getpid()
        for cmd in ("ls -l fifo", "stat %s" % self.fifo, "stat -L /proc/%d/fd/0" % pid, "ls -la /proc/%d/fd" % pid,
                    "readlink /proc/%d/fd/1" % pid, "find . -type p", "lsof %s" % self.fifo, "du -s .",
                    "cat file", "head -n 1 %s" % self.file, "grep x file", "wc -l file missing-file"):
            self.assertTrue(gate.bash_allowed(cmd, self.dir), cmd)

    def test_recursive_grep_is_refused(self):
        for cmd in ("grep -r x .", "grep -R x .", "grep -rn x .", "grep -nr x .", "grep --recursive x .",
                    "grep -d recurse x .", "grep --directories=recurse x .", "egrep -r x ."):
            self.assertFalse(gate.bash_allowed(cmd, self.dir), cmd)

    def test_net_is_refused(self):
        for cmd in ("ls /net/host/share", "stat /net", "find /net -name x", "cat /net/h/f"):
            self.assertFalse(gate.bash_allowed(cmd, self.dir), cmd)

    def test_reading_tools_get_the_same_check(self):
        pid = os.getpid()
        for tool, inp in (("Read", {"file_path": self.fifo}), ("Read", {"file_path": "/proc/%d/fd/0" % pid}),
                          ("Read", {"file_path": "/dev/stdin"}), ("Read", {"file_path": self.link}),
                          ("Grep", {"pattern": "x", "path": self.fifo}), ("Grep", {"pattern": "x", "path": "/dev/fd/0"}),
                          ("Glob", {"pattern": "*", "path": "/proc/self/fd"}), ("Read", {"file_path": "/net/h/f"}),
                          ("Read", {"file_path": 5}), ("Read", {"file_path": "fifo"})):
            self.assertFalse(gate.allowed(tool, inp, self.dir), (tool, inp))
        for tool, inp in (("Read", {"file_path": self.file}), ("Grep", {"pattern": "x", "path": self.dir}),
                          ("Grep", {"pattern": "x"}), ("Glob", {"pattern": "**/*.output"}), ("Read", {"file_path": "file"})):
            self.assertTrue(gate.allowed(tool, inp, self.dir), (tool, inp))

    def test_the_hook_resolves_relative_paths_in_its_cwd(self):
        r = run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": "cat fifo"}, "cwd": self.dir}).encode())
        self.assertEqual(r.returncode, 2)
        self.assertIn(b"not a regular file", r.stderr)
        r = run_gate(json.dumps({"tool_name": "Read", "tool_input": {"file_path": self.fifo}, "cwd": self.dir}).encode())
        self.assertEqual(r.returncode, 2)
        r = run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": "cat file"}, "cwd": self.dir}).encode())
        self.assertEqual(r.returncode, 0)


class PipeReadsOfTheReAudit(unittest.TestCase):
    """Reads of a pipe the re-audit (and the work on it) got through the gate:
    an option argument after a later letter of a short-option word, programs
    taken for metadata-only that open what they are given (du's list options,
    df's operands), `link/..` folded away before link was followed, and a
    list of files to open kept inside another file."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="gate-reaudit-")
        os.mkfifo(os.path.join(cls.dir, "fifo"))
        os.mkdir(os.path.join(cls.dir, "sub"))
        os.mkdir(os.path.join(cls.dir, "work"))
        os.symlink(os.path.join(cls.dir, "sub"), os.path.join(cls.dir, "work", "link"))
        with open(os.path.join(cls.dir, "file"), "w") as f:
            f.write("x\n")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_the_six_are_refused(self):
        for cmd in ("grep -iffifo x", "grep -nf./fifo x", "pgrep -lFfifo", "du --files0-from=fifo", "du -X fifo .",
                    "du --exclude-from=fifo ."):
            self.assertFalse(gate.bash_allowed(cmd, self.dir), cmd)

    def test_the_hook_refuses_them_too(self):
        for cmd in ("grep -iffifo x", "du -X fifo ."):
            r = run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": cmd}, "cwd": self.dir}).encode())
            self.assertEqual(r.returncode, 2, cmd)

    def test_the_same_class_is_refused(self):
        for cmd in ("df fifo", "df -h ./fifo", "du -Xfifo .", "du --exclude-f=fifo .", "du --files0-from fifo",
                    "grep -cinFffifo x", "grep -if%s/fifo x" % self.dir, "pgrep -F./fifo", "egrep -vf'fifo' x",
                    "cat work/link/../fifo", "head %s/work/link/../fifo" % self.dir, "grep -f work/link/../fifo x",
                    "wc --files0-from=file", "wc --files0=file", "wc --f=file", "wc --files0-from file",
                    "date -f fifo", "date --file=fifo"):
            self.assertFalse(gate.bash_allowed(cmd, self.dir), cmd)

    def test_metadata_of_a_pipe_and_plain_files_still_pass(self):
        for cmd in ("ls -l fifo", "stat fifo", "ls -lFfifo", "find . -type p", "lsof fifo", "du -s .", "du -X file .",
                    "df -h .", "df", "grep -iffile x", "grep -nf./file x", "wc -l file", "cat work/link/../file",
                    "pgrep -lf sleep", "ps -o pid,args"):
            self.assertTrue(gate.bash_allowed(cmd, self.dir), cmd)

    def test_every_letter_of_a_short_option_word_is_followed(self):
        # for every program that may open what it names, a pipe after any
        # letter of an option word is refused, whatever the letters
        letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        opening = [p for p in gate.READ_ONLY if p not in gate.NEVER_OPENS]
        self.assertGreaterEqual(len(opening), 10)
        for prog in opening:
            for a in letters:
                for rest in ("fifo", a + "fifo", "in" + a + "./fifo", a + "F" + self.dir + "/fifo"):
                    cmd = "%s -%s%s" % (prog, a, rest)
                    self.assertFalse(gate.bash_allowed(cmd, self.dir), cmd)


def help_options(prog):
    """The long options a program's --help names (GNU tools; none on BSD)."""
    try:
        r = subprocess.run([prog, "--help"], stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return []
    text = (r.stdout + r.stderr).decode("utf-8", "replace")
    return sorted(set(re.findall(r"(--[a-z0-9][a-z0-9-]*)", text)) - {"--help", "--version"})


class NeverOpensAPipe(unittest.TestCase):
    """The gate's promise, run for real on this host's programs: for every
    program on the list, its bare operand, every letter and digit as an
    option (`-L fifo` and `-Lfifo`) and every long option its --help names
    (`--opt=fifo`, `--opt fifo`), each with a FIFO whose writer is blocked
    in open(). Whatever the gate passes is run, and the writer must still be
    blocked afterwards: nothing the gate lets through opened the pipe. On
    macOS (CI) the same runs against the BSD tools."""

    def one(self, cmd):
        d = tempfile.mkdtemp(prefix="gate-nopen-")
        fifo = os.path.join(d, "fifo")
        os.mkfifo(fifo)
        opened = []

        def writer():
            fd = os.open(fifo, os.O_WRONLY)  # blocks until something opens the pipe to read
            opened.append(True)
            os.close(fd)

        t = threading.Thread(target=writer, daemon=True)
        t.start()
        try:
            if not gate.bash_allowed(cmd, d):
                return None
            try:
                subprocess.run(gate.lex(cmd)[0], cwd=d, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass
            t.join(0.3)
            return bool(opened)
        finally:
            if not opened:
                rfd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)  # lets the writer go
                t.join(5)
                os.close(rfd)
            shutil.rmtree(d, ignore_errors=True)

    def test_nothing_passed_opens_the_pipe(self):
        letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        cmds = []
        for prog in sorted(gate.READ_ONLY):
            if not shutil.which(prog):
                continue
            cmds.append("%s fifo" % prog)
            for a in letters:
                cmds += ["%s -%s fifo" % (prog, a), "%s -%sfifo" % (prog, a)]
            for o in help_options(prog):
                cmds += ["%s %s=fifo" % (prog, o), "%s %s fifo" % (prog, o)]
        with ThreadPoolExecutor(16) as ex:
            results = list(ex.map(self.one, cmds))
        opened = [c for c, r in zip(cmds, results) if r]
        ran = sum(r is not None for r in results)
        self.assertEqual(opened, [], "the gate passed commands that opened a pipe")
        self.assertGreater(ran, 500)  # the programs that only look at names did run with the pipe


class AuditBypasses(unittest.TestCase):
    """The six commands the publication audit ran to completion through the old gate."""

    def test_the_six_are_refused(self):
        for cmd in (
            'echo \\"; touch X; echo \\"',
            "echo \\'; touch X; echo \\'",
            "echo \\'$(touch X)\\'",
            "echo $'\\''; touch X; echo $'\\''",
            "sort -uo X /etc/hostname",
            "sort --outp=X /etc/hostname",
        ):
            self.assertFalse(gate.bash_allowed(cmd), cmd)

    def test_the_audits_other_writers_are_refused(self):
        for cmd in (
            "sort --compress-program=sh /etc/hostname",
            "sort /etc/hostname",
            "date -s 2020-01-01",
            "date 010100002020",
            "find /tmp -okdir rm {} ;",
            "find /tmp -okdir rm",
            "find /tmp -ok rm",
        ):
            self.assertFalse(gate.bash_allowed(cmd), cmd)


class Adversarial(unittest.TestCase):
    def test_changing_commands_are_refused(self):
        for cmd in (
            "kill 4",
            "kill -9 $(pgrep python)",
            "rm -rf /tmp/x",
            "echo hi > /tmp/f",
            "echo hi >/tmp/f",
            "echo hi 1>/tmp/f",
            "echo hi >| /tmp/f",
            "echo hi &>/tmp/f",
            "echo hi >&/tmp/f",
            "echo hi 2>/tmp/f",
            "echo hi 2>/dev/nullx",
            "cat /etc/passwd >> /tmp/f",
            "cat < /etc/passwd",
            "cat <<< x",
            "cat <<EOF\nx\nEOF",
            "find /tmp -name x -exec rm {} +",
            "find /tmp -execdir rm {} +",
            "find /tmp -delete",
            "find /tmp -fprint /tmp/out",
            "find /tmp -fprintf /tmp/out x",
            "find /tmp -fls /tmp/out",
            "find /tmp -name -delete",
            "find /tmp -mmin -5 -delete",
            "echo a#b",
            'echo "$(rm -rf /x)"',
            'echo "${x}"',
            'echo "`id`"',
            'echo "\\$(id)"',
            "echo `id`",
            "echo $(id)",
            "echo $HOME",
            "echo ${HOME}",
            "echo $((1+1))",
            "echo $\"x\"",
            "sleep 5 &",
            "ps & rm x",
            "ps |& tee /tmp/x",
            "ps | tee /tmp/x",
            "ps | xargs rm",
            "sed -i s/a/b/ /tmp/x",
            "awk 'BEGIN{system(\"rm x\")}'",
            "sort -o /tmp/out /tmp/in",
            "uniq /tmp/in /tmp/out",
            "python3 -c 'print(1)'",
            "curl http://x",
            "/bin/rm x",
            "./ls",
            "X=1 ls",
            "env rm x",
            "command rm x",
            "exec rm x",
            "eval rm x",
            "nice rm x",
            "timeout 1 rm x",
            "( rm x )",
            "(rm x)",
            "{ rm x; }",
            "ls; { rm x; }",
            "! rm x",
            "ls <(rm x)",
            "cat >(rm x)",
            "ls # comment\nrm x",
            "ls #'\nrm x\n'",
            "ls\\\nrm x",
            "l\\s",
            "ls 'unterminated",
            'ls "unterminated',
            "ls ;; rm x",
            "ls ;",
            ";",
            "",
            "   ",
            "ls &&",
            "ls || ",
            "ls\x00rm",
            "ls\rrm x",
            "ls\x1b[2Jrm",
            "if true; then rm x; fi",
            "for f in x; do rm $f; done",
            "while true; do :; done",
            "function f { rm x; }; f",
            "f() { rm x; }",
            "ls ;rm x",
            "cat /etc/hostname | sh",
            "echo rm x | bash",
            "tr a b </tmp/x >/tmp/y",
            "cut -f1 x>y",
            "date --set=now",
            "date -s now",
            "date 0101",
            "ss -K dst 1.2.3.4",
            "file -C -m /tmp/x",
            "tee /tmp/x",
            "dd of=/tmp/x",
            "touch X",
            "mkfifo x",
            "ln -s a b",
            "cp a b",
            "mv a b",
            "chmod 777 x",
            "git checkout .",
        ):
            self.assertFalse(gate.bash_allowed(cmd), repr(cmd))


FIND = shutil.which("find")

# The work directory of each differential run: names a glob could turn into
# find predicates, a script, a subdirectory.
WORK_FILES = ("-delete", "-exec", "-name", "-o", "x", "a", "b", "run.sh", "sub/y")


@unittest.skipUnless(BASH and FIND, "needs bash and find")
class AgreesWithBash(unittest.TestCase):
    """For every command the gate lets through, bash runs exactly the
    programs and arguments the gate read, and nothing else. Each allowed
    name but find is a stub that records its argv; find records its argv
    and then runs the real find. Every run starts in a fresh copy of a work
    directory holding files named like find's predicates (-delete, -exec),
    and that directory must be unchanged afterwards: no file appeared, none
    went away, none changed."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="gate-")
        cls.bin = os.path.join(cls.dir, "bin")
        os.mkdir(cls.bin)
        cls.log = os.path.join(cls.dir, "log")
        # one write per record: the stages of a pipeline run at once
        record = ("r=NAME; us=$(printf '\\037'); for a in \"$@\"; do r=\"$r$us$a\"; done; "
                  "printf '%s\\036' \"$r\" >> \"$STUB_LOG\"\n")
        for name in list(gate.READ_ONLY) + ["touch", "rm", "sh", "bash", "kill", "sort", "tee", "X"]:
            body = "#!/bin/sh\n" + record.replace("NAME", name)
            if name == "find":
                body += 'exec %s "$@"\n' % FIND
            p = os.path.join(cls.bin, name)
            with open(p, "w") as f:
                f.write(body)
            os.chmod(p, 0o755)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def fresh_work(self):
        work = tempfile.mkdtemp(prefix="work-", dir=self.dir)
        for name in WORK_FILES:
            p = os.path.join(work, name)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w") as f:
                f.write("touch PWNED\n")
        return work

    @staticmethod
    def tree(work):
        out = {}
        for root, dirs, files in os.walk(work):
            for n in dirs + files:
                p = os.path.join(root, n)
                st = os.lstat(p)
                out[os.path.relpath(p, work)] = (st.st_mode, st.st_size, st.st_mtime_ns)
        return out

    def run_bash(self, cmd, work):
        if os.path.exists(self.log):
            os.remove(self.log)
        env = {"PATH": self.bin + ":/usr/bin:/bin", "STUB_LOG": self.log, "HOME": work}
        # builtins off, so echo and pwd are the stubs too; `eval` re-reads the text as the Bash tool does
        script = "enable -n echo pwd 2>/dev/null; PATH=" + self.bin + "; eval \"$1\""
        subprocess.run([BASH, "--norc", "--noprofile", "-c", script, "_", cmd], cwd=work, env=env,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        calls = []
        if os.path.exists(self.log):
            with open(self.log, encoding="utf-8", errors="surrogateescape") as f:
                for rec in f.read().split("\x1e"):
                    if rec:
                        calls.append(rec.split("\x1f"))
        return calls

    def check(self, cmd):
        work = self.fresh_work()
        try:
            if not gate.bash_allowed(cmd, work):
                return False
            expected = [w for w in gate.lex(cmd)]
            before = self.tree(work)
            calls = self.run_bash(cmd, work)
            self.assertEqual(self.tree(work), before, "the work directory changed for %r" % cmd)
            for c in calls:
                self.assertIn(c[0], gate.READ_ONLY, "ran %r for %r" % (c, cmd))
            # with || and &&, a failing stub can skip later commands: bash runs a prefix-ordered subset;
            # every argument is compared, glob characters included
            self.assertTrue(all(c in expected for c in calls), "bash ran %r, gate read %r, for %r" % (calls, expected, cmd))
            return True
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_known_commands(self):
        for cmd in ("ls -la /tmp", "ps | grep 'a b' | wc -l", 'grep "x y" z; cat a', "find . -name '*.x'",
                    "echo a'b'\"c\"d", "ls 2>/dev/null; ps 2>&1", "echo '#' x", "ps\nls", "find . -name x -o -print",
                    "find . -name '[-]delete'", "find . -maxdepth 0 -name x"):
            self.assertTrue(self.check(cmd), cmd)

    def test_the_review_reproductions_are_refused(self):
        for cmd in ("find . -name x -o [-]delete", "find . -maxdepth 0 [-]exec sh run.sh \";\""):
            self.assertFalse(self.check(cmd), cmd)

    def test_random_commands(self):
        rnd = random.Random(20261128)
        atoms = ["ls", "cat", "echo", "touch", "rm", "X", "find", ".", "-delete", "-exec", "-name", "-o", "-print",
                 "-maxdepth", "0", "sh", "run.sh", "x", " ", " ", " ", "  ",
                 ";", "|", "||", "&&", "&", "\n", "'", '"', "\\", "$", "$'", "`", "(", ")", "{", "}", "#",
                 ">", "<", "2>/dev/null", "2>&1", ">/dev/null", "=", "*", "?", "[", "]", "[-]", "'*'", "\"?\"", "'[-]delete'", "a", "b", "$(", "!",
                 "~", "\t", "\r"]
        allowed = 0
        finds = 0
        quoted_globs = 0
        for _ in range(8000):
            cmd = "".join(rnd.choice(atoms) for _ in range(rnd.randint(1, 9)))
            if self.check(cmd):
                allowed += 1
                finds += "find" in cmd
                quoted_globs += any(c in cmd for c in "*?[")
        # and commands shaped like real ones: a program and its words, some joined
        progs = ["ls", "cat", "echo", "find", "find .", "grep x", "wc", "rm", "touch"]
        words = ["-name", "-o", "-delete", "-exec", "-print", "-maxdepth", "0", "x", "a", ".", "sh", "run.sh", "';'",
                 "*", "?", "[-]delete", "[-]exec", "-delet?", "'*'", "'?'", "'[-]delete'", '"[-]exec"', "'a b'", "~", "'~'"]
        for _ in range(3000):
            cmd = " ".join([rnd.choice(progs)] + [rnd.choice(words) for _ in range(rnd.randint(0, 5))])
            if rnd.random() < 0.2:
                cmd += rnd.choice([" | wc -l", "; ls", " && echo y", " || echo n"])
            if self.check(cmd):
                allowed += 1
                finds += "find" in cmd
                quoted_globs += any(c in cmd for c in "*?[")
        self.assertGreater(allowed, 300)  # the generator does reach the allowed side
        self.assertGreater(finds, 100)  # and runs the real find
        self.assertGreater(quoted_globs, 100)  # and passes quoted glob characters on, compared word for word


class Process(unittest.TestCase):
    """The script as Claude Code runs it: silent and 0 to pass on, 2 to refuse."""

    def test_passes_on_silently(self):
        r = run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": "ps -e"}}).encode())
        self.assertEqual((r.returncode, r.stdout), (0, b""))

    def test_refuses_with_2(self):
        r = run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": "rm -rf /"}}).encode())
        self.assertEqual(r.returncode, 2)
        self.assertIn(b"diagnose-only", r.stderr)

    def test_garbage_is_refused(self):
        for raw in (b"", b"not json", b"[]", b"null", b'{"tool_name": 5}', b"\xff\xfe", b'{"tool_name":"Bash","tool_input":{"command":5}}'):
            self.assertEqual(run_gate(raw).returncode, 2, raw)

    def test_old_python_syntax(self):
        # macOS's command line tools ship 3.9; the script must at least compile for 3.8
        import ast
        with open(PATH) as f:
            ast.parse(f.read(), feature_version=(3, 8))


if __name__ == "__main__":
    unittest.main()
