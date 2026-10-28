import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {z} from 'zod'
import {EXIT} from '../../config'
import type {Audio} from '../../lease'
import {vmErrorFrom} from '../../test-support/vm-error'
import type {GuestSetup} from '../../vm-types'
import {loopbackDeviceScript, micAccessScript} from './audio'
import {CHROME_POLICY_KEY} from './chrome-policy'
import {LAUNCHER_PATH} from './exec'
import {GUEST_TOOLS_DIR, guestToolPath} from './exec-core'
import {fakePrlctl, fakeTime, fakeVm, launcherModel, memoryGuest, type FakeCommand, type FakeCommandCall} from './fake-prlctl'
import {createWinGuest} from './guest'
import {WIN_TOOL_NAMES} from './guest-tools'
import {isolationDecision, TRANSFER_SHARE} from './isolation'
import {CHROME_POLICY_SCRIPT, COPY_TOOLS_SCRIPT, TOOL_HASHES_SCRIPT, type GuestTool} from './prepare'
import type {PrlSharing} from './prlctl'
import {RECORDER_TOOL_PATH} from './recorder'
import {RELAY_TOOL_PATH, SESSION_TOOL_PATH} from './relay'
import {fileShareFiles} from './share'

const VM = 'pr-qa-3-win'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vm-win-prepare-'))
})

afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')
const stdinJson = (call: FakeCommandCall): unknown => JSON.parse(new TextDecoder().decode(call.stdin ?? new Uint8Array()))

const hashArgs = z.object({dir: z.literal(GUEST_TOOLS_DIR), names: z.array(z.string())})
const copyArgs = z.object({dir: z.literal(GUEST_TOOLS_DIR), tools: z.array(z.object({name: z.string(), sha256: z.string(), source: z.string()}))})
const policyArgs = z.object({listKeys: z.array(z.string()), entries: z.array(z.object({key: z.string(), name: z.string(), value: z.union([z.string(), z.number()])}))})

const ISOLATED_SHARING = (hostDir: string): PrlSharing => ({
  hostShares: [{name: TRANSFER_SHARE, path: hostDir, writable: true}],
  switches: {},
  devices: [
    {kind: 'net0', connected: true, type: 'shared'},
    {kind: 'sound0', connected: true},
    {kind: 'sound0/input', connected: true}
  ],
  macAddress: '001C42000003',
  smbiosUuid: '00000000-0000-4000-8000-000000000003',
  smbiosSerial: ''
})

type PrepareWorldOptions = {guestTools?: Record<string, string>; hostTools?: Record<string, string>; refuseUnchangedDevice?: boolean; sharing?: (hostDir: string) => PrlSharing; failing?: string}

