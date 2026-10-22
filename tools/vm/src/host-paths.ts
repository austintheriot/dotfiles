import {join, relative, isAbsolute} from 'node:path'
import {PULL_DIR} from './config'

export type FileKind = 'none' | 'regular' | 'hardlink' | 'symlink' | 'other'
export type DirectoryKind = 'none' | 'directory' | 'symlink' | 'other'
declare const canonicalDirBrand: unique symbol
declare const fileNameBrand: unique symbol

// Only pullTargetDecision makes a CanonicalDir, from a path the shell resolved with realpath, so a holder has proof the path passed the root rules.
export type CanonicalDir = string & {readonly [canonicalDirBrand]: true}
// Only fileNameDecision makes a FileName, so a holder has proof the name passed the host name rules.
export type FileName = string & {readonly [fileNameBrand]: true}
export type InboxName = FileName

export type Decision = {ok: true} | {ok: false; reason: string}
export type PinnedDir = {ok: true; dir: CanonicalDir} | {ok: false; reason: string}
export type FileTarget = Decision
export type NameDecision = {ok: true; name: FileName} | {ok: false; reason: string}

const GUARDED_NAMES = ['.git', '.claude']
const UNSAFE_NAME_CHARACTERS = /[/\0\n\r]/
// The temp name .<name>.vm-<12 hex> adds 17 bytes, and APFS allows 255 bytes in one name.
const MAX_NAME_BYTES = 255 - 17

// APFS ignores letter case, so a guest name .GIT replaces a worktree's .git file.
const isGuardedName = (segment: string): boolean => GUARDED_NAMES.includes(segment.toLowerCase())

export const inboxDir = (vm: string, root: string = PULL_DIR): string => join(root, vm, 'inbox')

export const isInside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)

export type PullTarget = {dir: string; name: FileName; path: string}

// vm pull runs outside the agent sandbox, so the guest path chooses only the name. The directory is always <drop root>/<vm>.
export function pullTarget(input: {dropRoot: string; vm: string; name: FileName}): PullTarget {
  const dir = join(input.dropRoot, input.vm)
  return {dir, name: input.name, path: join(dir, input.name)}
}

// Every directory from home down to dir. A symlink or another owner at any level would put the drop root somewhere else.
export function dropChain(home: string, dir: string): string[] {
  const below = relative(home, dir)
  if (below === '') return [home]
  if (below.startsWith('..') || isAbsolute(below)) throw new Error(`${dir} is not under ${home}`)
  const segments = below.split('/')
  return [home, ...segments.map((_segment, index) => join(home, ...segments.slice(0, index + 1)))]
}

export type DirectoryFacts = {path: string; kind: DirectoryKind; uid: number | undefined}

export function dropChainDecision(facts: readonly DirectoryFacts[], selfUid: number | undefined): Decision {
  for (const entry of facts) {
    const decision = realDirectoryDecision({path: entry.path, kind: entry.kind, ownedBySelf: entry.uid !== undefined && entry.uid === selfUid})
    if (!decision.ok) return decision
  }
  return {ok: true}
}

export const DROP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export type DropEntry = {name: string; mtimeMs: number}

// vm down runs inside the sandbox and cannot delete the drop root, so each unsandboxed write first drops what is older than a week.
export const expiredDropEntries = (entries: readonly DropEntry[], now: Date): string[] =>
  entries.filter(entry => now.getTime() - entry.mtimeMs > DROP_MAX_AGE_MS).map(entry => entry.name)

export function fileNameDecision(name: string): NameDecision {
  if (name === '' || name === '.' || name === '..') return {ok: false, reason: `'${name}' is not a file name`}
  if (UNSAFE_NAME_CHARACTERS.test(name)) return {ok: false, reason: `the file name ${JSON.stringify(name)} holds a slash, a NUL, or a line break`}
  if (isGuardedName(name)) return {ok: false, reason: `refusing the file name ${name}: vm never reads or writes a .git or .claude file`}
  const bytes = new TextEncoder().encode(name).length
  if (bytes > MAX_NAME_BYTES) return {ok: false, reason: `the file name is ${bytes} bytes, and vm allows at most ${MAX_NAME_BYTES} bytes, so that its temp name fits the 255-byte limit`}
  return {ok: true, name: name as FileName}
}

