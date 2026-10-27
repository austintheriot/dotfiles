import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {StepInputs} from '../../image/steps'
import {GUEST_FFMPEG_PATH} from './capture-core'
import {DESKTOP_WRITABLE_DIRS, NODE_EXE, PLAYWRIGHT_MCP_CLI} from './chrome-policy'
import {PLAYWRIGHT_MCP_VERSION, type Pin, type ProvisionPins, type UnverifiedPin} from './constants'
import {LAUNCHER_PATH} from './exec'
import type {BuiltWinTool, WinToolName} from './guest-tools'
import type {IPrlctl, PrlChange, PrlSharing} from './prlctl'
import {XFER_SHARE_NAME, type Share} from './share'
import {GUEST_TOOLS_DIR, psLiteral} from './exec-core'
import {runChecked, type IStepGuest} from './step-guest'

export const PWSH_EXIT_FILE = 'pwsh-exit'
const PROVISION_DIR = 'provision'
const BOOTSTRAP_FILE = 'bootstrap.ps1'
export const PWSH_INSTALL_FILE = 'install-pwsh.ps1'
const PLAYWRIGHT_PREFIX = 'C:\\ProgramData\\vm\\playwright-mcp'
const NPM_CMD = 'C:\\Program Files\\nodejs\\npm.cmd'
// msiexec 3010 is success with a restart pending. The suspend and the next cold start of a clone give Windows that restart.
const MSI_SUCCESS_CODES = '0, 3010'
// Not measured: a pwsh MSI install on the base. The bound only ends an install that never finishes.
const PWSH_INSTALL_DEADLINE_MS = 15 * 60_000
const PWSH_POLL_MS = 2000
const INSTALL_TIMEOUT_MS = 30 * 60_000
const WORKTREE_TIMEOUT_MS = 60_000

export type ProvisionHost = {
  buildTools(outDir: string): Promise<Readonly<Record<WinToolName, BuiltWinTool>>>
  // Changes when the guest tool sources change, so a base built from older tools is due for provision.
  toolsStamp(): string
  // Writes the download to path and returns its SHA-256 in lowercase hex.
  download(url: string, path: string): Promise<string>
}

export type ProvisionDeps = {
  prlctl: IPrlctl
  host: ProvisionHost
  clock: () => number
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  pins: ProvisionPins
}

export const provisionInputs = (pins: ProvisionPins, toolsStamp: string): StepInputs => ({
  pwsh: pins.pwsh.version,
  git: pins.git.version,
  node: pins.node.version,
  chrome: pins.chrome.version,
  ffmpeg: pins.ffmpeg.version,
  playwrightMcp: PLAYWRIGHT_MCP_VERSION,
  guestTools: toolsStamp
})

// The launcher and every guest run reach the host through this one share, so provision adds it before the first boot of the step.
export const provisionChanges = (sharing: PrlSharing, xferRoot: string): PrlChange[] =>
  sharing.hostShares.some(share => share.name === XFER_SHARE_NAME) ? [] : [{kind: 'share-add', name: XFER_SHARE_NAME, path: xferRoot}]

async function fetchPin(deps: ProvisionDeps, pin: Pin | UnverifiedPin, dir: string): Promise<void> {
  const sum = await deps.host.download(pin.url, join(dir, pin.file))
  if (pin.sha256 === undefined) {
    deps.log(`${pin.url} has SHA-256 ${sum}, which vm cannot check: ${pin.gap}`)
    return
  }
  if (sum !== pin.sha256) throw new VmError(`the download ${pin.url} has SHA-256 ${sum}, not the pinned ${pin.sha256}, so vm installs nothing`, EXIT.dataErr)
}

// The elevated launcher runs from this folder, so Users may read and run here but not write: a warm install runs npm
// lifecycle scripts with the standard token. The desktop user writes only in DESKTOP_WRITABLE_DIRS.
const lockDownToolsDir = (): string[] => [
  `icacls ${psLiteral(GUEST_TOOLS_DIR)} /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' 'Users:(OI)(CI)RX' | Out-Null`,
  `if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('vm: icacls could not limit ${GUEST_TOOLS_DIR}'); exit ${EXIT.unavailable} }`,
  '$vmUser = (Get-CimInstance Win32_ComputerSystem).UserName',
  `if (-not $vmUser) { [Console]::Error.WriteLine('vm: no desktop user is signed in to own the Chrome folders'); exit ${EXIT.unavailable} }`,
  `foreach ($vmFolder in @(${DESKTOP_WRITABLE_DIRS.map(psLiteral).join(', ')})) {`,
  '  New-Item -ItemType Directory -Force -Path $vmFolder | Out-Null',
  "  icacls $vmFolder /grant:r ($vmUser + ':(OI)(CI)M') | Out-Null",
  `  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('vm: icacls could not give the desktop user ' + $vmFolder); exit ${EXIT.unavailable} }`,
  '}'
]

