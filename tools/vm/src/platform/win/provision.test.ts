import {describe, expect, test} from 'bun:test'
import type {Pin} from './constants'
import {bootstrapScript, PWSH_INSTALL_FILE, pwshInstallScript} from './provision'

const UNC = '\\\\Mac\\vm-xfer\\pr-qa-base-win-1'
const PWSH: Pin = {version: '7.6.6', url: 'https://example.com/pwsh.msi', file: "PowerShell-7.6.6-win-arm64's.msi", sha256: 'a'.repeat(64)}
// A $ inside "..." expands in PowerShell when the line runs, which is the defect these scripts once had.
const EXPANDING_STRING = /"[^"\n]*\$[^"\n]*"/

describe('the provision bootstrap', () => {
  test('starts the pwsh install from its own script file, not from a command string built in PowerShell', () => {
    const bootstrap = bootstrapScript(UNC, PWSH)
    expect(bootstrap).toContain(`'-File', '${UNC}\\provision\\${PWSH_INSTALL_FILE}'`)
    expect(bootstrap).not.toContain('-Command')
  })

  test('no generated line holds a $ inside a double-quoted string', () => {
    for (const script of [bootstrapScript(UNC, PWSH), pwshInstallScript(UNC, PWSH)]) {
      expect(script.split('\n').filter(line => EXPANDING_STRING.test(line))).toEqual([])
    }
  })

  test('the install script names the MSI and the exit file as single-quoted literals', () => {
    const install = pwshInstallScript(UNC, PWSH)
    expect(install).toContain(`'${UNC}\\provision\\PowerShell-7.6.6-win-arm64''s.msi'`)
    expect(install).toContain(`'${UNC}\\provision\\pwsh-exit'`)
    expect(install).toContain('$vmProcess.ExitCode')
  })

  test('the bootstrap limits C:\\ProgramData\\vm to read and run for Users', () => {
    expect(bootstrapScript(UNC, PWSH)).toContain("icacls 'C:\\ProgramData\\vm' /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' 'Users:(OI)(CI)RX'")
  })
})
