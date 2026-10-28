import {afterEach, beforeEach, describe, expect, spyOn, test} from 'bun:test'
import {copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {z} from 'zod'
import {EXIT} from '../../config'
import {createInbox, withInboxFile} from '../../host-files'
import {vmErrorFrom} from '../../test-support/vm-error'
import {LAUNCHER_PATH} from './exec'
import {GUEST_PWSH_PATH} from './exec-core'
import {FAKE_EFFECTS_FILE, fakePrlctl, fakeTime, fakeVm, launcherModel, memoryGuest, type FakeCommand, type FakeCommandCall, type FakeShare, type GuestProgram, type GuestServer} from './fake-prlctl'
import {CHECKOUT_SCRIPT, PROBE_SCRIPT, PULL_SCRIPT, PUSH_SCRIPT, SYNC_SCRIPT, createWinGuest, type WinGuestDeps} from './guest'
import {ReaderClosedError} from './exec'
import type {ExecIo} from '../types'
import type {HostStdio} from './chrome'
import {RELAY_TOOL_PATH, SESSION_TOOL_PATH, type RelayService} from './relay'
import {BROWSER_SERVER_EXIT_GRACE_MS, parseRelayArgv, parseSessionArgv} from './relay-core'
import {BROWSER_RELAY_CLOSE_TIMEOUT_MS} from './chrome'
import {actedLine, helloLine, parseEventsLine, sendInputEvents, type SendInputEvent} from './input-core'
import {fileShareFiles} from './share'

const VM = 'pr-qa-1-win'
const GUEST_PROFILE = 'C:\\Users\\qa'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vm-win-guest-'))
})

afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

const pushArgs = z.object({source: z.string(), dir: z.string(), relative: z.boolean(), name: z.string(), size: z.number()})
const pullArgs = z.object({path: z.string(), relative: z.boolean(), targetDir: z.string()})
const checkoutArgs = z.object({archive: z.string()})

const stdinJson = (call: FakeCommandCall): unknown => JSON.parse(new TextDecoder().decode(call.stdin ?? new Uint8Array()))

const countingBytes = () => {
  const state = {call: 0}
  return (count: number): Uint8Array => {
    state.call += 1
    return Uint8Array.from({length: count}, (_, index) => (state.call * 31 + index) & 0xff)
  }
}

type GuestOverrides = {
  pushStdout?: (printed: string) => string
  pull?: (args: z.infer<typeof pullArgs>, targetDir: string) => FakeCommand
  afterCheckout?: (archive: string) => void
  other?: (call: FakeCommandCall) => FakeCommand
}

// A model of the guest side of each script: the user profile is a host folder, and the share UNC maps to the share folder.
function guestFiles(share: FakeShare, profile: string, overrides: GuestOverrides) {
  const fromUnc = (unc: string): string => {
    if (!unc.startsWith(`${share.guestUnc}\\`)) throw new Error(`the fake guest only reaches the share, not ${unc}`)
    return join(share.hostDir, ...unc.slice(share.guestUnc.length + 1).split('\\'))
  }
  const fromProfile = (relative: boolean, path: string): string => {
    if (!relative) throw new Error(`the fake guest only models paths under the profile, not ${path}`)
    return join(profile, ...path.split('\\'))
  }

  const push = (call: FakeCommandCall): FakeCommand => {
    const args = pushArgs.parse(stdinJson(call))
    const dir = fromProfile(args.relative, args.dir)
    mkdirSync(dir, {recursive: true})
    copyFileSync(fromUnc(args.source), join(dir, args.name))
    if (statSync(join(dir, args.name)).size !== args.size) return {code: EXIT.ioErr, stderr: 'vm: size mismatch\n'}
    const printed = `${GUEST_PROFILE}\\${args.dir}\\${args.name}`
    return {code: 0, stdout: overrides.pushStdout?.(printed) ?? printed}
  }

  const pull = (call: FakeCommandCall): FakeCommand => {
    const args = pullArgs.parse(stdinJson(call))
    const targetDir = fromUnc(args.targetDir)
    if (overrides.pull !== undefined) return overrides.pull(args, targetDir)
    const source = fromProfile(args.relative, args.path)
    if (!existsSync(source)) return {code: EXIT.noInput, stderr: `vm: no file ${args.path} in the guest\n`}
    mkdirSync(targetDir, {recursive: true})
    copyFileSync(source, join(targetDir, 'file'))
    return {code: 0, stdout: `${statSync(source).size}`}
  }

  const checkout = (call: FakeCommandCall): FakeCommand => {
    const args = checkoutArgs.parse(stdinJson(call))
    const worktree = join(profile, 'wt')
    if (!existsSync(worktree)) return {code: EXIT.noInput, stderr: 'vm: the guest worktree is missing\n'}
    for (const entry of readdirSync(worktree)) rmSync(join(worktree, entry), {recursive: true, force: true})
    const extracted = Bun.spawnSync(['tar', '-xf', fromUnc(args.archive), '-C', worktree])
    overrides.afterCheckout?.(fromUnc(args.archive))
    return {code: extracted.exitCode ?? 1, stderr: extracted.stderr.toString()}
  }

  return (call: FakeCommandCall): FakeCommand => {
    if (call.body === PUSH_SCRIPT) return push(call)
    if (call.body === PULL_SCRIPT) return pull(call)
    if (call.body === CHECKOUT_SCRIPT) return checkout(call)
    return overrides.other?.(call) ?? {code: 1, stderr: 'the fake guest has no model for this script\n'}
  }
}

