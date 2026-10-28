import {chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync} from 'node:fs'
import {join} from 'node:path'

export type KeptLogs = {kept: string[]; skipped: string[]}

const LOG_NAME = /^[A-Za-z0-9-]+\.log$/

// The guest writes the share, so only plain regular files with a run-id name move, and nothing kept is replaced.
export function keepDetachedLogs(shareDetachedDir: string, keepDir: string): KeptLogs {
  if (!existsSync(shareDetachedDir)) return {kept: [], skipped: []}
  const names = readdirSync(shareDetachedDir).sort()
  const movable = (name: string) => LOG_NAME.test(name) && lstatSync(join(shareDetachedDir, name)).isFile() && !existsSync(join(keepDir, name))
  const kept = names.filter(movable)
  if (kept.length > 0) {
    mkdirSync(keepDir, {recursive: true, mode: 0o700})
    chmodSync(keepDir, 0o700)
  }
  kept.forEach(name => renameSync(join(shareDetachedDir, name), join(keepDir, name)))
  return {kept, skipped: names.filter(name => !kept.includes(name))}
}
