import {describe, expect, test} from 'bun:test'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {MIC_CHECK_TIMEOUT_MS, MIC_POLL_SECONDS} from '../time-bounds'
import {audioSetup, BLACKHOLE_DRIVER, driverOutcome, MISSING_DRIVER_EXIT, MOVE_DRIVER_SCRIPT, moveDriverCommand, type DriverDir} from './audio'

describe('audioSetup', () => {
  test('parks the loopback driver and grants nothing by default', () => {
    expect(audioSetup({mic: 'none', access: 'prompt'}, true)).toEqual({driver: 'HAL.disabled', grantMic: false})
  })

  test('connects the loopback driver for --mic loopback', () => {
    expect(audioSetup({mic: 'loopback', access: 'prompt'}, true)).toEqual({driver: 'HAL', grantMic: false})
  })

  test('grants microphone access on a fresh clone for --mic-access granted', () => {
    expect(audioSetup({mic: 'loopback', access: 'granted'}, true)).toEqual({driver: 'HAL', grantMic: true})
    expect(audioSetup({mic: 'none', access: 'granted'}, true)).toEqual({driver: 'HAL.disabled', grantMic: true})
  })

  test('does not grant again on a restart, because the clone keeps its TCC rows', () => {
    expect(audioSetup({mic: 'loopback', access: 'granted'}, false)).toEqual({driver: 'HAL', grantMic: false})
  })

  test('refuses the host microphone with 64, because the mac VM runs without audio', () => {
    const error = vmErrorFrom(() => audioSetup({mic: 'host', access: 'prompt'}, true))
    expect(error.exitCode).toBe(EXIT.usage)
  })
})

type Run = {code: number; stdout: string}

