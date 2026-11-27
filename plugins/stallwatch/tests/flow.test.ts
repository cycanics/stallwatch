import { expect, test } from 'claude-code/testing'
import { internals, register } from '../hooks/register'

// The check-and-tell flow of the module, driven through its own hooks with a
// stand-in `$`: the checker subagent is never run, its answer is canned and
// arrives as its `turn.complete`; `ps` and /proc are canned too.

const OPTS = {
  enabled: true, quiet_secs: 180, wait_quiet_secs: 600, probe_secs: 10, probe_recheck_secs: 60, busy_check_secs: 1800,
  min_cpu_ticks: 5, min_disk_bytes: 4096, min_net_bytes: 1024, recheck_cap_secs: 300, min_gap_secs: 300,
  backoff_factor: 2, backoff_max_secs: 3600, max_checks_per_agent: 20,
  check_timeout_secs: 120, check_model: 'haiku', on_stalled: '', stop_stalled_subagents: false, model_only_platforms: false,
}

type World = {
  sysname: string
  version: string
  python: boolean // python3 runs
  busy: boolean // the work process gains CPU at each reading
  verdict: string
  roster: any[]
  handlerExit: number
  silent: boolean // the checker never ends
  early: boolean // the checker ends before its spawn resolves
}

// Lets every pending continuation run: a chain of resolved promises, long
// enough for the module's awaits between a spawn and its end.
async function flush(hops = 20): Promise<void> {
  for (let i = 0; i < hops; i++) await Promise.resolve()
}

function harness(opts: Partial<typeof OPTS> = {}, w: Partial<World> = {}) {
  const world: World = { sysname: 'Linux', version: '2.1.332', python: true, busy: false, verdict: 'stalled', roster: [], handlerExit: 1, silent: false, early: false, ...w }
  let now = 1_000_000
  internals.setClock(() => now)
  const seen = { forks: [] as any[], registered: [] as any[], timers: [] as (() => void)[], gateRuns: [] as any[], submits: [] as string[], sends: [] as any[], aborts: [] as any[], agentCalls: [] as any[], toasts: [] as string[], handlers: 0, every: 0 }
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
      messages: async (_a?: any) => [
        { role: 'user', text: 'Wait for the fifo reader.', toolUses: [] },
        { role: 'assistant', text: 'Running it.', toolUses: [{ name: 'Bash', input: { command: 'cat < /tmp/fifo' } }] },
      ],
    },
    plugin: { root: '/plugin' },
    process: {
      hookEnv: async () => ({ CLAUDE_PID: '100' }),
      run: async (argv: string[], opts?: any) => {
        const cmd = argv[0]
        if (cmd === 'python3' && String(argv[1]).endsWith('stallwatch-gate.py')) {
          const input = JSON.parse(String(opts?.stdin ?? '{}'))
          seen.gateRuns.push(input)
          const ok = input.tool_name !== 'Bash' || /^(ps|ls|tail)\b/.test(String(input.tool_input?.command))
          return { exitCode: ok ? 0 : 2, stdout: '', stderr: ok ? '' : 'diagnose-only: refused' }
        }
        if (cmd === 'python3') return { exitCode: world.python ? 0 : 127, stdout: '', stderr: '' }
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
      after: (_ms: number, fn: () => void) => {
        seen.timers.push(fn)
        return { cancel: () => undefined }
      },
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
    agent: {
      list: async () => world.roster,
      call: async (m: any) => void seen.agentCalls.push(m),
      register: async (spec: any) => {
        seen.registered.push(spec)
        return { agent: 'stallwatch:' + spec.name }
      },
      spawn: async (m: any) => {
        seen.forks.push(m)
        const agentId = 'chk' + seen.forks.length
        const answer = JSON.stringify({ verdict: world.verdict, summary: 'cat waits on a fifo nobody writes', next_check_secs: 300 })
        const usage = { input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 6000, output_tokens: 990 }
        const end = () => handlers.get('turn.complete')($, { agentId, answer, usage }, async (e: any) => e)
        if (world.early && !world.silent) await end() // its end is heard before the spawn resolves
        else if (!world.silent) void flush().then(end)
        return { model: 'claude-haiku-5-5', agentId }
      },
    },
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
    toolCall: (e: any) => handlers.get('tool.call')($, e, async (x: any) => ({ result: 'ran', ran: x })),
    tick: () => internals.tick($),
  }
}

