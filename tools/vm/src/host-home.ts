import {spawnSync} from 'node:child_process'
import {isAbsolute} from 'node:path'
import {imageStateFileFor, leaseDirFor, sessionFileFor} from './config'

export type PasswordEntry = {userName: string; home: string}

// id -P prints name:passwd:uid:gid:class:change:expire:gecos:dir:shell. The GECOS field is free text, so the home is read from the right.
export function passwordEntry(line: string): PasswordEntry | undefined {
  const fields = line.trim().split(':')
  if (fields.length < 10) return undefined
  const userName = fields[0]
  const home = fields.at(-2)
  if (userName === undefined || userName === '' || home === undefined || !isAbsolute(home)) return undefined
  return {userName, home}
}

// The caller sets $HOME and $USER, and some vm commands run outside the agent sandbox, so both come from the password
// database. In Bun, the node:os home and user lookups return $HOME and $USER, so vm asks /usr/bin/id.
function readPasswordEntry(): PasswordEntry {
  const result = spawnSync('/usr/bin/id', ['-P'], {encoding: 'utf8', env: {}})
  const entry = result.status === 0 ? passwordEntry(result.stdout) : undefined
  if (entry === undefined) throw new Error(`vm could not read the password database entry (/usr/bin/id -P exited ${String(result.status)}: ${result.stderr.trim()})`)
  return entry
}

const ENTRY = readPasswordEntry()
export const HOME = ENTRY.home
export const USER_NAME = ENTRY.userName
export const LEASE_DIR = leaseDirFor(HOME)
export const SESSION_FILE = sessionFileFor(HOME)
export const IMAGE_STATE_FILE = imageStateFileFor(HOME)
