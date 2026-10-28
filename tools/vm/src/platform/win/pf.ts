import {EXIT} from '../../config'
import {VmError} from '../../errors'

export type PfRule = {action: 'pass' | 'block'; to: string; port?: number; proto?: 'udp' | 'tcp'}
export type SharedNetwork = {adapterAddress: string; gateway: string}
export type HostInterface = {name: string; addresses: string[]}
export type SharedNetworkFacts = {bridge: string; gateway: string; hostAddresses: string[]}

export const ANCHOR_NAME = 'com.vm.win'
// macOS /etc/pf.conf evaluates only the anchors under com.apple/*. An anchor outside it never runs, and reloading the main
// ruleset to add one drops the anchors that system services insert, such as the shared network's NAT.
export const ANCHOR_PATH = `com.apple/${ANCHOR_NAME}`
export const ANCHOR_FILE = `/etc/pf.anchors/${ANCHOR_NAME}`

// 100.64.0.0/10 is CGNAT, where tailnet peers live: the host routes to them, so the guest must not reach them through it.
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16', 'fc00::/7', 'fe80::/10']
const DNS_PORT = 53
const DHCP_PORT = 67

const INTERFACE_NAME = /^[a-z]+[0-9]+$/
const ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]*:[0-9a-fA-F:.]*)(?:\/\d{1,3})?$/

const badInput = (message: string) => new VmError(message, EXIT.config)
const unavailable = (message: string) => new VmError(message, EXIT.unavailable)

export function pfRules(input: {hostAddresses: readonly string[]; gateway: string}): PfRule[] {
  const toGateway = (port: number): PfRule => ({action: 'pass', to: input.gateway, port, proto: 'udp'})
  const block = (to: string): PfRule => ({action: 'block', to})
  return [toGateway(DNS_PORT), toGateway(DHCP_PORT), ...[...new Set(input.hostAddresses)].map(block), ...PRIVATE_RANGES.map(block)]
}

const family = (address: string) => (address.includes(':') ? 'inet6' : 'inet')

function checkedAddress(address: string): string {
  if (!ADDRESS.test(address)) throw badInput(`pf rule address "${address}" is not an IP address or prefix`)
  return address
}

function renderRule(bridge: string, rule: PfRule): string {
  const to = checkedAddress(rule.to)
  const proto = rule.proto === undefined ? '' : ` proto ${rule.proto}`
  const port = rule.port === undefined ? '' : ` port = ${rule.port}`
  const head = rule.action === 'pass' ? 'pass' : 'block drop'
  const tail = rule.action === 'pass' ? ' keep state' : ''
  return `${head} in quick on ${bridge} ${family(to)}${proto} from any to ${to}${port}${tail}`
}

// The rules use the form `pfctl -sr` prints, so anchorMatches can compare the loaded anchor with the rendered text.
export function renderPfAnchor(bridge: string, rules: readonly PfRule[]): string {
  if (!INTERFACE_NAME.test(bridge)) throw badInput(`pf bridge "${bridge}" is not an interface name`)
  return rules.map(rule => `${renderRule(bridge, rule)}\n`).join('')
}

const ruleLines = (text: string): string[] =>
  text
    .split('\n')
    .map(line => line.trim().replace(/\s+/g, ' '))
    .filter(line => line !== '')

export function anchorMatches(loaded: string, expected: string): boolean {
  const have = ruleLines(loaded)
  const want = ruleLines(expected)
  return want.length > 0 && have.length === want.length && have.every((line, index) => line === want[index])
}

const sectionField = (text: string, section: string, field: string): string | undefined => {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.trim() === `${section}:`)
  if (start < 0) return undefined
  const body = lines.slice(start + 1)
  const end = body.findIndex(line => !/^\s/.test(line))
  const value = (end < 0 ? body : body.slice(0, end)).map(line => line.trim()).find(line => line.startsWith(`${field}:`))
  return value?.slice(field.length + 1).trim() || undefined
}

// Expects the output of `prlsrvctl net info Shared`.
export function parseSharedNetwork(text: string): SharedNetwork {
  const adapterAddress = sectionField(text, 'Parallels adapter', 'IPv4 address')
  const gateway = sectionField(text, 'DHCPv4 server', 'Server address')
  if (adapterAddress === undefined || gateway === undefined) throw unavailable('prlsrvctl net info Shared shows no host adapter IPv4 address or DHCPv4 server address')
  return {adapterAddress, gateway}
}

const INTERFACE_HEADER = /^([A-Za-z0-9]+): flags=/
const ADDRESS_LINE = /^\s+inet6? (\S+)/

// Expects the output of `ifconfig` with no arguments.
export function parseInterfaces(text: string): HostInterface[] {
  return text.split('\n').reduce<HostInterface[]>((interfaces, line) => {
    const header = INTERFACE_HEADER.exec(line)
    if (header?.[1] !== undefined) return [...interfaces, {name: header[1], addresses: []}]
    const address = ADDRESS_LINE.exec(line)?.[1]
    const current = interfaces.at(-1)
    if (address === undefined || current === undefined) return interfaces
    return [...interfaces.slice(0, -1), {...current, addresses: [...current.addresses, address]}]
  }, [])
}

// Loopback never reaches the guest, and link-local and scoped addresses fall under the private range blocks.
const routable = (address: string) => !address.includes('%') && !address.startsWith('127.') && address !== '::1' && !/^fe80:/i.test(address) && !address.startsWith('169.254.')

export function sharedNetworkFacts(network: SharedNetwork, interfaces: readonly HostInterface[]): SharedNetworkFacts {
  const bridge = interfaces.find(entry => entry.addresses.includes(network.adapterAddress))
  if (bridge === undefined) throw unavailable(`no host interface has the Parallels shared network address ${network.adapterAddress}; start Parallels Desktop and try again`)
  return {bridge: bridge.name, gateway: network.gateway, hostAddresses: [...new Set(interfaces.flatMap(entry => entry.addresses).filter(routable))]}
}