// A model of the guest side of the prepare scripts: the tools folder and the Chrome policy key are host folders and maps.
function prepareWorld(options: PrepareWorldOptions = {}) {
  const xferRoot = join(root, 'xfer')
  const share = {hostDir: join(xferRoot, VM), guestUnc: `\\\\Mac\\vm-xfer\\${VM}`}
  mkdirSync(share.hostDir, {recursive: true})
  const guestToolsDir = join(root, 'guest-tools')
  mkdirSync(guestToolsDir)
  for (const [name, content] of Object.entries(options.guestTools ?? {})) writeFileSync(join(guestToolsDir, `${name}.exe`), content)
  const hostToolsDir = join(root, 'host-tools')
  mkdirSync(hostToolsDir)
  const tools: GuestTool[] = Object.entries(options.hostTools ?? {}).map(([name, content]) => {
    const path = join(hostToolsDir, `${name}.exe`)
    writeFileSync(path, content)
    return {name, path, sha256: sha256(content)}
  })
  const calls: FakeCommandCall[] = []
  const policy = new Map<string, string | number>()
  const fromUnc = (unc: string): string => join(share.hostDir, ...unc.slice(share.guestUnc.length + 1).split('\\'))

  const commands = (call: FakeCommandCall): FakeCommand => {
    calls.push(call)
    if (options.failing === call.body) return {code: EXIT.unavailable, stderr: 'the guest refused'}
    if (call.body === TOOL_HASHES_SCRIPT) {
      const args = hashArgs.parse(stdinJson(call))
      const hashes = Object.fromEntries(args.names.flatMap(name => (existsSync(join(guestToolsDir, `${name}.exe`)) ? [[name, sha256(readFileSync(join(guestToolsDir, `${name}.exe`)))]] : [])))
      return {code: 0, stdout: JSON.stringify(hashes)}
    }
    if (call.body === COPY_TOOLS_SCRIPT) {
      if (!call.elevated) return {code: 1, stderr: 'Access to the path is denied'}
      for (const tool of copyArgs.parse(stdinJson(call)).tools) copyFileSync(fromUnc(tool.source), join(guestToolsDir, `${tool.name}.exe`))
      return {code: 0}
    }
    if (call.body === CHROME_POLICY_SCRIPT) {
      if (!call.elevated) return {code: 1, stderr: 'Requested registry access is not allowed'}
      const args = policyArgs.parse(stdinJson(call))
      for (const key of args.listKeys) for (const name of [...policy.keys()].filter(entry => entry.startsWith(`${key}|`))) policy.delete(name)
      for (const entry of args.entries) policy.set(`${entry.key}|${entry.name}`, entry.value)
      return {code: 0}
    }
    return {code: 0}
  }

  const time = fakeTime(Date.now())
  const model = launcherModel({time, shares: [share], commands, worktree: false})
  const vm = fakeVm({name: VM, state: 'running', sharing: (options.sharing ?? ISOLATED_SHARING)(share.hostDir)})
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {[LAUNCHER_PATH]: model.program}}), ...(options.refuseUnchangedDevice === undefined ? {} : {refuseUnchangedDevice: options.refuseUnchangedDevice})})
  const warnings: string[] = []
  const counter = {next: 0}
  const guest = createWinGuest({
    prlctl,
    files: fileShareFiles(xferRoot),
    clock: time.clock,
    randomBytes: count => Uint8Array.from({length: count}, (_, index) => (++counter.next + index) & 0xff),
    sleepSync: time.sleepSync,
    sleep: time.sleep,
    openExecIo: async () => {
      throw new Error('prepare never opens the host stdio')
    },
    tools: () => tools,
    uuidOf: () => vm.uuid,
    shareFor: () => share,
    warn: line => void warnings.push(line),
    hostStdio: {input: () => new ReadableStream(), output: () => new WritableStream()},
    runCdpForward: () => ({kind: 'exited', code: EXIT.software, stderr: 'unused\n'})
  })
  const setup = (audio: Audio, mediaOrigins: readonly string[] = ['https://example.com']): GuestSetup => ({freshClone: true, mediaOrigins, inputShims: [], audio})
  const sharing = () => prlctl.sharing(vm.uuid)
  const guestTool = (name: string) => readFileSync(join(guestToolsDir, `${name}.exe`), 'utf8')
  const shareLeftovers = () => (existsSync(join(share.hostDir, 'tools')) ? readdirSync(join(share.hostDir, 'tools')) : [])
  return {guest, calls, policy, setup, sharing, guestTool, shareLeftovers, warnings}
}

const LOOPBACK: Audio = {mic: 'loopback', access: 'granted'}
const NONE: Audio = {mic: 'none', access: 'prompt'}
const bodies = (calls: readonly FakeCommandCall[]) => calls.map(call => [call.body, call.elevated] as const)

