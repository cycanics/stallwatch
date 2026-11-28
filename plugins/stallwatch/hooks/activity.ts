// Process activity: what moves beneath a session's tool calls, read from
// /proc, and whether that is enough to leave the checker alone.
// Pure: reading /proc and running commands is probe.ts.

// A process: its pid, its parent, when it started (as `ps -o lstart` says
// it; '' when not known) and its command line.
export type Proc = { pid: number; ppid: number; args: string; start: string }

// A process is known by its pid and start time together: a pid reused
// between two readings is another process.
export function procKey(p: { pid: number; start: string }): string {
  return `${p.pid}@${p.start}`
}

export type Counters = {
  pid?: number // set by the probe; tests that key by pid leave it out
  cpu: number // clock ticks, own and waited-for children
  rchar: number // bytes through read(2) and friends
  wchar: number
  disk: number // bytes the block layer read or wrote for it (mmap and page-cache flushes included)
  net: Map<string, number> // per TCP socket (`local peer`): bytes received so far (recv() is not in rchar)
  inPipe: string // the pipe on stdin (inode, or the pair of ends on macOS), '' = none
  outPipe: string // the pipe on stdout, '' = none
}

export type FileState = { size: number; mtimeMs: number }

// One reading: the processes of the session's tool calls, and the output
// files of its background tasks.
export type Snap = {
  procs: Map<string | number, Counters> // by procKey (or by pid)
  files: Map<string, FileState>
  rw?: boolean // false: the host keeps no read(2)/write(2) byte counts (macOS); rchar and wchar are 0
}

// Why a reading was judged busy: cpu, disk, net, rw (read/write call bytes),
// proc (a process started or ended), file (an output file moved).
export type Reason = 'cpu' | 'disk' | 'net' | 'rw' | 'proc' | 'file'

export type Activity = {
  state: 'none' | 'idle' | 'active' | 'filtered'
  moved: number[] // pids that made progress, started or ended between the readings
  swallowed: { writer: number; reader: number }[] // a pipe reader took bytes and wrote none
  changedFiles: string[] // output files that grew or were written
  reasons: Reason[] // what moved, each once
}

// `ps -ww -eo pid=,ppid=,lstart=,args=`: one process a line, its start as
// five words (`Sat Nov 28 15:49:01 2026`). A line without them (an older
// call, another ps) is read as `pid ppid args`, its start unknown.
export function parsePs(text: string): Proc[] {
  const out: Proc[] = []
  for (const line of text.split('\n')) {
    const w = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line)
    if (w) {
      out.push({ pid: Number(w[1]), ppid: Number(w[2]), start: (w[3] as string).replace(/\s+/g, ' '), args: w[4] ?? '' })
      continue
    }
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), start: '', args: m[3] ?? '' })
  }
  return out
}

// A command as it is compared: whitespace runs collapsed, ends trimmed.
export function normCommand(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

// One shell word from `i` on, its quotes removed: what bash would pass on.
function shellWord(s: string, i: number): string {
  let out = ''
  while (i < s.length && !/\s/.test(s[i] as string)) {
    const ch = s[i] as string
    if (ch === "'") {
      const end = s.indexOf("'", i + 1)
      if (end < 0) return out + s.slice(i + 1)
      out += s.slice(i + 1, end)
      i = end + 1
    } else if (ch === '"') {
      i++
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1] as string)) i++
        out += s[i]
        i++
      }
      i++
    } else if (ch === '\\') {
      out += s[i + 1] ?? ''
      i += 2
    } else {
      out += ch
      i++
    }
  }
  return out
}

// The command a tool shell runs. Claude Code's shells read `<shell> -c
// source <snapshot> ... && eval '<command>' < /dev/null && pwd -P >| <file>`,
// the command single-quoted with each ' written '"'"'. That word, unquoted
// and normalised; for a shell of another form, its arguments after -c.
export function shellCommand(args: string): string {
  const at = args.search(/(^|[\s;&|])eval\s/)
  if (at >= 0) {
    const from = args.indexOf('eval', at) + 4
    const i = from + (/^\s+/.exec(args.slice(from))?.[0].length ?? 0)
    const q = args[i]
    return normCommand(q === "'" || q === '"' ? shellWord(args, i) : args.slice(i))
  }
  const c = /\s-\w*c\s+(.*)$/.exec(args)
  return normCommand(c ? (c[1] as string) : args)
}

// The background task a tool shell writes for: Claude Code points its
// stdout at `<tasks dir>/<id>.output`. '' when it does not.
export function taskIdOf(stdoutPath: string): string {
  return /\/tasks\/([A-Za-z0-9_-]+)\.output$/.exec(String(stdoutPath ?? '').trim())?.[1] ?? ''
}

