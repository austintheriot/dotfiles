import {PROBE_HOST} from '../../network-probe'

// A TCP connect, not a ping: the Softnet gateway drops ICMP even when the network works.
export const PROBE_SCRIPT = `gw=$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')
echo "gateway=$gw"
if dscacheutil -q host -a name ${PROBE_HOST} 2>/dev/null | grep -q ip_address; then echo dns=ok; else echo dns=fail; fi
if nc -z -G 2 ${PROBE_HOST} 443 >/dev/null 2>&1; then echo tcp=ok; else echo tcp=fail; fi`
