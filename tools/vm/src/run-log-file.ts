import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs'
import {dirname} from 'node:path'
import type {IRunLogStore} from './run-log'

export const FILE_RUN_LOG_STORE: IRunLogStore = {
  append(path, line) {
    mkdirSync(dirname(path), {recursive: true, mode: 0o700})
    appendFileSync(path, line, {mode: 0o600})
  },
  read(path) {
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }
}
