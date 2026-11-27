import { expect, test } from 'claude-code/testing'
import { diagnosisPrompt, pingText } from '../hooks/prompts'

test('the running prompt names the agent, the quiet time and the calls, and forbids acting', async () => {
  const p = diagnosisPrompt({ who: 'subagent a1', quietMs: 200000, now: 500000, calls: [{ id: 't', name: 'Bash', summary: 'python3 job.py', since: 260000 }], waiting: [] })
  for (const w of ['DIAGNOSE ONLY', 'subagent a1', '3 min', 'Bash: python3 job.py (running 4 min)']) expect(p.includes(w)).toBe(true)
  expect(diagnosisPrompt({ who: 'x', quietMs: 1000, now: 2000, calls: [], waiting: [] }).includes('none recorded')).toBe(true)
})

test('the waiting prompt lists the tasks and says where their output is', async () => {
  const p = diagnosisPrompt({ who: 'the main conversation', quietMs: 700000, now: 800000, calls: [], waiting: [{ id: 'bx1', type: 'shell', description: 'python3 job.py', since: 100000 }] })
  expect(p.includes('shell bx1: python3 job.py (waiting 12 min)')).toBe(true)
  expect(p.includes('<id>.output')).toBe(true)
  expect(p.includes('DIAGNOSE ONLY')).toBe(true)
})

test('both prompts warn that a resume can fake a "stopped" notice, and ask for one JSON object', async () => {
  const running = diagnosisPrompt({ who: 'x', quietMs: 1, now: 2, calls: [], waiting: [] })
  const waiting = diagnosisPrompt({ who: 'x', quietMs: 1, now: 2, calls: [], waiting: [{ id: 'b', type: 'shell', description: 'd', since: 0 }] })
  for (const p of [running, waiting]) {
    expect(p.includes('artefact of this resume')).toBe(true)
    expect(p.includes('Answer ONLY with one JSON object')).toBe(true)
  }
})

test('the ping says what was seen and what was done', async () => {
  const t = pingText({ who: 'subagent a1', quietMs: 240000, diagnosis: { verdict: 'stalled', summary: 'nothing writes the pipe', nextCheckSecs: 60 }, action: 'It has not been stopped.' })
  expect(t.startsWith('stallwatch: subagent a1 showed no activity for 4 min')).toBe(true)
  expect(t.includes('nothing writes the pipe')).toBe(true)
  expect(t.includes('It has not been stopped.')).toBe(true)
})

test('the ping to a resting agent names what it waits for', async () => {
  const t = pingText({ who: 'the main conversation', waitingOn: 'shell bx1 (python3 job.py)', quietMs: 700000, diagnosis: { verdict: 'stalled', summary: 'no writer', nextCheckSecs: 60 }, action: 'Nothing was stopped or changed.' })
  expect(t.includes('waiting for shell bx1 (python3 job.py)')).toBe(true)
})