test('an idle wait in a running turn: the read-only checker is spawned with the conversation, and on stalled the main turn is told then cancelled', async () => {
  const h = harness()
  await h.start()
  const spec = h.seen.registered[0]
  expect(spec.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash'])
  for (const t of ['Write', 'Edit', 'NotebookEdit', 'Agent']) expect(spec.disallowedTools.includes(t)).toBe(true)
  expect(spec.model).toBe('haiku')
  const gate = spec.hooks.PreToolUse[0].hooks[0]
  expect(gate.onFailure).toBe('block')
  expect(gate.command).toContain('/plugin/scripts/stallwatch-gate.py')
  await h.turnStart()
  h.advance(170_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(0) // not quiet long enough
  h.advance(20_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(1)
  const spawn = h.seen.forks[0]
  expect(spawn.subagentType).toBe('stallwatch:checker')
  expect(spawn.prompt).toContain('[task] Wait for the fifo reader.')
  expect(spawn.prompt).toContain('[tool Bash] cat < /tmp/fifo -> (no result yet)')
  expect(h.seen.submits.length).toBe(1)
  expect(h.seen.submits[0]).toContain('judged it stalled')
  expect(h.seen.aborts).toEqual([{ turnId: 't1' }])
  expect(internals.agents.has('chk1')).toBe(false) // the checker is not watched
})

test('a checker that ends before its spawn resolves is still heard', async () => {
  const h = harness({}, { early: true })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  await h.tick()
  expect(h.seen.forks.length).toBe(1)
  expect(h.seen.submits.length).toBe(1)
  expect(internals.agents.has('chk1')).toBe(false)
})

test("the checker's calls go through the gate; every other agent's calls pass untouched", async () => {
  const h = harness({}, { silent: true })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  void h.tick()
  await flush(2000)
  expect(h.seen.forks.length).toBe(1)
  expect((await h.toolCall({ tool: 'Bash', command: 'ps -eo pid,cmd', agentId: 'chk1' })).result).toBe('ran')
  expect((await h.toolCall({ tool: 'Bash', command: 'rm -rf /', agentId: 'chk1' })).deny).toContain('refused')
  expect((await h.toolCall({ tool: 'Write', file_path: '/x', content: '', agentId: 'chk1' })).deny).toContain('not one of its tools')
  expect(h.seen.gateRuns.map((g: any) => g.tool_input.command)).toEqual(['ps -eo pid,cmd', 'rm -rf /'])
  expect(h.seen.gateRuns[0].tool_input.agentId).toBe(undefined) // the gate gets the tool's own input
  expect((await h.toolCall({ tool: 'Bash', command: 'rm -rf build', agentId: 'other' })).result).toBe('ran')
  expect((await h.toolCall({ tool: 'Write', file_path: '/x', content: '' })).result).toBe('ran')
  expect(h.seen.gateRuns.length).toBe(2)
})

test('a checker that does not finish is stopped after the timeout, and the verdict is unknown', async () => {
  const h = harness({}, { silent: true })
  await h.start()
  await h.turnStart()
  h.advance(200_000)
  const done = h.tick()
  await flush(2000)
  expect(h.seen.timers.length).toBe(1)
  ;(h.seen.timers[0] as () => void)()
  await done
  expect(h.seen.agentCalls).toEqual([{ tool: 'TaskStop', input: { task_id: 'chk1' } }])
  expect(internals.agents.get('main')?.last?.verdict).toBe('unknown')
  expect(h.seen.submits.length + h.seen.aborts.length).toBe(0)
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
  expect(status).toContain('4/4 checks (48k tokens)')
  expect(status).toContain('(limit reached)')
  expect(status).toContain('Model checks this session: 4, 48k tokens on haiku')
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

test('without python3 no checker is started: the gate could not run', async () => {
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
