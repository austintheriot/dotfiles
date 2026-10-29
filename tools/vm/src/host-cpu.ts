export type CpuUser = {pid: number; percent: number; command: string}
export type HostCpu = {cores: number; users: readonly CpuUser[]}

// A host at or over this share of its cores starves a Parallels guest: on 2026-10-28, a 10-core Mac at 0% idle made a
// Windows cold boot take 13 minutes instead of under 1, and the guest agent missed every bound.
export const SATURATED_SHARE = 0.85
const BUSIEST_SHOWN = 3

const ROW = /^\s*(\d+)\s+(\d+(?:\.\d+)?)\s+(\S.*)$/

// Reads `ps -A -o pid=,pcpu=,comm=`. On macOS, comm is the full program path.
export function parseCpuUsers(text: string): CpuUser[] {
  return text.split('\n').flatMap(line => {
    const match = ROW.exec(line)
    if (match === null) return []
    const [, pid, percent, path] = match
    if (pid === undefined || percent === undefined || path === undefined) return []
    return [{pid: Number(pid), percent: Number(percent), command: path.slice(path.lastIndexOf('/') + 1)}]
  })
}

export function saturationNote(cpu: HostCpu): string | undefined {
  const capacity = cpu.cores * 100
  const used = Math.round(cpu.users.reduce((sum, user) => sum + user.percent, 0))
  if (capacity <= 0 || used < capacity * SATURATED_SHARE) return undefined
  const busiest = [...cpu.users]
    .sort((left, right) => right.percent - left.percent)
    .slice(0, BUSIEST_SHOWN)
    .map(user => `${user.command} (pid ${user.pid}) ${Math.round(user.percent)}%`)
    .join(', ')
  return `The Mac CPU is saturated: processes use ${used}% of ${capacity}% (${cpu.cores} cores). The busiest: ${busiest}. A guest on a saturated host boots many times slower. Free the CPU, then run the command again.`
}
