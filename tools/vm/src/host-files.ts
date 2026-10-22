import {closeSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {EXIT, PULL_DIR} from './config'
import {VmError} from './errors'
import {fileTargetDecision, inboxDir, pullTargetDecision, type FileKind} from './host-paths'
import {expandHome} from './profile-core'

const isMissing = (error: unknown): boolean => error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

function fileKind(path: string): FileKind {
  try {
    const stats = lstatSync(path)
    return stats.isSymbolicLink() ? 'symlink' : stats.isFile() ? 'regular' : 'other'
  } catch (error) {
    if (isMissing(error)) return 'none'
    throw error
  }
}

const canonicalOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

// A root that does not exist holds nothing, so it drops out instead of failing the pull.
const allowedRoots = (hostRoots: readonly string[], root: string, home: string): string[] =>
  [root, ...hostRoots.map(hostRoot => expandHome(hostRoot, home))].flatMap(path => canonicalOrUndefined(path) ?? [])

export function canonicalPullDir(to: string | undefined, root: string = PULL_DIR): string {
  if (to === undefined) mkdirSync(root, {recursive: true})
  const canonical = canonicalOrUndefined(to ?? root)
  if (canonical === undefined) throw new VmError(`--to ${to ?? root} does not exist; create it first`, EXIT.usage)
  return canonical
}

// The roots exist only so a test can point at a temp tree. Production always confines to PULL_DIR and the profile's hostRoots.
export function confinedPullDir(to: string | undefined, hostRoots: readonly string[], root: string = PULL_DIR, home: string = homedir()): string {
  const canonicalDir = canonicalPullDir(to, root)
  const decision = pullTargetDecision({canonicalDir, isDirectory: statSync(canonicalDir).isDirectory(), allowedRoots: allowedRoots(hostRoots, root, home)})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

function refuseUnsafeTarget(path: string): void {
  const decision = fileTargetDecision({existing: fileKind(path)})
  if (!decision.ok) throw new VmError(`refusing to write ${path}: ${decision.reason}`, EXIT.usage)
}

// The temp file is created with O_EXCL, so fill writes into a fresh regular file, and the rename replaces the name without following it.
export function writeNoFollow(path: string, fill: (tempFile: string) => void): void {
  refuseUnsafeTarget(path)
  const temp = join(dirname(path), `.${basename(path)}.vm-${randomBytes(6).toString('hex')}`)
  closeSync(openSync(temp, 'wx', 0o644))
  try {
    fill(temp)
    refuseUnsafeTarget(path)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, {force: true})
    throw error
  }
}

export function readInbox(vm: string, name: string, root: string = PULL_DIR): string {
  const inbox = inboxDir(vm, root)
  const file = join(inbox, name)
  const kind = fileKind(file)
  if (kind === 'none') throw new VmError(`no file ${name} in the inbox ${inbox}; copy it there first`, EXIT.noInput)
  const decision = fileTargetDecision({existing: kind})
  if (!decision.ok) throw new VmError(`refusing to push ${file}: ${decision.reason}`, EXIT.usage)
  const expected = inboxDir(vm, realpathSync(root))
  const actual = dirname(realpathSync(file))
  if (actual !== expected) throw new VmError(`refusing to push ${file}: it resolves to ${actual}, outside the inbox ${expected}`, EXIT.usage)
  return file
}
