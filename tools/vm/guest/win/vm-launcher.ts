import {dlopen, FFIType, ptr} from 'bun:ffi'
import {closeSync, existsSync, fstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../src/config'
import {errorCode, errorText} from '../../src/errors'
import {
  HEARTBEAT_MS,
  elevatedMayRegister,
  exitRecordFrom,
  heartbeatAfterFailure,
  launcherExitCode,
  parseLauncherArgv,
  parseLauncherRecord,
  parseTaskRunIds,
  renderExitRecord,
  renderLauncherRecord,
  runFiles,
  stopDecision,
  taskFinished,
  type ExitRecord,
  type LauncherRecord,
  type RunFiles,
  type RunId
} from '../../src/platform/win/exec-core'

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const PWSH_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-File']

const GENERIC_WRITE = 0x40000000
const FILE_SHARE_READ_WRITE_DELETE = 0x7
const CREATE_NEW = 1
const FILE_ATTRIBUTE_NORMAL = 0x80
const INVALID_HANDLE = 0xffffffffffffffffn
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
const EXTENDED_LIMIT_INFORMATION_BYTES = 144
const LIMIT_FLAGS_OFFSET = 16
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
const PROCESS_TERMINATE = 0x0001
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const FILETIME_COUNT = 4
const STOPPED_EXIT_CODE = 0x40010004

const loadKernel32 = () =>
  dlopen('kernel32.dll', {
    CreateFileW: {args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u64},
    CloseHandle: {args: [FFIType.u64], returns: FFIType.i32},
    CreateJobObjectW: {args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64},
    SetInformationJobObject: {args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32},
    AssignProcessToJobObject: {args: [FFIType.u64, FFIType.u64], returns: FFIType.i32},
    TerminateProcess: {args: [FFIType.u64, FFIType.u32], returns: FFIType.i32},
    GetProcessTimes: {args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32},
    GetCurrentProcess: {args: [], returns: FFIType.u64},
    OpenProcess: {args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64},
    GetExitCodeProcess: {args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32},
    GetLastError: {args: [], returns: FFIType.u32}
  }).symbols

type Kernel = ReturnType<typeof loadKernel32>

const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le')

// CREATE_NEW fails when status exists, so a second launcher for one run id runs nothing.
function createStatus(kernel: Kernel, path: string): boolean {
  const handle = kernel.CreateFileW(ptr(wide(path)), GENERIC_WRITE, FILE_SHARE_READ_WRITE_DELETE, null, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, null)
  if (handle === INVALID_HANDLE) return false
  kernel.CloseHandle(handle)
  return true
}

// The launcher joins the job before it starts pwsh, so every descendant is in the job, and the job ends when the launcher dies.
// The job has no name: a name in the Global namespace needs SeCreateGlobalPrivilege, which a standard desktop user lacks.
function joinKillOnCloseJob(kernel: Kernel): void {
  const job = kernel.CreateJobObjectW(null, null)
  if (job === 0n) throw new Error(`CreateJobObjectW failed with error ${kernel.GetLastError()}`)
  const limits = Buffer.alloc(EXTENDED_LIMIT_INFORMATION_BYTES)
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, LIMIT_FLAGS_OFFSET)
  if (kernel.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ptr(limits), EXTENDED_LIMIT_INFORMATION_BYTES) === 0) throw new Error(`SetInformationJobObject failed with error ${kernel.GetLastError()}`)
  if (kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()) === 0) throw new Error(`AssignProcessToJobObject failed with error ${kernel.GetLastError()}`)
}

function processCodeReader(kernel: Kernel, pid: number): () => number | undefined {
  const handle = kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  return () => {
    if (handle === 0n) return undefined
    const code = new Uint32Array(1)
    const read = kernel.GetExitCodeProcess(handle, ptr(code)) !== 0
    kernel.CloseHandle(handle)
    return read ? code[0] : undefined
  }
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, path)
}

const writeExit = (files: RunFiles, record: ExitRecord): void => writeAtomic(files.exit, renderExitRecord(record))

// The FILETIME creation time, as a decimal string, so a stop can tell this process from a later one with the same PID.
function creationTimeOf(kernel: Kernel, handle: bigint): string | undefined {
  const times = new BigUint64Array(FILETIME_COUNT)
  const read = kernel.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24)) !== 0
  return read ? `${times[0] ?? 0n}` : undefined
}

function writeLauncherRecord(kernel: Kernel, files: RunFiles): void {
  const creationTime = creationTimeOf(kernel, kernel.GetCurrentProcess())
  if (creationTime === undefined) throw new Error(`GetProcessTimes failed with error ${kernel.GetLastError()}`)
  const record: LauncherRecord = {pid: process.pid, creationTime}
  writeAtomic(files.launcher, renderLauncherRecord(record))
}

// The heartbeat is a write, not a utimes call, because the host stamps its own clock on a guest write.
// When the host removed the run folder, the launcher exits, and the job ends the command.
function startHeartbeat(files: RunFiles): Timer {
  const beat = {count: 0}
  return setInterval(() => {
    beat.count += 1
    try {
      writeFileSync(files.status, `started ${beat.count}\n`)
    } catch (error) {
      if (heartbeatAfterFailure({errorCode: errorCode(error), runFolderExists: existsSync(files.dir)}) === 'exit') process.exit(EXIT.unavailable)
    }
  }, HEARTBEAT_MS)
}

