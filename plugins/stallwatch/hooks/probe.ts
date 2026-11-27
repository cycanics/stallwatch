// Reading process activity from the host. The decisions are activity.ts's.
//
// Linux: `ps`, /proc/<pid>/stat and /io, `ss` for TCP bytes received per
// socket, `stat -L` on /proc/<pid>/fd/{0,1} for pipes.
// macOS: `ps`, proc_pid_rusage through a small Python helper for CPU and
// disk bytes, `nettop` for TCP bytes received per socket, `lsof` for pipes.
// macOS keeps no read(2)/write(2) byte counts; see classify().
// Both: the output files the harness keeps for the session's tool calls.

import { classify, parseCounters, parseLsof, parseNettop, parsePipes, parsePs, parseRusage, parseSockets, workProcs } from './activity'
import type { Activity, Counters, FileState, Snap, Thresholds } from './activity'

export type HostKind = 'linux' | 'darwin'

// What a probe needs to know about where it runs, found once.
export type ProbeHost = {
  kind: HostKind
  root: number // pid of the Claude Code process: its tool shells are its children
  tasksDir: string // where the session's tool calls write their output; '' = unknown
  python: string // runs the macOS helper
  helper: string // path of scripts/darwin-rusage.py
}

async function readText($: any, path: string): Promise<string> {
  try {
    const r = await $.fs.read(path)
    return typeof r === 'string' ? r : String(r?.text ?? '')
  } catch {
    return ''
  }
}

async function run($: any, argv: string[], timeoutMs = 5000): Promise<string> {
  try {
    const r = await $.process.run(argv, { timeoutMs })
    return String(r?.stdout ?? '')
  } catch {
    return ''
  }
}

// The pid of the Claude Code process this module runs in: CLAUDE_PID, as a
// command hook gets it; on Linux /proc/self as a fallback. 0 = unknown.
export async function ownPid($: any): Promise<number> {
  try {
    const env = await $.process.hookEnv()
    const n = Number(env?.CLAUDE_PID)
    if (Number.isInteger(n) && n > 1) return n
  } catch {
    /* older engine */
  }
  const n = Number((await readText($, '/proc/self/stat')).split(' ')[0])
  return Number.isInteger(n) && n > 1 ? n : 0
}

// `<tmp>/claude-<uid>/<project>/<session>/tasks`: where the harness keeps
// what each tool call and background task wrote, i.e. what the agent can see
// of it. It sits beside the session's scratchpad; else it is searched for.
export async function findTasksDir($: any, sessionId: string): Promise<string> {
  const exists = async (dir: string) => {
    try {
      await $.fs.list(dir)
      return true
    } catch {
      return false
    }
  }
  try {
    const pad = String((await $.session.info())?.scratchpadDir ?? '')
    if (pad) {
      const dir = pad.replace(/\/+$/, '').replace(/\/[^/]+$/, '') + '/tasks'
      if (await exists(dir)) return dir
    }
  } catch {
    /* no session info */
  }
  if (!sessionId) return ''
  const uid = (await run($, ['id', '-u'])).trim()
  if (!/^\d+$/.test(uid)) return ''
  let tmp = ''
  try {
    tmp = String((await $.env.get('TMPDIR')) ?? '').replace(/\/+$/, '')
  } catch {
    /* no TMPDIR */
  }
  for (const base of [...new Set(['/tmp', '/private/tmp', tmp].filter(Boolean))].map(t => `${t}/claude-${uid}`)) {
    try {
      for (const e of await $.fs.list(base)) {
        if (e.kind !== 'dir') continue
        const dir = `${base}/${e.name}/${sessionId}/tasks`
        if (await exists(dir)) return dir
      }
    } catch {
      /* no such base */
    }
  }
  return ''
}

async function linuxCounters($: any, pids: number[]): Promise<Map<number, Counters>> {
  const procs = new Map<number, Counters>()
  for (const pid of pids) {
    const c = parseCounters(await readText($, `/proc/${pid}/stat`), await readText($, `/proc/${pid}/io`))
    if (c) procs.set(pid, c)
  }
  if (procs.size === 0) return procs
  // network: recv() does not count in rchar, the sockets' own counters do
  const ss = await run($, ['ss', '-tinpH'])
  const net = parseSockets(ss)
  for (const [pid, c] of procs) c.net = net.get(pid) ?? new Map()
  // follow the link: a pipe is a fifo whose inode both ends share
  const paths = [...procs.keys()].flatMap(pid => [`/proc/${pid}/fd/0`, `/proc/${pid}/fd/1`])
  const pipes = parsePipes(await run($, ['stat', '-L', '-c', '%n %i %F', ...paths]))
  for (const [pid, c] of procs) {
    c.inPipe = pipes.get(`/proc/${pid}/fd/0`) ?? ''
    c.outPipe = pipes.get(`/proc/${pid}/fd/1`) ?? ''
  }
  return procs
}

async function darwinCounters($: any, host: ProbeHost, pids: number[]): Promise<Map<number, Counters>> {
  const procs = new Map<number, Counters>()
  if (pids.length === 0) return procs
  const usage = parseRusage(await run($, [host.python, host.helper, ...pids.map(String)]))
  for (const pid of pids) {
    const u = usage.get(pid)
    if (u) procs.set(pid, { cpu: u.cpu, rchar: 0, wchar: 0, disk: u.disk, net: new Map(), inPipe: '', outPipe: '' })
  }
  if (procs.size === 0) return procs
  const net = parseNettop(await run($, ['nettop', '-L', '1', '-n', '-x', '-m', 'tcp', '-J', 'bytes_in'], 10000))
  for (const [pid, c] of procs) c.net = net.get(pid) ?? new Map()
  const pipes = parseLsof(await run($, ['lsof', '-nP', '-a', '-p', [...procs.keys()].join(','), '-d', '0,1', '-F', 'ftdn']))
  for (const [pid, c] of procs) {
    const p = pipes.get(pid)
    c.inPipe = p?.inPipe ?? ''
    c.outPipe = p?.outPipe ?? ''
  }
  return procs
}

export async function takeSnap($: any, host: ProbeHost, match: string[]): Promise<Snap> {
  let procs = new Map<number, Counters>()
  const ps = await run($, ['ps', '-eo', 'pid=,ppid=,args='])
  if (ps) {
    const pids = workProcs(parsePs(ps), host.root, match).map(p => p.pid)
    procs = host.kind === 'linux' ? await linuxCounters($, pids) : await darwinCounters($, host, pids)
  }
  const files = new Map<string, FileState>()
  if (host.tasksDir) {
    try {
      for (const e of await $.fs.list(host.tasksDir)) if (e.kind === 'file') files.set(e.name, { size: e.size, mtimeMs: e.mtimeMs })
    } catch {
      /* the directory is gone */
    }
  }
  return { procs, files, rw: host.kind === 'linux' }
}

// Two readings `windowMs` apart.
export async function probe($: any, host: ProbeHost, match: string[], windowMs: number, t: Thresholds): Promise<Activity> {
  const before = await takeSnap($, host, match)
  await $.clock.sleep(windowMs)
  const after = await takeSnap($, host, match)
  return classify(before, after, t)
}
