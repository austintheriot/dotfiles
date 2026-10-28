// root is '' for a path under the guest user profile, 'C:\' for a drive path, and '\\server\share\' for a UNC path.
export type GuestPath = {ok: true; root: string; segments: string[]; name: string}
export type GuestPathResult = GuestPath | {ok: false; reason: string}

export type CheckoutProblemReason = 'symlink' | 'reserved-name' | 'invalid-name' | 'case-collision' | 'too-long'
export type CheckoutProblem = {path: string; reason: CheckoutProblemReason}

const DEVICE_NAMES = ['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$']
const NUMBERED_DEVICES = ['COM', 'LPT'].flatMap(prefix => [...'0123456789¹²³'].map(digit => `${prefix}${digit}`))
const RESERVED_NAMES = new Set([...DEVICE_NAMES, ...NUMBERED_DEVICES])
const FORBIDDEN_CHARACTER = /[<>:"|?*]/
const CONTROL_CHARACTER = /[\u0000-\u001f]/
const SEPARATOR = /[\\/]/
const INVALID_NAME_CHARACTER = /[<>:"|?*\\\u0000-\u001f]/
const DRIVE = /^([A-Za-z]):(.*)$/s

// Windows maps a device name to the device whatever extension follows it, and drops trailing spaces before the match.
export const isReservedName = (segment: string): boolean => RESERVED_NAMES.has((segment.split('.')[0] ?? '').trimEnd().toUpperCase())

export function segmentProblem(segment: string): string | undefined {
  if (segment === '') return 'it has an empty segment'
  if (segment === '.' || segment === '..') return `it has a '${segment}' segment, and vm takes no relative steps`
  if (CONTROL_CHARACTER.test(segment)) return `the segment ${JSON.stringify(segment)} holds a control character`
  const forbidden = FORBIDDEN_CHARACTER.exec(segment)
  if (forbidden !== null) return `the segment ${JSON.stringify(segment)} holds '${forbidden[0]}', which Windows forbids in a name`
  if (isReservedName(segment)) return `the segment ${JSON.stringify(segment)} is a device name that Windows reserved`
  if (segment.endsWith('.') || segment.endsWith(' ')) return `the segment ${JSON.stringify(segment)} ends in a dot or a space, which Windows drops`
  return undefined
}

type Split = {ok: true; root: string; rest: string[]} | {ok: false; reason: string}

function splitRoot(text: string): Split {
  if (/^[\\/]{2}/.test(text)) {
    const [server = '', share = '', ...rest] = text.slice(2).split(SEPARATOR)
    if (server === '' || share === '') return {ok: false, reason: 'a UNC path needs a server and a share'}
    const problem = segmentProblem(server) ?? segmentProblem(share)
    return problem === undefined ? {ok: true, root: `\\\\${server}\\${share}\\`, rest} : {ok: false, reason: problem}
  }
  const drive = DRIVE.exec(text)
  if (drive !== null) {
    const [, letter = '', tail = ''] = drive
    if (!SEPARATOR.test(tail.charAt(0))) return {ok: false, reason: `it names drive ${letter.toUpperCase()}: with no separator after it, so it depends on that drive's current folder`}
    return {ok: true, root: `${letter.toUpperCase()}:\\`, rest: tail.slice(1) === '' ? [] : tail.slice(1).split(SEPARATOR)}
  }
  if (SEPARATOR.test(text.charAt(0))) return {ok: false, reason: 'it starts with a separator but names no drive'}
  const [first, ...others] = text.split(SEPARATOR)
  return {ok: true, root: '', rest: first === '~' ? others : [first ?? '', ...others]}
}

export function parseGuestPath(text: string): GuestPathResult {
  if (text === '') return {ok: false, reason: 'the guest path is empty'}
  const split = splitRoot(text)
  if (!split.ok) return {ok: false, reason: `the guest path ${JSON.stringify(text)} is not usable: ${split.reason}`}
  const name = split.rest[split.rest.length - 1]
  if (name === undefined) return {ok: false, reason: `the guest path ${JSON.stringify(text)} names no file or folder`}
  const problem = split.rest.map(segmentProblem).find(found => found !== undefined)
  if (problem !== undefined) return {ok: false, reason: `the guest path ${JSON.stringify(text)} is not usable: ${problem}`}
  return {ok: true, root: split.root, segments: split.rest, name}
}

export const windowsPath = (path: GuestPath): string => `${path.root}${path.segments.join('\\')}`

// MAX_PATH is 260 including the terminating NUL, so a path holds at most 259 characters.
const MAX_PATH_CHARACTERS = 259
// The host cannot know the guest user name, so the length check allows this many characters for it in C:\Users\<user>\wt\.
export const GUEST_USER_NAME_ALLOWANCE = 20
const WORKTREE_PREFIX_LENGTH = 'C:\\Users\\'.length + GUEST_USER_NAME_ALLOWANCE + '\\wt\\'.length

// A git path never holds a separator other than '/', so a backslash in a segment is a name that Windows would split.
const isInvalidName = (segment: string): boolean => INVALID_NAME_CHARACTER.test(segment) || segment.endsWith('.') || segment.endsWith(' ')

const foldCase = (text: string): string => text.normalize('NFC').toLowerCase()

const pathAndFolders = (path: string): string[] => {
  const parts = path.split('/')
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
}

function spellingsByFold(paths: readonly string[]): Map<string, Set<string>> {
  const spellings = new Map<string, Set<string>>()
  for (const spelling of paths.flatMap(pathAndFolders)) {
    const key = foldCase(spelling)
    spellings.set(key, (spellings.get(key) ?? new Set<string>()).add(spelling))
  }
  return spellings
}

// paths is git ls-files output with '/' separators. symlinks names the paths that are links in the index or on disk.
export function checkoutProblems(paths: readonly string[], symlinks: ReadonlySet<string>): CheckoutProblem[] {
  const spellings = spellingsByFold(paths)
  const collides = (path: string) => pathAndFolders(path).some(spelling => (spellings.get(foldCase(spelling))?.size ?? 0) > 1)
  const checks: readonly [CheckoutProblemReason, (path: string) => boolean][] = [
    ['symlink', path => symlinks.has(path)],
    ['reserved-name', path => path.split('/').some(isReservedName)],
    ['invalid-name', path => path.split('/').some(isInvalidName)],
    ['case-collision', collides],
    ['too-long', path => WORKTREE_PREFIX_LENGTH + path.length > MAX_PATH_CHARACTERS]
  ]
  return paths.flatMap(path => checks.filter(([, applies]) => applies(path)).map(([reason]) => ({path, reason})))
}
