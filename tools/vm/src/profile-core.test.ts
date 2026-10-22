import {describe, expect, test} from 'bun:test'
import {DEFAULT_PROFILE, enabledPlatforms, expandHome, parseProfile, profileFor, profilePathDecision, resolveProfilePath, runsOutsideSandbox, type PlatformProfile, type Profile, type WarmConfig} from './profile-core'

const GUARD = {home: '/Users/qa', denied: ['/Users/qa/.cache/pr-review/vm-leases', '/Users/qa/.claude', '/Users/qa/.config', '/Users/qa/.zshrc']}
const parsed = (json: unknown) => parseProfile(JSON.stringify(json), GUARD)

const FULL = {
  version: 1,
  worktree: {paths: ['app', '.claude']},
  fonts: {ui: 'app/fonts/Ui.woff2', uiBold: 'app/fonts/UiBold.woff2', mono: 'app/fonts/Mono.woff2'},
  inputShims: ['.claude/skills/drive-desktop/cdp.mjs'],
  provision: {files: [{host: '~/.config/example/login.json', guest: '.config/example/login.json'}]},
  warm: {
    installs: [
      {dir: 'app', command: 'bun install', lockfile: 'app/bun.lock'},
      {dir: 'app/desktop', command: 'npm install', lockfile: 'app/desktop/package-lock.json', required: false}
    ],
    secretEnv: ['REGISTRY_TOKEN']
  },
  signin: {tabs: ['https://staging.example.com/app'], steps: ['Click "Sign in with Google" in the staging tab.']},
  session: {keepCookies: [{namePrefix: '_oauth2_proxy', domain: 'example.com'}]},
  chrome: {mediaOrigins: ['https://[*.]example.com']}
}

describe('parseProfile', () => {
  test('fills every section with its default when only the version is given', () => {
    expect(parsed({version: 1})).toEqual({ok: true, value: DEFAULT_PROFILE})
  })

  test('copies the whole checkout and adds nothing project-specific by default', () => {
    expect(DEFAULT_PROFILE.worktree.paths).toEqual(['.'])
    expect(DEFAULT_PROFILE.fonts).toBeUndefined()
    expect(DEFAULT_PROFILE.warm).toBeUndefined()
    expect(DEFAULT_PROFILE.inputShims).toEqual([])
    expect(DEFAULT_PROFILE.provision.files).toEqual([])
    expect(DEFAULT_PROFILE.chrome.mediaOrigins).toEqual([])
  })

  test('keeps every field of a full profile', () => {
    const result = parsed(FULL)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.worktree.paths).toEqual(['app', '.claude'])
    expect(result.value.warm?.installs[0]?.required).toBe(true)
    expect(result.value.warm?.installs[1]?.required).toBe(false)
    expect(result.value.session.keepCookies).toEqual([{namePrefix: '_oauth2_proxy', domain: 'example.com'}])
  })

  test('refuses text that is not JSON', () => {
    expect(parseProfile('{', GUARD)).toEqual({ok: false, reason: 'not JSON'})
  })

  test('refuses a version it does not know', () => {
    expect(parsed({version: 2})).toEqual({ok: false, reason: 'version: invalid_literal'})
  })

  test('names an unknown key, so a typo does not silently fall back to a default', () => {
    expect(parsed({version: 1, worktrees: {paths: ['app']}})).toEqual({ok: false, reason: ': unrecognized_keys worktrees'})
  })

  test('refuses worktree paths that leave the checkout', () => {
    expect(parsed({version: 1, worktree: {paths: ['../secrets']}}).ok).toBe(false)
    expect(parsed({version: 1, worktree: {paths: ['/etc']}}).ok).toBe(false)
    expect(parsed({version: 1, worktree: {paths: []}}).ok).toBe(false)
  })

  test('refuses a guest provision path outside the guest home', () => {
    expect(parsed({version: 1, provision: {files: [{host: '~/a', guest: '/etc/a'}]}}).ok).toBe(false)
  })

  test('refuses a secret name that is not an environment variable name', () => {
    const warm = {installs: [{dir: 'app', command: 'bun install', lockfile: 'app/bun.lock'}], secretEnv: ['TOKEN; rm -rf ~']}
    expect(parsed({version: 1, warm}).ok).toBe(false)
  })

  test('refuses a warm step with no installs', () => {
    expect(parsed({version: 1, warm: {installs: []}}).ok).toBe(false)
  })

  test('refuses a sign-in tab that is not a URL', () => {
    expect(parsed({version: 1, signin: {tabs: ['staging']}}).ok).toBe(false)
  })
})