// What an agent's processes are known by: the ids of the background tasks
// it started (their shells write `<id>.output`) and the commands of its
// running calls and shell tasks.
export type Selection = { taskIds: string[]; commands: string[] }

// Whether a tool shell is one of the selection's: it writes the output file
// of one of its tasks, or it runs one of its commands (the same command, or
// one that starts with or ends with a long enough one: a wrapper may add to
// it).
export function shellSelected(shell: Proc, taskId: string, sel: Selection): boolean {
  if (taskId && sel.taskIds.includes(taskId)) return true
  const c = shellCommand(shell.args)
  if (!c) return false
  return sel.commands.some(m => {
    const n = normCommand(m)
    if (!n) return false
    return c === n || (n.length >= 12 && (c.startsWith(n) || c.endsWith(n)))
  })
}

// A tool call's shell: `<shell> -c ...`, how a session runs each Bash call,
// each background command and each monitor.
export function isToolShell(args: string): boolean {
  return /^(\S*\/)?(bash|sh|zsh|dash|ash)\s+-\w*c\s/.test(args)
}

// The tool shells of the session whose pid is root: its direct children
// that are shells.
export function toolShells(procs: Proc[], root: number): Proc[] {
  return procs.filter(p => p.ppid === root && isToolShell(p.args))
}

// The work processes of the session whose pid is root: the tool shells that
// are its direct children, and everything beneath them. Its other children
// (MCP servers, helpers) make progress of their own and would hide a hung
// command. With a selection, only the shells of the agent being looked at
// (shellSelected; `taskOf` gives each shell's task id by pid), and none when
// none is: another agent's busy process never stands in for this one's.
export function workProcs(procs: Proc[], root: number, sel?: Selection, taskOf: Map<number, string> = new Map()): Proc[] {
  let shells = toolShells(procs, root)
  if (sel) shells = shells.filter(s => shellSelected(s, taskOf.get(s.pid) ?? '', sel))
  const children = new Map<number, Proc[]>()
  for (const p of procs) {
    const list = children.get(p.ppid)
    if (list) list.push(p)
    else children.set(p.ppid, [p])
  }
  const out: Proc[] = []
  const seen = new Set<number>()
  const queue = [...shells]
  while (queue.length > 0) {
    const p = queue.shift() as Proc
    if (seen.has(p.pid)) continue
    seen.add(p.pid)
    out.push(p)
    for (const c of children.get(p.pid) ?? []) queue.push(c)
  }
  return out
}

// `/proc/<pid>/stat` (utime, stime, cutime, cstime are fields 14 to 17) and
// `/proc/<pid>/io`.
export function parseCounters(stat: string, io: string): Counters | undefined {
  const close = stat.lastIndexOf(')')
  if (close < 0) return undefined
  const f = stat.slice(close + 2).split(' ')
  if (f.length < 15) return undefined
  const cpu = [11, 12, 13, 14].reduce((sum, i) => sum + (Number(f[i]) || 0), 0)
  const v: Record<string, number> = { rchar: 0, wchar: 0, read_bytes: 0, write_bytes: 0 }
  for (const line of io.split('\n')) {
    const m = /^(rchar|wchar|read_bytes|write_bytes):\s*(\d+)/.exec(line)
    if (m) v[m[1] as string] = Number(m[2])
  }
  return { cpu, rchar: v.rchar as number, wchar: v.wchar as number, disk: (v.read_bytes as number) + (v.write_bytes as number), net: new Map(), inPipe: '', outPipe: '' }
}

// `stat -L -c '%n %i %F' /proc/<pid>/fd/0 ...`: path, inode, file type; the
// pipes only, as path -> inode.
export function parsePipes(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(\d+)\s+fifo$/.exec(line.trim())
    if (m) out.set(m[1] as string, m[2] as string)
  }
  return out
}

