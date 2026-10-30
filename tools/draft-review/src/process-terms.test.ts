import {describe, expect, test} from 'bun:test'
import type {ReviewPayload} from './payload'
import {processTermsIn, processTermsInContribution} from './process-terms'
import {review, trace, verify} from './testing/fixtures'

const withText = (body: string, commentBody = 'Fine.'): ReviewPayload => ({
  body,
  comments: [{path: 'src/a.ts', line: 7, side: 'RIGHT', startLine: 5, body: commentBody, source: 'code-review'}],
  uploads: [],
  handback: ['The panel found it, and the expert QA agent ran a review pass.']
})

const phrases = (body: string) => processTermsIn(withText(body)).map(hit => hit.phrase)

describe('processTermsIn', () => {
  test('finds the opening clause that leaked into a posted review', () => {
    expect(processTermsIn(withText('One coverage gap, inline. The panel found no defect in the stencil fill that has a concrete trigger.'))).toEqual([
      {location: 'the body', phrase: 'The panel'}
    ])
  })

  test('names the inline comment that holds a term', () => {
    expect(processTermsIn(withText('Clean.', 'The reviewers agreed this is a gap.'))).toEqual([
      {location: 'the inline comment on src/a.ts lines 5-7', phrase: 'reviewers'}
    ])
  })

  test.each([
    ['The panel flagged one gap.', 'The panel'],
    ['The review panel agreed.', 'review panel'],
    ['An expert panel looked.', 'expert'],
    ['The expert review found one gap.', 'expert'],
    ['A subagent traced the call.', 'subagent'],
    ['The QA agent signed in.', 'QA agent'],
    ['An independent confirmer did not check these verdicts.', 'confirmer'],
    ['See the hand-back.', 'hand-back'],
    ['In round two, Dev QA reproduced it.', 'round two'],
    ['Severity: major.', 'Severity:'],
    ['Confidence: high.', 'Confidence:'],
    ['The test pass ran 8 mutants.', 'The test pass'],
    ['A second review pass found nothing.', 'review pass'],
    ['Test coverage pass.', 'coverage pass'],
    ['Automated QA run.', 'Automated QA'],
    ['Free play: undo and redo after a reload, and nothing looked wrong.', 'Free play'],
    ['During free-play I found a crash.', 'free-play']
  ])('flags %p', (body, phrase) => {
    expect(phrases(body)).toEqual([phrase])
  })

  test.each([
    'Step 4: PASS. Result: incomplete (7/8 pass, 1/8 incomplete).',
    'The tests pass with the line deleted, so nothing covers it.',
    'This test passes with the fix reverted.',
    'The first pass of layout and a second pass over the ops both run.',
    'The panel closes after save, and the Settings panel stays open.',
    'Read the `op` store from a script instead of the DevTools panel.',
    'The request sends the browser user agent and the User-Agent header.',
    'The OTel agent and the Intune agent both report it.',
    'The orchestrator retries the sync, and the synthesized overview keeps its order.',
    'The skill picker and the camera lens setting are unrelated.',
    'We cross-check the server value against the cache.',
    'The OCR confidence score is below 0.5.',
    'Logs at severity WARN reach Honeycomb.',
    'The free plan shows the upgrade banner, and playback stops.',
    'Signed in as a non-employee account, the page returns 404.',
    'See https://github.com/o/r/blob/main/.claude/agents/qa-tester.md and https://example.com/the-panel-found.'
  ])('allows %p', body => {
    expect(phrases(body)).toEqual([])
  })

  test('skips code spans and fenced blocks, where review text quotes the code under review', () => {
    expect(phrases('The `ExpertPanel` component.\n```ts\nconst reviewers = qaAgent()\n```\nDone.')).toEqual([])
  })

  test('never checks the hand-back, which is not posted', () => {
    expect(processTermsIn(withText('Clean.'))).toEqual([])
  })

  test('reports every hit in order', () => {
    expect(phrases('The panel found it, and the expert QA agent agreed.')).toEqual(['The panel', 'expert', 'QA agent'])
  })

  test('labels a raw review comment that has no line', () => {
    expect(processTermsIn({body: 'Clean.', comments: [{path: 'src/a.ts', body: 'The panel agreed.'}]})).toEqual([{location: 'the inline comment on src/a.ts', phrase: 'The panel'}])
  })
})

describe('processTermsInContribution', () => {
  test('checks the body, the not-run reason, and each inline comment', () => {
    const contribution = review({
      body: 'The panel found one gap.',
      status: 'not-run',
      reason: 'The QA agent could not sign in.',
      comments: [{path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'The expert agreed.', finding: 'R1'}],
      findings: []
    })
    expect(processTermsInContribution(contribution)).toEqual([
      {location: 'body', phrase: 'The panel'},
      {location: 'reason', phrase: 'QA agent'},
      {location: 'comments[0].body', phrase: 'expert'}
    ])
  })

  test('skips the reason when the status is not not-run, because only a not-run reason is posted', () => {
    expect(processTermsInContribution(review({reason: 'The QA agent ran.'}))).toEqual([])
  })

  test('checks finding titles, which a round-two note posts, and skips finding bodies, which are never posted', () => {
    const finding = {id: 'R1', kind: 'code' as const, title: 'Expert concern', body: 'Severity: high. The review panel agreed.'}
    expect(processTermsInContribution(review({findings: [finding]}))).toEqual([{location: 'findings[0].title', phrase: 'Expert'}])
  })

  test('checks code-trace verdict bodies, which become inline comments', () => {
    expect(processTermsInContribution(trace([{id: 'Q1', result: 'root-cause', body: 'The review panel routed this.'}]))).toEqual([
      {location: 'verdicts[0].body', phrase: 'review panel'}
    ])
  })

  test('never checks the hand-back or Dev QA verify notes, which are not posted', () => {
    const contribution = verify([{id: 'R1', result: 'reproduced', evidence: [], note: 'The QA agent reproduced it.'}], {handback: ['The panel found it.']})
    expect(processTermsInContribution(contribution)).toEqual([])
  })

  test('passes a clean contribution', () => {
    expect(processTermsInContribution(review())).toEqual([])
  })
})
