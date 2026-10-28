import {lstatSync, realpathSync, statSync} from 'node:fs'
import {join, sep} from 'node:path'
import {EXIT} from '../../config'
import {errorCode, VmError} from '../../errors'
import {run} from '../../proc'
import {checkoutProblems, type CheckoutProblem} from './guest-paths'

// A link that resolves inside the checkout is safe to copy as its target. Any other link could carry a host file into the guest.
export type LinkKind = 'none' | 'file-inside' | 'folder-inside' | 'unsafe'
export type TrackedFile = {path: string; link: LinkKind}
export type SkippedLink = {path: string; reason: string}
export type CopyPlan = {paths: string[]; skipped: SkippedLink[]}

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

const realTarget = (file: string): string | undefined => {
  try {
    return realpathSync(file)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) return undefined
    throw error
  }
}

// A link in the index that is a plain file on disk holds only the target text, so it is unsafe too.
function linkKind(checkoutReal: string, file: string, linkInIndex: boolean): LinkKind {
  const linkOnDisk = isLinkOnDisk(file)
  if (!linkOnDisk) return linkInIndex ? 'unsafe' : 'none'
  const target = realTarget(file)
  if (target === undefined || !target.startsWith(`${checkoutReal}${sep}`)) return 'unsafe'
  return statSync(target).isDirectory() ? 'folder-inside' : 'file-inside'
}

// tar reads the files on disk, so a tracked file that is a link on disk now counts as a link too.
export function trackedFiles(checkout: string, paths: readonly string[]): TrackedFile[] {
  const listed = run(['git', '-C', checkout, 'ls-files', '--recurse-submodules', '--stage', '-z', '--', ...paths])
  if (listed.code !== 0) throw new VmError(`vm: could not list the tracked files in ${checkout}: ${listed.stderr.trim()}`, EXIT.unavailable)
  const checkoutReal = realpathSync(checkout)
  return parseStageLines(listed.stdout).map(entry => ({path: entry.path, link: linkKind(checkoutReal, join(checkout, entry.path), entry.mode === SYMLINK_MODE)}))
}

const describeProblem = (problem: CheckoutProblem): string => {
  switch (problem.reason) {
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

const SKIP_REASONS: Partial<Record<LinkKind, string>> = {
  'folder-inside': 'a link to a folder, which the Windows copy leaves out',
  unsafe: 'a link to a path outside the checkout, or to nothing, which the Windows copy leaves out'
}

// The guest copy cannot hold these paths, so vm refuses the whole copy and names every problem at once.
// A link is never copied as a link: a link to a file inside the checkout goes in as that file, and any other link stays out.
export function copyableFiles(checkout: string, files: readonly TrackedFile[]): CopyPlan {
  const problems = checkoutProblems(files.map(file => file.path))
  if (problems.length > 0) throw new VmError(`vm: cannot copy ${checkout} into a Windows guest:\n${problems.map(describeProblem).map(line => `  ${line}`).join('\n')}`, EXIT.usage)
  const skipped = files.flatMap(file => {
    const reason = SKIP_REASONS[file.link]
    return reason === undefined ? [] : [{path: file.path, reason}]
  })
  return {paths: files.filter(file => SKIP_REASONS[file.link] === undefined).map(file => file.path), skipped}
}

// COPYFILE_DISABLE keeps macOS tar from adding ._ metadata files, and -n keeps a listed folder from pulling in untracked files.
// -h writes each listed link as its target file. copyableFiles let through only links that resolve to a file inside the checkout.
export function writeCheckoutTar(checkout: string, paths: readonly string[], fd: number): void {
  const list = new TextEncoder().encode(paths.map(path => `${path}\0`).join(''))
  const archived = run(['tar', '-h', '-n', '--null', '-T', '-', '-C', checkout, '-cf', '-'], {stdin: list, stdout: {fd}, env: {COPYFILE_DISABLE: '1'}})
  if (archived.code !== 0) throw new VmError(`vm: could not archive ${checkout}: ${archived.stderr.trim()}`, EXIT.unavailable)
}
