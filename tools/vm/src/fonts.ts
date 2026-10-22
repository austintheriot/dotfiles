import {join} from 'node:path'
import type {PlatformProfile} from './profile-core'
import {FONT_FILES} from '../video/overlays'

type Fonts = NonNullable<PlatformProfile['fonts']>

export const fontCopies = (worktree: string, fontsDir: string, fonts: Fonts): {from: string; to: string}[] =>
  (Object.keys(FONT_FILES) as (keyof Fonts)[]).map(role => ({from: join(worktree, fonts[role]), to: join(fontsDir, FONT_FILES[role])}))
