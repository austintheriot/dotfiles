import {describe, expect, test} from 'bun:test'
import {join} from 'node:path'
import {EXIT, GUEST_CODE_OUT_OF_RANGE} from '../../config'
import {VmError} from '../../errors'
import {
  HEARTBEAT_MS,
  PRLCTL_EXEC_TIMEOUT_MS,
  LOST_RUN_EXIT,
  SCRIPT_POSTLUDE,
  SHARE_INBOX_DIR,
  START_DEADLINE_MS,
  SWEEP_CONFIRM_GAP_MS,
  SWEEP_EXITED_AGE_MS,
  SWEEP_HEARTBEAT_AGE_MS,
  VISIBILITY_DELAY_MS,
  commandScript,
  detachedCommandText,
  psLiteral,
  pwshCommandArgv,
  scriptPrelude,
  confirmedStaleRuns,
  elevatedMayRegister,
  exitRecordFrom,
  heartbeatAfterFailure,
  heartbeatStale,
  launcherExitCode,
  mapGuestExit,
  newRunId,
  nextStep,
  parseLauncherArgv,
  parseLauncherRecord,
  parseRunId,
  parseTaskRunIds,
  renderExitRecord,
  renderLauncherRecord,
  runFiles,
  runState,
  stopDecision,
  sweepable,
  taskFinished,
  watchHeartbeat,
  type RunId,
  type RunState
} from './exec-core'

const seededBytes = (seed: number) => {
  let state = seed >>> 0
  return (count: number): Uint8Array => {
    const bytes = new Uint8Array(count)
    for (let i = 0; i < count; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      bytes[i] = state >>> 24
    }
    return bytes
  }
}

const utf8 = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', {ignoreBOM: true}).decode(bytes)

const startsWith = (bytes: Uint8Array, prefix: Uint8Array) => bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte)
const endsWith = (bytes: Uint8Array, suffix: Uint8Array) => {
  const offset = bytes.length - suffix.length
  return offset >= 0 && suffix.every((byte, index) => bytes[offset + index] === byte)
}
const contains = (haystack: Uint8Array, needle: Uint8Array) => {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((byte, index) => haystack[i + index] === byte)) return true
  }
  return false
}

const CHECKOUT_PRELUDE = scriptPrelude('checkout')
const slotOf = (script: Uint8Array, prelude: Uint8Array = CHECKOUT_PRELUDE): Uint8Array => {
  expect(startsWith(script, prelude)).toBe(true)
  expect(endsWith(script, SCRIPT_POSTLUDE)).toBe(true)
  return script.slice(prelude.length, script.length - SCRIPT_POSTLUDE.length)
}

const runIdFor = (seed: number): RunId => newRunId(seededBytes(seed))

describe('pwshCommandArgv', () => {
  test('runs the script with pwsh 7 and no profile', () => {
    expect(pwshCommandArgv("Write-Output 'a'")).toEqual(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "Write-Output 'a'"])
  })

  test('refuses a script with a double quote, which the guest command line drops', () => {
    let caught: unknown
    try {
      pwshCommandArgv('Write-Output "a"')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(VmError)
    expect((caught as VmError).exitCode).toBe(EXIT.software)
    expect((caught as VmError).message).toContain('double quote')
  })
})

describe('run ids', () => {
  test('newRunId gives vm- plus 32 lowercase hex characters from the byte source', () => {
    const id = runIdFor(7)
    expect(id).toMatch(/^vm-[0-9a-f]{32}$/)
    expect(runIdFor(7)).toBe(id)
    expect(runIdFor(8)).not.toBe(id)
  })

  test('newRunId refuses a byte source that returns too few bytes', () => {
    expect(() => newRunId(() => new Uint8Array(15))).toThrow(VmError)
  })

  test('parseRunId accepts a new run id', () => {
    const id = runIdFor(11)
    expect(parseRunId(id)).toBe(id)
  })

  test('parseRunId rejects a path, an uppercase id, and a short id', () => {
    const id = runIdFor(12)
    expect(parseRunId('vm-../x')).toBeUndefined()
    expect(parseRunId(id.toUpperCase())).toBeUndefined()
    expect(parseRunId(`vm-${id.slice(3).toUpperCase()}`)).toBeUndefined()
    expect(parseRunId(id.slice(0, 34))).toBeUndefined()
    expect(parseRunId(`${id}\n`)).toBeUndefined()
    expect(parseRunId('')).toBeUndefined()
  })
})

