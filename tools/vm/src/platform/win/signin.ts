import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {ImageProfile} from '../types'
import {CHROME_ARGS, CHROME_EXE} from './chrome-policy'
import {psLiteral} from './exec-core'
import {runChecked, type IStepGuest} from './step-guest'

const GOOGLE_SIGN_IN = 'https://accounts.google.com'
// The name starts with vm- so the quiescence check refuses the suspend if the task was not removed.
const SIGNIN_TASK = 'vm-signin-chrome'
const SIGNIN_TIMEOUT_MS = 2 * 60_000
const CLOSE_GRACE_SECONDS = 30

export type SigninGuide = {tabs: string[]; lines: string[]; prompt: string}

// Each Chrome argument goes inside double quotes on one command line, so a tab with a double quote would split into more arguments.
export function signinGuide(signin: ImageProfile['signin']): SigninGuide {
  const quoted = signin.tabs.find(tab => tab.includes('"'))
  if (quoted !== undefined) throw new VmError(`the signin tab ${quoted} holds a double quote, which Chrome on Windows cannot take as one argument; percent-encode it as %22 in the vm profile`, EXIT.config)
  const steps = ['Sign in to Google with your account in the accounts.google.com tab.', ...signin.steps]
  return {
    tabs: [GOOGLE_SIGN_IN, ...signin.tabs],
    lines: ['In the VM window:', ...steps.map((step, index) => `  ${index + 1}. ${step}`)],
    prompt: signin.tabs.length === 0 ? 'Press Enter here when you are signed in... ' : 'Press Enter here when every tab has loaded... '
  }
}

// The launcher ends every process of a run when the run ends, so Chrome starts from a one-shot scheduled task in the
// desktop session and outlives the run. The task goes at once: Chrome keeps running without it.
export const startChromeScript = (tabs: readonly string[]): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    `$vmArguments = ${psLiteral([...CHROME_ARGS, ...tabs].map(argument => `"${argument}"`).join(' '))}`,
    `$vmAction = New-ScheduledTaskAction -Execute ${psLiteral(CHROME_EXE)} -Argument $vmArguments`,
    '$vmPrincipal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited',
    `Register-ScheduledTask -TaskName ${psLiteral(SIGNIN_TASK)} -Action $vmAction -Principal $vmPrincipal -Force | Out-Null`,
    'try {',
    `  Start-ScheduledTask -TaskName ${psLiteral(SIGNIN_TASK)}`,
    '  Start-Sleep -Seconds 2',
    '} finally {',
    `  Unregister-ScheduledTask -TaskName ${psLiteral(SIGNIN_TASK)} -Confirm:$false`,
    '}'
  ].join('\n')

// A graceful close lets Chrome write the profile, and the session cookies with it, before the base is suspended.
export const CLOSE_CHROME_SCRIPT = [
  `$vmChrome = { @(Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${psLiteral(CHROME_EXE)} }) }`,
  '& $vmChrome | ForEach-Object { $null = $_.CloseMainWindow() }',
  `$vmDeadline = (Get-Date).AddSeconds(${CLOSE_GRACE_SECONDS})`,
  'while ((& $vmChrome).Count -gt 0 -and (Get-Date) -lt $vmDeadline) { Start-Sleep -Milliseconds 500 }',
  '& $vmChrome | Stop-Process -Force -ErrorAction SilentlyContinue'
].join('\n')

export type SigninDeps = {log: (line: string) => void; waitForEnter: (prompt: string) => Promise<void>}

export async function signinStep(deps: SigninDeps, guest: IStepGuest, guide: SigninGuide): Promise<void> {
  runChecked(guest, {body: startChromeScript(guide.tabs), token: 'standard', cwd: 'home', timeoutMs: SIGNIN_TIMEOUT_MS}, 'starting Chrome for the sign-in')
  guide.lines.forEach(deps.log)
  await deps.waitForEnter(guide.prompt)
  runChecked(guest, {body: CLOSE_CHROME_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: SIGNIN_TIMEOUT_MS}, 'closing Chrome after the sign-in')
}
