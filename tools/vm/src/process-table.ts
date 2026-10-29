import {availableParallelism} from 'node:os'
import {parseCpuUsers, saturationNote} from './host-cpu'
import {parseProcessTable, type Proc} from './lease'
import {output} from './proc'

export const processTable = (): Proc[] => parseProcessTable(output(['/bin/ps', '-A', '-o', 'pid=,ppid=,lstart=,comm='], {env: {LC_ALL: 'C'}}))

// The note only explains a timeout, so a ps failure leaves the timeout message as it is instead of replacing it.
export const hostCpuNote = (): string | undefined => {
  try {
    return saturationNote({cores: availableParallelism(), users: parseCpuUsers(output(['/bin/ps', '-A', '-o', 'pid=,pcpu=,comm='], {env: {LC_ALL: 'C'}}))})
  } catch {
    return undefined
  }
}
