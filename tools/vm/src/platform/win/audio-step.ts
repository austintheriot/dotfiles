import {mkdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {DEFAULT_AUDIO} from '../../lease'
import {loopbackDeviceScript} from './audio'
import type {Pin} from './constants'
import {psLiteral} from './exec-core'
import type {Share} from './share'
import {runChecked, type IStepGuest, type StepOutcome} from './step-guest'

const AUDIO_TIMEOUT_MS = 5 * 60_000
const MIC_ALLOW_KEY = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone'

// The machine switch must be Allow, or no clone can grant Chrome the microphone. Each clone sets its own per-user switches.
export const MIC_ALLOW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `if (-not (Test-Path -LiteralPath ${psLiteral(MIC_ALLOW_KEY)})) { New-Item -Path ${psLiteral(MIC_ALLOW_KEY)} -Force | Out-Null }`,
  `Set-ItemProperty -LiteralPath ${psLiteral(MIC_ALLOW_KEY)} -Name 'Value' -Value 'Allow' -Type String`
].join('\n')

const driverInstallScript = (zip: string): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    "$vmDriverDir = Join-Path $env:TEMP 'vm-loopback-driver'",
    'Remove-Item -LiteralPath $vmDriverDir -Recurse -Force -ErrorAction SilentlyContinue',
    `Expand-Archive -LiteralPath ${psLiteral(zip)} -DestinationPath $vmDriverDir -Force`,
    "pnputil /add-driver (Join-Path $vmDriverDir '*.inf') /subdirs /install",
    `if (@(0, 3010) -notcontains $LASTEXITCODE) { [Console]::Error.WriteLine('vm: pnputil exited ' + $LASTEXITCODE); exit ${EXIT.unavailable} }`,
    'Remove-Item -LiteralPath $vmDriverDir -Recurse -Force'
  ].join('\n')

export type AudioDeps = {download: (url: string, path: string) => Promise<string>; driver: Pin | undefined}

export async function audioStep(deps: AudioDeps, share: Share, guest: IStepGuest): Promise<StepOutcome> {
  runChecked(guest, {body: MIC_ALLOW_SCRIPT, token: 'elevated', cwd: 'home', timeoutMs: AUDIO_TIMEOUT_MS}, 'allowing the microphone in the base')
  const driver = deps.driver
  if (driver === undefined) return {kind: 'skipped', reason: 'no loopback driver pinned'}
  const dir = join(share.hostDir, 'audio')
  try {
    mkdirSync(dir, {recursive: true})
    const sum = await deps.download(driver.url, join(dir, driver.file))
    if (sum !== driver.sha256) throw new VmError(`the download ${driver.url} has SHA-256 ${sum}, not the pinned ${driver.sha256}, so vm installs nothing`, EXIT.dataErr)
    runChecked(guest, {body: driverInstallScript(`${share.guestUnc}\\audio\\${driver.file}`), token: 'elevated', cwd: 'home', timeoutMs: AUDIO_TIMEOUT_MS}, 'installing the loopback driver')
    runChecked(guest, {body: loopbackDeviceScript(DEFAULT_AUDIO).text, token: 'elevated', cwd: 'home', timeoutMs: AUDIO_TIMEOUT_MS}, 'disabling the loopback input')
    return {kind: 'done', inputs: {driver: driver.version}}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
