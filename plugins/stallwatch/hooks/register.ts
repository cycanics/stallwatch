import type { Register } from 'claude-code'
import { parseDiagnosis, tokensOf } from './diagnosis'
import type { Diagnosis } from './diagnosis'
import { needsFork } from './activity'
import { helpText, parseCommand, scopeName, statusText } from './command'
import type { AgentLine } from './command'
import { clearOverride, effectiveOptions, emptyOverrides, readOverrides, setOverride, toConfig } from './config'
import type { Options, Overrides } from './config'
import { MIN_VERSION, platformOf, versionOk } from './platform'
import type { Platform } from './platform'
import { CHECKER_PROMPT, conversationSlice, diagnosisPrompt, pingText } from './prompts'
import { findTasksDir, ownPid, probe } from './probe'
import type { ProbeHost } from './probe'
import { MAIN, atCheckLimit, backoffGapMs, busyLimitMs, isCandidate, newState, nextStreak } from './state'
import type { AgentState, Call, WaitTask } from './state'
import { oneLine, summarizeInput } from './util'
import { tokenText } from './command'

// One module, one session. Every agent of the session (the main
// conversation, subagents, subagents of subagents, teammates) is tracked the
// same way: it has a running turn, or it has not. A running turn with no
// activity for the quiet time is looked at by a read-only subagent of this
// mod's own (the checker), given a cut of that agent's conversation; a
// "stalled" verdict goes to an operator command if one is set, else to the
// agent (to the parent of a subagent).

const agents = new Map<string, AgentState>()

// The wall clock; tests set their own.
let clockNow: () => number = () => Date.now()

function freshRun() {
  return {
    off: false, // the watcher cannot run here: it watches nothing
    offReason: '', // why it is off, for the status
    sessionId: '',
    cwd: '',
    root: '',
    opts: {} as Options,
    overrides: emptyOverrides() as Overrides,
    platform: 'other' as Platform,
    host: undefined as ProbeHost | undefined, // undefined: no probe here, every check goes to the model
    gate: 'unknown' as 'unknown' | 'ok' | 'missing', // can python3 run the checker's read-only gate
    checker: '' as string, // the checker's agent type once registered, '' when it could not be
    gateTold: false,
    stopSeen: false, // a Stop hook has run: the resting-agent check works here
    turnsDone: 0,
    checks: 0,
    tokens: 0,
  }
}

let run = freshRun()

function stateOf(agentId: string | undefined, now: number): AgentState {
  const key = agentId ?? MAIN
  let a = agents.get(key)
  if (!a) {
    a = newState(key, now, agentId)
    agents.set(key, a)
  }
  return a
}

// The settings of one agent: global, then its type's, main's, its own.
function optsFor(a: AgentState): Options {
  return effectiveOptions(run.opts, run.overrides, { agentId: a.agentId, type: a.type })
}

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

// The checker: an agent type this mod registers, hidden from the model and
// spawned by this mod alone. What it may do is held three ways, each enough
// on its own for what it covers:
// 1. Its definition: only Read, Grep, Glob and Bash exist for it (`tools`),
//    the editing and spawning tools are withheld besides. The engine refuses
//    a call to any other tool.
// 2. This mod's `tool.call` hook: every call of a checker runs the gate (a
//    tool not on the list is refused without it); a gate that cannot run,
//    or a hook that fails, refuses the call.
// 3. The gate again, as the checker's own PreToolUse hook (`onFailure:
//    block`), in the engine's hook path beneath every mod.
// Its `permissionMode` is dontAsk, but a session in bypassPermissions (or
// acceptEdits, auto) overrides a subagent's mode, so it is not counted.
export const CHECKER = 'checker'
export const CHECKER_TYPE = 'stallwatch:' + CHECKER
export const CHECKER_TOOLS = ['Read', 'Grep', 'Glob', 'Bash']
export const CHECKER_WITHHELD = ['Write', 'Edit', 'NotebookEdit', 'Agent', 'Task', 'WebFetch', 'WebSearch']

export function gateCommand(root: string): string {
  return 'python3 ' + shellQuote(root + '/scripts/stallwatch-gate.py')
}

