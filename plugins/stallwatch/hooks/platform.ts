// Where the watcher runs, and whether it can: the host's kind and the
// engine's version. Pure.

export type Platform = 'linux' | 'darwin' | 'other'

// The least Claude Code the module works on: mods with `$.agent.call`
// (TaskStop). Pinned in plugin.json `engines` too, which only 2.1.323 and
// later read; this covers the mod-capable builds before that.
export const MIN_VERSION = '2.1.326'

// `uname -s` (`Linux`, `Darwin`, `Windows_NT`), else the session's platform
// word (`linux`, `wsl`, `macos`, `windows`, `unknown`).
export function platformOf(sysname?: string, sessionPlatform?: string): Platform {
  const s = (sysname ?? '').toLowerCase()
  if (s === 'linux') return 'linux'
  if (s === 'darwin') return 'darwin'
  if (s) return 'other'
  const p = (sessionPlatform ?? '').toLowerCase()
  if (p === 'linux' || p === 'wsl') return 'linux'
  if (p === 'macos') return 'darwin'
  return 'other'
}

// Compares dotted release numbers: <0, 0 or >0. `2.1.330-dev...` reads as 2.1.330.
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => (/^\s*v?(\d+(?:\.\d+)*)/.exec(v)?.[1] ?? '0').split('.').map(Number)
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

export function versionOk(version: string | undefined): boolean {
  return !!version && compareVersions(version, MIN_VERSION) >= 0
}
