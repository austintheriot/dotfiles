import {afterAll, beforeAll, describe, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {z} from 'zod'
import {dropRootFor, EXIT, PULL_DIR} from '../src/config'
import {errorText} from '../src/errors'
import {HOME} from '../src/host-home'
import {inboxDir} from '../src/host-paths'
import {output} from '../src/proc'
import {SIGNAL_EXIT} from '../src/signals'
import {readSlots, SLOT_DIR} from '../src/slots'
import {micChanges} from '../src/platform/win/audio'
import {fileBundleStore, WIN_CLONE_DIR} from '../src/platform/win/bundles'
import {GUEST_FFMPEG_PATH, RECORD_FPS, recordArgv, TimelineEventSchema} from '../src/platform/win/capture-core'
import {BROWSER_OUTPUT_DIR, WIN_CHROME_PORT} from '../src/platform/win/chrome-policy'
import {DESKTOP_USER_DEADLINE_MS} from '../src/platform/win/desktop-user'
import {psLiteral, SWEEP_HEARTBEAT_AGE_MS} from '../src/platform/win/exec-core'
import {guestToolSourceKey, WIN_TOOL_NAMES} from '../src/platform/win/guest-tools'
import {parseParallelsEdition, parseParallelsVersion} from '../src/platform/win/host-facts'
import {CLOCK_TOLERANCE_MS} from '../src/platform/win/hypervisor'
import {isolationDecision, LAUNCH_ALLOWANCE} from '../src/platform/win/isolation'
import {createWinPlatform, productionWinDeps} from '../src/platform/win/index'
import {parseInterfaces, parseSharedNetwork, sharedNetworkFacts} from '../src/platform/win/pf'
import {realPrlctl} from '../src/platform/win/prlctl'
import {CLOCK_SCRIPT, guestProbe} from '../src/platform/win/probe'
import {withCloneIdentity} from '../src/platform/win/pvs'
import {shareFor} from '../src/platform/win/share'
import {PROBE_FUNCTION, parseProbe} from '../video/timeline'
import {screenPoint} from '../video/core'
import {withinBound} from './bound'
import {
  bringDown,
  bringUp,
  downSecondWinIfLeft,
  downSync,
  holdWinSlotOne,
  isolationPreflightReason,
  hostFreeBytes,
  interruptUpAfterClone,
  leaseFileExists,
  onInterrupt,
  parallelsVm,
  RESERVED_VM,
  runVm,
  startVmThroughHead,
  SECOND_WIN_BASE,
  SECOND_WIN_PR,
  SECOND_WIN_VM,
  secondLeaseFileExists,
  skipUnless,
  skipUnlessLicensed,
  skipUnlessMacToo,
  skipAtRuntime,
  skipUnlessWinBase,
  startVm,
  startVmPiped,
  vmArgs,
  WIN_BASE,
  withVm,
  upSecondWin,
  type Target,
  type VmResult
} from './harness'
import {
  copyCleanupPlan,
  everLeftIdle,
  firstChangedFrame,
  framePtsTimes,
  leftoverText,
  meanAbsoluteDifference,
  meanRgb,
  parseGuestLeftovers,
  withExtraHostShare,
  type GuestLeftovers
} from './win-core'

const target: Target = {platform: 'win'}
const macTarget: Target = {platform: 'mac'}
const VM = RESERVED_VM.win
const suiteSkip = skipUnless(target)
const baseSkip = skipUnlessWinBase()
const parallelSkip = skipUnlessMacToo(suiteSkip)
const activationSkip = skipUnlessLicensed(suiteSkip)

const GB = 1024 ** 3
const DISK_RETURN_SLACK_BYTES = 2 * GB
const READ_HOST_BOUND_MS = 10_000
const QUIET_CHECK_BOUND_MS = 60_000
// A closed pipe and a SIGINT end vm exec once the guest run notices. The bound only ends a wait for a run that never does.
const PIPE_CLOSE_BOUND_MS = 60_000
const SIGINT_EXIT_BOUND_MS = 60_000
const CLOCK_SLACK_SECONDS = CLOCK_TOLERANCE_MS / 1000
const RENDER_FRAME_SLACK_SECONDS = 0.2
// The spike measured ddagrab at 14.6 fps with 15 requested.
const RECORD_FPS_FLOOR = 0.8 * RECORD_FPS
const RECORD_FPS_CEILING = 1.05 * RECORD_FPS
// Unknown before the first run: render.ts takes captureLag from this measurement. The bound only catches a broken clock.
const CAPTURE_LAG_BOUND_MS = 1000
// The tap waits up to 5 s for a probe reply per input (mcp-tap PROBE_TIMEOUT_MS), so a click past this bound lost its probe.
const TAP_DELAY_BOUND_MS = 5000
const CURSOR_SLACK_PX = 1
const TOAST_WATCH_MS = 30_000
// Gray levels: a still desktop differs only by capture noise, and a toast or a window moves the mean far past this.
const SCREEN_STILL_MAD = 1.5
// 20b measured a 64 px crop: the cursor arrival changed it by 3.72 from the frame before, and capture noise by 0.72 at most.
const CURSOR_MOVED_MAD = 2
const TASKBAR_PX = 48
const STAMP_MTIME_SLACK_MS = 1000
const GUEST_QUIET_POLLS = 15
const POLL_GAP_MS = 1000
const MCP_REPLY_BOUND_MS = 60_000
const BROWSER_EXIT_BOUND_MS = 15_000
const LAUNCHER_GONE_BOUND_MS = 3 * SWEEP_HEARTBEAT_AGE_MS + 30_000
const BUTTON_LABEL = 'Contract button'

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const encode = (text: string) => new TextEncoder().encode(text)
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const trimmed = (bytes: Uint8Array) => decode(bytes).trim()
const DROP_ROOT = dropRootFor(HOME)
const pulledPath = (name: string) => join(DROP_ROOT, VM, name)
const scratch = (prefix: string) => mkdtempSync(join(tmpdir(), `vm-contract-${prefix}-`))

const exec = (command: string, stdin?: Uint8Array) => runVm(vmArgs('exec', target, [command]), stdin === undefined ? {} : {stdin})
const execElevated = (command: string) => runVm(vmArgs('exec --elevated', target, [command]))

// A failed vm call throws with its stderr, because a toEqual on [code, stderr] hides stderr from the diff.
function requireOk(result: VmResult, what: string): void {
  if (result.code !== 0) throw new Error(`${what} exited ${result.code}: ${result.stderr}`)
}

async function execText(command: string, stdin?: Uint8Array): Promise<string> {
  const result = await exec(command, stdin)
  requireOk(result, `vm exec ${command}`)
  return trimmed(result.stdout)
}

const winPlatform = () => createWinPlatform(productionWinDeps(() => ({kind: 'unlicensed'})))

function uuidOf(name: string): string {
  const vm = parallelsVm(name)
  if (vm === undefined) throw new Error(`${name} is not registered with Parallels`)
  return vm.uuid
}

// The check runs through vm exec, so its own scheduled task and its own process chain are excluded, as image.ts does.
// A finished elevated run leaves its task Ready until the next elevated run deletes it, so only a Running task counts.
const GUEST_QUIET_SCRIPT = `$ErrorActionPreference = 'Stop'
$vmSelf = Split-Path -Leaf $PSScriptRoot
$vmAll = @(Get-CimInstance Win32_Process)
$vmChain = @()
$vmId = $PID
while ($vmId -and $vmChain -notcontains $vmId) {
  $vmChain += $vmId
  $vmId = ($vmAll | Where-Object ProcessId -eq $vmId | Select-Object -First 1).ParentProcessId
}
$vmPwsh = @($vmAll | Where-Object { $_.Name -eq 'pwsh.exe' -and $vmChain -notcontains $_.ProcessId } | ForEach-Object { if ($_.CommandLine) { $_.CommandLine } else { "pwsh pid $($_.ProcessId)" } })
$vmTasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -like 'vm-*' -and $_.TaskName -ne $vmSelf -and $_.State -eq 'Running' } | ForEach-Object { $_.TaskName })
[Console]::Out.Write((@{pwsh = $vmPwsh; tasks = $vmTasks} | ConvertTo-Json -Compress))`

// Starts vm exec and waits at most boundMs. On expiry the vm exec child is killed and the result is undefined.
async function execWithin(command: string, boundMs: number, stdin?: Uint8Array): Promise<VmResult | undefined> {
  const running = startVm(vmArgs('exec', target, [command]), stdin === undefined ? {} : {stdin})
  const result = await withinBound(running.result, boundMs)
  if (result === undefined) running.signal('SIGKILL')
  return result
}

async function guestLeftovers(): Promise<GuestLeftovers> {
  const result = await execWithin(GUEST_QUIET_SCRIPT, QUIET_CHECK_BOUND_MS)
  if (result === undefined) throw new Error(`the guest leftover check did not answer within ${QUIET_CHECK_BOUND_MS} ms`)
  if (result.code !== 0) throw new Error(`the guest leftover check exited ${result.code}: ${result.stderr}`)
  return parseGuestLeftovers(trimmed(result.stdout))
}

async function leftoverReport(): Promise<string> {
  try {
    return leftoverText(await guestLeftovers())
  } catch (error) {
    return `the leftovers are unknown: ${errorText(error)}`
  }
}

async function failNamingLeftovers(what: string): Promise<never> {
  throw new Error(`${what}; ${await leftoverReport()}`)
}

async function waitForGuestQuiet(): Promise<GuestLeftovers> {
  for (let poll = 1; ; poll++) {
    const left = await guestLeftovers()
    if ((left.pwsh.length === 0 && left.tasks.length === 0) || poll >= GUEST_QUIET_POLLS) return left
    await sleep(POLL_GAP_MS)
  }
}

async function waitForGuestPwsh(): Promise<boolean> {
  for (let poll = 1; poll <= GUEST_QUIET_POLLS; poll++) {
    if ((await guestLeftovers()).pwsh.length > 0) return true
    await sleep(POLL_GAP_MS)
  }
  return false
}

const QUIET = 'no guest pwsh and no vm task left'

// One gray frame of a crop of a PNG, through the host ffmpeg. crop is an ffmpeg crop expression.
function grayCrop(png: string, crop: string): Uint8Array {
  const converted = Bun.spawnSync(['ffmpeg', '-v', 'error', '-i', png, '-vf', `crop=${crop},format=gray`, '-f', 'rawvideo', 'pipe:1'])
  if (converted.exitCode !== 0) throw new Error(`ffmpeg could not crop ${png}: ${converted.stderr.toString()}`)
  return new Uint8Array(converted.stdout)
}

function rgbCrop(png: string, crop: string): Uint8Array {
  const converted = Bun.spawnSync(['ffmpeg', '-v', 'error', '-i', png, '-vf', `crop=${crop},format=rgb24`, '-f', 'rawvideo', 'pipe:1'])
  if (converted.exitCode !== 0) throw new Error(`ffmpeg could not crop ${png}: ${converted.stderr.toString()}`)
  return new Uint8Array(converted.stdout)
}

function captureClone(dir: string, name: string): string {
  const png = join(dir, `${name}.png`)
  realPrlctl.capture(uuidOf(VM), png)
  return png
}

type MediaFacts = {videoStreams: number; duration: number}
const ProbeOutput = z.object({streams: z.array(z.object({codec_type: z.string()}).passthrough()), format: z.object({duration: z.string()}).passthrough()})

function probeMedia(path: string): MediaFacts {
  const probed = Bun.spawnSync(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', path])
  if (probed.exitCode !== 0) throw new Error(`ffprobe failed on ${path}: ${probed.stderr.toString()}`)
  const facts = ProbeOutput.parse(JSON.parse(probed.stdout.toString()))
  return {videoStreams: facts.streams.filter(stream => stream.codec_type === 'video').length, duration: Number(facts.format.duration)}
}

function framePts(path: string): number[] {
  const probed = Bun.spawnSync(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', path])
  if (probed.exitCode !== 0) throw new Error(`ffprobe could not list frames of ${path}: ${probed.stderr.toString()}`)
  return framePtsTimes(probed.stdout.toString())
}

const Recording = z
  .object({startedAt: z.number(), stoppedAt: z.number(), segments: z.array(z.object({movie: z.string(), startedAt: z.number()}).passthrough()).optional()})
  .passthrough()

type StoppedStep = {kept: string; recording: z.infer<typeof Recording>; output: string}

async function recordStep(step: string, during: () => Promise<void>, recordTarget: Target = target): Promise<StoppedStep & {hostSpan: {beforeStart: number; afterStart: number; beforeStop: number; afterStop: number}}> {
  const beforeStart = Date.now()
  const started = await runVm(vmArgs('record start', recordTarget, [step, 'contract caption']))
  requireOk(started, `vm record start ${step}`)
  const afterStart = Date.now()
  await during()
  const beforeStop = Date.now()
  const stopped = await runVm(vmArgs('record stop', recordTarget, []))
  const afterStop = Date.now()
  requireOk(stopped, `vm record stop ${step}`)
  const kept = trimmed(stopped.stdout)
  const recording = Recording.parse(JSON.parse(readFileSync(join(kept, 'recording.json'), 'utf8')))
  const rendered = await runVm(vmArgs('render', recordTarget, [step]))
  requireOk(rendered, `vm render ${step}`)
  return {kept, recording, output: trimmed(rendered.stdout), hostSpan: {beforeStart, afterStart, beforeStop, afterStop}}
}

function timelineEvents(kept: string) {
  const path = join(kept, 'timeline.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .flatMap(line => {
      const parsed = TimelineEventSchema.safeParse(JSON.parse(line))
      return parsed.success ? [parsed.data] : []
    })
}

const CURSOR_SCRIPT = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VmContractCursor {
  [StructLayout(LayoutKind.Sequential)] public struct CursorPoint { public int X; public int Y; }
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool GetPhysicalCursorPos(out CursorPoint point);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern uint GetDpiForSystem();
  public static string Read() {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    CursorPoint point;
    GetPhysicalCursorPos(out point);
    return point.X + " " + point.Y + " " + GetSystemMetrics(0) + " " + GetSystemMetrics(1) + " " + GetDpiForSystem();
  }
}
'@
[Console]::Out.Write([VmContractCursor]::Read())`

async function readCursor(): Promise<{x: number; y: number; width: number; height: number; dpi: number}> {
  const [x, y, width, height, dpi] = (await execText(CURSOR_SCRIPT)).split(' ').map(Number)
  return {x: x ?? Number.NaN, y: y ?? Number.NaN, width: width ?? Number.NaN, height: height ?? Number.NaN, dpi: dpi ?? Number.NaN}
}

const moveCursor = (point: {x: number; y: number}) => winPlatform().guest.performOs(VM, {kind: 'move', point})

describe.skipIf(baseSkip !== undefined)('win contract: base facts', () => {
  test('logs the base Shared Applications/enabled switch, and the launch isolation check accepts it', () => {
    const sharing = realPrlctl.sharing(uuidOf(WIN_BASE))
    const value = sharing.switches['Shared Applications/enabled']
    console.log(`measured: ${WIN_BASE} Shared Applications/enabled = ${value === undefined ? 'absent' : String(value)}`)
    const decision = isolationDecision(sharing, LAUNCH_ALLOWANCE)
    const flagged = !decision.ok && decision.enabled.includes('Shared Applications/enabled')
    expect(flagged).toBe(false)
  })

  test('prlctl --version and prlsrvctl info --license --json parse into a version and an edition', () => {
    const versionText = output(['prlctl', '--version'])
    const infoText = output(['prlsrvctl', 'info', '--license', '--json'])
    console.log(`measured: prlctl --version = ${JSON.stringify(versionText.trim())}`)
    console.log(`measured: prlsrvctl edition = ${parseParallelsEdition(infoText)}`)
    expect(parseParallelsVersion(versionText)).toMatch(/^\d+\.\d+/)
  })

  test('the guest tool cache builds four tools whose files match their recorded hashes', () => {
    const tools = productionWinDeps(() => ({kind: 'unlicensed'})).tools
    const rehashStart = performance.now()
    guestToolSourceKey()
    const rehashMs = performance.now() - rehashStart
    const ensureStart = performance.now()
    const cached = tools.ensure()
    const ensureMs = performance.now() - ensureStart
    console.log(`measured: guest tool source re-hash ${rehashMs.toFixed(0)} ms, tool cache ensure ${ensureMs.toFixed(0)} ms`)
    for (const name of WIN_TOOL_NAMES) expect(sha256(readFileSync(cached.tools[name].path))).toBe(cached.tools[name].sha256)
  })
})

describe.skipIf(suiteSkip !== undefined)('win contract: lifecycle', () => {
  test('up then down leaves no VM, bundle, share folder, slot, or lease, and gives the disk back', async () => {
    const freeBefore = hostFreeBytes()
    const bundle = join(WIN_CLONE_DIR, `${VM}.pvm`)
    const share = shareFor(VM).hostDir
    const held = () => readSlots(SLOT_DIR).some(slot => slot.vm === VM)
    await withVm(target, async () => {
      expect({vm: parallelsVm(VM) !== undefined, bundle: existsSync(bundle), share: existsSync(share), slot: held(), lease: leaseFileExists(target)}).toEqual({
        vm: true,
        bundle: true,
        share: true,
        slot: true,
        lease: true
      })
    })
    expect({vm: parallelsVm(VM) !== undefined, bundle: existsSync(bundle), share: existsSync(share), slot: held(), lease: leaseFileExists(target)}).toEqual({
      vm: false,
      bundle: false,
      share: false,
      slot: false,
      lease: false
    })
    const lost = freeBefore - hostFreeBytes()
    console.log(`measured: free disk after down differs by ${(lost / GB).toFixed(2)} GB`)
    expect(lost).toBeLessThan(DISK_RETURN_SLACK_BYTES)
  })

  test('SIGINT to vm up after the clone exists exits 130 and leaves no VM and no lease', async () => {
    const outcome = await interruptUpAfterClone(target)
    const detail = `vm up stderr: ${outcome.stderr}`
    expect([outcome.cloneSeen, outcome.exited, outcome.exitCode, detail]).toEqual([true, true, SIGNAL_EXIT.SIGINT, detail])
    expect([{vmLeft: outcome.vmLeft, leaseLeft: outcome.leaseLeft}, detail]).toEqual([{vmLeft: false, leaseLeft: false}, detail])
  })

  test('the guest clock is within 1 s of the host right after up', async () => {
    await withVm(target, async () => {
      const sentAt = Date.now()
      const guestMs = Number(await execText(CLOCK_SCRIPT))
      const receivedAt = Date.now()
      const offsetMs = guestMs - (sentAt + receivedAt) / 2
      console.log(`measured: guest clock offset ${offsetMs.toFixed(0)} ms (exec round trip ${receivedAt - sentAt} ms)`)
      expect(Math.abs(offsetMs)).toBeLessThanOrEqual(CLOCK_TOLERANCE_MS + (receivedAt - sentAt) / 2)
      const probeOffset = guestProbe(realPrlctl, Date.now, uuidOf(VM)).clockOffsetMs()
      console.log(`measured: guestProbe clock offset ${probeOffset.toFixed(0)} ms`)
    })
  })

  test('the suspended desktop session survives up: explorer started before the up', async () => {
    const upStarted = Date.now()
    await withVm(target, async () => {
      const explorerMs = Number(await execText('[Console]::Out.Write([DateTimeOffset]::new((Get-Process explorer | Sort-Object StartTime | Select-Object -First 1).StartTime).ToUnixTimeMilliseconds())'))
      expect(explorerMs).toBeLessThan(upStarted)
    })
  })

  test('a fresh clone shows no toast in its first screenshot', async () => {
    const dir = scratch('toast')
    try {
      await withVm(target, async () => {
        const first = captureClone(dir, 'first')
        await sleep(TOAST_WATCH_MS)
        const later = captureClone(dir, 'later')
        const region = `400:220:iw-400:ih-${TASKBAR_PX + 220}`
        const difference = meanAbsoluteDifference(grayCrop(first, region), grayCrop(later, region))
        console.log(`measured: toast region difference ${difference.toFixed(2)} gray levels over ${TOAST_WATCH_MS / 1000} s; first screenshot kept at ${first}`)
        expect(difference).toBeLessThan(SCREEN_STILL_MAD)
      })
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  test('the activation query answers yes or no in a fresh clone', async () => {
    await withVm(target, async () => {
      const activated = winPlatform().activation(VM)
      console.log(`measured: activation in ${VM} = ${String(activated)}`)
      expect(typeof activated).toBe('boolean')
    })
  })
})

describe.skipIf(activationSkip !== undefined)('win contract: identity and activation', () => {
  test('the clone keeps the base SMBIOS UUID, SMBIOS serial, and MAC address', async () => {
    await withVm(target, async () => {
      const identity = (name: string) => {
        const sharing = realPrlctl.sharing(uuidOf(name))
        return {smbiosUuid: sharing.smbiosUuid, smbiosSerial: sharing.smbiosSerial, macAddress: sharing.macAddress}
      }
      expect(identity(VM)).toEqual(identity(WIN_BASE))
    })
  })

  // Task 3 activates the base, so a clone that keeps the base identity must report activated too.
  test('a clone of the activated base is activated', async () => {
    await withVm(target, async () => {
      expect(winPlatform().activation(VM)).toBe(true)
    })
  })
})

describe.skipIf(suiteSkip !== undefined)('win contract: guest', () => {
  beforeAll(() => bringUp(target))
  afterAll(() => bringDown(target))

  test('exec maps guest exit codes, terminating errors, and the last native command', async () => {
    const cases: [string, number][] = [
      ['exit 0', 0],
      ['exit 3', 3],
      ['exit 124', 124],
      ['exit 255', EXIT_OUT_OF_RANGE],
      ['exit 256', EXIT_OUT_OF_RANGE],
      ['exit 1603', EXIT_OUT_OF_RANGE],
      ["throw 'contract terminating error'", 1],
      ['cmd /c exit 5', 5],
      ['cmd /c exit 3; Write-Output ok', 0]
    ]
    for (const [command, code] of cases) {
      const result = await exec(command)
      expect([command, result.code]).toEqual([command, code])
    }
    expect((await exec('exit 1603')).stderr).toContain('guest exit code 1603')
  })

  test('20 runs of a 2 s command each return 7 and run exactly once', async () => {
    const counter = '(Join-Path $env:TEMP "vm-contract-count.txt")'
    await execText(`if (Test-Path -LiteralPath ${counter}) { Remove-Item -LiteralPath ${counter} }`)
    for (let run = 0; run < 20; run++) {
      const result = await exec(`Add-Content -LiteralPath ${counter} -Value x; Start-Sleep 2; Write-Output run; exit 7`)
      expect([run, result.code, trimmed(result.stdout)]).toEqual([run, 7, 'run'])
    }
    expect(await execText(`@(Get-Content -LiteralPath ${counter}).Count`)).toBe('20')
  })

  test('exec stdout carries binary bytes unchanged', async () => {
    const received = await exec(
      '$vmBytes = [byte[]]::new(65536); [Random]::new().NextBytes($vmBytes); [IO.File]::WriteAllBytes((Join-Path $env:TEMP "vm-contract-bin"), $vmBytes); $vmOut = [Console]::OpenStandardOutput(); $vmOut.Write($vmBytes, 0, $vmBytes.Length); $vmOut.Flush()'
    )
    expect(received.code).toBe(0)
    expect(received.stdout.length).toBe(65536)
    expect(await execText('(Get-FileHash -Algorithm SHA256 (Join-Path $env:TEMP "vm-contract-bin")).Hash.ToLower()')).toBe(sha256(received.stdout))
  })

  test('exec stdin carries binary bytes unchanged', async () => {
    const sent = crypto.getRandomValues(new Uint8Array(1024 * 1024))
    const hashed = await execText(STDIN_HASH_SCRIPT, sent)
    expect(hashed).toBe(sha256(sent))
  })

  test('exec with no stdin, or an empty one, reads end of file at once', async () => {
    for (const stdin of [undefined, new Uint8Array(0)]) expect(await execText('$vmIn = [Console]::OpenStandardInput(); $vmBuffer = [IO.MemoryStream]::new(); $vmIn.CopyTo($vmBuffer); $vmBuffer.Length', stdin)).toBe('0')
  })

  test('a prompt with no stdin fails fast instead of waiting', async () => {
    const startedAt = Date.now()
    const result = await execWithin("Read-Host 'contract prompt'", READ_HOST_BOUND_MS)
    if (result === undefined) return failNamingLeftovers(`Read-Host with no stdin did not end within ${READ_HOST_BOUND_MS} ms, so the case killed vm exec`)
    console.log(`measured: Read-Host with no stdin ended with ${result.code} after ${Date.now() - startedAt} ms`)
    expect(result.code).not.toBe(0)
  })

  test('exec delivers quoted text byte for byte', async () => {
    const corpus = [
      `it's "quoted" and 'single'`,
      'literal $HOME and `backticks` and \\backslash',
      'literal %VAR% and $env:X and !history and *glob*',
      'smart ‘single’ and “double” quotes',
      'café é 日本語 مرحبا',
      'rocket \u{1F680} and family \u{1F468}‍\u{1F469}‍\u{1F467}',
      'line one\nline two\n\nline four',
      'The quick brown fox, "jumps" over the lazy dog\'s $env:PATH. '.repeat(40)
    ]
    expect(encode(corpus.at(-1) ?? '').length).toBeGreaterThan(2048)
    for (const text of corpus) {
      const result = await exec(`[Console]::Out.Write(${psLiteral(text)})`)
      expect([text, result.code, decode(result.stdout)]).toEqual([text, 0, text])
    }
  })

  test('JSON on stdin reaches ConvertFrom-Json intact', async () => {
    expect(await execText('([Console]::In.ReadToEnd() | ConvertFrom-Json).name', encode(JSON.stringify({name: 'café 日本'})))).toBe('café 日本')
  })

  test('git and tar are on the guest PATH', async () => {
    expect(await execText('(git --version) -match "^git version"')).toBe('True')
    expect((await exec('tar --version')).code).toBe(0)
  })

  test('output is UTF-8 with no BOM, no NUL byte, and no CLIXML on stderr', async () => {
    const result = await exec("Write-Output 'héllo'; Write-Error 'contract error'; Write-Warning 'contract warning'; exit 0")
    const text = decode(result.stdout)
    console.log(`measured: Write-Output line ending ${JSON.stringify(text.slice(text.indexOf('o') + 1))}`)
    expect(Array.from(result.stdout.slice(0, 3))).not.toEqual([0xef, 0xbb, 0xbf])
    expect(result.stdout.includes(0)).toBe(false)
    expect(text).toMatch(/^héllo\r?\n$/)
    expect(result.stderr).not.toContain('#< CLIXML')
    expect(result.stderr).toContain('contract error')
  })

  test('the command runs in ~/wt', async () => {
    expect(await execText('(Get-Location).Path -eq (Join-Path $env:USERPROFILE "wt")')).toBe('True')
  })

  test('a closed host pipe ends exec with 141 and leaves no vm task and no pwsh', async () => {
    const running = startVmThroughHead(vmArgs('exec', target, ['while ($true) { Write-Output y }']))
    try {
      const result = await withinBound(running.result, PIPE_CLOSE_BOUND_MS)
      if (result === undefined) return failNamingLeftovers(`vm exec | head -1 did not end within ${PIPE_CLOSE_BOUND_MS} ms, so the case killed the pipeline`)
      expect(result.code).toBe(141)
      expect(leftoverText(await waitForGuestQuiet())).toBe(QUIET)
    } finally {
      running.signal('SIGKILL')
    }
  })

  test('SIGINT during Start-Sleep 600 exits 130 and leaves no vm task and no pwsh', async () => {
    const running = startVm(vmArgs('exec', target, ['Start-Sleep 600']))
    try {
      expect(await waitForGuestPwsh()).toBe(true)
      running.signal('SIGINT')
      const result = await withinBound(running.result, SIGINT_EXIT_BOUND_MS)
      if (result === undefined) return failNamingLeftovers(`vm exec did not exit within ${SIGINT_EXIT_BOUND_MS} ms of SIGINT, so the case killed it`)
      expect(result.code).toBe(SIGNAL_EXIT.SIGINT)
      expect(leftoverText(await waitForGuestQuiet())).toBe(QUIET)
    } finally {
      running.signal('SIGKILL')
    }
  })

  test('two concurrent execs each get their own output and code while one outlives the sweep heartbeat age', async () => {
    const long = exec(`Start-Sleep -Milliseconds ${SWEEP_HEARTBEAT_AGE_MS + 5000}; Write-Output long; exit 4`)
    await sleep(1000)
    for (let round = 0; round < 3; round++) {
      const short = await exec('Write-Output short; exit 5')
      expect([round, short.code, trimmed(short.stdout)]).toEqual([round, 5, 'short'])
    }
    const finished = await long
    expect([finished.code, trimmed(finished.stdout)]).toEqual([4, 'long'])
  })

  test('removing a live run folder ends the run and leaves no pwsh', async () => {
    const runsDir = join(shareFor(VM).hostDir, 'runs')
    const before = new Set(existsSync(runsDir) ? readdirSync(runsDir) : [])
    const running = startVm(vmArgs('exec', target, ['Start-Sleep 120']))
    try {
      expect(await waitForGuestPwsh()).toBe(true)
      const fresh = readdirSync(runsDir).filter(name => !before.has(name))
      expect(fresh.length).toBe(1)
      for (const name of fresh) rmSync(join(runsDir, name), {recursive: true, force: true})
      const ended = await withinBound(running.result, LAUNCHER_GONE_BOUND_MS)
      console.log(`measured: vm exec after its run folder was removed ended with ${ended === undefined ? 'no exit within the bound' : ended.code}`)
      if (ended === undefined) return failNamingLeftovers(`vm exec did not end within ${LAUNCHER_GONE_BOUND_MS} ms of its run folder removal, so the case killed it`)
      expect(leftoverText(await waitForGuestQuiet())).toBe(QUIET)
    } finally {
      running.signal('SIGKILL')
    }
  })

  test('push from the inbox then pull back returns the same bytes', async () => {
    const inbox = inboxDir(VM)
    mkdirSync(inbox, {recursive: true})
    const name = 'contract-push.bin'
    const sent = crypto.getRandomValues(new Uint8Array(256 * 1024))
    writeFileSync(join(inbox, name), sent)
    try {
      const pushed = await runVm(vmArgs('push', target, [name]))
      requireOk(pushed, `vm push ${name}`)
      const guestPath = trimmed(pushed.stdout)
      expect(guestPath.endsWith(`\\${name}`)).toBe(true)
      expect(await execText(`(Get-FileHash -Algorithm SHA256 -LiteralPath ${psLiteral(guestPath)}).Hash.ToLower()`)).toBe(sha256(sent))
      const pulled = await runVm(vmArgs('pull', target, [guestPath]))
      expect([pulled.code, decode(pulled.stdout)]).toEqual([0, `${pulledPath(name)}\n`])
      expect(sha256(readFileSync(pulledPath(name)))).toBe(sha256(sent))
    } finally {
      rmSync(join(inbox, name), {force: true})
      rmSync(pulledPath(name), {force: true})
    }
  })

  test('pull copies a guest file byte for byte', async () => {
    const [guestPath = '', hash = ''] = (
      await execText(
        '$vmPath = Join-Path $env:TEMP "vm-contract-pull.bin"; $vmBytes = [byte[]]::new(4096); [Random]::new().NextBytes($vmBytes); [IO.File]::WriteAllBytes($vmPath, $vmBytes); "$vmPath $((Get-FileHash -Algorithm SHA256 $vmPath).Hash.ToLower())"'
      )
    ).split(' ')
    try {
      const pulled = await runVm(vmArgs('pull', target, [guestPath]))
      expect([pulled.code, decode(pulled.stdout)]).toEqual([0, `${pulledPath('vm-contract-pull.bin')}\n`])
      expect(sha256(readFileSync(pulledPath('vm-contract-pull.bin')))).toBe(hash)
    } finally {
      rmSync(pulledPath('vm-contract-pull.bin'), {force: true})
    }
  })

  test('push refuses unusable --to targets and a non-ASCII name with 64, and pull refuses --to', async () => {
    const inbox = inboxDir(VM)
    mkdirSync(inbox, {recursive: true})
    writeFileSync(join(inbox, 'contract-refused.txt'), 'refused\n')
    try {
      for (const to of ['C:', 'wt\\..\\outside', 'wt\\CON', 'wt\\bad|name', '\\\\Mac']) {
        const pushed = await runVm(vmArgs('push', target, ['contract-refused.txt', '--to', to]))
        expect([to, pushed.code]).toEqual([to, EXIT.usage])
      }
      const nonAscii = 'café-日本.bin'
      writeFileSync(join(inbox, nonAscii), 'refused\n')
      expect((await runVm(vmArgs('push', target, [nonAscii]))).code).toBe(EXIT.usage)
    } finally {
      rmSync(join(inbox, 'contract-refused.txt'), {force: true})
      rmSync(join(inbox, 'café-日本.bin'), {force: true})
    }
    const pulled = await runVm(vmArgs('pull', target, ['C:\\Windows\\win.ini', '--to', PULL_DIR]))
    expect(pulled.code).toBe(EXIT.usage)
    expect(pulled.stderr).toContain(`It writes the file to ${pulledPath('win.ini')}`)
  })

  test('the guest sees only the transfer share', async () => {
    const drives = await execText('(Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Root }) -join "|"')
    expect(drives.split('|').filter(root => root.startsWith('\\\\'))).toEqual([])
    const netUse = await execText('net use | Out-String')
    expect(netUse.match(/\\\\Mac\\[^\s\\]+/gi)?.filter(share => share.toLowerCase() !== '\\\\mac\\vm-xfer') ?? []).toEqual([])
    expect(await execText('Test-Path -LiteralPath "\\\\Mac\\Home"')).toBe('False')
  })

  test('exec opens no window on the guest screen', async () => {
    const dir = scratch('window')
    try {
      const before = captureClone(dir, 'before')
      const running = exec('Start-Sleep 4')
      await sleep(2000)
      const during = captureClone(dir, 'during')
      expect((await running).code).toBe(0)
      const screen = `iw:ih-${TASKBAR_PX}:0:0`
      const difference = meanAbsoluteDifference(grayCrop(before, screen), grayCrop(during, screen))
      console.log(`measured: screen difference during exec ${difference.toFixed(2)} gray levels`)
      expect(difference).toBeLessThan(SCREEN_STILL_MAD)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  test('a file the guest writes to the share carries the host clock as its mtime', async () => {
    const name = 'contract-stamp'
    const hostPath = join(shareFor(VM).hostDir, name)
    try {
      const sentAt = Date.now()
      const guestMs = Number(
        await execText(`$vmMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); [IO.File]::WriteAllText(${psLiteral(`${shareFor(VM).guestUnc}\\${name}`)}, 'stamp'); [Console]::Out.Write($vmMs)`)
      )
      const receivedAt = Date.now()
      const mtimeMs = statSync(hostPath).mtimeMs
      console.log(`measured: stamp mtime minus guest clock ${(mtimeMs - guestMs).toFixed(0)} ms, exec window ${sentAt}..${receivedAt}, mtime ${mtimeMs.toFixed(0)}`)
      expect(mtimeMs).toBeGreaterThanOrEqual(sentAt - STAMP_MTIME_SLACK_MS)
      expect(mtimeMs).toBeLessThanOrEqual(receivedAt + STAMP_MTIME_SLACK_MS)
    } finally {
      rmSync(hostPath, {force: true})
    }
  })

  test('SendInput from the emulated x64 vm-session puts the cursor on 0, 1, the center, and width-1', async () => {
    const screen = await readCursor()
    console.log(`measured: guest screen ${screen.width}x${screen.height}, system DPI ${screen.dpi}`)
    const points = [
      {x: 0, y: 0},
      {x: 1, y: 1},
      {x: Math.floor(screen.width / 2), y: Math.floor(screen.height / 2)},
      {x: screen.width - 1, y: screen.height - 1}
    ]
    for (const point of points) {
      await moveCursor(point)
      const landed = await readCursor()
      console.log(`measured: move to ${point.x},${point.y} landed at ${landed.x},${landed.y}`)
      expect(Math.abs(landed.x - point.x)).toBeLessThanOrEqual(CURSOR_SLACK_PX)
      expect(Math.abs(landed.y - point.y)).toBeLessThanOrEqual(CURSOR_SLACK_PX)
    }
  })

  test('disconnecting the host sound input twice leaves it disconnected', () => {
    const uuid = uuidOf(VM)
    const outcomes = [0, 1].map(() => {
      try {
        for (const change of micChanges({mic: 'none'})) realPrlctl.set(uuid, change)
        return 'ok'
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })
    console.log(`measured: --device-set --disconnect twice: ${JSON.stringify(outcomes)}`)
    const inputs = realPrlctl.sharing(uuid).devices.filter(device => /^sound\d+\/input$/.test(device.kind))
    expect(inputs.filter(device => device.connected)).toEqual([])
  })

  test('prlctl exec carries stdin bytes to stdout unchanged', async () => {
    const sent = crypto.getRandomValues(new Uint8Array(64 * 1024))
    const echoed = await realPrlctl.exec(
      uuidOf(VM),
      'system',
      ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$vmIn = [Console]::OpenStandardInput(); $vmOut = [Console]::OpenStandardOutput(); $vmIn.CopyTo($vmOut); $vmOut.Flush()'],
      sent
    )
    expect(echoed.hostCode).toBe(0)
    expect(sha256(echoed.stdout)).toBe(sha256(sent))
  })

  // The pf gate is parked (owner, 2026-10-26), so reach to the Mac and the LAN is logged for the hardening task, not asserted.
  // A ping that cannot leave the guest (an IPv6 host address) is a non-terminating error, which exits 1, so it counts as False.
  test('the guest can reach the internet, and the run logs whether it reaches the Mac and the local network', async () => {
    const facts = sharedNetworkFacts(parseSharedNetwork(output(['prlsrvctl', 'net', 'info', 'Shared'])), parseInterfaces(output(['ifconfig'])))
    for (const address of [...facts.hostAddresses, '192.168.0.1']) {
      const reached = await execText(`try { Test-Connection -TargetName ${psLiteral(address)} -Count 1 -TimeoutSeconds 2 -Quiet -ErrorAction Stop } catch { $false }`)
      console.log(`measured: guest reaches ${address} = ${reached}`)
    }
    expect(await execText('(Invoke-WebRequest -Uri https://www.google.com -UseBasicParsing -TimeoutSec 20).StatusCode')).toBe('200')
  })
})

const EXIT_OUT_OF_RANGE = 125
const STDIN_HASH_SCRIPT =
  '$vmIn = [Console]::OpenStandardInput(); $vmBuffer = [IO.MemoryStream]::new(); $vmIn.CopyTo($vmBuffer); [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($vmBuffer.ToArray())).ToLower()'

describe.skipIf(suiteSkip !== undefined)('win contract: recording', () => {
  beforeAll(() => bringUp(target))
  afterAll(() => bringDown(target))

  test('a 5 s step recorded right after up renders with one stream, its wall time, its frame rate, and its marks', async () => {
    const step = 'contract-step'
    const stopped = await recordStep(step, async () => {
      await sleep(2500)
      const marked = await runVm(vmArgs('record mark', target, ['note', 'contract mark']))
      expect(marked.code).toBe(0)
      await sleep(2500)
    })
    try {
      const {recording, hostSpan} = stopped
      const span = recording.stoppedAt - recording.startedAt
      expect(span).toBeGreaterThanOrEqual((hostSpan.beforeStop - hostSpan.afterStart) / 1000 - CLOCK_SLACK_SECONDS)
      expect(span).toBeLessThanOrEqual((hostSpan.afterStop - hostSpan.beforeStart) / 1000 + CLOCK_SLACK_SECONDS)
      const media = probeMedia(stopped.output)
      expect(media.videoStreams).toBe(1)
      expect(Math.abs(media.duration - span)).toBeLessThan(RENDER_FRAME_SLACK_SECONDS)
      const segment = join(stopped.kept, 'segment-1.mkv')
      const pts = framePts(segment)
      const fps = (pts.length - 1) / ((pts.at(-1) ?? 0) - (pts[0] ?? 0))
      console.log(`measured: segment frame rate ${fps.toFixed(2)} fps over ${pts.length} frames`)
      expect(fps).toBeGreaterThanOrEqual(RECORD_FPS_FLOOR)
      expect(fps).toBeLessThanOrEqual(RECORD_FPS_CEILING)
      const notes = timelineEvents(stopped.kept).filter(event => event.kind === 'note')
      expect(notes.length).toBe(1)
      for (const note of notes) {
        expect(note.at).toBeGreaterThanOrEqual(recording.startedAt)
        expect(note.at).toBeLessThanOrEqual(recording.stoppedAt)
      }
    } finally {
      rmSync(stopped.output, {force: true})
      rmSync(stopped.kept, {recursive: true, force: true})
    }
  })

  test('the capture lag from a cursor move to its first frame is within the bound', async () => {
    const screen = await readCursor()
    const center = {x: Math.floor(screen.width / 2), y: Math.floor(screen.height / 2)}
    await moveCursor({x: 0, y: 0})
    const acted: {at: number}[] = []
    const stopped = await recordStep('contract-lag', async () => {
      await sleep(1500)
      acted.push({at: await moveCursor(center)})
      await sleep(1500)
    })
    try {
      const segment = join(stopped.kept, 'segment-1.mkv')
      const segmentStart = stopped.recording.segments?.[0]?.startedAt ?? stopped.recording.startedAt
      const side = 64
      const crop = `${side}:${side}:${center.x - side / 2}:${center.y - side / 2}`
      const decoded = Bun.spawnSync(['ffmpeg', '-v', 'error', '-i', segment, '-vf', `crop=${crop},format=gray`, '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'])
      expect(decoded.exitCode).toBe(0)
      const pts = framePts(segment)
      const changed = firstChangedFrame(new Uint8Array(decoded.stdout), side * side, CURSOR_MOVED_MAD)
      expect(changed).toBeDefined()
      const actedAt = acted[0]?.at ?? Number.NaN
      const frameAt = segmentStart + (pts[changed ?? 0] ?? Number.NaN) - (pts[0] ?? 0)
      const lagMs = (frameAt - actedAt) * 1000
      console.log(`measured: capture lag ${lagMs.toFixed(0)} ms (first changed frame ${String(changed)})`)
      expect(lagMs).toBeGreaterThanOrEqual(-1000 / RECORD_FPS)
      expect(lagMs).toBeLessThanOrEqual(CAPTURE_LAG_BOUND_MS)
    } finally {
      rmSync(stopped.output, {force: true})
      rmSync(stopped.kept, {recursive: true, force: true})
    }
  })

  test('the gdigrab fallback records a playable segment with the recorder flags', async () => {
    const movie = '$env:TEMP\\vm-contract-gdigrab.mkv'
    const argv = recordArgv('gdigrab', 'MOVIE')
    const flags = [...argv.slice(0, -1), '-t', '3'].map(psLiteral).join(' ')
    const guestMovie = await execText(`$vmMovie = "${movie}"; & ${psLiteral(GUEST_FFMPEG_PATH)} ${flags} $vmMovie | Out-Null; if ($LASTEXITCODE) { exit $LASTEXITCODE }; [Console]::Out.Write($vmMovie)`)
    const pulled = await runVm(vmArgs('pull', target, [guestMovie]))
    expect(pulled.code).toBe(0)
    const local = trimmed(pulled.stdout)
    try {
      const media = probeMedia(local)
      expect(media.videoStreams).toBe(1)
      expect(media.duration).toBeGreaterThan(2)
    } finally {
      rmSync(local, {force: true})
    }
  })

  test('killing ffmpeg mid-segment still leaves a step that renders', async () => {
    const stopped = await recordStep('contract-kill', async () => {
      await sleep(2000)
      const killed = await execElevated('Stop-Process -Name ffmpeg -Force')
      expect(killed.code).toBe(0)
      await sleep(4000)
    })
    try {
      const media = probeMedia(stopped.output)
      console.log(`measured: rendered ${media.duration.toFixed(2)} s for a recorded span of ${(stopped.recording.stoppedAt - stopped.recording.startedAt).toFixed(2)} s after a kill`)
      expect(media.videoStreams).toBe(1)
    } finally {
      rmSync(stopped.output, {force: true})
      rmSync(stopped.kept, {recursive: true, force: true})
    }
  })
})

const McpMessage = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    result: z
      .object({content: z.array(z.object({text: z.string().optional()}).passthrough()).optional(), isError: z.boolean().optional()})
      .passthrough()
      .optional(),
    error: z.object({message: z.string()}).passthrough().optional()
  })
  .passthrough()