export function pullTargetDecision(input: {canonicalDir: string; isDirectory: boolean; allowedRoots: string[]}): PinnedDir {
  const {canonicalDir, isDirectory, allowedRoots} = input
  if (!isDirectory) return {ok: false, reason: `${canonicalDir} is not a directory`}
  if (canonicalDir.split('/').some(isGuardedName)) {
    return {ok: false, reason: `refusing ${canonicalDir}: vm never writes under a .git or .claude directory`}
  }
  if (!allowedRoots.some(root => isInside(canonicalDir, root))) {
    const roots = allowedRoots.length === 0 ? 'none' : allowedRoots.join(', ')
    return {ok: false, reason: `refusing ${canonicalDir}: it is outside every allowed root (${roots})`}
  }
  return {ok: true, dir: canonicalDir as CanonicalDir}
}

// vm writes a file it owns, such as the image summary, through a rename. A rename replaces a symlink or a hard link at
// the name and never writes the file behind it, so a link there loses only its name.
export function replaceTargetDecision(input: {existing: FileKind}): FileTarget {
  return input.existing === 'other' ? {ok: false, reason: 'it is not a regular file'} : {ok: true}
}

export function fileTargetDecision(input: {existing: FileKind}): FileTarget {
  switch (input.existing) {
    case 'none':
    case 'regular':
      return {ok: true}
    case 'hardlink':
      return {ok: false, reason: 'it is a hard link, and vm replaces only a file with one link'}
    case 'symlink':
      return {ok: false, reason: 'it is a symlink, and vm never follows one'}
    case 'other':
      return {ok: false, reason: 'it is not a regular file'}
    default:
      return input.existing satisfies never
  }
}

// The agent can write under the pull directory, so a symlink there would move every vm write to a place the agent picks.
export function realDirectoryDecision(input: {path: string; kind: DirectoryKind; ownedBySelf: boolean}): Decision {
  const {path, kind, ownedBySelf} = input
  switch (kind) {
    case 'none':
      return {ok: false, reason: `${path} does not exist`}
    case 'symlink':
      return {ok: false, reason: `refusing ${path}: it is a symlink, and vm uses only a real directory there`}
    case 'other':
      return {ok: false, reason: `refusing ${path}: it is not a directory`}
    case 'directory':
      return ownedBySelf ? {ok: true} : {ok: false, reason: `refusing ${path}: another user owns it`}
    default:
      return kind satisfies never
  }
}

// sameFile is true when the open file, the name, and the resolved name are one inode, so no swap happened between the checks.
export function placedFileDecision(input: {sameFile: boolean; resolvedDir: string; expectedDir: string}): Decision {
  if (!input.sameFile) return {ok: false, reason: 'the file changed while vm checked it'}
  if (input.resolvedDir !== input.expectedDir) return {ok: false, reason: `it resolves to ${input.resolvedDir}, outside ${input.expectedDir}`}
  return {ok: true}
}

// A hard link can give a file that the sandbox hides a second name in a directory that the agent can write.
export function singleLinkFileDecision(input: {kind: 'regular' | 'other'; links: number}): Decision {
  if (input.kind !== 'regular') return {ok: false, reason: 'it is not a regular file'}
  if (input.links !== 1) return {ok: false, reason: `it is a hard link (${input.links} links), and a copy made with cp has one`}
  return {ok: true}
}

export function inboxFileDecision(input: {kind: 'regular' | 'other'; links: number; sameFile: boolean; resolvedDir: string; expectedDir: string}): Decision {
  const single = singleLinkFileDecision(input)
  return single.ok ? placedFileDecision(input) : single
}
