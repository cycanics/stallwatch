import type { Register } from 'claude-code'
import { parseDiagnosis, tokensOf } from './diagnosis'
import type { Diagnosis } from './diagnosis'
import { needsFork, normCommand } from './activity'
import type { Selection } from './activity'
import { helpText, parseCommand, scopeName, statusText } from './command'
import type { AgentLine } from './command'
import { clearOverride, effectiveOptions, emptyOverrides, readOverrides, setOverride, toConfig } from './config'
import type { Options, Overrides } from './config'
import { MIN_VERSION, platformOf, versionOk } from './platform'
import type { Platform } from './platform'
import { CHECKER_PROMPT, WAKE_TEXT, conversationSlice, diagnosisPrompt, pingText } from './prompts'
import { findTasksDir, ownPid, probe } from './probe'
import type { ProbeHost } from './probe'
import { ENDED, MAIN, atCheckLimit, backoffGapMs, busyLimitMs, isCandidate, newState, nextStreak } from './state'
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
    stale: false, // the conversation changed (/clear, resume): its id, overrides and tasks dir are read again
    pluginName: 'stallwatch', // $.plugin.name once the session starts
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

const isAgentCall = (c: Call) => c.name === 'Agent' || c.name === 'Task'

// Whether an agent's turn waits on a foreground subagent: an Agent call of
// it is open.
function waitsOnChild(a: AgentState): boolean {
  for (const c of a.calls.values()) if (isAgentCall(c)) return true
  return false
}

// Whether a subagent of it has a running turn.
function childBusy(a: AgentState): boolean {
  for (const c of agents.values()) if (c !== a && c.parent === a.key && c.busy && !ENDED.has(c.status ?? '')) return true
  return false
}

// Something was seen of an agent. While its parent waits on it through an
// open Agent call, that counts for the parent too, and so on up.
function touch(a: AgentState, now: number): void {
  a.lastAct = now
  let child = a
  for (let depth = 0; depth < 16 && child.parent; depth++) {
    const parent = agents.get(child.parent)
    if (!parent || parent === child || !waitsOnChild(parent)) break
    parent.lastAct = now
    child = parent
  }
}

const samePlugin = (name: unknown) => typeof name === 'string' && (name === run.pluginName || name === 'stallwatch' || name.startsWith('stallwatch@'))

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

