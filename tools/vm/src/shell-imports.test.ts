import {describe, expect, test} from 'bun:test'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {applyExceptions, findProblems, isDirectoryOnDisk, readFromDisk, type GraphRules, type ModuleException} from './import-graph'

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

describe('shell files reach the mac platform only through IPlatform', () => {
  test('no shell or image file reaches src/platform/mac/ beyond the composition root and the pinned image exceptions', () => {
    const findings = [...SHELL_FILES, ...IMAGE_FILES].flatMap(file => findProblems(file, SHELL_RULES, readFromDisk, isDirectoryOnDisk))
    const rootUse = findings.filter(finding => finding.moduleUse?.file === COMPOSITION_ROOT.file && finding.moduleUse.module === COMPOSITION_ROOT.module)
    expect(rootUse).toHaveLength(1)
    expect(applyExceptions(findings, [COMPOSITION_ROOT, ...IMAGE_EXCEPTIONS], 'IMAGE_EXCEPTIONS')).toEqual([])
  })

  test('every image exception names a file under src/image/', () => {
    expect(IMAGE_EXCEPTIONS.filter(exception => !exception.file.startsWith('src/image/'))).toEqual([])
  })

  test('every shell file exists and is read by the walker', () => {
    expect(SHELL_FILES.filter(file => readFromDisk(file) === undefined)).toEqual([])
  })
})
