import {prAndPlatform} from './lease'

export type NetworkProbe = {gateway: string | undefined; dnsResolves: boolean; hostAnswers: boolean}

export const PROBE_HOST = 'github.com'

export function parseProbe(text: string): NetworkProbe | undefined {
  const fields = new Map(
    text
      .split('\n')
      .map(line => line.split('='))
      .filter((parts): parts is [string, string] => parts.length === 2)
  )
  const dns = fields.get('dns')
  const tcp = fields.get('tcp')
  if (!fields.has('gateway') || dns === undefined || tcp === undefined) return undefined
  return {gateway: fields.get('gateway') || undefined, dnsResolves: dns === 'ok', hostAnswers: tcp === 'ok'}
}

export function diagnoseNetwork(vm: string, probe: NetworkProbe): string | undefined {
  const fix = `Run vm restart ${prAndPlatform(vm)}.`
  if (probe.gateway === undefined) return `${vm} has no network: no default route. ${fix}`
  if (!probe.dnsResolves) return `${vm} has no DNS: ${PROBE_HOST} does not resolve through gateway ${probe.gateway}. ${fix}`
  if (!probe.hostAnswers) return `${vm} has no network: ${PROBE_HOST}:443 does not answer through gateway ${probe.gateway}. ${fix}`
  return undefined
}
