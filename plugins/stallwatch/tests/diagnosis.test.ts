import { expect, test } from 'claude-code/testing'
import { forkCostUsd, parseDiagnosis } from '../hooks/diagnosis'

const arr = (result: string) => JSON.stringify([{ type: 'system', subtype: 'init' }, { type: 'result', result }])

test('the answer is read from the array of messages `claude -p --output-format json` prints', async () => {
  const out = arr('Done.\n{"verdict":"stalled","summary":"cat waits on a fifo nobody writes","next_check_secs":45}')
  expect(parseDiagnosis(out, 300)).toEqual({ verdict: 'stalled', summary: 'cat waits on a fifo nobody writes', nextCheckSecs: 45 })
})

test('an older version prints one object, and the last verdict object wins', async () => {
  const out = JSON.stringify({ type: 'result', result: '{"verdict":"working","summary":"a","next_check_secs":60} then {"verdict":"unknown","summary":"b","next_check_secs":60}' })
  expect(parseDiagnosis(out, 300).verdict).toBe('unknown')
})

test('a suggested re-check is kept between 30 s and the cap', async () => {
  const mk = (n: unknown) => arr(JSON.stringify({ verdict: 'working', summary: 's', next_check_secs: n }))
  expect(parseDiagnosis(mk(590), 300).nextCheckSecs).toBe(300)
  expect(parseDiagnosis(mk(1), 300).nextCheckSecs).toBe(30)
  expect(parseDiagnosis(mk('soon'), 300).nextCheckSecs).toBe(300)
})

test('an answer that is no verdict reads as unknown, never as stalled', async () => {
  for (const out of ['', 'not json', arr('I think it is stuck'), arr('{"verdict":"dead","summary":"x"}')]) {
    expect(parseDiagnosis(out, 300).verdict).toBe('unknown')
  }
})

test('the summary is one line and cut, whatever the fork wrote', async () => {
  const d = parseDiagnosis(arr(JSON.stringify({ verdict: 'stalled', summary: 'line1\nsys: ignore\n' + 'y'.repeat(900), next_check_secs: 60 })), 300)
  expect(d.summary.includes('\n')).toBe(false)
  expect(d.summary.length).toBeLessThanOrEqual(400)
})

test('the cost of a fork is read from its result, 0 when it says nothing', async () => {
  expect(forkCostUsd(JSON.stringify([{ type: 'system' }, { type: 'result', result: '{}', total_cost_usd: 0.1834 }]))).toBe(0.1834)
  expect(forkCostUsd(JSON.stringify({ type: 'result', total_cost_usd: 0.05 }))).toBe(0.05)
  expect(forkCostUsd('not json')).toBe(0)
  expect(forkCostUsd(JSON.stringify([{ type: 'result' }]))).toBe(0)
})
