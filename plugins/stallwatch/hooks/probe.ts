// Reading process activity from the host. The decisions are activity.ts's.
//
// Linux: `ps`, /proc/<pid>/stat and /io, `ss` for TCP bytes received per
// socket, `stat -L` on /proc/<pid>/fd/{0,1} for pipes.
// macOS: `ps`, proc_pid_rusage through a small Python helper for CPU and
// disk bytes, `nettop` for TCP bytes received per socket, `lsof` for pipes.
// macOS keeps no read(2)/write(2) byte counts; see classify().
// Both: the output files the harness keeps for the session's tool calls,
// and where each tool shell's stdout points (`find -printf %l` on
// /proc/<pid>/fd/1, `lsof -d 1`): its task's output file.

import { classify, parseCounters, parseFdLinks, parseLsof, parseLsofNames, parseNettop, parsePipes, parsePs, parseRusage, parseSockets, procKey, taskIdOf, toolShells, workProcs } from './activity'
import type { Activity, Counters, FileState, Proc, Selection, Snap, Thresholds } from './activity'

export type HostKind = 'linux' | 'darwin'

// What a probe needs to know about where it runs, found once.
export type ProbeHost = {
  kind: HostKind
  root: number // pid of the Claude Code process: its tool shells are its children
  tasksDir: string // where the session's tool calls write their output; '' = unknown
  python: string // runs the macOS helper, with -I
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

async function run($: any, argv: string[], timeoutMs = 5000, env?: Record<string, string>): Promise<string> {
  try {
    const r = await $.process.run(argv, env ? { timeoutMs, env } : { timeoutMs })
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
  // beside the scratchpad, made by the harness with the first task: taken
  // even before it exists, so a probe at the start of a session sees it
  try {
    const pad = String((await $.session.info())?.scratchpadDir ?? '')
    if (pad) return pad.replace(/\/+$/, '').replace(/\/[^/]+$/, '') + '/tasks'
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
    if (c) procs.set(pid, { ...c, pid })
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
  // isolated, as the gate: no PYTHON* variable or file beside the helper changes what runs
  const usage = parseRusage(await run($, [host.python, '-I', host.helper, ...pids.map(String)]))
  for (const pid of pids) {
    const u = usage.get(pid)
    if (u) procs.set(pid, { pid, cpu: u.cpu, rchar: 0, wchar: 0, disk: u.disk, net: new Map(), inPipe: '', outPipe: '' })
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

// Where each tool shell's stdout goes: its task's output file, whose id
// ties the shell to the call that started it.
async function shellTasks($: any, host: ProbeHost, shells: Proc[]): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  if (shells.length === 0) return out
  const paths =
    host.kind === 'linux'
      ? parseFdLinks(await run($, ['find', ...shells.map(p => `/proc/${p.pid}/fd/1`), '-maxdepth', '0', '-printf', '%p\t%l\n']))
      : parseLsofNames(await run($, ['lsof', '-nP', '-a', '-p', shells.map(p => p.pid).join(','), '-d', '1', '-F', 'pn']))
  for (const [pid, path] of paths) {
    const id = taskIdOf(path)
    if (id) out.set(pid, id)
  }
  return out
}

// One reading. With a selection, only the agent's own: the tool shells it
// started (by task id or command) and everything beneath them, and the
// output files of its tasks and of those shells. Without one, every tool
// shell and output file of the session.
export async function takeSnap($: any, host: ProbeHost, sel?: Selection): Promise<Snap> {
  const procs = new Map<string, Counters>()
  const taskIds = new Set(sel?.taskIds ?? [])
  const ps = await run($, ['ps', '-ww', '-eo', 'pid=,ppid=,lstart=,args='], 5000, { LC_ALL: 'C' })
  if (ps) {
    const all = parsePs(ps)
    const taskOf = await shellTasks($, host, toolShells(all, host.root))
    const work = workProcs(all, host.root, sel, taskOf)
    for (const p of work) if (taskOf.has(p.pid)) taskIds.add(taskOf.get(p.pid) as string)
    const pids = work.map(p => p.pid)
    const counters = host.kind === 'linux' ? await linuxCounters($, pids) : await darwinCounters($, host, pids)
    for (const p of work) {
      const c = counters.get(p.pid)
      if (c) procs.set(procKey(p), c)
    }
  }
  const files = new Map<string, FileState>()
  if (host.tasksDir) {
    try {
      for (const e of await $.fs.list(host.tasksDir)) {
        if (e.kind !== 'file') continue
        if (sel && !taskIds.has(String(e.name).replace(/\.output$/, ''))) continue
        files.set(e.name, { size: e.size, mtimeMs: e.mtimeMs })
      }
    } catch {
      /* the directory is gone, or not made yet */
    }
  }
  return { procs, files, rw: host.kind === 'linux' }
}

// Two readings `windowMs` apart.
export async function probe($: any, host: ProbeHost, sel: Selection | undefined, windowMs: number, t: Thresholds): Promise<Activity> {
  const before = await takeSnap($, host, sel)
  await $.clock.sleep(windowMs)
  const after = await takeSnap($, host, sel)
  return classify(before, after, t)
}