describe('runFiles', () => {
  test('puts every run file under runs/<run-id> in the share', () => {
    const id = runIdFor(3)
    const dir = join('/share', 'runs', id)
    expect(runFiles('/share', id)).toEqual({
      dir,
      script: join(dir, 'cmd.ps1'),
      stdin: join(dir, 'stdin'),
      stdout: join(dir, 'stdout'),
      stderr: join(dir, 'stderr'),
      status: join(dir, 'status'),
      exit: join(dir, 'exit'),
      code: join(dir, 'code'),
      launcher: join(dir, 'launcher')
    })
  })
})

describe('commandScript', () => {
  const BOM = new Uint8Array([0xef, 0xbb, 0xbf])

  const seededText = (seed: number): string => {
    const next = seededBytes(seed)
    const pieces = ['a', ' ', '\n', '\r\n', "'", '"', '%PATH%', '$env:X', '`', '😀', 'ü', '日', '\t', '}', '#']
    return Array.from(next(40), byte => pieces[byte % pieces.length]).join('')
  }

  const cases: Record<string, string> = {
    'a cmd variable': 'echo %VAR%',
    'a PowerShell variable': 'Write-Output $env:X',
    'a single quote': "Write-Output 'it''s'",
    'a newline': 'one\ntwo\r\nthree',
    'an emoji': 'Write-Output 😀',
    '3 KB of text': 'x'.repeat(3 * 1024),
    'empty text': ''
  }

  test('both preludes start with the UTF-8 BOM', () => {
    expect(startsWith(scriptPrelude('checkout'), BOM)).toBe(true)
    expect(startsWith(scriptPrelude('home'), BOM)).toBe(true)
    expect(startsWith(SCRIPT_POSTLUDE, BOM)).toBe(false)
  })

  test('only the checkout prelude enters the guest worktree, and the home prelude stays in the profile folder', () => {
    expect(decode(scriptPrelude('checkout'))).toContain("Set-Location -LiteralPath (Join-Path $env:USERPROFILE 'wt')")
    expect(decode(scriptPrelude('home'))).toContain('Set-Location -LiteralPath $env:USERPROFILE')
    expect(decode(scriptPrelude('home'))).not.toContain("'wt'")
    expect(decode(scriptPrelude('home'))).not.toContain('the guest worktree is missing')
  })

  test('both preludes send Write-Warning to stderr and keep -WarningAction SilentlyContinue silent, because redirected pwsh writes warnings to stdout', () => {
    for (const cwd of ['checkout', 'home'] as const) {
      const prelude = decode(scriptPrelude(cwd))
      expect(prelude).toContain('function Write-Warning')
      expect(prelude).toContain('[Console]::Error.WriteLine("WARNING: $Message")')
      expect(prelude).toContain("$WarningPreference -in 'SilentlyContinue', 'Ignore'")
    }
  })

  test('a home script keeps the text byte-exact between the home prelude and the postlude', () => {
    expect(slotOf(commandScript({kind: 'text', text: 'Write-Output $env:X'}, 'home'), scriptPrelude('home'))).toEqual(utf8('Write-Output $env:X'))
  })

  for (const [name, text] of Object.entries(cases)) {
    test(`${name} survives byte-exact between the prelude and the postlude`, () => {
      expect(slotOf(commandScript({kind: 'text', text}, 'checkout'))).toEqual(utf8(text))
    })
  }

  test('seeded texts survive byte-exact between the prelude and the postlude', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const text = seededText(seed)
      expect(slotOf(commandScript({kind: 'text', text}, 'checkout'))).toEqual(utf8(text))
    }
  })

  test('the prelude and the postlude hold no user text and name no user', () => {
    const marker = 'user-marker-5f1c'
    const script = commandScript({kind: 'text', text: marker}, 'checkout')
    expect(script.length).toBe(CHECKOUT_PRELUDE.length + utf8(marker).length + SCRIPT_POSTLUDE.length)
    for (const fixed of [CHECKOUT_PRELUDE, scriptPrelude('home'), SCRIPT_POSTLUDE]) {
      expect(contains(fixed, utf8(marker))).toBe(false)
      expect(decode(fixed).toLowerCase()).not.toContain('c:\\users')
      expect(decode(fixed)).not.toContain('\\Users\\')
    }
  })

  test('the prelude ends a line and the postlude starts a new one, so the text cannot join them', () => {
    expect(CHECKOUT_PRELUDE.at(-1)).toBe(0x0a)
    expect(scriptPrelude('home').at(-1)).toBe(0x0a)
    expect(SCRIPT_POSTLUDE.at(0)).toBe(0x0a)
  })

  test('a script body holds one line that calls the inbox script, and nothing else', () => {
    const slotA = decode(slotOf(commandScript({kind: 'script', name: 'setup-a.ps1', args: []}, 'checkout')))
    const slotB = decode(slotOf(commandScript({kind: 'script', name: 'other_b.ps1', args: []}, 'checkout')))
    expect(slotA).toContain(SHARE_INBOX_DIR)
    expect(slotA.split('setup-a.ps1')).toHaveLength(2)
    expect(slotA.replace('setup-a.ps1', 'other_b.ps1')).toBe(slotB)
    expect(slotA).not.toMatch(/[\r\n]/)
  })

  test('script arguments follow the call as single-quoted literals', () => {
    const slot = decode(slotOf(commandScript({kind: 'script', name: 'cdp.ps1', args: ["it's", '$env:X', 'a\u2019b', '']}, 'checkout')))
    expect(slot.endsWith(" 'it''s' '$env:X' 'a\u2019\u2019b' ''")).toBe(true)
  })

  test('a script argument with a line break is refused, because the call is one line', () => {
    for (const arg of ['a\nb', 'a\rb']) {
      expect(() => commandScript({kind: 'script', name: 'x.ps1', args: [arg]}, 'checkout')).toThrow(VmError)
    }
  })

  test('a script name that is not a plain .ps1 file name is refused', () => {
    for (const name of ['', '../x.ps1', 'a\\b.ps1', "it's.ps1", 'x.txt', '.ps1', 'a b.ps1', 'x.ps1\n']) {
      expect(() => commandScript({kind: 'script', name, args: []}, 'checkout')).toThrow(VmError)
    }
  })
})

