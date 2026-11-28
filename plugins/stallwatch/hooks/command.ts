// The `/stallwatch` command: what it accepts, and what it answers. Pure.

import { OPTIONS, PER_AGENT, overrideOf } from './config'
import type { Options, Override, Overrides, Scope } from './config'
import type { Config } from './state'
import { ageText } from './util'

export type Command =
  | { kind: 'status' }
  | { kind: 'help' }
  | { kind: 'on'; scope: Scope }
  | { kind: 'off'; scope: Scope }
  | { kind: 'set'; scope: Scope; key: keyof Options; value: number | string | boolean }
  | { kind: 'reset'; scope: Scope }
  | { kind: 'error'; message: string }

// Words, minus the scope flags. With none, a command is local to this
// conversation: every agent of it, the main one and its subagents; `--main`
// is the main agent alone, `--global` the plugin's own settings, `--agent
// <id>` one agent of this session, `--type <name>` every agent of a type in
// this session.
function takeScope(words: string[]): { scope: Scope; rest: string[] } | { error: string } {
  let scope: Scope = { kind: 'session' }
  const rest: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (w === '--global') scope = { kind: 'global' }
    else if (w === '--main') scope = { kind: 'main' }
    else if (w === '--agent' || w === '--type') {
      const v = words[i + 1]
      if (!v || v.startsWith('--')) return { error: `${w} needs a ${w === '--agent' ? 'agent id' : 'type name'}` }
      scope = w === '--agent' ? { kind: 'agent', id: v } : { kind: 'type', name: v }
      i++
    } else rest.push(w)
  }
  return { scope, rest }
}

export function parseCommand(args: string): Command {
  const all = args.trim().split(/\s+/).filter(w => w.length > 0)
  const taken = takeScope(all)
  if ('error' in taken) return { kind: 'error', message: taken.error }
  const { scope, rest } = taken
  const verb = rest[0] ?? 'status'
  if (verb === 'status' || verb === 'show') return { kind: 'status' }
  if (verb === 'help' || verb === '?') return { kind: 'help' }
  if (verb === 'on' || verb === 'enable') return { kind: 'on', scope }
  if (verb === 'off' || verb === 'disable') return { kind: 'off', scope }
  if (verb === 'reset') return scope.kind === 'global' ? { kind: 'error', message: 'reset clears this conversation\'s overrides: use no scope, --agent <id> or --type <name>' } : { kind: 'reset', scope }
  if (verb !== 'set') return { kind: 'error', message: `unknown subcommand "${verb}"` }
  const key = rest[1]
  if (!key) return { kind: 'error', message: 'set what? set <option> <value> [--global | --agent <id> | --type <name>]' }
  if (!(key in OPTIONS)) return { kind: 'error', message: `unknown option "${key}"; /stallwatch help lists them` }
  const k = key as keyof Options
  if (scope.kind !== 'global' && !PER_AGENT.includes(k)) return { kind: 'error', message: `${key} is global only: add --global` }
  const spec = OPTIONS[k]
  const raw = rest.slice(2).join(' ')
  if (k === 'on_stalled' && raw !== '' && !raw.startsWith('/')) return { kind: 'error', message: 'on_stalled is an absolute path (or empty for none)' }
  if (spec.type === 'string') return { kind: 'set', scope, key: k, value: raw }
  if (raw === '') return { kind: 'error', message: `${key} needs a value` }
  if (spec.type === 'boolean') {
    if (/^(true|on|yes|1)$/i.test(raw)) return { kind: 'set', scope, key: k, value: true }
    if (/^(false|off|no|0)$/i.test(raw)) return { kind: 'set', scope, key: k, value: false }
    return { kind: 'error', message: `${key} is true or false` }
  }
  const n = Number(raw)
  if (!Number.isFinite(n)) return { kind: 'error', message: `${key} is a number` }
  if (n < spec.min || n > spec.max) return { kind: 'error', message: `${key} is between ${spec.min} and ${spec.max}` }
  return { kind: 'set', scope, key: k, value: n }
}

export function scopeName(s: Scope): string {
  if (s.kind === 'global') return 'globally'
  if (s.kind === 'session') return 'for this conversation (every agent of it)'
  if (s.kind === 'main') return 'for the main agent of this conversation'
  return s.kind === 'agent' ? `for agent ${s.id}` : `for agents of type ${s.name}`
}