// `-I`: isolated, so no PYTHON* variable, user site or file beside the
// script changes what the gate runs.
export function gateCommand(root: string): string {
  return 'python3 -I ' + shellQuote(root + '/scripts/stallwatch-gate.py')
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
const checkerIds = new Set<string>() // every checker of this module's life, timed out or not: gated, never watched
const notChecker = new Set<string>() // agents the roster showed are not a checker
const ignored = (agentId: string | undefined) => !!agentId && checkerIds.has(agentId)
let spawning = 0 // spawns not yet resolved: their first calls may come before the id is known

// Whether a loop is a checker's: one this module spawned (by id, also after
// it timed out), one whose events come from this plugin's own spawn
// (`next.origin`), or one the roster lists as this mod's checker type or as
// spawned by this plugin: that covers a checker started before a reload or
// a resume. An agent the roster does not list while a spawn is pending may
// be the new checker: 'pending', and its calls are refused.
async function checkerState($: any, agentId: string | undefined, origin: unknown): Promise<'checker' | 'pending' | 'other'> {
  if (!agentId) return 'other'
  if (checkerIds.has(agentId)) return 'checker'
  if (samePlugin((origin as any)?.plugin)) {
    checkerIds.add(agentId)
    return 'checker'
  }
  if (notChecker.has(agentId)) return 'other'
  let roster: any[]
  try {
    roster = await $.agent.list()
  } catch {
    return spawning > 0 || checkers.size > 0 ? 'checker' : 'other' // cannot tell while a check runs: held to the gate
  }
  const info = Array.isArray(roster) ? roster.find((x: any) => x?.id === agentId) : undefined
  if (info) {
    if (info.type === CHECKER_TYPE || samePlugin(info.spawnedBy)) {
      checkerIds.add(agentId)
      return 'checker'
    }
    notChecker.add(agentId)
    return 'other'
  }
  return spawning > 0 ? 'pending' : 'other'
}

// Layer 2: the gate, run on the call as PreToolUse would get it. Undefined
// lets the call go on; a text refuses it.
async function gateRefusal($: any, e: any): Promise<string | undefined> {
  if (!CHECKER_TOOLS.includes(e.tool)) return `stallwatch checker: ${e.tool} is not one of its tools`
  const { tool, tool_use_id, agentId, requestMeta, ...input } = e
  try {
    const r = await $.process.run(['python3', '-I', run.root + '/scripts/stallwatch-gate.py'], { stdin: JSON.stringify({ tool_name: tool, tool_input: input, cwd: run.cwd || undefined }), timeoutMs: 30000 })
    if (r.exitCode === 0) return undefined
    return 'stallwatch checker: ' + oneLine(r.stderr || 'refused by the read-only gate', 300)
  } catch (err) {
    return 'stallwatch checker: the read-only gate could not run: ' + oneLine(String(err), 120)
  }
}

const log = ($: any, text: string) => {
  try {
    $.ui.log(text, { to: 'debug' })
  } catch {
    /* no log */
  }
}

// Stops a checker and makes sure it stopped: TaskStop, then the roster must
// show it ended (or no longer list it); once more if not. Every failure is
// logged. It stays in checkerIds either way, so its calls stay gated.
async function stopChecker($: any, id: string): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await $.agent.call({ tool: 'TaskStop', input: { task_id: id } })
      if (r?.deny) log($, `stallwatch: TaskStop of checker ${id} refused: ${oneLine(String(r.deny), 200)}`)
    } catch (err) {
      log($, `stallwatch: TaskStop of checker ${id} failed: ${oneLine(String(err), 200)}`)
    }
    let status: string | undefined
    try {
      status = (await $.agent.list()).find((x: any) => x?.id === id)?.status
    } catch (err) {
      log($, `stallwatch: could not read the roster after stopping checker ${id}: ${oneLine(String(err), 200)}`)
      return false
    }
    if (status === undefined || ENDED.has(status)) return true
    log($, `stallwatch: checker ${id} is still ${status} after TaskStop (attempt ${attempt})`)
  }
  return false
}

async function who($: any, a: AgentState): Promise<{ label: string; parentId?: string; kind: string; status?: string }> {
  if (!a.agentId) return { label: 'the main conversation', kind: 'main' }
  let parentId: string | undefined = a.parent && a.parent !== MAIN ? a.parent : undefined
  let kind = 'subagent'
  let status = a.status
  try {
    const info = (await $.agent.list()).find((x: any) => x.id === a.agentId)
    if (info) {
      parentId = info.parentId
      status = info.status
      kind = info.kind === 'in_process_teammate' ? 'teammate' : 'subagent'
    }
  } catch {
    /* the roster is a nicety */
  }
  return { label: `${kind} ${a.agentId}` + (parentId ? ` (spawned by agent ${parentId})` : ''), parentId, kind, status }
}