// `ss -tinpH`: a TCP socket is a line `State Recv-Q Send-Q Local Peer users:(("curl",pid=7,fd=3))`
// and a line with its counters (`... bytes_received:N ...`). Per pid, per
// socket (keyed `local peer`): the bytes received. Only what comes in counts
// as progress of what the agent waits for: what a process sends (requests,
// keepalives, heartbeats) says nothing about the answer arriving.
export function parseSockets(text: string): Map<number, Map<string, number>> {
  const out = new Map<number, Map<string, number>>()
  let owners: number[] = []
  let key = ''
  for (const line of text.split('\n')) {
    if (/users:\(/.test(line)) {
      const f = line.trim().split(/\s+/)
      key = `${f[3] ?? ''} ${f[4] ?? ''}`
      owners = [...line.matchAll(/pid=(\d+)/g)].map(m => Number(m[1]))
      continue
    }
    const recv = /bytes_received:(\d+)/.exec(line)
    if (owners.length > 0 && recv) {
      for (const pid of owners) {
        const sockets = out.get(pid) ?? new Map<string, number>()
        sockets.set(key, Number(recv[1]))
        out.set(pid, sockets)
      }
    }
    if (!/^\s/.test(line) || recv) owners = []
  }
  return out
}

// Bytes received since the first reading, over the sockets both readings
// know, plus what a socket opened in between has received: a connection that
// closed or opened is not progress by itself.
export function receivedSince(prev: Map<string, number>, cur: Map<string, number>): number {
  let sum = 0
  for (const [sock, bytes] of cur) {
    const before = prev.get(sock)
    sum += before === undefined ? bytes : Math.max(0, bytes - before)
  }
  return sum
}

// Progress below these between two readings is not progress: a few ticks of
// housekeeping, a log flushed to disk, a heartbeat on a socket.
export type Thresholds = {
  minCpuTicks: number // clock ticks, 100 = 1 s
  minDiskBytes: number // block-layer bytes read plus written
  minNetBytes: number // TCP payload bytes received
}

// Compares two readings. A process moved when its CPU ticks, its block-layer
// bytes or the bytes its TCP sockets received rose by their thresholds, or
// its read(2) or write(2) bytes changed at all (a script printing one line a
// second is alive), or it started or ended in between (a loop running short
// commands). An output file moved when it grew or was written: the agent can
// see that.
//
// A swallow is judged on the reading side: a process whose stdin is a pipe
// fed by another process of the set read bytes and wrote none (a grep with
// no match, a sort waiting for its end), so what the first stage prints
// never reaches whoever waits for the last. The writer's own counters are
// not used: a writer that moves data with splice does not count it as
// written. Where the host keeps no read/write byte counts (macOS), what a
// stage read and wrote is not known: the last stage of a pipeline whose
// stages are working counts as a swallow. That sends a quiet pipeline to the
// model rather than calling it busy; an output file that moves still wins.
export function classify(prev: Snap, cur: Snap, t: Thresholds): Activity {
  const a: Activity = { state: 'none', moved: [], swallowed: [], changedFiles: [], reasons: [] }
  const why = (r: Reason) => {
    if (!a.reasons.includes(r)) a.reasons.push(r)
  }
  for (const [name, f] of cur.files) {
    const p = prev.files.get(name)
    if (!p || p.size !== f.size || p.mtimeMs !== f.mtimeMs) a.changedFiles.push(name)
  }
  if (a.changedFiles.length > 0) why('file')
  if (cur.procs.size === 0 && prev.procs.size === 0) {
    if (a.changedFiles.length > 0) a.state = 'active'
    return a
  }
  a.state = 'idle'
  const rw = cur.rw !== false && prev.rw !== false
  const pidOf = (key: string | number, c: Counters) => c.pid ?? (typeof key === 'number' ? key : Number(String(key).split('@')[0]))
  for (const [key, c] of prev.procs) {
    if (!cur.procs.has(key)) {
      a.moved.push(pidOf(key, c))
      why('proc')
    }
  }
  const feeds = new Map<string, number>() // pipe -> lowest pid writing into it
  const read = new Set<string>() // pipes some process of the set reads
  for (const [key, c] of cur.procs) {
    const pid = pidOf(key, c)
    if (c.inPipe !== '') read.add(c.inPipe)
    if (c.outPipe === '') continue
    const w = feeds.get(c.outPipe)
    if (w === undefined || pid < w) feeds.set(c.outPipe, pid)
  }
  const busy = new Set<number>()
  for (const [key, c] of cur.procs) {
    const pid = pidOf(key, c)
    const p = prev.procs.get(key)
    if (!p) {
      a.moved.push(pid)
      why('proc')
      continue
    }
    const moved: Reason[] = []
    if (c.cpu - p.cpu >= t.minCpuTicks) moved.push('cpu')
    if (Math.abs(c.disk - p.disk) >= t.minDiskBytes) moved.push('disk')
    if (receivedSince(p.net, c.net) >= t.minNetBytes) moved.push('net')
    if (rw && (c.rchar !== p.rchar || c.wchar !== p.wchar)) moved.push('rw') // pipes, files, ttys, any amount
    if (moved.length > 0) {
      a.moved.push(pid)
      busy.add(pid)
      moved.forEach(why)
    }
  }
  for (const [key, c] of cur.procs) {
    const pid = pidOf(key, c)
    const p = prev.procs.get(key)
    const writer = c.inPipe !== '' ? feeds.get(c.inPipe) : undefined
    if (!p || writer === undefined || writer === pid) continue
    const swallowed = rw
      ? c.rchar !== p.rchar && c.wchar === p.wchar
      : (c.outPipe === '' || !read.has(c.outPipe)) && (busy.has(pid) || busy.has(writer))
    if (swallowed) a.swallowed.push({ writer, reader: pid })
  }
  if (a.moved.length > 0 || a.changedFiles.length > 0) a.state = 'active'
  if (a.swallowed.length > 0 && a.changedFiles.length === 0) a.state = 'filtered'
  return a
}

// The checker is left alone while the processes are busy and the output (where
// there is a file to show it) is moving: that agent is waiting on work that
// is going on. Idle, nothing, or a pipe that swallows its input: look.
export function needsFork(a: Activity): boolean {
  return a.state !== 'active'
}

// macOS: `nettop -L 1 -n -x -m tcp -J bytes_in`, CSV. The header names the
// columns; the row's name is the column whose header is empty (the first
// with -J, the second after `time` without). A process row names it as
// `<name>.<pid>`; the rows of its sockets follow, each named
// `tcp4 <local><-><peer>` (or tcp6). Per pid, per socket: bytes received.
export function parseNettop(text: string): Map<number, Map<string, number>> {
  const out = new Map<number, Map<string, number>>()
  let col = -1
  let nameCol = 1
  let pid = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const f = line.split(',')
    const at = f.indexOf('bytes_in')
    if (at >= 0) {
      col = at
      nameCol = Math.max(0, f.findIndex(h => h.trim() === ''))
      pid = 0
      continue
    }
    if (col < 0) continue
    const name = (f[nameCol] ?? '').trim()
    if (name.includes('<->')) {
      const raw = (f[col] ?? '').trim()
      const bytes = Number(raw)
      if (pid > 0 && raw !== '' && Number.isFinite(bytes)) {
        const sockets = out.get(pid) ?? new Map<string, number>()
        sockets.set(name.replace(/^\S+\s+/, ''), bytes)
        out.set(pid, sockets)
      }
      continue
    }
    const m = /\.(\d+)$/.exec(name)
    pid = m ? Number(m[1]) : 0
  }
  return out
}

