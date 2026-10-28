import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {flockOn} from '../admission-lock'
import {up} from '../commands'
import {EXIT} from '../config'
import {VmError} from '../errors'
import type {Proc} from '../lease'
import {fileLeaseLock, fileLeaseStore, type UpShell} from '../leases'
import type {IPlatform} from '../platform/types'
import {memoryBundleStore} from '../platform/win/bundles'
import {DEFAULT_PROFILE, profileFor} from '../profile-core'
import {PROCESS_SIGNALS} from '../signals'
import {fileSlotStore} from '../slots'
import type {VmState} from '../vm-types'

// Runs a real vm up against files under <dir>, and prints READY on stdout when it reaches the step the mode names:
// agent-wait waits for the agent without blocking the event loop, as the mac platform does, and copy-child runs a
// child for the checkout copy that fails when a signal kills it, as tart exec does. That child prints READY itself,
// so a signal sent after READY always finds it running.
const READY = 'ready'
const [dir, worktree, mode] = process.argv.slice(2)
if (dir === undefined || worktree === undefined || (mode !== 'agent-wait' && mode !== 'copy-child')) throw new Error('usage: interrupted-up.ts <dir> <worktree> agent-wait|copy-child')

const ready = (): void => void writeSync(1, `${READY}\n`)
const LONG_WAIT_MS = 30_000

const vmsDir = join(dir, 'vms')
mkdirSync(vmsDir, {recursive: true})
const stateOf = (vm: string): VmState | undefined => (existsSync(join(vmsDir, vm)) ? (readFileSync(join(vmsDir, vm), 'utf8') === 'running' ? 'running' : 'stopped') : undefined)

const unused =
  (name: string) =>
  (): never => {
    throw new Error(`vm up must not call ${name}`)
  }

const platform: IPlatform = {
  name: 'mac',
  capacity: {kind: 'guests', max: 2},
  hypervisor: {
    listVms: () => readdirSync(vmsDir).map(name => ({name, state: stateOf(name) ?? 'missing'})),
    clone: (_base, vm) => writeFileSync(join(vmsDir, vm), 'stopped'),
    launch: vm => writeFileSync(join(vmsDir, vm), 'running'),
    waitForAgent: async () => {
      if (mode !== 'agent-wait') return
      ready()
      await Bun.sleep(LONG_WAIT_MS)
    },
    stop: vm => {
      if (stateOf(vm) === undefined) return {ok: false, detail: `${vm} does not exist`}
      writeFileSync(join(vmsDir, vm), 'stopped')
      return {ok: true}
    },
    destroy: vm => {
      if (stateOf(vm) === 'running') throw new VmError(`${vm} is running`, EXIT.unavailable)
      rmSync(join(vmsDir, vm), {force: true})
    },
    rename: unused('rename')
  },
  guest: {
    exec: unused('exec'),
    push: unused('push'),
    pushSecret: unused('pushSecret'),
    pull: unused('pull'),
    copyCheckout: () => {
      if (mode === 'copy-child') {
        const copy = spawnSync('/bin/sh', ['-c', `echo ${READY} && exec /bin/sleep ${LONG_WAIT_MS / 1000}`], {stdio: ['ignore', 'inherit', 'inherit']})
        if (copy.signal !== null) throw new VmError(`tart exec failed (child signal ${copy.signal})`, EXIT.unavailable)
      }
      writeFileSync(join(dir, 'checkout-copied'), '')
    },
    prepare: () => writeFileSync(join(dir, 'prepared'), ''),
    sync: unused('sync'),
    explainExecFailure: unused('explainExecFailure'),
    injectSession: unused('injectSession'),
    performOs: unused('performOs'),
    browser: unused('browser')
  },
  recorder: {start: unused('start'), stop: unused('stop'), discard: unused('discard'), pause: unused('pause'), resume: unused('resume'), mark: unused('mark'), markInput: unused('markInput'), segmentIndex: unused('segmentIndex')},
  image: {steps: [], session: unused('session'), runStep: unused('runStep')},
  doctorFacts: unused('doctorFacts')
}

const started = 'Wed Oct 21 10:00:00 2026'
const table: Proc[] = [{pid: process.pid, ppid: 1, started, command: 'bun'}]
const leaseDir = join(dir, 'leases')

const shell: UpShell = {
  store: fileLeaseStore(leaseDir),
  lock: fileLeaseLock(`${leaseDir}.locks`),
  readTable: () => table,
  readCaller: () => ({table, owner: {pid: process.pid, started}}),
  admission: flockOn(join(dir, 'admission.lock')),
  slots: fileSlotStore(join(dir, 'slots')),
  freeBytes: () => 100 * 2 ** 30,
  selfPid: process.pid,
  pullDir: join(dir, 'pull'),
  signals: PROCESS_SIGNALS,
  parallelsGuests: () => [],
  clones: {bundles: memoryBundleStore(), dir: join(dir, 'Parallels')}
}

await up(platform, {pr: 12, platform: 'mac'}, worktree, {window: false, audio: {mic: 'none', access: 'prompt'}}, {}, profileFor(DEFAULT_PROFILE, 'mac'), shell)
writeFileSync(join(dir, 'up-returned'), '')
