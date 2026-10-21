import {run, type RunOptions} from '../../proc'

export const tartExec = (vm: string, script: string, options: RunOptions = {}) =>
  run(['tart', 'exec', ...(options.stdin === undefined ? [] : ['-i']), vm, 'zsh', '-lc', script], options)
