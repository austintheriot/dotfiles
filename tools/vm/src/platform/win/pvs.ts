import {EXIT} from '../../config'
import {VmError} from '../../errors'

const XML_ESCAPES: Readonly<Record<string, string>> = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'}
const XML_UNESCAPES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(XML_ESCAPES).map(([character, entity]) => [entity, character]))

const escapeXml = (text: string) => text.replace(/[&<>"']/g, character => XML_ESCAPES[character] ?? character)
const unescapeXml = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, entity => XML_UNESCAPES[entity] ?? entity)

const elementPattern = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g')

function onlyMatch(configXml: string, tag: string): RegExpExecArray {
  const matches = [...configXml.matchAll(elementPattern(tag))]
  const [match] = matches
  if (match === undefined || matches.length !== 1) throw new VmError(`config.pvs has ${matches.length} <${tag}> elements, expected 1`, EXIT.dataErr)
  return match
}

export const pvsElement = (configXml: string, tag: string): string => unescapeXml(onlyMatch(configXml, tag)[1] ?? '')

function withElement(configXml: string, tag: string, value: string): string {
  const match = onlyMatch(configXml, tag)
  const replacement = `<${tag}>${escapeXml(value)}</${tag}>`
  return configXml.slice(0, match.index) + replacement + configXml.slice(match.index + match[0].length)
}

const sourceDescription = (base: string) => `vm-source=${base}`

// prlctl resume takes no view and opens the view the copy was saved with (window after the signin step), so a clone
// starts headless. 5 is the WindowMode that prlctl list -i reads as "Startup view: headless" (20b, 2026-10-27).
const HEADLESS_WINDOW_MODE = '5'

// prlctl set refuses a suspended VM, so the clone identity and view go into the copy's config.pvs before register.
export const withCloneIdentity = (configXml: string, name: string, source: string): string =>
  withElement(withElement(withElement(configXml, 'VmName', name), 'VmDescription', sourceDescription(source)), 'WindowMode', HEADLESS_WINDOW_MODE)
