import { expect, test } from 'claude-code/testing'
import { compareVersions, platformOf, versionOk } from '../hooks/platform'

test('the platform: uname first, the session word second', async () => {
  expect(platformOf('Linux')).toBe('linux')
  expect(platformOf('Darwin')).toBe('darwin')
  expect(platformOf('Windows_NT')).toBe('other')
  expect(platformOf('FreeBSD')).toBe('other')
  expect(platformOf(undefined, 'wsl')).toBe('linux')
  expect(platformOf(undefined, 'macos')).toBe('darwin')
  expect(platformOf(undefined, 'windows')).toBe('other')
  expect(platformOf()).toBe('other')
})

test('versions compare by number; the minimum is 2.1.326', async () => {
  expect(compareVersions('2.1.326', '2.1.326')).toBe(0)
  expect(compareVersions('2.1.330-dev.20260920', '2.1.326') > 0).toBe(true)
  expect(compareVersions('2.1.99', '2.1.326') < 0).toBe(true)
  expect(compareVersions('2.2', '2.1.400') > 0).toBe(true)
  expect(versionOk('2.1.325')).toBe(false)
  expect(versionOk('2.1.326')).toBe(true)
  expect(versionOk('3.0.0')).toBe(true)
  expect(versionOk(undefined)).toBe(false)
})
