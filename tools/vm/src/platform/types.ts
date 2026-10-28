import type {MarkKind} from '../args'
import type {TimelineEvent} from '../../video/core'
import type {Audio} from '../lease'
import type {CdpCookie} from '../image/session'
import type {Markers, StepInputs, StepPolicy} from '../image/steps'
import type {KeepCookie, PlatformProfile, WarmConfig} from '../profile-core'
import type {PlatformName, StepName} from '../naming'
import type {CommandBody} from './win/exec-core'
import type {Capacity, CopyComplete, GuestCommand, GuestRun, GuestSetup, HypervisorVm, InboxFile, OsAction, PlatformFacts, StopOutcome} from '../vm-types'

export type ImageProfile = {
  mediaOrigins: readonly string[]
  provisionFiles: PlatformProfile['provision']['files']
  warm: WarmConfig | undefined
  worktreePaths: readonly string[]
  signin: PlatformProfile['signin']
  keepCookies: readonly KeepCookie[]
}
export type ImageRequest = {checkout: string | undefined; profile: ImageProfile}
// checkout says whether the steps that need a checkout can run in this session.
export type ImageFacts = {markers: Markers; inputs: Partial<Record<string, StepInputs>>; checkout: boolean}
export type SessionTarget = {port: number; url: string | undefined}

export interface IHypervisor {
  listVms(): HypervisorVm[]
  clone(base: string, vm: string): void
  // Returns once the hypervisor lists the VM as running, within a bound, so vm up can run it under the admission lock.
  // mic is the microphone the VM will run with, which the launch checks and, where it can, sets before the start.
  launch(vm: string, options: {window: boolean; network: 'isolated' | 'shared'; mic: Audio['mic']}): void
  // Gives the event loop a turn between probes, so a signal listener can run during the wait.
  waitForAgent(vm: string): Promise<void>
  stop(vm: string): StopOutcome
  destroy(vm: string): void
  rename(vm: string, to: string): void
}

export type Hypervisors = Partial<Record<PlatformName, IHypervisor>>

export interface IGuest {
  exec(vm: string, command: GuestCommand): Promise<GuestRun>
  // Synchronous. file.fd is open for reading and owned by the caller: read it from its current offset, and never close or seek it.
  // Returns the guest path after the last byte is in the guest. Throws on a partial copy.
  push(vm: string, file: InboxFile, guestDir: string | undefined): string
  // Synchronous. hostFd is open for writing with O_APPEND and owned by the caller: never close or seek it.
  // Returns COPY_COMPLETE after the last byte is written. Throws on a partial copy. To retry, truncate hostFd to 0 first.
  // Synchronous, with the same fd rules as push. The bytes go to the guest on exec stdin only, into ~/xfer/<name>, in a file
  // only the desktop user can read. Never through the share. Returns the guest path.
  pushSecret(vm: string, file: InboxFile): string
  pull(vm: string, guestPath: string, hostFd: number): CopyComplete
  copyCheckout(vm: string, checkout: string, paths: readonly string[]): void
  prepare(vm: string, setup: GuestSetup): void
  sync(vm: string): void
  explainExecFailure(vm: string): string | undefined
  injectSession(vm: string, cookies: readonly CdpCookie[], target: SessionTarget): void
  performOs(vm: string, action: OsAction): Promise<number>
  browser(vm: string): Promise<number>
}

// Creates one source file in a directory vm pinned, and fills it through the descriptor. name is one path component.
export type SaveSource = (name: string, fill: (fd: number) => CopyComplete) => void
export type StoppedRecording = {guestFiles: readonly string[]; logCount: number}

export interface IRecorder {
  start(vm: string, step: StepName, caption: string): number
  // Stops the recording and saves every source through save. Deletes nothing in the guest, so a refused stop loses nothing.
  stop(vm: string, save: SaveSource): StoppedRecording
  // Deletes the guest files a stop listed, after vm kept the sources on the host.
  discard(vm: string, guestFiles: readonly string[]): void
  pause(vm: string, reason: string): number
  resume(vm: string): number
  mark(vm: string, kind: MarkKind, text: string): number
  // Logs a vm input action in the running recording. Throws when the recorder cannot be reached.
  markInput(vm: string, event: TimelineEvent): 'marked' | 'not-recording'
  // The segment number orders playback. Undefined means the file is not a kept segment.
  // Throws a VmError with exit 74 (EXIT.ioErr) for a name that looks like a segment but has no number.
  segmentIndex(file: string): number | undefined
}

export interface IImageSession {
  facts(): ImageFacts
  // Throws a VmError with exit 64 (EXIT.usage) for a step that is not in IImageBuilder.steps.
  run(step: string): Promise<void>
}

export interface IImageBuilder {
  steps: readonly StepPolicy[]
  // Boots the base once for a whole build and stops it on every exit path, including a signal.
  session(base: string, request: ImageRequest, use: (session: IImageSession) => Promise<void>): Promise<void>
  // Boots the base for one step. Throws a VmError with exit 64 (EXIT.usage) for a step that is not in steps.
  runStep(base: string, step: string, request: ImageRequest): Promise<void>
}

export interface IPlatform {
  name: PlatformName
  capacity: Capacity
  hypervisor: IHypervisor
  guest: IGuest
  recorder: IRecorder
  image: IImageBuilder
  doctorFacts(): PlatformFacts
}

export type WinExecToken = 'standard' | 'elevated'
// The caller owns the host side: stdin is read before the call, and an abort with ReaderClosedError means the reader of stdout left.
export type WinExecRequest = {
  body: CommandBody
  token: WinExecToken
  stdin: Uint8Array | undefined
  stdout: (bytes: Uint8Array) => void
  stderr: (bytes: Uint8Array) => void
  signal: AbortSignal
}

// The host side of one exec: stdin read in full when piped, writers for the two streams, and a signal that ends the run.
export type ExecIo = {
  stdin: Uint8Array | undefined
  stdout: (bytes: Uint8Array) => void
  stderr: (bytes: Uint8Array) => void
  signal: AbortSignal
  close: () => void
}

export interface IWinPlatform extends IPlatform {
  name: 'win'
  execWin(vm: string, request: WinExecRequest): Promise<number>
  // Undefined when the guest cannot answer.
  activation(vm: string): boolean | undefined
  // The versions the provision marker of the base records, as one line. Undefined when the base has no provision marker.
  imageVersions(base: string): string | undefined
}

export const isWinPlatform = (platform: IPlatform): platform is IWinPlatform => platform.name === 'win' && 'execWin' in platform
