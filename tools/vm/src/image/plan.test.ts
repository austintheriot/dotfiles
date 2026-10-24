import {describe, expect, test} from 'bun:test'
import {planImageBuild, stepWarnings} from './plan'
import {MAC_STEPS, type StepPolicy} from './steps'
import {WIN_STEPS} from '../platform/win/steps'

const now = new Date('2026-10-14T12:00:00.000Z')
const marker = (inputs: Record<string, string> = {}, at = '2026-10-14T10:00:00.000Z') => ({at, inputs})
const daysBefore = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString()
const done = {provision: marker({bun: '1.3.14'}), grant: marker({agent: '/a', localNetwork: 'false'}), audio: marker({driver: 'BlackHole2ch.driver'}), approve: marker({chrome: '141'}), warm: marker({lock: 'aa'}), signin: marker()}
const current = {provision: {bun: '1.3.14'}, grant: {agent: '/a', localNetwork: 'false'}, audio: {driver: 'BlackHole2ch.driver'}, approve: {chrome: '141'}, warm: {lock: 'aa'}}
const options = {checkout: true, now}
const plan = (markers: Parameters<typeof planImageBuild>[1], inputs: Parameters<typeof planImageBuild>[2], planOptions = options) => planImageBuild(MAC_STEPS, markers, inputs, planOptions)

describe('planImageBuild over MAC_STEPS', () => {
  test('runs only signin on a current image', () => {
    expect(plan(done, current)).toEqual({run: ['signin'], skipped: []})
  })

  test('runs every step on a fresh image, skipping warm without a checkout', () => {
    expect(plan({}, {}, {checkout: false, now})).toEqual({run: ['provision', 'grant', 'audio', 'approve', 'signin'], skipped: [{step: 'warm', reason: 'no --checkout given'}]})
  })

  test('reruns grant when the agent path changed', () => {
    expect(plan(done, {...current, grant: {agent: '/b', localNetwork: 'false'}}).run).toEqual(['grant', 'signin'])
  })

  test('installs the loopback driver on a base built before the audio step', () => {
    const {audio, ...before} = done
    expect(audio).toBeDefined()
    expect(plan(before, current).run).toEqual(['audio', 'signin'])
  })

  test('reruns approve when Chrome changed', () => {
    expect(plan(done, {...current, approve: {chrome: '142'}}).run).toEqual(['approve', 'signin'])
  })

  test('runs every later step after provision', () => {
    expect(plan({...done, provision: marker({bun: '1.3.0'})}, current).run).toEqual(['provision', 'grant', 'audio', 'approve', 'warm', 'signin'])
  })

  test('skips a due warm without a checkout', () => {
    expect(plan({...done, warm: marker({lock: 'old'})}, current, {checkout: false, now})).toEqual({run: ['signin'], skipped: [{step: 'warm', reason: 'no --checkout given'}]})
  })

  test('reruns approve when its marker is 29 days old, because the screen-capture approval lapses after 30', () => {
    expect(plan({...done, approve: marker({chrome: '141'}, daysBefore(29))}, current).run).toEqual(['approve', 'signin'])
  })

  test('keeps approve when its marker is 27 days old', () => {
    expect(plan({...done, approve: marker({chrome: '141'}, daysBefore(27))}, current).run).toEqual(['signin'])
  })

  test('reruns approve when its marker date cannot be read', () => {
    expect(plan({...done, approve: marker({chrome: '141'}, 'garbage')}, current).run).toEqual(['approve', 'signin'])
  })

  test('reruns approve when its marker date lies in the future', () => {
    const future = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString()
    expect(plan({...done, approve: marker({chrome: '141'}, future)}, current).run).toEqual(['approve', 'signin'])
  })
})

describe('planImageBuild takes its rules from the table, not from step names', () => {
  const synthetic: StepPolicy[] = [
    {step: 'x', rerun: 'when-due', maxAgeDays: 1},
    {step: 'approve', rerun: 'when-due'}
  ]
  const old = daysBefore(40)

  test('a step named approve with no age rule never goes due by age', () => {
    expect(planImageBuild(synthetic, {x: marker({}, old), approve: marker({}, old)}, {}, options).run).toEqual(['x'])
  })

  test('invalidatesLater on provision makes every later step due', () => {
    const table: StepPolicy[] = [
      {step: 'provision', rerun: 'when-due', invalidatesLater: true},
      {step: 'one', rerun: 'when-due'},
      {step: 'two', rerun: 'when-due'}
    ]
    const markers = {provision: marker({version: 'old'}), one: marker(), two: marker()}
    expect(planImageBuild(table, markers, {provision: {version: 'new'}}, options).run).toEqual(['provision', 'one', 'two'])
  })

  test('a step without invalidatesLater leaves later current steps alone', () => {
    const table: StepPolicy[] = [
      {step: 'provision', rerun: 'when-due'},
      {step: 'one', rerun: 'when-due'}
    ]
    expect(planImageBuild(table, {provision: marker({version: 'old'}), one: marker()}, {provision: {version: 'new'}}, options).run).toEqual(['provision'])
  })

  test('a step that reruns always is due on a current image', () => {
    expect(planImageBuild([{step: 'y', rerun: 'always'}], {y: marker()}, {}, options).run).toEqual(['y'])
  })

  test('a step that needs a checkout is skipped without one, whatever its name', () => {
    expect(planImageBuild([{step: 'z', rerun: 'when-due', needsCheckout: true}], {}, {}, {checkout: false, now})).toEqual({run: [], skipped: [{step: 'z', reason: 'no --checkout given'}]})
  })
})