// The gate needs python3 (3.8 or later). Without it every tool call of the
// checker would be refused, so no checker is started at all.
async function gateReady($: any): Promise<boolean> {
  if (run.gate === 'unknown') {
    try {
      const r = await $.process.run(['python3', '-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { timeoutMs: 10000 })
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
    const stopped = await stopChecker($, agentId)
    if (!stopped) $.ui.toast(`stallwatch: the check ${agentId} timed out and could not be stopped; its calls stay gated`)
    return unknown(`the check did not finish in ${o.check_timeout_secs}s`)
  }
  return { ...parseDiagnosis(end.answer, cap), tokens: tokensOf(end.usage) }
}

// A report reaches an agent as a stallwatch reminder in its own
// conversation (`$.session.append`, a user-role row the model reads as the
// plugin's, never as the person's words), not as a prompt. It rides the
// agent's next model request. Where that is not soon, it is followed by
// something that wakes the agent and carries none of the checker's words:
// - the main conversation, resting: a prompt of fixed text (WAKE_TEXT);
// - the main conversation, its turn cancelled: the same prompt after the cancel;
// - the main conversation, its turn running (waiting on a foreground
//   subagent, say): nothing more for the model, which reads it when the call
//   returns; a notice for the person, who sees it now;
// - a subagent, running: the reminder alone; resting: a message
//   (`$.session.send`), which wakes it.
// A subagent that has ended is never told. A route that cannot be used
// falls back to sending the report itself.
async function appendReport($: any, agentId: string | undefined, text: string): Promise<boolean> {
  try {
    const r = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] }, ...(agentId ? { agentId } : {}) })
    if (r?.deny) {
      log($, `stallwatch: the report to ${agentId ?? 'main'} was refused: ${oneLine(String(r.deny), 200)}`)
      return false
    }
    return true
  } catch (err) {
    log($, `stallwatch: the report to ${agentId ?? 'main'} could not be added: ${oneLine(String(err), 200)}`)
    return false
  }
}

async function notice($: any, text: string): Promise<void> {
  try {
    await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } })
  } catch {
    /* the toast says it too */
  }
}

async function agentEnded($: any, agentId: string): Promise<boolean> {
  try {
    const info = (await $.agent.list()).find((x: any) => x?.id === agentId)
    if (info) {
      const st = agents.get(agentId)
      if (st) st.status = info.status
      return ENDED.has(String(info.status))
    }
  } catch {
    /* not known: told */
  }
  return ENDED.has(agents.get(agentId)?.status ?? '')
}

// Returns how the report went, for the log: 'ended' when nobody was told.
async function tell($: any, agentId: string | undefined, text: string, abortTurnId?: string): Promise<string> {
  if (!agentId) {
    const main = agents.get(MAIN)
    const appended = await appendReport($, undefined, text)
    if (abortTurnId) {
      await $.turn.abort({ turnId: abortTurnId })
      await $.prompt.submit({ text: appended ? WAKE_TEXT : text })
      return appended ? 'reminder, turn cancelled, wake prompt' : 'turn cancelled, prompt'
    }
    if (main?.busy) {
      await notice($, text)
      if (appended) return 'reminder (main turn running), notice'
      await $.prompt.submit({ text })
      return 'prompt (queued behind the running turn), notice'
    }
    await $.prompt.submit({ text: appended ? WAKE_TEXT : text })
    return appended ? 'reminder, wake prompt' : 'prompt'
  }
  if (await agentEnded($, agentId)) return 'ended'
  if (agents.get(agentId)?.busy && (await appendReport($, agentId, text))) return 'reminder'
  await $.session.send({ to: { agentId }, text })
  return 'message'
}

let handlerTold = false

async function handOff($: any, payload: unknown): Promise<boolean> {
  const cmd = run.opts.on_stalled
  if (!cmd) return false
  if (!String(cmd).startsWith('/')) {
    if (!handlerTold) {
      handlerTold = true
      $.ui.toast('stallwatch: on_stalled must be an absolute path; it is not run')
    }
    return false
  }
  try {
    const r = await $.process.run([cmd], { stdin: JSON.stringify(payload), timeoutMs: 30000, cwd: run.cwd })
    return r.exitCode === 0
  } catch {
    return false
  }
}

// What the probe looks at for an agent: the shells of its open Bash calls
// and of the background tasks it started or waits on, and their output files.
function selectionOf(a: AgentState, calls: Call[], waiting: WaitTask[]): Selection {
  const taskIds = new Set<string>([...a.owned, ...waiting.map(t => t.id)])
  const commands = [...calls.map(c => c.command ?? ''), ...waiting.map(t => t.command ?? '')].filter(Boolean)
  return { taskIds: [...taskIds], commands }
}

