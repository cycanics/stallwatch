// The words: what the diagnosing fork is asked, and what the agent is told.

import type { Diagnosis } from './diagnosis'
import type { Call, WaitTask } from './state'
import { ageText } from './util'

export type Context = {
  who: string // 'the main conversation' or 'subagent <id>'
  quietMs: number
  now: number
  calls: Call[] // a running turn's tool calls not yet answered
  waiting: WaitTask[] // what a resting agent waits on (calls is then empty)
}

const FIRST = 'DIAGNOSE ONLY. Do not fix, kill, restart, retry or change anything.'

const ARTEFACT =
  'A task notice saying a background task "stopped" or "did not finish before the previous session ended" can be an artefact of this resume: check the process and its output file instead of believing it.'

const TOOLS =
  'Use read-only commands (ps, ls, stat, tail, head, wc, cat, grep, pgrep, find) and the Read, Grep and Glob tools. If a command is refused, retry with a simpler read-only one; do not give up after one refusal.'

const ANSWER = [
  'Answer ONLY with one JSON object: {"verdict":"working|waiting_as_expected|stalled|unknown","summary":"what you saw, one or two sentences","next_check_secs":N}.',
  'Use "stalled" only with evidence that nothing is progressing and nothing is expected to; use "unknown" when you could not check.',
]

// The diagnosing fork is the session itself, resumed: it knows what was
// started and why. It is told to look and not to touch, and to answer in
// one JSON object.
export function diagnosisPrompt(c: Context): string {
  return c.waiting.length > 0 ? waitingPrompt(c) : runningPrompt(c)
}

function runningPrompt(c: Context): string {
  const calls = c.calls.length
    ? c.calls.map(k => `- ${k.name}: ${k.summary} (running ${ageText(c.now - k.since)})`).join('\n')
    : '- none recorded: it may be waiting for the model or for a tool that has not reported'
  return [
    FIRST,
    `${c.who} has shown no activity for ${ageText(c.quietMs)} while its turn is running.`,
    'Tool calls it has started and not finished:',
    calls,
    '',
    'Decide whether it is making the progress its task needs. Look at the processes and the output files involved. Judge by what the agent said it expected, not only by the command.',
    ARTEFACT,
    TOOLS,
    ...ANSWER,
  ].join('\n')
}

function waitingPrompt(c: Context): string {
  const tasks = c.waiting.map(t => `- ${t.type} ${t.id}: ${t.description} (waiting ${ageText(c.now - t.since)})`).join('\n')
  return [
    FIRST,
    `${c.who} is resting: its turn ended ${ageText(c.quietMs)} ago and it is waiting for these background tasks to report:`,
    tasks,
    '',
    "Decide whether each task is making the progress it needs. Look at its process and at its output file (the task id names the file `<id>.output` under the session's `tasks` directory in the temp directory; `ls -la` shows its size and time) and at what it was started to do. A silent task can be healthy; judge by what the agent said it expected, not only by the command.",
    ARTEFACT,
    TOOLS,
    ...ANSWER,
  ].join('\n')
}

export type Report = {
  who: string
  waitingOn?: string // set for an agent that rests: the tasks it waits for
  quietMs: number
  diagnosis: Diagnosis
  action: string // what was done about it, in words
}

// The text the agent is told. It says what was seen and what was done, so
// the agent does not have to guess why its call returned or a subagent died.
export function pingText(r: Report): string {
  const seen = r.waitingOn
    ? `${r.who} has been resting for ${ageText(r.quietMs)}, waiting for ${r.waitingOn}`
    : `${r.who} showed no activity for ${ageText(r.quietMs)}`
  return [`stallwatch: ${seen}; a read-only check judged it stalled.`, `Check: ${r.diagnosis.summary}`, r.action, 'Look at it and decide what to do.'].join(' ')
}