type McpReply = {text: string; isError: boolean; elapsedMs: number}
type McpSession = {call: (tool: string, args: Record<string, unknown>) => Promise<McpReply>; close: () => Promise<number | undefined>}

async function openMcp(): Promise<McpSession> {
  const session = startVmPiped(vmArgs('browser', target, []))
  const ids = {next: 1}
  const replyTo = async (id: number): Promise<z.infer<typeof McpMessage>> => {
    for (;;) {
      const line = await session.lines()
      if (line === undefined) throw new Error(`vm browser ended before reply ${id}: ${await session.stderr}`)
      const parsed = McpMessage.safeParse(JSON.parse(line))
      if (parsed.success && parsed.data.id === id) return parsed.data
    }
  }
  const request = async (method: string, params: unknown): Promise<z.infer<typeof McpMessage>> => {
    const id = ids.next
    ids.next += 1
    session.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`)
    const reply = await withinBound(replyTo(id), MCP_REPLY_BOUND_MS)
    if (reply === undefined) throw new Error(`vm browser sent no reply to ${method} within ${MCP_REPLY_BOUND_MS} ms`)
    return reply
  }
  await request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'vm-contract', version: '1'}})
  session.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`)
  return {
    call: async (tool, args) => {
      const startedAt = performance.now()
      const reply = await request('tools/call', {name: tool, arguments: args})
      const text = (reply.result?.content ?? []).map(part => part.text ?? '').join('\n')
      return {text: reply.error?.message ?? text, isError: reply.error !== undefined || reply.result?.isError === true, elapsedMs: performance.now() - startedAt}
    },
    close: async () => {
      session.end()
      const code = await withinBound(session.exited, BROWSER_EXIT_BOUND_MS)
      if (code === undefined) session.kill()
      return code
    }
  }
}

