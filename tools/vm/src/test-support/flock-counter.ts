import {readFileSync, writeFileSync} from 'node:fs'
import {flockOn} from '../admission-lock'

const [lockPath, counterPath] = process.argv.slice(2)
if (lockPath === undefined || counterPath === undefined) throw new Error('usage: flock-counter.ts <lock file> <counter file>')

await flockOn(lockPath)(async () => {
  const seen = Number(readFileSync(counterPath, 'utf8'))
  await Bun.sleep(25)
  writeFileSync(counterPath, String(seen + 1))
})