function withPluginRoot(body: (root: string, move: (to: DriverDir) => Run) => void): void {
  const root = mkdtempSync(join(tmpdir(), "vm-audio plug-ins 'x'-"))
  const move = (to: DriverDir): Run => {
    const result = Bun.spawnSync(['zsh', '-c', MOVE_DRIVER_SCRIPT, 'zsh', root, to])
    return {code: result.exitCode, stdout: result.stdout.toString().trim()}
  }
  try {
    body(root, move)
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

const AGES = {old: new Date('2026-01-01T00:00:00Z'), new: new Date('2026-06-01T00:00:00Z')}

const plantDriver = (root: string, dir: DriverDir, content = 'plist'): void => {
  const plist = join(root, dir, BLACKHOLE_DRIVER, 'Contents', 'Info.plist')
  mkdirSync(join(root, dir, BLACKHOLE_DRIVER, 'Contents'), {recursive: true})
  writeFileSync(plist, content)
  if (content === 'old' || content === 'new') utimesSync(plist, AGES[content], AGES[content])
}

const driverIn = (root: string, dir: DriverDir): boolean => existsSync(join(root, dir, BLACKHOLE_DRIVER, 'Contents', 'Info.plist'))

describe('MOVE_DRIVER_SCRIPT', () => {
  test('parks a connected driver and says it moved it', () =>
    withPluginRoot((root, move) => {
      plantDriver(root, 'HAL')
      expect(move('HAL.disabled')).toEqual({code: 0, stdout: 'moved'})
      expect([driverIn(root, 'HAL'), driverIn(root, 'HAL.disabled')]).toEqual([false, true])
    }))

  test('connects a parked driver and says it moved it', () =>
    withPluginRoot((root, move) => {
      plantDriver(root, 'HAL.disabled')
      expect(move('HAL')).toEqual({code: 0, stdout: 'moved'})
      expect([driverIn(root, 'HAL'), driverIn(root, 'HAL.disabled')]).toEqual([true, false])
    }))

  test('keeps a driver that is already in place', () =>
    withPluginRoot((root, move) => {
      plantDriver(root, 'HAL.disabled')
      expect(move('HAL.disabled')).toEqual({code: 0, stdout: 'kept'})
      expect(driverIn(root, 'HAL.disabled')).toBe(true)
    }))

  for (const [to, newer, kept] of [
    ['HAL', 'HAL', 'new'],
    ['HAL', 'HAL.disabled', 'new'],
    ['HAL.disabled', 'HAL', 'new'],
    ['HAL.disabled', 'HAL.disabled', 'new']
  ] as const) {
    test(`with a copy in both directories, moving to ${to} keeps the newer copy, here the one in ${newer}`, () =>
      withPluginRoot((root, move) => {
        plantDriver(root, 'HAL', newer === 'HAL' ? 'new' : 'old')
        plantDriver(root, 'HAL.disabled', newer === 'HAL.disabled' ? 'new' : 'old')
        expect(move(to)).toEqual({code: 0, stdout: 'moved'})
        const other: DriverDir = to === 'HAL' ? 'HAL.disabled' : 'HAL'
        expect([driverIn(root, to), driverIn(root, other)]).toEqual([true, false])
        expect(readFileSync(join(root, to, BLACKHOLE_DRIVER, 'Contents', 'Info.plist'), 'utf8')).toBe(kept)
      }))
  }

  test('with two copies of the same age, keeps the copy in HAL, which brew wrote', () =>
    withPluginRoot((root, move) => {
      plantDriver(root, 'HAL', 'brew')
      plantDriver(root, 'HAL.disabled', 'parked')
      const sameTime = new Date('2026-10-01T00:00:00Z')
      for (const dir of ['HAL', 'HAL.disabled'] as const) utimesSync(join(root, dir, BLACKHOLE_DRIVER, 'Contents', 'Info.plist'), sameTime, sameTime)
      expect(move('HAL.disabled').code).toBe(0)
      expect(readFileSync(join(root, 'HAL.disabled', BLACKHOLE_DRIVER, 'Contents', 'Info.plist'), 'utf8')).toBe('brew')
    }))

  test('exits with the missing-driver code when neither directory holds the driver', () =>
    withPluginRoot((_root, move) => {
      expect(move('HAL').code).toBe(MISSING_DRIVER_EXIT)
      expect(move('HAL.disabled').code).toBe(MISSING_DRIVER_EXIT)
    }))
})

describe('moveDriverCommand', () => {
  test('passes the script and a hostile plug-in root through sudo zsh -c as single arguments', () =>
    withPluginRoot(root => {
      const bin = mkdtempSync(join(tmpdir(), 'vm-audio-bin-'))
      try {
        writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n')
        chmodSync(join(bin, 'sudo'), 0o755)
        plantDriver(root, 'HAL.disabled')
        const result = Bun.spawnSync(['zsh', '-c', moveDriverCommand('HAL', root)], {env: {...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`}})
        expect([result.exitCode, result.stdout.toString().trim()]).toEqual([0, 'moved'])
        expect(driverIn(root, 'HAL')).toBe(true)
      } finally {
        rmSync(bin, {recursive: true, force: true})
      }
    }))
})

describe('driverOutcome', () => {
  const ran = (code: number, stdout = '', timedOut = false) => ({code, stdout, stderr: '', timedOut})

  for (const [to, result, expected] of [
    ['HAL', ran(0, 'moved\n'), {kind: 'check', restartCoreAudio: true}],
    ['HAL', ran(0, 'kept\n'), {kind: 'check', restartCoreAudio: false}],
    ['HAL.disabled', ran(0, 'moved\n'), {kind: 'check', restartCoreAudio: true}],
    ['HAL.disabled', ran(0, 'kept\n'), {kind: 'check', restartCoreAudio: false}],
    ['HAL.disabled', ran(MISSING_DRIVER_EXIT), {kind: 'absent'}],
    ['HAL', ran(MISSING_DRIVER_EXIT), {kind: 'fail', exitCode: EXIT.noInput, reason: 'missing-driver'}],
    ['HAL', ran(1), {kind: 'fail', exitCode: EXIT.unavailable, reason: 'move-failed'}],
    ['HAL.disabled', ran(1), {kind: 'fail', exitCode: EXIT.unavailable, reason: 'move-failed'}],
    ['HAL', ran(MISSING_DRIVER_EXIT, '', true), {kind: 'fail', exitCode: EXIT.unavailable, reason: 'move-failed'}]
  ] as const) {
    test(`moving to ${to} with exit ${result.code}${result.timedOut ? ' after the time bound' : ''} and output ${JSON.stringify(result.stdout.trim())} gives ${expected.kind}`, () => {
      expect(driverOutcome(to, result)).toEqual(expected)
    })
  }
})

describe('the device poll', () => {
  test('ends at least 10 s before its time bound, so a slow last system_profiler call still reports the device state', () => {
    expect(MIC_POLL_SECONDS * 1000 + 10_000).toBeLessThanOrEqual(MIC_CHECK_TIMEOUT_MS)
  })
})
