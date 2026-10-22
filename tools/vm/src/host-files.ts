import {closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync, type Stats} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {homedir} from 'node:os'
import {basename, dirname, join, resolve} from 'node:path'
import {EXIT, fontsDir, PULL_DIR, VM_ROOT} from './config'
import {VmError} from './errors'
import {
  deniedPathDecision,
  fileNameDecision,
  fileTargetDecision,
  inboxDir,
  inboxFileDecision,
  placedFileDecision,
  pullDenyList,
  pullTargetDecision,
  realDirectoryDecision,
  replaceTargetDecision,
  singleLinkFileDecision,
  type CanonicalDir,
  type Decision,
  type FileName,
  type DirectoryKind,
  type FileKind
} from './host-paths'
import type {StepName} from './naming'
import {expandHome} from './profile-core'
import {COPY_COMPLETE, type CopyComplete, type InboxFile} from './vm-types'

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
  const denied = deniedPullPaths(home)
  for (const path of to === undefined ? [canonicalDir] : [resolve(to), canonicalDir]) enforce(deniedPathDecision(path, denied))
  const decision = pullTargetDecision({canonicalDir, isDirectory: statSync(canonicalDir).isDirectory(), allowedRoots: allowedRoots(hostRoots, root, home)})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

// The shell rc files are files, so the directory check alone misses them: --to ~ with the guest name .zshrc names one.
export function refuseDeniedPullFile(dir: CanonicalDir, name: FileName, home: string = homedir()): void {
  enforce(deniedPathDecision(join(dir, name), deniedPullPaths(home)))
}

// A denied path can be a symlink, so the list holds both the path and its real path.
function deniedPullPaths(home: string): string[] {
  const listed = pullDenyList({home, vmRoots: [VM_ROOT]})
  return [...listed, ...listed.flatMap(path => canonicalOrUndefined(path) ?? [])]
}

type TargetRule = typeof fileTargetDecision

const READ_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// O_NONBLOCK keeps the open of a FIFO from waiting for a writer, and O_NOFOLLOW fails on a symlink at the name.
function targetKind(name: string): FileKind {
  let fd: number
  try {
    fd = openSync(name, READ_NO_FOLLOW)
  } catch (error) {
    if (isMissing(error)) return 'none'
    return errorCode(error) === 'ELOOP' ? 'symlink' : 'other'
  }
  try {
    const stats = fstatSync(fd)
    return !stats.isFile() ? 'other' : stats.nlink === 1 ? 'regular' : 'hardlink'
  } finally {
    closeSync(fd)
  }
}

function refuseUnsafeTarget(name: string, dir: CanonicalDir, rule: TargetRule = fileTargetDecision): void {
  const decision = rule({existing: targetKind(name)})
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

// A cleanup failure must not hide the error that caused the cleanup, so it goes to stderr instead.
function keepingError(original: unknown, cleanup: () => void): void {
  try {
    cleanup()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`could not delete a temp file after ${original instanceof Error ? original.message : String(original)}: ${reason}`)
  }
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
    restoreDirectory(previous)
  }
}

// The previous directory can be gone (a deleted cwd), and a throw here would replace the real result or error.
// vm resolves every path it needs before it pins a directory, so / is a safe place to land.
function restoreDirectory(previous: string): void {
  try {
    process.chdir(previous)
  } catch {
    process.chdir('/')
  }
}

// fill writes through the descriptor vm created, so a swap of the temp name never redirects the bytes,
// and the rename runs only while the temp name is still that file in the pinned directory.
export const writeNoFollow = (dir: CanonicalDir, name: FileName, fill: (fd: number) => CopyComplete): string => placeFile(dir, name, fill, fileTargetDecision)

// The same write for a file that vm owns at a fixed name in the pull directory: a symlink the agent planted there is replaced, not refused.
export const replaceNoFollow = (dir: CanonicalDir, name: FileName, fill: (fd: number) => CopyComplete): string => placeFile(dir, name, fill, replaceTargetDecision)

