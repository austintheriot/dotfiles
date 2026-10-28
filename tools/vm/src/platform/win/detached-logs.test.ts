import {expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {keepDetachedLogs} from './detached-logs'

function logWorld() {
  const root = mkdtempSync(join(tmpdir(), 'vm-detached-logs-'))
  const share = join(root, 'share', 'detached')
  const keep = join(root, 'logs', 'pr-qa-7-win-detached')
  mkdirSync(share, {recursive: true})
  return {share, keep, cleanup: () => rmSync(root, {recursive: true, force: true})}
}

test('moves each detached log out of the share into the kept folder, readable by the owner only', () => {
  const world = logWorld()
  try {
    writeFileSync(join(world.share, 'ab12cd34.log'), 'app started\n')
    expect(keepDetachedLogs(world.share, world.keep)).toEqual({kept: ['ab12cd34.log'], skipped: []})
    expect(readFileSync(join(world.keep, 'ab12cd34.log'), 'utf8')).toBe('app started\n')
    expect(existsSync(join(world.share, 'ab12cd34.log'))).toBe(false)
    expect(statSync(world.keep).mode & 0o777).toBe(0o700)
  } finally {
    world.cleanup()
  }
})

test('a later VM with the same name adds its logs beside the earlier ones', () => {
  const world = logWorld()
  try {
    mkdirSync(world.keep, {recursive: true})
    writeFileSync(join(world.keep, 'old00000.log'), 'earlier run\n')
    writeFileSync(join(world.share, 'new11111.log'), 'later run\n')
    keepDetachedLogs(world.share, world.keep)
    expect(readFileSync(join(world.keep, 'old00000.log'), 'utf8')).toBe('earlier run\n')
    expect(readFileSync(join(world.keep, 'new11111.log'), 'utf8')).toBe('later run\n')
  } finally {
    world.cleanup()
  }
})

test('the guest writes the share, so a link, a non-log file, or a name already kept is skipped and not followed', () => {
  const world = logWorld()
  try {
    mkdirSync(world.keep, {recursive: true})
    writeFileSync(join(world.keep, 'same0000.log'), 'kept first\n')
    writeFileSync(join(world.share, 'same0000.log'), 'second copy\n')
    symlinkSync('/etc/hosts', join(world.share, 'link0000.log'))
    writeFileSync(join(world.share, 'notes.txt'), 'x')
    expect(keepDetachedLogs(world.share, world.keep)).toEqual({kept: [], skipped: ['link0000.log', 'notes.txt', 'same0000.log']})
    expect(readFileSync(join(world.keep, 'same0000.log'), 'utf8')).toBe('kept first\n')
    expect(existsSync(join(world.keep, 'link0000.log'))).toBe(false)
  } finally {
    world.cleanup()
  }
})

test('a share with no detached folder keeps nothing and creates nothing', () => {
  const world = logWorld()
  try {
    rmSync(world.share, {recursive: true})
    expect(keepDetachedLogs(world.share, world.keep)).toEqual({kept: [], skipped: []})
    expect(existsSync(world.keep)).toBe(false)
  } finally {
    world.cleanup()
  }
})
