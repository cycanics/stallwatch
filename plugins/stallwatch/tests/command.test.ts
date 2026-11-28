import { expect, test } from 'claude-code/testing'
import { helpText, parseCommand, scopeName, statusText } from '../hooks/command'
import { emptyOverrides, setOverride, toConfig } from '../hooks/config'
import type { Options } from '../hooks/config'

const G: Options = {
  enabled: true, quiet_secs: 180, wait_quiet_secs: 600, probe_secs: 10, probe_recheck_secs: 60, busy_check_secs: 1800,
  min_cpu_ticks: 5, min_disk_bytes: 4096, min_net_bytes: 1024, recheck_cap_secs: 300, min_gap_secs: 300,
  backoff_factor: 2, backoff_max_secs: 3600, max_checks_per_agent: 20,
  check_timeout_secs: 120, check_model: 'haiku', on_stalled: '', stop_stalled_subagents: false, model_only_platforms: false,
}
const global = { kind: 'global' } as const
const local = { kind: 'session' } as const

test('no words is the status; on, off and set take a scope, and without one are local to this conversation', async () => {
  expect(parseCommand('')).toEqual({ kind: 'status' })
  expect(parseCommand('status')).toEqual({ kind: 'status' })
  expect(parseCommand('off')).toEqual({ kind: 'off', scope: local })
  expect(parseCommand('off --global')).toEqual({ kind: 'off', scope: global })
  expect(parseCommand('off --agent a1b2')).toEqual({ kind: 'off', scope: { kind: 'agent', id: 'a1b2' } })
  expect(parseCommand('on --main')).toEqual({ kind: 'on', scope: { kind: 'main' } })
  expect(parseCommand('--type Explore off')).toEqual({ kind: 'off', scope: { kind: 'type', name: 'Explore' } })
})

test('set parses the value by the option, in range', async () => {
  expect(parseCommand('set quiet_secs 120')).toEqual({ kind: 'set', scope: local, key: 'quiet_secs', value: 120 })
  expect(parseCommand('set quiet_secs 120 --global')).toEqual({ kind: 'set', scope: global, key: 'quiet_secs', value: 120 })
  expect(parseCommand('set min_net_bytes 2048 --agent a1')).toEqual({ kind: 'set', scope: { kind: 'agent', id: 'a1' }, key: 'min_net_bytes', value: 2048 })
  expect(parseCommand('set probe_secs 0').kind).toBe('set') // 0 is allowed: no probe
  expect(parseCommand('set stop_stalled_subagents on')).toEqual({ kind: 'set', scope: local, key: 'stop_stalled_subagents', value: true })
  expect(parseCommand('set on_stalled /usr/local/bin/handle stall --global')).toEqual({ kind: 'set', scope: global, key: 'on_stalled', value: '/usr/local/bin/handle stall' })
})

test('on_stalled must be an absolute path (S5)', async () => {
  expect(parseCommand('set on_stalled handler.sh --global')).toEqual({ kind: 'error', message: 'on_stalled is an absolute path (or empty for none)' })
  expect(parseCommand('set on_stalled ./h --global').kind).toBe('error')
  expect(parseCommand('set on_stalled --global')).toEqual({ kind: 'set', scope: { kind: 'global' }, key: 'on_stalled', value: '' })
})

test('what cannot be set is refused with the reason', async () => {
  const msg = (a: string) => (parseCommand(a) as { message: string }).message
  expect(msg('set quiet_secs 5')).toContain('between 10 and 86400')
  expect(msg('set quiet_secs soon')).toContain('is a number')
  expect(msg('set quiet_secs')).toContain('needs a value')
  expect(msg('set nothing 1')).toContain('unknown option')
  expect(msg('set check_model x')).toContain('global only: add --global') // a global option is not local
  expect(msg('set check_model x --agent a1')).toContain('global only')
  expect(msg('set check_timeout_secs 60')).toContain('global only')
  expect(msg('set stop_stalled_subagents maybe')).toContain('true or false')
  expect(msg('reset --global')).toContain('clears this conversation')
  expect(msg('--agent')).toContain('needs a agent id')
  expect(msg('dance')).toContain('unknown subcommand')
})

test('reset is local to this conversation unless told an agent or a type', async () => {
  expect(parseCommand('reset')).toEqual({ kind: 'reset', scope: local })
  expect(parseCommand('reset --agent a1')).toEqual({ kind: 'reset', scope: { kind: 'agent', id: 'a1' } })
})

test('the help lists every option and the scopes', async () => {
  const h = helpText()
  for (const w of ['quiet_secs', 'min_disk_bytes', 'min_net_bytes', 'stop_stalled_subagents', '--agent <id>', '--type <name>', '--global', 'local to this conversation']) expect(h.includes(w)).toBe(true)
})

test('scopes are named in the answers', async () => {
  expect(scopeName({ kind: 'session' })).toBe('for this conversation (every agent of it)')
  expect(scopeName({ kind: 'main' })).toBe('for the main agent of this conversation')
  expect(scopeName({ kind: 'agent', id: 'a1' })).toBe('for agent a1')
  expect(scopeName({ kind: 'type', name: 'Explore' })).toBe('for agents of type Explore')
})

test('the status shows the global settings, the overrides, and each agent with where it differs', async () => {
  let ov = setOverride(emptyOverrides(), { kind: 'agent', id: 'a1' }, 'enabled', false)
  ov = setOverride(ov, { kind: 'type', name: 'Explore' }, 'quiet_secs', 60)
  const t = statusText(
    true,
    toConfig(G),
    ov,
    [
      { label: 'main conversation', state: 'running turn', quietMs: 5000, nextCheckInMs: 0, differs: '', watched: true, checks: 0, maxChecks: 20, tokens: 0 },
      { label: 'agent a1', type: 'general-purpose', state: 'resting', quietMs: 900000, nextCheckInMs: 0, differs: 'enabled=false', watched: false, checks: 3, maxChecks: 20, tokens: 23456, last: { verdict: 'working', summary: 'building', atMs: 0 } },
    ],
    120000,
  )
  for (const w of ['On.', 'quiet for 180s', 'Overrides (this conversation):', 'agent a1: enabled=false', 'type Explore: quiet_secs=60', '- main conversation: running turn', '(not watched)', '{enabled=false}', 'last verdict working 2 min ago: building', '3/20 checks (23k tokens)', 'backs off x2', 'at most 20 per agent']) {
    expect(t.includes(w)).toBe(true)
  }
  expect(statusText(false, toConfig(G), emptyOverrides(), [], 0)).toContain('Off globally')
})