function placeFile(dir: CanonicalDir, name: FileName, fill: (fd: number) => CopyComplete, rule: TargetRule): string {
  inDirectory(dir, () => {
    refuseUnsafeTarget(name, dir, rule)
    const temp = `.${name}.vm-${randomBytes(6).toString('hex')}`
    const fd = openSync(temp, NEW_FILE_NO_FOLLOW, 0o600)
    try {
      fill(fd)
      refuseMovedTemp(dir, temp, fd)
      refuseUnsafeTarget(name, dir, rule)
      renameSync(temp, name)
    } catch (error) {
      keepingError(error, () => removeOwnTemp(temp, fd))
      throw error
    } finally {
      closeSync(fd)
    }
  })
  return join(dir, name)
}

const INBOX = 'inbox'
const FONTS = 'fonts'

export type OpenedFile = {kind: 'opened'; fd: number} | {kind: 'missing'} | {kind: 'refused'; reason: string}

// The agent can plant a symlink, a hard link, or a FIFO at a name that vm reads. The open follows no symlink and never
// waits on a FIFO, and the caller gets a descriptor only for a regular file with one link.
export function openSingleLinkFile(path: string): OpenedFile {
  let fd: number
  try {
    fd = openSync(path, READ_NO_FOLLOW)
  } catch (error) {
    if (isMissing(error)) return {kind: 'missing'}
    if (errorCode(error) === 'ELOOP') return {kind: 'refused', reason: 'it is a symlink, and vm never follows one'}
    throw error
  }
  const stats = fstatSync(fd)
  const decision = singleLinkFileDecision({kind: stats.isFile() ? 'regular' : 'other', links: stats.nlink})
  if (decision.ok) return {kind: 'opened', fd}
  closeSync(fd)
  return {kind: 'refused', reason: decision.reason}
}

function readOpened<Result>(opened: {kind: 'opened'; fd: number}, read: (fd: number) => Result): Result {
  try {
    return read(opened.fd)
  } finally {
    closeSync(opened.fd)
  }
}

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

function makeDirectory(path: string, mode: number): void {
  try {
    mkdirSync(path, {mode})
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
  }
}

