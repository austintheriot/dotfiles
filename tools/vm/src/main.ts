import {homedir} from 'node:os'
import {hostMicRefusal, parseArgs} from './args'
import {commandPlatform, execute, listVms} from './commands'
import {EXIT} from './config'
import {checkedPlatforms, doctor, printChecks} from './doctor'
import {bunTooOld, MIN_BUN} from './doctor-core'
import {createMacPlatform} from './platform/mac'
import {buildRegistry, enabledHypervisors, platformFor} from './platform/registry'
import {enabledPlatformsFor, explainRefusal, loadProfile} from './profile'
import {profilePathDecision} from './profile-core'
import {VmError} from './errors'
import {hostFreeBytes} from './leases'

async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  if (bunTooOld(Bun.version, MIN_BUN)) {
    console.error(`vm needs Bun ${MIN_BUN} or later, and this is ${Bun.version}. Run: bun upgrade`)
    return EXIT.unavailable
  }
  const parsed = await parseArgs(argv, env)
  if (parsed.kind === 'exit') {
    process.stdout.write(parsed.stdout)
    process.stderr.write(parsed.stderr)
    return parsed.code
  }
  const micRefusal = hostMicRefusal(parsed.command, process.stdin.isTTY === true)
  if (micRefusal !== undefined) {
    console.error(micRefusal)
    return EXIT.unavailable
  }
  const profilePath = profilePathDecision({kind: parsed.command.kind, env, home: homedir()})
  if (!profilePath.ok) {
    console.error(profilePath.reason)
    return EXIT.config
  }
  const {enabled, invalid} = enabledPlatformsFor(profilePath.path)
  const registry = buildRegistry(enabled, {mac: createMacPlatform})
  try {
    if (parsed.command.kind === 'doctor') return printChecks(doctor(env, registry, parsed.command.platform), checkedPlatforms(registry, parsed.command.platform))
    if (parsed.command.kind === 'list') {
      listVms(registry.enabled, enabledHypervisors(registry), parsed.command.json)
      return 0
    }
    const platform = platformFor(registry, commandPlatform(parsed.command))
    if ('refuse' in platform) {
      console.error(explainRefusal(platform, invalid))
      return platform.code
    }
    return await execute(parsed.command, env, () => loadProfile(profilePath.path).profile, platform, {hypervisors: enabledHypervisors(registry), freeBytes: hostFreeBytes})
  } catch (error) {
    if (error instanceof VmError) {
      if (error.message !== '') console.error(error.message)
      return error.exitCode
    }
    throw error
  }
}

process.exit(await main(process.argv.slice(2), process.env))
