import {join} from 'node:path'
import type {PlatformProfile} from './profile-core'
import {FONT_FILES} from '../video/overlays'

type Fonts = NonNullable<PlatformProfile['fonts']>

export const fontCopies = (worktree: string, fonts: Fonts): {from: string; name: string}[] =>
  (Object.keys(FONT_FILES) as (keyof Fonts)[]).map(role => ({from: join(worktree, fonts[role]), name: FONT_FILES[role]}))