export function helpText(): string {
  const rows = (Object.keys(OPTIONS) as (keyof Options)[]).map(k => {
    const s = OPTIONS[k]
    return `  ${k}${s.type === 'number' ? ` (${s.min}-${s.max})` : ''} - ${s.what}`
  })
  return [
    '/stallwatch [status] | on | off | set <option> <value> | reset | help   [scope]',
    '',
    'Scope: none = local to this conversation, every agent of it (kept with its session id: /clear starts',
    '  a conversation without them, resuming this one brings them back).',
    '  --main = the main agent alone, --agent <id> = one agent, --type <name> = every agent of a type,',
    '  all in this conversation; --global = the plugin\'s own /config rows: every session, persists, reloads the watcher.',
    'An agent\'s settings are the global ones, then this conversation\'s, then its type\'s, then --main\'s (main agent only), then its own.',
    '/stallwatch off stops watching every agent of this conversation; off --agent <id> one agent; reset forgets every override of this conversation.',
    '',
    'Options:',
    ...rows,
  ].join('\n')
}

export type AgentLine = {
  label: string
  type?: string
  state: string // 'running turn', 'resting, waiting on 2 background tasks', 'resting'
  quietMs: number
  nextCheckInMs: number // <= 0: due when it qualifies
  differs: string // its settings where they differ from the global ones, '' if they do not
  watched: boolean
  checks: number // model checks of it in this session
  maxChecks: number // its limit, 0 = none
  tokens: number // what its checks used
  last?: { verdict: string; summary: string; atMs: number }
}

function showOverride(o: Override | undefined): string {
  return o ? Object.entries(o).map(([k, v]) => `${k}=${String(v)}`).join(', ') : ''
}

// A token count in a few characters: 950, 12.3k, 1.2M.
export function tokenText(n: number): string {
  if (n < 1000) return `${Math.round(n)} tokens`
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k tokens`
  return `${(n / 1e6).toFixed(1)}M tokens`
}

export function statusText(enabled: boolean, cfg: Config, ov: Overrides, agents: AgentLine[], now: number, notes: string[] = []): string {
  if (!enabled) return 'Off globally. /stallwatch on turns it on.'
  if (notes[0]?.startsWith('Off')) return notes.join('\n')
  const s = (ms: number) => Math.round(ms / 1000) + 's'
  const lines = [
    'On.',
    `Global: looks at a running turn quiet for ${s(cfg.quietMs)}, or a resting agent waiting on background work for ${s(cfg.waitQuietMs)}.`,
    cfg.probeMs > 0
      ? `Probe ${s(cfg.probeMs)} window; busy means CPU >= ${cfg.minCpuTicks} ticks, disk >= ${cfg.minDiskBytes} B, network received >= ${cfg.minNetBytes} B, or any read/write call bytes; busy for ${s(cfg.busyCheckMs)}: model anyway.`
      : 'Probe off: every candidate goes to the model.',
    `Model checks: at most one per agent per ${s(cfg.minGapMs)}, re-check capped at ${s(cfg.recheckCapMs)}` +
      (cfg.backoffFactor > 1 ? `; the same quiet wait backs off x${cfg.backoffFactor} each check, up to ${s(cfg.backoffMaxMs)}` : '; no backoff') +
      (cfg.maxChecks > 0 ? `; at most ${cfg.maxChecks} per agent this session.` : '; no limit per agent.'),
    ...notes,
  ]
  const own: string[] = []
  const sessionO = showOverride(overrideOf(ov, { kind: 'session' }))
  if (sessionO) own.push(`  every agent: ${sessionO}`)
  const mainO = showOverride(overrideOf(ov, { kind: 'main' }))
  if (mainO) own.push(`  main agent: ${mainO}`)
  for (const [t, o] of Object.entries(ov.types)) if (showOverride(o)) own.push(`  type ${t}: ${showOverride(o)}`)
  for (const [id, o] of Object.entries(ov.agents)) if (showOverride(o)) own.push(`  agent ${id}: ${showOverride(o)}`)
  if (own.length > 0) lines.push('Overrides (this conversation):', ...own)
  if (agents.length === 0) lines.push('No agent tracked yet.')
  for (const a of agents) {
    const next = a.nextCheckInMs > 0 ? `, next look in ${ageText(a.nextCheckInMs)}` : ''
    const last = a.last ? `; last verdict ${a.last.verdict} ${ageText(now - a.last.atMs)} ago: ${a.last.summary}` : ''
    const t = a.type ? ` [${a.type}]` : ''
    const w = a.watched ? '' : ' (not watched)'
    const d = a.differs ? ` {${a.differs}}` : ''
    const n = a.checks > 0 || a.maxChecks > 0 ? `, ${a.checks}${a.maxChecks > 0 ? '/' + a.maxChecks : ''} checks` + (a.tokens > 0 ? ` (${tokenText(a.tokens)})` : '') : ''
    const capped = a.maxChecks > 0 && a.checks >= a.maxChecks ? ' (limit reached)' : ''
    lines.push(`- ${a.label}${t}${w}${d}: ${a.state}, quiet ${ageText(a.quietMs)}${n}${capped}${next}${last}`)
  }
  return lines.join('\n')
}