async function evaluate(session: McpSession, fn: string): Promise<unknown> {
  const reply = await session.call('browser_evaluate', {function: fn})
  expect([reply.isError, reply.text]).toEqual([false, reply.text])
  const match = /### Result\n([\s\S]*?)(?:\n### |$)/.exec(reply.text)
  return JSON.parse(match?.[1] ?? 'null')
}

const PAGE_SETUP = `() => {
  document.title = 'vm contract';
  document.body.innerHTML = '<button id="vm-button" style="position:fixed;left:200px;top:200px;width:240px;height:120px;background:#ff0000;color:#ffffff;border:0">${BUTTON_LABEL}</button><textarea id="vm-text" style="position:fixed;left:200px;top:400px"></textarea>';
  window.vmClicks = 0;
  window.vmKeys = [];
  document.getElementById('vm-button').addEventListener('click', () => { window.vmClicks += 1; });
  window.addEventListener('keydown', event => window.vmKeys.push(event.key));
  return true;
}`

async function openContractPage(): Promise<{session: McpSession; buttonRef: string}> {
  const session = await openMcp()
  const navigated = await session.call('browser_navigate', {url: 'about:blank'})
  expect([navigated.isError, navigated.text]).toEqual([false, navigated.text])
  expect(await evaluate(session, PAGE_SETUP)).toBe(true)
  const snapshot = await session.call('browser_snapshot', {})
  const line = snapshot.text.split('\n').find(entry => entry.includes(BUTTON_LABEL)) ?? ''
  const buttonRef = /\[ref=([^\]]+)\]/.exec(line)?.[1] ?? ''
  expect([buttonRef !== '', line]).toEqual([true, line])
  return {session, buttonRef}
}