async function check($: any, a: AgentState): Promise<void> {
  a.checking = true
  const held = a.turnId
  // What the agent was doing when the check began. Anything seen of it
  // since (a step, a row, a turn starting or ending, its tasks changing)
  // means it is not stalled any more: then nothing is done.
  const mark = { lastAct: a.lastAct, turnId: a.turnId, busy: a.busy, waiting: [...a.waiting.keys()].join('\n') }
  const unchanged = () =>
    agents.get(a.key) === a && a.lastAct === mark.lastAct && a.turnId === mark.turnId && a.busy === mark.busy && [...a.waiting.keys()].join('\n') === mark.waiting
  try {
    const now = clockNow()
    const o = optsFor(a)
    const cfg = toConfig(o)
    const w = await who($, a)
    const resting = !a.busy
    const calls: Call[] = resting ? [] : [...a.calls.values()]
    const waiting: WaitTask[] = resting ? [...a.waiting.values()] : []
    const streak = nextStreak(a)

    if (atCheckLimit(a, cfg)) {
      a.nextCheckAt = clockNow() + 60000 // looked at again in case the limit is raised; no probe
      if (!a.limitTold) {
        a.limitTold = true
        $.ui.toast(`stallwatch: ${w.label} reached ${cfg.maxChecks} model checks; no more this session (max_checks_per_agent)`)
      }
      return
    }

    // What the agent waits on is looked at first, cheaply. Processes that are
    // busy, or output that is moving, mean the work is going on: the model is
    // not asked, and the agent is probed again soon.
    if (cfg.probeMs > 0 && run.host) {
      const act = await probe($, run.host, selectionOf(a, calls, waiting), cfg.probeMs, { minCpuTicks: cfg.minCpuTicks, minDiskBytes: cfg.minDiskBytes, minNetBytes: cfg.minNetBytes })
      log($, `stallwatch probe ${w.label}: ${act.state} (${act.reasons.join(',') || 'nothing moved'}), ${act.moved.length} moved, ${act.changedFiles.length} files changed`)
      if (!needsFork(act)) {
        a.busySince = a.busySince ?? clockNow()
        if (clockNow() - a.busySince < busyLimitMs(streak - 1, cfg)) {
          a.nextCheckAt = clockNow() + cfg.probeRecheckMs
          return
        }
      }
      a.busySince = undefined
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
    log($, `stallwatch ${w.label}: ${diagnosis.verdict}: ${diagnosis.summary}`)
    a.last = { verdict: diagnosis.verdict, summary: diagnosis.summary, at: clockNow() }
    // the same quiet wait checked again: each time later
    a.streak = streak
    a.streakMark = a.lastAct
    a.nextCheckAt = clockNow() + backoffGapMs(Math.max(cfg.minGapMs, diagnosis.nextCheckSecs * 1000), streak, cfg)
    if (diagnosis.verdict !== 'stalled') return

    const settled = (stage: string) => {
      if (unchanged()) return true
      log($, `stallwatch ${w.label}: active again ${stage}; nothing done`)
      return false
    }
    if (!settled('during the check')) return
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
    if (await handOff($, payload)) return
    if (!settled('after on_stalled')) return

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
      const how = await tell($, a.agentId, text).catch(err => 'failed: ' + oneLine(String(err), 120))
      log($, `stallwatch ${w.label}: told (${how})`)
      if (how === 'ended') {
        agents.delete(a.key)
        return
      }
      $.ui.toast('Stalled: ' + w.label + ' waits on stalled background work, told')
      return
    }

    const quietMs = clockNow() - a.lastAct
    if (!a.agentId) {
      // The main conversation: the report goes in, its turn is cancelled
      // (a running foreground command goes on as a background task), and a
      // prompt of fixed text starts the next turn, which reads the report.
      const text = pingText({ who: w.label, quietMs, diagnosis, action: CANCEL_ACTION })
      if (!settled('before the cancel')) return
      const how = await tell($, undefined, text, held).catch(err => 'failed: ' + oneLine(String(err), 120))
      log($, `stallwatch ${w.label}: told (${how})`)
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
    if (!settled('before telling its parent')) return
    const how = await tell($, w.parentId, text).catch(err => 'failed: ' + oneLine(String(err), 120))
    log($, `stallwatch ${w.label}: its parent told (${how})`)
    if (stop) {
      if (!settled('before the stop')) return
      try {
        const r = await $.agent.call({ tool: 'TaskStop', input: { task_id: a.agentId } })
        if (r?.deny) log($, `stallwatch: TaskStop of ${w.label} refused: ${oneLine(String(r.deny), 200)}`)
      } catch (err) {
        log($, `stallwatch: TaskStop of ${w.label} failed: ${oneLine(String(err), 200)}`)
      }
    }
    $.ui.toast('Stalled: ' + w.label + (stop ? ' stopped' : ' reported to its parent'))
  } finally {
    a.checking = false
  }
}

// What the main conversation is told when its turn is cancelled. Measured
// on Claude Code 2.1.332: `$.turn.abort` moves a running foreground Bash
// call to the background (its result says so) and the process keeps
// running; it is not stopped.
export const CANCEL_ACTION = 'Its turn was cancelled; a foreground command that was running continues as a background task (TaskStop stops it).'

// The roster, read once per tick while subagents are tracked: each one's
// type, parent and status. A subagent that has ended, or that the roster no
// longer lists, is forgotten once its turn is over, and so is a parent's
// wait on it.
async function refreshRoster($: any): Promise<void> {
  const subs = [...agents.values()].filter(a => a.agentId)
  const waitsOnAgents = [...agents.values()].some(a => [...a.waiting.values()].some(t => t.type === 'subagent'))
  if (subs.length === 0 && !waitsOnAgents) return
  let roster: any[]
  try {
    roster = await $.agent.list()
  } catch {
    return // tried again at the next tick
  }
  if (!Array.isArray(roster)) return
  const byId = new Map<string, any>(roster.filter(x => x && typeof x.id === 'string').map(x => [x.id, x]))
  for (const a of subs) {
    const info = byId.get(a.agentId as string)
    if (info) {
      a.rostered = true
      a.type = String(info.type ?? '') || undefined
      a.parent = typeof info.parentId === 'string' ? info.parentId : MAIN
      a.status = String(info.status ?? '')
    }
    if (a.busy || a.checking) continue
    if (!info || ENDED.has(a.status ?? '')) agents.delete(a.key)
  }
  for (const a of agents.values()) {
    for (const t of [...a.waiting.values()]) {
      if (t.type !== 'subagent') continue
      const info = byId.get(t.id)
      if (!info || ENDED.has(String(info.status))) a.waiting.delete(t.id)
    }
  }
}

// /clear and resume end this conversation and go on in another, in this
// same process (no session.start comes). What was tracked belongs to the old
// one; the new one's id, overrides and tasks directory are read again.
function resetConversation(): void {
  agents.clear()
  run.overrides = emptyOverrides()
  run.stale = true
  run.turnsDone = 0
  run.checks = 0
  run.tokens = 0
}

async function ensureSession($: any): Promise<void> {
  if (!run.stale) return
  run.stale = false
  try {
    run.sessionId = String((await $.session.id()) ?? '')
  } catch {
    /* kept */
  }
  await loadOverrides($)
  try {
    run.cwd = await $.session.cwd()
  } catch {
    /* kept */
  }
  if (run.host) run.host.tasksDir = await findTasksDir($, run.sessionId)
}

// Every 5 s: start a check of each agent that qualifies. The clock does not
// wait for them; the promise is for tests.
async function tick($: any): Promise<void> {
  if (run.off) return
  await ensureSession($)
  await refreshRoster($)
  if (run.host && !run.host.tasksDir) run.host.tasksDir = await findTasksDir($, run.sessionId)
  const now = clockNow()
  const started: Promise<void>[] = []
  for (const a of agents.values()) {
    if (a.type === CHECKER_TYPE || (a.agentId && checkerIds.has(a.agentId))) continue // the watcher's own check
    if (a.agentId && ENDED.has(a.status ?? '')) continue // it has ended: nothing to tell it
    const o = optsFor(a)
    if (o.enabled === false) continue
    // A turn that waits on a foreground subagent whose turn runs is not
    // looked at: the subagent is, and its activity counts for this one.
    if (a.busy && waitsOnChild(a) && childBusy(a)) continue
    if (isCandidate(a, now, toConfig(o))) started.push(check($, a).catch(() => undefined))
  }
  await Promise.all(started)
}

// What the agent's turn left in flight. The Stop hooks list the session's
// background work (shells, monitors, subagents, workflows), every agent's,
// so each task is given to its owner alone: a subagent task to the agent
// the roster names as its parent, a shell or monitor to the agent whose
// call started it (its tool result named the task). A task no tracked agent
// started (from before a reload) is the main conversation's.
async function recordRest($: any, e: any, next: any) {
  if (run.off || ignored(e.agent_id)) return next(e)
  run.stopSeen = true
  const a = stateOf(e.agent_id, clockNow())
  a.waiting.clear()
  const tasks: any[] = Array.isArray(e.background_tasks) ? e.background_tasks : []
  const live = tasks.filter(t => t && typeof t.id === 'string' && (t.status === 'running' || t.status === 'pending' || t.status === 'backgrounded'))
  let roster: any[] | undefined
  if (live.length > 0) {
    try {
      roster = await $.agent.list()
    } catch {
      roster = undefined
    }
  }
  for (const t of live) {
    if (!ownsTask(a, t, roster)) continue
    const command = typeof t.command === 'string' ? normCommand(t.command) : undefined
    a.waiting.set(t.id, { id: t.id, type: String(t.type), description: oneLine(String(t.command ?? t.description ?? t.type), 160), command, since: clockNow() })
  }
  return next(e)
}

function ownsTask(a: AgentState, t: any, roster: any[] | undefined): boolean {
  const info = Array.isArray(roster) ? roster.find(x => x?.id === t.id) : undefined
  if (info) return !ENDED.has(String(info.status)) && (typeof info.parentId === 'string' ? info.parentId : MAIN) === a.key
  if (a.owned.has(t.id)) return true
  if (t.type === 'subagent') return false
  return a.key === MAIN && ![...agents.values()].some(o => o.owned.has(t.id))
}

// Text of a row's blocks: text blocks and tool results.
function textsOf(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const b of content) {
    if (typeof b?.text === 'string') out.push(b.text)
    if (b?.type === 'tool_result') out.push(...textsOf(b.content))
  }
  return out
}

