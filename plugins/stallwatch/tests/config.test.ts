import { expect, test } from 'claude-code/testing'
import { clearOverride, effectiveOptions, emptyOverrides, readOverrides, setOverride, toConfig } from '../hooks/config'
import type { Options } from '../hooks/config'

const G: Options = {
  enabled: true, quiet_secs: 180, wait_quiet_secs: 600, probe_secs: 10, probe_recheck_secs: 60, busy_check_secs: 1800,
  min_cpu_ticks: 5, min_disk_bytes: 4096, min_net_bytes: 1024, recheck_cap_secs: 300, min_gap_secs: 300,
  backoff_factor: 2, backoff_max_secs: 3600, max_checks_per_agent: 20,
  check_timeout_secs: 120, check_model: 'haiku', on_stalled: '', stop_stalled_subagents: false, model_only_platforms: false,
}

test('an agent with no override has the global settings', async () => {
  expect(effectiveOptions(G, emptyOverrides(), { agentId: 'a1', type: 'general-purpose' })).toEqual(G)
})

test('settings layer: global, then the type, then main, then the agent itself', async () => {
  let ov = setOverride(emptyOverrides(), { kind: 'type', name: 'Explore' }, 'quiet_secs', 60)
  ov = setOverride(ov, { kind: 'agent', id: 'a1' }, 'quiet_secs', 30)
  ov = setOverride(ov, { kind: 'main' }, 'min_cpu_ticks', 50)
  expect(effectiveOptions(G, ov, { agentId: 'a2', type: 'Explore' }).quiet_secs).toBe(60) // by type
  expect(effectiveOptions(G, ov, { agentId: 'a1', type: 'Explore' }).quiet_secs).toBe(30) // the agent beats its type
  expect(effectiveOptions(G, ov, { agentId: 'a3', type: 'Plan' }).quiet_secs).toBe(180) // another type: global
  expect(effectiveOptions(G, ov, {}).min_cpu_ticks).toBe(50) // main
  expect(effectiveOptions(G, ov, { agentId: 'a1' }).min_cpu_ticks).toBe(5) // main's override is main's only
})

test("the conversation's own layer covers every agent of it, below types, main and the agent", async () => {
  let ov = setOverride(emptyOverrides(), { kind: 'session' }, 'enabled', false)
  expect(effectiveOptions(G, ov, {}).enabled).toBe(false)
  expect(effectiveOptions(G, ov, { agentId: 'a1', type: 'Explore' }).enabled).toBe(false)
  ov = setOverride(ov, { kind: 'agent', id: 'a1' }, 'enabled', true)
  expect(effectiveOptions(G, ov, { agentId: 'a1' }).enabled).toBe(true)
  ov = setOverride(ov, { kind: 'type', name: 'Explore' }, 'quiet_secs', 30)
  ov = setOverride(ov, { kind: 'session' }, 'quiet_secs', 60)
  expect(effectiveOptions(G, ov, { agentId: 'a2', type: 'Explore' }).quiet_secs).toBe(30)
  expect(effectiveOptions(G, ov, { agentId: 'a2' }).quiet_secs).toBe(60)
  expect(readOverrides(JSON.parse(JSON.stringify(ov))).session).toEqual({ enabled: false, quiet_secs: 60 })
  const cleared = clearOverride(ov, { kind: 'session' })
  expect(cleared).toEqual({ agents: {}, types: {} }) // the conversation's reset forgets all of it
})

test('one agent can be switched off and the rest stay watched', async () => {
  const ov = setOverride(emptyOverrides(), { kind: 'agent', id: 'a1' }, 'enabled', false)
  expect(effectiveOptions(G, ov, { agentId: 'a1' }).enabled).toBe(false)
  expect(effectiveOptions(G, ov, { agentId: 'a2' }).enabled).toBe(true)
  expect(effectiveOptions(G, ov, {}).enabled).toBe(true)
})

test('setting and clearing leave the earlier overrides untouched', async () => {
  const a = setOverride(emptyOverrides(), { kind: 'agent', id: 'a1' }, 'quiet_secs', 30)
  const b = setOverride(a, { kind: 'agent', id: 'a1' }, 'probe_secs', 0)
  expect(a.agents.a1).toEqual({ quiet_secs: 30 })
  expect(b.agents.a1).toEqual({ quiet_secs: 30, probe_secs: 0 })
  expect(clearOverride(b, { kind: 'agent', id: 'a1' }).agents.a1).toBeUndefined()
  expect(b.agents.a1).toEqual({ quiet_secs: 30, probe_secs: 0 })
})

test('what the store hands back is kept only where it is well-formed', async () => {
  const ov = readOverrides({ main: { quiet_secs: 'soon', min_cpu_ticks: 7, check_model: 'x' }, agents: { a1: { enabled: false, bogus: 1 } }, types: 5 })
  expect(ov.main).toEqual({ min_cpu_ticks: 7 }) // a string for a number, and a global-only key, are dropped
  expect(ov.agents.a1).toEqual({ enabled: false })
  expect(readOverrides(undefined)).toEqual(emptyOverrides())
  expect(readOverrides('junk')).toEqual(emptyOverrides())
})

test('options become timings and thresholds in range, whatever was stored', async () => {
  const c = toConfig({ ...G, quiet_secs: 1, min_gap_secs: 999999, probe_secs: 0 })
  expect(c.quietMs).toBe(10000) // raised to the least
  expect(c.minGapMs).toBe(86400000) // cut to the most
  expect(c.probeMs).toBe(0) // 0 is "no probe", not a window of the least
  expect(toConfig({ ...G, min_gap_secs: 0 }).minGapMs).toBe(0) // 0 is no gap, not the default
  expect(toConfig(G).minNetBytes).toBe(1024)
})
