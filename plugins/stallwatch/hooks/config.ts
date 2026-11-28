// The settings, globally and per agent. Pure.
//
// Globally they are the plugin's own `userConfig` rows (/config). Per agent
// they are overrides kept by the watcher, for every agent of this
// conversation, for the main agent alone, for one agent by id, or for every
// agent of a type (`general-purpose`, `Explore`...). An agent's settings are
// the global ones, then this conversation's, then its type's, then (for the
// main agent) main's, then its own.

import type { Config } from './state'
import { clamp } from './util'

export type Options = {
  enabled: boolean
  quiet_secs: number
  wait_quiet_secs: number
  probe_secs: number
  probe_recheck_secs: number
  busy_check_secs: number
  min_cpu_ticks: number
  min_disk_bytes: number
  min_net_bytes: number
  recheck_cap_secs: number
  min_gap_secs: number
  backoff_factor: number
  backoff_max_secs: number
  max_checks_per_agent: number
  check_timeout_secs: number
  check_model: string
  on_stalled: string
  stop_stalled_subagents: boolean
  model_only_platforms: boolean
}

export type OptionSpec = { type: 'number'; min: number; max: number; what: string } | { type: 'boolean'; what: string } | { type: 'string'; what: string }

export const OPTIONS: Record<keyof Options, OptionSpec> = {
  enabled: { type: 'boolean', what: 'the watcher (for an agent: whether it is watched)' },
  quiet_secs: { type: 'number', min: 10, max: 86400, what: 'quiet time of a running turn before a check' },
  wait_quiet_secs: { type: 'number', min: 30, max: 86400, what: 'time a resting agent waits on background work before a check' },
  probe_secs: { type: 'number', min: 0, max: 300, what: 'process probe window; 0 turns the probe off' },
  probe_recheck_secs: { type: 'number', min: 10, max: 3600, what: 'when a busy agent is probed again' },
  busy_check_secs: { type: 'number', min: 60, max: 86400, what: 'busy this long: ask the model anyway' },
  min_cpu_ticks: { type: 'number', min: 1, max: 10000, what: 'least CPU progress per probe window (100 ticks = 1 s)' },
  min_disk_bytes: { type: 'number', min: 1, max: 1 << 30, what: 'least block-layer disk bytes per probe window' },
  min_net_bytes: { type: 'number', min: 1, max: 1 << 30, what: 'least TCP bytes received per probe window' },
  recheck_cap_secs: { type: 'number', min: 30, max: 86400, what: "cap on the model's suggested re-check" },
  min_gap_secs: { type: 'number', min: 0, max: 86400, what: 'least time between model checks of one agent' },
  backoff_factor: { type: 'number', min: 1, max: 10, what: 'each further model check of the same quiet wait comes this many times later (1 = no backoff)' },
  backoff_max_secs: { type: 'number', min: 60, max: 86400, what: 'the backoff stops growing at this gap' },
  max_checks_per_agent: { type: 'number', min: 0, max: 10000, what: 'model checks of one agent in this session, at most (0 = no limit)' },
  check_timeout_secs: { type: 'number', min: 10, max: 600, what: 'the checking subagent is stopped after this (global only)' },
  check_model: { type: 'string', what: 'model of the checking subagent: an alias (haiku, sonnet, opus), a full id, or inherit (global only)' },
  on_stalled: { type: 'string', what: 'absolute path of the handler command; empty for none (global only)' },
  stop_stalled_subagents: { type: 'boolean', what: 'also stop a subagent judged stalled' },
  model_only_platforms: { type: 'boolean', what: 'where there is no process probe (Windows, other systems): watch anyway, every check by the model (global only)' },
}

// What can differ from agent to agent: the rest is the watcher's own.
export const PER_AGENT: readonly (keyof Options)[] = [
  'enabled',
  'quiet_secs',
  'wait_quiet_secs',
  'probe_secs',
  'probe_recheck_secs',
  'busy_check_secs',
  'min_cpu_ticks',
  'min_disk_bytes',
  'min_net_bytes',
  'recheck_cap_secs',
  'min_gap_secs',
  'backoff_factor',
  'backoff_max_secs',
  'max_checks_per_agent',
  'stop_stalled_subagents',
]

export type Scope = { kind: 'global' } | { kind: 'session' } | { kind: 'main' } | { kind: 'agent'; id: string } | { kind: 'type'; name: string }

export type Override = Partial<Record<keyof Options, number | string | boolean>>

export type Overrides = {
  session?: Override // every agent of this conversation
  main?: Override // the main agent alone
  agents: Record<string, Override>
  types: Record<string, Override>
}