export function checkerSpec(root: string, model: string) {
  return {
    name: CHECKER,
    description: 'stallwatch internal: a read-only check of a quiet agent (spawned by the stallwatch mod only)',
    prompt: CHECKER_PROMPT,
    tools: CHECKER_TOOLS,
    disallowedTools: CHECKER_WITHHELD,
    model: model.trim() || 'haiku',
    permissionMode: 'dontAsk',
    maxTurns: 8,
    omitClaudeMd: true,
    background: true as const,
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: gateCommand(root), timeout: 30, onFailure: 'block' }] }] },
  }
}

// The checkers running now, by agent id, and what each one's end resolves.
const checkers = new Map<string, (end: { answer: string; usage: unknown }) => void>()
const ended = new Map<string, { answer: string; usage: unknown }>() // an end heard before the spawn resolved
const checkerIds = new Set<string>() // every checker of this module's life: their loops are never watched
const ignored = (agentId: string | undefined) => !!agentId && checkerIds.has(agentId)
let spawning = 0 // spawns not yet resolved: their first calls may come before the id is known

// Whether a loop is a checker's. While a spawn is unresolved, the roster says.
async function isChecker($: any, agentId: string | undefined): Promise<boolean> {
  if (!agentId) return false
  if (checkers.has(agentId)) return true
  if (spawning === 0) return false
  try {
    const info = (await $.agent.list()).find((x: any) => x.id === agentId)
    return info?.type === CHECKER_TYPE
  } catch {
    return true // cannot tell while a checker starts: held to the gate
  }
}

// Layer 2: the gate, run on the call as PreToolUse would get it. Undefined
// lets the call go on; a text refuses it.
async function gateRefusal($: any, e: any): Promise<string | undefined> {
  if (!CHECKER_TOOLS.includes(e.tool)) return `stallwatch checker: ${e.tool} is not one of its tools`
  const { tool, tool_use_id, agentId, requestMeta, ...input } = e
  try {
    const r = await $.process.run(['python3', run.root + '/scripts/stallwatch-gate.py'], { stdin: JSON.stringify({ tool_name: tool, tool_input: input }), timeoutMs: 30000 })
    if (r.exitCode === 0) return undefined
    return 'stallwatch checker: ' + oneLine(r.stderr || 'refused by the read-only gate', 300)
  } catch (err) {
    return 'stallwatch checker: the read-only gate could not run: ' + oneLine(String(err), 120)
  }
}

async function who($: any, a: AgentState): Promise<{ label: string; parentId?: string; kind: string }> {
  if (!a.agentId) return { label: 'the main conversation', kind: 'main' }
  let parentId: string | undefined
  let kind = 'subagent'
  try {
    const info = (await $.agent.list()).find((x: any) => x.id === a.agentId)
    parentId = info?.parentId
    kind = info?.kind === 'in_process_teammate' ? 'teammate' : 'subagent'
  } catch {
    /* the roster is a nicety */
  }
  return { label: `${kind} ${a.agentId}` + (parentId ? ` (spawned by agent ${parentId})` : ''), parentId, kind }
}