// Runs in Windows PowerShell 5.1 as SYSTEM through prlctl exec, the one path into a guest without pwsh 7 and the launcher.
// prlctl exec is bounded to 30 s, so the pwsh MSI install runs detached from its own script file and writes its exit code
// to the share for the host to poll. Every path in both scripts is a single-quoted literal, so nothing expands early.
export const bootstrapScript = (unc: string, pwsh: Pin): string => {
  const dir = `${unc}\\${PROVISION_DIR}`
  return [
    "$ErrorActionPreference = 'Stop'",
    `New-Item -ItemType Directory -Force -Path ${psLiteral(GUEST_TOOLS_DIR)} | Out-Null`,
    ...lockDownToolsDir(),
    `Get-ChildItem -LiteralPath ${psLiteral(dir)} -Filter 'vm-*.exe' | Copy-Item -Destination ${psLiteral(GUEST_TOOLS_DIR)} -Force`,
    `if (-not (Test-Path -LiteralPath ${psLiteral(LAUNCHER_PATH)})) { [Console]::Error.WriteLine('vm: the launcher did not reach ${GUEST_TOOLS_DIR}'); exit ${EXIT.unavailable} }`,
    `if (-not (Test-Path -LiteralPath ${psLiteral(`${dir}\\${pwsh.file}`)})) { [Console]::Error.WriteLine('vm: the PowerShell 7 package is not in the share'); exit ${EXIT.unavailable} }`,
    `Start-Process -FilePath powershell.exe -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ${psLiteral(`${dir}\\${PWSH_INSTALL_FILE}`)}) -WindowStyle Hidden`
  ].join('\n')
}

export const pwshInstallScript = (unc: string, pwsh: Pin): string => {
  const dir = `${unc}\\${PROVISION_DIR}`
  return [
    `$vmProcess = Start-Process -FilePath msiexec.exe -ArgumentList @('/i', ${psLiteral(`${dir}\\${pwsh.file}`)}, '/qn', '/norestart') -Wait -PassThru`,
    `Set-Content -LiteralPath ${psLiteral(`${dir}\\${PWSH_EXIT_FILE}`)} -Value $vmProcess.ExitCode`
  ].join('\n')
}

async function waitForPwsh(deps: ProvisionDeps, exitFile: string): Promise<void> {
  const deadline = deps.clock() + PWSH_INSTALL_DEADLINE_MS
  while (!existsSync(exitFile)) {
    if (deps.clock() >= deadline) throw new VmError(`the PowerShell 7 install wrote no exit code within ${PWSH_INSTALL_DEADLINE_MS / 60_000} minutes`, EXIT.unavailable)
    await deps.sleep(PWSH_POLL_MS)
  }
  const code = readFileSync(exitFile, 'utf8').trim()
  if (!MSI_SUCCESS_CODES.split(', ').includes(code)) throw new VmError(`the PowerShell 7 install failed in the base (msiexec exit ${code || 'missing'})`, EXIT.unavailable)
}

