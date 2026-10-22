import {flockOn} from '../admission-lock'

const [lockPath, holdMs] = process.argv.slice(2)
if (lockPath === undefined || holdMs === undefined) throw new Error('usage: flock-holder.ts <lock file> <hold ms>')

await flockOn(lockPath)(async () => {
  await Bun.sleep(Number(holdMs))
})
