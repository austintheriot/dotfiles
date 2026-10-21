import {join} from 'node:path'

export const CHROME_PORT = 9333
export const VM_SCREEN = {width: 1680, height: 1050} as const
export const GUEST_DIR = join(import.meta.dir, '..', '..', '..', 'guest')

// The base image's admin account. The recorder and the input proxy run there.
export const VM_BUN = '/Users/admin/.bun/bin/bun'
export const VM_VIDEO_TOOLS = '/Users/admin/qa-video'
export const VM_TOOL_FILES = [
  'core.ts',
  'timeline.ts',
  'proxy.ts',
  'cli.ts',
  'recording-state.ts',
  'cdp-timeline.ts',
  'cdp-log.ts',
  'cdp-shim.mjs',
  'os-input.ts',
  'os-shell.ts'
]
export const VM_GUEST_TOOLS = '/Users/admin/qa-guest'