describe('timing constants', () => {
  test('the start deadline is above the visibility delay and at least 5 s', () => {
    expect(START_DEADLINE_MS).toBeGreaterThan(VISIBILITY_DELAY_MS)
    expect(START_DEADLINE_MS).toBeGreaterThanOrEqual(5000)
  })

  test('the sweep bound covers five missed heartbeats plus the visibility delay', () => {
    expect(SWEEP_HEARTBEAT_AGE_MS).toBe(5 * HEARTBEAT_MS + VISIBILITY_DELAY_MS)
  })
})

describe('runState', () => {
  const exitLine = renderExitRecord({guestCode: 3, stdoutBytes: 12, stderrBytes: 4})

  test('no status gives not-started', () => {
    expect(runState({status: undefined, exit: undefined})).toEqual({kind: 'not-started'})
  })

  test('status and no exit gives running', () => {
    expect(runState({status: 'started', exit: undefined})).toEqual({kind: 'running'})
  })

  test('a valid exit line gives exited with its byte counts', () => {
    expect(runState({status: 'started', exit: exitLine})).toEqual({kind: 'exited', record: {guestCode: 3, stdoutBytes: 12, stderrBytes: 4}})
  })

  test('renderExitRecord writes one JSON line', () => {
    expect(exitLine.endsWith('\n')).toBe(true)
    expect(exitLine.trimEnd()).not.toContain('\n')
    expect(JSON.parse(exitLine)).toEqual({code: 3, stdoutBytes: 12, stderrBytes: 4})
  })

  test('an exit record keeps a full 32-bit code, signed or unsigned', () => {
    for (const guestCode of [-1, 1603, 0xc0000005, -1073741819]) {
      const record = {guestCode, stdoutBytes: 0, stderrBytes: 0}
      expect(runState({status: 'started', exit: renderExitRecord(record)})).toEqual({kind: 'exited', record})
    }
  })

  test('an exit line with a missing count gives corrupt', () => {
    const state = runState({status: 'started', exit: '{"code":0,"stdoutBytes":5}\n'})
    expect(state.kind).toBe('corrupt')
  })

  test('an exit line that is not JSON, or holds a bad number, gives corrupt', () => {
    for (const exit of ['', '0 5 0 120', '{"code":1.5,"stdoutBytes":0,"stderrBytes":0}', '{"code":0,"stdoutBytes":-1,"stderrBytes":0}', '{"code":4294967296,"stdoutBytes":0,"stderrBytes":0}']) {
      expect(runState({status: 'started', exit}).kind).toBe('corrupt')
    }
  })
})

