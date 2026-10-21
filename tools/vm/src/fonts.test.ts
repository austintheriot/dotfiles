import {describe, expect, test} from 'bun:test'
import {FONT_FILES} from '../video/overlays'
import {fontCopies} from './fonts'

describe('fontCopies', () => {
  test('maps each profile font to the file name the video editor reads', () => {
    const copies = fontCopies('/wt', '/fonts', {ui: 'f/Ui.woff2', uiBold: 'f/UiBold.woff2', mono: 'f/Mono.woff2'})
    expect(copies).toEqual([
      {from: '/wt/f/Ui.woff2', to: `/fonts/${FONT_FILES.ui}`},
      {from: '/wt/f/UiBold.woff2', to: `/fonts/${FONT_FILES.uiBold}`},
      {from: '/wt/f/Mono.woff2', to: `/fonts/${FONT_FILES.mono}`}
    ])
  })
})
