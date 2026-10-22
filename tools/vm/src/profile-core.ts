import {isAbsolute, join} from 'node:path'
import {z} from 'zod'
import type {Command} from './args'
import {hostRootOverlapDecision} from './host-paths'
import type {Parsed} from './image/session'
import {PLATFORM_NAMES, type PlatformName} from './naming'

const InsidePath = z
  .string()
  .min(1)
  .refine(path => !isAbsolute(path) && !path.startsWith('~') && !path.split('/').includes('..'), 'must be a relative path that stays inside its root')

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name')

const PlatformList = z.array(z.enum(PLATFORM_NAMES)).min(1)

const Install = z
  .object({dir: InsidePath, command: z.string().min(1), lockfile: InsidePath, required: z.boolean().default(true), platforms: PlatformList.optional()})
  .strict()

const HostRoot = z.string().refine(path => isAbsolute(path) || path.startsWith('~/'), 'must be an absolute path or start with ~/')

const Platforms = z
  .object({mac: z.object({}).strict().optional(), win: z.object({licenses: z.number().int().min(0).default(0)}).strict().optional()})
  .strict()
  .refine(platforms => platforms.mac !== undefined || platforms.win !== undefined, 'enable at least one platform')

const InputShim = z.union([InsidePath, z.object({path: InsidePath, platforms: PlatformList}).strict()])
const ProvisionFile = z.object({host: z.string().min(1), guest: InsidePath, platforms: PlatformList.optional()}).strict()

// Every section is optional, and its default adds nothing project-specific: the whole checkout goes into ~/wt.
export const Profile = z
  .object({
    version: z.literal(1),
    worktree: z.object({paths: z.array(InsidePath).min(1)}).strict().default({paths: ['.']}),
    fonts: z.object({ui: InsidePath, uiBold: InsidePath, mono: InsidePath}).strict().optional(),
    platforms: Platforms.default({mac: {}}),
    hostRoots: z.array(HostRoot).default([]),
    inputShims: z.array(InputShim).default([]),
    provision: z
      .object({files: z.array(ProvisionFile).default([])})
      .strict()
      .default({}),
    warm: z
      .object({installs: z.array(Install).min(1), secretEnv: z.array(EnvName).default([])})
      .strict()
      .optional(),
    signin: z
      .object({tabs: z.array(z.string().url()).default([]), steps: z.array(z.string().min(1)).default([])})
      .strict()
      .default({}),
    session: z
      .object({keepCookies: z.array(z.object({namePrefix: z.string().min(1), domain: z.string().min(1)}).strict()).default([])})
      .strict()
      .default({}),
    chrome: z.object({mediaOrigins: z.array(z.string().min(1)).default([])}).strict().default({})
  })
  .strict()
export type Profile = z.infer<typeof Profile>
export type WarmInstall = Omit<NonNullable<Profile['warm']>['installs'][number], 'platforms'> & {platforms?: never}
export type PlatformProfile = Omit<Profile, 'platforms' | 'inputShims' | 'provision' | 'warm'> & {
  inputShims: string[]
  provision: {files: {host: string; guest: string; platforms?: never}[]}
  warm?: {installs: WarmInstall[]; secretEnv: string[]}
}
export type WarmConfig = NonNullable<PlatformProfile['warm']>
export type KeepCookie = Profile['session']['keepCookies'][number]

export const DEFAULT_PROFILE: Profile = Profile.parse({version: 1})

// vm pull runs outside the agent sandbox, so a hostRoot that reaches a path on the deny list would let the agent write there.
export type HostRootGuard = {home: string; denied: readonly string[]}

export function parseProfile(text: string, guard: HostRootGuard): Parsed<Profile> {
  const parsed = parseProfileShape(text)
  if (!parsed.ok) return parsed
  const overlaps = parsed.value.hostRoots.flatMap((root, index) => {
    const decision = hostRootOverlapDecision(expandHome(root, guard.home), guard.denied)
    return decision.ok ? [] : [`hostRoots.${index}: the host root ${root} overlaps ${decision.overlap}, which vm pull never writes`]
  })
  const [first] = overlaps
  return first === undefined ? parsed : {ok: false, reason: first}
}

