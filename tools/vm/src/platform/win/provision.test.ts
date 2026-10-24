import {describe, expect, test} from 'bun:test'
import {planImageBuild} from '../../image/plan'
import {PROVISION_PINS, type Pin} from './constants'
import {BROWSER_PLAN} from '../../../guest/win/vm-session'
import {CHROME_ARGS, DESKTOP_WRITABLE_DIRS} from './chrome-policy'
import {psLiteral} from './exec-core'
import {bootstrapScript, provisionInputs, PWSH_INSTALL_FILE, pwshInstallScript} from './provision'
import {WIN_STEPS} from './steps'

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

  test('every path a desktop-user process writes under C:\\ProgramData\\vm lies in a folder the bootstrap grants to that user', () => {
    const inside = (path: string) => DESKTOP_WRITABLE_DIRS.some(dir => path.toLowerCase() === dir.toLowerCase() || path.toLowerCase().startsWith(`${dir.toLowerCase()}\\`))
    const flagValue = (args: readonly string[], flag: string) => args.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1) ?? ''
    const outputDir = BROWSER_PLAN.server[BROWSER_PLAN.server.indexOf('--output-dir') + 1] ?? ''
    const written = [flagValue(CHROME_ARGS, '--user-data-dir'), outputDir, BROWSER_PLAN.serverLog ?? '', BROWSER_PLAN.serverCwd ?? '']
    expect(written.filter(path => !inside(path))).toEqual([])
  })

  test('the bootstrap grants the desktop user Modify on exactly the writable folders', () => {
    const grantLine = bootstrapScript(UNC, PWSH).split('\n').find(line => line.startsWith('foreach ($vmFolder in')) ?? ''
    expect(grantLine).toBe(`foreach ($vmFolder in @(${DESKTOP_WRITABLE_DIRS.map(psLiteral).join(', ')})) {`)
    expect(bootstrapScript(UNC, PWSH)).toContain("icacls $vmFolder /grant:r ($vmUser + ':(OI)(CI)M')")
  })
})

describe('the provision inputs', () => {
  const plan = (built: string, current: string) =>
    planImageBuild(WIN_STEPS, {provision: {at: '2026-10-10T10:00:00.000Z', inputs: provisionInputs(PROVISION_PINS, built)}}, {provision: provisionInputs(PROVISION_PINS, current)}, {checkout: false, now: new Date('2026-10-11T00:00:00.000Z')}).run

  test('a changed guest tools stamp makes provision due', () => {
    expect(plan('stamp-1', 'stamp-2')).toContain('provision')
  })

  test('an unchanged guest tools stamp leaves provision alone', () => {
    expect(plan('stamp-1', 'stamp-1')).not.toContain('provision')
  })
})