function bootstrap(deps: ProvisionDeps, uuid: string, share: Share): void {
  const script = `${share.guestUnc}\\${PROVISION_DIR}\\${BOOTSTRAP_FILE}`
  const result = deps.prlctl.execSync(uuid, 'system', ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script])
  if (result.hostCode !== 0) throw new VmError(`the provision bootstrap failed in the base (exit ${result.hostCode}): ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
}

const startChecked = (label: string, file: string, args: readonly string[]): string =>
  [
    `$vmProcess = Start-Process -FilePath ${psLiteral(file)} -ArgumentList @(${args.map(psLiteral).join(', ')}) -Wait -PassThru`,
    `if (@(${MSI_SUCCESS_CODES}) -notcontains $vmProcess.ExitCode) { [Console]::Error.WriteLine("vm: the ${label} install exited $($vmProcess.ExitCode)"); exit ${EXIT.unavailable} }`
  ].join('\n')

const msiInstall = (label: string, path: string): string => startChecked(label, 'msiexec.exe', ['/i', path, '/qn', '/norestart'])

// The BtbN zip holds one top folder with bin\ffmpeg.exe. vm records with ddagrab or gdigrab and encodes with libx264.
const ffmpegInstall = (zip: string): string =>
  [
    "$vmFfmpegDir = Join-Path $env:TEMP 'vm-ffmpeg'",
    'Remove-Item -LiteralPath $vmFfmpegDir -Recurse -Force -ErrorAction SilentlyContinue',
    `Expand-Archive -LiteralPath ${psLiteral(zip)} -DestinationPath $vmFfmpegDir -Force`,
    "$vmFfmpeg = Get-ChildItem -LiteralPath $vmFfmpegDir -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1",
    `if ($null -eq $vmFfmpeg) { [Console]::Error.WriteLine('vm: the ffmpeg zip has no ffmpeg.exe'); exit ${EXIT.unavailable} }`,
    `Copy-Item -LiteralPath $vmFfmpeg.FullName -Destination ${psLiteral(GUEST_FFMPEG_PATH)} -Force`,
    'Remove-Item -LiteralPath $vmFfmpegDir -Recurse -Force',
    `$vmFeatures = @('-filters', '-devices', '-encoders') | ForEach-Object { & ${psLiteral(GUEST_FFMPEG_PATH)} -hide_banner $_ 2>&1 | Out-String }`,
    '$vmProbeExit = $LASTEXITCODE',
    "$vmProbeHead = ($vmFeatures -join '').Trim()",
    'if ($vmProbeHead.Length -gt 400) { $vmProbeHead = $vmProbeHead.Substring(0, 400) }',
    `foreach ($vmFeature in @('ddagrab', 'gdigrab', 'libx264')) { if (($vmFeatures -join '') -notmatch $vmFeature) { [Console]::Error.WriteLine("vm: the pinned ffmpeg has no $vmFeature. ffmpeg exited $vmProbeExit and printed: $vmProbeHead"); exit ${EXIT.unavailable} } }`
  ].join('\n')

const playwrightInstall = (): string =>
  [
    `& ${psLiteral(NPM_CMD)} install --prefix ${psLiteral(PLAYWRIGHT_PREFIX)} --no-fund --no-audit ${psLiteral(`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`)}`,
    `if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("vm: npm install of @playwright/mcp exited $LASTEXITCODE"); exit ${EXIT.unavailable} }`,
    `foreach ($vmPath in @(${psLiteral(NODE_EXE)}, ${psLiteral(PLAYWRIGHT_MCP_CLI)})) { if (-not (Test-Path -LiteralPath $vmPath)) { [Console]::Error.WriteLine("vm: $vmPath is missing after the install"); exit ${EXIT.unavailable} } }`
  ].join('\n')

export const installScript = (unc: string, pins: ProvisionPins): string => {
  const file = (pin: {file: string}) => `${unc}\\${PROVISION_DIR}\\${pin.file}`
  return [
    "$ErrorActionPreference = 'Stop'",
    startChecked('Git', file(pins.git), ['/VERYSILENT', '/NORESTART', '/NOCANCEL', '/SP-', '/SUPPRESSMSGBOXES']),
    msiInstall('Node.js', file(pins.node)),
    msiInstall('Chrome', file(pins.chrome)),
    ffmpegInstall(file(pins.ffmpeg)),
    playwrightInstall(),
    "Set-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name 'LongPathsEnabled' -Value 1 -Type DWord"
  ].join('\n')
}

// The checkout prelude enters this folder and exits 66 when it is missing, so it must exist, and empty, in every clone.
export const WORKTREE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$vmWorktree = Join-Path $env:USERPROFILE 'wt'",
  'if (Test-Path -LiteralPath $vmWorktree) { Remove-Item -LiteralPath $vmWorktree -Recurse -Force }',
  'New-Item -ItemType Directory -Path $vmWorktree | Out-Null'
].join('\n')

export async function provisionStep(deps: ProvisionDeps, uuid: string, share: Share, guest: IStepGuest): Promise<StepInputs> {
  const dir = join(share.hostDir, PROVISION_DIR)
  try {
    mkdirSync(dir, {recursive: true})
    await deps.host.buildTools(dir)
    for (const pin of [deps.pins.pwsh, deps.pins.git, deps.pins.node, deps.pins.chrome, deps.pins.ffmpeg]) await fetchPin(deps, pin, dir)
    writeFileSync(join(dir, PWSH_INSTALL_FILE), pwshInstallScript(share.guestUnc, deps.pins.pwsh))
    writeFileSync(join(dir, BOOTSTRAP_FILE), bootstrapScript(share.guestUnc, deps.pins.pwsh))
    bootstrap(deps, uuid, share)
    await waitForPwsh(deps, join(dir, PWSH_EXIT_FILE))
    runChecked(guest, {body: installScript(share.guestUnc, deps.pins), token: 'elevated', cwd: 'home', timeoutMs: INSTALL_TIMEOUT_MS}, 'installing the pinned tools')
    runChecked(guest, {body: WORKTREE_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: WORKTREE_TIMEOUT_MS}, 'creating the empty guest worktree')
    return provisionInputs(deps.pins, deps.host.toolsStamp())
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
