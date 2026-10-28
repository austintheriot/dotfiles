import {EXIT} from './config'
import {VmError} from './errors'
import {run} from './proc'

// Secrets are read from an interactive zsh because they live in ~/.zshrc. They reach the guest
// only on stdin, for one install.
export function readSecrets(names: readonly string[]): string[] {
  return names.map(name => {
    const result = run(['zsh', '-ic', `print -r -- "\${${name}:-}"`])
    const value = result.stdout.trim().split('\n').at(-1) ?? ''
    if (value === '') throw new VmError(`${name} is not set in an interactive zsh`, EXIT.unavailable)
    return value
  })
}