describe('mapGuestExit', () => {
  test('codes 0 to 124 pass through with no note', () => {
    expect(mapGuestExit(0)).toEqual({code: 0, note: undefined})
    expect(mapGuestExit(124)).toEqual({code: 124, note: undefined})
  })

  test('every other code exits 125 and names the guest code in decimal and hex', () => {
    expect(GUEST_CODE_OUT_OF_RANGE).toBe(125)
    expect(mapGuestExit(125)).toEqual({code: 125, note: 'vm: guest exit code 125 (0x7D)'})
    expect(mapGuestExit(255)).toEqual({code: 125, note: 'vm: guest exit code 255 (0xFF)'})
    expect(mapGuestExit(256)).toEqual({code: 125, note: 'vm: guest exit code 256 (0x100)'})
    expect(mapGuestExit(1603)).toEqual({code: 125, note: 'vm: guest exit code 1603 (0x643)'})
    expect(mapGuestExit(3010)).toEqual({code: 125, note: 'vm: guest exit code 3010 (0xBC2)'})
    expect(mapGuestExit(-1)).toEqual({code: 125, note: 'vm: guest exit code -1 (0xFFFFFFFF)'})
    expect(mapGuestExit(0xc0000005)).toEqual({code: 125, note: 'vm: guest exit code 3221225477 (0xC0000005)'})
    expect(mapGuestExit(-1073741819).note).toBe('vm: guest exit code -1073741819 (0xC0000005)')
  })
})

describe('nextStep', () => {
  const notStarted: RunState = {kind: 'not-started'}
  const running: RunState = {kind: 'running'}
  const exited: RunState = {kind: 'exited', record: {guestCode: 3, stdoutBytes: 0, stderrBytes: 0}}
  const base = {launcherReturned: true, attempts: 1, startDeadlinePassed: false, guestRebooted: false}

  test('no started after a host failure on attempt 1, before the start deadline, waits', () => {
    expect(nextStep({...base, state: notStarted})).toEqual({kind: 'wait'})
  })

  test('no started on attempt 1 after the start deadline retries', () => {
    expect(nextStep({...base, state: notStarted, startDeadlinePassed: true})).toEqual({kind: 'retry'})
  })

  test('no started on attempt 2 after the start deadline is lost', () => {
    const step = nextStep({...base, state: notStarted, attempts: 2, startDeadlinePassed: true})
    expect(step.kind).toBe('lost')
  })

  test('no started while the launcher call is still out waits', () => {
    expect(nextStep({...base, state: notStarted, launcherReturned: false, startDeadlinePassed: true})).toEqual({kind: 'wait'})
  })

  test('started with no exit waits, never retries, on any attempt', () => {
    expect(nextStep({...base, state: running})).toEqual({kind: 'wait'})
    expect(nextStep({...base, state: running, startDeadlinePassed: true})).toEqual({kind: 'wait'})
    expect(nextStep({...base, state: running, attempts: 2, startDeadlinePassed: true})).toEqual({kind: 'wait'})
  })

  test('started with no exit after a guest reboot is lost', () => {
    expect(nextStep({...base, state: running, guestRebooted: true}).kind).toBe('lost')
  })

  test('an exit file is done, whatever the launcher call says', () => {
    for (const launcherReturned of [true, false]) {
      expect(nextStep({...base, state: exited, launcherReturned})).toEqual({kind: 'done', mapping: {code: 3, note: undefined}})
    }
  })

  test('a corrupt exit file is lost with its reason', () => {
    expect(nextStep({...base, state: {kind: 'corrupt', reason: 'bad line'}})).toEqual({kind: 'lost', reason: expect.stringContaining('bad line')})
  })

  test('a lost run exits unavailable', () => {
    expect(LOST_RUN_EXIT).toBe(EXIT.unavailable)
  })
})

