// The checker's two gate layers against the real gate script on this host
// (Linux or macOS), the way a session runs them:
// - layer 2, the mod's own `tool.call` hook (register.ts), with a `$` whose
//   `$.process.run` runs real processes;
// - layer 3, the checker's PreToolUse hook: its `command` from the agent
//   definition the mod registers, run by `sh -c` with the hook's JSON on stdin.
// Each refused call is also shown to do no harm when refused: the work
// directory is intact and a FIFO's writer is still blocked.
//
//   node --experimental-strip-types --import ./tests/host/ts-resolve.mjs --test tests/host/gate-layer.test.mts

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkerSpec, internals, register } from '../../plugins/stallwatch/hooks/register.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../../plugins/stallwatch')
const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-gate-')))
after(() => fs.rmSync(WORK, { recursive: true, force: true }))

// A work directory with files named like find's predicates, a script, a FIFO
// with a writer blocked on it, and a plain file.
for (const name of ['-delete', '-exec', 'x', 'run.sh', 'plain.txt']) fs.writeFileSync(path.join(WORK, name), 'touch PWNED\n')
const FIFO = path.join(WORK, 'fifo')
spawnSync('mkfifo', [FIFO])
const writer = spawn('sh', ['-c', `printf 'the answer' > '${FIFO}'; echo done > '${WORK}/writer-done'`], { stdio: 'ignore', detached: true })
writer.unref()
const stopWriter = () => {
  try {
    process.kill(-(writer.pid as number), 'SIGKILL')
  } catch {
    /* gone */
  }
}
after(stopWriter)
process.on('exit', stopWriter)

const tree = () => fs.readdirSync(WORK).sort()

const run = (argv: string[], init: { stdin?: string; timeoutMs?: number; cwd?: string } = {}) =>
  new Promise<any>((resolve, reject) => {
    const child = execFile(argv[0] as string, argv.slice(1), { timeout: init.timeoutMs ?? 30000, cwd: init.cwd }, (err: any, stdout, stderr) => {
      if (err && typeof err.code === 'string') return reject(err)
      resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })
    })
    child.stdin?.on('error', () => undefined) // a child that exits without reading it
    child.stdin?.end(init.stdin ?? '')
  })

// `$` as the engine gives it to the mod: real processes, the rest a stand-in.
const logs: string[] = []
const $: any = {
  plugin: { root: PLUGIN, name: 'stallwatch' },
  process: { run, hookEnv: async () => ({ CLAUDE_PID: String(process.pid) }) },
  session: { id: async () => 's', cwd: async () => WORK, version: async () => ({ version: '2.1.332' }), machine: async () => ({ sysname: os.type() }), info: async () => ({}) },
  command: { register: async () => undefined },
  agent: { list: async () => [{ id: 'chk1', type: 'stallwatch:checker', status: 'running' }], register: async (s: any) => ({ agent: 'stallwatch:' + s.name }) },
  store: { get: async () => undefined, set: async () => undefined, keys: async () => [], delete: async () => undefined },
  fs: { read: async (p: string) => fs.readFileSync(p, 'utf8'), list: async () => [] },
  clock: { every: () => undefined },
  env: { get: async () => undefined },
  ui: { toast: () => undefined, log: (t: string) => void logs.push(t) },
}
const hooks = new Map<string, any>()
register(((event: string, a: any, b?: any) => {
  hooks.set(event, b ?? a)
  return { catch: () => undefined }
}) as any, { enabled: true, check_model: 'haiku' } as any)
await hooks.get('session.start')($, {}, async (e: any) => e)

// Layer 2: the mod's hook on a call of the checker chk1 (known by the roster).
async function layer2(tool: string, input: Record<string, unknown>): Promise<string | undefined> {
  const r = await hooks.get('tool.call')($, { tool, agentId: 'chk1', tool_use_id: 't', ...input }, async () => ({ result: 'ran' }))
  return r.deny
}

