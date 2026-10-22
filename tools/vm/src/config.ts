import {join} from 'node:path'

export const PULL_DIR = '/tmp/pr-review-qa'
export const leaseDirFor = (home: string): string => join(home, '.cache/pr-review/vm-leases')
// vm's own root. vm pull never writes in it, because vm runs this code outside the agent sandbox.
export const VM_ROOT = join(import.meta.dir, '..')
export const VIDEO_DIR = join(import.meta.dir, '..', 'video')

export const sessionFileFor = (home: string): string => join(home, '.config/vm/google-session.enc')
export const SESSION_KEY_SERVICE = 'vm-qa-google-session-key'
export const imageStateFileFor = (home: string): string => join(home, '.cache/pr-review/vm-image-state.json')
export const GUEST_TOOL_FILES = ['cdp-session.ts']
export const ELECTRON_PORT = 9224

// BSD exit codes from sysexits.h, which schedulers and the docs rely on.
export const EXIT = {usage: 64, dataErr: 65, noInput: 66, unavailable: 69, software: 70, inUse: 73, ioErr: 74, tempFail: 75, config: 78} as const

export const fontsDir = (vm: string, root: string = PULL_DIR) => join(root, vm, 'fonts')
export const videoDir = (vm: string, root: string = PULL_DIR) => join(root, `${vm}-video`)