describe('sweepable', () => {
  const HOUR_MS = 60 * 60 * 1000
  const NOT_STARTED_BOUND_MS = PRLCTL_EXEC_TIMEOUT_MS + START_DEADLINE_MS + SWEEP_HEARTBEAT_AGE_MS

  test('the exited bound leaves the owning exec at least 10 minutes to read its output', () => {
    expect(SWEEP_EXITED_AGE_MS).toBeGreaterThanOrEqual(10 * 60 * 1000)
  })

  test('an exited run younger than the exited bound is not sweepable', () => {
    for (const exitAgeMs of [0, VISIBILITY_DELAY_MS, SWEEP_EXITED_AGE_MS]) expect(sweepable({kind: 'exited', exitAgeMs})).toBe(false)
  })

  test('an exited run older than the exited bound is sweepable', () => {
    expect(sweepable({kind: 'exited', exitAgeMs: SWEEP_EXITED_AGE_MS + 1})).toBe(true)
    expect(sweepable({kind: 'exited', exitAgeMs: HOUR_MS})).toBe(true)
  })

  test('a running run with a fresh heartbeat is not sweepable, even an hour after it started', () => {
    expect(sweepable({kind: 'running', heartbeatAgeMs: HEARTBEAT_MS})).toBe(false)
    expect(sweepable({kind: 'running', heartbeatAgeMs: SWEEP_HEARTBEAT_AGE_MS})).toBe(false)
  })

  test('a running run with a stale heartbeat is sweepable', () => {
    expect(sweepable({kind: 'running', heartbeatAgeMs: SWEEP_HEARTBEAT_AGE_MS + 1})).toBe(true)
    expect(sweepable({kind: 'running', heartbeatAgeMs: HOUR_MS})).toBe(true)
  })

  test('a run that has not started is not sweepable inside the start window', () => {
    for (const folderAgeMs of [0, START_DEADLINE_MS, NOT_STARTED_BOUND_MS]) expect(sweepable({kind: 'not-started', folderAgeMs})).toBe(false)
  })

  test('a run whose launcher call can still be out is not sweepable at 31 s', () => {
    expect(sweepable({kind: 'not-started', folderAgeMs: 31_000})).toBe(false)
    expect(sweepable({kind: 'not-started', folderAgeMs: PRLCTL_EXEC_TIMEOUT_MS + START_DEADLINE_MS})).toBe(false)
  })

  test('a run that never started is sweepable after the start window', () => {
    expect(sweepable({kind: 'not-started', folderAgeMs: NOT_STARTED_BOUND_MS + 1})).toBe(true)
  })

  test('an unknown age is never sweepable', () => {
    expect(sweepable({kind: 'exited', exitAgeMs: Number.NaN})).toBe(false)
    expect(sweepable({kind: 'running', heartbeatAgeMs: Number.NaN})).toBe(false)
    expect(sweepable({kind: 'not-started', folderAgeMs: Number.NaN})).toBe(false)
  })
})

