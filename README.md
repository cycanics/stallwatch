# stallwatch

[![test](https://github.com/cycanics/stallwatch/actions/workflows/test.yml/badge.svg)](https://github.com/cycanics/stallwatch/actions/workflows/test.yml)

A Claude Code agent often waits on something that has stopped doing anything: a foreground command blocked on a pipe nobody writes, a script or
monitor it started in the background that never reports, a subagent stuck on such a command. Nothing says so, and the agent waits. stallwatch notices
that an agent is waiting on a process that has gone idle, has the session look at it read-only, and tells the agent.

```
/plugin marketplace add cycanics/stallwatch
/plugin install stallwatch@stallwatch
```

It applies to sessions started after you install it (or after `/reload-plugins`).

## Requirements

- **Claude Code v2.1.326 or later.** stallwatch is a mod (a hooks-module plugin) and stops stalled subagents with `$.agent.call`, which arrived in 2.1.326. `plugin.json` pins `"engines": {"claude-code": ">=2.1.326"}`, and the module also checks the version when a session starts and switches itself off on an older build.
- **`claude` on `PATH`** (the `claude_bin` setting names another command).
- **Python 3.8 or later as `python3`.** The read-only gate of the diagnosing fork is a Python script, and so is the macOS probe's CPU and disk helper. Without `python3` no model check is made at all (see below).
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
   - its turn is running and nothing was seen of it (no row, step or turn event) for `quiet_secs` (default 180), or
   - it is resting, waiting on background work the harness tracks (a script, a monitor, a subagent) that has not reported for `wait_quiet_secs` (default 600).

   An agent resting with nothing in flight is never a candidate.
2. **Probes the processes first, with no model.** It finds the processes of the agent's tool calls (the shells Claude Code starts for Bash calls, background commands and monitors, and everything beneath them; MCP servers and other helpers are left out) and reads them twice, `probe_secs` (10) apart. Then:
   - **busy:** CPU rose by `min_cpu_ticks`, block-layer disk bytes by `min_disk_bytes`, TCP bytes received by `min_net_bytes`, any `read`/`write` call bytes (Linux only), a process started or ended, or an output file grew. What a process sends is not counted: requests and heartbeats say nothing about the answer arriving. Each socket is remembered between the two readings, so a connection that closes or opens is not progress by itself. No model run; it is probed again after `probe_recheck_secs` (60). Only after `busy_check_secs` (1800) of this does the model get one look anyway.
   - **idle** (nothing moved), or **nothing beneath** it: the model is asked.
   - **filtered:** a process read a pipe fed by another process of the call and wrote nothing (a `grep` with no match, a `sort` waiting for its input to end), and no output file moved. The job is busy but the agent sees nothing. The model is asked.
3. **Shows a toast** `stallwatch: Stale detected, checking...` and **diagnoses in a throwaway fork:** `claude --resume <session> --fork-session -p ... --no-session-persistence`. It is the same conversation, so it knows what was started and why, but it leaves no transcript and is confined to reading (see [The read-only check](#the-read-only-check)). The fork answers `{"verdict": "working | waiting_as_expected | stalled | unknown", "summary": ..., "next_check_secs": N}`.
4. **On `stalled`**, in this order:
   - **`on_stalled`**, if set: an executable that gets the verdict as JSON on stdin. Exit 0 means handled and nobody is told.
   - **Main conversation, running turn:** the agent is sent a message saying what was seen, *then* the turn is cancelled. Cancelling moves a running foreground Bash call to the background; the process keeps running.
   - **Subagent, running turn:** its **parent** is told (the main conversation by prompt, a parent subagent by message, which wakes it if it rests). The subagent is stopped only with `stop_stalled_subagents` (that kills the command it runs).
   - **Resting agent waiting on background work:** the agent itself is told; nothing is stopped.

   The message says what was done, so the agent need not guess why its call returned or a subagent died.

## How it decides

```
agent quiet >= quiet_secs (turn running)          agent resting >= wait_quiet_secs
          |                                         with background work in flight
          +--------------+-----------------------------+
                         v
        probe: 2 readings, probe_secs apart (no model)
          Linux: /proc + ss + stat     macOS: ps + proc_pid_rusage + nettop + lsof
          CPU >= min_cpu_ticks | block I/O >= min_disk_bytes | TCP recv >= min_net_bytes
          read/write bytes (Linux) | a process started/ended | task output file changed
                         |
        +----------------+------------------------------+
     busy                idle / nothing beneath       filtered (pipe reader
        |                |                             swallows, no output moves)
  probe again in         v                              |
  probe_recheck_secs     check limit reached? -> stop  <+
  (model anyway after    no python3 for the gate? -> no check
   busy_check_secs)      toast + forked read-only check
                         claude --resume --fork-session -p  (dontAsk + gate)
                         -> working | waiting_as_expected | stalled | unknown
                                     |
          not stalled: next check later each time (backoff), same wait
                                     |
                          stalled ---+-- on_stalled handler (exit 0 = handled)
                                     +-- main, running turn: tell it, cancel the turn
                                     +-- subagent, running: tell its parent (stop it if configured)
                                     +-- resting agent: tell it; nothing stopped
```

## The read-only check

The fork reads the conversation and the output of the agent's commands, which can hold text from the web or from other agents. So it is treated as untrusted, and two independent layers keep it from changing anything.

**Layer 1, Claude Code's permission system.** The fork starts with:

- `--permission-mode dontAsk`: every call that is not pre-approved is denied, not prompted.
- `--tools Read,Grep,Glob,Bash`: the editing tools, Agent, WebFetch and the rest do not exist in the fork.
- `--strict-mcp-config`: no MCP server starts.
- `--allowedTools` limited to `Read`, `Grep`, `Glob` (anywhere) and `Bash(<program> *)` for a list of read-only programs (`ps`, `ls`, `stat`, `tail`, `head`, `wc`, `cat`, `grep`, `pgrep`, `pstree`, `readlink`, `lsof`, `cut`, `tr`, `id`, `uptime`, `uname`, `pwd`, `du`, `df`). Claude Code splits compound commands and checks each part.
- Deny rules in `--settings` for `Write`, `Edit`, `NotebookEdit`, `Agent`, `WebFetch`, `WebSearch` and a few commands. Deny rules hold in every mode, and the `Edit` rule also covers output redirection targets.

**Layer 2, the gate** (`scripts/stallwatch-gate.py`, a PreToolUse hook on every tool). It never approves anything. It either stays silent, so layer 1 decides, or refuses with exit 2. It passes on `Read`, `Grep` and `Glob`, and a Bash command only when all of these hold:

- It is made of plain words, single quotes, and double quotes holding no `$`, backtick or backslash.
- Its parts are joined by `|`, `||`, `&&`, `;` or newlines.
- Every program in it is on a read-only list: the programs above plus `echo`, `find` with only test and print predicates, and `date` with only a format.
- It has no redirection other than `2>/dev/null`, `>/dev/null` and `2>&1`.

Everything else is refused before any quote is interpreted: `\`, `$`, `` ` ``, `<`, `>`, `(`, `)`, `{`, `}`, `#`, a lone `&`, control characters and unterminated quotes. `sort` and `uniq` are not on the list (they can write files). The hook is registered with `"onFailure": "block"`, so a gate that cannot start or crashes blocks the call.

Both layers were checked against a live fork (Claude Code 2.1.332). With the gate, and again with the gate removed, `touch`, `echo x > file`, `python3 -c "open(...,'w')"`, `sort -o`, `find -delete`, the Write tool and the Edit tool were all refused, and nothing changed on disk. `ps`, `cat` and the Read tool worked. The tests hold the six bypasses found in the old gate (`echo \"; touch X; echo \"` and the like) and about 100 other adversarial commands. A differential test also runs 6000 random commands: for each one the gate lets through, real bash must run exactly the programs and arguments the gate read, and create no file.

**What this guarantees:**

- The fork has no tool that edits files, and no Bash command reaches the shell unless both layers approve it.
- A gate that is missing, cannot start or crashes means "deny", not "allow".
- If `python3` is not there, no fork is started at all.

**What it does not guarantee:**

- **Confidentiality.** The fork can read every file you can read, and what it reads goes to the model like anything a session reads. Its one-line summary goes into the agent's conversation.
- **The programs are what their names say.** A shell function or alias named like an allowed program (from your shell snapshot), or another binary earlier on `PATH`, runs instead. That is your own environment, as for any Bash call.
- **Your settings load in the fork.** They have to, so that your login, model and provider settings work. Your own allow rules therefore apply in layer 1: a rule such as `Bash` or `Bash(npm *)` lets those commands past it, and only the gate refuses them.
- **Your other hooks and mods load too.** A mod that approves tool calls (`tool.check`) can approve a call that only `dontAsk` would deny. A hook of yours with side effects runs in the fork. The fork sets `STALLWATCH_FORK=1`, so such a hook can test for it.
- **Read-only is not harmless in every way.** `tail -f` or `cat` on a FIFO can run until `fork_timeout_secs` (120). That costs time, nothing else.
- **The verdict is a judgement.** Text the fork reads (prompt injection in a log, for instance) can sway it toward `stalled`, which cancels the main turn or stops a subagent if you allowed that, or toward a verdict that leaves a stall alone. `unknown` is never acted on, and an answer that cannot be parsed reads as `unknown`.

## Cost

Each model check is one forked `claude -p` run on the session's own model. It reads the conversation (from the prompt cache when the cache is warm) on each of its 3 to 6 turns. Measured on Claude Code 2.1.332 with a near-empty conversation and the real diagnosis prompt, from the fork's own `total_cost_usd`:

| Model | Cache | Cost per check | Tokens |
|---|---|---|---|
| Opus 5.5 | cold | $0.32 | 21k cache write, 94k cache read, 0.7k out |
| Opus 5.5 | warm | $0.20 | 4k cache write, 112k cache read, 1.3k out |
| Haiku 5.5 | either | $0.005 to $0.011 | 11k to 41k cache write, 28k to 134k cache read |

That is the floor. The system prompt and tool definitions alone are about 20k tokens. A long conversation costs more per check, roughly in proportion to its length times the fork's turns. The resting check fires after 10 minutes, past a 5-minute cache lifetime, so expect cold-cache prices there. `/stallwatch` shows the checks made and their cost as the forks reported it, per agent and for the session.

**How many checks.** Busy work costs no model run: the probe takes about 60 ms per reading on Linux (measured), two readings per probe, and runs every `probe_recheck_secs` while the work stays busy. A legitimate idle wait (a deliberate `sleep 3600`, a quiet remote job) is checked again and again, and each check of the *same* wait (nothing seen of the agent in between) comes `backoff_factor` times later than the last, up to `backoff_max_secs`. With the defaults:

- Checks come at 0, 5, 15, 35 and 75 minutes, then hourly. That is 4 in the first hour and 1 an hour after that. Without the backoff it would be 12 an hour.
- `max_checks_per_agent` (20) caps the checks of one agent in a session. At the Opus floor above, one agent costs at most about $4 to $6.40 a session in checks. Then a toast says the limit was reached and that agent gets no more checks.
- Parallel agents add up: each has its own backoff and its own limit.

## The `/stallwatch` command

A command is **local to this conversation** unless you say otherwise.

```
/stallwatch                          status: settings, overrides, each tracked agent, checks and cost
/stallwatch off | on                 stop or resume watching in this conversation
/stallwatch set quiet_secs 60        a setting for this conversation
/stallwatch off --agent <id>         stop watching one agent of this session
/stallwatch set min_net_bytes 4096 --type Explore   every agent of a type, in this session
/stallwatch reset [--agent <id>]     forget this conversation's (or that agent's) overrides
/stallwatch set quiet_secs 120 --global   the plugin's own setting: every session
/stallwatch off --global             switch the watcher off everywhere
/stallwatch help                     every option with its range
```

- **Local (no flag), `--agent <id>`, `--type <name>`:** overrides of this session. They live as long as the conversation (and come back if it is resumed), are never seen by another session, and expire two weeks after the last use.
- **`--global`:** the plugin's own `/config` row (`stallwatch.<name>`): it persists, applies to every session, and reloads the watcher.
- **Layering:** an agent's settings are the global ones, then its type's, then this conversation's (main agent only), then its own.
- **What can differ per agent:** `enabled`, the quiet and waiting times, the probe window and its thresholds, `min_gap_secs`, `recheck_cap_secs`, the backoff, `max_checks_per_agent`, `stop_stalled_subagents`. `claude_bin`, `fork_timeout_secs`, `on_stalled` and `model_only_platforms` are global only (the command says so and asks for `--global`).
- The status shows which probe runs on this platform, whether the gate can run, whether the resting check works, each tracked agent with its check count (`3/20 checks ($0.61)`), where its settings differ, and whether it is watched.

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
| `recheck_cap_secs` | 300 | cap on the fork's suggested re-check |
| `min_gap_secs` | 300 | least time between checks of one agent |
| `backoff_factor` | 2 | each further check of the same quiet wait comes this many times later; 1 = no backoff |
| `backoff_max_secs` | 3600 | the gap stops growing here |
| `max_checks_per_agent` | 20 | model checks of one agent per session; 0 = no limit |
| `fork_timeout_secs` | 120 | the fork is killed after this |
| `claude_bin` | `claude` | command that starts the fork |
| `on_stalled` | empty | absolute path of the handler command |
| `stop_stalled_subagents` | false | also stop a subagent judged stalled |
| `model_only_platforms` | false | on Windows and other systems with no probe: watch anyway, every check by the model |

## Limits

- **The probe cannot tell which agent owns a process.** Tool shells are matched to an agent by the command text of its calls; with no match, every tool shell counts. A busy process of another agent can then hide an idle one.
- **Network progress needs `ss` on Linux and `nettop` on macOS.** Both run as your own user and see your own sockets. They cover TCP only. Without them a slow download reads as idle and goes to the model (the safe side).
- **A busy process is not proof of progress.** A spinning loop, or a polling loop that starts a process every few seconds, looks busy. Linux also counts any `read`/`write` bytes, so a Go or Node client that `write`s keepalives on a socket looks busy at any amount. `busy_check_secs` is the backstop.
- **The verdict is a judgement.** The fork weighs the command and what the agent said it expected; a `sleep 900` is not "stalled", and a wait the agent says it chose is `waiting_as_expected`. `unknown` is the answer when it could not check, and is never acted on.
- **Claude Code already moves a subagent's foreground Bash call to the background after 180 s**, so a hung subagent command rarely reaches `quiet_secs`; the resting-agent check covers what remains.
- **Cancelling a turn does not stop a subagent.** The Claude Code plugin API cancels only the main conversation's turn; a subagent is reached with a message or `TaskStop`.
- A subagent's running command is not reachable until its next tool boundary, so a message to a busy subagent arrives late; a resting one is woken within about 2 s.
- The Bash sandbox (bubblewrap) is not tested: a sandboxed call's shell may sit under `bwrap` and be invisible to the probe, which then sends every check to the model.

## Data and removal

- Overrides live in the mod store under `stallwatch.session.<id>` and are dropped two weeks after the session's last use. Two notice flags (`stallwatch.notice.*`) record that a once-per-machine notice was shown.
- Global settings are the plugin's `pluginConfigs` rows in your `settings.json`.
- The fork runs with `--no-session-persistence`: no transcript of it is kept.
- `/plugin uninstall stallwatch@stallwatch` removes it.

## Seeing what it does

`claude --debug-file /tmp/claude.log` records every probe (`stallwatch probe <agent>: idle (nothing moved) ...`) and every verdict (`stallwatch <agent>: <verdict>: <summary>`).

## Layout and tests

```
plugins/stallwatch/
  hooks/register.ts       the hooks: tracks agents, runs the fork, tells the agent
  hooks/state.ts          what is tracked of an agent; when it is looked at; backoff and limit
  hooks/activity.ts       process activity: classify two readings (busy, idle, filtered); parsers
  hooks/probe.ts          reading the host: Linux /proc, ss, stat; macOS ps, helper, nettop, lsof
  hooks/platform.ts       which platform, which engine version
  hooks/config.ts         the settings, global and per agent: layering, ranges
  hooks/command.ts        the /stallwatch command: parsing and answers
  hooks/diagnosis.ts      reading the fork's answer and its cost
  hooks/prompts.ts        the fork's prompt and the message to the agent
  hooks/util.ts           number and text helpers
  scripts/stallwatch-gate.py   the fork's read-only gate (Python 3.8+)
  scripts/darwin-rusage.py     macOS: CPU and disk bytes per process (proc_pid_rusage)
  tests/                  one test file per module, the check-and-tell flow, the gate
tests/host/               the probe against real processes on Linux and macOS
tests/run-all.sh          everything below
.github/workflows/test.yml   CI: the same tests on ubuntu-latest and macos-latest
```

```
claude plugin test plugins/stallwatch                      # TypeScript tests, incl. the flow with a mocked fork
python3 -m unittest discover -s plugins/stallwatch/tests   # the gate
node --experimental-strip-types --import ./tests/host/ts-resolve.mjs --test tests/host/probe.test.mts   # the probe, Node 22.6+
```

None of them logs in or calls a model. The host probe tests start real processes and check the verdict for each: a sleeping process, a reader on a pipe nobody writes to, a download from a local server, a disk write, a CPU loop, `grep` with no match fed by a writer, and a pipeline whose output moves.

## See also

[session-sentinel](https://github.com/cycanics/session-sentinel) finds Claude Code sessions that died (reboot, OOM, `kill -9`) after the fact; stallwatch watches live agents that wait on an idle process.

## License

MIT, see [LICENSE](LICENSE).