describe('prepare of a win clone', () => {
  test('prepare with mic loopback leaves every host input device disconnected', () => {
    const world = prepareWorld()
    world.guest.prepare(VM, world.setup(LOOPBACK))
    const inputs = world.sharing().devices.filter(device => /^sound\d+\/input$/.test(device.kind))
    expect(inputs).toEqual([{kind: 'sound0/input', connected: false}])
    expect(isolationDecision(world.sharing(), {shareName: TRANSFER_SHARE, mic: 'loopback'})).toEqual({ok: true})
  })

  test('prepare does not touch a sound device that is already in the wanted state', () => {
    const world = prepareWorld({
      refuseUnchangedDevice: true,
      sharing: hostDir => ({...ISOLATED_SHARING(hostDir), devices: [{kind: 'net0', connected: true, type: 'shared'}, {kind: 'sound0', connected: false}, {kind: 'sound0/input', connected: false}]})
    })
    world.guest.prepare(VM, world.setup(NONE))
    expect(world.sharing().devices.filter(device => device.kind.startsWith('sound')).map(device => device.connected)).toEqual([false, false])
  })

  test('prepare with mic host connects the host input and passes the isolation check', () => {
    const world = prepareWorld({sharing: hostDir => ({...ISOLATED_SHARING(hostDir), devices: [{kind: 'net0', connected: true, type: 'shared'}, {kind: 'sound0', connected: false}, {kind: 'sound0/input', connected: false}]})})
    world.guest.prepare(VM, world.setup({mic: 'host', access: 'prompt'}))
    expect(world.sharing().devices.find(device => device.kind === 'sound0/input')?.connected).toBe(true)
  })

  test('prepare runs the loopback device script with the admin token and the microphone grant with the standard token', () => {
    const world = prepareWorld()
    world.guest.prepare(VM, world.setup(LOOPBACK))
    const grant = micAccessScript('granted')
    expect(grant).toBeDefined()
    expect(bodies(world.calls)).toContainEqual([loopbackDeviceScript(LOOPBACK).text, true])
    expect(bodies(world.calls)).toContainEqual([grant?.text ?? '', false])
  })

  test('prepare grants no microphone access when the lease keeps the prompt', () => {
    const world = prepareWorld()
    world.guest.prepare(VM, world.setup(NONE))
    expect(world.calls.some(call => call.body === micAccessScript('granted')?.text)).toBe(false)
  })

  test('prepare copies only the stale and missing tools into the clone, with the admin token, and leaves nothing in the share', () => {
    const world = prepareWorld({guestTools: {'vm-launcher': 'launcher 1', 'vm-relay': 'relay 1'}, hostTools: {'vm-launcher': 'launcher 1', 'vm-relay': 'relay 2', 'vm-session': 'session 2'}})
    world.guest.prepare(VM, world.setup(NONE))
    expect([world.guestTool('vm-launcher'), world.guestTool('vm-relay'), world.guestTool('vm-session')]).toEqual(['launcher 1', 'relay 2', 'session 2'])
    const copy = world.calls.find(call => call.body === COPY_TOOLS_SCRIPT)
    expect(copy?.elevated).toBe(true)
    expect(copyArgs.parse(stdinJson(copy ?? {body: '', stdin: undefined, elevated: false})).tools.map(tool => tool.name)).toEqual(['vm-relay', 'vm-session'])
    expect(world.shareLeftovers()).toEqual([])
  })

  test('the copy script deletes old tools one at a time inside a catch and ends on a success, so the running launcher it renamed cannot fail the copy', () => {
    const cleanup = COPY_TOOLS_SCRIPT.slice(COPY_TOOLS_SCRIPT.indexOf("'vm-*.exe.old-*'"))
    expect(cleanup).toContain('try { Remove-Item -LiteralPath $vmOld.FullName -Force -ErrorAction Stop } catch {')
    expect(cleanup).not.toContain('SilentlyContinue')
    expect(COPY_TOOLS_SCRIPT.trimEnd().endsWith('$vmCopied = $true')).toBe(true)
  })

  test('prepare copies no tool when every guest tool matches the host build', () => {
    const world = prepareWorld({guestTools: {'vm-launcher': 'launcher 1'}, hostTools: {'vm-launcher': 'launcher 1'}})
    world.guest.prepare(VM, world.setup(NONE))
    expect(world.calls.some(call => call.body === COPY_TOOLS_SCRIPT)).toBe(false)
  })

  test('prepare writes the Chrome policy for the profile media origins with the admin token, and drops list entries an older prepare wrote', () => {
    const world = prepareWorld()
    world.guest.prepare(VM, world.setup(NONE, ['https://one.example.com', 'https://two.example.com']))
    world.guest.prepare(VM, world.setup(NONE, ['https://one.example.com']))
    const values = [...world.policy.entries()].filter(([key]) => key !== `${CHROME_POLICY_KEY}|` && key.includes('\\')).map(([key, value]) => `${key}=${value}`)
    expect(values.some(entry => entry.includes('https://one.example.com'))).toBe(true)
    expect(values.some(entry => entry.includes('https://two.example.com'))).toBe(false)
    expect(world.calls.filter(call => call.body === CHROME_POLICY_SCRIPT).every(call => call.elevated)).toBe(true)
  })

  test('prepare refuses with 78 and names what still shares when the read-back fails isolation', () => {
    const world = prepareWorld({sharing: hostDir => ({...ISOLATED_SHARING(hostDir), switches: {'Miscellaneous Sharing/Shared clipboard mode': true}})})
    const error = vmErrorFrom(() => world.guest.prepare(VM, world.setup(NONE)))
    expect(error.exitCode).toBe(EXIT.config)
    expect(error.message).toContain('Miscellaneous Sharing/Shared clipboard mode')
  })

  test('prepare stops with the guest error when a prepare script fails', () => {
    const world = prepareWorld({failing: CHROME_POLICY_SCRIPT})
    const error = vmErrorFrom(() => world.guest.prepare(VM, world.setup(NONE)))
    expect({exitCode: error.exitCode, message: error.message}).toEqual({exitCode: EXIT.unavailable, message: `writing the Chrome policy in ${VM} failed (guest exit ${EXIT.unavailable}): the guest refused`})
  })
})

describe('the guest tool folder', () => {
  test('every guest tool path the host calls sits in the folder provision copies the tools to', () => {
    expect(WIN_TOOL_NAMES.map(guestToolPath)).toEqual([LAUNCHER_PATH, RELAY_TOOL_PATH, SESSION_TOOL_PATH, RECORDER_TOOL_PATH])
    expect(LAUNCHER_PATH).toBe('C:\\ProgramData\\vm\\vm-launcher.exe')
  })
})