describe('the launcher protocol', () => {
  const runId = newRunId(seededBytes(9))
  const shareRoot = '\\\\Mac\\vm-xfer\\pr-qa-7-win'

  test('parseLauncherArgv accepts the share root, a run id, and each mode', () => {
    for (const mode of ['standard', 'elevated', 'stop'] as const) {
      expect(parseLauncherArgv([shareRoot, runId, mode])).toEqual({ok: true, shareRoot, runId, mode})
    }
  })

  test('parseLauncherArgv refuses a bad run id, an unknown mode, a relative root, and extra arguments', () => {
    const refused = [[shareRoot, 'vm-../x', 'standard'], [shareRoot, runId, 'run'], ['share', runId, 'standard'], [shareRoot, runId, 'standard', 'extra'], [shareRoot, runId], []]
    for (const argv of refused) expect(parseLauncherArgv(argv).ok).toBe(false)
  })

  test('the full process exit code wins over the code file and the spawn code', () => {
    expect(launcherExitCode({processCode: 1603, codeFile: undefined, spawnCode: 1603 & 0xff})).toEqual({guestCode: 1603, truncated: false})
    expect(launcherExitCode({processCode: 0xc0000005, codeFile: '7', spawnCode: 5})).toEqual({guestCode: 0xc0000005, truncated: false})
  })

  test('the code file is the fallback when the process code is unknown', () => {
    expect(launcherExitCode({processCode: undefined, codeFile: '256', spawnCode: 0})).toEqual({guestCode: 256, truncated: false})
    expect(launcherExitCode({processCode: undefined, codeFile: '-1073741819\r\n', spawnCode: 5})).toEqual({guestCode: -1073741819, truncated: false})
  })

  test('the 8-bit spawn code is the last fallback, and it is marked truncated', () => {
    for (const codeFile of [undefined, '', 'twelve', '1.5', '99999999999']) {
      expect(launcherExitCode({processCode: undefined, codeFile, spawnCode: 44})).toEqual({guestCode: 44, truncated: true})
    }
  })

  test('a truncated exit record survives the exit file', () => {
    const record = {guestCode: 44, stdoutBytes: 1, stderrBytes: 2, truncated: true} as const
    expect(runState({status: 'started', exit: renderExitRecord(record)})).toEqual({kind: 'exited', record})
  })

  test('a heartbeat write that fails because the run folder is gone ends the launcher', () => {
    expect(heartbeatAfterFailure({errorCode: 'ENOENT', runFolderExists: false})).toBe('exit')
  })

  test('any other heartbeat write failure is retried at the next heartbeat', () => {
    expect(heartbeatAfterFailure({errorCode: 'EBUSY', runFolderExists: true})).toBe('retry')
    expect(heartbeatAfterFailure({errorCode: 'EIO', runFolderExists: false})).toBe('retry')
    expect(heartbeatAfterFailure({errorCode: 'ENOENT', runFolderExists: true})).toBe('retry')
    expect(heartbeatAfterFailure({errorCode: undefined, runFolderExists: false})).toBe('retry')
  })

  test('a scheduled task is finished when its run has an exit file or no run folder', () => {
    expect(taskFinished({exitExists: true, dirExists: true})).toBe(true)
    expect(taskFinished({exitExists: false, dirExists: false})).toBe(true)
    expect(taskFinished({exitExists: false, dirExists: true})).toBe(false)
  })

  test('the elevated launcher registers a task only for a run folder with no status', () => {
    expect(elevatedMayRegister({dirExists: true, statusExists: false})).toBe(true)
    expect(elevatedMayRegister({dirExists: true, statusExists: true})).toBe(false)
    expect(elevatedMayRegister({dirExists: false, statusExists: false})).toBe(false)
  })

  test('the exit record carries the truncated mark only for a truncated code', () => {
    const sizes = {stdoutBytes: 3, stderrBytes: 4}
    expect(exitRecordFrom({guestCode: 1603, truncated: false}, sizes)).toEqual({guestCode: 1603, stdoutBytes: 3, stderrBytes: 4})
    expect(exitRecordFrom({guestCode: 67, truncated: true}, sizes)).toEqual({guestCode: 67, stdoutBytes: 3, stderrBytes: 4, truncated: true})
  })

  test('parseTaskRunIds keeps only scheduled tasks named by a run id', () => {
    const other = newRunId(seededBytes(10))
    const csv = [`"\\${runId}","N/A","Ready"`, '"\\Microsoft\\Windows\\Defrag","N/A","Ready"', `"\\${other}","N/A","Running"`, '', `"\\vm-nothex","N/A","Ready"`].join('\r\n')
    expect(parseTaskRunIds(csv)).toEqual([runId, other])
  })
})

