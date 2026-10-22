import {join} from 'node:path'
import {PULL_DIR} from './config'

export type FileKind = 'none' | 'regular' | 'symlink' | 'other'
export type PullTarget = {ok: true; dir: string} | {ok: false; reason: string}
export type FileTarget = {ok: true} | {ok: false; reason: string}

const GUARDED_SEGMENTS = ['.git', '.claude']

export const inboxDir = (vm: string, root: string = PULL_DIR): string => join(root, vm, 'inbox')

export const isInside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)

export function pullTargetDecision(input: {canonicalDir: string; isDirectory: boolean; allowedRoots: string[]}): PullTarget {
  const {canonicalDir, isDirectory, allowedRoots} = input
  if (!isDirectory) return {ok: false, reason: `${canonicalDir} is not a directory`}
  if (canonicalDir.split('/').some(segment => GUARDED_SEGMENTS.includes(segment))) {
    return {ok: false, reason: `refusing ${canonicalDir}: vm never writes under a .git or .claude directory`}
  }
  if (!allowedRoots.some(root => isInside(canonicalDir, root))) {
    const roots = allowedRoots.length === 0 ? 'none' : allowedRoots.join(', ')
    return {ok: false, reason: `refusing ${canonicalDir}: it is outside every allowed root (${roots}). Add a root to hostRoots in the vm profile`}
  }
  return {ok: true, dir: canonicalDir}
}

export function fileTargetDecision(input: {existing: FileKind}): FileTarget {
  switch (input.existing) {
    case 'none':
    case 'regular':
      return {ok: true}
    case 'symlink':
      return {ok: false, reason: 'it is a symlink, and vm never follows one'}
    case 'other':
      return {ok: false, reason: 'it is not a regular file'}
    default:
      return input.existing satisfies never
  }
}
