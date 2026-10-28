import {writeFileSync} from 'node:fs'
import {hostMicRefusal, parseArgs} from './args'
import {capacityOf, execute, listVms} from './commands'
import {dropRootFor, EXIT, runLogRootFor} from './config'
import {checkedPlatforms, doctor, printChecks} from './doctor'
import {bunTooOld, MIN_BUN} from './doctor-core'
import {createMacPlatform} from './platform/mac'
import {buildRegistry, enabledHypervisors} from './platform/registry'
import {execIoFor, hostPlatforms, platformForCommand} from './platforms'
import {enabledPlatformsFor, loadProfile} from './profile'
import {profilePathDecision} from './profile-core'
import {VmError} from './errors'
import {hostFreeBytes} from './leases'
import {run, warn} from './proc'
import {HOME} from './host-home'
import {setupNetwork} from '../setup/win-network'
import {PARALLELS_HOST} from './platform/win/parallels-host'
import {printRunLog, runLogPath, withRunLog} from './run-log'
import {FILE_RUN_LOG_STORE} from './run-log-file'
import {vmName} from './naming'

async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  if (bunTooOld(Bun.version, MIN_BUN)) {
    console.error(`vm needs Bun ${MIN_BUN} or later, and this is ${Bun.version}. Run: bun upgrade`)
    return EXIT.unavailable
  }
  const parsed = await parseArgs(argv, env, {dropRoot: dropRootFor(HOME)})
  if (parsed.kind === 'exit') {
    process.stdout.write(parsed.stdout)
    process.stderr.write(parsed.stderr)
    return parsed.code
  }
  if (parsed.command.kind === 'setup-network') return runSetupNetwork()
  if (parsed.command.kind === 'log') return printLog(vmName(parsed.command.id))
  const micRefusal = hostMicRefusal(parsed.command, process.stdin.isTTY === true)
  if (micRefusal !== undefined) {
    console.error(micRefusal)
    return EXIT.unavailable
  }
  const profilePath = profilePathDecision({kind: parsed.command.kind, env, home: HOME})
  if (!profilePath.ok) {
    console.error(profilePath.reason)
    return EXIT.config
  }
  const {enabled, invalid, warnings} = enabledPlatformsFor(profilePath.path)
  warnings.forEach(warning => warn(`the vm profile ${profilePath.path}: ${warning}`))
  const registry = buildRegistry(enabled, hostPlatforms(createMacPlatform, () => capacityOf(loadProfile(profilePath.path).profile)))
  try {
    if (parsed.command.kind === 'doctor') return printChecks(doctor(env, registry, parsed.command.platform), checkedPlatforms(registry, parsed.command.platform))
    if (parsed.command.kind === 'list') {
      listVms(registry, parsed.command.json)
      return 0
    }
    const platform = platformForCommand(registry, parsed.command, invalid)
    if ('refuse' in platform) {
      console.error(platform.refuse)
      return platform.code
    }
    const openExecIo = execIoFor(platform.name)
    const command = parsed.command
    return await withRunLog(command, runLogDeps(), () =>
      execute(command, env, () => loadProfile(profilePath.path).profile, platform, {
        hypervisors: enabledHypervisors(registry),
        freeBytes: hostFreeBytes,
        home: HOME,
        parallels: PARALLELS_HOST,
        ...(openExecIo === undefined ? {} : {openExecIo})
      })
    )
  } catch (error) {
    if (error instanceof VmError) {
      if (error.message !== '') console.error(error.message)
      return error.exitCode
    }
    throw error
  }
}

const runLogDeps = () => ({store: FILE_RUN_LOG_STORE, root: runLogRootFor(HOME), now: () => performance.now(), iso: () => new Date().toISOString(), pid: process.pid, ppid: process.ppid, warn})

function printLog(vm: string): number {
  const result = printRunLog(FILE_RUN_LOG_STORE, runLogPath(runLogRootFor(HOME), vm), text => process.stdout.write(text))
  if (result.ok) return 0
  console.error(result.reason)
  return EXIT.noInput
}

function runSetupNetwork(): number {
  try {
    console.log(setupNetwork({runner: run, stdinIsTty: process.stdin.isTTY === true, uid: process.getuid?.() ?? -1, writeFile: (path, text) => writeFileSync(path, text, {mode: 0o644})}))
    return 0
  } catch (error) {
    if (!(error instanceof VmError)) throw error
    console.error(error.message)
    return error.exitCode
  }
}

process.exit(await main(process.argv.slice(2), process.env))
