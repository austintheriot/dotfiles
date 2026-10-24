import {EXIT} from '../src/config'
import {VmError} from '../src/errors'
import type {Runner} from '../src/proc'
import {expectedAnchor, networkStatus} from '../src/platform/win/network-check'
import {ANCHOR_FILE, ANCHOR_PATH} from '../src/platform/win/pf'

export type SetupNetworkHost = {runner: Runner; stdinIsTty: boolean; uid: number; writeFile: (path: string, text: string) => void}

const ROOT_UID = 0
const PFCTL_TIMEOUT_MS = 10_000

function pfctl(runner: Runner, args: string[]): void {
  const result = runner(['pfctl', ...args], {timeoutMs: PFCTL_TIMEOUT_MS})
  if (result.timedOut === true || result.code !== 0) throw new VmError(`pfctl ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.code}`}`, EXIT.unavailable)
}

// Writes the Windows guest rules to the anchor file, loads them, and enables pf. The rules last until the Mac restarts.
export function setupNetwork(host: SetupNetworkHost): string {
  if (!host.stdinIsTty) throw new VmError('vm setup network changes the Mac firewall, so a person runs it in a terminal', EXIT.usage)
  if (host.uid !== ROOT_UID) throw new VmError('vm setup network needs root to load pf rules. Run: sudo vm setup network', EXIT.usage)
  const rules = expectedAnchor(host.runner)
  host.writeFile(ANCHOR_FILE, rules)
  pfctl(host.runner, ['-a', ANCHOR_PATH, '-f', ANCHOR_FILE])
  pfctl(host.runner, ['-E'])
  const status = networkStatus(host.runner, host.uid)
  if (!status.ready) throw new VmError(`vm loaded ${ANCHOR_FILE}, but the check after the load failed: ${status.reason}`, EXIT.unavailable)
  return [
    `loaded ${ANCHOR_FILE} into the pf anchor ${ANCHOR_PATH} and enabled pf. The read-back as root matches the rules for this host:`,
    rules,
    'vm up win and vm doctor run as your user, which cannot read pf without root. Until the network status service exists, vm up win still exits 78 and vm doctor shows the pf anchor row as failed.'
  ].join('\n')
}
