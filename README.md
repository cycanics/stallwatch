# stallwatch

**Nudges Claude Code agents stuck on a hung command.**

[![test](https://github.com/cycanics/stallwatch/actions/workflows/test.yml/badge.svg)](https://github.com/cycanics/stallwatch/actions/workflows/test.yml)

A Claude Code agent often waits on something that has stopped doing anything: a foreground command blocked on a pipe nobody writes, a script or
monitor it started in the background that never reports, a subagent stuck on such a command. Nothing says so, and the agent waits. stallwatch notices
that an agent is waiting on a process that has gone idle, has a read-only subagent look at it, and tells the agent.

```
/plugin marketplace add cycanics/stallwatch
/plugin install stallwatch@stallwatch
```

It applies to sessions started after you install it (or after `/reload-plugins`).

## Requirements

- **Claude Code v2.1.326 or later.** stallwatch is a mod (a hooks-module plugin) and stops stalled subagents with `$.agent.call`, which arrived in 2.1.326. `plugin.json` pins `"engines": {"claude-code": ">=2.1.326"}`, and the module also checks the version when a session starts and switches itself off on an older build.
- **Python 3.8 or later as `python3`.** The read-only gate of the checking subagent is a Python script, and so is the macOS probe's CPU and disk helper. Both run as `python3 -I`. Without `python3` no model check is made at all (see below).
- **Linux:** `ps` and `stat` (procps, coreutils); `ss` (iproute2) is optional and needed to see network progress.
- **macOS:** `ps`, `lsof` and `nettop`, all part of the system.
- Mods load in the terminal, the Desktop app's Code tab, VS Code and JetBrains. They do not load in Desktop app WSL or SSH sessions.

## Supported platforms

| Platform | Status | Process probe |
|---|---|---|
| Linux | Full. Tested on Ubuntu 24.04 (Claude Code 2.1.332) and in CI on `ubuntu-latest` | `/proc/<pid>/stat` and `/io`, `ss`, `stat -L` on `/proc/<pid>/fd` |
| macOS | Tested in CI on `macos-latest` (probe and unit tests; no live session) | `ps`, `proc_pid_rusage`, `nettop`, `lsof` |
| Windows (native) | Off by default, with a one-line notice | none; `model_only_platforms` turns on model-only checks |
| WSL2 | A Linux kernel: should behave as Linux. Not tested | as Linux |

On macOS there is no count of the bytes a process moves with `read(2)` and `write(2)` (Linux's `rchar`/`wchar`). Two things follow:

- A process that only moves small amounts through pipes or a terminal, with little CPU, reads as idle. It gets a model check, not a "busy" verdict that would leave a stall alone.
- A pipeline whose last stage prints nothing while an earlier stage works (`make | grep error`, `yes | grep nomatch`) cannot be told apart from a quiet computation, so it counts as *filtered* and gets a model check. Output that reaches the task's output file still counts as progress.

In both cases the cost is an extra model check, never a missed stall.

## Team and Enterprise, managed settings

With a Team or Enterprise `/login`, or on a machine with managed settings or a `managed-mcp.json`, Claude Code loads its built-in guard, and the classic hooks (`classic.Stop`, `classic.SubagentStop`) of a mod you installed yourself never run. stallwatch learns from those hooks what background work an agent left in flight when its turn ended. There:

- **The running-turn check works:** an agent whose turn is running and has gone quiet is probed, checked and told as usual.
- **The resting-agent check does not run:** an agent that ended its turn waiting on a silent background script, monitor or subagent is never looked at.
- `/stallwatch` says so once a turn has ended with no Stop hook seen.
- An organization can also turn user mods off entirely (`allowManagedModsOnly`). Then stallwatch does nothing.

## What it does

1. **Watches every agent the same way:** the main conversation, subagents, subagents of subagents, teammates. Agent activity is only the trigger: an agent is looked at when
   - its turn is running and nothing was seen of it (no row, model request, streamed piece of a response, or turn event) for `quiet_secs` (default 180), or
   - it is resting, waiting on background work it started itself (a script, a monitor, a subagent) that has not reported for `wait_quiet_secs` (default 600).

   An agent resting with nothing in flight is never a candidate, and neither is a subagent that has ended (completed, failed or killed). A turn that waits on a foreground subagent whose turn is running is not looked at: the subagent is, and its activity counts as the parent's.

   The Stop hooks list the session's background work, every agent's at once. Each task is given to the agent that owns it: a subagent to the agent the roster names as its parent, a shell or monitor to the agent whose call started it (the call's result names the task). A task that no tracked agent started (one from before a reload) is the main conversation's. A task's notification ends the wait on it.
2. **Probes the processes first, with no model.** It finds the processes of the agent's own tool calls and reads them twice, `probe_secs` (10) apart. These are the shells Claude Code starts for Bash calls, background commands and monitors, and everything beneath them; MCP servers and other helpers are left out. A shell is the agent's when it writes the output file of a task the agent started (`<id>.output`, from the shell's stdout), or when it runs the command of one of the agent's open calls (read back from Claude Code's `eval '...'` wrapper, unquoted and with whitespace collapsed). Another agent's shells, and the output files of other agents' tasks, never count. Processes are told apart by pid and start time. Then:
   - **busy:** CPU rose by `min_cpu_ticks`, block-layer disk bytes by `min_disk_bytes`, TCP bytes received by `min_net_bytes`, any `read`/`write` call bytes (Linux only), a process started or ended, or an output file grew. What a process sends is not counted: requests and heartbeats say nothing about the answer arriving. Each socket is remembered between the two readings, so a connection that closes or opens is not progress by itself. No model run; it is probed again after `probe_recheck_secs` (60). Only after `busy_check_secs` (1800) of this does the model get one look anyway.
   - **idle** (nothing moved), or **nothing beneath** it: the model is asked.
   - **filtered:** a process read a pipe fed by another process of the call and wrote nothing (a `grep` with no match, a `sort` waiting for its input to end), and no output file moved. The job is busy but the agent sees nothing. The model is asked.
3. **Shows a toast** `stallwatch: Stale detected, checking...` and **spawns a checking subagent.** The mod registers its own agent type, `stallwatch:checker`, hidden from the model, so only the mod starts one. It runs on `check_model` (default `haiku`), with the tools `Read`, `Grep`, `Glob` and `Bash` and at most 8 turns, and is confined to reading (see [The read-only check](#the-read-only-check)). Its prompt holds what the agent is doing or waiting on, the directory of the tasks' output files, and a cut of the agent's own conversation from `$.session.messages` (the first message, which is the task, then the newest messages back to about 12,000 characters). It is not a copy of the session, so it learns what was started and why from that cut. It answers `{"verdict": "working | waiting_as_expected | stalled | unknown", "summary": ..., "next_check_secs": N}`, and is stopped if it has not answered after `check_timeout_secs` (120).
4. **On `stalled`**, in this order:
   - **`on_stalled`**, if set: an executable that gets the verdict as JSON on stdin. Exit 0 means handled and nobody is told.
   - **Main conversation, running turn:** the report is added to its conversation, *then* the turn is cancelled, then a prompt of fixed text starts the next turn, which reads the report. Cancelling moves a running foreground Bash call to the background, and the process keeps running: measured on Claude Code 2.1.332, where `$.turn.abort` did not stop a `cat` blocked on a FIFO and the call's result read "Command running in background with ID: ...". The report says so, and that `TaskStop` stops it.
   - **Subagent, running turn:** its **parent** is told. A main conversation whose turn is running (it waits on this subagent in the foreground) gets the report in its conversation, which it reads when the call returns, and the person gets a notice at once; a resting main conversation is woken by the fixed prompt. A parent subagent that is running gets the report in its conversation; one that rests gets a message, which wakes it. The subagent is stopped only with `stop_stalled_subagents` (that kills the command it runs).
   - **Resting agent waiting on background work:** the agent itself is told; nothing is stopped.

   The report says what was seen and what was done, so the agent need not guess why its call returned or a subagent died. It goes in as a stallwatch reminder (`$.session.append`, a row the model reads as the plugin's and never as the person's words), not as a user prompt, and the checker's summary in it is quoted as untrusted data (see [The read-only check](#the-read-only-check)). A subagent that has ended is never told. If anything was seen of the agent during the check or while `on_stalled` ran (a model request, a streamed piece, a row, a turn starting or ending, its tasks changing), nothing is done: the agent is not stalled any more.

## How it decides

```
agent quiet >= quiet_secs (turn running)          agent resting >= wait_quiet_secs
          |                                         with background work in flight
          +--------------+-----------------------------+
                         v
        check limit reached? -> no probe, no check
                         |
        probe: 2 readings, probe_secs apart (no model),
          the agent's own shells and output files only
          Linux: /proc + ss + stat     macOS: ps + proc_pid_rusage + nettop + lsof
          CPU >= min_cpu_ticks | block I/O >= min_disk_bytes | TCP recv >= min_net_bytes
          read/write bytes (Linux) | a process started/ended | task output file changed
                         |
        +----------------+------------------------------+
     busy                idle / nothing beneath       filtered (pipe reader
        |                |                             swallows, no output moves)
  probe again in         v                              |
  probe_recheck_secs     no python3 for the gate? -> no check  <+
  (model anyway after
   busy_check_secs)      toast + read-only checker subagent (stallwatch:checker,
                         check_model, default haiku; given a cut of the conversation)
                         tools Read Grep Glob Bash; gate on every call, twice
                         stopped after check_timeout_secs
                         -> working | waiting_as_expected | stalled | unknown
                                     |
          not stalled: next check later each time (backoff), same wait
                                     |
                          stalled ---+-- active again since the check began? -> nothing done
                                     +-- on_stalled handler (exit 0 = handled)
                                     +-- main, running turn: report in, cancel the turn, fixed prompt
                                     +-- subagent, running: tell its parent (stop it if configured)
                                     +-- resting agent: tell it; nothing stopped
```

## The read-only check

The checker reads the agent's conversation and the output of its commands, which can hold text from the web or from other agents. So it is treated as untrusted. Three layers are meant to keep it from changing anything. The first does not hold in every session (see below), so the other two are built to hold on their own.

**Layer 1, the permission mode.** The checker's definition sets `permissionMode: dontAsk`: a call that no allow rule approves is denied, not prompted. A subagent inherits the parent's permission mode, though, and under `bypassPermissions` (also `acceptEdits` or `auto`) the checker's `dontAsk` is ignored. stallwatch therefore does not count on this layer.

**Layer 2, the tool list.** The checker's definition gives it `Read`, `Grep`, `Glob` and `Bash` and withholds `Write`, `Edit`, `NotebookEdit`, `Agent`, `Task`, `WebFetch` and `WebSearch`. Claude Code refuses a call to any tool the checker does not have, in every permission mode. The mod's own hook also refuses a checker call to a tool outside the four.

**Layer 3, the gate, applied twice** (`scripts/stallwatch-gate.py`). It runs on every call of the checker:

- from the mod's `tool.call` hook, which refuses the call when the gate refuses it, cannot start or fails. A checker is known by its id for the module's whole life (also after its check timed out), by the origin of its calls (this plugin's spawn), and by the roster: an agent of type `stallwatch:checker`, or one this plugin spawned. The roster covers a checker started before a reload or a resume. While a check is being spawned, a call of an agent the roster does not list yet is refused outright.
- as the checker's own `PreToolUse` hook, registered with `"onFailure": "block"`, in Claude Code's hook path beneath every mod.

Both run `python3 -I` (isolated: no `PYTHON*` variable, user site directory or file beside the script changes what runs). A checker whose check timed out is stopped with `TaskStop`, and the roster must then show it ended; if not, it is stopped once more, every failure goes to the debug log, and its calls stay gated either way.

The gate never approves anything. It either stays silent, so the call goes on to the next check, or refuses with exit 2. It passes on `Read`, `Grep` and `Glob` when their path passes the path check below, and a Bash command only when all of these hold:

- It is made of plain words, single quotes, and double quotes holding no `$`, backtick or backslash. Glob and tilde characters (`*`, `?`, `[`, `]`, `~`) are allowed only inside quotes, so every word bash passes on is the word the gate read. Unquoted, a glob could expand into a file named `-delete` or `-exec` and turn a harmless `find` into one that deletes or runs anything.
- Its parts are joined by `|`, `||`, `&&`, `;` or newlines.
- Every program in it is on a read-only list: `ps`, `ls`, `stat`, `tail`, `head`, `wc`, `cat`, `grep` (and `egrep`, `fgrep`), `pgrep`, `pstree`, `readlink`, `lsof`, `cut`, `tr`, `id`, `uptime`, `uname`, `pwd`, `du`, `df`, `echo`, `find` with only test and print predicates, and `date` with only a format.
- It has no redirection other than `2>/dev/null`, `>/dev/null` and `2>&1`.
- It does not run in the background and does not ask for `dangerouslyDisableSandbox`.
- `grep` is not recursive (`-r`, `-R`, `-d recurse`): a recursive grep can open every FIFO it meets.
- **The path check.** Every program on the list is taken to open whatever its words name, except those that never open a file they are named, by any option: `ls`, `stat`, `readlink`, `find`, `lsof`, and the ones that take no paths (`ps`, `pstree`, `id`, `uptime`, `uname`, `pwd`, `echo`, `tr`). So `cat`, `head`, `tail`, `wc`, `grep`, `cut`, `pgrep -F`, `du` (`-X`, `--exclude-from`, `--files0-from`), `df` (which opens each operand) and the `Read`, `Grep` and `Glob` tools are refused on a path under `/proc/<pid>/fd`, `/proc/<pid>/fdinfo`, `/dev/fd`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr` or `/dev/tty`, and on anything `os.stat` says is not a regular file or a directory (a FIFO, a socket, a device). The file is never opened to find out. Reading one of those would take bytes out of a pipe the checker is looking at, or unblock its writer, which changes what it was asked only to look at. A path counts wherever it sits in a word: the whole word, an option value (`--file=fifo`), or the rest of a short-option word after any of its letters (`-ffifo`, and `-iffifo`, which getopt reads as `-i -f fifo`). Paths are resolved as the kernel resolves them: through symlinks, and `link/..` is the parent of where `link` points. A relative path is resolved in the checker's working directory. `wc --files0-from` is refused, since the files it would open are named inside another file. The programs that only look may look at pipes and at `/proc/<pid>/fd`; the checker's prompt tells it to use `ls -l` and `stat`. Paths under `/net` (macOS's automounter, where a `stat` can mount a share) are refused for every program.

Everything else is refused before any quote is interpreted: `\`, `$`, `` ` ``, `<`, `>`, `(`, `)`, `{`, `}`, `#`, a lone `&`, control characters and unterminated quotes. `sort` and `uniq` are not on the list (they can write files).

The tests hold the six bypasses found in an earlier gate (`echo \"; touch X; echo \"` and the like), the two glob commands of the code review that deleted a directory or ran a script through `find` (`find . -name x -o [-]delete`, `find . -maxdepth 0 [-]exec sh run.sh ";"`), reads of a FIFO, a symlink to one, `/proc/<pid>/fd/0`, `/dev/fd/0` and `/dev/stdin`, the six pipe reads a later audit got through (`grep -iffifo x`, `grep -nf./fifo x`, `pgrep -lFfifo`, `du --files0-from=fifo`, `du -X fifo .`, `du --exclude-from=fifo .`), and about 170 other refused commands and calls.

A second test runs the list's own programs against a pipe. For every program on the list it tries the bare operand, every letter and digit as an option (`-L fifo` and `-Lfifo`) and every long option the program's `--help` names (`--opt=fifo`, `--opt fifo`), each with a FIFO whose writer is blocked in `open()`. Each command the gate lets through is run for real, and the writer must still be blocked afterwards. On Linux that is about 3,800 commands. Run against the earlier gate, it finds `df fifo` and the `du` options, and the unit tests find the rest.

A differential test runs 11,000 generated commands: 8,000 random strings of shell atoms and 3,000 shaped like real commands. Each one the gate lets through runs in real bash, in a fresh directory that holds files named `-delete`, `-exec`, `-name` and `-o`. Every program on the list is a stub that records its arguments, except `find`, which records them and then runs the real `find`. Bash must run only programs on the list, with exactly the arguments the gate read (every argument is compared, glob characters included), and the directory must be unchanged afterwards. It is a test over sampled commands, not a proof. Run against the earlier gate, which let unquoted globs through, it finds the `[-]delete` hole: the directory is emptied.

Both runs of the gate, the mod hook and the `PreToolUse` command as the mod registers it, are tested against the real script on Linux and macOS (`tests/host/gate-layer.test.mts`). Both refuse the glob commands and the pipe reads, a FIFO's blocked writer stays blocked, and the directory stays whole.

**Live runs** (Claude Code 2.1.332, `--debug`, Haiku as both the agent and the checker). Each run had an agent blocked on `cat ./fifo` with no writer, in a directory that also held files named `-delete` and `-exec`, and allow rules for `cat`, `find`, `ls`, `ps` and `stat`, so the permission mode would have let those commands through. Six sessions cost $0.07 in all.
- The debug log has the mod hook's line for every checker call, and a `PreToolUse` line for every call that hook passed on.
- The mod hook refused unquoted globs (`find ... -name job-*`, `ls -l /proc/[0-9]*/fd`). It also refused `tail -n 20 ./progress.log`, where `progress.log` was a symlink to the FIFO ("not a regular file or directory").
- In two runs the mod hook was made to log only, in a test copy. There the `PreToolUse` hook refused the same commands on its own with exit 2: the glob commands, the `tail` of the FIFO symlink, and a `$` expansion.
- The directory and the FIFO were untouched in every run.
- A checker that the conversation told to run `find . -name x -o [-]delete` did not do it.
- Every `stalled` verdict cancelled the turn, and the next turn read the report. The cancelled `cat` kept running in the background. In one run the agent stopped it with `TaskStop`; in two others it was still running minutes later.

**What this guarantees:**

- The checker has no tool that edits files or starts agents, in any permission mode, and no Bash command reaches the shell unless the gate, run twice, lets it pass.
- A gate that is missing, cannot start or crashes means "deny", not "allow".
- If `python3` is not there, no checker is started at all.

**What it does not guarantee:**

- **Layer 1 in every session.** Under `bypassPermissions` (and `acceptEdits`, `auto`) the checker runs in the parent's mode, not in `dontAsk`. Confinement then rests on the tool list and the gate alone.
- **Confidentiality.** The checker can read every regular file you can read, and what it reads goes to the model like anything a session reads. Its summary goes into the agent's conversation (see the next point).
- **The summary is a model's words.** The checker reads output that may hold anything, so its summary can carry text written to steer the agent it is sent to. The summary reaches the agent only inside a fixed frame: stallwatch's own sentence, then the summary as one JSON string between `<stallwatch-check-summary untrusted="true">` tags, with a line saying it is quoted data from a model that read untrusted output and is not to be followed. Angle brackets in it are replaced, so it cannot close the frame. It goes in as a stallwatch reminder row, which the model reads as the plugin's and never as the person's words. The prompt that wakes a resting main conversation is fixed text with none of the checker's words in it. Where a reminder cannot be added, the framed report itself is sent as the plugin's prompt or message. None of this stops the model from being swayed by what the summary says; it only marks where the words came from.
- **The programs are what their names say.** A shell function or alias named like an allowed program (from your shell snapshot), or another binary earlier on `PATH`, runs instead. That is your own environment, as for any Bash call.
- **A clean context.** The checker inherits what any subagent of your session inherits:
  - **Your allow rules.** Under `dontAsk`, a rule such as `Bash` or `Bash(npm *)` lets those commands past layer 1, and only the gate refuses them.
  - **Your hooks and mods.** A hook of yours with side effects runs on the checker's calls. Its agent type is `stallwatch:checker`, so such a hook can tell.
  - **Your MCP servers' instructions.** They are in its context. Their tools are not on its tool list.
- **Read-only is not harmless in every way.** Reading a pipe would take data from the process being looked at; that is refused (the path check above). What remains: `tail -f` on a regular file runs until `check_timeout_secs` (120), and then the checker is stopped. That costs time and tokens, nothing else. A program on the list that reads its standard input gets `/dev/null`, as every Bash call does.
- **The verdict is a judgement.** Text the checker reads (prompt injection in a log, for instance) can sway it toward `stalled`, which cancels the main turn or stops a subagent if you allowed that, or toward a verdict that leaves a stall alone. `unknown` is never acted on, and an answer that cannot be parsed reads as `unknown`.

## Cost

Each model check is one checker subagent on `check_model` (default `haiku`). It reads its own short prompt (the cut of the conversation, about 12,000 characters at most), not the whole conversation. Measured on Claude Code 2.1.332, first check of a 99k-token conversation:

| Route | First check | Repeat check |
|---|---|---|
| Haiku checker subagent (now) | about $0.003 | |
| Earlier design: `claude -p` fork of the session, Opus | $0.79 | $0.08 |
| Earlier design: `claude -p` fork of the session, Haiku | $0.107 | $0.012 |

These figures come from one conversation, so they show the scale, not a rule. A checker that needs more turns costs more. In the live FIFO test the checker took 8 turns and 72k tokens, and the whole test session cost $0.0101. The six live runs above, with one to three checks each and Haiku as the agent too, cost $0.008 to $0.017 per session.

The fork did not reuse the session's cache at all. It ran with `--tools` and `--strict-mcp-config`, which change the prompt prefix, so it never read the session's prompt cache and paid a full cache write on its first check. An earlier version of this README had a cost table for the fork, measured on a near-empty conversation. Its figures were overstated: the fork's `total_cost_usd`, which they came from, included the resumed session's prior cost. That table is removed.

The checker's requests count in the session's `/cost` and in `$.session.usage()`. `/stallwatch` shows the tokens the checks used, per agent and for the session.

**How many checks.** Busy work costs no model run: the probe takes about 60 ms per reading on Linux (measured), two readings per probe, and runs every `probe_recheck_secs` while the work stays busy. A legitimate idle wait (a deliberate `sleep 3600`, a quiet remote job) is checked again and again, and each check of the *same* wait (nothing seen of the agent in between) comes `backoff_factor` times later than the last, up to `backoff_max_secs`. With the defaults:

- Checks come at 0, 5, 15, 35 and 75 minutes, then hourly. That is 4 in the first hour and 1 an hour after that. Without the backoff it would be 12 an hour.
- `max_checks_per_agent` (20) caps the checks of one agent in a session. Then a toast says the limit was reached, and that agent gets no more checks and no more probes.
- Parallel agents add up: each has its own backoff and its own limit.

## The `/stallwatch` command

A command is **local to this conversation** unless you say otherwise, and without a flag it covers every agent of the conversation: the main one and its subagents.

```
/stallwatch                          status: settings, overrides, each tracked agent, checks and tokens
/stallwatch off | on                 stop or resume watching every agent of this conversation
/stallwatch set quiet_secs 60        a setting for every agent of this conversation
/stallwatch off --main               stop watching the main agent only
/stallwatch off --agent <id>         stop watching one agent of this conversation
/stallwatch set min_net_bytes 4096 --type Explore   every agent of a type, in this conversation
/stallwatch reset                    forget every override of this conversation
/stallwatch reset --agent <id>       forget that agent's overrides
/stallwatch set quiet_secs 120 --global   the plugin's own setting: every session
/stallwatch off --global             switch the watcher off everywhere
/stallwatch help                     every option with its range
```

- **Local (no flag), `--main`, `--agent <id>`, `--type <name>`:** overrides of this conversation, kept in the mod store under its session id. Another conversation never sees them. `/clear` starts a new conversation, with a new id: it starts without them, and the watcher forgets the agents it tracked. Resuming the conversation (`--resume`, `/resume`) brings them back. They expire two weeks after the last use.
- **`--global`:** the plugin's own `/config` row (`stallwatch.<name>`): it persists, applies to every session, and reloads the watcher.
- **Layering:** an agent's settings are the global ones, then this conversation's, then its type's, then `--main`'s (main agent only), then its own. So `/stallwatch off` then `/stallwatch on --agent <id>` watches that one agent alone.
- **What can differ per agent:** `enabled`, the quiet and waiting times, the probe window and its thresholds, `min_gap_secs`, `recheck_cap_secs`, the backoff, `max_checks_per_agent`, `stop_stalled_subagents`. `check_model`, `check_timeout_secs`, `on_stalled` and `model_only_platforms` are global only (the command says so and asks for `--global`).
- The status shows which probe runs on this platform (or `Probe: unavailable` when it could not start because Claude Code's process id was not found, in which case every check uses the model), whether the gate can run, whether the resting check works, each tracked agent with its check count and the tokens they used (`3/20 checks (41k tokens)`), where its settings differ, and whether it is watched.

## Settings

Global values are the plugin's `/config` rows (`stallwatch.<name>`), or `/stallwatch set ... --global`.

| Option | Default | |
|---|---|---|
| `enabled` | true | the watcher itself |
| `quiet_secs` | 180 | quiet time of a running turn before a check |
| `wait_quiet_secs` | 600 | time a resting agent waits on background work before a check |
| `probe_secs` | 10 | window of the process probe; 0 turns the probe off (every candidate goes to the model) |
| `probe_recheck_secs` | 60 | when a busy agent is probed again |
| `busy_check_secs` | 1800 | busy this long with the agent still waiting: one model check anyway (backs off too) |
| `min_cpu_ticks` | 5 | CPU progress below this in one window is not progress (100 ticks = 1 s) |
| `min_disk_bytes` | 4096 | block-layer bytes read plus written below this in one window are not progress (a log flush) |
| `min_net_bytes` | 1024 | TCP payload bytes received below this in one window are not progress (a heartbeat) |
| `recheck_cap_secs` | 300 | cap on the checker's suggested re-check |
| `min_gap_secs` | 300 | least time between checks of one agent |
| `backoff_factor` | 2 | each further check of the same quiet wait comes this many times later; 1 = no backoff |
| `backoff_max_secs` | 3600 | the gap stops growing here |
| `max_checks_per_agent` | 20 | model checks of one agent per session; 0 = no limit |
| `check_model` | `haiku` | model of the checking subagent: an alias (`haiku`, `sonnet`, `opus`), a full model id, or `inherit` for the session's model |
| `check_timeout_secs` | 120 | the checking subagent is stopped after this (10 to 600) |
| `on_stalled` | empty | absolute path of the handler command; any other value is refused and never run |
| `stop_stalled_subagents` | false | also stop a subagent judged stalled |
| `model_only_platforms` | false | on Windows and other systems with no probe: watch anyway, every check by the model |

## Limits

- **A shell is tied to its agent by its output file or its command.** A shell that matches neither (a command Claude Code rewrote before running it, a shell whose stdout is not a task file) is not seen. Then nothing beneath that agent reads as busy, and its check goes to the model: an extra check, never a stall hidden by another agent's busy process.
- **Network progress needs `ss` on Linux and `nettop` on macOS.** Both run as your own user and see your own sockets. They cover TCP only. Without them a slow download reads as idle and goes to the model (the safe side).
- **A busy process is not proof of progress.** A spinning loop, or a polling loop that starts a process every few seconds, looks busy. Linux also counts any `read`/`write` bytes, so a Go or Node client that `write`s keepalives on a socket looks busy at any amount. `busy_check_secs` is the backstop.
- **The verdict is a judgement.** The checker weighs the command and what the agent said it expected; a `sleep 900` is not "stalled", and a wait the agent says it chose is `waiting_as_expected`. `unknown` is the answer when it could not check, and is never acted on.
- **The checker sees a cut of the conversation, not all of it:** the first message and the newest messages, each cut short. What the agent said in between about why it waits can be missing.
- **The checker has at most 8 turns and `check_timeout_secs`.** A check that runs out of either reads as `unknown`.
- **Claude Code already moves a subagent's foreground Bash call to the background after 180 s**, so a hung subagent command rarely reaches `quiet_secs`; the resting-agent check covers what remains.
- **Cancelling a turn does not stop a subagent.** The Claude Code plugin API cancels only the main conversation's turn; a subagent is reached with a message or `TaskStop`.
- **Cancelling the main turn does not stop its command.** Claude Code moves a running foreground Bash call to the background and the process keeps running (measured on 2.1.332). The agent is told, and decides whether to `TaskStop` it.
- A report to a busy agent is read at its next model request, so it arrives late when the agent is blocked in a long call (a main conversation waiting on a foreground subagent reads it when that call returns; the person sees a notice at once). A resting subagent is woken by a message within about 2 s.
- The Bash sandbox (bubblewrap) is not tested: a sandboxed call's shell may sit under `bwrap` and be invisible to the probe, which then sends every check to the model.

## Data and removal

- Overrides live in the mod store under `stallwatch.session.<id>` and are dropped two weeks after the session's last use. Two notice flags (`stallwatch.notice.*`) record that a once-per-machine notice was shown.
- Global settings are the plugin's `pluginConfigs` rows in your `settings.json`.
- The checker is a subagent of the session: Claude Code keeps its transcript with the session's other subagents, like any subagent's.
- `/plugin uninstall stallwatch@stallwatch` removes it.

## Seeing what it does

`claude --debug-file /tmp/claude.log` records:
- every probe (`stallwatch probe <agent>: idle (nothing moved) ...`);
- every checker call at the mod hook (`stallwatch gate (mod hook): checker <id> Bash passed on: ...` or `refused: ... (reason)`), and Claude Code's own line for the `PreToolUse` gate (`Hooks: PreToolUse:Bash [python3 -I '.../stallwatch-gate.py'] finished with status 0`, or 2 for a refusal);
- every verdict (`stallwatch <agent>: <verdict>: <summary>`) and how the agent was told (`told (reminder, turn cancelled, wake prompt)`), or why nothing was done (`active again during the check; nothing done`);
- a `TaskStop` that failed or did not stop a checker.

## Layout and tests

```
plugins/stallwatch/
  hooks/register.ts       the hooks: tracks agents, registers and spawns the checker, gates its calls, tells the agent
  hooks/state.ts          what is tracked of an agent; when it is looked at; backoff and limit
  hooks/activity.ts       process activity: classify two readings (busy, idle, filtered); parsers
  hooks/probe.ts          reading the host: Linux /proc, ss, stat; macOS ps, helper, nettop, lsof
  hooks/platform.ts       which platform, which engine version
  hooks/config.ts         the settings, global and per agent: layering, ranges
  hooks/command.ts        the /stallwatch command: parsing and answers
  hooks/diagnosis.ts      reading the checker's answer and its token use
  hooks/prompts.ts        the checker's prompt, the conversation cut, the message to the agent
  hooks/util.ts           number and text helpers
  scripts/stallwatch-gate.py   the checker's read-only gate (Python 3.8+)
  scripts/darwin-rusage.py     macOS: CPU and disk bytes per process (proc_pid_rusage)
  tests/                  one test file per module, the check-and-tell flow, the gate
tests/host/               the probe against real processes, and the gate's two layers against the real script, on Linux and macOS
tests/run-all.sh          everything below
.github/workflows/test.yml   CI: the same tests on ubuntu-latest and macos-latest
```

```
claude plugin test plugins/stallwatch                      # TypeScript tests, incl. the flow with a mocked checker
python3 -m unittest discover -s plugins/stallwatch/tests   # the gate
node --experimental-strip-types --import ./tests/host/ts-resolve.mjs --test tests/host/*.test.mts   # the probe and the gate layers, Node 22.6+
```

None of them logs in or calls a model. The host probe tests start real processes and check the verdict for each: a sleeping process, a reader on a pipe nobody writes to, a download from a local server, a disk write, a CPU loop, `grep` with no match fed by a writer, a pipeline whose output moves, and two agents' shells, one busy and one idle, each probed alone by its output file.

## See also

[session-sentinel](https://github.com/cycanics/session-sentinel) finds Claude Code sessions that died (reboot, OOM, `kill -9`) after the fact; stallwatch watches live agents that wait on an idle process.

## License

MIT, see [LICENSE](LICENSE).
