import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {writeUserOnlyFile} from './provision-files'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {toCookieParam} from '../../image/session'
import {COPY_COMPLETE} from '../../vm-types'
import type {ExecIo, IGuest} from '../types'
import {diagnoseNetwork, parseProbe, PROBE_HOST} from '../../network-probe'
import {copyableFiles, trackedFiles, writeCheckoutTar} from './checkout'
import {SHARE_INBOX_DIR} from './exec-core'
import {EXEC_STDOUT_CLOSED, runToExit, winExec, type RunDeps, type RunOutput, type Token} from './exec'
import type {ScriptCwd} from './exec-core'
import {prepareWinGuest, type GuestTool} from './prepare'
import {parseGuestPath, segmentProblem, windowsPath, type GuestPath} from './guest-paths'
import {copyFd, type Share} from './share'
import {createTerminalTailer} from './tail'
import type {ForwardOutcome} from './cdp-forward'
import {BROWSER_RELAY_CLOSE_TIMEOUT_MS, runBrowser, type HostStdio} from './chrome'
import {performInput} from './input'
import {stderrTail} from './prlctl'
import {openRelay, RELAY_CLOSE_TIMEOUT_MS} from './relay'
import {isPort} from './relay-core'

export type WinGuestDeps = RunDeps & {
  sleepSync: (ms: number) => void
  sleep: (ms: number) => Promise<void>
  openExecIo: (stdinPiped: boolean) => Promise<ExecIo>
  tools: () => readonly GuestTool[]
  uuidOf: (vm: string) => string
  shareFor: (vm: string) => Share
  warn: (line: string) => void
  hostStdio: HostStdio
  runCdpForward: (args: readonly string[], stdin: Uint8Array) => ForwardOutcome
}

function runQuietly(run: () => RunOutput): RunOutput | VmError {
  try {
    return run()
  } catch (error) {
    if (error instanceof VmError) return error
    throw error
  }
}

const TRANSFER_DIR = 'xfer'
const PULL_SHARE_DIR = 'pull'
const PULLED_FILE = 'file'
const CHECKOUT_SHARE_DIR = 'checkout'
const TRANSFER_TIMEOUT_MS = 120_000
const PROBE_TIMEOUT_MS = 30_000
const SYNC_TIMEOUT_MS = 60_000
const CHECKOUT_TIMEOUT_MS = 600_000
// Task 1 measured share visibility delays under 71 ms, so this bound only ends a pull whose bytes never arrive.
const PULL_VISIBLE_DEADLINE_MS = 5000
const POLL_MS = 50

// Each script reads its values as JSON on stdin, so no host or agent text is ever quoted into PowerShell.
const READ_ARGS = '$ErrorActionPreference = \'Stop\'\n$vmArgs = [Console]::In.ReadToEnd() | ConvertFrom-Json\n'
const RESOLVE = (field: string) => `$(if ($vmArgs.relative) { [System.IO.Path]::Combine($env:USERPROFILE, $vmArgs.${field}) } else { $vmArgs.${field} })`

export const PUSH_SCRIPT = `${READ_ARGS}$vmDir = ${RESOLVE('dir')}
$null = [System.IO.Directory]::CreateDirectory($vmDir)
$vmTarget = [System.IO.Path]::Combine($vmDir, $vmArgs.name)
[System.IO.File]::Copy($vmArgs.source, $vmTarget, $true)
$vmSize = [System.IO.FileInfo]::new($vmTarget).Length
if ($vmSize -ne $vmArgs.size) { [Console]::Error.WriteLine("vm: $vmTarget has $vmSize of $($vmArgs.size) bytes"); exit ${EXIT.ioErr} }
[Console]::Out.Write($vmTarget)`

