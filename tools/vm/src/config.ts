import {join} from 'node:path'

export const PULL_DIR = '/tmp/pr-review-qa'
export const leaseDirFor = (home: string): string => join(home, '.cache/pr-review/vm-leases')
export const VIDEO_DIR = join(import.meta.dir, '..', 'video')

export const sessionFileFor = (home: string): string => join(home, '.config/vm/google-session.enc')
export const SESSION_KEY_SERVICE = 'vm-qa-google-session-key'
// The sandbox config runs vm exec, vm pull, and vm record outside the agent sandbox. Those commands write host files only
// here. No sandbox allowWrite entry covers this path or a parent of it, so the agent cannot create, rename, or link anything in it.
export const dropRootFor = (home: string): string => join(home, 'Library/Caches/vm/drop')
// vm down never deletes this, so the record of a VM's commands outlives the VM.
export const runLogRootFor = (home: string): string => join(home, 'Library/Logs/vm')
export const imageStateFileFor = (home: string): string => join(home, '.cache/pr-review/vm-image-state.json')
export const GUEST_TOOL_FILES = ['cdp-session.ts']
export const ELECTRON_PORT = 9224

// BSD exit codes from sysexits.h, which schedulers and the docs rely on.
export const EXIT = {usage: 64, dataErr: 65, noInput: 66, unavailable: 69, software: 70, inUse: 73, ioErr: 74, tempFail: 75, config: 78} as const

export const GUEST_CODE_OUT_OF_RANGE = 125

export const fontsDir = (vm: string, root: string = PULL_DIR) => join(root, vm, 'fonts')
export const videoDir = (vm: string, dropRoot: string) => join(dropRoot, `${vm}-video`)
