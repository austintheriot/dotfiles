import {expect} from 'bun:test'

const UNBLOCK_AFTER_SECONDS = 1

// An open of a FIFO without O_NONBLOCK blocks the whole test process, so a test timeout cannot fire. A writer that
// opens the FIFO after a delay ends that block, so a regression fails its assertions instead of hanging the suite.
export function withFifo(path: string, body: () => void): void {
  expect(Bun.spawnSync(['mkfifo', path]).exitCode).toBe(0)
  const writer = Bun.spawn(['sh', '-c', `sleep ${UNBLOCK_AFTER_SECONDS}; printf 'fifo bytes' > "$1"`, 'fifo-writer', path], {stdout: 'ignore', stderr: 'ignore'})
  try {
    body()
  } finally {
    writer.kill()
  }
}
