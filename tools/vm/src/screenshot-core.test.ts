import {describe, expect, test} from 'bun:test'
import {VmError} from './errors'
import {screenshotPlan} from './screenshot-core'

describe('screenshotPlan', () => {
  test('win grabs one desktop frame with the base ffmpeg into the browser output folder', () => {
    const plan = screenshotPlan('win', 'step-6')
    expect(plan.guestPath).toBe('C:\\ProgramData\\vm\\browser-output\\step-6.png')
    expect(plan.commandLine).toContain("& 'C:\\ProgramData\\vm\\ffmpeg.exe'")
    expect(plan.commandLine).toContain('-f gdigrab')
    expect(plan.commandLine).toContain('-i desktop')
    expect(plan.commandLine).toContain('-frames:v 1')
    expect(plan.commandLine.endsWith("'C:\\ProgramData\\vm\\browser-output\\step-6.png'")).toBe(true)
    expect(plan.fileName).toBe('step-6.png')
  })

  test('mac captures the screen silently with screencapture', () => {
    const plan = screenshotPlan('mac', 'home')
    expect(plan).toEqual({commandLine: "screencapture -x -t png '/tmp/vm-screenshot-home.png'", guestPath: '/tmp/vm-screenshot-home.png', fileName: 'home.png'})
  })

  test('a name with a path, a dot, or a quote is refused', () => {
    for (const name of ['../x', 'a/b', 'x.png', "it's", '', '-x']) {
      expect(() => screenshotPlan('win', name)).toThrow(VmError)
    }
  })
})
