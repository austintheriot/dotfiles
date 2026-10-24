import {chromePolicy as policyValues} from '../../image/grants'

// One registry value: key is the full registry key, name the value name. A number is a REG_DWORD and a string a REG_SZ.
export type PolicyEntry = {key: string; name: string; value: string | number}

export const CHROME_POLICY_KEY = 'HKLM\\Software\\Policies\\Google\\Chrome'
export const WIN_CHROME_PORT = 9333
export const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
export const CHROME_PROFILE_DIR = 'C:\\ProgramData\\vm\\chrome-profile'
export const NODE_EXE = 'C:\\Program Files\\nodejs\\node.exe'
// Task 17 installs @playwright/mcp under this folder with npm, so the guest never runs npx or reaches the registry at run time.
export const PLAYWRIGHT_MCP_CLI = 'C:\\ProgramData\\vm\\playwright-mcp\\node_modules\\@playwright\\mcp\\cli.js'
export const BROWSER_OUTPUT_DIR = 'C:\\ProgramData\\vm\\browser-output'
export const BROWSER_LOG_PATH = 'C:\\ProgramData\\vm\\browser-mcp.log'
export const CDP_VERSION_URL = `http://127.0.0.1:${WIN_CHROME_PORT}/json/version`

// Chrome on Windows has no promotion or Privacy Sandbox prompt policy in the shared mac set, so Windows adds them here.
const WINDOWS_ONLY_POLICY = {PromotionsEnabled: false, PrivacySandboxPromptEnabled: false} as const

export const CHROME_ARGS: readonly string[] = [
  `--user-data-dir=${CHROME_PROFILE_DIR}`,
  `--remote-debugging-port=${WIN_CHROME_PORT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-crash-restore-bubble'
]

export const mcpServerArgv = (): string[] => [NODE_EXE, PLAYWRIGHT_MCP_CLI, '--cdp-endpoint', `http://127.0.0.1:${WIN_CHROME_PORT}`, '--output-dir', BROWSER_OUTPUT_DIR]

// Chrome reads a list policy on Windows from a subkey named after the policy, with one REG_SZ value per item named 1, 2, 3.
const listEntries = (policy: string, items: readonly string[]): PolicyEntry[] =>
  [...new Set(items)].map((item, index) => ({key: `${CHROME_POLICY_KEY}\\${policy}`, name: `${index + 1}`, value: item}))

function entriesOf(policy: string, value: boolean | number | string | readonly string[]): PolicyEntry[] {
  if (typeof value === 'boolean') return [{key: CHROME_POLICY_KEY, name: policy, value: value ? 1 : 0}]
  if (typeof value === 'number' || typeof value === 'string') return [{key: CHROME_POLICY_KEY, name: policy, value}]
  return listEntries(policy, value)
}

export const chromePolicy = (mediaOrigins: readonly string[]): PolicyEntry[] =>
  Object.entries({...policyValues(mediaOrigins), ...WINDOWS_ONLY_POLICY}).flatMap(([policy, value]) => entriesOf(policy, value))