// A tool result that started background work names it: `tasks/<id>.output`,
// `with ID: <id>`.
function taskIdsIn(text: string): string[] {
  const ids = new Set<string>()
  for (const m of text.matchAll(/\/tasks\/([A-Za-z0-9_-]+)\.output/g)) ids.add(m[1] as string)
  for (const m of text.matchAll(/\bwith ID:? ([A-Za-z0-9_-]+)/g)) ids.add(m[1] as string)
  return [...ids]
}

// A task's notification says it is over: it leaves every wait and owner.
function finishedTasksIn(text: string): string[] {
  const out: string[] = []
  if (!text.includes('<task-notification>')) return out
  for (const block of text.split('<task-notification>').slice(1)) {
    const id = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim()
    const status = /<status>([^<]+)<\/status>/.exec(block)?.[1]?.trim()
    if (id && status && /^(completed|failed|killed|stopped|cancelled)$/.test(status)) out.push(id)
  }
  return out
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
  if (run.platform !== 'other' && !run.host)
    out.push(`Probe: unavailable. It could not start on ${run.platform === 'darwin' ? 'macOS' : 'Linux'}: the Claude Code process id was not found (no CLAUDE_PID), so every check uses the model.`)
  else if (run.platform === 'linux') out.push('Probe: Linux (/proc, ss, stat).')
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
    await ensureSession($)
    await refreshRoster($)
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
  notChecker.clear()
  spawning = 0
  handlerTold = false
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
    run.pluginName = String($.plugin.name || 'stallwatch')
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
      } else log($, 'stallwatch: the probe could not start (no Claude Code process id): every check uses the model')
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
    const whose = await checkerState($, e.agentId, (next as any)?.origin)
    if (whose === 'other') return next(e)
    if (whose === 'pending') {
      log($, `stallwatch gate (mod hook): ${e.tool} of ${e.agentId} refused: a check is starting and this agent is not in the roster yet`)
      return { deny: 'stallwatch: a check is starting and this agent cannot be told apart from it yet; try again' }
    }
    const refusal = await gateRefusal($, e)
    log($, `stallwatch gate (mod hook): checker ${e.agentId} ${e.tool} ${refusal ? 'refused' : 'passed on'}: ${summarizeInput(String(e.tool), e)}${refusal ? ' (' + refusal + ')' : ''}`)
    return refusal ? { deny: refusal } : next(e)
  }).catch(async ($, e, next) => {
    // the hook failed: a call that may be a checker's is refused
    let maybeChecker = true
    try {
      maybeChecker = !!e.agentId && (checkerIds.has(e.agentId) || spawning > 0 || checkers.size > 0 || samePlugin((next as any)?.origin?.plugin))
    } catch {
      maybeChecker = !!e.agentId
    }
    if (maybeChecker) return { deny: 'stallwatch checker: the read-only gate failed' }
    return next(e)
  })

  // /clear and resume: the conversation changes under this process.
  on('session.end', (_$, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') resetConversation()
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('command.run', { command: 'stallwatch' }, handleCommand as any)

  on('turn.start', async ($, e, next) => {
    if (run.off || ignored(e.agentId)) return next(e)
    if (run.stale) await ensureSession($)
    const a = stateOf(e.agentId, clockNow())
    a.waiting.clear()
    a.busy = true
    a.turnId = e.turnId
    a.nextCheckAt = 0
    a.calls.clear()
    touch(a, clockNow())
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
    touch(a, clockNow()) // the wait is counted from here
    a.calls.clear()
    run.turnsDone += 1
    return next(e)
  })

  // What the agent's turn left in flight is recorded by the Stop hooks.
  on('classic.Stop', recordRest as any).catch((_$, e, next) => next(e))
  on('classic.SubagentStop', recordRest as any).catch((_$, e, next) => next(e))

  // A model request: the step's start and each piece of its response are
  // activity, so a long answer streaming in is not a quiet turn.
  on('turn.step', async function* (_$, e, next) {
    const seen = () => {
      if (!run.off && !ignored(e.agentId)) touch(stateOf(e.agentId, clockNow()), clockNow())
    }
    seen()
    const stream = next(e)
    while (true) {
      const r = await stream.next()
      if (r.done) return r.value
      seen()
      yield r.value
    }
  })

  on('session.append', (_$, e, next) => {
    if (run.off) return next(e)
    const content: any = (e as any).message?.content
    const texts = textsOf(content)
    // a task that is over leaves every wait, whoever's row says so
    for (const id of texts.flatMap(finishedTasksIn)) {
      for (const x of agents.values()) {
        x.waiting.delete(id)
        x.owned.delete(id)
      }
    }
    if (ignored(e.agentId)) return next(e)
    const origin: any = (e as any).origin
    if (origin?.kind === 'plugin' && samePlugin(origin.name)) return next(e) // this mod's own report: not the agent's doing
    const a = stateOf(e.agentId, clockNow())
    touch(a, clockNow())
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'tool_use' && typeof b.id === 'string') {
          const name = String(b.name)
          const command = name === 'Bash' && typeof b.input?.command === 'string' ? normCommand(b.input.command).slice(0, 8000) : undefined
          a.calls.set(b.id, { id: b.id, name, summary: summarizeInput(name, b.input), command, since: clockNow() })
        } else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          a.calls.delete(b.tool_use_id)
          for (const id of textsOf(b.content).flatMap(taskIdsIn)) a.owned.add(id)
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
  checkerIds,
  setClock(fn: () => number) {
    clockNow = fn
  },
}
