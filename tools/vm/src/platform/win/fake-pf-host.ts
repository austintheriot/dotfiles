import type {RunOptions, RunResult, Runner} from '../../proc'

// The text of `prlsrvctl net info Shared` on the Task 11 host.
export const SHARED_INFO = `Network ID: Shared
Type: shared
Parallels adapter:
\tIPv4 address: 10.211.55.2
\tIPv4 subnet mask: 255.255.255.0
\tHost assign IP v6: off
\tIPv6 address: fdb2:2c26:f4e4::1
\tIPv6 subnet mask: ffff:ffff:ffff:ffff::
DHCPv4 server:
\tServer address: 10.211.55.1
\tIP scope start address: 10.211.55.1
\tIP scope end address: 10.211.55.254
DHCPv6 server:
\tServer address: fdb2:2c26:f4e4::
\tIP scope start address: fdb2:2c26:f4e4::
\tIP scope end address:

NAT server:
`

export const IFCONFIG = `lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
\tinet6 fe80::1%lo0 prefixlen 64 scopeid 0x1
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tether 00:00:00:00:00:01
\tinet6 fe80::10%en0 prefixlen 64 secured scopeid 0xb
\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255
\tinet6 2001:db8::20 prefixlen 64 autoconf secured
bridge101: flags=8a63<UP,BROADCAST,SMART,RUNNING,ALLMULTI,SIMPLEX,MULTICAST> mtu 1500
\toptions=3<RXCSUM,TXCSUM>
\tether 00:00:00:00:00:02
\tinet 10.211.55.2 netmask 0xffffff00 broadcast 10.211.55.255
`

// /dev/pf is root-only on macOS: a normal user's pfctl prints this and exits 1 (Task 11).
const DENIED = 'pfctl: /dev/pf: Permission denied\n'

export type FakePfHost = {
  runner: Runner
  writeFile(path: string, text: string): void
  files(): ReadonlyMap<string, string>
  anchor(path: string): string | undefined
  enabled(): boolean
  setInterfaces(text: string): void
}

const result = (code: number, stdout = '', stderr = ''): RunResult => ({code, stdout, stderr})

// A model of the host commands vm setup network and networkStatus use. pfctl -sr prints what -f loaded, unchanged.
export function fakePfHost(setup: {root: boolean; enabled?: boolean; anchors?: Record<string, string>; sharedInfo?: string; interfaces?: string}): FakePfHost {
  const files = new Map<string, string>()
  const anchors = new Map<string, string>(Object.entries(setup.anchors ?? {}))
  const state = {enabled: setup.enabled ?? false, interfaces: setup.interfaces ?? IFCONFIG}

  const pfctl = (args: readonly string[]): RunResult => {
    if (!setup.root) return result(1, '', DENIED)
    const [flag, value, verb, file] = args
    if (flag === '-s' && value === 'info') return result(0, `Status: ${state.enabled ? 'Enabled' : 'Disabled'} for 0 days 00:00:01\n`)
    if (flag === '-E') {
      state.enabled = true
      return result(0, '', 'pf enabled\nToken : 1\n')
    }
    if (flag === '-a' && value !== undefined && verb === '-sr') return result(0, anchors.get(value) ?? '')
    if (flag === '-a' && value !== undefined && verb === '-f' && file !== undefined) {
      const text = files.get(file)
      if (text === undefined) return result(1, '', `pfctl: ${file}: No such file or directory\n`)
      anchors.set(value, text)
      return result(0)
    }
    return result(64, '', `fake pfctl does not model ${args.join(' ')}\n`)
  }

  const runner: Runner = (command: string[], _options?: RunOptions): RunResult => {
    const [program, ...args] = command
    if (program === 'pfctl') return pfctl(args)
    if (program === 'prlsrvctl' && args.join(' ') === 'net info Shared') return result(0, setup.sharedInfo ?? SHARED_INFO)
    if (program === 'ifconfig' && args.length === 0) return result(0, state.interfaces)
    return result(127, '', `fake host has no ${command.join(' ')}\n`)
  }

  return {
    runner,
    writeFile: (path, text) => void files.set(path, text),
    files: () => files,
    anchor: path => anchors.get(path),
    enabled: () => state.enabled,
    setInterfaces: text => void (state.interfaces = text)
  }
}
