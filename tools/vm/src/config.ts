import {homedir} from 'node:os'
import {join} from 'node:path'

export const BASE_IMAGE = 'pr-qa-base'
export const PULL_DIR = '/tmp/pr-review-qa'
export const LEASE_DIR = join(homedir(), '.cache/pr-review/vm-leases')
export const VIDEO_DIR = join(import.meta.dir, '..', 'video')

export const SESSION_FILE = join(homedir(), '.config/vm/google-session.enc')
export const SESSION_KEY_SERVICE = 'vm-qa-google-session-key'
export const IMAGE_STATE_FILE = join(homedir(), '.cache/pr-review/vm-image-state.json')
export const GUEST_TOOL_FILES = ['cdp-session.ts']
export const ELECTRON_PORT = 9224

export const vmName = (pr: number) => `pr-qa-${pr}`

// BSD exit codes from sysexits.h, which schedulers and the docs rely on.
export const EXIT = {usage: 64, noInput: 66, unavailable: 69, inUse: 73, ioErr: 74, tempFail: 75, config: 78} as const

export const fontsDir = (vm: string, root: string = PULL_DIR) => join(root, vm, 'fonts')
export const videoDir = (vm: string) => join(PULL_DIR, `${vm}-video`)
