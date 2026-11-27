import importlib.machinery
import importlib.util
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest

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
            "ls *.output",
            "cat ~/x",
        ):
            self.assertTrue(gate.bash_allowed(cmd), cmd)

    def test_quoted_operators_are_data(self):
        self.assertTrue(gate.bash_allowed("grep 'a;b|c && d > e' /tmp/x"))
        self.assertTrue(gate.bash_allowed('grep "a;b|c && d > e" /tmp/x'))
        self.assertTrue(gate.bash_allowed("grep '$(rm x)' /tmp/x"))  # single quotes: data in bash too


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


@unittest.skipUnless(BASH, "needs bash")
class AgreesWithBash(unittest.TestCase):
    """For every command the gate lets through, bash runs exactly the
    programs and arguments the gate read, and nothing else: each allowed
    name is a stub that records its argv, and the directory must hold no
    other new file afterwards."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="gate-")
        cls.bin = os.path.join(cls.dir, "bin")
        cls.work = os.path.join(cls.dir, "work")
        os.mkdir(cls.bin)
        os.mkdir(cls.work)
        cls.log = os.path.join(cls.dir, "log")
        stub = "#!/bin/sh\n{ printf '%s' \"$(basename \"$0\")\"; for a in \"$@\"; do printf '\\037%s' \"$a\"; done; printf '\\036'; } >> \"$STUB_LOG\"\n"
        for name in list(gate.READ_ONLY) + ["touch", "rm", "sh", "bash", "kill", "sort", "tee", "X"]:
            p = os.path.join(cls.bin, name)
            with open(p, "w") as f:
                f.write(stub.replace("$(basename \"$0\")", name))
            os.chmod(p, 0o755)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def run_bash(self, cmd):
        if os.path.exists(self.log):
            os.remove(self.log)
        env = {"PATH": self.bin + ":/usr/bin:/bin", "STUB_LOG": self.log, "HOME": self.work}
        # builtins off, so echo and pwd are the stubs too; `eval` re-reads the text as the Bash tool does
        script = "enable -n echo pwd 2>/dev/null; PATH=" + self.bin + "; eval \"$1\""
        subprocess.run([BASH, "--norc", "--noprofile", "-c", script, "_", cmd], cwd=self.work, env=env,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        calls = []
        if os.path.exists(self.log):
            with open(self.log, encoding="utf-8", errors="surrogateescape") as f:
                for rec in f.read().split("\x1e"):
                    if rec:
                        calls.append(rec.split("\x1f"))
        return calls

    def check(self, cmd):
        if not gate.bash_allowed(cmd):
            return False
        expected = [w for w in gate.lex(cmd)]
        before = set(os.listdir(self.work))
        calls = self.run_bash(cmd)
        after = set(os.listdir(self.work))
        self.assertEqual(after - before, set(), "files appeared for %r" % cmd)
        for c in calls:
            self.assertIn(c[0], gate.READ_ONLY, "ran %r for %r" % (c, cmd))
        # with || and &&, a failing stub can skip later commands: bash runs a prefix-ordered subset
        if "~" in cmd or "*" in cmd:
            # tilde and glob expansion change the arguments (harmlessly): compare the programs
            calls, expected = [c[:1] for c in calls], [w[:1] for w in expected]
        self.assertTrue(all(c in expected for c in calls), "bash ran %r, gate read %r, for %r" % (calls, expected, cmd))
        return True

    def test_known_commands(self):
        for cmd in ("ls -la /tmp", "ps | grep 'a b' | wc -l", 'grep "x y" z; cat a', "find . -name '*.x'",
                    "echo a'b'\"c\"d", "ls 2>/dev/null; ps 2>&1", "echo '#' x", "ps\nls"):
            self.assertTrue(self.check(cmd), cmd)

    def test_random_commands(self):
        rnd = random.Random(20261127)
        atoms = ["ls", "cat", "echo", "touch", "rm", "X", "find", "-delete", "-name", " ", " ", " ", "  ",
                 ";", "|", "||", "&&", "&", "\n", "'", '"', "\\", "$", "$'", "`", "(", ")", "{", "}", "#",
                 ">", "<", "2>/dev/null", "2>&1", ">/dev/null", "=", "*", "a", "b", "$(", "!", "~", "\t", "\r"]
        allowed = 0
        for _ in range(6000):
            cmd = "".join(rnd.choice(atoms) for _ in range(rnd.randint(1, 9)))
            if self.check(cmd):
                allowed += 1
        self.assertGreater(allowed, 80)  # the generator does reach the allowed side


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
