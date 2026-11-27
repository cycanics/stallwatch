// Reading the checking subagent's answer.

import { clamp, oneLine } from './util'

export type Verdict = 'working' | 'waiting_as_expected' | 'stalled' | 'unknown'

export const VERDICTS: readonly Verdict[] = ['working', 'waiting_as_expected', 'stalled', 'unknown']

export type Diagnosis = {
  verdict: Verdict
  summary: string
  nextCheckSecs: number
}

// What one check used, in tokens, from its subagent's `turn.complete` usage:
// every input token (fresh, cache write, cache read) and the output. The
// session's /cost has the dollars: the check's requests count there.
export function tokensOf(usage: any): number {
  if (!usage || typeof usage !== 'object') return 0
  const n = (k: string) => (typeof usage[k] === 'number' && isFinite(usage[k]) && usage[k] > 0 ? usage[k] : 0)
  return n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens')
}

// The checking subagent's final answer. The verdict is the last JSON object
// in it that names one; anything that is not a verdict reads as "unknown",
// which is never acted on.
export function parseDiagnosis(answer: string, capSecs: number): Diagnosis {
  const text = String(answer ?? '')
  const bad: Diagnosis = { verdict: 'unknown', summary: oneLine(text, 200) || 'no answer', nextCheckSecs: capSecs }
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
