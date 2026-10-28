import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {HOME} from '../../host-home'
import {run, type Runner} from '../../proc'

export interface IBundleStore {
  // Refuses a target that exists, so a copy never lands inside another bundle.
  copyOnWrite(from: string, to: string): void
  // Refuses a target that exists, including an empty directory.
  renameNew(from: string, to: string): void
  // Removes the path and everything under it. A missing path is not an error.
  remove(path: string): void
  partials(dir: string): string[]
  // The copies an image step made of bundle, named <bundle>.backup-<pid>. A missing directory lists nothing.
  backups(bundle: string): string[]
  readConfig(bundle: string): string
  writeConfig(bundle: string, configXml: string): void
}

const PARTIAL_PATTERN = /\.pvm\.partial-\d+$/
const CONFIG_FILE = 'config.pvs'
// Not measured: cp -c clones the files on APFS, so the copy time grows with the file count, not the disk size.
export const BUNDLE_COPY_TIMEOUT_MS = 120_000

export const backupBundlePath = (bundle: string, pid: number) => `${bundle}.backup-${pid}`
const isBackupOf = (bundle: string, path: string): boolean => {
  const prefix = basename(backupBundlePath(bundle, 0)).slice(0, -1)
  const name = basename(path)
  return dirname(path) === dirname(bundle) && name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))
}

export const partialBundlePath = (cloneDir: string, vm: string, pid: number) => join(cloneDir, `${vm}.pvm.partial-${pid}`)

const exists = (path: string) => new VmError(`${path} exists already`, EXIT.inUse)
const ioFailure = (action: string, path: string, error: unknown) => new VmError(`could not ${action} ${path}: ${errorText(error)}`, EXIT.ioErr, {cause: error})

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined

function copyWithClonefile(runner: Runner, from: string, to: string) {
  if (existsSync(to)) throw exists(to)
  const result = runner(['cp', '-c', '-R', from, to], {timeoutMs: BUNDLE_COPY_TIMEOUT_MS})
  if (result.timedOut === true) throw new VmError(`cp -c -R ${from} ran longer than its ${BUNDLE_COPY_TIMEOUT_MS / 1000} s bound, so vm killed it`, EXIT.ioErr)
  if (result.code !== 0) throw new VmError(`cp -c -R ${from} ${to} failed: ${result.stderr.trim() || `exit ${result.code}`}`, EXIT.ioErr)
}

// fs.renameSync replaces an empty target directory. The exclusive mkdir claims the name first, and the rename
// then replaces only the empty directory that this call made.
function renameExclusive(from: string, to: string) {
  try {
    mkdirSync(to)
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw exists(to)
    throw ioFailure('create', to, error)
  }
  try {
    renameSync(from, to)
  } catch (error) {
    const failure = ioFailure(`rename ${from} to`, to, error)
    try {
      rmdirSync(to)
    } catch (cleanupError) {
      throw new VmError(`${failure.message}, and could not remove the empty ${to}: ${errorText(cleanupError)}`, EXIT.ioErr, {cause: error})
    }
    throw failure
  }
}

function removeTree(path: string) {
  try {
    rmSync(path, {recursive: true, force: true})
  } catch (error) {
    throw ioFailure('remove', path, error)
  }
}

function listPartials(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter(name => PARTIAL_PATTERN.test(name))
      .map(name => join(dir, name))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw ioFailure('list', dir, error)
  }
}

function listBackups(bundle: string): string[] {
  try {
    return readdirSync(dirname(bundle))
      .map(name => join(dirname(bundle), name))
      .filter(path => isBackupOf(bundle, path))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw ioFailure('list', dirname(bundle), error)
  }
}

function readConfigFile(bundle: string): string {
  const path = join(bundle, CONFIG_FILE)
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw ioFailure('read', path, error)
  }
}

function writeConfigFile(bundle: string, configXml: string) {
  const path = join(bundle, CONFIG_FILE)
  try {
    writeFileSync(path, configXml)
  } catch (error) {
    throw ioFailure('write', path, error)
  }
}

export function createFileBundleStore(runner: Runner = run): IBundleStore {
  return {
    copyOnWrite: (from, to) => copyWithClonefile(runner, from, to),
    renameNew: renameExclusive,
    remove: removeTree,
    partials: listPartials,
    backups: listBackups,
    readConfig: readConfigFile,
    writeConfig: writeConfigFile
  }
}

export const fileBundleStore: IBundleStore = createFileBundleStore()
// The hypervisor copies clones here, and the partial sweep in vm up reads the same folder.
export const WIN_CLONE_DIR = join(HOME, 'Parallels')

type Files = Record<string, string>
export type MemoryBundleStore = IBundleStore & {
  seed(path: string, files: Readonly<Files>): void
  directories(): string[]
  files(path: string): Readonly<Files> | undefined
}

export function memoryBundleStore(): MemoryBundleStore {
  const tree = new Map<string, Files>()
  const isUnder = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
  const filesOf = (path: string): Files => {
    const files = tree.get(path)
    if (files === undefined) throw new VmError(`could not read ${join(path, CONFIG_FILE)}: no such bundle`, EXIT.ioErr)
    return files
  }
  const configOf = (bundle: string): string => {
    const config = filesOf(bundle)[CONFIG_FILE]
    if (config === undefined) throw new VmError(`could not read ${join(bundle, CONFIG_FILE)}: no such file`, EXIT.ioErr)
    return config
  }

  return {
    copyOnWrite: (from, to) => {
      const files = filesOf(from)
      if (tree.has(to)) throw exists(to)
      tree.set(to, {...files})
    },
    renameNew: (from, to) => {
      const files = filesOf(from)
      if (tree.has(to)) throw exists(to)
      tree.delete(from)
      tree.set(to, files)
    },
    remove: path => [...tree.keys()].filter(entry => isUnder(entry, path)).forEach(entry => tree.delete(entry)),
    partials: dir => [...tree.keys()].filter(path => dirname(path) === dir && PARTIAL_PATTERN.test(basename(path))),
    backups: bundle => [...tree.keys()].filter(path => isBackupOf(bundle, path)),
    readConfig: configOf,
    writeConfig: (bundle, configXml) => void tree.set(bundle, {...filesOf(bundle), [CONFIG_FILE]: configXml}),
    seed: (path, files) => void tree.set(path, {...files}),
    directories: () => [...tree.keys()],
    files: path => {
      const files = tree.get(path)
      return files === undefined ? undefined : {...files}
    }
  }
}