// The gate needs python3 (3.8 or later). Without it every tool call of the
// checker would be refused, so no checker is started at all.
async function gateReady($: any): Promise<boolean> {
  if (run.gate === 'unknown') {
    try {
      const r = await $.process.run(['python3', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { timeoutMs: 10000 })
      run.gate = r.exitCode === 0 ? 'ok' : 'missing'
    } catch {
      run.gate = 'missing'
    }
  }
  return run.gate === 'ok'
}

// The agent's own conversation, cut; '' when the session cannot read it.
async function conversationOf($: any, agentId: string | undefined): Promise<string> {
  try {
    const rows = agentId ? await $.session.messages({ agentId }) : await $.session.messages()
    return Array.isArray(rows) ? conversationSlice(rows) : ''
  } catch {
    return ''
  }
}

// One check: a checker is spawned with the prompt and its end is awaited, up
// to the timeout; then it is stopped.
async function diagnose($: any, prompt: string, o: Options): Promise<Diagnosis & { tokens: number }> {
  const cap = o.recheck_cap_secs
  const unknown = (summary: string, tokens = 0) => ({ verdict: 'unknown' as const, summary, nextCheckSecs: cap, tokens })
  if (!run.checker) return unknown('not checked: the checker agent could not be registered')
  let id: string | undefined
  spawning += 1
  try {
    const r = await $.agent.spawn({ subagentType: run.checker, description: 'stallwatch check', prompt })
    if (r?.deny || !r?.agentId) return unknown('the check could not start: ' + oneLine(String(r?.deny ?? 'no agent'), 160))
    id = r.agentId as string
    checkerIds.add(id)
  } catch (err) {
    return unknown('the check could not start: ' + oneLine(String(err), 160))
  } finally {
    spawning -= 1
  }
  const early = id ? ended.get(id) : undefined
  if (spawning === 0) ended.clear() // ends of other agents heard while spawning
  const agentId = id as string
  agents.delete(agentId) // a checker is not watched
  const end = await new Promise<{ answer: string; usage: unknown } | undefined>(resolve => {
    if (early) {
      resolve(early)
      return
    }
    const timer = $.clock.after(o.check_timeout_secs * 1000, () => {
      checkers.delete(agentId)
      resolve(undefined)
    })
    checkers.set(agentId, v => {
      timer?.cancel?.()
      checkers.delete(agentId)
      resolve(v)
    })
  })
  if (!end) {
    await $.agent.call({ tool: 'TaskStop', input: { task_id: agentId } }).catch(() => undefined)
    return unknown(`the check did not finish in ${o.check_timeout_secs}s`)
  }
  return { ...parseDiagnosis(end.answer, cap), tokens: tokensOf(end.usage) }
}

// Tell an agent. The main conversation takes a prompt. A subagent is sent a
// message: that wakes one that is resting (a parent whose child runs in the
// background, within about 2 s) and reaches a running one at its next tool
// boundary. `$.session.append` is not used: it refuses a resting agent.
async function tell($: any, agentId: string | undefined, text: string): Promise<void> {
  if (!agentId) {
    await $.prompt.submit({ text })
    return
  }
  await $.session.send({ to: { agentId }, text })
}

async function handOff($: any, payload: unknown): Promise<boolean> {
  const cmd = run.opts.on_stalled
  if (!cmd) return false
  try {
    const r = await $.process.run([cmd], { stdin: JSON.stringify(payload), timeoutMs: 30000, cwd: run.cwd })
    return r.exitCode === 0
  } catch {
    return false
  }
}

async function check($: any, a: AgentState): Promise<void> {
  a.checking = true
  const held = a.turnId
  try {
    const now = clockNow()
    const o = optsFor(a)
    const cfg = toConfig(o)
    const w = await who($, a)
    const resting = !a.busy
    const calls: Call[] = resting ? [] : [...a.calls.values()]
    const waiting: WaitTask[] = resting ? [...a.waiting.values()] : []
    const streak = nextStreak(a)

    // What the agent waits on is looked at first, cheaply. Processes that are
    // busy, or output that is moving, mean the work is going on: the model is
    // not asked, and the agent is probed again soon.
    if (cfg.probeMs > 0 && run.host) {
      const match = [...calls.map(k => k.summary), ...waiting.map(t => t.description)].map(m => m.slice(0, 60))
      const act = await probe($, run.host, match, cfg.probeMs, { minCpuTicks: cfg.minCpuTicks, minDiskBytes: cfg.minDiskBytes, minNetBytes: cfg.minNetBytes })
      $.ui.log(`stallwatch probe ${w.label}: ${act.state} (${act.reasons.join(',') || 'nothing moved'}), ${act.moved.length} moved, ${act.changedFiles.length} files changed`, { to: 'debug' })
      if (!needsFork(act)) {
        a.busySince = a.busySince ?? clockNow()
        if (clockNow() - a.busySince < busyLimitMs(streak - 1, cfg)) {
          a.nextCheckAt = clockNow() + cfg.probeRecheckMs
          return
        }
      }
      a.busySince = undefined
    }

    if (atCheckLimit(a, cfg)) {
      a.nextCheckAt = clockNow() + 60000 // looked at again in case the limit is raised
      if (!a.limitTold) {
        a.limitTold = true
        $.ui.toast(`stallwatch: ${w.label} reached ${cfg.maxChecks} model checks; no more this session (max_checks_per_agent)`)
      }
      return
    }
    if (!(await gateReady($))) {
      a.nextCheckAt = clockNow() + Math.max(cfg.minGapMs, cfg.recheckCapMs)
      a.last = { verdict: 'unknown', summary: 'not checked: python3 (3.8+) is needed for the read-only gate', at: clockNow() }
      if (!run.gateTold) {
        run.gateTold = true
        $.ui.toast('stallwatch: python3 not found; the read-only check cannot run, so no model checks are made')
      }
      return
    }

    $.ui.toast('Stale detected, checking...')
    a.checks += 1
    run.checks += 1
    const conversation = await conversationOf($, a.agentId)
    const tasksDir = run.host?.tasksDir || undefined
    const diagnosis = await diagnose($, diagnosisPrompt({ who: w.label, quietMs: now - a.lastAct, now, calls, waiting, tasksDir, conversation }), o)
    a.tokens += diagnosis.tokens
    run.tokens += diagnosis.tokens
    $.ui.log(`stallwatch ${w.label}: ${diagnosis.verdict}: ${diagnosis.summary}`, { to: 'debug' })
    a.last = { verdict: diagnosis.verdict, summary: diagnosis.summary, at: clockNow() }
    // the same quiet wait checked again: each time later
    a.streak = streak
    a.streakMark = a.lastAct
    a.nextCheckAt = clockNow() + backoffGapMs(Math.max(cfg.minGapMs, diagnosis.nextCheckSecs * 1000), streak, cfg)
    if (diagnosis.verdict !== 'stalled') return

    const payload = {
      sessionId: run.sessionId,
      cwd: run.cwd,
      agentId: a.agentId ?? null,
      parentAgentId: w.parentId ?? null,
      kind: w.kind,
      quietSecs: Math.round((clockNow() - a.lastAct) / 1000),
      verdict: diagnosis.verdict,
      summary: diagnosis.summary,
      calls,
      waiting,
    }
    if (a.busy === resting || a.turnId !== held) return // it started or ended a turn while we looked
    if (await handOff($, payload)) return

    if (resting) {
      // It rests waiting on background work: no turn to cancel, nothing to
      // move. The agent that owns the work is told, and it can stop it.
      const text = pingText({
        who: w.label,
        waitingOn: waiting.map(t => `${t.type} ${t.id} (${t.description})`).join(', '),
        quietMs: clockNow() - a.lastAct,
        diagnosis,
        action: 'Nothing was stopped or changed.',
      })
      await tell($, a.agentId, text).catch(() => undefined)
      $.ui.toast('Stalled: ' + w.label + ' waits on stalled background work, told')
      return
    }

    const quietMs = clockNow() - a.lastAct
    if (!a.agentId) {
      // The main conversation: the ping is queued first, so the turn that is
      // cancelled is followed by it; the cancel moves a running foreground
      // Bash call to the background (the process keeps running).
      const text = pingText({
        who: w.label,
        quietMs,
        diagnosis,
        action: 'Its turn was cancelled; a foreground command that was running continues as a background task.',
      })
      void tell($, undefined, text).catch(() => undefined)
      if (held) await $.turn.abort({ turnId: held })
      $.ui.toast('Stalled: turn cancelled, agent told')
      return
    }
    // A subagent (of any depth): its parent is told first.
    const stop = o.stop_stalled_subagents
    const text = pingText({
      who: w.label,
      quietMs,
      diagnosis,
      action: stop ? 'It is being stopped, which kills the command it was running.' : 'It has not been stopped.',
    })
    await tell($, w.parentId, text).catch(() => undefined)
    if (stop) await $.agent.call({ tool: 'TaskStop', input: { task_id: a.agentId } })
    $.ui.toast('Stalled: ' + w.label + (stop ? ' stopped' : ' reported to its parent'))
  } finally {
    a.checking = false
  }
}

// An agent's type is found once, from the roster, the first time it is seen.
async function learnTypes($: any): Promise<void> {
  const unknown = [...agents.values()].filter(a => a.agentId && a.type === undefined)
  if (unknown.length === 0) return
  try {
    const roster: any[] = await $.agent.list()
    for (const a of unknown) a.type = String(roster.find(x => x.id === a.agentId)?.type ?? '') || undefined
  } catch {
    /* tried again at the next tick */
  }
}

// Every 5 s: start a check of each agent that qualifies. The clock does not
// wait for them; the promise is for tests.
async function tick($: any): Promise<void> {
  await learnTypes($)
  const now = clockNow()
  const started: Promise<void>[] = []
  for (const a of agents.values()) {
    if (a.type === CHECKER_TYPE || (a.agentId && checkers.has(a.agentId))) continue // the watcher's own check
    const o = optsFor(a)
    if (o.enabled === false) continue
    if (isCandidate(a, now, toConfig(o))) started.push(check($, a).catch(() => undefined))
  }
  await Promise.all(started)
}

// What the agent's turn left in flight: the Stop hooks list the background
// work the harness tracks (shells, monitors, subagents, workflows).
function recordRest(_$: unknown, e: any, next: any) {
  if (run.off || ignored(e.agent_id)) return next(e)
  run.stopSeen = true
  const a = stateOf(e.agent_id, clockNow())
  a.waiting.clear()
  const tasks: any[] = Array.isArray(e.background_tasks) ? e.background_tasks : []
  for (const t of tasks) {
    if (t && typeof t.id === 'string' && (t.status === 'running' || t.status === 'pending' || t.status === 'backgrounded')) {
      a.waiting.set(t.id, { id: t.id, type: String(t.type), description: oneLine(String(t.command ?? t.description ?? t.type), 160), since: clockNow() })
    }
  }
  return next(e)
}

// Overrides are local to this conversation: kept in the store under its
// session id, so a reload of the watcher (a global setting changes) or a
// resume of the session finds them, and no other session does. Entries of
// sessions untouched for two weeks are dropped.
const LOCAL = 'stallwatch.session.'
const KEEP_MS = 14 * 86400000

async function loadOverrides($: any): Promise<void> {
  try {
    const mine: any = await $.store.get(LOCAL + run.sessionId)
    run.overrides = readOverrides(mine?.overrides)
    for (const key of await $.store.keys()) {
      if (!key.startsWith(LOCAL) || key === LOCAL + run.sessionId) continue
      const old: any = await $.store.get(key)
      if (!old || typeof old.at !== 'number' || clockNow() - old.at > KEEP_MS) await $.store.delete(key)
    }
  } catch {
    /* no store: the overrides last until the next reload */
  }
}

async function saveOverrides($: any): Promise<void> {
  try {
    await $.store.set(LOCAL + run.sessionId, { at: clockNow(), overrides: run.overrides })
  } catch {
    /* kept in memory */
  }
}

// Lines for the status: what this host and this engine allow.
function notes(): string[] {
  const out: string[] = []
  if (run.offReason) out.push(run.offReason)
  if (run.off) return out
  if (run.platform === 'linux') out.push('Probe: Linux (/proc, ss, stat).')
  else if (run.platform === 'darwin') out.push('Probe: macOS (ps, proc_pid_rusage, nettop, lsof). No read/write call byte counts here: a quiet pipeline goes to the model.')
  else out.push('Probe: none on this platform; every check uses the model (model_only_platforms).')
  if (run.host && !run.host.tasksDir) out.push('Output files of tool calls: not found, so moving output is not seen.')
  if (run.gate === 'missing') out.push('Read-only gate: python3 (3.8+) not found, so no model checks are made.')
  if (!run.stopSeen && run.turnsDone > 0)
    out.push('Resting-agent check: no Stop hook has run yet. With Team/Enterprise login or managed settings, classic hooks of user mods never run, and agents resting on background work are not looked at.')
  out.push(`Model checks this session: ${run.checks}` + (run.tokens > 0 ? `, ${tokenText(run.tokens)} on ${run.opts.check_model || 'haiku'} (their cost is in /cost).` : '.'))
  return out
}

// `/stallwatch`: status, on, off, set <option> <value>, reset, with a scope.
// Without a scope a command is local to this conversation; `--global` goes
// through the plugin's own /config rows (every session, persists, reloads the
// watcher); `--agent` and `--type` are overrides of this session.
async function handleCommand($: any, e: any, _next: any) {
  const cmd = parseCommand(String(e.args ?? ''))
  if (cmd.kind === 'help') return { text: helpText() }
  if (cmd.kind === 'error') return { text: `${cmd.message}. /stallwatch help` }
  if (cmd.kind === 'status') {
    await learnTypes($)
    const now = clockNow()
    const lines: AgentLine[] = [...agents.values()].map(a => {
      const o = optsFor(a)
      const cfg = toConfig(o)
      const differs = Object.keys(o).filter(k => (o as any)[k] !== (run.opts as any)[k]).map(k => `${k}=${String((o as any)[k])}`).join(', ')
      return {
        label: a.agentId ? `agent ${a.agentId}` : 'main conversation',
        type: a.type,
        state: a.busy ? 'running turn' : a.waiting.size > 0 ? `resting, waiting on ${a.waiting.size} background task${a.waiting.size === 1 ? '' : 's'}` : 'resting',
        quietMs: now - a.lastAct,
        nextCheckInMs: a.nextCheckAt - now,
        differs,
        watched: o.enabled !== false,
        checks: a.checks,
        maxChecks: cfg.maxChecks,
        tokens: a.tokens,
        last: a.last ? { verdict: a.last.verdict, summary: a.last.summary, atMs: a.last.at } : undefined,
      }
    })
    return { text: statusText(run.opts.enabled !== false, toConfig(run.opts), run.overrides, lines, now, notes()) }
  }
  if (cmd.scope.kind === 'global') {
    if (cmd.kind === 'reset') return { text: 'reset clears this conversation\'s overrides: use no scope, --agent <id> or --type <name>' }
    const key = cmd.kind === 'set' ? cmd.key : 'enabled'
    const value = cmd.kind === 'set' ? cmd.value : cmd.kind === 'on'
    const r = await $.config.set({ key: `stallwatch.${key}`, value })
    if (r?.deny) return { text: String(r.deny) }
    if (cmd.kind === 'on') return { text: 'on.' }
    if (cmd.kind === 'off') return { text: 'off. /stallwatch on turns it on again.' }
    return { text: `${key} = ${String(value)} globally` }
  }
  if (cmd.kind === 'reset') run.overrides = clearOverride(run.overrides, cmd.scope)
  else if (cmd.kind === 'set') run.overrides = setOverride(run.overrides, cmd.scope, cmd.key, cmd.value)
  else run.overrides = setOverride(run.overrides, cmd.scope, 'enabled', cmd.kind === 'on')
  await saveOverrides($)
  const where = scopeName(cmd.scope)
  if (cmd.kind === 'reset') return { text: `overrides ${where} cleared` }
  if (cmd.kind === 'set') return { text: `${cmd.key} = ${String(cmd.value)} ${where}` }
  return { text: `${cmd.kind} ${where}` }
}

// The engine's version: below the minimum, `$.agent.call` is missing.
// An engine that cannot say is let through: `engines` in plugin.json is the
// pin, and a missing call only fails the stop of a stalled subagent.
async function engineOk($: any): Promise<boolean> {
  try {
    const v = await $.session.version()
    if (v && typeof v.version === 'string') return versionOk(v.base ?? v.version)
  } catch {
    /* no $.session.version */
  }
  return true
}

async function detectPlatform($: any): Promise<Platform> {
  let sysname: string | undefined
  let platform: string | undefined
  try {
    sysname = (await $.session.machine())?.sysname
  } catch {
    /* older engine */
  }
  if (!sysname) {
    try {
      platform = (await $.session.info())?.platform
    } catch {
      /* older engine */
    }
  }
  return platformOf(sysname, platform)
}

// Shown once per machine and reason, so a session start is not noisy.
async function noticeOnce($: any, key: string, text: string): Promise<void> {
  try {
    if (await $.store.get('stallwatch.notice.' + key)) return
    await $.store.set('stallwatch.notice.' + key, { at: clockNow() })
  } catch {
    /* no store: show it */
  }
  $.ui.toast(text)
}

export const register: Register = (on, options) => {
  const o = options as unknown as Options
  agents.clear()
  checkers.clear()
  ended.clear()
  checkerIds.clear()
  spawning = 0
  run = freshRun()
  run.opts = o

  const enabled = o.enabled !== false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'stallwatch', description: 'Show, turn off or on, and configure the stalled-agent watcher', argumentHint: '[status|on|off|set <option> <value>|help]', immediate: true })
    if (!enabled) {
      run.off = true
      return next(e)
    }
    if (!(await engineOk($))) {
      run.off = true
      run.offReason = `Off: needs Claude Code ${MIN_VERSION} or later.`
      await noticeOnce($, 'version', `stallwatch is off: it needs Claude Code ${MIN_VERSION} or later`)
      return next(e)
    }
    run.platform = await detectPlatform($)
    if (run.platform === 'other' && o.model_only_platforms !== true) {
      run.off = true
      run.offReason = 'Off on this platform: no process probe here. /stallwatch set model_only_platforms true --global watches anyway, every check by the model.'
      await noticeOnce($, 'platform', 'stallwatch is off on this platform (no process probe); set model_only_platforms to use model-only checks')
      return next(e)
    }
    run.sessionId = await $.session.id()
    await loadOverrides($)
    run.cwd = await $.session.cwd()
    run.root = $.plugin.root
    if (run.platform !== 'other') {
      const root = await ownPid($)
      if (root > 0) {
        run.host = {
          kind: run.platform,
          root,
          tasksDir: await findTasksDir($, run.sessionId),
          python: 'python3',
          helper: run.root + '/scripts/darwin-rusage.py',
        }
      }
    }
    try {
      run.checker = (await $.agent.register(checkerSpec(run.root, String(o.check_model ?? 'haiku')) as any))?.agent ?? ''
    } catch (err) {
      run.checker = ''
      run.offReason = 'The checker agent could not be registered (' + oneLine(String(err), 160) + '): no model checks are made.'
    }
    $.clock.every(5000, () => void tick($))
    return next(e)
  })

  // The checker is this mod's alone: never offered to the model.
  on('agent.offer', { agent: CHECKER_TYPE }, () => ({ isOffered: false }))

  // Layer 2 of the checker's confinement. Every other call passes untouched.
  on('tool.call', async ($, e, next) => {
    if (!e.agentId || !(await isChecker($, e.agentId))) return next(e)
    const refusal = await gateRefusal($, e)
    return refusal ? { deny: refusal } : next(e)
  }).catch(async ($, e, next) => {
    if (e.agentId && (checkerIds.has(e.agentId) || spawning > 0)) return { deny: 'stallwatch checker: the read-only gate failed' }
    return next(e)
  })

  on('command.run', { command: 'stallwatch' }, handleCommand as any)

  on('turn.start', (_$, e, next) => {
    if (run.off || ignored(e.agentId)) return next(e)
    const a = stateOf(e.agentId, clockNow())
    a.waiting.clear()
    a.busy = true
    a.turnId = e.turnId
    a.lastAct = clockNow()
    a.nextCheckAt = 0
    a.calls.clear()
    return next(e)
  })

  on('turn.complete', (_$, e, next) => {
    if (e.agentId && (checkers.has(e.agentId) || checkerIds.has(e.agentId) || spawning > 0)) {
      const end = { answer: String(e.answer ?? ''), usage: e.usage }
      const done = checkers.get(e.agentId)
      if (done) done(end)
      else if (spawning > 0 && !checkerIds.has(e.agentId)) ended.set(e.agentId, end) // read once the spawn resolves, if it is a checker's
      if (checkerIds.has(e.agentId)) {
        agents.delete(e.agentId)
        return next(e)
      }
    }
    if (run.off) return next(e)
    const a = stateOf(e.agentId, clockNow())
    a.busy = false
    a.turnId = undefined
    a.lastAct = clockNow() // the wait is counted from here
    a.calls.clear()
    run.turnsDone += 1
    return next(e)
  })

  // What the agent's turn left in flight is recorded by the Stop hooks.
  on('classic.Stop', recordRest as any).catch((_$, e, next) => next(e))
  on('classic.SubagentStop', recordRest as any).catch((_$, e, next) => next(e))

  on('turn.step', async function* (_$, e, next) {
    if (!run.off && !ignored(e.agentId)) stateOf(e.agentId, clockNow()).lastAct = clockNow()
    return yield* next(e)
  })

  on('session.append', (_$, e, next) => {
    if (run.off || ignored(e.agentId)) return next(e)
    const a = stateOf(e.agentId, clockNow())
    a.lastAct = clockNow()
    const content: any = (e as any).message?.content
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'tool_use' && typeof b.id === 'string') {
          a.calls.set(b.id, { id: b.id, name: String(b.name), summary: summarizeInput(String(b.name), b.input), since: clockNow() })
        } else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          a.calls.delete(b.tool_use_id)
        }
      }
    }
    return next(e)
  }).catch((_$, e, next) => next(e))
}

// For the tests: the state and the clock's tick, as the module sees them.
export const internals = {
  agents,
  get run() {
    return run
  },
  tick,
  setClock(fn: () => number) {
    clockNow = fn
  },
}
