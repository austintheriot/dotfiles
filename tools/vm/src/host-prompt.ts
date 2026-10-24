export async function readLine(prompt: string): Promise<string | undefined> {
  process.stdout.write(prompt)
  for await (const line of console) return line
  return undefined
}

export async function waitForEnter(prompt: string): Promise<void> {
  await readLine(prompt)
}
