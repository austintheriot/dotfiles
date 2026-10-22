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
  type CanonicalDir,
  type Decision,
  type FileName,
  type DirectoryKind,
  type FileKind
} from './host-paths'
import {expandHome} from './profile-core'
import type {CopyComplete, InboxFile} from './vm-types'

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
export function confinedPullDir(to: string | undefined, hostRoots: readonly string[], root: string = PULL_DIR, home: string = homedir()): CanonicalDir {
  const canonicalDir = canonicalPullDir(to, root)
  const decision = pullTargetDecision({canonicalDir, isDirectory: statSync(canonicalDir).isDirectory(), allowedRoots: allowedRoots(hostRoots, root, home)})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

function refuseUnsafeTarget(name: string, dir: CanonicalDir): void {
  const decision = fileTargetDecision({existing: fileKind(lstatOrUndefined(name))})
  if (!decision.ok) throw new VmError(`refusing to write ${join(dir, name)}: ${decision.reason}`, EXIT.usage)
}

function refuseMovedDirectory(dir: CanonicalDir): void {
  const decision = placedFileDecision({sameFile: true, resolvedDir: canonicalOrUndefined('.') ?? '', expectedDir: dir})
  if (!decision.ok) throw new VmError(`refusing to write into ${dir}: ${decision.reason}`, EXIT.usage)
}

function refuseMovedTemp(dir: CanonicalDir, temp: string, fd: number): void {
  const decision = placedFileDecision({sameFile: sameInode(fstatSync(fd), lstatOrUndefined(temp)), resolvedDir: canonicalOrUndefined('.') ?? '', expectedDir: dir})
  if (!decision.ok) throw new VmError(`refusing to write into ${dir}: ${decision.reason}`, EXIT.usage)
}

function removeOwnTemp(temp: string, fd: number): void {
  if (sameInode(fstatSync(fd), lstatOrUndefined(temp))) unlinkSync(temp)
}

// O_APPEND lets a retry truncate the file to 0 and write from byte 0 again, because Bun has no lseek.
const NEW_FILE_NO_FOLLOW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_APPEND

export function requireFileName(name: string): FileName {
  const decision = fileNameDecision(name)
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.name
}

// vm pins the directory with chdir and checks it once, then uses only one-component names, so a later swap of any path
// component cannot move the create, the checks, or the rename. vm is a synchronous single-threaded CLI, so the process cwd is safe here.
function inDirectory<Result>(dir: CanonicalDir, action: () => Result): Result {
  const previous = process.cwd()
  process.chdir(dir)
  try {
    refuseMovedDirectory(dir)
    return action()
  } finally {
    process.chdir(previous)
  }
}

// fill writes through the descriptor vm created, so a swap of the temp name never redirects the bytes,
// and the rename runs only while the temp name is still that file in the pinned directory.
export function writeNoFollow(dir: CanonicalDir, name: FileName, fill: (fd: number) => CopyComplete): string {
  inDirectory(dir, () => {
    refuseUnsafeTarget(name, dir)
    const temp = `.${name}.vm-${randomBytes(6).toString('hex')}`
    const fd = openSync(temp, NEW_FILE_NO_FOLLOW, 0o600)
    try {
      fill(fd)
      refuseMovedTemp(dir, temp, fd)
      refuseUnsafeTarget(name, dir)
      renameSync(temp, name)
    } catch (error) {
      removeOwnTemp(temp, fd)
      throw error
    } finally {
      closeSync(fd)
    }
  })
  return join(dir, name)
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
export function withInboxFile<Result>(vm: string, rawName: string, root: string, use: (file: InboxFile) => Result): Result {
  const name = requireFileName(rawName)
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
