// What is tracked of each agent, and when an agent is looked at.

export type Call = {
  id: string
  name: string
  summary: string
  command?: string // a Bash call's whole command, whitespace collapsed: matched against the tool shells
  since: number // ms
}

export type WaitTask = {
  id: string
  type: string // shell, monitor, subagent, workflow
  description: string
  command?: string // a shell task's whole command, whitespace collapsed
  since: number // ms: when the agent went idle waiting for it
}

export type AgentState = {
  key: string // 'main' or the agent's id
  agentId?: string // absent: the main conversation
  type?: string // a subagent's type (general-purpose, Explore...), once known
  turnId?: string
  busy: boolean // a turn is running
  lastAct: number // ms: last row, step or turn event of this agent
  nextCheckAt: number // ms: not looked at before this
  busySince?: number // ms: since when every probe found its processes busy
  last?: { verdict: string; summary: string; at: number } // the model's last verdict on it
  checking: boolean
  checks: number // model checks of it in this session
  tokens: number // what they used, from the checks' own usage
  streak: number // model checks in a row of the same quiet wait (no activity in between)
  streakMark?: number // lastAct of that wait
  limitTold: boolean // the check limit was reported
  calls: Map<string, Call> // tool calls started and not yet answered
  waiting: Map<string, WaitTask> // background work in flight when its turn ended: it rests until that reports
  owned: Set<string> // ids of the background tasks its own calls started (shells, monitors, subagents)
  parent?: string // key of the agent that spawned it ('main' or an id), from the roster; undefined: not known yet
  status?: string // its roster status (running, idle, completed...), when known
  rostered: boolean // the roster has listed it at least once
}

// Roster statuses of an agent that has ended: it is never told or checked.
export const ENDED = new Set(['completed', 'failed', 'killed'])

export type Config = {
  quietMs: number
  waitQuietMs: number
  recheckCapMs: number
  minGapMs: number
  probeMs: number // window of the process probe; 0 = no probe
  probeRecheckMs: number // when to probe again an agent whose processes were busy
  busyCheckMs: number // busy this long: ask the model anyway
  minCpuTicks: number // CPU progress below this in one window is not progress
  minDiskBytes: number
  minNetBytes: number
  backoffFactor: number // each further model check of one quiet wait comes this many times later
  backoffMaxMs: number // the backoff stops growing here
  maxChecks: number // model checks of one agent per session, at most; 0 = no limit
}

export const MAIN = 'main'

export function newState(key: string, now: number, agentId?: string): AgentState {
  return { key, agentId, busy: false, lastAct: now, nextCheckAt: 0, checking: false, checks: 0, tokens: 0, streak: 0, limitTold: false, calls: new Map(), waiting: new Map(), owned: new Set(), rostered: false }
}

// The streak of model checks this one is part of: the same quiet wait as
// the last check (nothing seen of the agent since) continues it, anything
// else starts a new one.
export function nextStreak(a: AgentState): number {
  return a.streakMark === a.lastAct ? a.streak + 1 : 1
}

// When to look again after a model check that was number `streak` of its
// wait: the model's suggestion (at least the minimum gap), times the
// backoff factor for each earlier check of the same wait, up to the cap
// (never below the suggestion).
export function backoffGapMs(baseMs: number, streak: number, cfg: Config): number {
  const grown = baseMs * Math.pow(cfg.backoffFactor, Math.max(0, streak - 1))
  return Math.round(Math.min(grown, Math.max(baseMs, cfg.backoffMaxMs)))
}

// How long busy processes are left alone before the model looks anyway:
// it backs off the same way.
export function busyLimitMs(streak: number, cfg: Config): number {
  return backoffGapMs(cfg.busyCheckMs, streak + 1, cfg)
}

export function atCheckLimit(a: AgentState, cfg: Config): boolean {
  return cfg.maxChecks > 0 && a.checks >= cfg.maxChecks
}

// An agent is looked at when no check of it is under way and its next check
// is due, and either its turn runs and nothing has been seen of it for the
// quiet time, or it rests waiting on background work (a script, a monitor, a
// subagent) that has not reported for the waiting time. An agent that rests
// with nothing in flight (a teammate between turns, a finished subagent) is
// never a candidate: no agent type is special.
export function isCandidate(a: AgentState, now: number, cfg: Config): boolean {
  if (a.checking || now < a.nextCheckAt) return false
  const quiet = now - a.lastAct
  if (a.busy) return quiet >= cfg.quietMs
  return a.waiting.size > 0 && quiet >= cfg.waitQuietMs
}
