import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {logonCheck, logonFix, parseLogonReadout} from './logon-core'
import {runChecked, type IStepGuest} from './step-guest'

const WINLOGON = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
const READ_TIMEOUT_MS = 60_000

// Reads only. The step keeps the existing desktop user, so it never writes an account, a password, or a Winlogon value.
export const LOGON_READ_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$vmWinlogon = Get-ItemProperty -LiteralPath '${WINLOGON}'`,
  '[Console]::Out.Write((@{',
  '  autoAdminLogon = $vmWinlogon.AutoAdminLogon',
  '  defaultUserName = $vmWinlogon.DefaultUserName',
  '  desktopUser = $env:USERNAME',
  '} | ConvertTo-Json -Compress))'
].join('\n')

export function logonStep(guest: IStepGuest): void {
  const read = runChecked(guest, {body: LOGON_READ_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: READ_TIMEOUT_MS}, 'reading the automatic sign-in values')
  const readout = parseLogonReadout(read)
  if (readout === undefined) throw new VmError('the base returned automatic sign-in values vm cannot read', EXIT.unavailable)
  const check = logonCheck(readout.registry, readout.desktopUser)
  if (!check.ok) throw new VmError(`${check.reason}. Fix: ${logonFix(readout.desktopUser)}, then run vm image build win again`, EXIT.config)
}
