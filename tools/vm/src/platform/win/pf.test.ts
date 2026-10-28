import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {IFCONFIG, SHARED_INFO} from './fake-pf-host'
import {anchorMatches, parseInterfaces, parseSharedNetwork, pfRules, renderPfAnchor, sharedNetworkFacts, type PfRule} from './pf'

const GATEWAY = '10.211.55.1'
const HOST_ADDRESSES = ['10.211.55.2', '192.168.1.20', '2001:db8::20']
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', 'fc00::/7', 'fe80::/10']
const CGNAT = '100.64.0.0/10'

const rules = () => pfRules({hostAddresses: HOST_ADDRESSES, gateway: GATEWAY})
const blocked = (list: readonly PfRule[]) => list.filter(rule => rule.action === 'block').map(rule => rule.to)
const passed = (list: readonly PfRule[]) => list.filter(rule => rule.action === 'pass')

describe('pfRules', () => {
  test('blocks each private range', () => {
    expect(blocked(rules())).toEqual(expect.arrayContaining(PRIVATE_RANGES))
  })

  test('blocks the CGNAT range, so tailnet peers behind the host stay out of reach', () => {
    expect(blocked(rules())).toContain(CGNAT)
  })

  test('blocks every host address', () => {
    expect(blocked(rules())).toEqual(expect.arrayContaining(HOST_ADDRESSES))
  })

  test('passes only UDP 53 and 67 to the gateway', () => {
    expect(passed(rules())).toEqual([
      {action: 'pass', to: GATEWAY, port: 53, proto: 'udp'},
      {action: 'pass', to: GATEWAY, port: 67, proto: 'udp'}
    ])
  })

  test('the passes come before the blocks, so a quick pass to the gateway wins over the private range block', () => {
    const actions = rules().map(rule => rule.action)
    expect(actions.lastIndexOf('pass')).toBeLessThan(actions.indexOf('block'))
  })

  test('a host address listed twice gives one rule', () => {
    const twice = pfRules({hostAddresses: ['192.168.1.20', '192.168.1.20'], gateway: GATEWAY})
    expect(blocked(twice).filter(address => address === '192.168.1.20')).toHaveLength(1)
  })
})

describe('renderPfAnchor', () => {
  test('renders quick rules on the bridge, in the form pfctl -sr prints', () => {
    const text = renderPfAnchor('bridge101', [
      {action: 'pass', to: GATEWAY, port: 53, proto: 'udp'},
      {action: 'block', to: '10.0.0.0/8'},
      {action: 'block', to: 'fe80::/10'}
    ])
    expect(text).toBe(
      [
        'pass in quick on bridge101 inet proto udp from any to 10.211.55.1 port = 53 keep state',
        'block drop in quick on bridge101 inet from any to 10.0.0.0/8',
        'block drop in quick on bridge101 inet6 from any to fe80::/10',
        ''
      ].join('\n')
    )
  })

  test('refuses an interface name that is not a plain interface name', () => {
    expect(vmErrorFrom(() => renderPfAnchor('bridge101 all; pass', rules())).exitCode).toBe(EXIT.config)
  })

  test('refuses an address that is not an IP address or prefix', () => {
    expect(vmErrorFrom(() => renderPfAnchor('bridge101', [{action: 'block', to: 'any'}])).exitCode).toBe(EXIT.config)
  })
})

describe('anchorMatches', () => {
  const expected = renderPfAnchor('bridge101', rules())

  test('the same rules with other spacing and blank lines match', () => {
    const loaded = `\n${expected.split('\n').map(line => line.replaceAll(' ', '  ')).join('\n')}\n\n`
    expect(anchorMatches(loaded, expected)).toBe(true)
  })

  test('an empty anchor does not match', () => {
    expect(anchorMatches('', expected)).toBe(false)
  })

  test('rules for another bridge do not match', () => {
    expect(anchorMatches(renderPfAnchor('bridge100', rules()), expected)).toBe(false)
  })

  test('a missing rule does not match', () => {
    expect(anchorMatches(expected.split('\n').slice(1).join('\n'), expected)).toBe(false)
  })
})

describe('host facts', () => {
  test('parseSharedNetwork reads the host adapter address and the DHCP server', () => {
    expect(parseSharedNetwork(SHARED_INFO)).toEqual({adapterAddress: '10.211.55.2', gateway: '10.211.55.1'})
  })

  test('parseSharedNetwork refuses text without the adapter address', () => {
    expect(vmErrorFrom(() => parseSharedNetwork('Network ID: Shared\n')).exitCode).toBe(EXIT.unavailable)
  })

  test('parseInterfaces reads each interface and its addresses', () => {
    expect(parseInterfaces(IFCONFIG)).toEqual([
      {name: 'lo0', addresses: ['127.0.0.1', '::1', 'fe80::1%lo0']},
      {name: 'en0', addresses: ['fe80::10%en0', '192.168.1.20', '2001:db8::20']},
      {name: 'bridge101', addresses: ['10.211.55.2']}
    ])
  })

  test('sharedNetworkFacts finds the bridge by the adapter address and keeps only routable host addresses', () => {
    expect(sharedNetworkFacts(parseSharedNetwork(SHARED_INFO), parseInterfaces(IFCONFIG))).toEqual({
      bridge: 'bridge101',
      gateway: '10.211.55.1',
      hostAddresses: ['192.168.1.20', '2001:db8::20', '10.211.55.2']
    })
  })

  test('sharedNetworkFacts refuses when no interface carries the adapter address', () => {
    const withoutBridge = parseInterfaces(IFCONFIG).filter(entry => entry.name !== 'bridge101')
    expect(vmErrorFrom(() => sharedNetworkFacts(parseSharedNetwork(SHARED_INFO), withoutBridge)).exitCode).toBe(EXIT.unavailable)
  })
})