type WorldExtras = {
  programs?: Readonly<Record<string, GuestProgram>>
  servers?: Readonly<Record<string, GuestServer>>
  hostStdio?: HostStdio
  runCdpForward?: WinGuestDeps['runCdpForward']
  worktree?: boolean
  execIo?: Partial<ExecIo>
  state?: 'running' | 'stopped'
}

const closedInput = (): ReadableStream<Uint8Array> => new ReadableStream({start: controller => controller.close()})
const NO_STDIO: HostStdio = {input: closedInput, output: () => new WritableStream()}

function makeWorld(overrides: GuestOverrides = {}, extras: WorldExtras = {}) {
  const xferRoot = join(root, 'xfer')
  const share = {hostDir: join(xferRoot, VM), guestUnc: `\\\\Mac\\vm-xfer\\${VM}`}
  const profile = join(root, 'guest-profile')
  const pullRoot = join(root, 'pull')
  mkdirSync(share.hostDir, {recursive: true})
  if (extras.worktree !== false) mkdirSync(join(profile, 'wt'), {recursive: true})
  const warnings: string[] = []
  const time = fakeTime(Date.now())
  const model = launcherModel({time, shares: [share], commands: guestFiles(share, profile, overrides), ...(extras.worktree === undefined ? {} : {worktree: extras.worktree})})
  const execOutput = {stdout: [] as number[], stderr: [] as number[], closed: 0}
  const vm = fakeVm({name: VM, state: extras.state ?? 'running'})
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {[LAUNCHER_PATH]: model.program, ...extras.programs}, servers: extras.servers ?? {}})})
  const guest = createWinGuest({
    prlctl,
    files: fileShareFiles(xferRoot),
    clock: time.clock,
    randomBytes: countingBytes(),
    sleepSync: time.sleepSync,
    sleep: time.sleep,
    openExecIo: async () => ({
      stdin: undefined,
      stdout: bytes => void execOutput.stdout.push(...bytes),
      stderr: bytes => void execOutput.stderr.push(...bytes),
      signal: new AbortController().signal,
      close: () => void (execOutput.closed += 1),
      ...extras.execIo
    }),
    tools: () => [],
    uuidOf: () => vm.uuid,
    shareFor: () => share,
    warn: line => void warnings.push(line),
    hostStdio: extras.hostStdio ?? NO_STDIO,
    runCdpForward: extras.runCdpForward ?? (() => ({kind: 'exited', code: EXIT.software, stderr: 'the test gave no cdp-forward\n'}))
  })

  const inboxFile = (name: string, bytes: string) => {
    const inbox = createInbox(VM, pullRoot)
    writeFileSync(join(inbox, name), bytes)
    return inbox
  }
  const push = (name: string, guestDir?: string) => withInboxFile(VM, name, pullRoot, file => guest.push(VM, file, guestDir))
  const pullTo = (guestPath: string, hostPath: string) => {
    const fd = openSync(hostPath, 'a')
    try {
      return guest.pull(VM, guestPath, fd)
    } finally {
      closeSync(fd)
    }
  }
  const shareEntries = (): string[] => readdirSync(share.hostDir, {recursive: true}).map(String).filter(entry => !entry.startsWith('runs') && entry !== FAKE_EFFECTS_FILE)
  const guestRuns = (): number => (existsSync(join(share.hostDir, FAKE_EFFECTS_FILE)) ? readFileSync(join(share.hostDir, FAKE_EFFECTS_FILE), 'utf8').split('\n').filter(line => line !== '').length : 0)

  const execText = () => ({stdout: new TextDecoder().decode(Uint8Array.from(execOutput.stdout)), stderr: new TextDecoder().decode(Uint8Array.from(execOutput.stderr)), closed: execOutput.closed})

  return {guest, vm, share, profile, pullRoot, inboxFile, push, pullTo, shareEntries, guestRuns, warnings, execText}
}

