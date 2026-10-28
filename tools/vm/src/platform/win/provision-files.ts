import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {ProvisionFile} from '../../provision-files'
import {psLiteral, pwshCommandArgv} from './exec-core'
import type {IPrlctl} from './prlctl'

export const windowsGuestPath = (guest: string): string => guest.split('/').join('\\')

// The bytes arrive on stdin only, so neither the share nor a process listing ever holds the content. The file grants
// access to the desktop user alone, as umask 077 does on mac.
export const writeProvisionFileScript = (guest: string): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    `$vmPath = Join-Path $env:USERPROFILE ${psLiteral(windowsGuestPath(guest))}`,
    'New-Item -ItemType Directory -Force -Path (Split-Path -Parent $vmPath) | Out-Null',
    'New-Item -ItemType File -Force -Path $vmPath | Out-Null',
    "icacls $vmPath /inheritance:r /grant:r ($env:USERNAME + ':F') | Out-Null",
    `if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('vm: icacls exited ' + $LASTEXITCODE); exit ${EXIT.unavailable} }`,
    '$vmBytes = [System.IO.MemoryStream]::new()',
    '[Console]::OpenStandardInput().CopyTo($vmBytes)',
    '[System.IO.File]::WriteAllBytes($vmPath, $vmBytes.ToArray())'
  ].join('; ')

export function copyProvisionFiles(prlctl: Pick<IPrlctl, 'execSync'>, uuid: string, files: readonly ProvisionFile[]): void {
  for (const file of files) {
    const result = prlctl.execSync(uuid, 'desktop', pwshCommandArgv(writeProvisionFileScript(file.guest)), new TextEncoder().encode(file.content))
    if (result.hostCode !== 0) throw new VmError(`copying ${file.guest} into the base failed (exit ${result.hostCode}): ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
  }
}