const approveWarnings = (approve: ReturnType<typeof marker> | undefined) => stepWarnings(MAC_STEPS, approve === undefined ? {} : {approve}, now)

describe('stepWarnings over MAC_STEPS', () => {
  test('is silent for an approval younger than the limit', () => {
    expect(approveWarnings(marker({}, daysBefore(27)))).toEqual([])
  })

  test('names the age of an old approval', () => {
    expect(approveWarnings(marker({}, daysBefore(40)))).toEqual([
      'WARNING: the screen-capture approval in pr-qa-base-mac is 40 days old; recordings can show a permission prompt. Run vm image approve mac.'
    ])
  })

  test('says missing when there is no marker', () => {
    expect(approveWarnings(undefined)).toEqual([
      'WARNING: the screen-capture approval in pr-qa-base-mac is missing; recordings can show a permission prompt. Run vm image approve mac.'
    ])
  })

  test('says unreadable when the marker date does not parse', () => {
    expect(approveWarnings(marker({}, 'not a date'))[0]).toContain('is unreadable;')
  })

  test('does not count a future approval date as current', () => {
    const future = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString()
    expect(approveWarnings(marker({}, future))[0]).toContain('screen-capture approval')
  })
})

describe('stepWarnings takes its text from the table', () => {
  test('a row without a warning stays silent even when its marker is missing', () => {
    expect(stepWarnings([{step: 'x', rerun: 'when-due', maxAgeDays: 1}], {}, now)).toEqual([])
  })

  test('a row with a warning puts the marker state into its text', () => {
    expect(stepWarnings([{step: 'x', rerun: 'when-due', maxAgeDays: 1, warning: 'x is {state}'}], {x: marker({}, daysBefore(3))}, now)).toEqual(['x is 3 days old'])
  })
})

describe('planImageBuild over WIN_STEPS', () => {
  const winDone = {
    provision: marker({pwsh: '7.6.6'}),
    isolate: marker(),
    display: marker(),
    logon: marker(),
    prompts: marker(),
    audio: marker({driver: 'none'}),
    warm: marker({lock: 'aa'}),
    signin: marker()
  }
  const winCurrent = {provision: {pwsh: '7.6.6'}, audio: {driver: 'none'}, warm: {lock: 'aa'}}
  const winPlan = (markers: Parameters<typeof planImageBuild>[1], inputs: Parameters<typeof planImageBuild>[2], planOptions = options) =>
    planImageBuild(WIN_STEPS, markers, inputs, planOptions)

  test('a fresh base runs every step in the spec order', () => {
    expect(winPlan({}, {})).toEqual({run: ['provision', 'isolate', 'display', 'logon', 'prompts', 'audio', 'signin', 'warm'], skipped: []})
  })

  test('a changed provision input makes every later step due', () => {
    expect(winPlan({...winDone, provision: marker({pwsh: '7.5.12'})}, winCurrent).run).toEqual(['provision', 'isolate', 'display', 'logon', 'prompts', 'audio', 'signin', 'warm'])
  })

  test('signin is due on a current base', () => {
    expect(winPlan(winDone, winCurrent)).toEqual({run: ['signin'], skipped: []})
  })

  test('warm is skipped with a named reason without a checkout', () => {
    expect(winPlan({}, {}, {checkout: false, now})).toEqual({
      run: ['provision', 'isolate', 'display', 'logon', 'prompts', 'audio', 'signin'],
      skipped: [{step: 'warm', reason: 'no --checkout given'}]
    })
  })

  test('takes no rule from the mac table: Windows has no approve step and no age rule', () => {
    expect(WIN_STEPS.map(policy => policy.step)).not.toContain('approve')
    expect(WIN_STEPS.filter(policy => policy.maxAgeDays !== undefined)).toEqual([])
  })
})
