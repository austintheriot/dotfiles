import type {MarkKind} from '../args'
import type {CdpCookie} from '../image/session'
import type {ImageStep} from '../image/steps'
import type {PlatformProfile} from '../profile-core'
import type {PlatformName} from '../naming'
import type {Capacity, GuestCommand, GuestRun, GuestSetup, HypervisorVm, InboxFile, OsAction, PlatformFacts, StopOutcome} from '../vm-types'

export type StepPolicy = {step: string}
export type ImageRequest = {checkout: string | undefined; profile: PlatformProfile}
export type SessionTarget = {port: number; url: string | undefined}

export interface IHypervisor {
  listVms(): HypervisorVm[]
  clone(base: string, vm: string): void
  // Returns once the hypervisor lists the VM as running, within a bound, so vm up can run it under the admission lock.
  launch(vm: string, options: {window: boolean; network: 'isolated' | 'shared'}): void
  waitForAgent(vm: string): void
  stop(vm: string): StopOutcome
  destroy(vm: string): void
}

export type Hypervisors = Partial<Record<PlatformName, IHypervisor>>

export interface IGuest {
  exec(vm: string, command: GuestCommand): Promise<GuestRun>
  // file.fd is open for reading and owned by the caller. Returns the guest path.
  push(vm: string, file: InboxFile, guestDir: string | undefined): string
  // hostFd is open for writing and owned by the caller.
  pull(vm: string, guestPath: string, hostFd: number): void
  copyCheckout(vm: string, checkout: string, paths: readonly string[]): void
  prepare(vm: string, setup: GuestSetup): void
  sync(vm: string): void
  explainExecFailure(vm: string): string | undefined
  injectSession(vm: string, cookies: readonly CdpCookie[], target: SessionTarget): void
  performOs(vm: string, action: OsAction): Promise<number>
  browser(vm: string): Promise<number>
}

export interface IRecorder {
  start(vm: string, step: string, caption: string): number
  stop(vm: string): string
  pause(vm: string, reason: string): number
  resume(vm: string): number
  mark(vm: string, kind: MarkKind, text: string): number
  // The segment number orders playback. Undefined means the file is not a kept segment.
  // Throws a VmError with exit 74 (EXIT.ioErr) for a name that looks like a segment but has no number.
  segmentIndex(file: string): number | undefined
}

export interface IImageBuilder {
  steps: readonly StepPolicy[]
  build(request: ImageRequest): Promise<void>
  runStep(step: ImageStep, request: ImageRequest): Promise<void>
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