describe('resolveProfilePath', () => {
  test('uses VM_PROFILE when it is set', () => {
    expect(resolveProfilePath({VM_PROFILE: '/x/profile.json'}, '/home/me')).toBe('/x/profile.json')
  })

  test('falls back to the machine-local profile', () => {
    expect(resolveProfilePath({}, '/home/me')).toBe('/home/me/.claude/local/vm/profile.json')
    expect(resolveProfilePath({VM_PROFILE: ''}, '/home/me')).toBe('/home/me/.claude/local/vm/profile.json')
  })
})

describe('profilePathDecision', () => {
  const HOME = '/home/me'
  const DEFAULT_PATH = '/home/me/.claude/local/vm/profile.json'
  const UNSANDBOXED = ['exec', 'pull', 'record-start', 'record-stop', 'record-mark', 'record-pause', 'record-resume'] as const
  const SANDBOXED = ['up', 'down', 'restart', 'push', 'render', 'browser', 'doctor', 'list', 'image-build', 'session-inject-electron'] as const

  for (const kind of UNSANDBOXED) {
    test(`${kind} reads the default profile when VM_PROFILE is unset or empty`, () => {
      for (const env of [{}, {VM_PROFILE: ''}]) expect(profilePathDecision({kind, env, home: HOME})).toEqual({ok: true, path: DEFAULT_PATH})
    })

    test(`${kind} refuses a set VM_PROFILE, names it, and says why`, () => {
      expect(profilePathDecision({kind, env: {VM_PROFILE: '/tmp/agent.json'}, home: HOME})).toEqual({
        ok: false,
        reason: `vm ${kind.split('-')[0]} runs outside the agent sandbox, so it reads only ${DEFAULT_PATH} and refuses VM_PROFILE (set to /tmp/agent.json): a profile the agent wrote could widen what vm pull writes. Unset VM_PROFILE`
      })
    })
  }

  for (const kind of SANDBOXED) {
    test(`${kind} reads the profile that VM_PROFILE names, or the default`, () => {
      expect(profilePathDecision({kind, env: {VM_PROFILE: '/x/profile.json'}, home: HOME})).toEqual({ok: true, path: '/x/profile.json'})
      expect(profilePathDecision({kind, env: {}, home: HOME})).toEqual({ok: true, path: DEFAULT_PATH})
    })
  }

  test('names exactly exec, pull, and the record verbs as the verbs that run outside the sandbox', () => {
    expect([...UNSANDBOXED, ...SANDBOXED].filter(runsOutsideSandbox)).toEqual([...UNSANDBOXED])
  })
})

describe('expandHome', () => {
  test('expands a leading tilde only', () => {
    expect(expandHome('~/a/b', '/home/me')).toBe('/home/me/a/b')
    expect(expandHome('~', '/home/me')).toBe('/home/me')
    expect(expandHome('/a/~/b', '/home/me')).toBe('/a/~/b')
  })
})

const profileOf = (json: unknown): Profile => {
  const result = parsed(json)
  if (!result.ok) throw new Error(`fixture is invalid: ${result.reason}`)
  return result.value
}

const keysAtAnyDepth = (value: unknown): string[] =>
  typeof value !== 'object' || value === null ? [] : Object.entries(value).flatMap(([key, child]) => [key, ...keysAtAnyDepth(child)])

