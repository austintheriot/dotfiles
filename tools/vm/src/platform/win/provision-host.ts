import {createHash} from 'node:crypto'
import {closeSync, copyFileSync, openSync, rmSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import type {BuiltWinTool, WinToolName} from './guest-tools'
import type {ProvisionHost} from './provision'
import type {IGuestToolCache} from './tool-cache'

// Not measured: the largest pinned download. The bound only ends a transfer that stalls.
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000

export async function downloadTo(url: string, path: string): Promise<string> {
  const response = await fetch(url, {signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)}).catch((error: unknown) => {
    throw new VmError(`could not download ${url}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  })
  if (!response.ok || response.body === null) throw new VmError(`could not download ${url}: the server answered ${response.status} ${response.statusText}`, EXIT.unavailable)
  const hash = createHash('sha256')
  const fd = openSync(path, 'w')
  try {
    for await (const chunk of response.body) {
      hash.update(chunk)
      writeSync(fd, chunk)
    }
  } catch (error) {
    closeSync(fd)
    rmSync(path, {force: true})
    throw new VmError(`the download of ${url} into ${path} failed: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
  closeSync(fd)
  return hash.digest('hex')
}

export function createProvisionHost(tools: IGuestToolCache, download: (url: string, path: string) => Promise<string>): ProvisionHost {
  return {
    buildTools: async outDir => {
      const built = tools.ensure().tools
      const copy = (name: WinToolName): BuiltWinTool => {
        const path = join(outDir, `${name}.exe`)
        copyFileSync(built[name].path, path)
        return {path, sha256: built[name].sha256}
      }
      return {'vm-launcher': copy('vm-launcher'), 'vm-relay': copy('vm-relay'), 'vm-session': copy('vm-session'), 'vm-recorder': copy('vm-recorder')}
    },
    toolsStamp: () => tools.ensure().stamp,
    download
  }
}
