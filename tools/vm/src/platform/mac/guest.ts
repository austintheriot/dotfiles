import {spawn} from 'node:child_process'
import {basename} from 'node:path'
import {EXIT, PULL_DIR} from '../../config'
import {VmError} from '../../errors'
import {copyGuestTools, importCookies} from '../../image/guest-tools'
import {zsh} from '../../proc'
import {copyCheckout} from './checkout'
import type {GuestCommand} from '../../vm-types'
import type {IGuest} from '../types'
import {CHROME_PORT, VM_BUN, VM_VIDEO_TOOLS} from './constants'
import {diagnoseNetwork, parseProbe, PROBE_SCRIPT} from './network'
import {prepareGuest} from './prepare'
import {tartExec} from './tart-exec'
import {runExecWithRetry, tartRun} from './agent-retry'

const CHECKOUT_DIR = '~/wt'
const TRANSFER_DIR = '~/xfer'

export const macExecScript = (commandLine: string): string => `cd ${CHECKOUT_DIR} || exit ${EXIT.noInput}\n${commandLine}`

const execScript = (command: GuestCommand) => (command.cwd === 'checkout' ? macExecScript(command.commandLine) : command.commandLine)

const PUSH_SCRIPT = 'dir=${1/#\\~/$HOME}; mkdir -p -- "$dir" && cat > "$dir/$2" && print -r -- "$dir/$2"'

const PERFORM_OS_SCRIPT = `const {performOs} = await import('${VM_VIDEO_TOOLS}/os-shell.ts')
const actedAt = performOs(JSON.parse(await Bun.stdin.text()))
if (actedAt === undefined) process.exit(1)
console.log(actedAt)`

// The proxy answers the MCP client on stdio, so this process stays attached until the client closes it.
function browser(vm: string): Promise<number> {
  const child = spawn(
    'tart',
    [
      'exec',
      '-i',
      vm,
      'zsh',
      '-lc',
      `QA_OS_INPUT=1 QA_CDP_PORT=${CHROME_PORT} ${VM_BUN} ${VM_VIDEO_TOOLS}/proxy.ts npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:${CHROME_PORT} --output-dir ${PULL_DIR} 2>/tmp/qa-browser-mcp.log`
    ],
    {stdio: 'inherit'}
  )
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, forward(signal))
  return new Promise(resolve => child.on('exit', code => resolve(code ?? 1)))
}

export function createMacGuest(): IGuest {
  return {
    exec(vm, command) {
      return runExecWithRetry(['tart', 'exec', ...(command.stdinPiped ? ['-i'] : []), vm, 'zsh', '-lc', execScript(command)], command.stdinPiped)
    },
    push(vm, hostFile, guestDir) {
      const pushed = zsh('tart exec -i "$1" zsh -c "$2" zsh "$3" "$4" < "$5"', [vm, PUSH_SCRIPT, guestDir ?? TRANSFER_DIR, basename(hostFile), hostFile])
      if (pushed.code !== 0) throw new VmError(`could not copy ${hostFile} into ${vm}: ${pushed.stderr.trim()}`, EXIT.unavailable)
      return pushed.stdout.trim()
    },
    pull(vm, guestPath, hostFile) {
      const copied = tartRun(['tart', 'exec', vm, 'cat', guestPath], {stdout: {file: hostFile}})
      if (copied.code !== 0) throw new VmError(`could not read ${guestPath} in ${vm}: ${copied.stderr.trim()}`, EXIT.noInput)
    },
    copyCheckout(vm, checkout, paths) {
      copyCheckout(vm, checkout, paths, CHECKOUT_DIR)
    },
    prepare: prepareGuest,
    sync(vm) {
      tartExec(vm, 'sync')
    },
    explainExecFailure(vm) {
      const probe = tartExec(vm, PROBE_SCRIPT)
      if (probe.code !== 0) return undefined
      const parsed = parseProbe(probe.stdout)
      return parsed === undefined ? undefined : diagnoseNetwork(vm, parsed)
    },
    injectSession(vm, cookies, target) {
      copyGuestTools(vm)
      importCookies(vm, cookies, target)
    },
    async performOs(vm, action) {
      const performed = tartRun(['tart', 'exec', '-i', vm, '/usr/bin/env', 'QA_OS_INPUT=1', VM_BUN, '-e', PERFORM_OS_SCRIPT], {stdin: JSON.stringify(action)})
      const actedAt = Number(performed.stdout.trim())
      if (performed.code !== 0 || !Number.isFinite(actedAt)) throw new VmError(`could not perform ${action.kind} input in ${vm}: ${performed.stderr.trim()}`, EXIT.unavailable)
      return actedAt
    },
    browser
  }
}
