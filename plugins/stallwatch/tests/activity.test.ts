import { expect, test } from 'claude-code/testing'
import { classify, isToolShell, needsFork, parseCounters, parseFdLinks, parseLsof, parseLsofNames, parseNettop, parsePipes, parsePs, parseRusage, parseSockets, procKey, receivedSince, shellCommand, shellSelected, taskIdOf, workProcs } from '../hooks/activity'
import type { Counters, FileState, Snap } from '../hooks/activity'

const t = { minCpuTicks: 5, minDiskBytes: 4096, minNetBytes: 1024 }
const c = (cpu: number, rchar: number, wchar: number, inPipe = 0, outPipe = 0, disk = 0, net: [string, number][] = []): Counters => ({ cpu, rchar, wchar, disk, net: new Map(net), inPipe: inPipe ? String(inPipe) : '', outPipe: outPipe ? String(outPipe) : '' })
const snap = (procs: [number, Counters][], files: [string, FileState][] = []): Snap => ({ procs: new Map(procs), files: new Map(files) })

test('ps lines are read, and only a tool call shell counts as one', async () => {
  const procs = parsePs('  100     1 claude --permission-mode x\n  200   100 /bin/bash -c source /snap.sh && eval \'sleep 9\'\n  201   200 sleep 9\n  300   100 npm exec @playwright/mcp@latest\n')
  expect(procs.map(p => p.pid)).toEqual([100, 200, 201, 300])
  expect(isToolShell('/bin/bash -c source x')).toBe(true)
  expect(isToolShell('sh -lc ls')).toBe(true)
  expect(isToolShell('bash script.sh')).toBe(false)
  expect(isToolShell('node server.js')).toBe(false)
})

test('the work set is the tool shells beneath the session and what runs under them, not its helpers', async () => {
  const procs = parsePs('100 1 claude\n200 100 /bin/bash -c eval one\n201 200 yes\n202 200 grep -v y\n300 100 npm exec mcp\n301 300 node mcp.js\n')
  expect(workProcs(procs, 100).map(p => p.pid).sort()).toEqual([200, 201, 202])
})

test('with a selection, only the shells of that agent are looked at, and none when none is its', async () => {
  const procs = parsePs('100 1 claude\n200 100 /bin/bash -c eval python3 a.py\n201 200 python3 a.py\n210 100 /bin/bash -c eval python3 b.py\n211 210 python3 b.py\n')
  expect(workProcs(procs, 100, { taskIds: [], commands: ['python3 b.py'] }).map(p => p.pid).sort()).toEqual([210, 211])
  expect(workProcs(procs, 100, { taskIds: [], commands: ['no such command'] }).length).toBe(0) // another agent's busy shell never stands in
  expect(workProcs(procs, 100, { taskIds: ['bx1'], commands: [] }, new Map([[200, 'bx1']])).map(p => p.pid).sort()).toEqual([200, 201])
  expect(workProcs(procs, 100).length).toBe(4) // no selection: every tool shell
})

// What Claude Code runs for a Bash call, as `ps -ww` shows it (review finding P2).
const WRAPPED = (inner: string) =>
  `/bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1-x.sh 2>/dev/null || true && \\builtin shopt -u extglob 2>/dev/null || true && eval ${inner} < /dev/null && pwd -P >| /tmp/claude-7a06-cwd`

