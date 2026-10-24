import type {Relay} from './relay'
import {BROWSER_SERVER_EXIT_GRACE_MS} from './relay-core'

// Covers the end frame's trip through prlctl exec to the guest, and the relay's exit after the guest kills a slow server.
const BROWSER_CLOSE_MARGIN_MS = 5000
// The guest kill bound must govern a slow server exit, so the host waits longer than the guest grace.
export const BROWSER_RELAY_CLOSE_TIMEOUT_MS = BROWSER_SERVER_EXIT_GRACE_MS + BROWSER_CLOSE_MARGIN_MS

// The MCP client's side of vm browser: its stdin feeds the relay, and the relay's bytes go to its stdout.
export type HostStdio = {input: () => ReadableStream<Uint8Array>; output: () => WritableStream<Uint8Array>}

export const PROCESS_STDIO: HostStdio = {
  input: () => Bun.stdin.stream(),
  output: () => new WritableStream({write: chunk => new Promise<void>(resolve => void process.stdout.write(chunk, () => resolve()))})
}

async function forwardInput(reader: ReadableStreamDefaultReader<Uint8Array>, relay: Relay): Promise<void> {
  for (;;) {
    const {value, done} = await reader.read()
    if (done) return
    await relay.write(value)
  }
}

// Ends when the host closes stdin or the guest server ends its output, whichever comes first.
// The guest session starts Chrome and the Playwright MCP server, so the host only carries bytes.
// The server's exit code does not cross the relay, so a clean end returns 0 and a relay failure throws its VmError.
export async function runBrowser(open: () => Promise<Relay>, stdio: HostStdio): Promise<number> {
  const relay = await open()
  const replied = relay.readable.pipeTo(stdio.output())
  const input = stdio.input().getReader()
  try {
    await Promise.race([forwardInput(input, relay), replied.catch(() => undefined)])
  } finally {
    // A stdin that already failed rejects the cancel with the error the race just threw.
    await input.cancel().catch(() => undefined)
    await relay.close()
  }
  await replied
  return 0
}
