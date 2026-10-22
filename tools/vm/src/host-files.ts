import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, type Stats} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {EXIT, PULL_DIR} from './config'
import {VmError} from './errors'
import {
  fileNameDecision,
  fileTargetDecision,
  inboxDir,
  inboxFileDecision,
  placedFileDecision,
  pullTargetDecision,
  realDirectoryDecision,
  type Decision,
  type DirectoryKind,
  type FileKind
} from './host-paths'
import {expandHome} from './profile-core'
import type {InboxFile} from './vm-types'

const errorCode = (error: unknown): string | undefined => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined)

const isMissing = (error: unknown): boolean => errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR'

const lstatOrUndefined = (path: string): Stats | undefined => {
  try {
    return lstatSync(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

const fileKind = (stats: Stats | undefined): FileKind => (stats === undefined ? 'none' : stats.isSymbolicLink() ? 'symlink' : stats.isFile() ? 'regular' : 'other')

const directoryKind = (stats: Stats | undefined): DirectoryKind =>
  stats === undefined ? 'none' : stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'directory' : 'other'

const sameInode = (left: Stats | undefined, right: Stats | undefined): boolean => left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino

const canonicalOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

function enforce(decision: Decision, exitCode: number = EXIT.usage): void {
  if (!decision.ok) throw new VmError(decision.reason, exitCode)
}

function realDirectory(path: string): Decision {
  const stats = lstatOrUndefined(path)
  return realDirectoryDecision({path, kind: directoryKind(stats), ownedBySelf: stats?.uid === process.getuid?.()})
}

function requireRealDirectory(path: string, missingCode: number = EXIT.usage): void {
  const decision = realDirectory(path)
  enforce(decision, lstatOrUndefined(path) === undefined ? missingCode : EXIT.usage)
}

// The pull directory must be a real directory, because the agent can write under it. Profile roots come from the person, so they are canonicalized, and a missing one drops out.
function allowedRoots(hostRoots: readonly string[], root: string, home: string): string[] {
  const pullRoot = lstatOrUndefined(root) === undefined ? [] : [root]
  pullRoot.forEach(path => requireRealDirectory(path))
  return [...pullRoot, ...hostRoots.map(hostRoot => expandHome(hostRoot, home))].flatMap(path => canonicalOrUndefined(path) ?? [])
}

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
  const decision = fileTargetDecision({existing: fileKind(lstatOrUndefined(path))})
  if (!decision.ok) throw new VmError(`refusing to write ${path}: ${decision.reason}`, EXIT.usage)
}

function refuseMovedTemp(dir: string, temp: string, fd: number): void {
  const decision = placedFileDecision({sameFile: sameInode(fstatSync(fd), lstatOrUndefined(temp)), resolvedDir: canonicalOrUndefined(dir) ?? '', expectedDir: dir})
  if (!decision.ok) throw new VmError(`refusing to write into ${dir}: ${decision.reason}`, EXIT.usage)
}

function removeOwnTemp(temp: string, fd: number): void {
  if (sameInode(fstatSync(fd), lstatOrUndefined(temp))) unlinkSync(temp)
}

const NEW_FILE_NO_FOLLOW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

// dir must be canonical. fill writes through the descriptor vm created, so a swap of the temp name never redirects the bytes,
// and the rename runs only while the temp name is still that file in that directory.
export function writeNoFollow(dir: string, name: string, fill: (fd: number) => void): string {
  enforce(fileNameDecision(name))
  const path = join(dir, name)
  refuseUnsafeTarget(path)
  const temp = join(dir, `.${name}.vm-${randomBytes(6).toString('hex')}`)
  const fd = openSync(temp, NEW_FILE_NO_FOLLOW, 0o600)
  try {
    fill(fd)
    refuseMovedTemp(dir, temp, fd)
    refuseUnsafeTarget(path)
    renameSync(temp, path)
  } catch (error) {
    removeOwnTemp(temp, fd)
    throw error
  } finally {
    closeSync(fd)
  }
  return path
}

const READ_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function openInboxFile(path: string, inbox: string, name: string): number {
  try {
    return openSync(path, READ_NO_FOLLOW)
  } catch (error) {
    if (isMissing(error)) throw new VmError(`no file ${name} in the inbox ${inbox}; copy it there first`, EXIT.noInput)
    if (errorCode(error) === 'ELOOP') throw new VmError(`refusing to push ${path}: it is a symlink, and vm never follows one`, EXIT.usage)
    throw error
  }
}

function inboxFileCheck(fd: number, path: string, expectedDir: string): Decision {
  const opened = fstatSync(fd)
  const resolved = canonicalOrUndefined(path)
  return inboxFileDecision({
    kind: opened.isFile() ? 'regular' : 'other',
    links: opened.nlink,
    sameFile: resolved !== undefined && sameInode(opened, lstatOrUndefined(path)) && sameInode(opened, statSync(resolved)),
    resolvedDir: resolved === undefined ? '' : dirname(resolved),
    expectedDir
  })
}

// use receives a descriptor vm opened itself, so a swap of the inbox name after the checks cannot change what vm reads.
export function withInboxFile<Result>(vm: string, name: string, root: string, use: (file: InboxFile) => Result): Result {
  enforce(fileNameDecision(name))
  const inbox = inboxDir(vm, root)
  for (const dir of [root, join(root, vm), inbox]) requireRealDirectory(dir, EXIT.noInput)
  const path = join(inbox, name)
  const fd = openInboxFile(path, inbox, name)
  try {
    const decision = inboxFileCheck(fd, path, inboxDir(vm, realpathSync(root)))
    if (!decision.ok) throw new VmError(`refusing to push ${path}: ${decision.reason}`, EXIT.usage)
    return use({fd, name})
  } finally {
    closeSync(fd)
  }
}