test("a tool shell's command is read back from Claude Code's eval wrapper: unescaped and normalised", async () => {
  expect(shellCommand(WRAPPED(`'sleep 9'`))).toBe('sleep 9')
  // each ' of the command is written '"'"' inside the single quotes
  const cmd = `python3 -c 'print(1)'  &&  grep -E "a|b" x`
  const quoted = "'" + cmd.replace(/'/g, `'"'"'`) + "'"
  expect(shellCommand(WRAPPED(quoted))).toBe(`python3 -c 'print(1)' && grep -E "a|b" x`)
  // newlines and runs of spaces collapse on both sides
  const multi = 'for i in 1 2; do\n  echo $i\ndone'
  expect(shellCommand(WRAPPED("'" + multi + "'"))).toBe('for i in 1 2; do echo $i done')
  expect(shellCommand('/bin/bash -c eval cat < /tmp/fifo')).toBe('cat < /tmp/fifo')
  expect(shellCommand('/bin/zsh -c ls -la')).toBe('ls -la')
  const shell = { pid: 7, ppid: 1, start: '', args: WRAPPED(quoted) }
  expect(shellSelected(shell, '', { taskIds: [], commands: [cmd] })).toBe(true)
  expect(shellSelected(shell, '', { taskIds: [], commands: ['python3'] })).toBe(false) // a short text is not a match
  expect(shellSelected(shell, 'b1', { taskIds: ['b1'], commands: [] })).toBe(true)
  expect(shellSelected(shell, 'b2', { taskIds: ['b1'], commands: [] })).toBe(false)
})

test('a shell is tied to its task by where its stdout goes', async () => {
  expect(taskIdOf('/tmp/claude-1000/-home-u/sess/tasks/brnh22m8j.output')).toBe('brnh22m8j')
  expect(taskIdOf('/dev/pts/3')).toBe('')
  expect([...parseFdLinks('/proc/12/fd/1\t/tmp/x/tasks/b1.output\n/proc/13/fd/1\tpipe:[55]\n').entries()]).toEqual([[12, '/tmp/x/tasks/b1.output'], [13, 'pipe:[55]']])
  expect([...parseLsofNames('p12\nf1\nn/private/tmp/x/tasks/b1.output\np13\nf1\nn->0xabc\n').entries()]).toEqual([[12, '/private/tmp/x/tasks/b1.output'], [13, '->0xabc']])
})

test('ps with start times: a pid reused between two readings is another process (review finding P3)', async () => {
  const [p] = parsePs('  201   200 Sat Nov 28 15:49:01 2026 sleep 9\n')
  expect(p).toEqual({ pid: 201, ppid: 200, start: 'Sat Nov 28 15:49:01 2026', args: 'sleep 9' })
  const [q] = parsePs('  201   200 Sat Nov  8 05:09:01 2026 /bin/bash -c eval x\n')
  expect(q?.start).toBe('Sat Nov 8 05:09:01 2026')
  expect(q?.args).toBe('/bin/bash -c eval x')
  const before = new Map([[procKey({ pid: 5, start: 'A' }), { ...c(5, 5, 5), pid: 5 }]])
  const after = new Map([[procKey({ pid: 5, start: 'B' }), { ...c(5, 5, 5), pid: 5 }]])
  const a = classify({ procs: before, files: new Map() }, { procs: after, files: new Map() }, t)
  expect(a.state).toBe('active') // one ended, one started: not the same idle process
  expect(a.reasons).toEqual(['proc'])
  expect(a.moved).toEqual([5, 5])
})

test('cpu ticks include the children a shell has waited for, io bytes are read', async () => {
  const stat = '123 (a (b) c) S 1 1 1 0 -1 4194304 10 20 0 0 7 3 5 2 20 0 1 0 100 1 1 18446744073709551615'
  const k = parseCounters(stat, 'rchar: 4096\nwchar: 21\nsyscr: 3\n')
  expect(k).toEqual({ cpu: 17, rchar: 4096, wchar: 21, disk: 0, net: new Map(), inPipe: '', outPipe: '' })
  expect(parseCounters(stat, 'rchar: 1\nwchar: 2\nread_bytes: 4096\nwrite_bytes: 8192\n')?.disk).toBe(12288)
  expect(parseCounters('garbage', '')).toBeUndefined()
})

test('only pipes are taken from stat -L output', async () => {
  const m = parsePipes('/proc/5/fd/0 1234 fifo\n/proc/5/fd/1 99 regular file\n/proc/6/fd/1 1234 fifo\n')
  expect([...m.entries()]).toEqual([['/proc/5/fd/0', '1234'], ['/proc/6/fd/1', '1234']])
})

test('nothing beneath, and nothing written, is none', async () => {
  expect(classify(snap([]), snap([]), t).state).toBe('none')
})

test('processes that did not move are idle: the agent waits on something that has gone idle', async () => {
  const a = classify(snap([[1, c(5, 5, 5)]]), snap([[1, c(6, 5, 5)]]), t)
  expect(a.state).toBe('idle') // one tick is below the threshold
  expect(needsFork(a)).toBe(true)
})

test('cpu progress, io, or a process starting or ending is activity, and then the fork is left alone', async () => {
  expect(classify(snap([[1, c(5, 5, 5)]]), snap([[1, c(10, 5, 5)]]), t).state).toBe('active')
  expect(classify(snap([[1, c(5, 5, 5)]]), snap([[1, c(5, 5, 6)]]), t).state).toBe('active')
  expect(classify(snap([[1, c(5, 5, 5)]]), snap([[1, c(5, 5, 5)], [2, c(0, 0, 0)]]), t).state).toBe('active')
  expect(classify(snap([[1, c(5, 5, 5)], [2, c(0, 0, 0)]]), snap([[1, c(5, 5, 5)]]), t).state).toBe('active')
  expect(needsFork(classify(snap([[1, c(5, 5, 5)]]), snap([[1, c(10, 5, 5)]]), t))).toBe(false)
})

test('an output file that grew shows output the agent can see', async () => {
  const a = classify(snap([[1, c(5, 5, 5)]], [['b1.output', { size: 10, mtimeMs: 1 }]]), snap([[1, c(5, 5, 5)]], [['b1.output', { size: 20, mtimeMs: 2 }]]), t)
  expect(a.state).toBe('active')
  expect(a.changedFiles).toEqual(['b1.output'])
})

test('a pipe reader that took bytes and wrote none swallows the output: look', async () => {
  const prev = snap([[10, c(1, 0, 10, 0, 7)], [11, c(1, 10, 0, 7, 0)]])
  const cur = snap([[10, c(2, 0, 10, 0, 7)], [11, c(2, 90, 0, 7, 0)]]) // the writer counts nothing: splice
  const a = classify(prev, cur, t)
  expect(a.state).toBe('filtered')
  expect(a.swallowed).toEqual([{ writer: 10, reader: 11 }])
  expect(needsFork(a)).toBe(true)
})

test('a file that shows output beats a pipe that swallows: the agent sees something', async () => {
  const f = (n: number): [string, FileState][] => [['b.output', { size: n, mtimeMs: n }]]
  const a = classify(snap([[10, c(1, 0, 10, 0, 7)], [11, c(1, 10, 0, 7, 0)]], f(1)), snap([[10, c(2, 0, 10, 0, 7)], [11, c(2, 90, 0, 7, 0)]], f(2)), t)
  expect(a.state).toBe('active')
})

test('the lowest pid is the writer when children share its stdout', async () => {
  const prev = snap([[30, c(1, 0, 0, 0, 7)], [10, c(1, 0, 0, 0, 7)], [11, c(1, 10, 0, 7, 0)]])
  const cur = snap([[30, c(1, 0, 0, 0, 7)], [10, c(1, 0, 0, 0, 7)], [11, c(2, 90, 0, 7, 0)]])
  expect(classify(prev, cur, t).swallowed).toEqual([{ writer: 10, reader: 11 }])
})

test('per socket, only what was received is taken from ss output', async () => {
  const ss = [
    'ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 users:(("curl",pid=7,fd=3))',
    '\t cubic wscale:10,10 bytes_sent:100 bytes_acked:100 segs_out:4', // only sending: nothing
    'ESTAB 0 0 127.0.0.1:2 127.0.0.1:1 users:(("curl",pid=7,fd=4),("curl",pid=8,fd=4))',
    '\t cubic bytes_acked:1 bytes_received:4096 segs_in:5',
    'ESTAB 0 0 203.0.113.5:3 198.51.100.9:443 users:(("curl",pid=7,fd=5))',
    '\t cubic bytes_sent:10 bytes_received:300',
    'ESTAB 0 0 127.0.0.1:3 127.0.0.1:4',
    '\t cubic bytes_received:999', // no visible owner: nobody's
  ].join('\n')
  const m = parseSockets(ss)
  expect([...(m.get(7) ?? new Map()).entries()]).toEqual([['127.0.0.1:2 127.0.0.1:1', 4096], ['203.0.113.5:3 198.51.100.9:443', 300]])
  expect([...(m.get(8) ?? new Map()).entries()]).toEqual([['127.0.0.1:2 127.0.0.1:1', 4096]])
  expect(m.size).toBe(2)
})

test('received bytes are counted per socket: a socket closing or opening is not progress by itself', async () => {
  const a = new Map([['s1', 5000], ['s2', 100]])
  expect(receivedSince(a, new Map([['s1', 5000], ['s2', 100]]))).toBe(0)
  expect(receivedSince(a, new Map([['s1', 5000]]))).toBe(0) // s2 closed: the total fell, nothing arrived
  expect(receivedSince(a, new Map([['s1', 6000], ['s2', 100]]))).toBe(1000)
  expect(receivedSince(a, new Map([['s1', 5000], ['s3', 700]]))).toBe(700) // a new socket: what it has received
  expect(receivedSince(a, new Map([['s2', 100]]))).toBe(0) // s1 closed, a total that fell must not hide s2
  expect(receivedSince(new Map([['s1', 9000], ['s2', 0]]), new Map([['s2', 50]]))).toBe(50)
})

test('cpu, disk and network each have a threshold; read and write calls count at any amount', async () => {
  const idle = snap([[1, c(5, 5, 5)]])
  const net = (n: number) => snap([[1, c(5, 5, 5, 0, 0, 0, [['s', n]])]])
  expect(classify(snap([[1, c(5, 5, 5, 0, 0, 0, [['s', 0]])]]), net(1023), t).state).toBe('idle') // a heartbeat
  expect(classify(snap([[1, c(5, 5, 5, 0, 0, 0, [['s', 0]])]]), net(1024), t).state).toBe('active') // a trickle
  expect(classify(idle, snap([[1, c(5, 5, 5, 0, 0, 4095)]]), t).state).toBe('idle') // a log flushed
  expect(classify(idle, snap([[1, c(5, 5, 5, 0, 0, 4096)]]), t).state).toBe('active') // an mmap write
  expect(classify(idle, snap([[1, c(9, 5, 5)]]), t).state).toBe('idle') // 4 ticks
  expect(classify(idle, snap([[1, c(5, 5, 6)]]), t).state).toBe('active') // one byte written: a script printing a line
})

test('each kind of movement is named once in the reasons', async () => {
  const a = classify(snap([[1, c(5, 5, 5)], [2, c(0, 0, 0)]]), snap([[1, c(50, 6, 5, 0, 0, 9000)], [3, c(0, 0, 0)]], [['x.output', { size: 1, mtimeMs: 1 }]]), t)
  expect(a.reasons.sort()).toEqual(['cpu', 'disk', 'file', 'proc', 'rw'])
})

// macOS: no read(2)/write(2) byte counts
const mac = (procs: [number, Counters][], files: [string, FileState][] = []): Snap => ({ ...snap(procs, files), rw: false })

test('without read/write counters, the counters that stay at 0 say nothing', async () => {
  expect(classify(mac([[1, c(5, 0, 0)]]), mac([[1, c(6, 0, 0)]]), t).state).toBe('idle')
  expect(classify(mac([[1, c(5, 0, 0)]]), mac([[1, c(50, 0, 0)]]), t).state).toBe('active')
})

test('without read/write counters, the last stage of a working pipeline is a swallow unless output moves', async () => {
  // writer 10 -> pipe p -> reader 11, whose stdout is the output file (no pipe)
  const prev = mac([[10, c(1, 0, 0, 0, 7)], [11, c(1, 0, 0, 7, 0)]])
  const cur = mac([[10, c(90, 0, 0, 0, 7)], [11, c(40, 0, 0, 7, 0)]])
  const a = classify(prev, cur, t)
  expect(a.state).toBe('filtered')
  expect(a.swallowed).toEqual([{ writer: 10, reader: 11 }])
  const f = (n: number): [string, FileState][] => [['b.output', { size: n, mtimeMs: n }]]
  expect(classify(mac([[10, c(1, 0, 0, 0, 7)], [11, c(1, 0, 0, 7, 0)]], f(1)), mac([[10, c(90, 0, 0, 0, 7)], [11, c(40, 0, 0, 7, 0)]], f(2)), t).state).toBe('active')
  // a middle stage that feeds another process of the set is not judged: only the last one is
  const mid = classify(mac([[10, c(1, 0, 0, 0, 7)], [11, c(1, 0, 0, 7, 8)], [12, c(1, 0, 0, 8, 0)]]), mac([[10, c(90, 0, 0, 0, 7)], [11, c(40, 0, 0, 7, 8)], [12, c(1, 0, 0, 8, 0)]]), t)
  expect(mid.swallowed).toEqual([{ writer: 11, reader: 12 }])
  // nothing working in the pipeline: idle, not filtered
  expect(classify(mac([[10, c(1, 0, 0, 0, 7)], [11, c(1, 0, 0, 7, 0)]]), mac([[10, c(1, 0, 0, 0, 7)], [11, c(1, 0, 0, 7, 0)]]), t).state).toBe('idle')
})

test('nettop CSV: per process, per socket, the bytes received', async () => {
  const text = [
    'time,,bytes_in,',
    '12:00:00.000001,launchd.1,0,',
    '12:00:00.000002,curl.4242,70000,',
    '12:00:00.000003,tcp4 127.0.0.1:50123<->127.0.0.1:8080,65536,',
    '12:00:00.000004,tcp6 ::1.50124<->::1.8080,4464,',
    '12:00:00.000005,node.77,9,',
    '12:00:00.000006,tcp4 127.0.0.1:8080<->127.0.0.1:50123,9,',
  ].join('\n')
  const m = parseNettop(text)
  expect([...(m.get(4242) ?? new Map()).entries()]).toEqual([['127.0.0.1:50123<->127.0.0.1:8080', 65536], ['::1.50124<->::1.8080', 4464]])
  expect([...(m.get(77) ?? new Map()).entries()]).toEqual([['127.0.0.1:8080<->127.0.0.1:50123', 9]])
  expect(m.has(1)).toBe(false)
  expect(parseNettop('garbage\n').size).toBe(0)
  // with -J the time column is left out: the name comes first (as macos-latest prints it)
  const j = parseNettop([',bytes_in,', 'launchd.1,0,', 'tcp6 *.22<->*.*,,', 'curl.4242,70000,', 'tcp4 127.0.0.1:50123<->127.0.0.1:8080,65536,'].join('\n'))
  expect([...(j.get(4242) ?? new Map()).entries()]).toEqual([['127.0.0.1:50123<->127.0.0.1:8080', 65536]])
  expect([...(j.get(1) ?? new Map()).entries()]).toEqual([]) // a listening socket with no count
})

test('lsof -F: both ends of an anonymous pipe give the same key, a named pipe its path', async () => {
  const text = ['p10', 'f0', 'tCHR', 'n/dev/null', 'f1', 'tPIPE', 'd0xaaa', 'n->0xbbb', 'p11', 'f0', 'tPIPE', 'd0xbbb', 'n->0xaaa', 'f1', 'tREG', 'n/tmp/x.output', 'p12', 'f0', 'tFIFO', 'n/tmp/fifo'].join('\n')
  const m = parseLsof(text)
  expect(m.get(10)).toEqual({ inPipe: '', outPipe: 'pipe:0xaaa|0xbbb' })
  expect(m.get(11)).toEqual({ inPipe: 'pipe:0xaaa|0xbbb', outPipe: '' })
  expect(m.get(12)).toEqual({ inPipe: 'fifo:/tmp/fifo', outPipe: '' })
})

test('the macOS helper prints pid, ticks, disk bytes', async () => {
  const m = parseRusage('12 340 4096\nnoise\n13 0 0\n')
  expect(m.get(12)).toEqual({ cpu: 340, disk: 4096 })
  expect(m.get(13)).toEqual({ cpu: 0, disk: 0 })
  expect(m.size).toBe(2)
})
