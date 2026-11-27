import { expect, test } from 'claude-code/testing'
import { internals, register } from '../hooks/register'

// The check-and-tell flow of the module, driven through its own hooks with a
// stand-in `$`: the fork (`claude -p`) is never run, its answer is canned;
// `ps` and /proc are canned too.

const OPTS = {
  enabled: true, quiet_secs: 180, wait_quiet_secs: 600, probe_secs: 10, probe_recheck_secs: 60, busy_check_secs: 1800,
  min_cpu_ticks: 5, min_disk_bytes: 4096, min_net_bytes: 1024, recheck_cap_secs: 300, min_gap_secs: 300,
  backoff_factor: 2, backoff_max_secs: 3600, max_checks_per_agent: 20,
  fork_timeout_secs: 120, claude_bin: 'claude', on_stalled: '', stop_stalled_subagents: false, model_only_platforms: false,
}

type World = {
  sysname: string
  version: string
  python: boolean // python3 runs
  busy: boolean // the work process gains CPU at each reading
  verdict: string
  roster: any[]
  handlerExit: number
}

function harness(opts: Partial<typeof OPTS> = {}, w: Partial<World> = {}) {
  const world: World = { sysname: 'Linux', version: '2.1.332', python: true, busy: false, verdict: 'stalled', roster: [], handlerExit: 1, ...w }
  let now = 1_000_000
  internals.setClock(() => now)
  const seen = { forks: [] as string[][], submits: [] as string[], sends: [] as any[], aborts: [] as any[], agentCalls: [] as any[], toasts: [] as string[], handlers: 0, every: 0 }
  let cpu = 0
  const store = new Map<string, unknown>()
  const handlers = new Map<string, any>()
  const on: any = (event: string, a: any, b?: any) => {
    handlers.set(event, b ?? a)
    return { catch: () => on }
  }
  const $: any = {
    env: { get: async (_n: string) => undefined },
    command: { register: async () => undefined },
    session: {
      id: async () => 'sess-1',
      cwd: async () => '/work',
      version: async () => ({ version: world.version }),
      machine: async () => ({ sysname: world.sysname }),
      info: async () => ({ scratchpadDir: '/tmp/claude-1/p/sess-1/scratchpad' }),
      send: async (m: any) => void seen.sends.push(m),
    },
    plugin: { root: '/plugin' },
    process: {
      hookEnv: async () => ({ CLAUDE_PID: '100' }),
      run: async (argv: string[]) => {
        const cmd = argv[0]
        if (cmd === 'python3') return { exitCode: world.python ? 0 : 127, stdout: '', stderr: '' }
        if (cmd === 'claude') {
          seen.forks.push(argv)
          const answer = JSON.stringify({ verdict: world.verdict, summary: 'cat waits on a fifo nobody writes', next_check_secs: 300 })
          return { exitCode: 0, stdout: JSON.stringify([{ type: 'system' }, { type: 'result', result: answer, total_cost_usd: 0.12 }]), stderr: '' }
        }
        if (cmd === 'ps') return { exitCode: 0, stdout: '100 1 claude\n200 100 /bin/bash -c eval cat < /tmp/fifo\n201 200 cat\n', stderr: '' }
        if (cmd === '/handler') {
          seen.handlers++
          return { exitCode: world.handlerExit, stdout: '', stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    fs: {
      read: async (path: string) => {
        if (path.endsWith('/stat')) {
          if (world.busy) cpu += 50
          return `201 (cat) S 200 1 1 0 -1 0 0 0 0 0 ${cpu} 0 0 0 20 0 1 0 100`
        }
        return ''
      },
      list: async (_dir: string) => [],
    },
    clock: {
      every: (_ms: number, _fn: () => void) => void seen.every++,
      sleep: async (ms: number) => {
        now += ms
      },
    },
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
      keys: async () => [...store.keys()],
      delete: async (k: string) => void store.delete(k),
    },
    ui: { toast: (t: string) => void seen.toasts.push(t), log: () => undefined },
    prompt: { submit: async (m: any) => void seen.submits.push(m.text) },
    turn: { abort: async (m: any) => void seen.aborts.push(m) },
    agent: { list: async () => world.roster, call: async (m: any) => void seen.agentCalls.push(m) },
    config: { set: async () => ({}) },
  }
  register(on, { ...OPTS, ...opts } as any)
  const next = async (e: any) => e
  return {
    $,
    world,
    seen,
    advance: (ms: number) => {
      now += ms
    },
    now: () => now,
    start: () => handlers.get('session.start')($, {}, next),
    turnStart: (agentId?: string, turnId = 't1') => handlers.get('turn.start')($, { agentId, turnId }, next),
    turnComplete: (agentId?: string) => handlers.get('turn.complete')($, { agentId }, next),
    stop: (tasks: any[], agentId?: string) => handlers.get('classic.Stop')($, { agent_id: agentId, background_tasks: tasks }, next),
    command: (args: string) => handlers.get('command.run')($, { args }, next),
    tick: () => internals.tick($),
  }
}

test('an idle wait in a running turn: the fork runs read-only, and on stalled the main turn is told then cancelled', async () => {
  const h = harness()
  await h.start()
  await h.turnStart()
  h.advance(170_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(0) // not quiet long enough
  h.advance(20_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(1)
  const argv = h.seen.forks[0] as string[]
  const mode = argv[argv.indexOf('--permission-mode') + 1]
  expect(mode).toBe('dontAsk')
  expect(argv.includes('bypassPermissions')).toBe(false)
  expect(argv[argv.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Bash')
  expect(argv.includes('--strict-mcp-config')).toBe(true)
  const settings = JSON.parse(argv[argv.indexOf('--settings') + 1] as string)
  const gate = settings.hooks.PreToolUse[0].hooks[0]
  expect(gate.onFailure).toBe('block')
  expect(gate.command).toContain('/plugin/scripts/stallwatch-gate.py')
  for (const t of ['Write', 'Edit', 'NotebookEdit']) expect(settings.permissions.deny.includes(t)).toBe(true)
  expect(h.seen.submits.length).toBe(1)
  expect(h.seen.submits[0]).toContain('judged it stalled')
  expect(h.seen.aborts).toEqual([{ turnId: 't1' }])
})

test('busy processes: no fork, probed again soon', async () => {
  const h = harness({}, { busy: true })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(0)
  const a = internals.agents.get('main')
  expect((a?.nextCheckAt ?? 0) - h.now()).toBe(60_000)
})

test('busy for busy_check_secs: the model looks once anyway', async () => {
  const h = harness({ busy_check_secs: 600 }, { busy: true, verdict: 'working' })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  for (let i = 0; i < 12; i++) {
    await h.tick()
    h.advance(61_000)
  }
  expect(h.seen.forks.length).toBe(1)
})

test('a stalled subagent: its parent is told; it is stopped only when configured', async () => {
  for (const stop of [false, true]) {
    const h = harness({ stop_stalled_subagents: stop }, { roster: [{ id: 'a1', parentId: 'p1', type: 'general-purpose' }] })
    await h.start()
    await h.turnStart('a1')
    h.advance(200_000)
    await h.tick()
    expect(h.seen.sends.length).toBe(1)
    expect(h.seen.sends[0].to).toEqual({ agentId: 'p1' })
    expect(h.seen.aborts.length).toBe(0) // a subagent's turn cannot be cancelled
    expect(h.seen.agentCalls).toEqual(stop ? [{ tool: 'TaskStop', input: { task_id: 'a1' } }] : [])
  }
})

test('a resting agent waiting on background work: it is told itself, nothing is stopped', async () => {
  const h = harness()
  await h.start()
  await h.turnStart()
  await h.turnComplete()
  await h.stop([{ id: 'b1', status: 'running', type: 'shell', command: 'tail -f /tmp/log' }, { id: 'b2', status: 'completed', type: 'shell' }])
  h.advance(590_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(0)
  h.advance(20_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(1)
  expect(h.seen.submits.length).toBe(1)
  expect(h.seen.submits[0]).toContain('shell b1')
  expect(h.seen.aborts.length).toBe(0)
})

test('a resting agent with nothing in flight is never looked at', async () => {
  const h = harness()
  await h.start()
  await h.turnStart()
  await h.turnComplete()
  await h.stop([])
  h.advance(86_400_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(0)
})

test('on_stalled exiting 0 handles it: nobody is told, nothing cancelled', async () => {
  const h = harness({ on_stalled: '/handler' } as any, { handlerExit: 0 })
  await h.start()
  // on_stalled is read from the global options
  await h.turnStart()
  h.advance(200_000)
  await h.tick()
  expect(h.seen.handlers).toBe(1)
  expect(h.seen.submits.length).toBe(0)
  expect(h.seen.aborts.length).toBe(0)
})

test('a verdict that is not stalled changes nothing', async () => {
  for (const verdict of ['working', 'waiting_as_expected', 'unknown', 'nonsense']) {
    const h = harness({}, { verdict })
    await h.start()
    await h.turnStart()
    h.advance(200_000)
    await h.tick()
    expect(h.seen.forks.length).toBe(1)
    expect(h.seen.submits.length + h.seen.sends.length + h.seen.aborts.length).toBe(0)
  }
})

test('the same quiet wait backs off, and the check limit stops the checks', async () => {
  const h = harness({ max_checks_per_agent: 4 }, { verdict: 'waiting_as_expected' })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  const at: number[] = []
  for (let i = 0; i < 400; i++) {
    const before = h.seen.forks.length
    await h.tick()
    if (h.seen.forks.length > before) at.push(h.now())
    h.advance(30_000)
  }
  const gaps = at.slice(1).map((t, i) => Math.round((t - (at[i] as number)) / 60_000))
  expect(at.length).toBe(4)
  // the probe window (10 s) and the 30 s steps of this loop round into the gaps
  expect(gaps.map(g => g >= 5 && g <= 6 ? 5 : g >= 10 && g <= 11 ? 10 : g >= 20 && g <= 21 ? 20 : g)).toEqual([5, 10, 20])
  expect(h.seen.toasts.some(t => t.includes('reached 4 model checks'))).toBe(true)
  const status = (await h.command('')).text as string
  expect(status).toContain('4/4 checks ($0.48)')
  expect(status).toContain('(limit reached)')
  expect(status).toContain('Model checks this session: 4, $0.48')
})

test('activity between checks starts a new wait: no backoff carried over', async () => {
  const h = harness({}, { verdict: 'waiting_as_expected' })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  await h.tick()
  await h.tick()
  const a = internals.agents.get('main')
  expect(a?.streak).toBe(1)
  // a new turn: a new wait
  await h.turnStart(undefined, 't2')
  h.advance(200_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(2)
  expect(a?.streak).toBe(1)
})

test('without python3 no fork is started: the gate could not run', async () => {
  const h = harness({}, { python: false })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(0)
  expect(h.seen.toasts.some(t => t.includes('python3 not found'))).toBe(true)
  expect((await h.command('')).text).toContain('python3 (3.8+) not found')
})

test('Windows and other systems: off with one notice, unless model-only checks are chosen', async () => {
  const h = harness({}, { sysname: 'Windows_NT' })
  await h.start()
  expect(h.seen.every).toBe(0)
  expect(h.seen.toasts.length).toBe(1)
  expect(h.seen.toasts[0]).toContain('off on this platform')
  expect((await h.command('')).text).toContain('model_only_platforms')

  const m = harness({ model_only_platforms: true }, { sysname: 'Windows_NT' })
  await m.start()
  expect(m.seen.every).toBe(1)
  await m.turnStart()
  m.advance(200_000)
  await m.tick()
  expect(m.seen.forks.length).toBe(1) // no probe: straight to the model
})

test('macOS is watched with its own probe', async () => {
  const h = harness({}, { sysname: 'Darwin' })
  await h.start()
  expect(h.seen.every).toBe(1)
  expect(internals.run.host?.kind).toBe('darwin')
  expect(internals.run.host?.helper).toBe('/plugin/scripts/darwin-rusage.py')
})

test('an engine older than 2.1.326 turns the watcher off', async () => {
  const h = harness({}, { version: '2.1.300' })
  await h.start()
  expect(h.seen.every).toBe(0)
  expect(h.seen.toasts[0]).toContain('2.1.326')
})

test('the Team/Enterprise case: with no Stop hook seen, the status says the resting check may be off', async () => {
  const h = harness()
  await h.start()
  await h.turnStart()
  await h.turnComplete()
  expect((await h.command('')).text).toContain('no Stop hook has run yet')
  await h.stop([])
  expect((await h.command('')).text).not.toContain('no Stop hook has run yet')
})