// The root and the VM directory must be real directories, and vm then works inside the pinned VM directory with one-component names.
function pinnedVmDir(vm: string, root: string): CanonicalDir {
  for (const dir of [root, join(root, vm)]) requireRealDirectory(dir)
  const canonicalRoot = realpathSync(root)
  const decision = pullTargetDecision({canonicalDir: join(canonicalRoot, vm), isDirectory: true, allowedRoots: [canonicalRoot]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

const OPEN_DIRECTORY_NO_FOLLOW = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

// The open fails on a symlink that replaced the checked directory, and the lstat after the failure names what is there now.
function openOwnDirectory(name: string, path: string): number {
  enforce(realDirectoryDecision({path, kind: directoryKind(lstatOrUndefined(name)), ownedBySelf: true}))
  try {
    return openSync(name, OPEN_DIRECTORY_NO_FOLLOW)
  } catch (error) {
    enforce(realDirectoryDecision({path, kind: directoryKind(lstatOrUndefined(name)), ownedBySelf: true}))
    throw error
  }
}

// The agent can write under the pull directory, so the inbox is opened without following a symlink and its mode is set through that descriptor.
export function createInbox(vm: string, root: string = PULL_DIR): string {
  const inbox = inboxDir(vm, root)
  mkdirSync(root, {recursive: true})
  requireRealDirectory(root)
  makeDirectory(join(root, vm), 0o755)
  inDirectory(pinnedVmDir(vm, root), () => {
    makeDirectory(INBOX, 0o700)
    const fd = openOwnDirectory(INBOX, inbox)
    try {
      const stats = fstatSync(fd)
      enforce(realDirectoryDecision({path: inbox, kind: stats.isDirectory() ? 'directory' : 'other', ownedBySelf: stats.uid === process.getuid?.()}))
      fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
  })
  return inbox
}

// A symlink or a file at the entry path loses only its name.
function removeVmEntry(path: string, entry: string, pathOf: (vm: string, root: string) => string, what: string): void {
  const vmDir = dirname(path)
  const root = dirname(vmDir)
  const vm = basename(vmDir)
  if (pathOf(vm, root) !== path) throw new VmError(`refusing to delete ${path}: it is not ${what}`, EXIT.unavailable)
  if (lstatOrUndefined(root) === undefined || lstatOrUndefined(vmDir) === undefined) return
  removeTree(pinnedVmDir(vm, root), entry)
}

export const removeInbox = (path: string): void => removeVmEntry(path, INBOX, inboxDir, 'a vm inbox')

export const removeFonts = (path: string): void => removeVmEntry(path, FONTS, fontsDir, 'the fonts directory of a vm')

// The agent can write under the pull directory, so the fonts directory is made like the inbox: inside the pinned VM directory, never through a symlink.
export function createFontsDir(vm: string, root: string = PULL_DIR): string {
  mkdirSync(root, {recursive: true})
  requireRealDirectory(root)
  makeDirectory(join(root, vm), 0o755)
  const vmDir = pinnedVmDir(vm, root)
  removeTree(vmDir, FONTS)
  inDirectory(vmDir, () => {
    mkdirSync(FONTS, {mode: 0o755})
    enforce(realDirectory(FONTS))
  })
  return fontsDir(vm, root)
}

const LEFT_IN_PLACE = ['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR']

// rmdir deletes only an empty directory and never follows a symlink, so it cannot delete a file the agent left in the VM directory.
// The image summary and the videos sit beside the VM directory, not in it, so they outlive the VM.
export function removeVmDirectory(path: string): void {
  const root = dirname(path)
  const name = requireFileName(basename(path))
  if (lstatOrUndefined(root) === undefined) return
  requireRealDirectory(root)
  const canonicalRoot = realpathSync(root)
  const decision = pullTargetDecision({canonicalDir: canonicalRoot, isDirectory: true, allowedRoots: [canonicalRoot]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  inDirectory(decision.dir, () => {
    try {
      rmdirSync(name)
    } catch (error) {
      if (!LEFT_IN_PLACE.includes(errorCode(error) ?? '')) throw error
    }
  })
}

const VIDEO_SOURCES = 'incoming'

export const videoDirName = (vm: string): string => `${vm}-video`

// The agent can write under the pull directory, so the video directory is pinned like a pull target: a real directory, never a symlink.
export function pinnedVideoDir(vm: string, root: string = PULL_DIR): CanonicalDir {
  mkdirSync(root, {recursive: true})
  requireRealDirectory(root)
  makeDirectory(join(root, videoDirName(vm)), 0o755)
  return pinVideoDir(vm, root, EXIT.usage)
}

// vm render only reads, so a missing video directory is missing input, and vm creates nothing.
export const existingVideoDir = (vm: string, root: string = PULL_DIR): CanonicalDir => pinVideoDir(vm, root, EXIT.noInput)

function pinVideoDir(vm: string, root: string, missingCode: number): CanonicalDir {
  const name = requireFileName(videoDirName(vm))
  requireRealDirectory(root, missingCode)
  requireRealDirectory(join(root, name), missingCode)
  const canonicalRoot = realpathSync(root)
  const decision = pullTargetDecision({canonicalDir: join(canonicalRoot, name), isDirectory: true, allowedRoots: [canonicalRoot]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

// The agent can write in the tree while vm deletes it. Each directory is entered through inDirectory, which refuses
// a directory that a symlink replaced, and every unlink and rmdir uses a one-component name, so the delete never
// leaves the pinned tree. A recursive rmSync walks by path, and a swap during that walk could redirect it.
// Never call this inside inDirectory: the restore after it chdirs by path and would undo the outer pin.
function removeTree(dir: CanonicalDir, entry: string): void {
  const isDirectory = deleting(dir, entry, () =>
    inDirectory(dir, () => {
      const stats = lstatOrUndefined(entry)
      if (stats === undefined || stats.isDirectory()) return stats !== undefined
      unlinkSync(entry)
      return false
    })
  )
  if (!isDirectory) return
  const decision = pullTargetDecision({canonicalDir: join(dir, entry), isDirectory: true, allowedRoots: [dir]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  const child = decision.dir
  deleting(dir, entry, () => inDirectory(child, () => readdirSync('.'))).forEach(name => removeTree(child, name))
  deleting(dir, entry, () => inDirectory(dir, () => rmdirSync(entry)))
}

// The agent can make a delete fail: a read-only directory (EACCES), an entry added during the walk (ENOTEMPTY), or a
// tree deeper than PATH_MAX (ENAMETOOLONG). Each one is an IO error on that path, never an unknown failure.
function deleting<Result>(dir: CanonicalDir, entry: string, action: () => Result): Result {
  try {
    return action()
  } catch (error) {
    if (error instanceof VmError) throw error
    throw new VmError(`could not delete ${join(dir, entry)}: ${error instanceof Error ? error.message : String(error)}`, EXIT.ioErr)
  }
}

function readNoFollow(name: string, path: string): string | undefined {
  const opened = openSingleLinkFile(name)
  if (opened.kind === 'missing') return undefined
  if (opened.kind === 'refused') throw new VmError(`refusing to read ${path}: ${opened.reason}`, EXIT.usage)
  return readOpened(opened, fd => readFileSync(fd, 'utf8'))
}

export function freshSourcesDir(video: CanonicalDir): CanonicalDir {
  removeTree(video, VIDEO_SOURCES)
  inDirectory(video, () => {
    mkdirSync(VIDEO_SOURCES, {mode: 0o700})
    enforce(realDirectory(VIDEO_SOURCES))
  })
  const decision = pullTargetDecision({canonicalDir: join(video, VIDEO_SOURCES), isDirectory: true, allowedRoots: [video]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

export const readSource = (sources: CanonicalDir, name: FileName): string | undefined => inDirectory(sources, () => readNoFollow(name, join(sources, name)))

export function keepSources(video: CanonicalDir, step: StepName): string {
  const kept = `step-${step}`
  removeTree(video, kept)
  inDirectory(video, () => renameSync(VIDEO_SOURCES, kept))
  return join(video, kept)
}


const COPY_CHUNK_BYTES = 1 << 20

export function copyFrom(source: string): (fd: number) => CopyComplete {
  return fd => {
    const opened = openSingleLinkFile(source)
    if (opened.kind === 'missing') throw new VmError(`no file ${source} to copy`, EXIT.noInput)
    if (opened.kind === 'refused') throw new VmError(`refusing to copy ${source}: ${opened.reason}`, EXIT.usage)
    return readOpened(opened, input => {
      const buffer = Buffer.alloc(COPY_CHUNK_BYTES)
      for (let count = readSync(input, buffer, 0, buffer.length, null); count > 0; count = readSync(input, buffer, 0, buffer.length, null)) {
        for (let offset = 0; offset < count; ) offset += writeSync(fd, buffer, offset, count - offset)
      }
      return COPY_COMPLETE
    })
  }
}

export function pinnedPullRoot(root: string = PULL_DIR): CanonicalDir {
  mkdirSync(root, {recursive: true})
  requireRealDirectory(root)
  const canonicalRoot = realpathSync(root)
  const decision = pullTargetDecision({canonicalDir: canonicalRoot, isDirectory: true, allowedRoots: [canonicalRoot]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

export function writeImageSummary(vm: string, line: string, root: string = PULL_DIR): string {
  replaceNoFollow(pinnedPullRoot(root), requireFileName(`${vm}-image.txt`), fd => {
    writeSync(fd, `${line}\n`)
    return COPY_COMPLETE
  })
  return join(root, `${vm}-image.txt`)
}

function pinnedFontsDir(vm: string, root: string): CanonicalDir {
  const vmDir = pinnedVmDir(vm, root)
  requireRealDirectory(join(vmDir, FONTS))
  const decision = pullTargetDecision({canonicalDir: join(vmDir, FONTS), isDirectory: true, allowedRoots: [vmDir]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

export function installFontFiles(vm: string, root: string, files: readonly {from: string; name: string}[]): void {
  const fonts = pinnedFontsDir(vm, root)
  files.forEach(file => writeNoFollow(fonts, requireFileName(file.name), copyFrom(file.from)))
}

export function keptStepDir(video: CanonicalDir, step: StepName): CanonicalDir {
  const path = join(video, `step-${step}`)
  requireRealDirectory(path, EXIT.noInput)
  const decision = pullTargetDecision({canonicalDir: path, isDirectory: true, allowedRoots: [video]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

export function createRenderDir(video: CanonicalDir): CanonicalDir {
  const name = inDirectory(video, () => mkdtempSync('render-'))
  const decision = pullTargetDecision({canonicalDir: join(video, name), isDirectory: true, allowedRoots: [video]})
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.dir
}

export const removeRenderDir = (video: CanonicalDir, work: CanonicalDir): void => removeTree(video, requireFileName(basename(work)))

export const placeRenderedOutput = (rendered: string, output: string, root: string = PULL_DIR): string =>
  replaceNoFollow(pinnedPullRoot(root), requireFileName(basename(output)), copyFrom(rendered))