const MIXED = {
  version: 1,
  platforms: {mac: {}, win: {licenses: 2}},
  hostRoots: ['~/projects', '/srv/shared'],
  inputShims: ['shim/everywhere.mjs', {path: 'shim/win-only.mjs', platforms: ['win']}, {path: 'shim/mac-only.mjs', platforms: ['mac']}],
  provision: {
    files: [
      {host: '~/a', guest: '.a'},
      {host: '~/b', guest: '.b', platforms: ['win']}
    ]
  },
  warm: {
    installs: [
      {dir: 'app', command: 'bun install', lockfile: 'app/bun.lock'},
      {dir: 'win', command: 'bun install', lockfile: 'win/bun.lock', platforms: ['win']},
      {dir: 'both', command: 'bun install', lockfile: 'both/bun.lock', platforms: ['mac', 'win']}
    ],
    secretEnv: ['TOKEN']
  }
}

describe('platforms', () => {
  test('the default profile enables only mac, with no hostRoots', () => {
    expect(DEFAULT_PROFILE.platforms).toEqual({mac: {}})
    expect(enabledPlatforms(DEFAULT_PROFILE)).toEqual(['mac'])
    expect(DEFAULT_PROFILE.hostRoots).toEqual([])
  })

  test('win defaults to zero licenses', () => {
    expect(profileOf({version: 1, platforms: {win: {}}}).platforms).toEqual({win: {licenses: 0}})
  })

  test('an empty platforms object is refused with a reason that names platforms', () => {
    const result = parsed({version: 1, platforms: {}})
    expect(result).toEqual({ok: false, reason: 'platforms: enable at least one platform'})
  })

  test('refuses a negative or fractional license count and an unknown platform', () => {
    expect(parsed({version: 1, platforms: {win: {licenses: -1}}}).ok).toBe(false)
    expect(parsed({version: 1, platforms: {win: {licenses: 1.5}}}).ok).toBe(false)
    expect(parsed({version: 1, platforms: {linux: {}}}).ok).toBe(false)
  })

  test('refuses a hostRoot that is neither absolute nor under ~/, and says why', () => {
    expect(parsed({version: 1, hostRoots: ['relative/dir']})).toEqual({ok: false, reason: 'hostRoots.0: must be an absolute path or start with ~/'})
    expect(parsed({version: 1, hostRoots: ['relative/dir']}).ok).toBe(false)
    expect(parsed({version: 1, hostRoots: ['~other']}).ok).toBe(false)
    expect(parsed({version: 1, hostRoots: ['~/ok', '/ok']}).ok).toBe(true)
  })

  const OVERLAPPING: [string, string, string][] = [
    ['equals a denied directory', '~/.config', '/Users/qa/.config'],
    ['sits inside a denied directory', '/Users/qa/.claude/local', '/Users/qa/.claude'],
    ['contains the lease directory', '~/.cache/pr-review', '/Users/qa/.cache/pr-review/vm-leases'],
    ['is the home directory, which holds every denied path', '~/', '/Users/qa/.cache/pr-review/vm-leases'],
    ['contains every denied path', '/', '/Users/qa/.cache/pr-review/vm-leases']
  ]
  for (const [label, root, match] of OVERLAPPING) {
    test(`refuses a hostRoot that ${label}, and names the overlap`, () => {
      expect(parsed({version: 1, hostRoots: ['~/projects', root]})).toEqual({ok: false, reason: `hostRoots.1: the host root ${root} overlaps ${match}, which vm pull never writes`})
    })
  }

  test('accepts a hostRoot next to a denied path', () => {
    expect(parsed({version: 1, hostRoots: ['~/.cache/pr-review/shots', '~/.configs', '/srv/shared']}).ok).toBe(true)
  })

  test('lists the enabled platforms in a fixed order', () => {
    expect(enabledPlatforms(profileOf({version: 1, platforms: {win: {}, mac: {}}}))).toEqual(['mac', 'win'])
    expect(enabledPlatforms(profileOf({version: 1, platforms: {win: {}}}))).toEqual(['win'])
  })

  test('refuses an entry whose platforms list is empty', () => {
    expect(parsed({version: 1, inputShims: [{path: 'a.mjs', platforms: []}]}).ok).toBe(false)
    expect(parsed({version: 1, provision: {files: [{host: '~/a', guest: '.a', platforms: []}]}}).ok).toBe(false)
    expect(parsed({version: 1, warm: {installs: [{dir: 'a', command: 'x', lockfile: 'a/l', platforms: []}]}}).ok).toBe(false)
  })
})

