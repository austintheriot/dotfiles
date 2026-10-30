import type {Contribution} from './contribution'
import {withoutCode} from './markdown'

export type ProcessTerm = {location: string; phrase: string}

// Each term names how a review was made. Words that product prose also uses
// (a UI panel, the OTel agent, a layout pass, a synthesized overview) stay out, so a refusal is worth acting on.
const TERMS = [
  'the panel(?= (?:found|flagged|agreed|raised|ran|checked|reviewed))',
  'review panels?',
  'experts?',
  'sub-?agents?',
  '(?:qa|review|testing|test) agents?',
  'reviewers?',
  'confirmers?',
  'hand-?backs?',
  'round[ -](?:one|two)',
  'severity\\s*:',
  'confidence\\s*:',
  '(?:the|a) test pass',
  '(?:review|coverage|qa) pass(?:es)?',
  'automated (?:qa|review)',
  'free[ -]play'
]

const PROCESS_TERM = new RegExp(`(?<![\\p{L}\\p{N}_/.-])(?:${TERMS.join('|')})(?![\\p{L}\\p{N}_-])`, 'giu')
const WEB_URL = /https?:\/\/[^\s)>\]]+/gu

export const processTermsInText = (text: string): string[] => [...withoutCode(text).replace(WEB_URL, ' ').matchAll(PROCESS_TERM)].map(match => match[0])

// The text GitHub shows. A raw review request can omit `line`, so the label does not need it.
export type PostedReview = {body: string; comments: readonly {path: string; line?: number | undefined; startLine?: number | undefined; body: string}[]}

const commentLocation = ({path, line, startLine}: PostedReview['comments'][number]) => {
  if (line === undefined) return `the inline comment on ${path}`
  return startLine === undefined || startLine === line ? `the inline comment on ${path} line ${line}` : `the inline comment on ${path} lines ${startLine}-${line}`
}

// The posted review must not describe how it was produced; the hand-back is never posted, so it is not checked.
export function processTermsIn(review: PostedReview): ProcessTerm[] {
  return [
    ...processTermsInText(review.body).map(phrase => ({location: 'the body', phrase})),
    ...review.comments.flatMap(comment => processTermsInText(comment.body).map(phrase => ({location: commentLocation(comment), phrase})))
  ]
}

type Field = {location: string; text: string}

function postedFields(contribution: Contribution): Field[] {
  switch (contribution.kind) {
    case 'code-review':
    case 'dev-qa':
      return [
        {location: 'body', text: contribution.body},
        ...(contribution.status === 'not-run' && contribution.reason !== undefined ? [{location: 'reason', text: contribution.reason}] : []),
        ...contribution.comments.map((comment, index) => ({location: `comments[${index}].body`, text: comment.body})),
        ...contribution.findings.map((finding, index) => ({location: `findings[${index}].title`, text: finding.title}))
      ]
    case 'code-trace':
      return contribution.verdicts.map((verdict, index) => ({location: `verdicts[${index}].body`, text: verdict.body}))
    case 'dev-qa-verify':
      return []
  }
}

// Checked at add, so the author of the contribution can reword it before any merge or upload.
export function processTermsInContribution(contribution: Contribution): ProcessTerm[] {
  return postedFields(contribution).flatMap(field => processTermsInText(field.text).map(phrase => ({location: field.location, phrase})))
}
