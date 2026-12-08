// The probe against real processes on this host (Linux or macOS): each test
// starts a tool shell the way Claude Code does (`bash -c ...`, a child of the
// probing process, stdout into a task output file), probes it with the
// plugin's own code, and checks the verdict.
//
//   node --experimental-strip-types --import ./tests/host/ts-resolve.mjs --test tests/host/probe.test.mts

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { probe, takeSnap } from '../../plugins/stallwatch/hooks/probe.ts'
import type { ProbeHost } from '../../plugins/stallwatch/hooks/probe.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../../plugins/stallwatch')
const KIND = process.platform === 'darwin' ? 'darwin' : 'linux'
if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('the probe runs on Linux and macOS only')

// A work directory on a real disk (a tmpfs /tmp counts no block-layer bytes).
const WORK = fs.mkdtempSync(path.join(HERE, '.work-'))
const TASKS = path.join(WORK, 'tasks')
fs.mkdirSync(TASKS)
after(() => fs.rmSync(WORK, { recursive: true, force: true }))

const WINDOW_MS = Number(process.env.PROBE_WINDOW_MS ?? 4000)
const T = { minCpuTicks: 5, minDiskBytes: 4096, minNetBytes: 1024 }
const host: ProbeHost = { kind: KIND, root: process.pid, tasksDir: TASKS, python: 'python3', helper: path.join(PLUGIN, 'scripts/darwin-rusage.py') }

// `$` as the engine gives it, on the real host.
const $ = {
  fs: {
    read: async (p: string) => fs.readFileSync(p, 'utf8'),
    list: async (d: string) =>
      fs.readdirSync(d, { withFileTypes: true }).map(e => {
        const st = fs.statSync(path.join(d, e.name))
        return { name: e.name, kind: e.isDirectory() ? 'dir' : 'file', size: st.size, mtimeMs: st.mtimeMs }
      }),
  },
  process: {
    run: (argv: string[], init: { timeoutMs?: number; env?: Record<string, string> } = {}) =>
      new Promise((resolve, reject) => {
        execFile(argv[0] as string, argv.slice(1), { timeout: init.timeoutMs ?? 30000, maxBuffer: 1 << 26, env: { ...process.env, ...init.env } }, (err: any, stdout, stderr) => {
          if (err && typeof err.code === 'string') return reject(err) // could not start
          resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })
        })
      }),
  },
  clock: { sleep: (ms: number) => new Promise(r => setTimeout(r, ms)) },
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// A tool shell: `bash -c '<script>; :'` (the trailing `:` keeps bash from
// exec'ing a lone command, as Claude Code's own wrapper does), stdout and
// stderr into tasks/<name>.output.
async function toolShell(name: string, script: string): Promise<ChildProcess> {
  const out = fs.openSync(path.join(TASKS, name + '.output'), 'a')
  const child = spawn('bash', ['-c', script + '\n:'], { cwd: WORK, stdio: ['ignore', out, out], detached: true })
  fs.closeSync(out)
  await sleep(800) // let the pipeline start
  return child
}

function kill(child: ChildProcess) {
  try {
    process.kill(-(child.pid as number), 'SIGKILL')
  } catch {
    /* gone */
  }
}

// The probe of one agent: the shell whose stdout is its task's output file
// (tasks/<name>.output), found by that file alone.
const mine = (name: string) => ({ taskIds: [name], commands: [] })

async function verdict(name: string, script: string) {
  const child = await toolShell(name, script)
  try {
    const before = await takeSnap($, host, mine(name))
    assert.ok(before.procs.size > 0, `no process of ${name} was read: ${JSON.stringify([...before.procs.keys()])}`)
    const a = await probe($, host, mine(name), WINDOW_MS, T)
    if (process.env.PROBE_DEBUG) console.error(`probe ${name}: ${show(a)}`)
    return a
  } finally {
    kill(child)
    await sleep(200)
  }
}

function show(a: any) {
  return JSON.stringify({ state: a.state, reasons: a.reasons, moved: a.moved, swallowed: a.swallowed, files: a.changedFiles })
}

test(`[${KIND}] nothing beneath the session: none`, async () => {
  const a = await probe($, host, undefined, 500, T)
  assert.equal(a.state, 'none', show(a))
})

