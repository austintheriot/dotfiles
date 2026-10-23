import {errorText} from '../../errors'
import {run, type Runner} from '../../proc'
import {ANCHOR_PATH, anchorMatches, parseInterfaces, parseSharedNetwork, pfRules, renderPfAnchor, sharedNetworkFacts} from './pf'

export type NetworkStatus = {ready: true} | {ready: false; reason: string}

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

function readStatus(runner: Runner): NetworkStatus {
  const info = output(runner, ['pfctl', '-s', 'info'])
  if (!/^Status: Enabled\b/m.test(info)) return {ready: false, reason: 'pf is not enabled'}
  const loaded = output(runner, ['pfctl', '-a', ANCHOR_PATH, '-sr'])
  if (!anchorMatches(loaded, expectedAnchor(runner))) return {ready: false, reason: `the pf anchor ${ANCHOR_PATH} does not hold the rules for this host`}
  return {ready: true}
}

// Fails closed: a host fact or a pfctl read that fails gives "not ready", with the failure as the reason.
export function networkStatus(runner: Runner = run): NetworkStatus {
  try {
    return readStatus(runner)
  } catch (error) {
    return {ready: false, reason: errorText(error)}
  }
}

export const networkReady = (runner: Runner = run): boolean => networkStatus(runner).ready
