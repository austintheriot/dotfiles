import {describe, expect, test} from 'bun:test'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {applyExceptions, findProblems, isDirectoryOnDisk, readFromDisk, type Finding, type GraphRules, type IsDirectory, type ModuleException, type ReadSource} from './import-graph'

const SHELL_FILES = ['src/commands.ts', 'src/leases.ts', 'src/signals.ts', 'src/teardown-shell.ts', 'src/doctor.ts', 'src/main.ts']

const IMAGE_FILES = readdirSync(join(import.meta.dir, 'image'))
  .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map(name => `src/image/${name}`)

const SHELL_RULES: GraphRules = {label: 'mac platform code', forbiddenFiles: [], forbiddenPrefixes: ['src/platform/mac/'], forbiddenModules: []}

const COMPOSITION_ROOT: ModuleException = {file: 'src/main.ts', module: 'src/platform/mac/index.ts'}

export const IMAGE_EXCEPTIONS: ModuleException[] = []

type Tree = {readSource: ReadSource; isDirectory: IsDirectory; imageFiles: readonly string[]}

const DISK: Tree = {readSource: readFromDisk, isDirectory: isDirectoryOnDisk, imageFiles: IMAGE_FILES}

const findingsFrom = (roots: readonly string[], tree: Tree) => roots.flatMap(file => findProblems(file, SHELL_RULES, tree.readSource, tree.isDirectory))

function boundaryProblems(tree: Tree): string[] {
  const shellFindings = findingsFrom(SHELL_FILES, tree)
  const startsAtRoot = (finding: Finding) => finding.core === COMPOSITION_ROOT.file
  return [
    ...applyExceptions(shellFindings.filter(startsAtRoot), [COMPOSITION_ROOT], 'COMPOSITION_ROOT'),
    ...applyExceptions(shellFindings.filter(finding => !startsAtRoot(finding)), [], 'COMPOSITION_ROOT'),
    ...applyExceptions(findingsFrom(tree.imageFiles, tree), IMAGE_EXCEPTIONS, 'IMAGE_EXCEPTIONS')
  ]
}

const sourceTable = (files: Record<string, string>): ReadSource => path => files[path]

describe('shell files reach the mac platform only through IPlatform', () => {
  test('no shell or image file reaches src/platform/mac/ beyond the composition root and the pinned image exceptions', () => {
    const rootUse = findingsFrom(SHELL_FILES, DISK).filter(finding => finding.moduleUse?.file === COMPOSITION_ROOT.file && finding.moduleUse.module === COMPOSITION_ROOT.module)
    expect(rootUse).toHaveLength(1)
    expect(boundaryProblems(DISK)).toEqual([])
  })

  test('a shell file cannot reach the mac platform through an image file', () => {
    const tree: Tree = {
      readSource: sourceTable({
        'src/commands.ts': "import {approve} from './image/approve'\n",
        'src/image/approve.ts': "import {tartExec} from '../platform/mac/tart-exec'\n",
        'src/platform/mac/tart-exec.ts': 'export const tartExec = 1\n'
      }),
      isDirectory: () => false,
      imageFiles: ['src/image/approve.ts']
    }
    expect(boundaryProblems(tree)).toContain('src/commands.ts reaches mac platform code: src/commands.ts -> src/image/approve.ts -> src/platform/mac/tart-exec.ts')
  })

  test('every image exception names a file under src/image/', () => {
    expect(IMAGE_EXCEPTIONS.filter(exception => !exception.file.startsWith('src/image/'))).toEqual([])
  })

  test('every shell file exists and is read by the walker', () => {
    expect(SHELL_FILES.filter(file => readFromDisk(file) === undefined)).toEqual([])
  })

  test('the composition root exception covers only findings whose root is src/main.ts', () => {
    const tree: Tree = {
      readSource: sourceTable({
        'src/leases.ts': "import {main} from './main'\n",
        'src/main.ts': "import {createMacPlatform} from './platform/mac/index'\n",
        'src/platform/mac/index.ts': 'export const createMacPlatform = 1\n'
      }),
      isDirectory: () => false,
      imageFiles: []
    }
    expect(boundaryProblems(tree)).toContain('src/leases.ts reaches mac platform code: src/leases.ts -> src/main.ts -> src/platform/mac/index.ts')
  })
})

const WIN_RULES: GraphRules = {label: 'win platform code', forbiddenFiles: [], forbiddenPrefixes: ['src/platform/win/'], forbiddenModules: []}

// The platform interface names the Windows command body type, and exec-core.ts is a core file with no IO.
const PLATFORM_INTERFACE: ModuleException[] = [{file: 'src/platform/types.ts', module: 'src/platform/win/exec-core.ts'}]

describe('the shared lease shell loads no Windows platform code', () => {
  test('src/leases.ts reaches nothing under src/platform/win/ beyond the platform interface, so main injects the Parallels list and the clone folder', () => {
    expect(applyExceptions(findProblems('src/leases.ts', WIN_RULES, readFromDisk, isDirectoryOnDisk), PLATFORM_INTERFACE, 'PLATFORM_INTERFACE')).toEqual([])
  })
})

const WALKER_FILE = 'src/import-graph.ts'

// contract/ and bin/ are out of scope on purpose: contract/ is test code that drives a real VM, and bin/ holds the launcher script.
const PRODUCTION_ROOTS = ['src', 'video', 'guest'].flatMap(directory =>
  readdirSync(join(import.meta.dir, '..', directory), {recursive: true})
    .map(entry => `${directory}/${entry}`)
    .filter(path => path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.startsWith('src/test-support/') && path !== WALKER_FILE)
)

