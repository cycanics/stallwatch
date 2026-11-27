import { expect, test } from 'claude-code/testing'
import { ageText, clamp, oneLine, summarizeInput } from '../hooks/util'

test('text from a model or a process is one printable line, cut', async () => {
  expect(oneLine('a\nb\u0000c\t\td', 50)).toBe('a b c d')
  expect(oneLine('x'.repeat(500), 20).length).toBe(20)
})

test('a tool call is shown by its command or path, never its whole input', async () => {
  expect(summarizeInput('Bash', { command: 'python3 job.py', timeout: 5 })).toBe('python3 job.py')
  expect(summarizeInput('Read', { file_path: '/tmp/x' })).toBe('/tmp/x')
  expect(summarizeInput('Mystery', { blob: { a: 1 } })).toBe('Mystery')
  expect(summarizeInput('Bash', { command: 'x'.repeat(500) }).length).toBe(200)
})

test('ages read in seconds, minutes, hours', async () => {
  expect(ageText(45000)).toBe('45s')
  expect(ageText(200000)).toBe('3 min')
  expect(ageText(3 * 3600000)).toBe('3 h')
})

test('clamp', async () => {
  expect(clamp(5, 1, 3)).toBe(3)
  expect(clamp(0, 1, 3)).toBe(1)
})
