import {EXIT} from '../../config'
import type {PrlChange} from './prlctl'
import {psLiteral} from './exec-core'
import {contentInputs, runChecked, type IStepGuest} from './step-guest'

const PROMPTS_TIMEOUT_MS = 5 * 60_000

// Parallels Tools updates itself and shows a notice in the guest, and an idle pause stops a clone in the middle of a QA run.
export const PROMPTS_CHANGES: readonly PrlChange[] = [
  {kind: 'setting', setting: 'tools-autoupdate', on: false},
  {kind: 'setting', setting: 'pause-idle', on: false}
]

type RegistryValue = {key: string; name: string; value: number | string}

const POLICIES = 'HKLM:\\SOFTWARE\\Policies\\Microsoft'
const CONTENT_DELIVERY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager'

// Machine values, written elevated. The Windows Update, maintenance, defrag, and SysMain values follow
// actions/runner-images images/windows/scripts/build/Configure-System.ps1.
const MACHINE_VALUES: readonly RegistryValue[] = [
  {key: `${POLICIES}\\Windows\\WindowsUpdate\\AU`, name: 'NoAutoUpdate', value: 1},
  {key: `${POLICIES}\\Windows\\WindowsUpdate\\AU`, name: 'NoAutoRebootWithLoggedOnUsers', value: 1},
  {key: `${POLICIES}\\Windows\\WindowsUpdate`, name: 'SetDisableUXWUAccess', value: 1},
  {key: 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Schedule\\Maintenance', name: 'MaintenanceDisabled', value: 1},
  {key: `${POLICIES}\\Windows\\CloudContent`, name: 'DisableWindowsConsumerFeatures', value: 1},
  {key: `${POLICIES}\\Windows\\CloudContent`, name: 'DisableSoftLanding', value: 1},
  {key: `${POLICIES}\\Windows\\CloudContent`, name: 'DisableCloudOptimizedContent', value: 1},
  {key: `${POLICIES}\\Windows\\OneDrive`, name: 'DisableFileSyncNGSC', value: 1},
  {key: `${POLICIES}\\Windows\\Personalization`, name: 'NoLockScreen', value: 1},
  {key: `${POLICIES}\\Windows Defender Security Center\\Notifications`, name: 'DisableEnhancedNotifications', value: 1},
  {key: `${POLICIES}\\Edge`, name: 'HideFirstRunExperience', value: 1},
  {key: `${POLICIES}\\Edge`, name: 'DefaultBrowserSettingEnabled', value: 0},
  {key: `${POLICIES}\\Edge`, name: 'StartupBoostEnabled', value: 0}
]

// Values of the desktop user, written with the standard token so they land in that user's hive.
const USER_VALUES: readonly RegistryValue[] = [
  {key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications', name: 'ToastEnabled', value: 0},
  {key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings', name: 'NOC_GLOBAL_SETTING_TOASTS_ENABLED', value: 0},
  {key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings', name: 'NOC_GLOBAL_SETTING_ALLOW_TOASTS_ABOVE_LOCK', value: 0},
  {key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\UserProfileEngagement', name: 'ScoobeSystemSettingEnabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SubscribedContent-310093Enabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SubscribedContent-338388Enabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SubscribedContent-338389Enabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SubscribedContent-353694Enabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SubscribedContent-353696Enabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SoftLandingEnabled', value: 0},
  {key: CONTENT_DELIVERY, name: 'SystemPaneSuggestionsEnabled', value: 0},
  {key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced', name: 'Start_IrisRecommendations', value: 0},
  {key: 'HKCU:\\Control Panel\\Desktop', name: 'ScreenSaveActive', value: '0'}
]

// Windows lists the task paths this way. A task that a Windows build does not have is nothing to turn off.
const SCHEDULED_TASKS: readonly {path: string; name: string}[] = [
  {path: '\\Microsoft\\Windows\\Defrag\\', name: 'ScheduledDefrag'},
  {path: '\\Microsoft\\Windows\\TaskScheduler\\', name: 'Regular Maintenance'},
  {path: '\\Microsoft\\Windows\\TaskScheduler\\', name: 'Idle Maintenance'},
  {path: '\\Microsoft\\Windows\\TaskScheduler\\', name: 'Maintenance Configurator'},
  {path: '\\Microsoft\\Windows\\WindowsUpdate\\', name: 'Scheduled Start'}
]

const SERVICES: readonly string[] = ['wuauserv', 'SysMain']

const setValue = ({key, name, value}: RegistryValue): string =>
  [
    `if (-not (Test-Path -LiteralPath ${psLiteral(key)})) { New-Item -Path ${psLiteral(key)} -Force | Out-Null }`,
    `Set-ItemProperty -LiteralPath ${psLiteral(key)} -Name ${psLiteral(name)} -Value ${typeof value === 'number' ? value : psLiteral(value)} -Type ${typeof value === 'number' ? 'DWord' : 'String'}`
  ].join('\n')

const guarded = (lines: readonly string[], action: string): string =>
  `try {\n$ErrorActionPreference = 'Stop'\n${lines.join('\n')}\n} catch { [Console]::Error.WriteLine("vm: ${action} failed: $($_.Exception.Message)"); exit ${EXIT.unavailable} }`

export const MACHINE_PROMPTS_SCRIPT = guarded(
  [
    ...MACHINE_VALUES.map(setValue),
    ...SERVICES.map(service => `Stop-Service -Name ${psLiteral(service)} -Force -ErrorAction SilentlyContinue\nSet-Service -Name ${psLiteral(service)} -StartupType Disabled`),
    ...SCHEDULED_TASKS.map(
      task => `Get-ScheduledTask -TaskPath ${psLiteral(task.path)} -TaskName ${psLiteral(task.name)} -ErrorAction SilentlyContinue | Disable-ScheduledTask | Out-Null`
    ),
    'powercfg /change standby-timeout-ac 0',
    'powercfg /change monitor-timeout-ac 0',
    'powercfg /change hibernate-timeout-ac 0',
    'powercfg /hibernate off'
  ],
  'turning off the machine prompts'
)

// Not set here, because no value is known to control them: the Settings activation banner and the Parallels Tools
// notices other than its update notice. The Task 20 contract check looks for a toast in the first screenshot of a fresh clone.
export const USER_PROMPTS_SCRIPT = guarded(USER_VALUES.map(setValue), 'turning off the prompts of the desktop user')

export const PROMPTS_INPUTS = contentInputs(MACHINE_PROMPTS_SCRIPT, USER_PROMPTS_SCRIPT, PROMPTS_CHANGES)

export function promptsStep(guest: IStepGuest): void {
  runChecked(guest, {body: MACHINE_PROMPTS_SCRIPT, token: 'elevated', cwd: 'home', timeoutMs: PROMPTS_TIMEOUT_MS}, 'turning off the machine prompts')
  runChecked(guest, {body: USER_PROMPTS_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: PROMPTS_TIMEOUT_MS}, 'turning off the prompts of the desktop user')
}
