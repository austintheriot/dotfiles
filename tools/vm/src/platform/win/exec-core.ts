import {join} from 'node:path'
import {z} from 'zod'
import {EXIT, GUEST_CODE_OUT_OF_RANGE} from '../../config'
import {VmError} from '../../errors'

// PowerShell ends a single-quoted string at any of these five quote characters, and reads each one doubled as a literal quote.
const PS_SINGLE_QUOTES = /['\u2018\u2019\u201A\u201B]/g

// The one way vm puts host text into PowerShell code: a single-quoted literal, in which nothing expands.
export const psLiteral = (text: string): string => `'${text.replace(PS_SINGLE_QUOTES, quote => quote + quote)}'`

export const GUEST_PWSH_PATH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'

// prlctl exec joins the argv into one Windows command line, and the guest parse drops every double quote inside it
// (measured 2026-10-27), so a -Command script uses single-quoted literals only.
export function pwshCommandArgv(script: string): string[] {
  if (script.includes('"')) throw new VmError('a pwsh -Command script for prlctl exec holds a double quote, which the guest command line drops', EXIT.software)
  return [GUEST_PWSH_PATH, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]
}

export type RunId = string & {readonly __runId: unique symbol}

const RUN_ID_BYTES = 16
const RUN_ID_PATTERN = /^vm-[0-9a-f]{32}$/

const isRunId = (text: string): text is RunId => RUN_ID_PATTERN.test(text)

export const parseRunId = (text: string): RunId | undefined => (isRunId(text) ? text : undefined)

export const newRunId = (randomBytes: (count: number) => Uint8Array): RunId => {
  const bytes = randomBytes(RUN_ID_BYTES)
  if (bytes.length < RUN_ID_BYTES) throw new VmError(`vm: the random source gave ${bytes.length} bytes for a run id, and a run id needs ${RUN_ID_BYTES}`, EXIT.software)
  const text = `vm-${Array.from(bytes.subarray(0, RUN_ID_BYTES), byte => byte.toString(16).padStart(2, '0')).join('')}`
  const id = parseRunId(text)
  if (id === undefined) throw new VmError(`vm: made an invalid run id ${text}`, EXIT.software)
  return id
}

export type RunFiles = {dir: string; script: string; stdin: string; stdout: string; stderr: string; status: string; exit: string; code: string; launcher: string}

export const runFiles = (shareRoot: string, runId: RunId): RunFiles => {
  const dir = join(shareRoot, 'runs', runId)
  return {
    dir,
    script: join(dir, 'cmd.ps1'),
    stdin: join(dir, 'stdin'),
    stdout: join(dir, 'stdout'),
    stderr: join(dir, 'stderr'),
    status: join(dir, 'status'),
    exit: join(dir, 'exit'),
    code: join(dir, 'code'),
    launcher: join(dir, 'launcher')
  }
}

export const SHARE_INBOX_DIR = 'inbox'
export const SHARE_DETACHED_DIR = 'detached'

// Provision copies every guest tool here, and every host call names a tool through guestToolPath, so the two cannot drift.
export const GUEST_TOOLS_DIR = 'C:\\ProgramData\\vm'
export const guestToolPath = (name: string): string => `${GUEST_TOOLS_DIR}\\${name}.exe`

export type CommandBody = {kind: 'text'; text: string} | {kind: 'script'; name: string; args: readonly string[]}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const FINISH = '__vmFinish'

// GuestCommand's cwd: 'checkout' runs in the guest worktree and fails with exit 66 when it is missing, 'home' stays in the profile folder.
export type ScriptCwd = 'checkout' | 'home'

// The postlude writes the full code to runs/<run-id>/code because Bun keeps only the low 8 bits of a Windows exit code.
// PlainText stops pwsh from writing ANSI color codes into the stderr file.
const PRELUDE_LINES = [
  "\uFEFF$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Continue'",
  "$PSStyle.OutputRendering = 'PlainText'",
  '$vmUtf8 = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = $vmUtf8',
  '[Console]::InputEncoding = $vmUtf8',
  '$OutputEncoding = $vmUtf8',
  `function ${FINISH}([int]$vmCode) { [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'code'), "$vmCode"); exit $vmCode }`,
  // Redirected pwsh writes warnings to stdout, and pwsh reserves 3>&2, so this function moves Write-Warning to stderr
  // (20b, 2026-10-27). A compiled cmdlet that warns through the engine still writes to stdout.
  "function Write-Warning { [CmdletBinding()] param([Parameter(Position = 0, ValueFromPipeline = $true)][string]$Message) process { if ($WarningPreference -in 'SilentlyContinue', 'Ignore') { return }; [Console]::Error.WriteLine(\"WARNING: $Message\") } }"
]
const ENTER_CHECKOUT = `try { Set-Location -LiteralPath (Join-Path $env:USERPROFILE 'wt') -ErrorAction Stop } catch { [Console]::Error.WriteLine("vm: the guest worktree is missing: $($_.Exception.Message)"); ${FINISH} ${EXIT.noInput} }`
const HOME_PRELUDE = encode([...PRELUDE_LINES, 'Set-Location -LiteralPath $env:USERPROFILE', ''].join('\n'))
const CHECKOUT_PRELUDE = encode([...PRELUDE_LINES, ENTER_CHECKOUT, ''].join('\n'))

export const scriptPrelude = (cwd: ScriptCwd): Uint8Array => (cwd === 'checkout' ? CHECKOUT_PRELUDE : HOME_PRELUDE)

export const SCRIPT_POSTLUDE: Uint8Array = encode(
  ['', '$vmOk = $?', `if ($vmOk) { ${FINISH} 0 } elseif ($LASTEXITCODE) { ${FINISH} $LASTEXITCODE } else { ${FINISH} 1 }`, ''].join('\n')
)

const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ps1$/

const scriptArgument = (arg: string): string => {
  if (/[\r\n]/.test(arg)) throw new VmError(`vm: script argument ${JSON.stringify(arg)} has a line break, and the script call is one line`, EXIT.usage)
  return psLiteral(arg)
}

const inboxScriptCall = (name: string, args: readonly string[]): string => {
  if (!SCRIPT_NAME_PATTERN.test(name)) throw new VmError(`vm: script name ${JSON.stringify(name)} must be a plain .ps1 file name in the inbox (letters, digits, '.', '_', '-')`, EXIT.usage)
  return [`& (Join-Path $PSScriptRoot '..\\..\\${SHARE_INBOX_DIR}\\${name}')`, ...args.map(scriptArgument)].join(' ')
}

const bodyText = (body: CommandBody): string => (body.kind === 'text' ? body.text : inboxScriptCall(body.name, body.args))

export const commandScript = (body: CommandBody, cwd: ScriptCwd): Uint8Array => {
  const prelude = scriptPrelude(cwd)
  const slot = encode(bodyText(body))
  const script = new Uint8Array(prelude.length + slot.length + SCRIPT_POSTLUDE.length)
  script.set(prelude, 0)
  script.set(slot, prelude.length)
  script.set(SCRIPT_POSTLUDE, prelude.length + slot.length)
  return script
}

// prlctl exec here starts a fixed guest tool that returns at once: the slowest measured start was 1062 ms.
// Calls in the first 7 s after resume failed fast, not slowly, so 30 s only ends a guest that never answers.
export const PRLCTL_EXEC_TIMEOUT_MS = 30_000
// Task 1 measured the largest host visibility delay of a guest share write at 70.1 ms (a heartbeat).
export const VISIBILITY_DELAY_MS = 71
const START_LATENCY_MS = 1062
export const START_DEADLINE_MS = Math.max(5000, 3 * START_LATENCY_MS)
// Two vm-launcher calls, each to the prlctl exec bound and the start deadline.
export const LAUNCH_MS = 2 * (PRLCTL_EXEC_TIMEOUT_MS + START_DEADLINE_MS)
export const HEARTBEAT_MS = 2000
export const SWEEP_HEARTBEAT_AGE_MS = 5 * HEARTBEAT_MS + VISIBILITY_DELAY_MS

export type ExitRecord = {guestCode: number; stdoutBytes: number; stderrBytes: number; truncated?: true}

export const exitRecordFrom = (exit: {guestCode: number; truncated: boolean}, sizes: {stdoutBytes: number; stderrBytes: number}): ExitRecord => ({
  guestCode: exit.guestCode,
  stdoutBytes: sizes.stdoutBytes,
  stderrBytes: sizes.stderrBytes,
  ...(exit.truncated ? {truncated: true} : {})
})

export const renderExitRecord = (record: ExitRecord): string =>
  `${JSON.stringify({code: record.guestCode, stdoutBytes: record.stdoutBytes, stderrBytes: record.stderrBytes, ...(record.truncated === true ? {truncated: true} : {})})}\n`

const INT32_MIN = -(2 ** 31)
const UINT32_MAX = 2 ** 32 - 1
const byteCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const exitLineSchema = z.object({code: z.number().int().min(INT32_MIN).max(UINT32_MAX), stdoutBytes: byteCount, stderrBytes: byteCount, truncated: z.literal(true).optional()})

type ParsedExit = {ok: true; record: ExitRecord} | {ok: false; reason: string}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const parseExitLine = (text: string): ParsedExit => {
  const parsed = exitLineSchema.safeParse(parseJson(text.trim()))
  if (!parsed.success) return {ok: false, reason: `exit file ${JSON.stringify(text.slice(0, 200))} is not an exit record: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'record'} ${issue.message}`).join(', ')}`}
  const {code, stdoutBytes, stderrBytes, truncated} = parsed.data
  return {ok: true, record: {guestCode: code, stdoutBytes, stderrBytes, ...(truncated === true ? {truncated} : {})}}
}

export type RunState = {kind: 'not-started'} | {kind: 'running'} | {kind: 'exited'; record: ExitRecord} | {kind: 'corrupt'; reason: string}

export const runState = (files: {status: string | undefined; exit: string | undefined}): RunState => {
  if (files.exit !== undefined) {
    const parsed = parseExitLine(files.exit)
    return parsed.ok ? {kind: 'exited', record: parsed.record} : {kind: 'corrupt', reason: parsed.reason}
  }
  return files.status === undefined ? {kind: 'not-started'} : {kind: 'running'}
}

export type ExitMapping = {code: number; note: string | undefined}

const MAX_PASS_THROUGH_CODE = 124

const hex32 = (code: number): string => (code >>> 0).toString(16).toUpperCase()

export const mapGuestExit = (guestCode: number): ExitMapping => {
  if (Number.isInteger(guestCode) && guestCode >= 0 && guestCode <= MAX_PASS_THROUGH_CODE) return {code: guestCode, note: undefined}
  const hex = Number.isInteger(guestCode) ? ` (0x${hex32(guestCode)})` : ''
  return {code: GUEST_CODE_OUT_OF_RANGE, note: `vm: guest exit code ${guestCode}${hex}`}
}

export const LOST_RUN_EXIT = EXIT.unavailable
const MAX_LAUNCH_ATTEMPTS = 2

export type NextStep = {kind: 'wait'} | {kind: 'retry'} | {kind: 'done'; mapping: ExitMapping} | {kind: 'lost'; reason: string}

type StepInput = {state: RunState; launcherReturned: boolean; attempts: number; startDeadlinePassed: boolean; guestRebooted: boolean}

const notStartedStep = (input: StepInput): NextStep => {
  if (!input.launcherReturned || !input.startDeadlinePassed) return {kind: 'wait'}
  if (input.attempts < MAX_LAUNCH_ATTEMPTS) return {kind: 'retry'}
  return {kind: 'lost', reason: `the guest did not start the command after ${input.attempts} launcher calls`}
}

export const nextStep = (input: StepInput): NextStep => {
  switch (input.state.kind) {
    case 'exited':
      return {kind: 'done', mapping: mapGuestExit(input.state.record.guestCode)}
    case 'corrupt':
      return {kind: 'lost', reason: input.state.reason}
    case 'running':
      return input.guestRebooted ? {kind: 'lost', reason: 'the guest restarted after the command started, and the command wrote no exit file'} : {kind: 'wait'}
    case 'not-started':
      return notStartedStep(input)
  }
}

// The owning exec keeps reading stdout and stderr to the exit record's byte counts after the exit file appears.
// 15 minutes covers a loaded host and a slow reader on the host pipe, and stays far below the hours a leftover run costs.
export const SWEEP_EXITED_AGE_MS = 15 * 60 * 1000
// The host writes cmd.ps1 before the launcher call, so a run folder can wait out a whole prlctl exec call before status appears.
const SWEEP_NOT_STARTED_AGE_MS = PRLCTL_EXEC_TIMEOUT_MS + START_DEADLINE_MS + SWEEP_HEARTBEAT_AGE_MS

export type SweepCandidate = {kind: 'exited'; exitAgeMs: number} | {kind: 'running'; heartbeatAgeMs: number} | {kind: 'not-started'; folderAgeMs: number}

export const sweepable = (run: SweepCandidate): boolean => {
  switch (run.kind) {
    case 'exited':
      return run.exitAgeMs > SWEEP_EXITED_AGE_MS
    case 'running':
      return run.heartbeatAgeMs > SWEEP_HEARTBEAT_AGE_MS
    case 'not-started':
      return run.folderAgeMs > SWEEP_NOT_STARTED_AGE_MS
  }
}

export type LauncherMode = 'standard' | 'elevated' | 'stop'
export type LauncherArgv = {ok: true; shareRoot: string; runId: RunId; mode: LauncherMode} | {ok: false; reason: string}

const LAUNCHER_MODES: readonly LauncherMode[] = ['standard', 'elevated', 'stop']
const UNC_ROOT_PATTERN = /^\\\\[^\\]+\\[^\\]+(\\[^\\]+)*$/

const launcherMode = (text: string): LauncherMode | undefined => LAUNCHER_MODES.find(mode => mode === text)

export const parseLauncherArgv = (argv: readonly string[]): LauncherArgv => {
  const [shareRoot, idText, modeText, ...extra] = argv
  if (shareRoot === undefined || idText === undefined || modeText === undefined || extra.length > 0) return {ok: false, reason: 'usage: vm-launcher <share-unc-root> <run-id> standard|elevated|stop'}
  if (!UNC_ROOT_PATTERN.test(shareRoot)) return {ok: false, reason: `share root ${JSON.stringify(shareRoot)} is not a UNC path`}
  const runId = parseRunId(idText)
  if (runId === undefined) return {ok: false, reason: `run id ${JSON.stringify(idText)} is not vm- plus 32 hex characters`}
  const mode = launcherMode(modeText)
  if (mode === undefined) return {ok: false, reason: `mode ${JSON.stringify(modeText)} is not standard, elevated, or stop`}
  return {ok: true, shareRoot, runId, mode}
}

export type LauncherExitSources = {processCode: number | undefined; codeFile: string | undefined; spawnCode: number}

const CODE_FILE_PATTERN = /^-?\d{1,10}$/
const guestCodeSchema = z.number().int().min(INT32_MIN).max(UINT32_MAX)

const parseCodeFile = (text: string | undefined): number | undefined => {
  const trimmed = text?.trim() ?? ''
  if (!CODE_FILE_PATTERN.test(trimmed)) return undefined
  const parsed = guestCodeSchema.safeParse(Number(trimmed))
  return parsed.success ? parsed.data : undefined
}

// Bun keeps only the low 8 bits of a Windows exit code, so the spawn code is the last fallback and is marked truncated.
export const launcherExitCode = (sources: LauncherExitSources): {guestCode: number; truncated: boolean} => {
  if (sources.processCode !== undefined) return {guestCode: sources.processCode, truncated: false}
  const fromFile = parseCodeFile(sources.codeFile)
  if (fromFile !== undefined) return {guestCode: fromFile, truncated: false}
  return {guestCode: sources.spawnCode, truncated: true}
}

// Expects the output of `schtasks /Query /FO CSV /NH`, whose first field is the task path, such as "\vm-<hex>".
export const parseTaskRunIds = (csv: string): RunId[] =>
  csv.split(/\r?\n/).flatMap(line => {
    const name = /^"\\([^"\\]+)"/.exec(line.trim())?.[1]
    const runId = name === undefined ? undefined : parseRunId(name)
    return runId === undefined ? [] : [runId]
  })

// A task stays registered after its run ends, so each elevated start deletes the tasks whose run has an exit file or is gone.
export const taskFinished = (run: {exitExists: boolean; dirExists: boolean}): boolean => run.exitExists || !run.dirExists

// The launcher never creates the run folder, so a call that arrives after the host removed it registers nothing.
export const elevatedMayRegister = (run: {dirExists: boolean; statusExists: boolean}): boolean => run.dirExists && !run.statusExists

export type HeartbeatWriteFailure = {errorCode: string | undefined; runFolderExists: boolean}

// Only a removed run folder means the host gave up on the run. A share hiccup must not end a live command.
export const heartbeatAfterFailure = (failure: HeartbeatWriteFailure): 'exit' | 'retry' => (failure.errorCode === 'ENOENT' && !failure.runFolderExists ? 'exit' : 'retry')

export type HeartbeatWatch = {statusMs: number; seenSince: number; lastPollAt: number}

// A poll gap longer than one heartbeat means vm itself was not watching (a Mac sleep, a blocked process), so it proves nothing.
const MAX_POLL_GAP_MS = HEARTBEAT_MS

export const watchHeartbeat = (previous: HeartbeatWatch | undefined, statusMs: number | undefined, now: number): HeartbeatWatch | undefined => {
  if (statusMs === undefined) return undefined
  const unchangedAndWatched = previous !== undefined && previous.statusMs === statusMs && now - previous.lastPollAt <= MAX_POLL_GAP_MS
  return unchangedAndWatched ? {...previous, lastPollAt: now} : {statusMs, seenSince: now, lastPollAt: now}
}

export const heartbeatStale = (watch: HeartbeatWatch | undefined, now: number): boolean => watch !== undefined && now - watch.seenSince > SWEEP_HEARTBEAT_AGE_MS

export type LauncherRecord = {pid: number; creationTime: string}

const launcherRecordSchema = z.object({pid: z.number().int().positive().max(UINT32_MAX), creationTime: z.string().regex(/^\d{1,20}$/)})

export const renderLauncherRecord = (record: LauncherRecord): string => `${JSON.stringify({pid: record.pid, creationTime: record.creationTime})}\n`

export const parseLauncherRecord = (text: string | undefined): LauncherRecord | undefined => {
  const parsed = launcherRecordSchema.safeParse(parseJson((text ?? '').trim()))
  return parsed.success ? parsed.data : undefined
}

export type StopDecision = {kind: 'terminate'; pid: number} | {kind: 'nothing'; reason: string}

// The creation time guards against PID reuse: a PID alone can name another process after the launcher exits.
export const stopDecision = (record: LauncherRecord | undefined, running: {creationTime: string} | undefined): StopDecision => {
  if (record === undefined) return {kind: 'nothing', reason: 'the run has no launcher record'}
  if (running === undefined) return {kind: 'nothing', reason: `process ${record.pid} is gone`}
  if (running.creationTime !== record.creationTime) return {kind: 'nothing', reason: `process ${record.pid} is a different process than the launcher`}
  return {kind: 'terminate', pid: record.pid}
}

export type StaleLook = {runId: RunId; statusMs: number | undefined}

// Right after a Mac wake a live heartbeat looks hours old, and Task 8 measured guest exec calls failing for 7 s after a resume,
// so the second look waits 10 s: that stall plus one heartbeat, with a margin.
export const SWEEP_CONFIRM_GAP_MS = Math.max(2 * HEARTBEAT_MS, 10_000)

export const confirmedStaleRuns = (first: {at: number; runs: readonly StaleLook[]}, second: {at: number; runs: readonly StaleLook[]; vmRunning: boolean}): RunId[] => {
  if (!second.vmRunning || second.at - first.at < SWEEP_CONFIRM_GAP_MS) return []
  const later = new Map(second.runs.map(look => [look.runId, look.statusMs]))
  return first.runs.filter(look => look.statusMs !== undefined && later.get(look.runId) === look.statusMs).map(look => look.runId)
}

const DETACH_ID_PATTERN = /^[A-Za-z0-9-]+$/

// vm-launcher puts each run in a kill-on-close job object, so a process the command starts dies with the exec. A scheduled
// task starts outside that job, in the signed-in desktop session, and the task removes itself when its command ends.
export function detachedCommandText(body: CommandBody, runId: string): string {
  if (!DETACH_ID_PATTERN.test(runId)) throw new VmError(`vm: detached run id ${JSON.stringify(runId)} must be letters, digits, and '-'`, EXIT.software)
  const task = `vm-detached-${runId}`
  const inGuestDir = (file: string) => `(Join-Path $env:LOCALAPPDATA ${psLiteral(`vm\\detached\\${file}`)})`
  const scriptCopy = body.kind === 'script' ? `${runId}-${body.name}` : undefined
  const command = body.kind === 'text' ? body.text : [`& ${inGuestDir(`${runId}-${body.name}`)}`, ...body.args.map(scriptArgument)].join(' ')
  // The log goes to the share, a host folder, so the host can read it while the app runs and vm down can keep it.
  const taskFile = `param($VmLog) & { try { ${command} } finally { Unregister-ScheduledTask -TaskName ${psLiteral(task)} -Confirm:$false -ErrorAction SilentlyContinue } } *>&1 | Out-File -LiteralPath $VmLog -Encoding utf8`
  return [
    `$vmDir = Join-Path $env:LOCALAPPDATA 'vm\\detached'`,
    'New-Item -ItemType Directory -Force -Path $vmDir | Out-Null',
    `$vmLogDir = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\\..\\${SHARE_DETACHED_DIR}'))`,
    'New-Item -ItemType Directory -Force -Path $vmLogDir | Out-Null',
    `$vmLog = Join-Path $vmLogDir ${psLiteral(`${runId}.log`)}`,
    ...(scriptCopy === undefined ? [] : [`Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\\..\\${SHARE_INBOX_DIR}\\${body.kind === 'script' ? body.name : ''}') -Destination (Join-Path $vmDir ${psLiteral(scriptCopy)})`]),
    `Set-Content -LiteralPath (Join-Path $vmDir ${psLiteral(`${runId}.ps1`)}) -Encoding utf8 -Value ${psLiteral(taskFile)}`,
    `$vmAction = New-ScheduledTaskAction -Execute ${psLiteral(GUEST_PWSH_PATH)} -Argument ('-NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $vmDir ${psLiteral(`${runId}.ps1`)}) + '" -VmLog "' + $vmLog + '"') -WorkingDirectory (Get-Location).Path`,
    '$vmPrincipal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited',
    `Register-ScheduledTask -TaskName ${psLiteral(task)} -Action $vmAction -Principal $vmPrincipal -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psLiteral(task)}`,
    `Write-Output ('detached: ' + $vmLog)`
  ].join('; ')
}
