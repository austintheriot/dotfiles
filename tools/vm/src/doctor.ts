import {diagnose, type Check} from './doctor-core'
import type {IPlatform} from './platform/types'
import {profileStatus} from './profile'

export function doctor(env: Record<string, string | undefined>, platform: IPlatform): Check[] {
  return diagnose({...platform.doctorFacts().facts, profile: profileStatus(env)}, new Date())
}

export function printChecks(checks: Check[]): number {
  const width = Math.max(...checks.map(check => check.name.length))
  for (const check of checks) {
    console.log(`${check.ok ? 'ok     ' : 'MISSING'}  ${check.name.padEnd(width)}  ${check.detail}${check.ok ? '' : `\n         ${''.padEnd(width)}  fix: ${check.fix}`}`)
  }
  const missing = checks.filter(check => !check.ok).length
  console.log(missing === 0 ? '\nThis Mac is ready for QA VMs.' : `\n${missing} missing. Fix them in order, then run vm doctor again.`)
  return missing === 0 ? 0 : 1
}
