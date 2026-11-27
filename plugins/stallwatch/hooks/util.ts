// Small pure helpers: numbers, and text that came from a model or a process
// and is about to go into another agent's context.

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

// One line, printable, cut.
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

// What a tool call is, in a line: the command of a Bash call, the path of a
// file tool, else the tool's name alone. Never the whole input.
export function summarizeInput(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  for (const k of ['command', 'file_path', 'path', 'url', 'description', 'prompt']) {
    if (typeof i[k] === 'string') return oneLine(i[k] as string, 200)
  }
  return name
}

export function ageText(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 120) return s + 's'
  const m = Math.round(s / 60)
  return m < 120 ? m + ' min' : Math.round(m / 60) + ' h'
}