describe.skipIf(suiteSkip !== undefined)('win contract: browser', () => {
  beforeAll(() => bringUp(target))
  afterAll(() => bringDown(target))

  test('vm browser clicks through Playwright MCP, starts node with no window, writes only to browser-output, and ends on EOF', async () => {
    const startedAt = Number(await execText('[Console]::Out.Write([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())'))
    const {session, buttonRef} = await openContractPage()
    try {
      const clicked = await session.call('browser_click', {element: BUTTON_LABEL, target: buttonRef})
      expect([clicked.isError, clicked.text]).toEqual([false, clicked.text])
      expect(await evaluate(session, '() => window.vmClicks')).toBe(1)
      const screenshot = await session.call('browser_take_screenshot', {})
      expect(screenshot.isError).toBe(false)
      expect(await execText('@(Get-Process node -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0).Count')).toBe('0')
    } finally {
      expect(await session.close()).toBe(0)
    }
    const written = await execText(
      `$vmSince = [DateTimeOffset]::FromUnixTimeMilliseconds(${startedAt}).LocalDateTime; @(Get-ChildItem -LiteralPath $env:USERPROFILE, 'C:\\ProgramData\\vm' -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -gt $vmSince -and $_.Name -match '^(page|console|network)-.*\\.(png|jpe?g|yml|yaml|log|txt)$' -and -not $_.FullName.StartsWith(${psLiteral(BROWSER_OUTPUT_DIR)}) } | ForEach-Object FullName) -join '|'`
    )
    expect(written).toBe('')
    expect(Number(await execText(`@(Get-ChildItem -LiteralPath ${psLiteral(BROWSER_OUTPUT_DIR)} -Recurse -File -ErrorAction SilentlyContinue).Count`))).toBeGreaterThan(0)
  })

  test('a recorded browser click lands on the timeline at the screen point of the element, within the tap delay bound', async () => {
    const dir = scratch('chip')
    const {session, buttonRef} = await openContractPage()
    const clicks: McpReply[] = []
    try {
      const stopped = await recordStep('contract-chip', async () => {
        await sleep(1000)
        clicks.push(await session.call('browser_click', {element: BUTTON_LABEL, target: buttonRef}))
        await sleep(1000)
      })
      try {
        const [click] = timelineEvents(stopped.kept).filter(event => event.kind === 'click')
        expect(click?.point).toBeDefined()
        const point = click?.point ?? {x: Number.NaN, y: Number.NaN}
        console.log(`measured: browser click took ${clicks[0]?.elapsedMs.toFixed(0)} ms while recording; chip point ${point.x},${point.y}`)
        expect(clicks[0]?.elapsedMs ?? Number.POSITIVE_INFINITY).toBeLessThan(TAP_DELAY_BOUND_MS + MCP_REPLY_BOUND_MS / 12)
        const png = captureClone(dir, 'chip')
        const color = meanRgb(rgbCrop(png, `5:5:${Math.round(point.x) - 2}:${Math.round(point.y) - 2}`))
        console.log(`measured: color under the chip point ${JSON.stringify(color)}`)
        expect(color.red).toBeGreaterThan(200)
        expect(color.green).toBeLessThan(60)
        expect(color.blue).toBeLessThan(60)
      } finally {
        rmSync(stopped.output, {force: true})
        rmSync(stopped.kept, {recursive: true, force: true})
      }
    } finally {
      await session.close()
      rmSync(dir, {recursive: true, force: true})
    }
  })

  test('the probe the tap runs and screenPoint agree with the button the page drew', async () => {
    const {session, buttonRef} = await openContractPage()
    try {
      const reply = await session.call('browser_evaluate', {target: buttonRef, element: BUTTON_LABEL, function: PROBE_FUNCTION})
      const probe = parseProbe(reply.text)
      expect(probe).toBeDefined()
      const point = probe === undefined ? {x: Number.NaN, y: Number.NaN} : screenPoint(probe)
      const dir = scratch('probe')
      try {
        const color = meanRgb(rgbCrop(captureClone(dir, 'probe'), `5:5:${Math.round(point.x) - 2}:${Math.round(point.y) - 2}`))
        expect(color.red).toBeGreaterThan(200)
      } finally {
        rmSync(dir, {recursive: true, force: true})
      }
    } finally {
      await session.close()
    }
  })

  test('the key-50 display wake types nothing into the focused page', async () => {
    const {session} = await openContractPage()
    try {
      await evaluate(session, "() => { document.getElementById('vm-text').focus(); return true; }")
      realPrlctl.wakeDisplay(uuidOf(VM))
      await sleep(1000)
      const state = await evaluate(session, "() => ({value: document.getElementById('vm-text').value, keys: window.vmKeys, focused: document.hasFocus()})")
      console.log(`measured: after the wake key ${JSON.stringify(state)}`)
      expect(state).toMatchObject({value: ''})
    } finally {
      await session.close()
    }
  })

  test('a session import reaches the guest Chrome through cdp-forward and the relay', async () => {
    const {session} = await openContractPage()
    try {
      expect(() => winPlatform().guest.injectSession(VM, [], {port: WIN_CHROME_PORT, url: undefined})).not.toThrow()
    } finally {
      await session.close()
    }
  })
})

