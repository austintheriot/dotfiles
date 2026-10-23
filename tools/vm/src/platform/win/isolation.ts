import type {Audio} from '../../lease'

export type Allowance = {shareName: string; mic: Audio['mic']}
export type IsolationDecision = {ok: true} | {ok: false; enabled: string[]}
// The fields of PrlSharing this check reads. prlctl.ts is platform code, so this core file names the shape itself.
export type SharingReadBack = {
  hostShares: readonly {name: string}[]
  switches: Readonly<Record<string, boolean>>
  devices: readonly {kind: string; connected: boolean}[]
}
export type SwitchOff = {kind: 'switch'; switch: string; on: false}

export const TRANSFER_SHARE = 'vm-xfer'
// The base keeps every input device disconnected, so a launch allows no microphone. prepare checks the lease's audio after micChanges.
export const LAUNCH_ALLOWANCE: Allowance = {shareName: TRANSFER_SHARE, mic: 'none'}

const SWITCHES_OFF = [
  'Host defined sharing',
  'Guest Shared Folders/enabled',
  'Shared Profile/enabled',
  'Shared Applications/Host-to-guest apps sharing',
  'Shared Applications/Guest-to-host apps sharing',
  'Shared Applications/Show guest apps folder in Dock',
  'Shared Applications/Bounce dock icon when app flashes',
  'SmartMount/enabled',
  'Miscellaneous Sharing/Shared clipboard mode',
  'Miscellaneous Sharing/Shared cloud',
  'USB and Bluetooth/Automatic sharing cameras',
  'USB and Bluetooth/Automatic sharing smart cards',
  'USB and Bluetooth/Automatic sharing gamepads',
  'USB and Bluetooth/Support USB 3.0',
  'Print Management/Synchronize with host printers',
  'Print Management/Synchronize default printer',
  'Print Management/Show host printer UI',
  'Advanced/Share host location',
  'Advanced/VM hostname synchronization',
  'Advanced/Public SSH keys synchronization',
  'Advanced/Show developer tools',
  'Advanced/Swipe from edges',
  'Advanced/Rosetta Linux'
]

export const ISOLATION_CHANGES: readonly SwitchOff[] = SWITCHES_OFF.map(name => ({kind: 'switch', switch: name, on: false}))

// Task 11 measured both: no prlctl set flag turns off Shared Applications/enabled (its two directions are checked on their own),
// and Host Shared Folders/enabled reads true once the one allowed share is in use. Each named share is checked on its own.
const ALLOWED_ON = new Set(['Shared Applications/enabled', 'Host Shared Folders/enabled'])

const HOST_MICROPHONE = /^sound\d+\/input$/
const ALLOWED_DEVICE = /^(?:hdd|cdrom|net|sound)\d+$|^usb$/

const disallowedShares = (sharing: SharingReadBack, allowance: Allowance): string[] =>
  sharing.hostShares.filter(share => share.name !== allowance.shareName).map(share => `host share ${share.name}`)

const enabledSwitches = (sharing: SharingReadBack): string[] =>
  Object.entries(sharing.switches)
    .filter(([name, on]) => on && !ALLOWED_ON.has(name))
    .map(([name]) => name)

function deviceRefusal(kind: string, allowance: Allowance): string | undefined {
  if (HOST_MICROPHONE.test(kind)) return allowance.mic === 'host' ? undefined : `host microphone ${kind}`
  return ALLOWED_DEVICE.test(kind) ? undefined : `device ${kind}`
}

const connectedDevices = (sharing: SharingReadBack, allowance: Allowance): string[] =>
  sharing.devices.flatMap(device => {
    const refusal = device.connected ? deviceRefusal(device.kind, allowance) : undefined
    return refusal === undefined ? [] : [refusal]
  })

export function isolationDecision(sharing: SharingReadBack, allowance: Allowance): IsolationDecision {
  const enabled = [...disallowedShares(sharing, allowance), ...enabledSwitches(sharing), ...connectedDevices(sharing, allowance)]
  return enabled.length === 0 ? {ok: true} : {ok: false, enabled}
}
