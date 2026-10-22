import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {audioSetup, BLACKHOLE_DRIVER, MISSING_DRIVER_EXIT, MOVE_DRIVER_SCRIPT, type DriverDir} from './audio'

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

const plantDriver = (root: string, dir: DriverDir): void => {
  mkdirSync(join(root, dir, BLACKHOLE_DRIVER, 'Contents'), {recursive: true})
  writeFileSync(join(root, dir, BLACKHOLE_DRIVER, 'Contents', 'Info.plist'), 'plist')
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

  test('replaces a stale parked copy when an upgrade put a new driver in HAL', () =>
    withPluginRoot((root, move) => {
      plantDriver(root, 'HAL.disabled')
      plantDriver(root, 'HAL')
      writeFileSync(join(root, 'HAL', BLACKHOLE_DRIVER, 'Contents', 'Info.plist'), 'new')
      expect(move('HAL.disabled')).toEqual({code: 0, stdout: 'moved'})
      expect(driverIn(root, 'HAL')).toBe(false)
      expect(Bun.file(join(root, 'HAL.disabled', BLACKHOLE_DRIVER, 'Contents', 'Info.plist')).size).toBe(3)
    }))

  test('exits with the missing-driver code when neither directory holds the driver', () =>
    withPluginRoot((_root, move) => {
      expect(move('HAL').code).toBe(MISSING_DRIVER_EXIT)
      expect(move('HAL.disabled').code).toBe(MISSING_DRIVER_EXIT)
    }))
})
