import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {warn, type RunOptions, type RunResult} from '../../proc'
import {MIC_GRANT_TIMEOUT_MS} from '../time-bounds'
import {tartExec} from './tart-exec'
import {writeMarker} from './base-image'
import {
  chromePolicy,
  chromePolicyDigest,
  grantTable,
  MIC_REVOKE_SQL,
  micGrantTable,
  plistXml,
  PROMPTS_OFF_SCRIPT,
  replaydScript,
  TCC_DB_PATHS,
  tccCheckSql,
  tccSql,
  WRITE_CHROME_POLICY_COMMAND,
  type TccDb,
  type TccGrant
} from '../../image/grants'

export const REPLAYD_SCRIPTED = false
export const LOCAL_NETWORK_SCRIPTED = false
export const LOCAL_NETWORK_CIDRS: readonly string[] = []
// A marker without this input comes from a base that still granted the microphone, so grant is due there.
const MICROPHONE_ACCESS = 'per-clone'

const sqliteCommand = (db: TccDb) => `sudo sqlite3 "${TCC_DB_PATHS[db]}"`

const timeoutText = (options: RunOptions) => (options.timeoutMs === undefined ? '' : ` in ${options.timeoutMs / 1000} s`)

export function agentPath(vm: string, options: RunOptions = {}): string {
  const resolved = tartExec(vm, 'realpath "$(command -v tart-guest-agent)"', options)
  const path = resolved.stdout.trim()
  if (resolved.code !== 0 || !path.startsWith('/')) throw new VmError(`could not find tart-guest-agent in ${vm}`, EXIT.unavailable)
  return path
}

function must(vm: string, what: string, result: RunResult, options: RunOptions = {}): RunResult {
  if (result.timedOut === true) throw new VmError(`${what} in ${vm} did not finish${timeoutText(options)}`, EXIT.unavailable)
  if (result.code !== 0) throw new VmError(`${what} in ${vm} failed: ${result.stderr.trim()}`, EXIT.unavailable)
  return result
}

// Writes the grants, then counts them back, so a row macOS silently refused fails here and not at the first prompt.
function writeTccGrants(vm: string, grants: readonly TccGrant[], options: RunOptions = {}): Record<TccDb, number> {
  const sql = tccSql(grants)
  const checkSql = tccCheckSql(grants)
  const counts: Record<TccDb, number> = {system: 0, user: 0}
  for (const db of ['system', 'user'] as const) {
    must(vm, `writing the ${db} TCC database`, tartExec(vm, sqliteCommand(db), {...options, stdin: sql[db]}), options)
    const expected = grants.filter(grant => grant.db === db).length
    const printed = must(vm, `checking the ${db} TCC database`, tartExec(vm, sqliteCommand(db), {...options, stdin: checkSql[db]}), options).stdout.trim()
    if (printed !== String(expected))
      throw new VmError(`the ${db} TCC database in ${vm} holds ${printed} of the ${expected} expected grants`, EXIT.unavailable)
    counts[db] = expected
  }
  tartExec(vm, 'sudo killall tccd 2>/dev/null; killall tccd 2>/dev/null; true', options)
  return counts
}

export const grantInputs = (agent: string, mediaOrigins: readonly string[]): Record<string, string> => ({
  agent,
  localNetwork: String(LOCAL_NETWORK_SCRIPTED),
  policy: chromePolicyDigest(mediaOrigins),
  microphone: MICROPHONE_ACCESS
})

export function grantMicAccess(vm: string): void {
  const options: RunOptions = {timeoutMs: MIC_GRANT_TIMEOUT_MS}
  const counts = writeTccGrants(vm, micGrantTable(agentPath(vm, options)), options)
  console.log(`granted microphone access in ${vm} (checked grants, system ${counts.system}, user ${counts.user})`)
}

export function rewriteReplaydApproval(vm: string): void {
  if (!REPLAYD_SCRIPTED) return
  const written = tartExec(vm, replaydScript(agentPath(vm)))
  if (written.code !== 0) warn(`could not renew the screen-capture approval in ${vm}, so a recording can show a permission prompt`)
}

export function grantStep(vm: string, mediaOrigins: readonly string[]): void {
  if (!tartExec(vm, 'csrutil status').stdout.includes('disabled')) throw new VmError(`SIP is on in ${vm}; the TCC grants need it off`, EXIT.unavailable)
  const agent = agentPath(vm)
  for (const db of ['system', 'user'] as const) must(vm, `removing microphone grants from the ${db} TCC database`, tartExec(vm, sqliteCommand(db), {stdin: MIC_REVOKE_SQL}))
  const counts = writeTccGrants(vm, grantTable(agent))
  if (REPLAYD_SCRIPTED) must(vm, 'writing the screen-capture approval', tartExec(vm, replaydScript(agent)))
  must(
    vm,
    'writing the Chrome policy',
    tartExec(vm, WRITE_CHROME_POLICY_COMMAND, {stdin: plistXml(chromePolicy(mediaOrigins))})
  )
  must(vm, 'turning prompts off', tartExec(vm, PROMPTS_OFF_SCRIPT))
  if (LOCAL_NETWORK_SCRIPTED)
    must(
      vm,
      'allowing local network addresses',
      tartExec(vm, `sudo defaults write /Library/Preferences/com.apple.network.local-network AllowedEthernetLocalNetworkAddresses -array ${LOCAL_NETWORK_CIDRS.join(' ')}`)
    )
  console.log(`granted to ${agent}, Chrome, the desktop app, and Terminal, with no microphone access (checked grants, system ${counts.system}, user ${counts.user})`)
  writeMarker(vm, 'grant', grantInputs(agent, mediaOrigins))
}