export const PULL_SCRIPT = `${READ_ARGS}$vmSource = ${RESOLVE('path')}
if (-not [System.IO.File]::Exists($vmSource)) { [Console]::Error.WriteLine("vm: no file $vmSource in the guest"); exit ${EXIT.noInput} }
$null = [System.IO.Directory]::CreateDirectory($vmArgs.targetDir)
$vmTarget = [System.IO.Path]::Combine($vmArgs.targetDir, '${PULLED_FILE}')
[System.IO.File]::Copy($vmSource, $vmTarget, $true)
[Console]::Out.Write([System.IO.FileInfo]::new($vmTarget).Length)`

// The prelude already stands in the worktree, which Windows will not delete while it is the current folder, so only its contents go.
export const CHECKOUT_SCRIPT = `${READ_ARGS}Get-ChildItem -LiteralPath . -Force | Remove-Item -Recurse -Force
git init -q
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& (Join-Path $env:SystemRoot 'System32\\tar.exe') -xf $vmArgs.archive -C .
exit $LASTEXITCODE`

// A TCP connect, not a ping, as on mac. Each line is name=value, the shape parseProbe reads.
export const PROBE_SCRIPT = `$vmGateway = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1).NextHop
[Console]::Out.Write("gateway=$vmGateway\`n")
try { $null = [System.Net.Dns]::GetHostAddresses('${PROBE_HOST}'); [Console]::Out.Write("dns=ok\`n") } catch { [Console]::Out.Write("dns=fail\`n") }
$vmClient = [System.Net.Sockets.TcpClient]::new()
try { if ($vmClient.ConnectAsync('${PROBE_HOST}', 443).Wait(2000)) { [Console]::Out.Write("tcp=ok\`n") } else { [Console]::Out.Write("tcp=fail\`n") } } catch { [Console]::Out.Write("tcp=fail\`n") } finally { $vmClient.Dispose() }`

// The mac guest runs sync. Not measured: Write-VolumeCache on the Arm64 guest, which needs the admin token.
export const SYNC_SCRIPT = 'Write-VolumeCache -DriveLetter C'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const guestText = (bytes: Uint8Array): string => {
  const tailer = createTerminalTailer()
  const head = tailer.feed(bytes)
  const tail = tailer.end()
  return decoder.decode(new Uint8Array([...head, ...tail])).trim()
}

function requireGuestPath(text: string): GuestPath {
  const parsed = parseGuestPath(text)
  if (!parsed.ok) throw new VmError(`vm: ${parsed.reason}`, EXIT.usage)
  return parsed
}

function requireGuestName(name: string): string {
  const problem = segmentProblem(name)
  if (problem !== undefined) throw new VmError(`vm: cannot push ${name} to a Windows guest: ${problem}`, EXIT.usage)
  return name
}

const located = (path: GuestPath) => ({relative: path.root === '', path: windowsPath(path)})

const transferId = (randomBytes: (count: number) => Uint8Array): string => `vm-${Array.from(randomBytes(16), byte => byte.toString(16).padStart(2, '0')).join('')}`

