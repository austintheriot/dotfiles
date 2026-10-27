import {closeSync, openSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {Audio} from '../../lease'
import type {GuestSetup} from '../../vm-types'
import {loopbackDeviceScript, micAccessScript, micChanges} from './audio'
import {CHROME_POLICY_KEY, chromePolicy, type PolicyEntry} from './chrome-policy'
import {GUEST_TOOLS_DIR} from './exec-core'
import type {RunOutput, Token} from './exec'
import {isolationDecision, TRANSFER_SHARE} from './isolation'
import type {IPrlctl} from './prlctl'
import {copyFd, type IShareFiles, type Share} from './share'
import {guestText} from './step-guest'

// A guest tool as the host built it. sha256 is of the patched .exe, so it matches Get-FileHash in the guest.
export type GuestTool = {name: string; path: string; sha256: string}

// Runs one PowerShell script with its arguments as JSON on stdin, from the user profile, so prepare never needs ~/wt.
export type PrepareRun = (script: string, args: unknown, token: Token, timeoutMs: number) => RunOutput

export type PrepareDeps = {
  prlctl: IPrlctl
  files: IShareFiles
  tools: () => readonly GuestTool[]
  transferId: () => string
  cleanUp: (path: string) => void
}

const READ_ARGS = "$ErrorActionPreference = 'Stop'\n$vmArgs = [Console]::In.ReadToEnd() | ConvertFrom-Json\n"
const TOOLS_SHARE_DIR = 'tools'
// Not measured: hashing and copying four tools of about 100 MB each on a real guest. The bounds only end a run that never finishes.
const HASH_TIMEOUT_MS = 120_000
const COPY_TIMEOUT_MS = 300_000
const SCRIPT_TIMEOUT_MS = 120_000

export const TOOL_HASHES_SCRIPT = `${READ_ARGS}$vmHashes = @{}
foreach ($vmName in $vmArgs.names) {
  $vmPath = Join-Path $vmArgs.dir ($vmName + '.exe')
  if (Test-Path -LiteralPath $vmPath) { $vmHashes[$vmName] = (Get-FileHash -LiteralPath $vmPath -Algorithm SHA256).Hash.ToLowerInvariant() }
}
[Console]::Out.Write(($vmHashes | ConvertTo-Json -Compress))`

// Windows will not overwrite a running .exe but will rename it, so the old file moves aside first. A later prepare deletes the
// moved files once nothing runs them. This run's own vm-launcher is one of them, and a failed delete leaves $? false, which
// the postlude turns into exit 1 (20b, 2026-10-27). So each delete is caught, and the script ends on a success.
export const COPY_TOOLS_SCRIPT = `${READ_ARGS}foreach ($vmTool in $vmArgs.tools) {
  $vmTarget = Join-Path $vmArgs.dir ($vmTool.name + '.exe')
  if (Test-Path -LiteralPath $vmTarget) { Move-Item -LiteralPath $vmTarget -Destination ($vmTarget + '.old-' + [guid]::NewGuid().ToString('N')) -Force }
  Copy-Item -LiteralPath $vmTool.source -Destination $vmTarget -Force
  $vmSum = (Get-FileHash -LiteralPath $vmTarget -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($vmSum -ne $vmTool.sha256) { [Console]::Error.WriteLine("vm: $vmTarget has SHA-256 $vmSum, not $($vmTool.sha256)"); exit ${EXIT.ioErr} }
}
foreach ($vmOld in Get-ChildItem -LiteralPath $vmArgs.dir -Filter 'vm-*.exe.old-*') { try { Remove-Item -LiteralPath $vmOld.FullName -Force -ErrorAction Stop } catch { } }
$vmCopied = $true`

// A list policy is a key of numbered values, so the key goes first and a shorter list leaves no old entry behind.
export const CHROME_POLICY_SCRIPT = `${READ_ARGS}foreach ($vmKey in $vmArgs.listKeys) { Remove-Item -LiteralPath ('Registry::' + $vmKey) -Recurse -Force -ErrorAction SilentlyContinue }
foreach ($vmEntry in $vmArgs.entries) {
  $vmPath = 'Registry::' + $vmEntry.key
  if (-not (Test-Path -LiteralPath $vmPath)) { New-Item -Path $vmPath -Force | Out-Null }
  $vmType = if ($vmEntry.value -is [string]) { 'String' } else { 'DWord' }
  New-ItemProperty -LiteralPath $vmPath -Name $vmEntry.name -Value $vmEntry.value -PropertyType $vmType -Force | Out-Null
}`

const ToolHashes = z.record(z.string())

const failure = (action: string, vm: string, output: RunOutput): VmError =>
  new VmError(`${action} in ${vm} failed (guest exit ${output.code}): ${guestText(output.stderr) || 'no error text'}`, output.code === EXIT.noInput ? EXIT.noInput : EXIT.unavailable)

function runChecked(run: PrepareRun, vm: string, action: string, script: string, args: unknown, token: Token, timeoutMs: number = SCRIPT_TIMEOUT_MS): RunOutput {
  const output = run(script, args, token, timeoutMs)
  if (output.code !== 0) throw failure(action, vm, output)
  return output
}

function guestToolHashes(run: PrepareRun, vm: string, tools: readonly GuestTool[]): Record<string, string> {
  const output = runChecked(run, vm, 'reading the guest tool hashes', TOOL_HASHES_SCRIPT, {dir: GUEST_TOOLS_DIR, names: tools.map(tool => tool.name)}, 'standard', HASH_TIMEOUT_MS)
  const parsed = ToolHashes.safeParse(JSON.parse(new TextDecoder().decode(output.stdout) || '{}'))
  if (!parsed.success) throw new VmError(`the guest tool hashes in ${vm} are not a name to hash map: ${guestText(output.stdout)}`, EXIT.unavailable)
  return parsed.data
}

function copyIntoShare(files: IShareFiles, hostPath: string, sharePath: string): void {
  const source = openSync(hostPath, 'r')
  try {
    files.writeFrom(sharePath, fd => void copyFd(source, fd))
  } finally {
    closeSync(source)
  }
}

// A clone has the tools of the base it came from, so only a tool built after that base reaches the share.
function syncTools(deps: PrepareDeps, run: PrepareRun, vm: string, share: Share): void {
  const tools = deps.tools()
  const hashes = guestToolHashes(run, vm, tools)
  const stale = tools.filter(tool => hashes[tool.name] !== tool.sha256)
  if (stale.length === 0) return
  const id = deps.transferId()
  const hostDir = join(share.hostDir, TOOLS_SHARE_DIR, id)
  try {
    stale.forEach(tool => copyIntoShare(deps.files, tool.path, join(hostDir, `${tool.name}.exe`)))
    const sources = stale.map(tool => ({name: tool.name, sha256: tool.sha256, source: `${share.guestUnc}\\${TOOLS_SHARE_DIR}\\${id}\\${tool.name}.exe`}))
    runChecked(run, vm, `copying ${stale.map(tool => tool.name).join(', ')}`, COPY_TOOLS_SCRIPT, {dir: GUEST_TOOLS_DIR, tools: sources}, 'elevated', COPY_TIMEOUT_MS)
  } finally {
    deps.cleanUp(hostDir)
  }
}

// A device already in the wanted state gets no call, because prlctl can refuse to disconnect a disconnected device.
function applyMic(prlctl: IPrlctl, uuid: string, audio: Audio): void {
  const {devices} = prlctl.sharing(uuid)
  micChanges(audio)
    .filter(change => devices.find(device => device.kind === change.device)?.connected !== change.connected)
    .forEach(change => prlctl.set(uuid, change))
}

const listKeys = (entries: readonly PolicyEntry[]): string[] => [...new Set(entries.map(entry => entry.key).filter(key => key !== CHROME_POLICY_KEY))]

function writeChromePolicy(run: PrepareRun, vm: string, mediaOrigins: readonly string[]): void {
  const entries = chromePolicy(mediaOrigins)
  runChecked(run, vm, 'writing the Chrome policy', CHROME_POLICY_SCRIPT, {listKeys: listKeys(entries), entries}, 'elevated')
}

function requireIsolated(prlctl: IPrlctl, vm: string, uuid: string, audio: Audio): void {
  const decision = isolationDecision(prlctl.sharing(uuid), {shareName: TRANSFER_SHARE, mic: audio.mic})
  if (!decision.ok) throw new VmError(`${vm} still shares with the host after prepare: ${decision.enabled.join(', ')}. Run vm down, then vm image build win`, EXIT.config)
}

export function prepareWinGuest(deps: PrepareDeps, run: PrepareRun, target: {vm: string; uuid: string; share: Share}, setup: GuestSetup): void {
  const {vm, uuid, share} = target
  syncTools(deps, run, vm, share)
  applyMic(deps.prlctl, uuid, setup.audio)
  runChecked(run, vm, 'setting the loopback microphone', loopbackDeviceScript(setup.audio).text, {}, 'elevated')
  const access = micAccessScript(setup.audio.access)
  if (access !== undefined) runChecked(run, vm, 'allowing microphone access', access.text, {}, 'standard')
  writeChromePolicy(run, vm, setup.mediaOrigins)
  requireIsolated(deps.prlctl, vm, uuid, setup.audio)
}
