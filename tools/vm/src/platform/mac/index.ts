import type {IPlatform} from '../types'
import {macDoctorFacts} from './doctor'
import {createMacGuest} from './guest'
import {createMacHypervisor} from './hypervisor'
import {createMacImageBuilder} from './image'
import {createMacRecorder} from './recorder'

const MAC_GUEST_LIMIT = 2

export function createMacPlatform(): IPlatform {
  return {
    name: 'mac',
    capacity: {kind: 'guests', max: MAC_GUEST_LIMIT},
    hypervisor: createMacHypervisor(),
    guest: createMacGuest(),
    recorder: createMacRecorder(),
    image: createMacImageBuilder(),
    doctorFacts: macDoctorFacts
  }
}
