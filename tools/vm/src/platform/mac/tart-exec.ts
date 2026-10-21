import type {RunOptions} from '../../proc'
import {tartRun} from './agent-retry'

export const tartExec = (vm: string, script: string, options: RunOptions = {}) =>
  tartRun(['tart', 'exec', ...(options.stdin === undefined ? [] : ['-i']), vm, 'zsh', '-lc', script], options)
