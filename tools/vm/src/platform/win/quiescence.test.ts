import {describe, expect, test} from 'bun:test'
import {CHROME_EXE} from './chrome-policy'
import {EXPECTED_CHROME, parseGuestSnapshot, quiescent, type GuestSnapshot} from './quiescence'

const BASE_SHARE = '\\\\Mac\\vm-xfer'
const IDLE: GuestSnapshot = {
  tasks: ['\\Microsoft\\Windows\\Defrag\\ScheduledDefrag', 'OneDrive Reporting Task'],
  processes: ['C:\\Windows\\explorer.exe', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -File cmd.ps1', 'System'],
  shares: ['\\\\Mac\\vm-xfer\\pr-qa-base-win-1']
}
const check = (change: Partial<GuestSnapshot>) => quiescent({...IDLE, ...change}, BASE_SHARE)

describe('quiescent', () => {
  test('passes an idle guest that sees only the base share', () => {
    expect(quiescent(IDLE, BASE_SHARE)).toEqual({ok: true})
  })

  test('refuses an ffmpeg process', () => {
    expect(check({processes: [...IDLE.processes, 'C:\\ProgramData\\vm\\ffmpeg.exe -f lavfi -i ddagrab']})).toEqual({
      ok: false,
      reasons: ['ffmpeg is running: C:\\ProgramData\\vm\\ffmpeg.exe']
    })
  })

  test('refuses a vm- task', () => {
    expect(check({tasks: [...IDLE.tasks, 'vm-0a1b2c3d4e5f60718293a4b5c6d7e8f9']})).toEqual({ok: false, reasons: ['scheduled task vm-0a1b2c3d4e5f60718293a4b5c6d7e8f9 is still registered']})
  })

  test('refuses an installer: msiexec with a package, and a setup program', () => {
    const result = check({processes: ['C:\\Windows\\System32\\msiexec.exe /i C:\\x.msi /qn', '"C:\\Users\\qa\\Downloads\\ChromeSetup.exe" /silent']})
    expect(result).toEqual({ok: false, reasons: ['an installer is running: C:\\Windows\\System32\\msiexec.exe', 'an installer is running: C:\\Users\\qa\\Downloads\\ChromeSetup.exe']})
  })

  test('passes the idle Windows Installer service, which is msiexec /V', () => {
    expect(check({processes: ['C:\\Windows\\system32\\msiexec.exe /V']})).toEqual({ok: true})
  })

  test('passes the installed Chrome and refuses any other Chrome', () => {
    expect(check({processes: [`"${EXPECTED_CHROME}" --type=renderer`]})).toEqual({ok: true})
    expect(check({processes: ['C:\\Users\\qa\\AppData\\Local\\ms-playwright\\chromium-1200\\chrome-win\\chrome.exe']})).toEqual({
      ok: false,
      reasons: ['an unexpected Chrome is running: C:\\Users\\qa\\AppData\\Local\\ms-playwright\\chromium-1200\\chrome-win\\chrome.exe']
    })
  })

  test('refuses any share but the base share, and compares share paths without case', () => {
    expect(check({shares: ['\\\\MAC\\VM-XFER\\']})).toEqual({ok: true})
    expect(check({shares: ['\\\\Mac\\Home', '\\\\Mac\\vm-xfer-other']})).toEqual({ok: false, reasons: ['share \\\\Mac\\Home is mapped', 'share \\\\Mac\\vm-xfer-other is mapped']})
  })

  test('reports every reason at once', () => {
    const result = check({tasks: ['vm-1'], processes: ['ffmpeg.exe'], shares: ['Z:']})
    expect(result.ok ? [] : result.reasons).toHaveLength(3)
  })

  test('drops control characters from guest text in a reason', () => {
    expect(check({tasks: ['vm-\u001b[31mred']})).toEqual({ok: false, reasons: ['scheduled task vm-[31mred is still registered']})
  })

  test('its Chrome path matches the Chrome that vm starts', () => {
    expect(EXPECTED_CHROME).toBe(CHROME_EXE)
  })
})

describe('parseGuestSnapshot', () => {
  test('reads the JSON the snapshot script prints, a lone item included', () => {
    expect(parseGuestSnapshot('{"tasks":"vm-1","processes":["a.exe"],"shares":null}')).toEqual({tasks: ['vm-1'], processes: ['a.exe'], shares: []})
  })

  test('refuses text that is not the snapshot shape', () => {
    expect(parseGuestSnapshot('not json')).toBeUndefined()
    expect(parseGuestSnapshot('{"tasks":[1]}')).toBeUndefined()
  })
})
