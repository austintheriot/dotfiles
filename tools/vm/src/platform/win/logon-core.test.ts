import {describe, expect, test} from 'bun:test'
import {logonCheck, parseLogonReadout} from './logon-core'

describe('logonCheck', () => {
  test('passes AutoAdminLogon 1 for the desktop user', () => {
    expect(logonCheck({autoAdminLogon: '1', defaultUserName: 'austin'}, 'austin')).toEqual({ok: true})
  })

  test('compares the account without case and without a computer or domain prefix', () => {
    expect(logonCheck({autoAdminLogon: '1', defaultUserName: 'Austin'}, 'WIN-BASE\\austin')).toEqual({ok: true})
  })

  test('fails automatic sign-in for another user', () => {
    expect(logonCheck({autoAdminLogon: '1', defaultUserName: 'admin'}, 'austin')).toEqual({ok: false, reason: 'automatic sign-in is for admin, not for the desktop user austin'})
  })

  test('fails AutoAdminLogon 0', () => {
    expect(logonCheck({autoAdminLogon: '0', defaultUserName: 'austin'}, 'austin')).toEqual({ok: false, reason: 'automatic sign-in is off (AutoAdminLogon is 0)'})
  })

  test('fails missing values', () => {
    expect(logonCheck({autoAdminLogon: undefined, defaultUserName: undefined}, 'austin')).toEqual({ok: false, reason: 'automatic sign-in is off (AutoAdminLogon is not set)'})
    expect(logonCheck({autoAdminLogon: '1', defaultUserName: undefined}, 'austin')).toEqual({ok: false, reason: 'automatic sign-in is for no user, not for the desktop user austin'})
  })
})

describe('parseLogonReadout', () => {
  test('reads the values and the desktop user, with absent values as null', () => {
    expect(parseLogonReadout('{"autoAdminLogon":"1","defaultUserName":null,"desktopUser":"austin"}')).toEqual({
      registry: {autoAdminLogon: '1', defaultUserName: undefined},
      desktopUser: 'austin'
    })
  })

  test('refuses text without a desktop user', () => {
    expect(parseLogonReadout('{"autoAdminLogon":"1"}')).toBeUndefined()
    expect(parseLogonReadout('')).toBeUndefined()
  })
})