describe.skipIf(suiteSkip !== undefined)('win contract: slot refusal', () => {
  beforeAll(() => bringUp(target))
  afterAll(() => bringDown(target))

  test('a second win up exits 75 and names the clone that holds the slot', async () => {
    try {
      const refused = await upSecondWin('win')
      expect([refused.code, refused.stderr.includes(VM)]).toEqual([EXIT.tempFail, true])
      expect({vm: parallelsVm(SECOND_WIN_VM) !== undefined, lease: secondLeaseFileExists()}).toEqual({vm: false, lease: false})
    } finally {
      await downSecondWinIfLeft()
    }
  })
})

const ISOLATION_SUITE = 'contract isolation case'
const COPY_STATE_POLL_MS = 250

// Samples the copy's state while work runs, so a resume that ends before work does is still seen.
async function copyStatesDuring<Result>(uuid: string, work: Promise<Result>): Promise<{result: Result; states: string[]}> {
  const states: string[] = []
  const finished = {done: false}
  const sampling = (async () => {
    while (!finished.done) {
      const state = realPrlctl.list().find(vm => vm.uuid === uuid)?.state
      if (state !== undefined) states.push(state)
      await sleep(COPY_STATE_POLL_MS)
    }
  })()
  try {
    return {result: await work, states}
  } finally {
    finished.done = true
    await sampling
  }
}

