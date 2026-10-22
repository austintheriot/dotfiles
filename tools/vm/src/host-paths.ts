import {join, normalize} from 'node:path'
import {imageStateFileFor, leaseDirFor, PULL_DIR} from './config'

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
export type PullTarget = {ok: true; dir: CanonicalDir} | {ok: false; reason: string}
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

const SHELL_RC_FILES = ['.zshrc', '.zprofile', '.bashrc', '.bash_profile', '.profile']
const DENIED_HOME_DIRS = ['.local/bin', '.bun', 'Library/LaunchAgents', '.claude', '.config']

// vm pull runs outside the agent sandbox. A write to one of these paths would let the agent change code or config that a
// later unsandboxed process runs, so no --to and no hostRoot may reach them, whatever the profile says.
export function pullDenyList(input: {home: string; vmRoots: readonly string[]}): string[] {
  const {home, vmRoots} = input
  return [leaseDirFor(home), imageStateFileFor(home), join(home, 'tools/vm'), ...vmRoots, ...[...DENIED_HOME_DIRS, ...SHELL_RC_FILES].map(path => join(home, path))]
}

// APFS ignores letter case, so ~/.CLAUDE is ~/.claude. normalize removes dot segments and a trailing slash.
const comparable = (path: string): string => {
  const normalized = normalize(path).toLowerCase()
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}
const isInsideAnyCase = (path: string, root: string): boolean => isInside(comparable(path), comparable(root))
const hasGitSegment = (path: string): boolean => path.split('/').some(segment => segment.toLowerCase() === '.git')

export function deniedPathDecision(path: string, denied: readonly string[]): Decision {
  if (hasGitSegment(path)) return {ok: false, reason: `refusing ${path}: it is inside a .git directory, and vm pull never writes there`}
  const match = denied.find(entry => isInsideAnyCase(path, entry))
  return match === undefined ? {ok: true} : {ok: false, reason: `refusing ${path}: it is ${match} or inside it, and vm pull never writes there`}
}

export type OverlapDecision = {ok: true} | {ok: false; overlap: string}

export function hostRootOverlapDecision(root: string, denied: readonly string[]): OverlapDecision {
  if (hasGitSegment(root)) return {ok: false, overlap: 'a .git directory'}
  const match = denied.find(entry => isInsideAnyCase(root, entry) || isInsideAnyCase(entry, root))
  return match === undefined ? {ok: true} : {ok: false, overlap: match}
}

export function fileNameDecision(name: string): NameDecision {
  if (name === '' || name === '.' || name === '..') return {ok: false, reason: `'${name}' is not a file name`}
  if (UNSAFE_NAME_CHARACTERS.test(name)) return {ok: false, reason: `the file name ${JSON.stringify(name)} holds a slash, a NUL, or a line break`}
  if (isGuardedName(name)) return {ok: false, reason: `refusing the file name ${name}: vm never reads or writes a .git or .claude file`}
  const bytes = new TextEncoder().encode(name).length
  if (bytes > MAX_NAME_BYTES) return {ok: false, reason: `the file name is ${bytes} bytes, and vm allows at most ${MAX_NAME_BYTES} bytes, so that its temp name fits the 255-byte limit`}
  return {ok: true, name: name as FileName}
}

export function pullTargetDecision(input: {canonicalDir: string; isDirectory: boolean; allowedRoots: string[]}): PullTarget {
  const {canonicalDir, isDirectory, allowedRoots} = input
  if (!isDirectory) return {ok: false, reason: `${canonicalDir} is not a directory`}
  if (canonicalDir.split('/').some(isGuardedName)) {
    return {ok: false, reason: `refusing ${canonicalDir}: vm never writes under a .git or .claude directory`}
  }
  if (!allowedRoots.some(root => isInside(canonicalDir, root))) {
    const roots = allowedRoots.length === 0 ? 'none' : allowedRoots.join(', ')
    return {ok: false, reason: `refusing ${canonicalDir}: it is outside every allowed root (${roots}). Add a root to hostRoots in the vm profile`}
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
