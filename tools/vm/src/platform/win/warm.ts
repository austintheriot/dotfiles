import {createHash} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import type {StepInputs} from '../../image/steps'
import type {WarmConfig} from '../../profile-core'
import type {IGuest} from '../types'
import type {IPrlctl} from './prlctl'
import {WORKTREE_SCRIPT} from './provision'
import {waitForDesktopUser, type DesktopUserDeps} from './desktop-user'
import {psLiteral} from './exec-core'
import {runChecked, type IStepGuest} from './step-guest'

type Install = WarmConfig['installs'][number]

export type WarmPlan = {checkout: string; installs: Install[]; inputs: StepInputs; secretNames: readonly string[]; secrets: readonly string[]}
export type WarmDeps = DesktopUserDeps & {checkout: Pick<IGuest, 'copyCheckout'>; readSecrets: (names: readonly string[]) => string[]}

const GUEST_PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
// SYSTEM owns the folder, and the file grants read to the signed-in desktop user only, who runs the installs.
const SECRETS_PATH = 'C:\\ProgramData\\vm\\warm-secrets.json'
const INSTALL_TIMEOUT_MS = 30 * 60_000
const CLEAN_TIMEOUT_MS = 5 * 60_000

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
function dueInstalls(checkout: string, warm: WarmConfig): Install[] {
  const missing = warm.installs.find(install => install.required && !existsSync(join(checkout, install.lockfile)))
  if (missing !== undefined) throw new VmError(`no ${missing.lockfile} in ${checkout}`, EXIT.noInput)
  return warm.installs.filter(install => existsSync(join(checkout, install.lockfile)))
}

export const warmInputs = (checkout: string, warm: WarmConfig): StepInputs =>
  Object.fromEntries(dueInstalls(checkout, warm).map(install => [install.lockfile, sha256(join(checkout, install.lockfile))]))

// The plan reads the secrets and hashes the lockfiles before the base boots, so a missing secret fails before any change.
export function planWarm(checkout: string, warm: WarmConfig, readSecrets: WarmDeps['readSecrets']): WarmPlan {
  return {checkout, installs: dueInstalls(checkout, warm), inputs: warmInputs(checkout, warm), secretNames: warm.secretEnv, secrets: readSecrets(warm.secretEnv)}
}

// The values arrive on stdin only. The command line names the file, never a value, so no process listing shows a secret.
const WRITE_SECRETS = [
  `$vmPath = ${psLiteral(SECRETS_PATH)}`,
  '$vmUser = (Get-CimInstance Win32_ComputerSystem).UserName',
  `if (-not $vmUser) { [Console]::Error.WriteLine("vm: no desktop user is signed in"); exit ${EXIT.unavailable} }`,
  'New-Item -ItemType File -Force -Path $vmPath | Out-Null',
  'icacls $vmPath /inheritance:r /grant:r "SYSTEM:F" "${vmUser}:R" | Out-Null',
  `if ($LASTEXITCODE -ne 0) { exit ${EXIT.unavailable} }`,
  '[System.IO.File]::WriteAllText($vmPath, [Console]::In.ReadToEnd())'
].join('; ')

const REMOVE_SECRETS = `Remove-Item -LiteralPath ${psLiteral(SECRETS_PATH)} -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath ${psLiteral(SECRETS_PATH)}) { exit ${EXIT.unavailable} }`

const pwshArgv = (command: string): string[] => [GUEST_PWSH, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]

// The message quotes the profile command as a single-quoted literal: a $env:NAME in it must not expand to a secret.
export const installsScript = (installs: readonly Install[], secretNames: readonly string[]): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    ...(secretNames.length === 0
      ? []
      : [
          `$vmSecrets = Get-Content -Raw -LiteralPath ${psLiteral(SECRETS_PATH)} | ConvertFrom-Json`,
          ...secretNames.map(name => `Set-Item -LiteralPath ${psLiteral(`Env:${name}`)} -Value $vmSecrets.${name}`)
        ]),
    '$vmRoot = Get-Location',
    ...installs.flatMap(install => [
      `Set-Location -LiteralPath (Join-Path $vmRoot ${psLiteral(install.dir)})`,
      install.command,
      `if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine(${psLiteral(`vm: ${install.command} exited `)} + $LASTEXITCODE); exit ${EXIT.unavailable} }`
    ])
  ].join('\n')

function writeSecrets(prlctl: IPrlctl, uuid: string, plan: WarmPlan): void {
  const values = Object.fromEntries(plan.secretNames.map((name, index) => [name, plan.secrets[index] ?? '']))
  const result = prlctl.execSync(uuid, 'system', pwshArgv(WRITE_SECRETS), new TextEncoder().encode(JSON.stringify(values)))
  if (result.hostCode !== 0) throw new VmError(`writing the warm secrets file in the base failed (exit ${result.hostCode}): ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
}

function removeSecrets(prlctl: IPrlctl, uuid: string): void {
  const result = prlctl.execSync(uuid, 'system', pwshArgv(REMOVE_SECRETS))
  if (result.hostCode !== 0) throw new VmError(`vm could not delete ${SECRETS_PATH} in the base (exit ${result.hostCode}), so the base keeps the warm secrets`, EXIT.unavailable)
}

// A failed delete must not hide the install failure that came first, so the message carries both.
function removeSecretsAfter(prlctl: IPrlctl, uuid: string, failure: unknown): void {
  try {
    removeSecrets(prlctl, uuid)
  } catch (removal) {
    throw new VmError(`${errorText(failure)}. ${errorText(removal)}`, EXIT.unavailable, {cause: failure})
  }
}

export async function warmStep(deps: WarmDeps, base: string, uuid: string, guest: IStepGuest, plan: WarmPlan, paths: readonly string[]): Promise<StepInputs> {
  deps.checkout.copyCheckout(base, plan.checkout, paths)
  const secrets = plan.secretNames.length > 0
  try {
    if (secrets) {
      // The secrets file grants read to the signed-in user, so a write before the automatic sign-in has no one to grant.
      await waitForDesktopUser(deps, uuid)
      writeSecrets(deps.prlctl, uuid, plan)
    }
    runChecked(guest, {body: installsScript(plan.installs, plan.secretNames), token: 'standard', cwd: 'checkout', timeoutMs: INSTALL_TIMEOUT_MS}, 'the warm installs')
  } catch (error) {
    if (secrets) removeSecretsAfter(deps.prlctl, uuid, error)
    throw error
  }
  if (secrets) removeSecrets(deps.prlctl, uuid)
  runChecked(guest, {body: WORKTREE_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: CLEAN_TIMEOUT_MS}, 'emptying the guest worktree')
  return plan.inputs
}
