import { expect, test } from 'claude-code/testing'
import { register } from '../hooks/register'

test('the hooks module loads and registers its hooks', async () => {
  // A module the engine cannot load does nothing, silently: importing it here catches a bad import.
  const seen: string[] = []
  const on: any = (event: string) => {
    seen.push(event)
    return { catch: () => on }
  }
  register(on, { quiet_secs: 180, wait_quiet_secs: 600, probe_secs: 10, probe_recheck_secs: 60, busy_check_secs: 1800, min_cpu_ticks: 5, min_disk_bytes: 4096, min_net_bytes: 1024, recheck_cap_secs: 300, min_gap_secs: 300, backoff_factor: 2, backoff_max_secs: 3600, max_checks_per_agent: 20, model_only_platforms: false, check_timeout_secs: 120, check_model: 'haiku', on_stalled: '', stop_stalled_subagents: false } as any)
  for (const e of ['session.start', 'command.run', 'turn.start', 'turn.complete', 'turn.step', 'session.append', 'classic.Stop', 'classic.SubagentStop', 'tool.call', 'agent.offer']) {
    expect(seen.includes(e)).toBe(true)
  }
})