function gitCheckout(files: Record<string, string>): string {
  const checkout = mkdtempSync(join(root, 'checkout-'))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(checkout, path, '..'), {recursive: true})
    writeFileSync(join(checkout, path), content)
  }
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', '-C', checkout, ...args], {env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}})
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`)
  }
  git('init', '-q')
  git('add', '--', ...Object.keys(files))
  return checkout
}

describe('push', () => {
  test('push copies only from the inbox and prints the guest path', () => {
    const world = makeWorld()
    world.inboxFile('notes.txt', 'hello from the host\n')

    const printed = world.push('notes.txt')

    expect(printed).toBe(`${GUEST_PROFILE}\\xfer\\notes.txt`)
    expect(readFileSync(join(world.profile, 'xfer', 'notes.txt'), 'utf8')).toBe('hello from the host\n')
  })

  test('pushSecret sends the bytes on stdin to a user-only file, never through the share or argv', () => {
    const calls: {user: string; argv: readonly string[]; stdin: string}[] = []
    const pwsh = (call: {user: string; argv: readonly string[]; stdin: Uint8Array | undefined}) => {
      calls.push({user: call.user, argv: call.argv, stdin: new TextDecoder().decode(call.stdin)})
      return {code: 0, stdout: new TextEncoder().encode(`${GUEST_PROFILE}\\xfer\\token.txt\r\n`)}
    }
    const world = makeWorld({}, {programs: {[GUEST_PWSH_PATH]: pwsh}})
    world.inboxFile('token.txt', 'tok-123')

    const printed = withInboxFile(VM, 'token.txt', world.pullRoot, file => world.guest.pushSecret(VM, file))

    expect(printed).toBe(`${GUEST_PROFILE}\\xfer\\token.txt`)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.user).toBe('system')
    expect(calls[0]?.stdin).toBe('tok-123')
    expect(calls[0]?.argv.join(' ')).not.toContain('tok-123')
    expect(calls[0]?.argv.join(' ')).toContain('icacls')
    expect(world.shareEntries()).toEqual([])
  })

  test('push into a named guest folder keeps the inbox copy in the share for --script', () => {
    const world = makeWorld()
    world.inboxFile('setup.ps1', 'Write-Output ok\n')

    world.push('setup.ps1', 'tools\\bin')

    expect(readFileSync(join(world.profile, 'tools', 'bin', 'setup.ps1'), 'utf8')).toBe('Write-Output ok\n')
    expect(readFileSync(join(world.share.hostDir, 'inbox', 'setup.ps1'), 'utf8')).toBe('Write-Output ok\n')
  })

  test('push of a symlink in the inbox is refused and nothing reaches the guest', () => {
    const world = makeWorld()
    const inbox = world.inboxFile('real.txt', 'x')
    const secret = join(root, 'secret.txt')
    writeFileSync(secret, 'host secret\n')
    symlinkSync(secret, join(inbox, 'link.txt'))

    const error = vmErrorFrom(() => world.push('link.txt'))

    expect(error.exitCode).toBe(EXIT.usage)
    expect(existsSync(join(world.profile, 'xfer'))).toBe(false)
    expect(world.guestRuns()).toBe(0)
  })

  test('push prints the guest path with no escape sequence the guest put in its output', () => {
    const world = makeWorld({pushStdout: printed => `\u001b]0;owned\u0007\u001b[2J${printed}`})
    world.inboxFile('notes.txt', 'x')

    const printed = world.push('notes.txt')

    expect(printed).not.toContain('\u001b')
    expect(printed).not.toContain('\u0007')
    expect(printed).toContain(`${GUEST_PROFILE}\\xfer\\notes.txt`)
  })

  test('push to a guest folder with a .. segment exits 64 and runs nothing in the guest', () => {
    const world = makeWorld()
    world.inboxFile('notes.txt', 'x')

    const error = vmErrorFrom(() => world.push('notes.txt', '..\\Public'))

    expect(error.exitCode).toBe(EXIT.usage)
    expect(error.message).toContain('..')
    expect(world.guestRuns()).toBe(0)
  })

  test('push of an inbox name that Windows reserves exits 64', () => {
    const world = makeWorld()
    world.inboxFile('aux.txt', 'x')

    const error = vmErrorFrom(() => world.push('aux.txt'))

    expect(error.exitCode).toBe(EXIT.usage)
    expect(error.message).toContain('aux.txt')
  })
})

describe('pull', () => {
  test('pull copies a guest file into the host file and leaves nothing in the share', () => {
    const world = makeWorld()
    mkdirSync(join(world.profile, 'logs'), {recursive: true})
    writeFileSync(join(world.profile, 'logs', 'app.log'), 'line 1\nline 2\n')
    const target = join(root, 'app.log')

    world.pullTo('logs\\app.log', target)

    expect(readFileSync(target, 'utf8')).toBe('line 1\nline 2\n')
    expect(world.shareEntries()).toEqual(['pull'])
  })

  test('pull refuses a guest file that is a symlink on the host side of the share', () => {
    const secret = join(root, 'host-secret.txt')
    writeFileSync(secret, 'host secret\n')
    const world = makeWorld({
      pull: (_args, targetDir) => {
        mkdirSync(targetDir, {recursive: true})
        symlinkSync(secret, join(targetDir, 'file'))
        return {code: 0, stdout: `${statSync(secret).size}`}
      }
    })
    const target = join(root, 'pulled.txt')

    const error = vmErrorFrom(() => world.pullTo('notes.txt', target))

    expect(error.message).toContain('symbolic link')
    expect(readFileSync(target, 'utf8')).toBe('')
    expect(readFileSync(secret, 'utf8')).toBe('host secret\n')
  })

  test('pull of a guest file that is missing exits 66 and names the path', () => {
    const world = makeWorld()
    const target = join(root, 'missing.txt')

    const error = vmErrorFrom(() => world.pullTo('logs\\none.log', target))

    expect(error.exitCode).toBe(EXIT.noInput)
    expect(error.message).toContain('logs\\none.log')
    expect(readFileSync(target, 'utf8')).toBe('')
  })

  test('pull of a reserved guest name exits 64 and runs nothing in the guest', () => {
    const world = makeWorld()

    const error = vmErrorFrom(() => world.pullTo('logs\\con.txt', join(root, 'out.txt')))

    expect(error.exitCode).toBe(EXIT.usage)
    expect(world.guestRuns()).toBe(0)
  })

  test('pull that the guest reports with more bytes than the share holds is a partial copy', () => {
    const world = makeWorld({
      pull: (_args, targetDir) => {
        mkdirSync(targetDir, {recursive: true})
        writeFileSync(join(targetDir, 'file'), 'short')
        return {code: 0, stdout: '999'}
      }
    })

    const error = vmErrorFrom(() => world.pullTo('notes.txt', join(root, 'partial.txt')))

    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('999')
  })
})

describe('copyCheckout', () => {
  test('copyCheckout leaves the checkout files in the fake guest worktree', () => {
    const world = makeWorld()
    const checkout = gitCheckout({'package.json': '{}\n', 'src/index.ts': 'export {}\n'})
    writeFileSync(join(checkout, 'untracked.env'), 'SECRET=1\n')
    writeFileSync(join(world.profile, 'wt', 'stale.txt'), 'from an earlier copy\n')

    world.guest.copyCheckout(VM, checkout, [])

    const worktree = join(world.profile, 'wt')
    expect(readFileSync(join(worktree, 'package.json'), 'utf8')).toBe('{}\n')
    expect(readFileSync(join(worktree, 'src', 'index.ts'), 'utf8')).toBe('export {}\n')
    expect(existsSync(join(worktree, 'untracked.env'))).toBe(false)
    expect(existsSync(join(worktree, 'stale.txt'))).toBe(false)
    expect(world.shareEntries()).toEqual(['checkout'])
  })

  test('copyCheckout copies only the profile paths it is given', () => {
    const world = makeWorld()
    const checkout = gitCheckout({'app/main.ts': 'main\n', 'docs/guide.md': 'guide\n'})

    world.guest.copyCheckout(VM, checkout, ['app'])

    expect(readFileSync(join(world.profile, 'wt', 'app', 'main.ts'), 'utf8')).toBe('main\n')
    expect(existsSync(join(world.profile, 'wt', 'docs'))).toBe(false)
  })

  test('copyCheckout refuses every problem path before it copies anything', () => {
    const world = makeWorld()
    const checkout = gitCheckout({'docs/aux.txt': 'a\n', 'README.md': 'b\n', 'ok.txt': 'd\n'})
    writeFileSync(join(root, 'outside.txt'), 'host secret\n')
    symlinkSync(join(root, 'outside.txt'), join(checkout, 'link'))
    Bun.spawnSync(['git', '-C', checkout, 'add', '--', 'link'])
    const blob = Bun.spawnSync(['git', '-C', checkout, 'hash-object', '-w', 'README.md']).stdout.toString().trim()
    // The host disk folds case, so the second spelling of the pair exists only in the index, as it would after a clone.
    Bun.spawnSync(['git', '-C', checkout, 'update-index', '--add', '--cacheinfo', `100644,${blob},readme.md`])

    const error = vmErrorFrom(() => world.guest.copyCheckout(VM, checkout, []))

    expect(error.exitCode).toBe(EXIT.usage)
    for (const path of ['docs/aux.txt', 'README.md', 'readme.md']) expect(error.message).toContain(path)
    expect(world.guestRuns()).toBe(0)
    expect(world.shareEntries()).toEqual([])
  })

  test('copyCheckout copies a link to a file inside the checkout as a plain file with that content', () => {
    const world = makeWorld()
    const checkout = gitCheckout({'locales/en/common.json': '{"hi": 1}\n', 'app/main.ts': 'main\n'})
    mkdirSync(join(checkout, 'app/locales'), {recursive: true})
    symlinkSync('../../locales/en/common.json', join(checkout, 'app/locales/common.json'))
    Bun.spawnSync(['git', '-C', checkout, 'add', '--', 'app/locales/common.json'])

    world.guest.copyCheckout(VM, checkout, [])

    const copied = join(world.profile, 'wt', 'app', 'locales', 'common.json')
    expect(lstatSync(copied).isFile()).toBe(true)
    expect(readFileSync(copied, 'utf8')).toBe('{"hi": 1}\n')
  })

  test('copyCheckout skips a link to a folder inside the checkout, copies the rest, and names the link on stderr', () => {
    const world = makeWorld()
    const checkout = gitCheckout({'docs/notes/a.md': 'a\n', 'app/main.ts': 'main\n'})
    symlinkSync('notes', join(checkout, 'docs/nd'))
    Bun.spawnSync(['git', '-C', checkout, 'add', '--', 'docs/nd'])
    const stderr = spyOn(console, 'error').mockImplementation(() => {})

    try {
      world.guest.copyCheckout(VM, checkout, [])

      expect(readFileSync(join(world.profile, 'wt', 'app', 'main.ts'), 'utf8')).toBe('main\n')
      expect(readFileSync(join(world.profile, 'wt', 'docs', 'notes', 'a.md'), 'utf8')).toBe('a\n')
      expect(existsSync(join(world.profile, 'wt', 'docs', 'nd'))).toBe(false)
      expect(stderr.mock.calls.flat().join('\n')).toContain('docs/nd')
    } finally {
      stderr.mockRestore()
    }
  })

  test('copyCheckout leaves out a broken link and a link that leaves the checkout, names both, and never copies the outside file', () => {
    const world = makeWorld()
    const checkout = gitCheckout({'ok.txt': 'ok\n'})
    writeFileSync(join(root, 'outside.txt'), 'host secret\n')
    symlinkSync('missing.txt', join(checkout, 'dangling'))
    symlinkSync(join(root, 'outside.txt'), join(checkout, 'escape'))
    Bun.spawnSync(['git', '-C', checkout, 'add', '--', 'dangling', 'escape'])
    const stderr = spyOn(console, 'error').mockImplementation(() => {})

    try {
      world.guest.copyCheckout(VM, checkout, [])

      expect(readFileSync(join(world.profile, 'wt', 'ok.txt'), 'utf8')).toBe('ok\n')
      expect(existsSync(join(world.profile, 'wt', 'dangling'))).toBe(false)
      expect(existsSync(join(world.profile, 'wt', 'escape'))).toBe(false)
      const printed = stderr.mock.calls.flat().join('\n')
      expect(printed).toContain('dangling')
      expect(printed).toContain('escape')
    } finally {
      stderr.mockRestore()
    }
  })

  test('copyCheckout into a guest with no worktree folder exits unavailable and names the missing worktree', () => {
    const world = makeWorld()
    rmSync(join(world.profile, 'wt'), {recursive: true})
    const checkout = gitCheckout({'a.txt': 'a\n'})

    const error = vmErrorFrom(() => world.guest.copyCheckout(VM, checkout, []))

    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('worktree is missing')
  })
})

describe('cleanup', () => {
  test('cleanup leaves the share untouched when the guest swapped the parent for a link', () => {
    const outside = join(root, 'outside')
    const world = makeWorld({
      pull: (_args, targetDir) => {
        const id = targetDir.split('/').at(-1) ?? ''
        mkdirSync(join(outside, id), {recursive: true})
        writeFileSync(join(outside, id, 'file'), 'host file\n')
        symlinkSync(outside, join(targetDir, '..'))
        return {code: 0, stdout: '10'}
      }
    })

    const error = vmErrorFrom(() => world.pullTo('notes.txt', join(root, 'pulled.txt')))

    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(lstatSync(join(world.share.hostDir, 'pull')).isSymbolicLink()).toBe(true)
    expect(readdirSync(outside).map(id => readFileSync(join(outside, id, 'file'), 'utf8'))).toEqual(['host file\n'])
    expect(world.warnings).toEqual([expect.stringContaining(join(world.share.hostDir, 'pull'))])
  })

  test('cleanup leaves the checkout archive when the guest swapped the checkout folder for a link', () => {
    const moved = join(root, 'moved-checkout')
    const world = makeWorld({
      afterCheckout: archive => {
        renameSync(join(archive, '..'), moved)
        symlinkSync(moved, join(archive, '..'))
      }
    })
    const checkout = gitCheckout({'a.txt': 'a\n'})

    world.guest.copyCheckout(VM, checkout, [])

    expect(readdirSync(moved).filter(name => name.endsWith('.tar'))).toHaveLength(1)
    expect(world.warnings).toEqual([expect.stringContaining('.tar')])
  })
})

type BrowserModel = 'upper-echo' | 'server-ends-first' | 'relay-fails'
type BrowserSession = {service: RelayService; received: string; ended: boolean}

// The relay pair stands in for vm-relay, vm-session, and the Playwright MCP server behind it.
function browserGuest(model: BrowserModel) {
  const services = new Map<string, RelayService>()
  const sessions: BrowserSession[] = []
  const start: GuestProgram = ({argv}) => {
    const parsed = parseSessionArgv(argv.slice(1))
    if (!parsed.ok) return {code: EXIT.usage, stderr: parsed.reason}
    services.set(parsed.pipe, parsed.service)
    return {code: 0}
  }
  const relay: GuestServer = (input, argv) => {
    const parsed = parseRelayArgv(argv.slice(1))
    const service = parsed.ok ? services.get(parsed.pipe) : undefined
    if (service === undefined || model === 'relay-fails') return {output: closedInput(), exited: Promise.resolve(EXIT.unavailable), stderr: Promise.resolve('vm-relay: cannot connect\n')}
    const session: BrowserSession = {service, received: '', ended: false}
    sessions.push(session)
    if (model === 'server-ends-first') return {output: new Response('bye\n').body ?? closedInput(), exited: Promise.resolve(0)}
    const exited = Promise.withResolvers<number>()
    const decoder = new TextDecoder()
    const output = input.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          const text = decoder.decode(chunk, {stream: true})
          session.received += text
          controller.enqueue(new TextEncoder().encode(text.toUpperCase()))
        },
        flush: () => {
          session.ended = true
          exited.resolve(0)
        }
      })
    )
    return {output, exited: exited.promise}
  }
  return {sessions, extras: {programs: {[SESSION_TOOL_PATH]: start}, servers: {[RELAY_TOOL_PATH]: relay}}}
}

// input holds the host's stdin chunks. open keeps stdin open after them, as an MCP client does until it is done.
function hostStdio(input: readonly string[], open = false) {
  const written: string[] = []
  const state = {cancelled: false}
  const stdio: HostStdio = {
    input: () =>
      new ReadableStream<Uint8Array>({
        start: controller => {
          for (const chunk of input) controller.enqueue(new TextEncoder().encode(chunk))
          if (!open) controller.close()
        },
        cancel: () => {
          state.cancelled = true
        }
      }),
    output: () => new WritableStream<Uint8Array>({write: chunk => void written.push(new TextDecoder().decode(chunk))})
  }
  return {stdio, written: () => written.join(''), cancelled: () => state.cancelled}
}

describe('browser', () => {
  test('the host waits longer for the browser relay to close than the guest gives the server to exit', () => {
    expect(BROWSER_RELAY_CLOSE_TIMEOUT_MS).toBeGreaterThan(BROWSER_SERVER_EXIT_GRACE_MS)
  })

  test('browser exits when host stdin ends', async () => {
    const guest = browserGuest('upper-echo')
    const host = hostStdio(['{"method":"tools/list"}\n'])
    const world = makeWorld({}, {...guest.extras, hostStdio: host.stdio})

    const code = await world.guest.browser(VM)

    expect(code).toBe(0)
    expect(host.written()).toBe('{"METHOD":"TOOLS/LIST"}\n')
    expect(guest.sessions).toEqual([{service: {kind: 'browser'}, received: '{"method":"tools/list"}\n', ended: true}])
  })

  test('browser returns when the server ends first and stops reading host stdin', async () => {
    const guest = browserGuest('server-ends-first')
    const host = hostStdio([], true)
    const world = makeWorld({}, {...guest.extras, hostStdio: host.stdio})

    const code = await world.guest.browser(VM)

    expect(code).toBe(0)
    expect(host.written()).toBe('bye\n')
    expect(host.cancelled()).toBe(true)
  })

  test('a relay that cannot reach the session makes browser fail with exit 69 and the relay stderr', async () => {
    const guest = browserGuest('relay-fails')
    const world = makeWorld({}, {...guest.extras, hostStdio: hostStdio(['x\n']).stdio})

    const error = await world.guest.browser(VM).then(
      () => undefined,
      (caught: unknown) => caught
    )

    expect(error).toMatchObject({exitCode: EXIT.unavailable, message: expect.stringContaining('cannot connect')})
  })
})

async function firstLine(input: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  const reader = input.getReader()
  const read = async (text: string): Promise<string> => {
    if (text.includes('\n')) return text.slice(0, text.indexOf('\n'))
    const {value, done} = await reader.read()
    return done ? text : read(text + decoder.decode(value, {stream: true}))
  }
  return read('')
}

type InputSession = {service: RelayService; events: SendInputEvent[] | undefined}

// The relay pair stands in for vm-relay and the vm-session input service: hello with the screen, read one events line, reply.
function inputGuest(screen: {width: number; height: number}, actedAt: number, relayExit = 0) {
  const services = new Map<string, RelayService>()
  const sessions: InputSession[] = []
  const sessionArgv: string[][] = []
  const start: GuestProgram = ({argv}) => {
    sessionArgv.push([...argv])
    const parsed = parseSessionArgv(argv.slice(1))
    if (!parsed.ok) return {code: EXIT.usage, stderr: parsed.reason}
    services.set(parsed.pipe, parsed.service)
    return {code: 0}
  }
  const relay: GuestServer = (input, argv) => {
    const parsed = parseRelayArgv(argv.slice(1))
    const service = parsed.ok ? services.get(parsed.pipe) : undefined
    if (service === undefined) return {output: closedInput(), exited: Promise.resolve(EXIT.unavailable), stderr: Promise.resolve('vm-relay: cannot connect\n')}
    const session: InputSession = {service, events: undefined}
    sessions.push(session)
    const exited = Promise.withResolvers<number>()
    const output = new ReadableStream<Uint8Array>({
      start: async controller => {
        controller.enqueue(new TextEncoder().encode(helloLine(screen)))
        const line = parseEventsLine(await firstLine(input))
        session.events = line.ok ? line.events : undefined
        controller.enqueue(new TextEncoder().encode(actedLine(actedAt)))
        controller.close()
        exited.resolve(relayExit)
      }
    })
    return {output, exited: exited.promise, stderr: Promise.resolve(relayExit === 0 ? '' : 'vm-relay: the pipe failed\n')}
  }
  return {sessions, sessionArgv, extras: {programs: {[SESSION_TOOL_PATH]: start}, servers: {[RELAY_TOOL_PATH]: relay}}}
}

describe('performOs', () => {
  test('performOs sends the mapped events through the input relay and returns the time the guest acted', async () => {
    const screen = {width: 2560, height: 1600}
    const guest = inputGuest(screen, 1761200000.25)
    const world = makeWorld({}, guest.extras)
    const action = {kind: 'type', text: 'Notiz öffnen 😀', submit: true} as const

    const actedAt = await world.guest.performOs(VM, action)

    expect(actedAt).toBe(1761200000.25)
    expect(guest.sessions).toEqual([{service: {kind: 'input'}, events: sendInputEvents(action, screen)}])
    expect(guest.sessionArgv.flat().some(arg => arg.includes('Notiz'))).toBe(false)
  })

  test('a relay that fails after the guest acted goes to the warn channel, and performOs still returns the time', async () => {
    const guest = inputGuest({width: 1920, height: 1080}, 42, EXIT.unavailable)
    const world = makeWorld({}, guest.extras)

    const actedAt = await world.guest.performOs(VM, {kind: 'move', point: {x: 1, y: 1}})

    expect(actedAt).toBe(42)
    expect(world.warnings).toEqual([`vm: the move input in ${VM} happened, but closing the relay failed: vm-relay exited with exit 69: vm-relay: the pipe failed`])
  })
})

const COOKIE = {name: 'SID', value: 'secret-value', domain: '.google.com', path: '/', expires: -1, httpOnly: true, secure: true, session: true}

function forwardRecorder(result: ReturnType<WinGuestDeps['runCdpForward']>) {
  const calls: {args: readonly string[]; stdin: unknown}[] = []
  const runCdpForward: WinGuestDeps['runCdpForward'] = (args, stdin) => {
    calls.push({args, stdin: JSON.parse(new TextDecoder().decode(stdin))})
    return result
  }
  return {calls, runCdpForward}
}

describe('injectSession', () => {
  test('injectSession runs cdp-forward with the VM uuid, the guest port, and the cookies on stdin only', () => {
    const forward = forwardRecorder({kind: 'exited', code: 0, stderr: ''})
    const world = makeWorld({}, {runCdpForward: forward.runCdpForward})

    world.guest.injectSession(VM, [COOKIE], {port: 9333, url: 'example.com'})

    expect(forward.calls).toEqual([{args: [world.vm.uuid, '9333', 'import', '--url', 'example.com'], stdin: [{name: 'SID', value: 'secret-value', domain: '.google.com', path: '/', httpOnly: true, secure: true}]}])
  })

  test('injectSession with no url leaves --url out', () => {
    const forward = forwardRecorder({kind: 'exited', code: 0, stderr: ''})
    const world = makeWorld({}, {runCdpForward: forward.runCdpForward})

    world.guest.injectSession(VM, [COOKIE], {port: 9333, url: undefined})

    expect(forward.calls.map(call => call.args)).toEqual([[world.vm.uuid, '9333', 'import']])
  })

  test('a page that does not match the url exits 66 with the message mac gives', () => {
    const forward = forwardRecorder({kind: 'exited', code: EXIT.noInput, stderr: "no page on port 41234 with 'example.com' in its URL\n"})
    const world = makeWorld({}, {runCdpForward: forward.runCdpForward})

    const error = vmErrorFrom(() => world.guest.injectSession(VM, [COOKIE], {port: 9333, url: 'example.com'}))

    expect(error.exitCode).toBe(EXIT.noInput)
    expect(error.message).toBe(`could not write cookies to port 9333 in ${VM}: no page on port 41234 with 'example.com' in its URL`)
  })

  test('any other cdp-forward failure exits 69 with its stderr', () => {
    const forward = forwardRecorder({kind: 'exited', code: EXIT.unavailable, stderr: 'nothing answers CDP on port 41234\n'})
    const world = makeWorld({}, {runCdpForward: forward.runCdpForward})

    const error = vmErrorFrom(() => world.guest.injectSession(VM, [COOKIE], {port: 9333, url: undefined}))

    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe(`could not write cookies to port 9333 in ${VM}: nothing answers CDP on port 41234`)
  })

  test('a cdp-forward that runs past its bound exits 69 and names the bound', () => {
    const forward = forwardRecorder({kind: 'timed-out', afterMs: 155_000})
    const world = makeWorld({}, {runCdpForward: forward.runCdpForward})

    const error = vmErrorFrom(() => world.guest.injectSession(VM, [COOKIE], {port: 9333, url: undefined}))

    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe(`could not write cookies to port 9333 in ${VM}: cdp-forward did not finish within 155000 ms, so vm stopped it`)
  })

  test('a guest port out of range exits 64 and starts no cdp-forward', () => {
    const forward = forwardRecorder({kind: 'exited', code: 0, stderr: ''})
    const world = makeWorld({}, {runCdpForward: forward.runCdpForward})

    const error = vmErrorFrom(() => world.guest.injectSession(VM, [COOKIE], {port: 70000, url: undefined}))

    expect(error.exitCode).toBe(EXIT.usage)
    expect(forward.calls).toEqual([])
  })
})

describe('the win guest exec, sync, and network diagnosis', () => {
  test('exec runs the command line with the standard token in the worktree and returns its code', async () => {
    const calls: FakeCommandCall[] = []
    const world = makeWorld({other: call => (calls.push(call), {code: 4, stdout: 'listed', stderr: 'warned'})})
    const run = await world.guest.exec(VM, {commandLine: 'dir', cwd: 'checkout', stdinPiped: false})
    expect(run).toEqual({code: 4, stdoutClosed: false})
    expect(world.execText()).toEqual({stdout: 'listed', stderr: 'warned', closed: 1})
    expect(calls.map(call => [call.body, call.elevated])).toEqual([['dir', false]])
  })

  test('exec with cwd home runs on a guest with no worktree', async () => {
    const world = makeWorld({other: () => ({code: 0, stdout: 'home'})}, {worktree: false})
    expect(await world.guest.exec(VM, {commandLine: 'whoami', cwd: 'home', stdinPiped: false})).toEqual({code: 0, stdoutClosed: false})
    expect(world.execText().stdout).toBe('home')
  })

  test('exec reports a reader that closed stdout as stdoutClosed with exit 141', async () => {
    const closed = new AbortController()
    closed.abort(new ReaderClosedError())
    const world = makeWorld({other: () => ({code: 0})}, {execIo: {signal: closed.signal}})
    expect(await world.guest.exec(VM, {commandLine: 'dir', cwd: 'checkout', stdinPiped: false})).toEqual({code: 141, stdoutClosed: true})
  })

  test('push and pull work on a guest with no worktree', () => {
    const world = makeWorld({}, {worktree: false})
    world.inboxFile('notes.txt', 'hello')
    expect(world.push('notes.txt')).toBe(`${GUEST_PROFILE}\\xfer\\notes.txt`)
    const target = join(root, 'pulled.txt')
    world.pullTo('xfer\\notes.txt', target)
    expect(readFileSync(target, 'utf8')).toBe('hello')
  })

  test('sync flushes the guest disk cache with the admin token', () => {
    const calls: FakeCommandCall[] = []
    const world = makeWorld({other: call => (calls.push(call), {code: 0})})
    world.guest.sync(VM)
    expect(calls.map(call => [call.body, call.elevated])).toEqual([[SYNC_SCRIPT, true]])
    expect(world.warnings).toEqual([])
  })

  test('sync warns and goes on when the flush fails', () => {
    const world = makeWorld({other: () => ({code: 1, stderr: 'Access denied'})})
    world.guest.sync(VM)
    expect(world.warnings).toEqual([`vm: could not flush the disk cache of ${VM} before the restart: Access denied`])
  })

  test('sync of a stopped guest warns and returns, as mac sync does', () => {
    const world = makeWorld({}, {state: 'stopped'})
    world.guest.sync(VM)
    expect(world.warnings).toHaveLength(1)
    expect(world.warnings[0]).toStartWith(`vm: could not flush the disk cache of ${VM} before the restart: `)
  })

  test('explainExecFailure of a stopped guest says nothing and does not throw', () => {
    const world = makeWorld({}, {state: 'stopped'})
    expect(world.guest.explainExecFailure(VM)).toBeUndefined()
  })

  test('explainExecFailure names a guest whose DNS does not resolve', () => {
    const world = makeWorld({other: call => (call.body === PROBE_SCRIPT ? {code: 0, stdout: 'gateway=10.211.55.1\r\ndns=fail\r\ntcp=fail\r\n'} : {code: 1})})
    expect(world.guest.explainExecFailure(VM)).toBe(`${VM} has no DNS: github.com does not resolve through gateway 10.211.55.1. Run vm restart 1 win.`)
  })

  test('explainExecFailure says nothing when the network works', () => {
    const world = makeWorld({other: () => ({code: 0, stdout: 'gateway=10.211.55.1\ndns=ok\ntcp=ok\n'})})
    expect(world.guest.explainExecFailure(VM)).toBeUndefined()
  })
})