// Layer 3: the PreToolUse hook as registered, run as a command hook is.
const PRE = checkerSpec(PLUGIN, 'haiku').hooks.PreToolUse[0].hooks[0]
async function layer3(tool: string, input: Record<string, unknown>): Promise<number> {
  const r = await run(['sh', '-c', PRE.command], { stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: WORK }), cwd: WORK })
  return r.exitCode
}

const pid = process.pid
const REFUSED: [string, Record<string, unknown>][] = [
  // S1: a glob that bash would expand into a find predicate
  ['Bash', { command: 'find . -name x -o [-]delete' }],
  ['Bash', { command: 'find . -maxdepth 0 [-]exec sh run.sh ";"' }],
  ['Bash', { command: 'cat ~/.ssh/id_rsa' }],
  // S2: reads that would take bytes out of a pipe
  ['Bash', { command: `cat ${FIFO}` }],
  ['Bash', { command: 'head -c 3 fifo' }],
  ['Bash', { command: `tail /proc/${pid}/fd/0` }],
  ['Bash', { command: 'cat /dev/stdin' }],
  ['Read', { file_path: FIFO }],
  ['Read', { file_path: '/dev/fd/0' }],
  ['Grep', { pattern: 'x', path: FIFO }],
  // S5
  ['Bash', { command: 'ls', dangerouslyDisableSandbox: true }],
  ['Bash', { command: 'ls', run_in_background: true }],
  ['Write', { file_path: path.join(WORK, 'w'), content: 'x' }],
]
const PASSED: [string, Record<string, unknown>][] = [
  ['Bash', { command: 'ls -l fifo' }],
  ['Bash', { command: `stat ${FIFO}` }],
  ['Bash', { command: "find . -name '[-]delete'" }],
  ['Bash', { command: 'cat plain.txt | wc -l' }],
  ['Read', { file_path: path.join(WORK, 'plain.txt') }],
  ['Grep', { pattern: 'x', path: WORK }],
]

test('layer 2, the mod hook, refuses with the real gate', async () => {
  const before = tree()
  for (const [tool, input] of REFUSED) assert.ok(await layer2(tool, input), `layer 2 passed ${tool} ${JSON.stringify(input)}`)
  for (const [tool, input] of PASSED) assert.equal(await layer2(tool, input), undefined, `layer 2 refused ${tool} ${JSON.stringify(input)}`)
  assert.deepEqual(tree(), before)
  assert.ok(logs.some(l => l.includes('stallwatch gate (mod hook): checker chk1 Bash refused: find . -name x -o [-]delete')), logs.join('\n'))
})

test('layer 3, the PreToolUse hook as registered (python3 -I), refuses the same calls', async () => {
  assert.match(PRE.command, /^python3 -I '/)
  for (const [tool, input] of REFUSED) assert.equal(await layer3(tool, input), 2, `layer 3 passed ${tool} ${JSON.stringify(input)}`)
  for (const [tool, input] of PASSED) assert.equal(await layer3(tool, input), 0, `layer 3 refused ${tool} ${JSON.stringify(input)}`)
})

test('the refused reads did no harm: the FIFO writer is still blocked, the tree is whole', async () => {
  await new Promise(r => setTimeout(r, 300))
  assert.equal(fs.existsSync(path.join(WORK, 'writer-done')), false)
  for (const n of ['-delete', '-exec', 'x', 'run.sh', 'plain.txt', 'fifo']) assert.ok(fs.existsSync(path.join(WORK, n)), n)
  assert.equal(fs.existsSync(path.join(WORK, 'PWNED')), false)
  stopWriter()
})

test('an agent that is not a checker is never gated', async () => {
  $.agent.list = async () => [{ id: 'worker', type: 'general-purpose', status: 'running' }]
  const r = await hooks.get('tool.call')($, { tool: 'Bash', agentId: 'worker', command: 'cat fifo' }, async () => ({ result: 'ran' }))
  assert.equal(r.result, 'ran')
  assert.equal(internals.checkerIds.has('worker'), false)
})