describe('watchHeartbeat', () => {
  const polls = (statusMs: number, times: readonly number[]) =>
    times.reduce<ReturnType<typeof watchHeartbeat>>((watch, now) => watchHeartbeat(watch, statusMs, now), undefined)

  test('a heartbeat unchanged across the bound of steady polling is stale', () => {
    const times = Array.from({length: 220}, (_, i) => 1000 + i * 50)
    const last = times.at(-1) ?? 0
    expect(heartbeatStale(polls(0, times), last)).toBe(true)
  })

  test('a heartbeat that is hours old on the first poll is not stale', () => {
    expect(heartbeatStale(polls(0, [10_000_000]), 10_000_000)).toBe(false)
  })

  test('one poll after a long gap is not evidence, and the watch starts again', () => {
    const before = Array.from({length: 100}, (_, i) => i * 50)
    const gapEnd = 4 * 3_600_000
    const watch = polls(0, [...before, gapEnd, gapEnd + 50])
    expect(heartbeatStale(watch, gapEnd + 50)).toBe(false)
    expect(watch?.seenSince).toBe(gapEnd)
  })

  test('a changed heartbeat starts the watch again', () => {
    const watch = watchHeartbeat(watchHeartbeat(undefined, 0, 0), 2000, 50)
    expect(watch?.seenSince).toBe(50)
    expect(heartbeatStale(watch, 50 + SWEEP_HEARTBEAT_AGE_MS)).toBe(false)
  })

  test('no status gives no watch', () => {
    expect(watchHeartbeat(watchHeartbeat(undefined, 0, 0), undefined, 50)).toBeUndefined()
    expect(heartbeatStale(undefined, 1e12)).toBe(false)
  })
})

describe('the launcher record and stop', () => {
  const record = {pid: 4242, creationTime: '133420000000000000'}

  test('a launcher record survives its file', () => {
    expect(parseLauncherRecord(renderLauncherRecord(record))).toEqual(record)
    for (const text of [undefined, '', '{"pid":"x","creationTime":"1"}', '{"pid":1}', '{"pid":-1,"creationTime":"1"}', '{"pid":1,"creationTime":"1.5"}']) {
      expect(parseLauncherRecord(text)).toBeUndefined()
    }
  })

  test('stop ends a run whose launcher record matches', () => {
    expect(stopDecision(record, {creationTime: record.creationTime})).toEqual({kind: 'terminate', pid: 4242})
  })

  test('stop does nothing for a reused PID', () => {
    expect(stopDecision(record, {creationTime: '133420000000000001'}).kind).toBe('nothing')
    expect(stopDecision(record, undefined).kind).toBe('nothing')
  })

  test('stop does nothing when the launcher record is missing', () => {
    expect(stopDecision(undefined, {creationTime: record.creationTime}).kind).toBe('nothing')
  })
})

