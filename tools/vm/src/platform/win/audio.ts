import {EXIT} from '../../config'
import type {Audio} from '../../lease'

// Core code may not import prlctl.ts or exec-core.ts, so these name the shapes of PrlChange's device variant and CommandBody's text variant.
export type DeviceChange = {kind: 'device'; device: string; connected: boolean}
export type TextBody = {kind: 'text'; text: string}

// The sound device's mixer is the host default input, and Task 11 measured that prlctl cannot clear the mixer alone.
// So the host microphone is connected exactly when this device is, and disconnecting it also stops guest audio output.
export const HOST_SOUND_DEVICE = 'sound0'
// The recording endpoint the guest loopback driver adds. Task 17 installs the driver in the base. See the README for the open driver choice.
export const LOOPBACK_INPUT_NAME = 'CABLE Output (VB-Audio Virtual Cable)'
const CONSENT_STORE = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone'
// The first key is the per-user microphone switch, the second the switch for desktop apps such as Chrome.
export const MIC_CONSENT_KEYS: readonly string[] = [CONSENT_STORE, `${CONSENT_STORE}\\NonPackaged`]

// Core code may not import exec-core.ts, so this copies its psLiteral. A test in audio.test.ts keeps both equal.
export const psLiteral = (text: string): string => `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, quote => quote + quote)}'`

export function micChanges(audio: Pick<Audio, 'mic'>): DeviceChange[] {
  switch (audio.mic) {
    case 'none':
    case 'loopback':
      return [{kind: 'device', device: HOST_SOUND_DEVICE, connected: false}]
    case 'host':
      return [{kind: 'device', device: HOST_SOUND_DEVICE, connected: true}]
    default:
      return audio.mic satisfies never
  }
}

const FIND_LOOPBACK = [
  `$vmName = ${psLiteral(LOOPBACK_INPUT_NAME)}`,
  'function vmLoopback { @(Get-PnpDevice -Class AudioEndpoint -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -eq $vmName }) }',
  '$vmDevices = vmLoopback'
]

const fail = (message: string, code: number): string => `[Console]::Error.WriteLine("vm: ${message}"); exit ${code}`

const ENABLE_LOOPBACK = [
  ...FIND_LOOPBACK,
  `if ($vmDevices.Count -eq 0) { ${fail('the guest has no audio input named $vmName, so --mic loopback has no device to enable. Run vm image audio win to install the loopback driver', EXIT.noInput)} }`,
  `try { $vmDevices | Enable-PnpDevice -Confirm:$false -ErrorAction Stop } catch { ${fail('enabling $vmName failed: $($_.Exception.Message)', EXIT.unavailable)} }`,
  `if (@(vmLoopback | Where-Object { $_.Status -ne 'OK' }).Count -gt 0) { ${fail('$vmName is still not enabled', EXIT.unavailable)} }`
]

// No loopback device is what --mic none and --mic host ask for, so a base without the driver passes.
const DISABLE_LOOPBACK = [
  ...FIND_LOOPBACK,
  'if ($vmDevices.Count -eq 0) { exit 0 }',
  `try { $vmDevices | Disable-PnpDevice -Confirm:$false -ErrorAction Stop } catch { ${fail('disabling $vmName failed: $($_.Exception.Message)', EXIT.unavailable)} }`,
  `if (@(vmLoopback | Where-Object { $_.Status -eq 'OK' }).Count -gt 0) { ${fail('$vmName is still enabled', EXIT.unavailable)} }`
]

export const loopbackDeviceScript = (audio: Audio): TextBody => ({kind: 'text', text: (audio.mic === 'loopback' ? ENABLE_LOOPBACK : DISABLE_LOOPBACK).join('\n')})

// Test-Path first, because New-Item -Force on an existing key would drop the per-app entries under it.
const allowKey = (key: string): string =>
  [
    `if (-not (Test-Path -LiteralPath ${psLiteral(key)})) { New-Item -Path ${psLiteral(key)} -Force | Out-Null }`,
    `Set-ItemProperty -LiteralPath ${psLiteral(key)} -Name 'Value' -Value 'Allow' -Type String`
  ].join('\n')

const GRANT_MIC_ACCESS = `try {\n$ErrorActionPreference = 'Stop'\n${MIC_CONSENT_KEYS.map(allowKey).join('\n')}\n} catch { ${fail('allowing microphone access failed: $($_.Exception.Message)', EXIT.unavailable)} }`

// prompt keeps the fresh desktop user's own setting, so it needs no guest command.
export const micAccessScript = (access: Audio['access']): TextBody | undefined => (access === 'granted' ? {kind: 'text', text: GRANT_MIC_ACCESS} : undefined)