// Its own describe: no Parallels guest may run, the reserved clone included. Slot 1 is held by a slot file that names
// this process, so vm up takes slot 2 and its base, the doctored copy.
describe.skipIf(suiteSkip !== undefined)('win contract: isolation refusal', () => {
  test('a base with an extra host share makes vm up exit 78, the copy never runs, and nothing is left', async () => {
    const base = parallelsVm(WIN_BASE)
    if (base === undefined) throw new Error(`${WIN_BASE} is not registered with Parallels`)
    expect(base.state).toBe('suspended')
    const copyPath = join(WIN_CLONE_DIR, `${SECOND_WIN_BASE}.pvm`)
    const preflight = isolationPreflightReason(copyPath)
    if (preflight !== undefined) return skipAtRuntime(ISOLATION_SUITE, preflight)
    const held = holdWinSlotOne()
    if (!held.ok) return skipAtRuntime(ISOLATION_SUITE, `slot busy: ${held.reason}`)
    const extraDir = scratch('extra-share')
    const copy: {created: boolean; registeredUuid: string | undefined} = {created: false, registeredUuid: undefined}
    const undo = (): string | undefined => {
      const plan = copyCleanupPlan({...copy, baseUuid: base.uuid, copyPath, listed: realPrlctl.list()})
      if (plan.deleteUuid !== undefined) realPrlctl.unregisterAndDelete(plan.deleteUuid)
      if (plan.removeBundle) fileBundleStore.remove(copyPath)
      if (parallelsVm(SECOND_WIN_VM) !== undefined || secondLeaseFileExists()) downSync(SECOND_WIN_PR, 'win')
      held.value.release()
      rmSync(extraDir, {recursive: true, force: true})
      return plan.leftover
    }
    const forget = onInterrupt(() => void undo())
    const outcome: {leftover: string | undefined} = {leftover: undefined}
    try {
      fileBundleStore.copyOnWrite(base.home, copyPath)
      copy.created = true
      expect(parallelsVm(WIN_BASE)?.state).toBe('suspended')
      const renamed = withCloneIdentity(fileBundleStore.readConfig(copyPath), SECOND_WIN_BASE, WIN_BASE)
      fileBundleStore.writeConfig(copyPath, withExtraHostShare(renamed, {name: 'contract-extra', path: extraDir}))
      copy.registeredUuid = realPrlctl.register(copyPath)
      expect(copy.registeredUuid).not.toBe(base.uuid)
      const {result: refused, states} = await copyStatesDuring(copy.registeredUuid, upSecondWin('win-two-slots'))
      console.log(`measured: copy states during vm up: ${JSON.stringify(states)}`)
      expect([refused.code, refused.stderr.includes('host share contract-extra')]).toEqual([EXIT.config, true])
      expect(everLeftIdle(states)).toBe(false)
      expect({
        vm: parallelsVm(SECOND_WIN_VM) !== undefined,
        bundle: existsSync(join(WIN_CLONE_DIR, `${SECOND_WIN_VM}.pvm`)),
        slot: readSlots(SLOT_DIR).some(slot => slot.vm === SECOND_WIN_VM),
        lease: secondLeaseFileExists()
      }).toEqual({vm: false, bundle: false, slot: false, lease: false})
    } finally {
      outcome.leftover = undo()
      forget()
    }
    expect(outcome.leftover).toBeUndefined()
  })
})