describe('confirmedStaleRuns', () => {
  const [first, second] = [newRunId(seededBytes(21)), newRunId(seededBytes(22))]
  const looks = (statusA: number | undefined, statusB: number | undefined) => [
    {runId: first, statusMs: statusA},
    {runId: second, statusMs: statusB}
  ]

  test('a run whose status time stays the same across two looks far enough apart is confirmed', () => {
    expect(confirmedStaleRuns({at: 0, runs: looks(5, 5)}, {at: SWEEP_CONFIRM_GAP_MS, runs: looks(5, 9), vmRunning: true})).toEqual([first])
  })

  test('looks closer than the confirm gap confirm nothing', () => {
    expect(confirmedStaleRuns({at: 0, runs: looks(5, 5)}, {at: SWEEP_CONFIRM_GAP_MS - 1, runs: looks(5, 5), vmRunning: true})).toEqual([])
  })

  test('the confirm gap outlasts the 7 s guest stall measured after a resume, plus one heartbeat', () => {
    expect(SWEEP_CONFIRM_GAP_MS).toBe(Math.max(2 * HEARTBEAT_MS, 10_000))
    expect(confirmedStaleRuns({at: 0, runs: looks(5, 5)}, {at: 8000, runs: looks(5, 5), vmRunning: true})).toEqual([])
  })

  test('a VM that is not running at the second look confirms nothing', () => {
    expect(confirmedStaleRuns({at: 0, runs: looks(5, 5)}, {at: 10 * HEARTBEAT_MS, runs: looks(5, 5), vmRunning: false})).toEqual([])
  })

  test('a run that wrote an exit file or lost its status since the first look is not confirmed', () => {
    expect(confirmedStaleRuns({at: 0, runs: looks(5, 5)}, {at: 10 * HEARTBEAT_MS, runs: looks(undefined, 5), vmRunning: true})).toEqual([second])
    expect(confirmedStaleRuns({at: 0, runs: looks(5, 5)}, {at: 10 * HEARTBEAT_MS, runs: [], vmRunning: true})).toEqual([])
  })
})

describe('psLiteral', () => {
  test('wraps text in single quotes and doubles every quote character PowerShell ends a literal at', () => {
    expect(psLiteral("it's")).toBe("'it''s'")
    expect(psLiteral('a\u2018b\u2019c\u201Ad\u201Be')).toBe("'a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be'")
  })

  test('leaves dollar signs, backticks, and double quotes as text', () => {
    expect(psLiteral('$env:NPM_TOKEN `n "x" $(whoami)')).toBe("'$env:NPM_TOKEN `n \"x\" $(whoami)'")
  })
})

describe('detachedCommandText', () => {
  test('starts the command line from a scheduled task in the desktop session and prints where its output goes', () => {
    const text = detachedCommandText({kind: 'text', text: 'Start-Process notepad'}, 'r1')
    expect(text).toContain("vm\\detached")
    expect(text).toContain('-LogonType Interactive')
    expect(text).toContain('-RunLevel Limited')
    expect(text).toContain("'vm-detached-r1'")
    expect(text).toContain('-WindowStyle Hidden')
    expect(text).toContain('Start-ScheduledTask')
    expect(text).toContain("'detached: '")
    expect(text).toContain("'r1.log'")
  })

  test('the task writes its output into the share, so the log lives on the host and outlives the VM', () => {
    const text = detachedCommandText({kind: 'text', text: 'Start-Process notepad'}, 'r1')
    expect(text).toContain("Join-Path $PSScriptRoot '..\\..\\detached'")
    expect(text).toContain('-VmLog')
    expect(text).toContain('Out-File -LiteralPath $VmLog')
  })

  test('the command line reaches the task file as one PowerShell literal, never as code in the outer script', () => {
    const text = detachedCommandText({kind: 'text', text: "Write-Output 'hi'; $env:X"}, 'r2')
    const value = text.split(' -Value ')[1] ?? ''
    expect(value.startsWith("'param($VmLog) & { try { Write-Output ''hi''; $env:X }")).toBe(true)
  })

  test('the task unregisters itself when its command ends, even after a failure', () => {
    const text = detachedCommandText({kind: 'text', text: 'exit 3'}, 'r3')
    expect(text).toContain('finally')
    expect(text).toContain('Unregister-ScheduledTask')
  })

  test('a detached script runs from a copy taken at detach time, with its arguments', () => {
    const text = detachedCommandText({kind: 'script', name: 'launch.ps1', args: ["it's"]}, 'r4')
    expect(text).toContain("Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\\..\\inbox\\launch.ps1')")
    expect(text).toContain("r4-launch.ps1")
    expect(text).toContain("''it''''s''")
  })

  test('a run id that is not plain is refused', () => {
    expect(() => detachedCommandText({kind: 'text', text: 'x'}, "r'1")).toThrow(VmError)
  })
})
