import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {dirname} from 'node:path'
import {IMAGE_STATE_FILE} from '../host-home'
import {MAC_BASE} from '../naming'
import {EMPTY_BASE_STATE, parseHostImageState, type BaseImageState, type HostImageState, type Marker} from './steps'

function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

export const readHostImageState = (file: string = IMAGE_STATE_FILE): HostImageState => parseHostImageState(readJson(file))

export const readBaseImageState = (base: string, file: string = IMAGE_STATE_FILE): BaseImageState => readHostImageState(file).bases[base] ?? EMPTY_BASE_STATE

// A v1 vm reads only a top-level {steps, google}. The file mirrors the pr-qa-base-mac entry there so v1 keeps
// working, but a v1 write still drops bases and every step v1 does not know, such as audio.
function withV1Mirror(state: HostImageState): HostImageState & Partial<BaseImageState> {
  const mac = state.bases[MAC_BASE]
  return mac === undefined ? state : {...state, ...mac}
}

export function updateBaseImageState(base: string, change: (entry: BaseImageState) => BaseImageState, file: string = IMAGE_STATE_FILE): void {
  const state = readHostImageState(file)
  const next: HostImageState = {bases: {...state.bases, [base]: change(state.bases[base] ?? EMPTY_BASE_STATE)}}
  mkdirSync(dirname(file), {recursive: true})
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(withV1Mirror(next), null, 2)}\n`)
  renameSync(temporary, file)
}

export const recordMarker = (base: string, step: string, marker: Marker, file: string = IMAGE_STATE_FILE): void =>
  updateBaseImageState(base, entry => ({...entry, steps: {...entry.steps, [step]: marker}}), file)
