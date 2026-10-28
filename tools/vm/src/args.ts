import {Argument, Command as Program, CommanderError, InvalidArgumentError, Option} from '@commander-js/extra-typings'
import {join} from 'node:path'
import manifest from '../package.json'
import {ELECTRON_PORT} from './config'
import {MAC_STEPS, stepNames} from './image/steps'
import type {Audio} from './lease'
import {isPlatformName, parseVmName, PLATFORM_NAMES, stepNameDecision, vmName, type PlatformName, type StepName, type VmId} from './naming'
import {NOTE_MAX, textLength, type Point} from '../video/core'
import type {OsAction} from './vm-types'

export const VERSION = manifest.version

export type Pr = number
export type MarkKind = 'key' | 'note'
export type ScriptCall = {name: string; args: readonly string[]}
export type ExecTarget = {platform: 'mac'} | {platform: 'win'; token: 'standard' | 'elevated'; script?: ScriptCall; detach?: true}
export type Command =
  | {kind: 'up'; id: VmId; worktree: string; window: boolean; audio: Audio}
  | {kind: 'exec'; id: VmId; commandLine: string; target: ExecTarget; stdin?: 'read'}
  | {kind: 'pull'; id: VmId; path: string; name: string}
  | {kind: 'push'; id: VmId; name: string; to?: string; secret?: true}
  | {kind: 'record-start'; id: VmId; step: StepName; caption: string}
  | {kind: 'record-stop'; id: VmId}
  | {kind: 'render'; id: VmId; step: StepName}
  | {kind: 'record-mark'; id: VmId; mark: MarkKind; text: string}
  | {kind: 'record-pause'; id: VmId; reason: string}
  | {kind: 'record-resume'; id: VmId}
  | {kind: 'restart'; id: VmId; window: boolean; mic?: Audio['mic']}
  | {kind: 'down'; id: VmId; force: boolean}
  | {kind: 'browser'; id: VmId}
  | {kind: 'log'; id: VmId}
  | {kind: 'screenshot'; id: VmId; name: string}
  | {kind: 'input'; id: VmId; action: OsAction}
  | {kind: 'list'; json: boolean}
  | {kind: 'image-build'; platform: PlatformName; checkout: string | undefined}
  | {kind: 'image-provision'; platform: PlatformName}
  | {kind: 'image-warm'; platform: PlatformName; checkout: string}
  | {kind: 'image-grant'; platform: PlatformName}
  | {kind: 'image-approve'; platform: PlatformName}
  | {kind: 'image-signin'; platform: PlatformName}
  | {kind: 'image-audio'; platform: PlatformName}
  | {kind: 'session-inject-electron'; id: VmId; port: number; url: string | undefined}
  | {kind: 'doctor'; platform?: PlatformName}
  | {kind: 'setup-network'}

export type Parsed = {kind: 'run'; command: Command} | {kind: 'exit'; code: number; stdout: string; stderr: string}

export const EX_USAGE = 64

const MIC_DEVICES = ['none', 'loopback', 'host'] as const
const MIC_ACCESS = ['prompt', 'granted'] as const
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const PR_FIRST_VERBS = ['up', 'exec', 'pull', 'push', 'render', 'restart', 'down', 'browser', 'log', 'screenshot']
const PR_SECOND_VERBS = ['record', 'session', 'input']

const requestsHostMic = (command: Command): boolean => (command.kind === 'up' ? command.audio.mic === 'host' : command.kind === 'restart' && command.mic === 'host')

export function hostMicRefusal(command: Command, stdinIsTty: boolean): string | undefined {
  if (!requestsHostMic(command) || stdinIsTty) return undefined
  return '--mic host connects the real microphone, so it needs a terminal on stdin. Use --mic loopback in a script.'
}

