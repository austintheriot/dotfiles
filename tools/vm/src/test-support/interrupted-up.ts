import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {flockOn} from '../admission-lock'
import {up} from '../commands'
import {EXIT} from '../config'
import {VmError} from '../errors'
import type {Proc} from '../lease'
import {fileLeaseLock, fileLeaseStore, type UpShell} from '../leases'
import type {IPlatform} from '../platform/types'
import {DEFAULT_PROFILE, profileFor} from '../profile-core'
import {PROCESS_SIGNALS} from '../signals'
import {fileSlotStore} from '../slots'
import type {VmState} from '../vm-types'

// Runs a real vm up against files under <dir>. The agent wait is a synchronous sleep that writes agent-waiting first,
// so a test can send a signal while vm up is inside a synchronous section, the way a real tart wait is.
const [dir, worktree, waitMs] = process.argv.slice(2)
if (dir === undefined || worktree === undefined || waitMs === undefined) throw new Error('usage: interrupted-up.ts <dir> <worktree> <agent wait ms>')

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
    waitForAgent: () => {
      writeFileSync(join(dir, 'agent-waiting'), '')
      Bun.sleepSync(Number(waitMs))
    },
    stop: vm => {
      if (stateOf(vm) === undefined) return {ok: false, detail: `${vm} does not exist`}
      writeFileSync(join(vmsDir, vm), 'stopped')
      return {ok: true}
    },
    destroy: vm => {
      if (stateOf(vm) === 'running') throw new VmError(`${vm} is running`, EXIT.unavailable)
      rmSync(join(vmsDir, vm), {force: true})
    }
  },
  guest: {
    exec: unused('exec'),
    push: unused('push'),
    pull: unused('pull'),
    copyCheckout: () => writeFileSync(join(dir, 'checkout-copied'), ''),
    prepare: () => writeFileSync(join(dir, 'prepared'), ''),
    sync: unused('sync'),
    explainExecFailure: unused('explainExecFailure'),
    injectSession: unused('injectSession'),
    performOs: unused('performOs'),
    browser: unused('browser')
  },
  recorder: {start: unused('start'), stop: unused('stop'), pause: unused('pause'), resume: unused('resume'), mark: unused('mark'), segmentIndex: unused('segmentIndex')},
  image: {steps: [], build: unused('build'), runStep: unused('runStep')},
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
  signals: PROCESS_SIGNALS
}

await up(platform, {pr: 12, platform: 'mac'}, worktree, false, {}, profileFor(DEFAULT_PROFILE, 'mac'), shell)
writeFileSync(join(dir, 'up-returned'), '')
