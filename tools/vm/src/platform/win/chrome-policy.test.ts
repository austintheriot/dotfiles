import {expect, test} from 'bun:test'
import {CHROME_ARGS, CHROME_POLICY_KEY, chromePolicy, mcpServerArgv, WIN_CHROME_PORT} from './chrome-policy'

const ORIGINS = ['https://meet.example.org', '[*.]example.com']

const valueOf = (entries: ReturnType<typeof chromePolicy>, key: string, name: string) => entries.find(entry => entry.key === key && entry.name === name)?.value

test('chromePolicy lists each media origin once and turns prompts off', () => {
  const entries = chromePolicy([...ORIGINS, ORIGINS[0] ?? ''])

  for (const list of ['AudioCaptureAllowedUrls', 'VideoCaptureAllowedUrls']) {
    const listed = entries.filter(entry => entry.key === `${CHROME_POLICY_KEY}\\${list}`)
    expect(listed).toEqual([
      {key: `${CHROME_POLICY_KEY}\\${list}`, name: '1', value: 'https://meet.example.org'},
      {key: `${CHROME_POLICY_KEY}\\${list}`, name: '2', value: '[*.]example.com'}
    ])
  }
  expect(valueOf(entries, CHROME_POLICY_KEY, 'DefaultBrowserSettingEnabled')).toBe(0)
  expect(valueOf(entries, CHROME_POLICY_KEY, 'PromotionsEnabled')).toBe(0)
  expect(valueOf(entries, CHROME_POLICY_KEY, 'PrivacySandboxPromptEnabled')).toBe(0)
  expect(valueOf(entries, CHROME_POLICY_KEY, 'AudioCaptureAllowed')).toBe(1)
  expect(valueOf(entries, CHROME_POLICY_KEY, 'RestoreOnStartup')).toBe(4)
  expect(valueOf(entries, `${CHROME_POLICY_KEY}\\RestoreOnStartupURLs`, '1')).toBe('about:blank')
})

test('chromePolicy with no media origins writes empty allow lists and still turns prompts off', () => {
  const entries = chromePolicy([])

  expect(entries.filter(entry => entry.key.endsWith('CaptureAllowedUrls'))).toEqual([])
  expect(valueOf(entries, CHROME_POLICY_KEY, 'DefaultBrowserSettingEnabled')).toBe(0)
})

test('every policy entry names a key under the Chrome policy key and a non-empty value name', () => {
  for (const entry of chromePolicy(ORIGINS)) {
    expect(entry.key === CHROME_POLICY_KEY || entry.key.startsWith(`${CHROME_POLICY_KEY}\\`)).toBe(true)
    expect(entry.name).not.toBe('')
  }
})

test('Chrome starts with the vm profile, the fixed CDP port, and no first-run or default-browser prompt', () => {
  expect(CHROME_ARGS).toContain(`--remote-debugging-port=${WIN_CHROME_PORT}`)
  expect(CHROME_ARGS).toContain('--user-data-dir=C:\\ProgramData\\vm\\chrome-profile')
  expect(CHROME_ARGS).toContain('--no-first-run')
  expect(CHROME_ARGS).toContain('--no-default-browser-check')
})

test('the Playwright MCP server attaches to the fixed CDP port', () => {
  const argv = mcpServerArgv()

  expect(argv.slice(argv.indexOf('--cdp-endpoint'), argv.indexOf('--cdp-endpoint') + 2)).toEqual(['--cdp-endpoint', `http://127.0.0.1:${WIN_CHROME_PORT}`])
})