async function runPwsh(kernel: Kernel, files: RunFiles): Promise<ExitRecord> {
  const stdin = existsSync(files.stdin) ? openSync(files.stdin, 'r') : 'ignore'
  const stdout = openSync(files.stdout, 'w')
  const stderr = openSync(files.stderr, 'w')
  try {
    const child = Bun.spawn([PWSH, ...PWSH_ARGS, files.script], {stdin, stdout, stderr, windowsHide: true})
    const processCode = processCodeReader(kernel, child.pid)
    const spawnCode = await child.exited
    const codeFile = existsSync(files.code) ? readFileSync(files.code, 'utf8') : undefined
    const exit = launcherExitCode({processCode: processCode(), codeFile, spawnCode})
    return exitRecordFrom(exit, {stdoutBytes: fstatSync(stdout).size, stderrBytes: fstatSync(stderr).size})
  } finally {
    for (const fd of [stdin, stdout, stderr]) if (typeof fd === 'number') closeSync(fd)
  }
}

const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0)

async function runStandard(shareRoot: string, runId: RunId): Promise<number> {
  const files = runFiles(shareRoot, runId)
  const kernel = loadKernel32()
  if (!createStatus(kernel, files.status)) return 0
  writeFileSync(files.status, 'started 0\n')
  const heartbeat = startHeartbeat(files)
  try {
    writeLauncherRecord(kernel, files)
    joinKillOnCloseJob(kernel)
    writeExit(files, await runPwsh(kernel, files))
  } catch (error) {
    writeFileSync(files.stderr, `vm-launcher: ${errorText(error)}\n`, {flag: 'a'})
    writeExit(files, {guestCode: EXIT.unavailable, stdoutBytes: sizeOf(files.stdout), stderrBytes: sizeOf(files.stderr)})
  } finally {
    clearInterval(heartbeat)
  }
  return 0
}

function schtasks(args: readonly string[]): string {
  const result = Bun.spawnSync(['schtasks', ...args], {stdout: 'pipe', stderr: 'pipe', windowsHide: true})
  if (result.exitCode !== 0) throw new Error(`schtasks ${args[0] ?? ''} exited ${result.exitCode}: ${result.stderr.toString().trim()}`)
  return result.stdout.toString()
}

// The desktop user owns explorer.exe. tasklist /V /FO CSV puts the user name in the seventh field.
function desktopUser(): string {
  const result = Bun.spawnSync(['tasklist', '/FI', 'IMAGENAME eq explorer.exe', '/V', '/FO', 'CSV', '/NH'], {stdout: 'pipe', windowsHide: true})
  const fields = result.stdout.toString().trim().split(/\r?\n/)[0]?.split('","') ?? []
  const user = fields[6]
  if (user === undefined || user === '' || user === 'N/A') throw new Error('no desktop user owns explorer.exe')
  return user
}

const xmlText = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const taskXml = (user: string, shareRoot: string, runId: RunId) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals>
    <Principal id="Author">
      <UserId>${xmlText(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlText(process.execPath)}</Command>
      <Arguments>${xmlText(`"${shareRoot}" ${runId} standard`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`

function deleteFinishedTasks(shareRoot: string): void {
  for (const runId of parseTaskRunIds(schtasks(['/Query', '/FO', 'CSV', '/NH']))) {
    const files = runFiles(shareRoot, runId)
    if (taskFinished({exitExists: existsSync(files.exit), dirExists: existsSync(files.dir)})) schtasks(['/Delete', '/TN', runId, '/F'])
  }
}

function runElevated(shareRoot: string, runId: RunId): number {
  const files = runFiles(shareRoot, runId)
  if (!elevatedMayRegister({dirExists: existsSync(files.dir), statusExists: existsSync(files.status)})) return 0
  deleteFinishedTasks(shareRoot)
  const xmlPath = join(process.env.SystemRoot ?? 'C:\\Windows', 'Temp', `${runId}.xml`)
  writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(desktopUser(), shareRoot, runId), 'utf16le')]))
  try {
    schtasks(['/Create', '/TN', runId, '/XML', xmlPath, '/F'])
    schtasks(['/Run', '/TN', runId])
  } finally {
    unlinkSync(xmlPath)
  }
  return 0
}

// Ending the launcher closes its kill-on-close job, which ends the whole pwsh tree.
function stopLauncher(kernel: Kernel, files: RunFiles): void {
  const record = parseLauncherRecord(existsSync(files.launcher) ? readFileSync(files.launcher, 'utf8') : undefined)
  const handle = record === undefined ? 0n : kernel.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, record.pid)
  try {
    const creationTime = handle === 0n ? undefined : creationTimeOf(kernel, handle)
    const decision = stopDecision(record, creationTime === undefined ? undefined : {creationTime})
    if (decision.kind === 'terminate') kernel.TerminateProcess(handle, STOPPED_EXIT_CODE)
  } finally {
    if (handle !== 0n) kernel.CloseHandle(handle)
  }
}

function stop(shareRoot: string, runId: RunId): number {
  stopLauncher(loadKernel32(), runFiles(shareRoot, runId))
  Bun.spawnSync(['schtasks', '/Delete', '/TN', runId, '/F'], {stdout: 'ignore', stderr: 'ignore', windowsHide: true})
  return 0
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseLauncherArgv(argv)
  if (!parsed.ok) return EXIT.usage
  switch (parsed.mode) {
    case 'standard':
      return runStandard(parsed.shareRoot, parsed.runId)
    case 'elevated':
      return runElevated(parsed.shareRoot, parsed.runId)
    case 'stop':
      return stop(parsed.shareRoot, parsed.runId)
  }
}

process.exit(await main(process.argv.slice(2)))
