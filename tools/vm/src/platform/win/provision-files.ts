import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {ProvisionFile} from '../../provision-files'
import {psLiteral, pwshCommandArgv} from './exec-core'
import {EXEC_FLAKE, type IPrlctl} from './prlctl'

export const windowsGuestPath = (guest: string): string => guest.split('/').join('\\')

// The bytes arrive on stdin only, so neither the share nor a process listing ever holds the content. The copy runs as
// SYSTEM, because prlctl exec --current-user failed in the base during provision (2026-10-27) and works only in a clone.
// The file grants access to the desktop user alone (and SYSTEM), as umask 077 does on mac.
export const writeProvisionFileScript = (guest: string): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    '$vmUser = (Get-CimInstance Win32_ComputerSystem).UserName',
    "if (-not $vmUser) { throw 'vm: no desktop user is signed in' }",
    '$vmSid = ([Security.Principal.NTAccount]$vmUser).Translate([Security.Principal.SecurityIdentifier]).Value',
    '$vmDir = (Get-CimInstance Win32_UserProfile | Where-Object SID -eq $vmSid).LocalPath',
    "if (-not $vmDir) { throw ('vm: no profile folder for ' + $vmUser) }",
    `$vmPath = Join-Path $vmDir ${psLiteral(windowsGuestPath(guest))}`,
    'New-Item -ItemType File -Force -Path $vmPath | Out-Null',
    "icacls $vmPath /inheritance:r /grant:r 'SYSTEM:F' ($vmUser + ':F') | Out-Null",
    "if ($LASTEXITCODE) { throw ('vm: icacls exited ' + $LASTEXITCODE) }",
    '$vmBytes = [IO.MemoryStream]::new()',
    '[Console]::OpenStandardInput().CopyTo($vmBytes)',
    '[IO.File]::WriteAllBytes($vmPath, $vmBytes.ToArray())'
  ].join('; ')

const MAX_FLAKE_TRIES = 3

// Writing the same bytes again is harmless, so the copy is asked again after the exec flake. Returns the guest's stdout.
export function writeUserOnlyFile(prlctl: Pick<IPrlctl, 'execSync'>, uuid: string, guest: string, bytes: Uint8Array, tries = 0): Uint8Array {
  const result = prlctl.execSync(uuid, 'system', pwshCommandArgv(`${writeProvisionFileScript(guest)}; Write-Output $vmPath`), bytes)
  if (result.hostCode === 0) return result.stdout
  if (EXEC_FLAKE.test(result.stderr) && tries + 1 < MAX_FLAKE_TRIES) return writeUserOnlyFile(prlctl, uuid, guest, bytes, tries + 1)
  throw new VmError(`writing ${guest} in the guest failed (exit ${result.hostCode}): ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
}

export function copyProvisionFiles(prlctl: Pick<IPrlctl, 'execSync'>, uuid: string, files: readonly ProvisionFile[]): void {
  files.forEach(file => writeUserOnlyFile(prlctl, uuid, file.guest, new TextEncoder().encode(file.content)))
}
