import {psLiteral as audioPsLiteral} from './audio'
import {psLiteral} from './exec-core'
import {describe, expect, test} from 'bun:test'
import type {Audio} from '../../lease'
import {loopbackDeviceScript, LOOPBACK_INPUT_NAME, MIC_CONSENT_KEYS, micAccessScript, micChanges, HOST_SOUND_DEVICE} from './audio'
import type {CommandBody} from './exec-core'
import {isolationDecision, type SharingReadBack} from './isolation'
import type {PrlChange} from './prlctl'

const audio = (mic: Audio['mic'], access: Audio['access'] = 'prompt'): Audio => ({mic, access})

const textOf = (body: CommandBody): string => {
  if (body.kind !== 'text') throw new Error(`expected a text body, got ${body.kind}`)
  return body.text
}

// The read-back parser derives sound0/input from sound0: the host microphone is connected exactly when sound0 is.
const readBackAfter = (changes: readonly PrlChange[]): SharingReadBack => {
  const connected = changes.reduce((state, change) => (change.kind === 'device' && change.device === HOST_SOUND_DEVICE ? change.connected : state), false)
  return {
    hostShares: [],
    switches: {},
    devices: [
      {kind: HOST_SOUND_DEVICE, connected},
      {kind: `${HOST_SOUND_DEVICE}/input`, connected}
    ]
  }
}

describe('micChanges', () => {
  test('none disconnects inputs', () => {
    const changes: PrlChange[] = micChanges(audio('none'))
    expect(changes).toEqual([{kind: 'device', device: HOST_SOUND_DEVICE, connected: false}])
    expect(isolationDecision(readBackAfter(changes), {shareName: 'vm-xfer', mic: 'none'})).toEqual({ok: true})
  })

  test('loopback connects no host device', () => {
    const changes = micChanges(audio('loopback'))
    expect(changes.filter(change => change.connected)).toEqual([])
    expect(changes).toEqual([{kind: 'device', device: HOST_SOUND_DEVICE, connected: false}])
    expect(isolationDecision(readBackAfter(changes), {shareName: 'vm-xfer', mic: 'loopback'})).toEqual({ok: true})
  })

  test('host connects only the Mac microphone', () => {
    const changes = micChanges(audio('host'))
    expect(changes).toEqual([{kind: 'device', device: HOST_SOUND_DEVICE, connected: true}])
    expect(isolationDecision(readBackAfter(changes), {shareName: 'vm-xfer', mic: 'host'})).toEqual({ok: true})
    expect(isolationDecision(readBackAfter(changes), {shareName: 'vm-xfer', mic: 'loopback'})).toEqual({ok: false, enabled: [`host microphone ${HOST_SOUND_DEVICE}/input`]})
  })

  test('the access setting does not change the host side', () => {
    for (const mic of ['none', 'loopback', 'host'] as const) expect(micChanges(audio(mic, 'granted'))).toEqual(micChanges(audio(mic, 'prompt')))
  })
})

describe('loopbackDeviceScript', () => {
  test('loopbackDeviceScript enables the device only for loopback', () => {
    const enabled = textOf(loopbackDeviceScript(audio('loopback')))
    expect(enabled).toContain(`'${LOOPBACK_INPUT_NAME}'`)
    expect(enabled).toContain('Enable-PnpDevice')
    expect(enabled).not.toContain('Disable-PnpDevice')

    for (const mic of ['none', 'host'] as const) {
      const disabled = textOf(loopbackDeviceScript(audio(mic)))
      expect(disabled).toContain(`'${LOOPBACK_INPUT_NAME}'`)
      expect(disabled).toContain('Disable-PnpDevice')
      expect(disabled).not.toContain('Enable-PnpDevice')
    }
  })

  test('a missing loopback device fails the enable with 66 and passes the disable', () => {
    expect(textOf(loopbackDeviceScript(audio('loopback')))).toContain('exit 66')
    for (const mic of ['none', 'host'] as const) expect(textOf(loopbackDeviceScript(audio(mic)))).not.toContain('exit 66')
  })
})

describe('micAccessScript', () => {
  test('granted produces a script and prompt produces none', () => {
    expect(micAccessScript('prompt')).toBeUndefined()

    const granted = micAccessScript('granted')
    expect(granted).toBeDefined()
    const text = textOf(granted ?? {kind: 'text', text: ''})
    expect(MIC_CONSENT_KEYS.length).toBeGreaterThan(0)
    for (const key of MIC_CONSENT_KEYS) {
      expect(key.startsWith('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone')).toBe(true)
      expect(text).toContain(`'${key}'`)
    }
    expect(text).toContain("'Allow'")
  })
})

describe('the psLiteral copy in audio.ts', () => {
  test('matches the exec-core psLiteral on every PowerShell quote character', () => {
    const text = "a'b‘c’d‚e‛f $x"
    expect(audioPsLiteral(text)).toBe(psLiteral(text))
  })
})
