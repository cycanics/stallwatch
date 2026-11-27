import { expect, test } from 'claude-code/testing'
import { atCheckLimit, backoffGapMs, busyLimitMs, isCandidate, newState, nextStreak } from '../hooks/state'

const cfg = { quietMs: 180000, waitQuietMs: 600000, recheckCapMs: 300000, minGapMs: 300000, probeMs: 10000, probeRecheckMs: 60000, busyCheckMs: 1800000, minCpuTicks: 5, minDiskBytes: 4096, minNetBytes: 1024, backoffFactor: 2, backoffMaxMs: 3600000, maxChecks: 20 }

test('a running agent is a candidate when quiet long enough, no check is under way, and it is due', async () => {
  const a = newState('main', 0)
  expect(isCandidate(a, 999999, cfg)).toBe(false) // no running turn, nothing in flight
  a.busy = true
  expect(isCandidate(a, 179999, cfg)).toBe(false) // not quiet long enough
  expect(isCandidate(a, 180000, cfg)).toBe(true)
  a.checking = true
  expect(isCandidate(a, 180000, cfg)).toBe(false)
  a.checking = false
  a.nextCheckAt = 400000
  expect(isCandidate(a, 399999, cfg)).toBe(false) // the fork asked to look later
  expect(isCandidate(a, 400000, cfg)).toBe(true)
})

test('a resting agent is a candidate only with background work in flight and the waiting time past', async () => {
  const a = newState('a1', 0, 'a1')
  expect(isCandidate(a, 9999999, cfg)).toBe(false) // a teammate between turns, a finished subagent
  a.waiting.set('b1', { id: 'b1', type: 'shell', description: 'python3 job.py', since: 0 })
  expect(isCandidate(a, 599999, cfg)).toBe(false)
  expect(isCandidate(a, 600000, cfg)).toBe(true)
})

test('the agent type does not matter: only the turn and what is in flight', async () => {
  const sub = newState('x', 0, 'x')
  const main = newState('main', 0)
  for (const a of [sub, main]) {
    a.busy = true
    expect(isCandidate(a, 180000, cfg)).toBe(true)
  }
})

test('checks of the same quiet wait back off: double each time, up to the cap', async () => {
  const gaps = [1, 2, 3, 4, 5, 6, 7].map(n => backoffGapMs(300000, n, cfg) / 60000)
  expect(gaps).toEqual([5, 10, 20, 40, 60, 60, 60])
  expect(backoffGapMs(300000, 5, { ...cfg, backoffFactor: 1 })).toBe(300000) // factor 1: no backoff
  expect(backoffGapMs(7200000, 3, cfg)).toBe(7200000) // a suggestion above the cap is kept, never cut
  expect(busyLimitMs(0, cfg)).toBe(1800000) // busy work: the first model look after busy_check_secs
  expect(busyLimitMs(1, cfg)).toBe(3600000) // then later, up to the cap
})

test('a wait is the same while nothing is seen of the agent; any activity starts a new streak', async () => {
  const a = newState('main', 0)
  a.lastAct = 1000
  expect(nextStreak(a)).toBe(1)
  a.streak = 1
  a.streakMark = 1000
  expect(nextStreak(a)).toBe(2) // nothing seen since the last check
  a.lastAct = 5000
  expect(nextStreak(a)).toBe(1) // it did something: a new wait
})

test('the check limit per agent, and 0 for none', async () => {
  const a = newState('main', 0)
  a.checks = 19
  expect(atCheckLimit(a, cfg)).toBe(false)
  a.checks = 20
  expect(atCheckLimit(a, cfg)).toBe(true)
  expect(atCheckLimit(a, { ...cfg, maxChecks: 0 })).toBe(false)
})