export function emptyOverrides(): Overrides {
  return { agents: {}, types: {} }
}

// What the store hands back may be anything: keep what is well-formed.
export function readOverrides(raw: unknown): Overrides {
  const out = emptyOverrides()
  if (!raw || typeof raw !== 'object') return out
  const r = raw as Record<string, any>
  const clean = (o: any): Override => {
    const c: Override = {}
    if (o && typeof o === 'object') {
      for (const k of PER_AGENT) {
        const v = o[k]
        const spec = OPTIONS[k]
        if (v !== undefined && typeof v === spec.type) (c as any)[k] = v
      }
    }
    return c
  }
  if (r.session) out.session = clean(r.session)
  if (r.main) out.main = clean(r.main)
  for (const [k, v] of Object.entries(r.agents ?? {})) out.agents[k] = clean(v)
  for (const [k, v] of Object.entries(r.types ?? {})) out.types[k] = clean(v)
  return out
}

function slot(ov: Overrides, s: Scope): Override | undefined {
  if (s.kind === 'session') return ov.session
  if (s.kind === 'main') return ov.main
  if (s.kind === 'agent') return ov.agents[s.id]
  if (s.kind === 'type') return ov.types[s.name]
  return undefined
}

export function setOverride(ov: Overrides, s: Scope, key: keyof Options, value: number | string | boolean): Overrides {
  const next = readOverrides(ov)
  if (s.kind === 'session') next.session = { ...next.session, [key]: value }
  else if (s.kind === 'main') next.main = { ...next.main, [key]: value }
  else if (s.kind === 'agent') next.agents[s.id] = { ...next.agents[s.id], [key]: value }
  else if (s.kind === 'type') next.types[s.name] = { ...next.types[s.name], [key]: value }
  return next
}

export function clearOverride(ov: Overrides, s: Scope): Overrides {
  const next = readOverrides(ov)
  if (s.kind === 'session') {
    // the conversation's reset forgets every override of it
    delete next.session
    delete next.main
    next.agents = {}
    next.types = {}
  } else if (s.kind === 'main') delete next.main
  else if (s.kind === 'agent') delete next.agents[s.id]
  else if (s.kind === 'type') delete next.types[s.name]
  return next
}

export function overrideOf(ov: Overrides, s: Scope): Override | undefined {
  return slot(ov, s)
}

// The settings of one agent: global, then this conversation's, then its
// type's, then main's (for the main agent), then its own.
export function effectiveOptions(global: Options, ov: Overrides, who: { agentId?: string; type?: string }): Options {
  const layers: (Override | undefined)[] = [ov.session, who.type ? ov.types[who.type] : undefined, who.agentId ? undefined : ov.main, who.agentId ? ov.agents[who.agentId] : undefined]
  return Object.assign({}, global, ...layers.filter((l): l is Override => !!l)) as Options
}

// Options to the timings and thresholds the code works with, kept in range
// whatever was stored.
export function toConfig(o: Partial<Options>): Config {
  return {
    quietMs: clamp(Number(o.quiet_secs) || 180, 10, 86400) * 1000,
    waitQuietMs: clamp(Number(o.wait_quiet_secs) || 600, 30, 86400) * 1000,
    recheckCapMs: clamp(Number(o.recheck_cap_secs) || 300, 30, 86400) * 1000,
    minGapMs: o.min_gap_secs === 0 ? 0 : clamp(Number(o.min_gap_secs) || 300, 0, 86400) * 1000,
    probeMs: o.probe_secs === 0 ? 0 : clamp(Number(o.probe_secs) || 10, 2, 300) * 1000,
    probeRecheckMs: clamp(Number(o.probe_recheck_secs) || 60, 10, 3600) * 1000,
    busyCheckMs: clamp(Number(o.busy_check_secs) || 1800, 60, 86400) * 1000,
    minCpuTicks: clamp(Number(o.min_cpu_ticks) || 5, 1, 10000),
    minDiskBytes: clamp(Number(o.min_disk_bytes) || 4096, 1, 1 << 30),
    minNetBytes: clamp(Number(o.min_net_bytes) || 1024, 1, 1 << 30),
    backoffFactor: clamp(Number(o.backoff_factor) || 2, 1, 10),
    backoffMaxMs: clamp(Number(o.backoff_max_secs) || 3600, 60, 86400) * 1000,
    maxChecks: o.max_checks_per_agent === 0 ? 0 : clamp(Math.round(Number(o.max_checks_per_agent)) || 20, 1, 10000),
  }
}