export function createWinGuest(deps: WinGuestDeps): IGuest {
  // A guest that swapped a share folder for a link would turn the delete into one outside the share, so vm keeps the file instead.
  const cleanUp = (path: string): void => {
    const outcome = deps.files.removeIfContained(path)
    if (!outcome.removed) deps.warn(`vm: left ${path} in the share: ${outcome.reason}`)
  }

  const runScript = (vm: string, share: Share, script: string, args: unknown, timeoutMs: number, cwd: ScriptCwd = 'home', token: Token = 'standard'): RunOutput =>
    runToExit(deps, deps.uuidOf(vm), {share, body: {kind: 'text', text: script}, cwd, token, stdin: encoder.encode(JSON.stringify(args)), timeoutMs})

  const waitForPulledBytes = (path: string, byteCount: number): void => {
    const deadlineAt = deps.clock() + PULL_VISIBLE_DEADLINE_MS
    for (;;) {
      const size = deps.files.regularFileSize(path)
      if (size === byteCount) return
      if (deps.clock() >= deadlineAt) throw new VmError(`vm: the pulled file has ${size ?? 0} of ${byteCount} bytes in the share`, EXIT.unavailable)
      deps.sleepSync(POLL_MS)
    }
  }

  return {
    async exec(vm, command) {
      const io = await deps.openExecIo(command.stdinPiped)
      try {
        const request = {share: deps.shareFor(vm), body: {kind: 'text' as const, text: command.commandLine}, cwd: command.cwd, token: 'standard' as const, ...io}
        const code = await winExec(deps, deps.uuidOf(vm), request)
        return {code, stdoutClosed: code === EXEC_STDOUT_CLOSED}
      } finally {
        io.close()
      }
    },
    push(vm, file, guestDir) {
      const dir = requireGuestPath(guestDir ?? TRANSFER_DIR)
      const name = requireGuestName(file.name)
      const share = deps.shareFor(vm)
      const copied = {bytes: 0}
      deps.files.writeFrom(join(share.hostDir, SHARE_INBOX_DIR, name), fd => {
        copied.bytes = copyFd(file.fd, fd)
      })
      const target = located(dir)
      const source = `${share.guestUnc}\\${SHARE_INBOX_DIR}\\${name}`
      const pushed = runScript(vm, share, PUSH_SCRIPT, {source, dir: target.path, relative: target.relative, name, size: copied.bytes}, TRANSFER_TIMEOUT_MS)
      if (pushed.code !== 0) throw new VmError(`vm: could not copy ${name} into ${vm}: ${guestText(pushed.stderr)}`, EXIT.unavailable)
      return guestText(pushed.stdout)
    },
    pushSecret(vm, file) {
      const name = requireGuestName(file.name)
      const stdout = writeUserOnlyFile(deps.prlctl, deps.uuidOf(vm), `${TRANSFER_DIR}/${name}`, new Uint8Array(readFileSync(file.fd)))
      return guestText(stdout)
    },
    pull(vm, guestPath, hostFd) {
      const source = located(requireGuestPath(guestPath))
      const share = deps.shareFor(vm)
      const id = transferId(deps.randomBytes)
      const hostDir = join(share.hostDir, PULL_SHARE_DIR, id)
      try {
        const targetDir = `${share.guestUnc}\\${PULL_SHARE_DIR}\\${id}`
        const pulled = runScript(vm, share, PULL_SCRIPT, {path: source.path, relative: source.relative, targetDir}, TRANSFER_TIMEOUT_MS)
        if (pulled.code !== 0) throw new VmError(`vm: could not read ${guestPath} in ${vm}: ${guestText(pulled.stderr)}`, EXIT.noInput)
        const byteCount = Number(decoder.decode(pulled.stdout).trim())
        if (!Number.isSafeInteger(byteCount) || byteCount < 0) throw new VmError(`vm: the guest gave no byte count for ${guestPath}: ${guestText(pulled.stdout)}`, EXIT.unavailable)
        waitForPulledBytes(join(hostDir, PULLED_FILE), byteCount)
        const written = deps.files.readInto(join(hostDir, PULLED_FILE), hostFd, byteCount)
        if (written !== byteCount) throw new VmError(`vm: copied ${written} of ${byteCount} bytes of ${guestPath}`, EXIT.unavailable)
        return COPY_COMPLETE
      } finally {
        cleanUp(hostDir)
      }
    },
    copyCheckout(vm, checkout, paths) {
      const {paths: files, skipped} = copyableFiles(checkout, trackedFiles(checkout, paths))
      for (const link of skipped) console.error(`vm: skipped ${link.path}: ${link.reason}`)
      const share = deps.shareFor(vm)
      const archive = `${transferId(deps.randomBytes)}.tar`
      const hostArchive = join(share.hostDir, CHECKOUT_SHARE_DIR, archive)
      try {
        deps.files.writeFrom(hostArchive, fd => writeCheckoutTar(checkout, files, fd))
        const extracted = runScript(vm, share, CHECKOUT_SCRIPT, {archive: `${share.guestUnc}\\${CHECKOUT_SHARE_DIR}\\${archive}`}, CHECKOUT_TIMEOUT_MS, 'checkout')
        if (extracted.code !== 0) throw new VmError(`vm: copying ${checkout} into ${vm} failed: ${guestText(extracted.stderr)}`, EXIT.unavailable)
      } finally {
        cleanUp(hostArchive)
      }
    },
    prepare(vm, setup) {
      const share = deps.shareFor(vm)
      const prepareDeps = {prlctl: deps.prlctl, files: deps.files, tools: deps.tools, transferId: () => transferId(deps.randomBytes), cleanUp}
      const run = (script: string, args: unknown, token: Token, timeoutMs: number) => runScript(vm, share, script, args, timeoutMs, 'home', token)
      prepareWinGuest(prepareDeps, run, {vm, uuid: deps.uuidOf(vm), share}, setup)
    },
    // A stopped or hung guest is the main reason to restart, so a flush that cannot run only warns, as mac sync does.
    sync(vm) {
      const failure = `vm: could not flush the disk cache of ${vm} before the restart`
      const synced = runQuietly(() => runScript(vm, deps.shareFor(vm), SYNC_SCRIPT, {}, SYNC_TIMEOUT_MS, 'home', 'elevated'))
      if (synced instanceof VmError) deps.warn(`${failure}: ${synced.message}`)
      else if (synced.code !== 0) deps.warn(`${failure}: ${guestText(synced.stderr) || `guest exit ${synced.code}`}`)
    },
    // The diagnosis only adds to a failed exec, so a probe that cannot run must not replace the exit code of that exec.
    explainExecFailure(vm) {
      const probe = runQuietly(() => runScript(vm, deps.shareFor(vm), PROBE_SCRIPT, {}, PROBE_TIMEOUT_MS))
      if (probe instanceof VmError || probe.code !== 0) return undefined
      const parsed = parseProbe(decoder.decode(probe.stdout).replace(/\r/g, ''))
      return parsed === undefined ? undefined : diagnoseNetwork(vm, parsed)
    },
    // F1: injectSession stays synchronous, so a host child process carries CDP through the relay and runs cdp-session.ts.
    injectSession(vm, cookies, target) {
      if (!isPort(target.port)) throw new VmError(`vm: the session target port must be from 1 to 65535, got ${target.port}`, EXIT.usage)
      const args = [deps.uuidOf(vm), `${target.port}`, 'import', ...(target.url === undefined ? [] : ['--url', target.url])]
      const forwarded = deps.runCdpForward(args, encoder.encode(JSON.stringify(cookies.map(toCookieParam))))
      const failure = `could not write cookies to port ${target.port} in ${vm}`
      if (forwarded.kind === 'timed-out') throw new VmError(`${failure}: cdp-forward did not finish within ${forwarded.afterMs} ms, so vm stopped it`, EXIT.unavailable)
      // The text and the 66 for "no page with that URL" match mac importCookies, so callers see one contract on both platforms.
      if (forwarded.code !== 0) throw new VmError(`${failure}: ${stderrTail(forwarded.stderr).trim()}`, forwarded.code === EXIT.noInput ? EXIT.noInput : EXIT.unavailable)
    },
    performOs(vm, action) {
      return performInput(vm, () => openRelay(deps.prlctl, deps.uuidOf(vm), {kind: 'input'}, {randomBytes: deps.randomBytes, closeTimeoutMs: RELAY_CLOSE_TIMEOUT_MS}), action, deps.warn)
    },
    browser(vm) {
      const relayDeps = {randomBytes: deps.randomBytes, closeTimeoutMs: BROWSER_RELAY_CLOSE_TIMEOUT_MS}
      return runBrowser(() => openRelay(deps.prlctl, deps.uuidOf(vm), {kind: 'browser'}, relayDeps), deps.hostStdio)
    }
  }
}