test(`[${KIND}] two agents' shells: each is probed alone, tied to it by its output file (review findings P1, P2)`, async () => {
  const busy = await toolShell('other-busy', 'while :; do echo x; done')
  const idle = await toolShell('mine-idle', 'sleep 600')
  try {
    const snap = await takeSnap($, host, mine('mine-idle'))
    const pids = [...snap.procs.values()].map(c => c.pid)
    assert.ok(pids.includes(idle.pid as number), `the idle shell ${idle.pid} was not read: ${JSON.stringify(pids)}`)
    assert.ok(!pids.includes(busy.pid as number), 'the other shell was read')
    assert.deepEqual([...snap.files.keys()], ['mine-idle.output'])
    const a = await probe($, host, mine('mine-idle'), WINDOW_MS, T)
    assert.equal(a.state, 'idle', show(a)) // the other one's CPU and output do not count
    const none = await takeSnap($, host, { taskIds: ['nobody'], commands: [] })
    assert.equal(none.procs.size, 0)
    const all = await takeSnap($, host, undefined)
    assert.ok(all.procs.size >= 2)
  } finally {
    kill(busy)
    kill(idle)
    await sleep(200)
  }
})

test(`[${KIND}] a sleeping process: idle`, async () => {
  const a = await verdict('sleep', 'sleep 600')
  assert.equal(a.state, 'idle', show(a))
})

test(`[${KIND}] a reader on a pipe nobody writes to: idle`, async () => {
  const a = await verdict('pipe', 'sleep 600 | cat')
  assert.equal(a.state, 'idle', show(a))
})

test(`[${KIND}] a download from a local server: busy on received bytes`, async () => {
  // 16 KiB every 100 ms, for as long as the client stays
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    const chunk = Buffer.alloc(16384, 120)
    const timer = setInterval(() => res.write(chunk), 100)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  try {
    const a = await verdict('download', `curl -s -o /dev/null http://127.0.0.1:${port}/`)
    assert.equal(a.state, 'active', show(a))
    assert.ok(a.reasons.includes('net'), 'received bytes not seen: ' + show(a))
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test(`[${KIND}] a disk write: busy on block-layer bytes`, async () => {
  const py = `import os,time
f=open('written.bin','wb')
while True:
    f.write(b'x'*262144); f.flush(); os.fsync(f.fileno()); time.sleep(0.05)`
  fs.writeFileSync(path.join(WORK, 'writer.py'), py)
  const a = await verdict('disk', 'python3 writer.py')
  assert.equal(a.state, 'active', show(a))
  assert.ok(a.reasons.includes('disk'), 'disk bytes not seen: ' + show(a))
})

test(`[${KIND}] a CPU loop: busy on CPU`, async () => {
  const a = await verdict('cpu', 'while :; do :; done')
  assert.equal(a.state, 'active', show(a))
  assert.ok(a.reasons.includes('cpu'), show(a))
})

test(`[${KIND}] grep with no match fed by a writer: filtered`, async () => {
  const a = await verdict('filtered', 'yes | grep nomatch')
  assert.equal(a.state, 'filtered', show(a))
  assert.equal(a.swallowed.length, 1, show(a))
})

test(`[${KIND}] a pipeline whose output moves: busy, not filtered`, async () => {
  const a = await verdict('moving', 'while :; do echo tick; sleep 0.2; done | grep --line-buffered tick')
  assert.equal(a.state, 'active', show(a))
  assert.ok(a.changedFiles.includes('moving.output'), show(a))
})

// What the macOS tools print, for reading in CI logs when a test above fails.
test(`[${KIND}] raw tool output (diagnostic)`, { skip: KIND !== 'darwin' || !process.env.PROBE_DEBUG }, async () => {
  const child = await toolShell('raw', 'yes | grep nomatch')
  try {
    const ps: any = await $.process.run(['ps', '-eo', 'pid=,ppid=,args='])
    const mine = String(ps.stdout).split('\n').filter(l => l.includes('nomatch') || l.includes('yes'))
    console.error('ps:\n' + mine.join('\n'))
    const pids = mine.map(l => l.trim().split(/\s+/)[0]).join(',')
    for (const argv of [['lsof', '-nP', '-a', '-p', pids, '-d', '0,1', '-F', 'ftdn'], ['python3', '-I', host.helper, ...pids.split(',')], ['nettop', '-L', '1', '-n', '-x', '-m', 'tcp', '-J', 'bytes_in']]) {
      const r: any = await $.process.run(argv, { timeoutMs: 15000 }).catch(e => ({ exitCode: -1, stdout: '', stderr: String(e) }))
      console.error(`${argv.join(' ')} -> ${r.exitCode}\n${String(r.stdout).split('\n').slice(0, 40).join('\n')}\n${r.stderr}`)
    }
  } finally {
    kill(child)
  }
})
