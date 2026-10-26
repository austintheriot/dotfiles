import {errorText} from '../../errors'
import {run, type Runner} from '../../proc'
import {ANCHOR_PATH, anchorMatches, parseInterfaces, parseSharedNetwork, pfRules, renderPfAnchor, sharedNetworkFacts} from './pf'

const ROOT_UID = 0
// /dev/pf is root-only (Task 11), so vm as a normal user cannot read the anchor at all. The status service is parked
// until the owner's bridge101 probe answers.
export const NO_ROOT_REASON = `vm cannot read the pf state without root, so it cannot check the pf anchor ${ANCHOR_PATH}. That check needs the network status service, which is pending`

const COMMAND_TIMEOUT_MS = 10_000

function output(runner: Runner, command: string[]): string {
  const result = runner(command, {timeoutMs: COMMAND_TIMEOUT_MS})
  if (result.timedOut === true) throw new Error(`${command.join(' ')} ran longer than ${COMMAND_TIMEOUT_MS / 1000} s`)
  if (result.code !== 0) throw new Error(`${command.join(' ')} failed: ${result.stderr.trim() || `exit ${result.code}`}`)
  return result.stdout
}

// The rules for this host now: the Parallels shared network's bridge and gateway, and every routable host address.
export function expectedAnchor(runner: Runner = run): string {
  const network = parseSharedNetwork(output(runner, ['prlsrvctl', 'net', 'info', 'Shared']))
  const facts = sharedNetworkFacts(network, parseInterfaces(output(runner, ['ifconfig'])))
  return renderPfAnchor(facts.bridge, pfRules(facts))
}

export type NetworkStatus = {ready: true} | {ready: false; cause: 'no-root' | 'not-loaded'; reason: string}

function readStatus(runner: Runner): NetworkStatus {
  const info = output(runner, ['pfctl', '-s', 'info'])
  if (!/^Status: Enabled\b/m.test(info)) return {ready: false, cause: 'not-loaded', reason: 'pf is not enabled'}
  const loaded = output(runner, ['pfctl', '-a', ANCHOR_PATH, '-sr'])
  if (!anchorMatches(loaded, expectedAnchor(runner))) return {ready: false, cause: 'not-loaded', reason: `the pf anchor ${ANCHOR_PATH} does not hold the rules for this host`}
  return {ready: true}
}

const currentUid = (): number => process.getuid?.() ?? -1

// Fails closed: a host fact or a pfctl read that fails gives "not ready", with the failure as the reason.
export function networkStatus(runner: Runner = run, uid: number = currentUid()): NetworkStatus {
  if (uid !== ROOT_UID) return {ready: false, cause: 'no-root', reason: NO_ROOT_REASON}
  try {
    return readStatus(runner)
  } catch (error) {
    return {ready: false, cause: 'not-loaded', reason: errorText(error)}
  }
}