describe('profileFor', () => {
  const mixed = profileOf(MIXED)

  test('a warm install with no platforms applies to mac only', () => {
    expect(profileFor(mixed, 'mac').warm?.installs.map(install => install.dir)).toEqual(['app', 'both'])
    expect(profileFor(mixed, 'win').warm?.installs.map(install => install.dir)).toEqual(['win', 'both'])
  })

  test('a bare input shim appears in both projections and a listed one only where it names', () => {
    expect(profileFor(mixed, 'mac').inputShims).toEqual(['shim/everywhere.mjs', 'shim/mac-only.mjs'])
    expect(profileFor(mixed, 'win').inputShims).toEqual(['shim/everywhere.mjs', 'shim/win-only.mjs'])
  })

  test('a bare provision file appears in both projections and a listed one only where it names', () => {
    expect(profileFor(mixed, 'mac').provision.files).toEqual([{host: '~/a', guest: '.a'}])
    expect(profileFor(mixed, 'win').provision.files).toEqual([
      {host: '~/a', guest: '.a'},
      {host: '~/b', guest: '.b'}
    ])
  })

  test('the projection has no platforms key at any depth', () => {
    for (const platform of ['mac', 'win'] as const) expect(keysAtAnyDepth(profileFor(mixed, platform))).not.toContain('platforms')
  })

  test('keeps the lists that do not vary by platform', () => {
    const projected = profileFor(mixed, 'win')
    expect(projected.hostRoots).toEqual(['~/projects', '/srv/shared'])
    expect(projected.warm?.secretEnv).toEqual(['TOKEN'])
    expect(projected.worktree).toEqual(mixed.worktree)
  })

  test('a warm step whose installs all belong to another platform projects to no warm step', () => {
    const onlyWin = profileOf({version: 1, warm: {installs: [{dir: 'w', command: 'x', lockfile: 'w/l', platforms: ['win']}]}})
    expect(profileFor(onlyWin, 'mac').warm).toBeUndefined()
    expect(profileFor(onlyWin, 'win').warm?.installs).toHaveLength(1)
  })

  test('does not change its input', () => {
    const before = structuredClone(mixed)
    profileFor(mixed, 'win')
    expect(mixed).toEqual(before)
  })
})

type Expect<Check extends true> = Check
type Assignable<From, To> = [From] extends [To] ? true : false

describe('the PlatformProfile type seal', () => {
  test('raw profile sections are not assignable to the projected sections', () => {
    type RawWarmIsRejected = Expect<Assignable<Profile['warm'], WarmConfig | undefined> extends false ? true : false>
    type RawFilesAreRejected = Expect<Assignable<Profile['provision'], PlatformProfile['provision']> extends false ? true : false>
    type RawShimsAreRejected = Expect<Assignable<Profile['inputShims'], PlatformProfile['inputShims']> extends false ? true : false>
    type RawProfileIsRejected = Expect<Assignable<Profile, PlatformProfile> extends false ? true : false>
    const sealed: [RawWarmIsRejected, RawFilesAreRejected, RawShimsAreRejected, RawProfileIsRejected] = [true, true, true, true]
    expect(sealed).toEqual([true, true, true, true])
  })

  test('the projection is assignable to itself', () => {
    const same: Expect<Assignable<PlatformProfile, PlatformProfile>> = true
    expect(same).toBe(true)
  })
})