// macOS: `lsof -nP -a -p <pids> -d 0,1 -F ftdn`. Per pid, the pipe on its
// stdin and on its stdout. An anonymous pipe end shows its own address
// (field d) and its peer's (field n, `->0x...`): both ends of one pipe give
// the same pair. A named pipe (FIFO) is known by its path.
export function parseLsof(text: string): Map<number, { inPipe: string; outPipe: string }> {
  const out = new Map<number, { inPipe: string; outPipe: string }>()
  let pid = 0
  let file: { fd: string; type: string; dev: string; name: string } | undefined
  const flush = () => {
    if (!file || pid <= 0 || (file.fd !== '0' && file.fd !== '1')) return
    let key = ''
    if (file.type === 'PIPE') {
      const peer = file.name.replace(/^->/, '')
      key = file.dev && peer ? 'pipe:' + [file.dev, peer].sort().join('|') : ''
    } else if (file.type === 'FIFO' && file.name) key = 'fifo:' + file.name
    if (!key) return
    const e = out.get(pid) ?? { inPipe: '', outPipe: '' }
    if (file.fd === '0') e.inPipe = key
    else e.outPipe = key
    out.set(pid, e)
  }
  for (const line of text.split('\n')) {
    if (!line) continue
    const tag = line[0]
    const v = line.slice(1)
    if (tag === 'p') {
      flush()
      file = undefined
      pid = Number(v) || 0
    } else if (tag === 'f') {
      flush()
      file = { fd: v, type: '', dev: '', name: '' }
    } else if (file && tag === 't') file.type = v
    else if (file && tag === 'd') file.dev = v
    else if (file && tag === 'n') file.name = v
  }
  flush()
  return out
}

// macOS: `lsof -nP -a -p <pids> -d 1 -F pn`: per pid, the name of its
// stdout (a tool shell's is its task's output file).
export function parseLsofNames(text: string): Map<number, string> {
  const out = new Map<number, string>()
  let pid = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1)) || 0
    else if (line.startsWith('n') && pid > 0 && !out.has(pid)) out.set(pid, line.slice(1))
  }
  return out
}

// Linux: `find <paths> -maxdepth 0 -printf '%p\t%l\n'`: each /proc/<pid>/fd/1
// and where it points.
export function parseFdLinks(text: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const line of text.split('\n')) {
    const m = /^\/proc\/(\d+)\/fd\/\d+\t(.*)$/.exec(line)
    if (m) out.set(Number(m[1]), m[2] as string)
  }
  return out
}

// macOS: the helper's lines `<pid> <cpu ticks> <disk bytes>`.
export function parseRusage(text: string): Map<number, { cpu: number; disk: number }> {
  const out = new Map<number, { cpu: number; disk: number }>()
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (m) out.set(Number(m[1]), { cpu: Number(m[2]), disk: Number(m[3]) })
  }
  return out
}
