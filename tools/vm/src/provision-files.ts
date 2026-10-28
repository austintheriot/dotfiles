import {existsSync, readFileSync, statSync} from 'node:fs'
import {EXIT} from './config'
import {VmError} from './errors'
import {HOME} from './host-home'
import {expandHome, type PlatformProfile} from './profile-core'

// The guest path is relative to the guest home of the desktop user.
export type ProvisionFile = {guest: string; content: string}

export function readProvisionFiles(files: PlatformProfile['provision']['files'], home: string = HOME): ProvisionFile[] {
  return files.map(file => {
    const host = expandHome(file.host, home)
    if (!existsSync(host) || statSync(host).size === 0) throw new VmError(`no ${host} on the host (the vm profile lists it under provision.files)`, EXIT.noInput)
    return {guest: file.guest, content: readFileSync(host, 'utf8')}
  })
}
