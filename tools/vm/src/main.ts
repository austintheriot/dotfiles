import {micHostAllowed, parseArgs, requestsHostMic} from './args'
import {commandPlatform, execute} from './commands'
import {EXIT} from './config'
import {doctor, printChecks} from './doctor'
import {bunTooOld, MIN_BUN} from './doctor-core'
import {createMacPlatform} from './platform/mac'
import {buildRegistry, platformFor} from './platform/registry'
import {loadProfile} from './profile'
import {VmError} from './errors'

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
  if (requestsHostMic(parsed.command) && !micHostAllowed(process.stdin.isTTY === true)) {
    console.error('--mic host connects the real microphone, so it needs a terminal on stdin. Use --mic loopback in a script.')
    return EXIT.unavailable
  }
  const platform = platformFor(buildRegistry(['mac'], {mac: createMacPlatform}), commandPlatform(parsed.command) ?? 'mac')
  if ('refuse' in platform) {
    console.error(platform.refuse)
    return platform.code
  }
  if (parsed.command.kind === 'doctor') return printChecks(doctor(env, platform))
  try {
    return await execute(parsed.command, env, () => loadProfile(env).profile, platform)
  } catch (error) {
    if (error instanceof VmError) {
      if (error.message !== '') console.error(error.message)
      return error.exitCode
    }
    throw error
  }
}

process.exit(await main(process.argv.slice(2), process.env))
