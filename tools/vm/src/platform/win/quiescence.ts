import {z} from 'zod'

export type GuestSnapshot = {tasks: readonly string[]; processes: readonly string[]; shares: readonly string[]}
export type Quiescence = {ok: true} | {ok: false; reasons: string[]}

// Core code may not import chrome-policy.ts, so the Chrome that vm installs and starts is named here too. A test keeps both equal.
export const EXPECTED_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

// The Windows Installer service runs as `msiexec.exe /V` and can stay up for minutes after an install ends, so it is not an installer.
const INSTALLER_SERVICE_ARGS = '/v'

const printable = (text: string): string => [...text].filter(character => !/[\u0000-\u001f\u007f-\u009f]/.test(character)).join('')

type ProcessEntry = {executable: string; args: string}

// A process entry is its command line, or its bare name when Windows does not report one.
function parseCommandLine(commandLine: string): ProcessEntry {
  const text = commandLine.trim()
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1)
    return end === -1 ? {executable: text.slice(1), args: ''} : {executable: text.slice(1, end), args: text.slice(end + 1).trim()}
  }
  const space = text.search(/\s/)
  return space === -1 ? {executable: text, args: ''} : {executable: text.slice(0, space), args: text.slice(space + 1).trim()}
}

const baseName = (executable: string): string =>
  executable
    .slice(Math.max(executable.lastIndexOf('\\'), executable.lastIndexOf('/')) + 1)
    .toLowerCase()
    .replace(/\.exe$/, '')

function processReason(commandLine: string): string | undefined {
  const {executable, args} = parseCommandLine(commandLine)
  const name = baseName(executable)
  const shown = printable(executable)
  if (name === 'ffmpeg') return `ffmpeg is running: ${shown}`
  if (name === 'msiexec') return args.toLowerCase() === INSTALLER_SERVICE_ARGS ? undefined : `an installer is running: ${shown}`
  if (name.endsWith('setup')) return `an installer is running: ${shown}`
  if (name === 'chrome' && executable.toLowerCase() !== EXPECTED_CHROME.toLowerCase()) return `an unexpected Chrome is running: ${shown}`
  return undefined
}

const normalShare = (share: string): string => share.trim().replace(/\\+$/, '').toLowerCase()

const isBaseShare = (share: string, baseShare: string): boolean => {
  const normal = normalShare(share)
  const base = normalShare(baseShare)
  return normal === base || normal.startsWith(`${base}\\`)
}

export function quiescent(snapshot: GuestSnapshot, baseShare: string): Quiescence {
  const reasons = [
    ...snapshot.tasks.filter(task => task.toLowerCase().startsWith('vm-')).map(task => `scheduled task ${printable(task)} is still registered`),
    ...snapshot.processes.flatMap(commandLine => processReason(commandLine) ?? []),
    ...snapshot.shares.filter(share => !isBaseShare(share, baseShare)).map(share => `share ${printable(share)} is mapped`)
  ]
  return reasons.length === 0 ? {ok: true} : {ok: false, reasons}
}

// ConvertTo-Json prints one item as a bare value and no items as null.
const Items = z
  .union([z.array(z.string()), z.string(), z.null()])
  .optional()
  .transform(value => (value === undefined || value === null ? [] : typeof value === 'string' ? [value] : value))
const Snapshot = z.object({tasks: Items, processes: Items, shares: Items})

export function parseGuestSnapshot(text: string): GuestSnapshot | undefined {
  try {
    const parsed = Snapshot.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}