function parseProfileShape(text: string): Parsed<Profile> {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return {ok: false, reason: 'not JSON'}
  }
  const parsed = Profile.safeParse(json)
  if (parsed.success) return {ok: true, value: parsed.data}
  const issue = parsed.error.issues[0]
  if (issue === undefined) return {ok: false, reason: 'invalid profile'}
  if (issue.code === 'custom') return {ok: false, reason: `${issue.path.join('.')}: ${issue.message}`}
  const keys = issue.code === 'unrecognized_keys' ? ` ${issue.keys.join(', ')}` : ''
  return {ok: false, reason: `${issue.path.join('.')}: ${issue.code}${keys}`}
}

export const expandHome = (path: string, home: string): string => (path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path)

export function resolveProfilePath(env: Record<string, string | undefined>, home: string): string {
  const named = env['VM_PROFILE']
  return named === undefined || named === '' ? join(home, '.claude/local/vm/profile.json') : expandHome(named, home)
}

export type ProfileSource = {kind: 'file' | 'defaults'; path: string}
export type ProfileStatus = ProfileSource | {kind: 'invalid'; path: string; reason: string}
export type LoadedProfile = {profile: Profile; source: ProfileSource}

export const enabledPlatforms = (profile: Profile): PlatformName[] => PLATFORM_NAMES.filter(name => profile.platforms[name] !== undefined)

const appliesTo = (platform: PlatformName, platforms: readonly PlatformName[] | undefined, whenAbsent: boolean): boolean =>
  platforms === undefined ? whenAbsent : platforms.includes(platform)

export function profileFor(profile: Profile, platform: PlatformName): PlatformProfile {
  const {platforms: _enabled, inputShims, provision, warm, ...rest} = profile
  const installs = (warm?.installs ?? [])
    .filter(install => appliesTo(platform, install.platforms, platform === 'mac'))
    .map(({platforms: _listed, ...install}) => install)
  return {
    ...rest,
    inputShims: inputShims.flatMap(shim => (typeof shim === 'string' ? [shim] : appliesTo(platform, shim.platforms, true) ? [shim.path] : [])),
    provision: {
      files: provision.files.filter(file => appliesTo(platform, file.platforms, true)).map(({platforms: _listed, ...file}) => file)
    },
    ...(warm === undefined || installs.length === 0 ? {} : {warm: {installs, secretEnv: warm.secretEnv}})
  }
}

type CommandKind = Command['kind']
export type ProfilePathDecision = {ok: true; path: string} | {ok: false; reason: string}

const UNSANDBOXED_KINDS: readonly CommandKind[] = ['exec', 'pull', 'record-start', 'record-stop', 'record-mark', 'record-pause', 'record-resume']

// The sandbox config runs vm exec, vm pull, and vm record outside the agent sandbox. Keep this list equal to that config.
export const runsOutsideSandbox = (kind: CommandKind): boolean => UNSANDBOXED_KINDS.includes(kind)

// An unsandboxed command inherits the agent's environment, and the agent can write a profile in /tmp. Such a profile
// could add hostRoots, so an unsandboxed command reads only the default path, which the sandbox cannot write.
export function profilePathDecision(input: {kind: CommandKind; env: Record<string, string | undefined>; home: string}): ProfilePathDecision {
  const {kind, env, home} = input
  if (!runsOutsideSandbox(kind)) return {ok: true, path: resolveProfilePath(env, home)}
  const defaultPath = resolveProfilePath({}, home)
  const named = env['VM_PROFILE']
  if (named === undefined || named === '') return {ok: true, path: defaultPath}
  const verb = kind.split('-')[0] ?? kind
  return {
    ok: false,
    reason: `vm ${verb} runs outside the agent sandbox, so it reads only ${defaultPath} and refuses VM_PROFILE (set to ${named}): a profile the agent wrote could widen what vm pull writes. Unset VM_PROFILE`
  }
}
