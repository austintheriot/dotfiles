import {lstatSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorCode, VmError} from '../../errors'
import {run} from '../../proc'
import {checkoutProblems, type CheckoutProblem} from './guest-paths'

export type TrackedFile = {path: string; symlink: boolean}

const SYMLINK_MODE = '120000'
const STAGE_LINE = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/s

const isLinkOnDisk = (file: string): boolean => {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false
    throw error
  }
}

// A conflicted path has one line per stage, so the first line of each path decides its mode.
function parseStageLines(output: string): {path: string; mode: string}[] {
  const byPath = new Map<string, {path: string; mode: string}>()
  for (const line of output.split('\0')) {
    const match = STAGE_LINE.exec(line)
    const path = match?.[2]
    if (path !== undefined && !byPath.has(path)) byPath.set(path, {path, mode: match?.[1] ?? ''})
  }
  return [...byPath.values()]
}

// tar reads the files on disk, so a tracked file that is a link on disk now counts as a link too.
export function trackedFiles(checkout: string, paths: readonly string[]): TrackedFile[] {
  const listed = run(['git', '-C', checkout, 'ls-files', '--recurse-submodules', '--stage', '-z', '--', ...paths])
  if (listed.code !== 0) throw new VmError(`vm: could not list the tracked files in ${checkout}: ${listed.stderr.trim()}`, EXIT.unavailable)
  return parseStageLines(listed.stdout).map(entry => ({path: entry.path, symlink: entry.mode === SYMLINK_MODE || isLinkOnDisk(join(checkout, entry.path))}))
}

const describeProblem = (problem: CheckoutProblem): string => {
  switch (problem.reason) {
    case 'symlink':
      return `${problem.path}: a symbolic link`
    case 'reserved-name':
      return `${problem.path}: a name Windows reserved for a device`
    case 'invalid-name':
      return `${problem.path}: a name with a character Windows forbids, or that ends in a dot or a space`
    case 'case-collision':
      return `${problem.path}: another path differs from it only in case`
    case 'too-long':
      return `${problem.path}: longer than the 259-character Windows path limit inside the guest worktree`
  }
}

// The guest copy cannot hold these paths, so vm refuses the whole copy and names every problem at once.
export function copyableFiles(checkout: string, files: readonly TrackedFile[]): string[] {
  const paths = files.map(file => file.path)
  const problems = checkoutProblems(paths, new Set(files.filter(file => file.symlink).map(file => file.path)))
  if (problems.length > 0) throw new VmError(`vm: cannot copy ${checkout} into a Windows guest:\n${problems.map(describeProblem).map(line => `  ${line}`).join('\n')}`, EXIT.usage)
  return paths
}

// COPYFILE_DISABLE keeps macOS tar from adding ._ metadata files, and -n keeps a listed folder from pulling in untracked files.
export function writeCheckoutTar(checkout: string, paths: readonly string[], fd: number): void {
  const list = new TextEncoder().encode(paths.map(path => `${path}\0`).join(''))
  const archived = run(['tar', '-n', '--null', '-T', '-', '-C', checkout, '-cf', '-'], {stdin: list, stdout: {fd}, env: {COPYFILE_DISABLE: '1'}})
  if (archived.code !== 0) throw new VmError(`vm: could not archive ${checkout}: ${archived.stderr.trim()}`, EXIT.unavailable)
}
