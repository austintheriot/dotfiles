import {spawnSync} from 'node:child_process'
import {isAbsolute} from 'node:path'
import {imageStateFileFor, leaseDirFor, sessionFileFor} from './config'

// id -P prints name:passwd:uid:gid:class:change:expire:gecos:dir:shell. The GECOS field is free text, so the home is read from the right.
export function homeFromPasswordEntry(line: string): string | undefined {
  const fields = line.trim().split(':')
  const home = fields.length >= 10 ? fields.at(-2) : undefined
  return home !== undefined && isAbsolute(home) ? home : undefined
}

// The caller sets $HOME, and some vm commands run outside the agent sandbox, so home comes from the password database.
// In Bun, both home lookups of node:os return $HOME, so vm asks /usr/bin/id.
function passwordDatabaseHome(): string {
  const result = spawnSync('/usr/bin/id', ['-P'], {encoding: 'utf8', env: {}})
  const home = result.status === 0 ? homeFromPasswordEntry(result.stdout) : undefined
  if (home === undefined) throw new Error(`vm could not read the home directory from the password database (/usr/bin/id -P exited ${String(result.status)}: ${result.stderr.trim()})`)
  return home
}

export const HOME = passwordDatabaseHome()
export const LEASE_DIR = leaseDirFor(HOME)
export const SESSION_FILE = sessionFileFor(HOME)
export const IMAGE_STATE_FILE = imageStateFileFor(HOME)
