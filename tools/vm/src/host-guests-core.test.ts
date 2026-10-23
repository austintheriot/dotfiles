import {describe, expect, test} from 'bun:test'
import {isGuestLimitRefusal, macGuestsHeld, parseGuestOs, type HostGuest} from './host-guests-core'

const guest = (overrides: Partial<HostGuest> & Pick<HostGuest, 'name'>): HostGuest => ({hypervisor: 'tart', os: 'macos', state: 'running', ...overrides})

describe('macGuestsHeld', () => {
  test('counts the macOS guests of both hypervisors that hold a guest, except the caller own VM', () => {
    const guests = [
      guest({name: 'pr-qa-3-mac'}),
      guest({name: 'pr-qa-1-mac'}),
      guest({name: 'pr-qa-spike-macpd-base', hypervisor: 'parallels'}),
      guest({name: 'pr-qa-2-mac', state: 'paused'})
    ]
    expect(macGuestsHeld(guests, 'pr-qa-3-mac').map(entry => entry.name)).toEqual(['pr-qa-1-mac', 'pr-qa-spike-macpd-base', 'pr-qa-2-mac'])
  })

  test('skips Windows, Linux, and other guests, and macOS guests that are stopped, suspended, or missing', () => {
    const guests = [
      guest({name: 'pr-qa-5-win', hypervisor: 'parallels', os: 'windows'}),
      guest({name: 'ubuntu', hypervisor: 'parallels', os: 'linux'}),
      guest({name: 'freebsd', hypervisor: 'parallels', os: 'other'}),
      guest({name: 'pr-qa-1-mac', state: 'stopped'}),
      guest({name: 'pr-qa-spike-macpd-base', hypervisor: 'parallels', state: 'suspended'}),
      guest({name: 'pr-qa-2-mac', state: 'missing'})
    ]
    expect(macGuestsHeld(guests, 'pr-qa-3-mac')).toEqual([])
  })
})

describe('parseGuestOs', () => {
  test('reads macosx as macos and every win value as windows', () => {
    expect(['macosx', 'win-11', 'win-10', 'win'].map(parseGuestOs)).toEqual(['macos', 'windows', 'windows', 'windows'])
  })

  test('reads values that name a Linux distribution as linux', () => {
    expect(['ubuntu', 'debian', 'fedora-core', 'linux', 'centos', 'redhat'].map(parseGuestOs)).toEqual(['linux', 'linux', 'linux', 'linux', 'linux', 'linux'])
  })

  test('reads an unknown, empty, or absent value as other', () => {
    expect(['freebsd', '', 'constructor', undefined].map(parseGuestOs)).toEqual(['other', 'other', 'other', 'other'])
  })
})

describe('isGuestLimitRefusal', () => {
  test('isGuestLimitRefusal matches each recorded refusal text and not a generic launch error', () => {
    expect(isGuestLimitRefusal('The number of VMs exceeds the system limit (other running VMs: pr-qa-64956-mac)\n')).toBe(true)
    expect(isGuestLimitRefusal('starting\nThe number of VMs exceeds the system limit (other running VMs: pr-qa-1-mac)\n')).toBe(true)
    expect(isGuestLimitRefusal('Error: the number of VMs EXCEEDS THE SYSTEM LIMIT\n')).toBe(true)
    for (const text of ['Error: the disk image of the VM is locked\n', 'the VM "pr-qa-1-mac" is not running\n', '', 'exceeds the disk limit']) expect(isGuestLimitRefusal(text)).toBe(false)
  })
})
