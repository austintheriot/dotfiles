import {describe, expect, test} from 'bun:test'
import {parseCpuUsers, saturationNote, type CpuUser} from './host-cpu'

const PS_TEXT = [
  '96048 479.5 /opt/homebrew/bin/magick',
  '  356 129.2 /System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine',
  '88802  25.5 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (Renderer)',
  '    1   0.0 /sbin/launchd',
  ''
].join('\n')

const user = (pid: number, percent: number, command: string): CpuUser => ({pid, percent, command})

describe('parseCpuUsers', () => {
  test('reads pid, CPU percent, and the program file name, including names with spaces', () => {
    expect(parseCpuUsers(PS_TEXT)).toEqual([
      user(96048, 479.5, 'magick'),
      user(356, 129.2, 'com.apple.Virtualization.VirtualMachine'),
      user(88802, 25.5, 'Google Chrome Helper (Renderer)'),
      user(1, 0, 'launchd')
    ])
  })

  test('skips a line that has no pid or no CPU percent', () => {
    expect(parseCpuUsers('garbage\n12 x /bin/zsh\n13 1.5\n')).toEqual([])
  })
})

describe('saturationNote', () => {
  const busy = [user(96048, 480, 'magick'), user(77986, 165, 'com.apple.Virtualization.VirtualMachine'), user(356, 130, 'com.apple.Virtualization.VirtualMachine'), user(413, 39, 'WindowServer'), user(1, 0, 'launchd')]

  test('names the use, the core count, and the three busiest processes when the host is at or over 85% of its cores', () => {
    const users = [...busy, user(5000, 40, 'node')]
    expect(saturationNote({cores: 10, users: [...users, user(6000, 0, 'idle')]})).toBe(
      'The Mac CPU is saturated: processes use 854% of 1000% (10 cores). The busiest: magick (pid 96048) 480%, com.apple.Virtualization.VirtualMachine (pid 77986) 165%, com.apple.Virtualization.VirtualMachine (pid 356) 130%. A guest on a saturated host boots many times slower. Free the CPU, then run the command again.'
    )
  })

  test('says nothing when the host has CPU to spare', () => {
    expect(saturationNote({cores: 10, users: busy})).toBeUndefined()
  })

  test('says nothing for an empty process list or zero cores', () => {
    expect(saturationNote({cores: 10, users: []})).toBeUndefined()
    expect(saturationNote({cores: 0, users: busy})).toBeUndefined()
  })
})
