// Reading the diagnosing fork's answer.

import { clamp, oneLine } from './util'

export type Verdict = 'working' | 'waiting_as_expected' | 'stalled' | 'unknown'

export const VERDICTS: readonly Verdict[] = ['working', 'waiting_as_expected', 'stalled', 'unknown']

export type Diagnosis = {
  verdict: Verdict
  summary: string
  nextCheckSecs: number
}

// What the fork cost, as `claude -p --output-format json` reports it in its
// result (`total_cost_usd`); 0 when it does not say.
export function forkCostUsd(stdout: string): number {
  try {
    const j = JSON.parse(stdout)
    const results = Array.isArray(j) ? j.filter((x: any) => x && x.type === 'result') : [j]
    const c = Number(results[results.length - 1]?.total_cost_usd)
    return Number.isFinite(c) && c > 0 ? c : 0
  } catch {
    return 0
  }
}

// `claude -p --output-format json` prints an array of messages (older
// versions one object); the answer is the text of the last result. Anything
// that is not a verdict reads as "unknown", which is never acted on.
export function parseDiagnosis(stdout: string, capSecs: number): Diagnosis {
  const bad: Diagnosis = { verdict: 'unknown', summary: oneLine(stdout, 200) || 'no answer', nextCheckSecs: capSecs }
  let text = ''
  try {
    const j = JSON.parse(stdout)
    const results = Array.isArray(j) ? j.filter((x: any) => x && x.type === 'result') : [j]
    const last = results[results.length - 1]
    text = typeof last?.result === 'string' ? last.result : ''
  } catch {
    text = stdout
  }
  const objects = text.match(/\{[^{}]*\}/g) ?? []
  for (let n = objects.length - 1; n >= 0; n--) {
    const raw = objects[n]
    if (raw === undefined) continue
    try {
      const o = JSON.parse(raw)
      if (VERDICTS.includes(o.verdict)) {
        const next = typeof o.next_check_secs === 'number' && isFinite(o.next_check_secs) ? o.next_check_secs : capSecs
        return { verdict: o.verdict, summary: oneLine(String(o.summary ?? ''), 400), nextCheckSecs: clamp(next, 30, capSecs) }
      }
    } catch {
      /* try the previous object */
    }
  }
  return bad
}