describe.skipIf(parallelSkip !== undefined)('win contract: mac and win in parallel', () => {
  test('mac and win up for one PR at once give two leases, and their recordings do not collide', async () => {
    const ups = await Promise.allSettled([bringUp(macTarget), bringUp(target)])
    try {
      for (const up of ups) expect(up.status).toBe('fulfilled')
      expect({mac: leaseFileExists(macTarget), win: leaseFileExists(target)}).toEqual({mac: true, win: true})
      const steps = await Promise.all([recordStep('contract-par', () => sleep(2000), macTarget), recordStep('contract-par', () => sleep(2000), target)])
      const [macStep, winStep] = steps
      expect(macStep.output).not.toBe(winStep.output)
      expect(macStep.kept).not.toBe(winStep.kept)
      for (const step of steps) expect(probeMedia(step.output).videoStreams).toBe(1)
      for (const step of steps) {
        rmSync(step.output, {force: true})
        rmSync(step.kept, {recursive: true, force: true})
      }
    } finally {
      await Promise.allSettled([bringDown(macTarget), bringDown(target)])
    }
  })
})

describe.skipIf(suiteSkip !== undefined)('win contract: restart', () => {
  test('after vm restart win the desktop user signs in within the bound, and exec finds the new session', async () => {
    await withVm(target, async () => {
      const restartStarted = Date.now()
      const restarted = await runVm(vmArgs('restart', target, ['--headless']))
      requireOk(restarted, 'vm restart')
      expect(await execText('Write-Output ok')).toBe('ok')
      const explorerMs = Number(await execText('[Console]::Out.Write([DateTimeOffset]::new((Get-Process explorer | Sort-Object StartTime | Select-Object -First 1).StartTime).ToUnixTimeMilliseconds())'))
      const signInMs = explorerMs - restartStarted
      console.log(`measured: desktop sign-in ${signInMs} ms after vm restart began (bound ${DESKTOP_USER_DEADLINE_MS} ms)`)
      expect(signInMs).toBeGreaterThan(0)
      expect(signInMs).toBeLessThan(DESKTOP_USER_DEADLINE_MS)
    })
  })
})
