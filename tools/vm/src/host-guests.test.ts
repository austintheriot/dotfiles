import {describe, expect, test} from 'bun:test'
import {createHostGuests} from './host-guests'
import {installedParallelsGuests} from './platform/win/parallels-host'
import {fakePrlctl, fakeVm} from './platform/win/fake-prlctl'
import {createMemoryHypervisor} from './test-support/memory-hypervisor'

const TART = createMemoryHypervisor({'pr-qa-1-mac': 'running', 'pr-qa-base-mac': 'stopped'}).hypervisor

describe('the host guest census', () => {
  test('a host without prlctl lists only Tart guests', () => {
    const parallels = installedParallelsGuests(() => false, () => fakePrlctl([fakeVm({name: 'pr-qa-spike-macpd-base', os: 'macos', state: 'running'})]))
    expect(createHostGuests({tart: () => TART.listVms(), parallels}).census()).toEqual({
      guests: [
        {name: 'pr-qa-1-mac', hypervisor: 'tart', os: 'macos', state: 'running'},
        {name: 'pr-qa-base-mac', hypervisor: 'tart', os: 'macos', state: 'stopped'}
      ],
      warnings: []
    })
  })

  test('a host with prlctl lists every Parallels guest with its OS next to the Tart guests', () => {
    const prlctl = fakePrlctl([fakeVm({name: 'pr-qa-spike-macpd-base', os: 'macos', state: 'running'}), fakeVm({name: 'pr-qa-5-win', state: 'suspended'})])
    const parallels = installedParallelsGuests(command => command === 'prlctl', () => prlctl)
    expect(createHostGuests({tart: () => TART.listVms(), parallels}).census().guests).toEqual([
      {name: 'pr-qa-1-mac', hypervisor: 'tart', os: 'macos', state: 'running'},
      {name: 'pr-qa-base-mac', hypervisor: 'tart', os: 'macos', state: 'stopped'},
      {name: 'pr-qa-spike-macpd-base', hypervisor: 'parallels', os: 'macos', state: 'running'},
      {name: 'pr-qa-5-win', hypervisor: 'parallels', os: 'windows', state: 'suspended'}
    ])
  })

  test('a census with no mac platform lists only the Parallels guests', () => {
    const prlctl = fakePrlctl([fakeVm({name: 'pr-qa-5-win', state: 'running'})])
    expect(createHostGuests({tart: undefined, parallels: () => prlctl.list()}).census().guests).toEqual([{name: 'pr-qa-5-win', hypervisor: 'parallels', os: 'windows', state: 'running'}])
  })

  test('a Tart list that fails still throws, because the macOS guest limit cannot be decided without it', () => {
    const failing = () => {
      throw new Error('tart list failed: the VM store is locked')
    }
    expect(() => createHostGuests({tart: failing, parallels: () => []}).census()).toThrow('tart list failed: the VM store is locked')
  })
})
