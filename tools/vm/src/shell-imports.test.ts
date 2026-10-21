import {describe, expect, test} from 'bun:test'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {applyExceptions, findProblems, isDirectoryOnDisk, readFromDisk, type GraphRules, type IsDirectory, type ModuleException, type ReadSource} from './import-graph'

const SHELL_FILES = ['src/commands.ts', 'src/leases.ts', 'src/doctor.ts', 'src/main.ts']

const IMAGE_FILES = readdirSync(join(import.meta.dir, 'image'))
  .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map(name => `src/image/${name}`)

const SHELL_RULES: GraphRules = {label: 'mac platform code', forbiddenFiles: [], forbiddenPrefixes: ['src/platform/mac/'], forbiddenModules: []}

const COMPOSITION_ROOT: ModuleException = {file: 'src/main.ts', module: 'src/platform/mac/index.ts'}

// Task 12 moves the image steps into the mac platform and empties this list. A stale entry fails the test.
export const IMAGE_EXCEPTIONS: ModuleException[] = [
  {file: 'src/image/approve.ts', module: 'src/platform/mac/chrome.ts'},
  {file: 'src/image/approve.ts', module: 'src/platform/mac/tart-exec.ts'},
  {file: 'src/image/base-image.ts', module: 'src/platform/mac/agent-retry.ts'},
  {file: 'src/image/base-image.ts', module: 'src/platform/mac/boot.ts'},
  {file: 'src/image/base-image.ts', module: 'src/platform/mac/chrome.ts'},
  {file: 'src/image/base-image.ts', module: 'src/platform/mac/tart-exec.ts'},
  {file: 'src/image/grant.ts', module: 'src/platform/mac/tart-exec.ts'},
  {file: 'src/image/guest-tools.ts', module: 'src/platform/mac/agent-retry.ts'},
  {file: 'src/image/guest-tools.ts', module: 'src/platform/mac/constants.ts'},
  {file: 'src/image/provision.ts', module: 'src/platform/mac/agent-retry.ts'},
  {file: 'src/image/provision.ts', module: 'src/platform/mac/tart-exec.ts'},
  {file: 'src/image/signin.ts', module: 'src/platform/mac/chrome.ts'},
  {file: 'src/image/signin.ts', module: 'src/platform/mac/constants.ts'},
  {file: 'src/image/warm.ts', module: 'src/platform/mac/agent-retry.ts'},
  {file: 'src/image/warm.ts', module: 'src/platform/mac/checkout.ts'},
  {file: 'src/image/warm.ts', module: 'src/platform/mac/tart-exec.ts'}
]

type Tree = {readSource: ReadSource; isDirectory: IsDirectory; imageFiles: readonly string[]}

const DISK: Tree = {readSource: readFromDisk, isDirectory: isDirectoryOnDisk, imageFiles: IMAGE_FILES}

const findingsFrom = (roots: readonly string[], tree: Tree) => roots.flatMap(file => findProblems(file, SHELL_RULES, tree.readSource, tree.isDirectory))

function boundaryProblems(tree: Tree): string[] {
  return [
    ...applyExceptions(findingsFrom(SHELL_FILES, tree), [COMPOSITION_ROOT], 'COMPOSITION_ROOT'),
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

  test('a shell file cannot reach the mac platform through an image file that holds a pinned exception', () => {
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
})
