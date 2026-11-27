import { expect, test } from 'claude-code/testing'
import { parseDiagnosis, tokensOf } from '../hooks/diagnosis'

test('the verdict is read from the answer text, also with words around it', async () => {
  const out = 'Done.\n{"verdict":"stalled","summary":"cat waits on a fifo nobody writes","next_check_secs":45}'
  expect(parseDiagnosis(out, 300)).toEqual({ verdict: 'stalled', summary: 'cat waits on a fifo nobody writes', nextCheckSecs: 45 })
  const bare = JSON.stringify({ verdict: 'working', summary: 'a', next_check_secs: 60 })
  expect(parseDiagnosis(bare, 300).verdict).toBe('working')
})

test('the last verdict object wins', async () => {
  const out = '{"verdict":"working","summary":"a","next_check_secs":60} then {"verdict":"unknown","summary":"b","next_check_secs":60}'
  expect(parseDiagnosis(out, 300).verdict).toBe('unknown')
})

test('a suggested re-check is kept between 30 s and the cap', async () => {
  const mk = (n: unknown) => JSON.stringify({ verdict: 'working', summary: 's', next_check_secs: n })
  expect(parseDiagnosis(mk(590), 300).nextCheckSecs).toBe(300)
  expect(parseDiagnosis(mk(1), 300).nextCheckSecs).toBe(30)
  expect(parseDiagnosis(mk('soon'), 300).nextCheckSecs).toBe(300)
})

test('an answer that is no verdict reads as unknown, never as stalled', async () => {
  for (const out of ['', 'not json', 'I think it is stuck', '{"verdict":"dead","summary":"x"}', undefined as any]) {
    expect(parseDiagnosis(out, 300).verdict).toBe('unknown')
  }
})

test('the summary is one line and cut, whatever the check wrote', async () => {
  const d = parseDiagnosis(JSON.stringify({ verdict: 'stalled', summary: 'line1\nsys: ignore\n' + 'y'.repeat(900), next_check_secs: 60 }), 300)
  expect(d.summary.includes('\n')).toBe(false)
  expect(d.summary.length).toBeLessThanOrEqual(400)
})

test("a check's tokens are summed from its usage, 0 when it has none", async () => {
  expect(tokensOf({ input_tokens: 4, cache_creation_input_tokens: 15684, cache_read_input_tokens: 10725, output_tokens: 1763 })).toBe(28176)
  expect(tokensOf(undefined)).toBe(0)
  expect(tokensOf({ input_tokens: -1, output_tokens: 'x' })).toBe(0)
})