const shellQuote = (word: string): string => (/^[A-Za-z0-9._/:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

// An old caller that leaves the platform out must fail. A default platform would act on the wrong VM.
function preChangeForm(argv: readonly string[]): {prIndex: number; hint: string} | undefined {
  const verb = argv[0] ?? ''
  const prIndex = PR_FIRST_VERBS.includes(verb) ? 1 : PR_SECOND_VERBS.includes(verb) ? 2 : undefined
  if (prIndex === undefined || !/^\d+$/.test(argv[prIndex] ?? '')) return undefined
  if (isPlatformName(argv[prIndex + 1] ?? '')) return undefined
  return {prIndex, hint: ['vm', ...argv.slice(0, prIndex + 1), 'mac', ...argv.slice(prIndex + 1)].map(shellQuote).join(' ')}
}

function parsePr(value: string): Pr {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError(`PR number must be digits, got '${value}'. The VM name that vm list prints, such as pr-qa-7-mac, can replace <pr> <platform>`)
  return Number(value)
}

export function parsePlatform(value: string): PlatformName {
  if (!isPlatformName(value)) throw new InvalidArgumentError(`platform must be ${PLATFORM_NAMES.join(' or ')}, got '${value}'`)
  return value
}

function parsePort(value: string): number {
  const port = Number(value)
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new InvalidArgumentError(`port must be 1 to 65535, got '${value}'`)
  return port
}

function parseStep(value: string): StepName {
  const decision = stepNameDecision(value)
  if (!decision.ok) throw new InvalidArgumentError(decision.reason)
  return decision.step
}

function parseFileName(value: string): string {
  if (!PLAIN_NAME.test(value)) throw new InvalidArgumentError(`refusing file name '${value}': give a name with no directory`)
  return value
}

const GUEST_SEPARATORS: Readonly<Record<PlatformName, RegExp>> = {mac: /\//, win: /[\\/]/}

const lastGuestSegment = (platform: PlatformName, path: string): string => path.split(GUEST_SEPARATORS[platform]).at(-1) ?? ''

function parseCoordinate(value: string): number {
  const coordinate = Number(value)
  if (value.trim() === '' || !Number.isFinite(coordinate) || coordinate < 0) throw new InvalidArgumentError(`a coordinate must be a screen pixel of 0 or more, got '${value}'`)
  return coordinate
}

function parseSteps(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new InvalidArgumentError(`--steps must be a whole number of 1 or more, got '${value}'`)
  return Number(value)
}

const DEFAULT_DRAG_STEPS = 12

export function parseMarkText(value: string): string {
  const length = textLength(value)
  if (length > NOTE_MAX) throw new InvalidArgumentError(`text is ${length} characters, and the video chip shows at most ${NOTE_MAX}`)
  return value
}

const prArgument = () => new Argument('<pr>', 'pull request number; the VM is pr-qa-<pr>-<platform>, and that name can replace <pr> <platform>').argParser(parsePr)
const platformArgument = () => new Argument('<platform>', `the guest OS: ${PLATFORM_NAMES.join(' or ')}`).argParser(parsePlatform)
const micOption = () => new Option('--mic <device>', 'the microphone device the VM connects (host needs a terminal on stdin)').choices(MIC_DEVICES)
const micAccessOption = () => new Option('--mic-access <access>', 'the OS microphone permission').choices(MIC_ACCESS)
const vmId = (pr: number, platform: PlatformName): VmId => ({pr, platform})

type Output = {writeOut: (text: string) => void; writeErr: (text: string) => void}

// The host facts that a usage message names. Only main reads them from the host.
export type ArgsHost = {dropRoot: string}

// Subcommands copy exitOverride and the output settings from their parent when they are created.
function buildProgram(env: Record<string, string | undefined>, host: ArgsHost, output: Output, emit: (command: Command) => void) {
  const refuse = (message: string): never => {
    output.writeErr(`error: ${message}\n`)
    throw new CommanderError(EX_USAGE, 'vm.usage', message)
  }
  const refuseHostMicOnMac = (platform: PlatformName, mic: Audio['mic'] | undefined): void => {
    if (platform === 'mac' && mic === 'host') refuse('--mic host is for win only: the mac VM runs without audio, so it has no host microphone to connect')
  }

  const program = new Program('vm')
    .description('Per-PR QA VMs: boot one, run commands in it, record Dev QA steps, and delete it. Every VM command takes <pr> <platform>.')
    .version(VERSION)
    .exitOverride()
    .configureOutput(output)
    .showHelpAfterError()
    .enablePositionalOptions()

  program
    .command('up')
    .description('clone the base image, boot it, and copy the worktree paths the profile names into ~/wt')
    .addOption(micOption().default('none' as const))
    .addOption(micAccessOption().default('prompt' as const))
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<worktree>', 'a checkout of the PR head on the host')
    .option('--headless', 'boot without a VM window (also PR_REVIEW_VM_WINDOW=0)')
    .addHelpText('after', '\nExit codes: see the exit code table in tools/vm/README.md. 75 means retry later, and 73 means a person must act.')
    .action((pr, platform, worktree, options) => {
      refuseHostMicOnMac(platform, options.mic)
      emit({
        kind: 'up',
        id: vmId(pr, platform),
        worktree,
        window: !options.headless && env['PR_REVIEW_VM_WINDOW'] !== '0',
        audio: {mic: options.mic, access: options.micAccess}
      })
    })

  program
    .command('exec')
    .description('run one command line in the VM: zsh in ~/wt on mac')
    .option('--elevated', 'win only: run with the admin token, for installers')
    .option('--script <name>', 'win only: run a .ps1 file already pushed into the VM inbox, instead of a command line', parseFileName)
    .option('--detach', 'win only: start the command in a scheduled task, so a process it starts outlives the exec')
    .option('--stdin', 'send stdin to the command even when it is a socket; a pipe or a file is sent without it')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('[command-line...]', 'the command line; its words are joined with spaces. Every word after <platform> is guest text, so options go before <pr>')
    .passThroughOptions()
    .action((pr, platform, words, options) => {
      const id = vmId(pr, platform)
      const commandLine = words.join(' ')
      const stdin = options.stdin ? {stdin: 'read' as const} : {}
      if (platform === 'mac') {
        if (options.elevated) refuse('--elevated needs a win VM: a mac VM has no admin token to elevate to')
        if (options.script !== undefined) refuse('--script needs a win VM: a mac VM has no inbox script runner')
        if (options.detach) refuse('--detach needs a win VM: it works around the job object of the Windows launcher')
        if (commandLine === '') refuse('exec needs a command line')
        emit({kind: 'exec', id, commandLine, target: {platform: 'mac'}, ...stdin})
        return
      }
      if (options.script === undefined && commandLine === '') refuse('exec needs a command line or --script')
      if (options.detach && options.elevated) refuse('--detach runs as the desktop user without the admin token, so it cannot take --elevated')
      const token = options.elevated ? 'elevated' : 'standard'
      const detach = options.detach ? {detach: true as const} : {}
      if (options.script === undefined) {
        emit({kind: 'exec', id, commandLine, target: {platform: 'win', token, ...detach}, ...stdin})
        return
      }
      emit({kind: 'exec', id, commandLine: '', target: {platform: 'win', token, script: {name: options.script, args: words}, ...detach}, ...stdin})
    })

  program
    .command('pull')
    .description(`copy one VM file to the host: ${host.dropRoot}/pr-qa-<pr>-<platform>/<name>`)
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<vm-path>', 'the file in the VM')
    .addOption(new Option('--to <dir>').hideHelp())
    .action((pr, platform, path, options) => {
      const id = vmId(pr, platform)
      // The file lands on the host as <drop root>/<vm>/<name>, so the name must be plain.
      const name = lastGuestSegment(id.platform, path)
      if (!PLAIN_NAME.test(name)) refuse(`refusing file name '${name}'`)
      if (options.to !== undefined) refuse(`vm pull has no --to. It writes the file to ${join(host.dropRoot, vmName(id), name)}. Copy it from there`)
      emit({kind: 'pull', id, path, name})
    })

  program
    .command('push')
    .description('copy one file from the VM inbox on the host (/tmp/pr-review-qa/<vm>/inbox/) into the VM')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<name>', 'a file name in the inbox, with no directory', parseFileName)
    .option('--to <vm-dir>', 'the directory in the VM; the transfer directory by default')
    .option('--secret', 'send the file over exec stdin into the transfer directory, readable by the desktop user only, then delete the inbox copy')
    .action((pr, platform, name, options) => {
      if (options.secret && options.to !== undefined) refuse('--secret always writes to the transfer directory, so it cannot take --to')
      emit({kind: 'push', id: vmId(pr, platform), name, ...(options.to === undefined ? {} : {to: options.to}), ...(options.secret ? {secret: true as const} : {})})
    })

  const record = program.command('record').description('record Dev QA steps as edited MP4 videos')
  record
    .command('start')
    .description('start a full-screen recording of one Dev QA step')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<step>', 'the step name: 1 to 32 letters, digits, or dashes', parseStep)
    .argument('<caption>', 'the caption the video shows')
    .action((pr, platform, step, caption) => emit({kind: 'record-start', id: vmId(pr, platform), step, caption}))
  record
    .command('stop')
    .description(`stop the recording and copy its sources into ${host.dropRoot}/pr-qa-<pr>-<platform>-video/step-<step>/`)
    .addHelpText('after', '\nIt renders nothing. stdout is the step directory and nothing else. stderr ends with the next command: next: vm render <pr> <platform> <step>. Run that command inside the agent sandbox.')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .action((pr, platform) => emit({kind: 'record-stop', id: vmId(pr, platform)}))
  // The sandbox config runs every vm record command outside the sandbox, so a render under that name would run unsandboxed.
  record
    .command('rerender', {hidden: true})
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<step>', 'the step name', parseStep)
    .action((pr, platform, step) =>
      refuse(`vm record rerender renders nothing: vm record runs outside the agent sandbox, and the render must run inside it. Instead, run vm render ${pr} ${platform} ${step}`)
    )
  record
    .command('mark')
    .description('show a key press (for example Meta+n) or a described action in the video')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .addArgument(new Argument('<kind>', 'what to show').choices(['key', 'note'] as const))
    .argument('<text>', `the key, or the action to describe (at most ${NOTE_MAX} characters)`, parseMarkText)
    .action((pr, platform, mark, text) => emit({kind: 'record-mark', id: vmId(pr, platform), mark, text}))
  record
    .command('pause')
    .description('stop capturing the screen until resume, while a person does a step by hand (a sign-in, a consent screen)')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('[reason]', `what the person does; the video shows it on a dark card (at most ${NOTE_MAX} characters)`, parseMarkText, 'human sign-in')
    .action((pr, platform, reason) => emit({kind: 'record-pause', id: vmId(pr, platform), reason}))
  record
    .command('resume')
    .description('start capturing again after pause')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .action((pr, platform) => emit({kind: 'record-resume', id: vmId(pr, platform)}))

  program
    .command('render')
    .description(`edit a stopped step from its kept sources in ${host.dropRoot}/ into /tmp/pr-review-qa/pr-qa-<pr>-<platform>-step-<step>.mp4`)
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<step>', 'the step name: 1 to 32 letters, digits, or dashes', parseStep)
    .addHelpText('after', '\nRun it inside the agent sandbox. stdout is the MP4 path and nothing else.\nExit codes: see the exit code table in tools/vm/README.md. 70 means the render failed.')
    .action((pr, platform, step) => emit({kind: 'render', id: vmId(pr, platform), step}))

  const image = program.command('image').description('build and maintain the base image every QA VM clones')
  image
    .command('build')
    .description(`run only the image steps that are due: ${stepNames(MAC_STEPS).join(', ')}`)
    .addArgument(platformArgument())
    .option('--checkout <path>', 'a checkout of the profile\'s project on the host; without it, warm is skipped')
    .addHelpText('after', '\nNeeds a terminal. Steps run in order, and provision reruns every later step.\nExit codes: see the exit code table in tools/vm/README.md.')
    .action((platform, options) => emit({kind: 'image-build', platform, checkout: options.checkout}))
  image
    .command('provision')
    .description('install the toolchain and the profile\'s provision files in the base image')
    .addArgument(platformArgument())
    .addHelpText('after', '\nExit codes: see the exit code table in tools/vm/README.md.')
    .action(platform => emit({kind: 'image-provision', platform}))
  image
    .command('grant')
    .description('grant every macOS permission QA needs in the base image: privacy (TCC), Chrome policy, and prompts off')
    .addArgument(platformArgument())
    .addHelpText('after', '\nNeeds SIP off in the guest. Rerun after a tart-guest-agent upgrade.')
    .action(platform => emit({kind: 'image-grant', platform}))
  image
    .command('approve')
    .description('click the macOS prompts no script can answer in the base image, in its VM window')
    .addArgument(platformArgument())
    .addHelpText('after', '\nNeeds a terminal. Run it after vm image grant mac.')
    .action(platform => emit({kind: 'image-approve', platform}))
  image
    .command('signin')
    .description('restore or capture the Google session in the base image\'s Chrome, then store it sealed on the host')
    .addArgument(platformArgument())
    .addHelpText('after', '\nNeeds a terminal for the guided sign-in. Run it after vm image approve mac.')
    .action(platform => emit({kind: 'image-signin', platform}))
  image
    .command('warm')
    .description('fill the package caches in the base image from a checkout, with the profile\'s warm installs, so PR VMs install without registry secrets')
    .addArgument(platformArgument())
    .argument('<checkout>', 'a checkout of the profile\'s project on the host')
    .action((platform, checkout) => emit({kind: 'image-warm', platform, checkout}))
  image
    .command('audio')
    .description('install the loopback microphone driver in the base image, disconnected')
    .addArgument(platformArgument())
    .action(platform => emit({kind: 'image-audio', platform}))

  const session = program.command('session').description('use the stored Google session outside the base image')
  session
    .command('inject-electron')
    .description('write the stored Google cookies into an Electron app in the PR VM, so an OAuth2 Proxy page passes without a password')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .option('--port <port>', 'the Electron app\'s CDP port', parsePort, ELECTRON_PORT)
    .option('--url <substring>', 'pick the shell page whose URL contains this')
    .action((pr, platform, options) => emit({kind: 'session-inject-electron', id: vmId(pr, platform), port: options.port, url: options.url}))

  program
    .command('restart')
    .description('stop and boot the VM again, keeping ~/wt and its builds; use it when the network breaks after the host sleeps (Softnet) or after a guest reboot')
    .addOption(micOption())
    .addOption(micAccessOption().hideHelp())
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .option('--headless', 'boot without a VM window (also PR_REVIEW_VM_WINDOW=0)')
    .addHelpText(
      'after',
      '\nWithout --mic, the VM keeps the device its lease records.\nExit codes: see the exit code table in tools/vm/README.md. 75 means retry later, and 73 means a person must act.'
    )
    .action((pr, platform, options) => {
      if (options.micAccess !== undefined) refuse(`--mic-access cannot change on restart: only a fresh clone can be trusted as "not granted". Run vm down ${pr} ${platform}, then vm up ${pr} ${platform} <worktree>`)
      refuseHostMicOnMac(platform, options.mic)
      emit({
        kind: 'restart',
        id: vmId(pr, platform),
        window: !options.headless && env['PR_REVIEW_VM_WINDOW'] !== '0',
        ...(options.mic === undefined ? {} : {mic: options.mic})
      })
    })

  program
    .command('down')
    .description('stop and delete the VM')
    .option('--force', 'delete it even when another running session owns it, and name that owner')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .action((pr, platform, options: {force?: boolean}) => emit({kind: 'down', id: vmId(pr, platform), force: options.force === true}))

  program
    .command('browser')
    .description('stdio Playwright MCP server attached to the VM\'s Chrome (for an MCP config)')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .action((pr, platform) => emit({kind: 'browser', id: vmId(pr, platform)}))

  program
    .command('screenshot')
    .description(`capture the whole VM screen as <name>.png into ${host.dropRoot}/pr-qa-<pr>-<platform>/`)
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .argument('<name>', 'letters, digits, _ and -, with no extension')
    .action((pr, platform, name) => emit({kind: 'screenshot', id: vmId(pr, platform), name}))

  const input = program.command('input').description('send real OS input to the VM screen; coordinates are guest screen pixels')
  const inputCommand = (name: string, description: string) => input.command(name).description(description).addArgument(prArgument()).addArgument(platformArgument())
  const point = (x: number, y: number): Point => ({x, y})
  const emitInput = (pr: number, platform: PlatformName, action: OsAction) => emit({kind: 'input', id: vmId(pr, platform), action})
  inputCommand('click', 'click at one point')
    .argument('<x>', 'screen x', parseCoordinate)
    .argument('<y>', 'screen y', parseCoordinate)
    .option('--right', 'use the right button')
    .option('--double', 'double-click')
    .action((pr, platform, x, y, options) => emitInput(pr, platform, {kind: 'click', point: point(x, y), button: options.right ? 'right' : 'left', double: options.double === true, modifiers: []}))
  inputCommand('move', 'move the pointer to one point')
    .argument('<x>', 'screen x', parseCoordinate)
    .argument('<y>', 'screen y', parseCoordinate)
    .action((pr, platform, x, y) => emitInput(pr, platform, {kind: 'move', point: point(x, y)}))
  inputCommand('drag', 'press the left button at one point, move to a second point, and release')
    .argument('<x1>', 'start x', parseCoordinate)
    .argument('<y1>', 'start y', parseCoordinate)
    .argument('<x2>', 'end x', parseCoordinate)
    .argument('<y2>', 'end y', parseCoordinate)
    .option('--steps <count>', `the pointer moves between the points (default ${DEFAULT_DRAG_STEPS})`, parseSteps)
    .action((pr, platform, x1, y1, x2, y2, options) => emitInput(pr, platform, {kind: 'drag', from: point(x1, y1), to: point(x2, y2), steps: options.steps ?? DEFAULT_DRAG_STEPS}))
  inputCommand('key', 'press one key or chord, for example Enter or Control+a')
    .argument('<key>', 'the key')
    .action((pr, platform, key) => emitInput(pr, platform, {kind: 'key', key}))
  inputCommand('type', 'type text into the focused field')
    .argument('<text>', 'the text')
    .option('--submit', 'press Enter after the text')
    .action((pr, platform, text, options) => emitInput(pr, platform, {kind: 'type', text, submit: options.submit === true}))

  program
    .command('log')
    .description('print the run log of one VM: one JSON line per vm command, kept after vm down')
    .addArgument(prArgument())
    .addArgument(platformArgument())
    .action((pr, platform) => emit({kind: 'log', id: vmId(pr, platform)}))

  program
    .command('list')
    .alias('ls')
    .description('list the QA VMs and the session that owns each one')
    .option('--json', 'print machine-readable output')
    .action(options => emit({kind: 'list', json: options.json === true}))

  program
    .command('setup')
    .description('one-time host setup that needs a person')
    .command('network')
    .description('load the pf rules that keep Windows guests off this Mac and the local network; run it in a terminal with sudo')
    .action(() => emit({kind: 'setup-network'}))

  program
    .command('doctor')
    .description('check that this Mac can run QA VMs, and say how to fix what is missing')
    .argument('[platform]', 'check one platform in full', parsePlatform)
    .action(platform => emit(platform === undefined ? {kind: 'doctor'} : {kind: 'doctor', platform}))

  return program
}

// The part of a commander command that the VM-name rewrite reads.
type CommanderCommand = {name(): string; readonly commands: readonly CommanderCommand[]; readonly options: readonly {long?: string | undefined; short?: string | undefined; required: boolean; optional: boolean}[]}

// The commander command a PR verb's words resolve to, and where its positional words start.
function prCommand(program: CommanderCommand, argv: readonly string[]): {command: CommanderCommand; from: number} | undefined {
  const verb = argv[0] ?? ''
  const top = program.commands.find(command => command.name() === verb)
  if (top === undefined) return undefined
  if (PR_FIRST_VERBS.includes(verb)) return {command: top, from: 1}
  if (!PR_SECOND_VERBS.includes(verb)) return undefined
  const sub = top.commands.find(command => command.name() === argv[1])
  return sub === undefined ? undefined : {command: sub, from: 2}
}

// Skips the options before the first positional word, and the value of each option that takes one.
function firstPositional(command: CommanderCommand, argv: readonly string[], index: number): number | undefined {
  const word = argv[index]
  if (word === undefined) return undefined
  if (word === '--') return index + 1
  if (!word.startsWith('-')) return index
  const flag = word.split('=')[0]
  const option = command.options.find(candidate => candidate.long === flag || candidate.short === flag)
  if (option === undefined) return undefined
  const takesValue = (option.required || option.optional) && !word.includes('=')
  return firstPositional(command, argv, index + (takesValue ? 2 : 1))
}

type Normalized = {ok: true; argv: string[]} | {ok: false; message: string}

// vm list prints pr-qa-<pr>-<platform>, so every PR verb takes that one word in place of <pr> <platform>.
function withVmNames(program: CommanderCommand, argv: readonly string[]): Normalized {
  const found = prCommand(program, argv)
  const index = found && firstPositional(found.command, argv, found.from)
  const word = index === undefined ? undefined : argv[index]
  const named = word === undefined ? undefined : parseVmName(word)
  if (index === undefined || word === undefined || named === undefined) return {ok: true, argv: [...argv]}
  const before = argv.slice(0, index)
  const after = argv.slice(index + 1)
  const suggest = (pr: number, platform: string) => ['vm', ...before, String(pr), platform, ...after].map(shellQuote).join(' ')
  if (named.kind === 'legacy') return {ok: false, message: `${word} is a VM from before platforms were named. Run: ${suggest(named.id.pr, 'mac')}`}
  if (isPlatformName(after[0] ?? '')) return {ok: false, message: `${word} already names the platform, so give no platform after it. Run: ${['vm', ...before, word, ...after.slice(1)].map(shellQuote).join(' ')}`}
  return {ok: true, argv: [...before, String(named.id.pr), named.id.platform, ...after]}
}

export async function parseArgs(argv: string[], env: Record<string, string | undefined>, host: ArgsHost): Promise<Parsed> {
  let stdout = ''
  let stderr = ''
  let command: Command | undefined
  const output = {writeOut: (text: string) => void (stdout += text), writeErr: (text: string) => void (stderr += text)}
  const program = buildProgram(env, host, output, parsed => (command = parsed))
  const normalized = withVmNames(program, argv)
  if (!normalized.ok) return {kind: 'exit', code: EX_USAGE, stdout, stderr: `error: ${normalized.message}\n`}
  const words = normalized.argv
  const oldForm = preChangeForm(words)
  if (oldForm !== undefined && words.some(word => word === '--help' || word === '-h')) return parseArgs([...words.slice(0, oldForm.prIndex), '--help'], env, host)
  if (oldForm !== undefined) {
    const message = `every VM command now names the platform (${PLATFORM_NAMES.join(' or ')}) after the PR number. Run: ${oldForm.hint}\n`
    return {kind: 'exit', code: EX_USAGE, stdout, stderr: `error: ${message}`}
  }
  try {
    if (words.length === 0) {
      program.outputHelp()
      return {kind: 'exit', code: 0, stdout, stderr}
    }
    await program.parseAsync(words, {from: 'user'})
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error
    const informational = ['commander.helpDisplayed', 'commander.version', 'commander.help'].includes(error.code)
    return {kind: 'exit', code: informational ? 0 : EX_USAGE, stdout, stderr}
  }
  return command ? {kind: 'run', command} : {kind: 'exit', code: EX_USAGE, stdout, stderr}
}