const TEST_SUPPORT_RULES: GraphRules = {label: 'test support code', forbiddenFiles: [], forbiddenPrefixes: ['src/test-support/'], forbiddenModules: []}

const testSupportProblems = (roots: readonly string[], tree: Pick<Tree, 'readSource' | 'isDirectory'>) =>
  roots.flatMap(file => findProblems(file, TEST_SUPPORT_RULES, tree.readSource, tree.isDirectory).map(finding => finding.message))

describe('production code does not reach src/test-support/', () => {
  test('no non-test file under src/ or video/ imports test support, directly or through another file', () => {
    expect(testSupportProblems(PRODUCTION_ROOTS, DISK)).toEqual([])
  })

  test('the one file the fence skips does not import test support', () => {
    expect(readFromDisk(WALKER_FILE)).not.toContain('test-support')
  })

  test('the fence sees the production files it guards', () => {
    expect(PRODUCTION_ROOTS).toContain('src/commands.ts')
    expect(PRODUCTION_ROOTS).toContain('guest/cdp-session.ts')
    expect(PRODUCTION_ROOTS.some(path => path.startsWith('video/'))).toBe(true)
    expect(PRODUCTION_ROOTS.filter(path => path.startsWith('src/test-support/'))).toEqual([])
  })

  test('reports a production file that reaches test support through another production file', () => {
    const tree = {
      readSource: sourceTable({
        'src/commands.ts': "import {helper} from './helper'\n",
        'src/helper.ts': "import {createFakeTart} from './test-support/fake-tart'\n",
        'src/test-support/fake-tart.ts': 'export const createFakeTart = 1\n'
      }),
      isDirectory: () => false
    }
    expect(testSupportProblems(['src/commands.ts'], tree)).toEqual(['src/commands.ts reaches test support code: src/commands.ts -> src/helper.ts -> src/test-support/fake-tart.ts'])
  })
})

const PROFILE_LOADER = 'src/profile.ts'
const LOADER_RULES: GraphRules = {label: 'the profile loader', forbiddenFiles: [PROFILE_LOADER], forbiddenPrefixes: [], forbiddenModules: []}

const PLATFORM_AND_IMAGE_FILES = [...PRODUCTION_ROOTS.filter(path => path.startsWith('src/platform/') || path.startsWith('src/image/'))]

const loaderProblems = (roots: readonly string[], tree: Pick<Tree, 'readSource' | 'isDirectory'>) =>
  roots.flatMap(file => findProblems(file, LOADER_RULES, tree.readSource, tree.isDirectory).map(finding => finding.message))

describe('platform and image code never reach the profile loader', () => {
  test('no file under src/platform/ or src/image/ imports src/profile.ts, directly or through another file', () => {
    expect(loaderProblems(PLATFORM_AND_IMAGE_FILES, DISK)).toEqual([])
  })

  test('the rule sees the files it guards', () => {
    expect(PLATFORM_AND_IMAGE_FILES).toContain('src/platform/mac/image.ts')
    expect(PLATFORM_AND_IMAGE_FILES).toContain('src/image/host-state.ts')
    expect(PLATFORM_AND_IMAGE_FILES).not.toContain(PROFILE_LOADER)
  })

  test('reports a platform file that imports the loader through a helper', () => {
    const tree = {
      readSource: sourceTable({
        'src/platform/mac/image.ts': "import {helper} from './helper'\n",
        'src/platform/mac/helper.ts': "import {loadProfile} from '../../profile'\n",
        'src/profile.ts': 'export const loadProfile = 1\n'
      }),
      isDirectory: () => false
    }
    expect(loaderProblems(['src/platform/mac/image.ts'], tree)).toEqual([
      'src/platform/mac/image.ts reaches the profile loader: src/platform/mac/image.ts -> src/platform/mac/helper.ts -> src/profile.ts'
    ])
  })
})

const PLATFORM_FILES = PRODUCTION_ROOTS.filter(path => path.startsWith('src/platform/'))
// signals.ts only names the signal host interface and its process implementation, so platform code may take it as a dependency.
const PLATFORM_FORBIDDEN_SHELL = SHELL_FILES.filter(file => file !== 'src/signals.ts')
const SHELL_FILE_RULES: GraphRules = {label: 'a shell file', forbiddenFiles: PLATFORM_FORBIDDEN_SHELL, forbiddenPrefixes: [], forbiddenModules: []}

const shellFileProblems = (roots: readonly string[], tree: Pick<Tree, 'readSource' | 'isDirectory'>) =>
  roots.flatMap(file => findProblems(file, SHELL_FILE_RULES, tree.readSource, tree.isDirectory).map(finding => finding.message))

describe('platform code never reaches a shell file', () => {
  test('no file under src/platform/ imports a shell file, directly or through another file', () => {
    expect(shellFileProblems(PLATFORM_FILES, DISK)).toEqual([])
  })

  test('the rule sees the files it guards', () => {
    expect(PLATFORM_FILES).toContain('src/platform/win/index.ts')
    expect(PLATFORM_FILES).toContain('src/platform/mac/index.ts')
    expect(PLATFORM_FORBIDDEN_SHELL).toContain('src/leases.ts')
  })
})
