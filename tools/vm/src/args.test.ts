import {describe, expect, test} from 'bun:test'
import {hostMicRefusal, parseArgs, type Command} from './args'
import {MAC_STEPS, stepNames} from './image/steps'
import {requireStepName} from './naming'

const HOST = {dropRoot: '/Users/qa/Library/Caches/vm/drop'}

const run = async (argv: string[], env: Record<string, string | undefined> = {}): Promise<Command> => {
  const parsed = await parseArgs(argv, env, HOST)
  if (parsed.kind !== 'run') throw new Error(`expected a command, got exit ${parsed.code}: ${parsed.stderr}${parsed.stdout}`)
  return parsed.command
}
const exit = async (argv: string[]) => {
  const parsed = await parseArgs(argv, {}, HOST)
  if (parsed.kind !== 'exit') throw new Error(`expected an exit for ${argv.join(' ')}`)
  return parsed
}

const MAC_7 = {pr: 7, platform: 'mac'} as const
const WIN_7 = {pr: 7, platform: 'win'} as const

describe('hostMicRefusal', () => {
  const upHost = (): Promise<Command> => run(['up', '--mic', 'host', '7', 'win', '/tmp/wt'])

  test('refuses --mic host on up and restart when stdin is not a terminal', async () => {
    expect(hostMicRefusal(await upHost(), false)).toContain('terminal')
    expect(hostMicRefusal(await run(['restart', '--mic', 'host', '7', 'win']), false)).toContain('terminal')
  })

  test('allows --mic host from a terminal', async () => {
    expect(hostMicRefusal(await upHost(), true)).toBeUndefined()
  })

  test('never refuses another device or another command', async () => {
    expect(hostMicRefusal(await run(['up', '--mic', 'loopback', '7', 'win', '/tmp/wt']), false)).toBeUndefined()
    expect(hostMicRefusal(await run(['restart', '7', 'win']), false)).toBeUndefined()
    expect(hostMicRefusal(await run(['down', '7', 'win']), false)).toBeUndefined()
  })
})

const shellWords = (text: string): string[] => {
  const parsed = Bun.spawnSync(['/bin/sh', '-c', `set -- ${text}; for word in "$@"; do printf '%s\\0' "$word"; done`])
  return parsed.stdout.toString().split('\0').slice(0, -1)
}

describe('parseArgs', () => {
  test('up takes a PR and a worktree, and shows the VM window by default', async () => {
    expect(await run(['up', '1234', 'mac', '/tmp/wt'])).toEqual({
      kind: 'up',
      id: {pr: 1234, platform: 'mac'},
      worktree: '/tmp/wt',
      window: true,
      audio: {mic: 'none', access: 'prompt'}
    })
  })

  test('up names the platform, and win parses like mac', async () => {
    expect(await run(['up', '7', 'win', '/tmp/wt'])).toMatchObject({id: {pr: 7, platform: 'win'}})
  })

  test('up sets the microphone device and permission with --mic and --mic-access', async () => {
    expect(await run(['up', '--mic', 'loopback', '--mic-access', 'granted', '7', 'mac', '/tmp/wt'])).toMatchObject({audio: {mic: 'loopback', access: 'granted'}})
    expect(await run(['up', '--mic', 'host', '7', 'win', '/tmp/wt'])).toMatchObject({audio: {mic: 'host', access: 'prompt'}})
  })

  test('up refuses --mic host on mac and names the option and the reason', async () => {
    const refused = await exit(['up', '--mic', 'host', '7', 'mac', '/tmp/wt'])
    expect(refused.code).toBe(64)
    expect(refused.stderr).toContain('--mic host')
    expect(refused.stderr).toContain('mac')
  })

  test('up refuses a --mic device or --mic-access value outside the closed choices', async () => {
    expect((await exit(['up', '--mic', 'speaker', '7', 'mac', '/tmp/wt'])).code).toBe(64)
    expect((await exit(['up', '--mic-access', 'maybe', '7', 'mac', '/tmp/wt'])).code).toBe(64)
  })

  test('up hides the window with --headless or PR_REVIEW_VM_WINDOW=0', async () => {
    expect(await run(['up', '--headless', '1', 'mac', '/tmp/wt'])).toMatchObject({window: false})
    expect(await run(['up', '1', 'mac', '/tmp/wt'], {PR_REVIEW_VM_WINDOW: '0'})).toMatchObject({window: false})
  })

  test('exec joins its words into one command line', async () => {
    expect(await run(['exec', '7', 'mac', 'cd', 'app', '&&', 'bun', 'install'])).toEqual({
      kind: 'exec',
      id: {pr: 7, platform: 'mac'},
      commandLine: 'cd app && bun install',
      target: {platform: 'mac'}
    })
  })

  test('exec passes flags through to the VM command line', async () => {
    expect(await run(['exec', '7', 'mac', 'ls', '-la'])).toEqual({kind: 'exec', id: {pr: 7, platform: 'mac'}, commandLine: 'ls -la', target: {platform: 'mac'}})
  })

  test('exec on win runs with the standard token unless --elevated is given before the PR', async () => {
    expect(await run(['exec', '7', 'win', 'ls'])).toEqual({kind: 'exec', id: {pr: 7, platform: 'win'}, commandLine: 'ls', target: {platform: 'win', token: 'standard'}})
    expect(await run(['exec', '--elevated', '7', 'win', 'ls'])).toMatchObject({target: {platform: 'win', token: 'elevated'}})
  })

  test('exec --stdin asks to read stdin on either platform, and is absent otherwise', async () => {
    expect(await run(['exec', '--stdin', '7', 'mac', 'cat'])).toMatchObject({kind: 'exec', commandLine: 'cat', stdin: 'read'})
    expect(await run(['exec', '--stdin', '7', 'win', 'more'])).toMatchObject({kind: 'exec', commandLine: 'more', stdin: 'read'})
    expect(await run(['exec', '7', 'mac', 'cat'])).not.toHaveProperty('stdin')
  })

  test('exec --script names a pushed script and needs no command line', async () => {
    expect(await run(['exec', '--script', 't.ps1', '7', 'win'])).toEqual({
      kind: 'exec',
      id: {pr: 7, platform: 'win'},
      commandLine: '',
      target: {platform: 'win', token: 'standard', script: {name: 't.ps1', args: []}}
    })
  })

  test('exec --script passes the words after the platform to the script as arguments', async () => {
    expect(await run(['exec', '--script', 't.ps1', '7', 'win', 'eval', "it's"])).toMatchObject({target: {script: {name: 't.ps1', args: ['eval', "it's"]}}})
  })

  test('exec treats every word after the platform as guest text, even one that looks like an option', async () => {
    expect(await run(['exec', '7', 'mac', '--elevated', 'ls'])).toMatchObject({commandLine: '--elevated ls', target: {platform: 'mac'}})
  })

  test('exec refuses the Windows-only options on mac and names the option and the reason', async () => {
    const elevated = await exit(['exec', '--elevated', '7', 'mac', 'ls'])
    expect(elevated.code).toBe(64)
    expect(elevated.stderr).toContain('--elevated')
    expect(elevated.stderr).toContain('win')
    const script = await exit(['exec', '--script', 't.ps1', '7', 'mac'])
    expect(script.code).toBe(64)
    expect(script.stderr).toContain('--script')
    expect(script.stderr).toContain('win')
  })

  test('exec --detach marks a win command to outlive the exec', async () => {
    expect(await run(['exec', '--detach', '7', 'win', 'Start-Process', 'notepad'])).toMatchObject({commandLine: 'Start-Process notepad', target: {platform: 'win', token: 'standard', detach: true}})
  })

  test('exec --detach refuses the admin token and mac', async () => {
    const elevated = await exit(['exec', '--detach', '--elevated', '7', 'win', 'x'])
    expect(elevated.code).toBe(64)
    expect(elevated.stderr).toContain('--detach')
    const mac = await exit(['exec', '--detach', '7', 'mac', 'x'])
    expect(mac.code).toBe(64)
    expect(mac.stderr).toContain('--detach')
  })

  test('exec refuses a missing command line', async () => {
    expect((await exit(['exec', '7', 'mac'])).code).toBe(64)
    expect((await exit(['exec', '7', 'win'])).code).toBe(64)
  })

  test('exec refuses a platform that is neither mac nor win and names both', async () => {
    const refused = await exit(['exec', '7', 'linux', 'ls'])
    expect(refused.code).toBe(64)
    expect(refused.stderr).toContain('mac')
    expect(refused.stderr).toContain('win')
  })

  test('the pre-change forms exit 64 and show the new form', async () => {
    const exec = await exit(['exec', '1234', 'cd app'])
    expect(exec.code).toBe(64)
    expect(exec.stderr).toContain('vm exec 1234 mac')
    const down = await exit(['down', '1234'])
    expect(down.code).toBe(64)
    expect(down.stderr).toContain('vm down 1234 mac')
    const up = await exit(['up', '1234', '/tmp/wt'])
    expect(up.code).toBe(64)
    expect(up.stderr).toContain('vm up 1234 mac /tmp/wt')
    const record = await exit(['record', 'start', '1234', '2a', 'Open a note'])
    expect(record.code).toBe(64)
    expect(record.stderr).toContain("vm record start 1234 mac 2a 'Open a note'")
  })

  test('the hint quotes guest text, so a shell reads back the words the caller sent', async () => {
    const refused = await exit(['exec', '1234', 'cd app && echo done'])
    const hint = /Run: (.*)\n/.exec(refused.stderr)?.[1] ?? ''
    expect(shellWords(hint)).toEqual(['vm', 'exec', '1234', 'mac', 'cd app && echo done'])
    const quoted = await exit(['record', 'start', '1234', '2a', "it's open"])
    expect(shellWords(/Run: (.*)\n/.exec(quoted.stderr)?.[1] ?? '')).toEqual(['vm', 'record', 'start', '1234', 'mac', '2a', "it's open"])
    const hostile = ['', '$(id)', '`id`', 'two\nlines', '$HOME "x" \\']
    const refusedHostile = await exit(['exec', '1234', ...hostile])
    const tail = refusedHostile.stderr.slice(refusedHostile.stderr.indexOf('Run: ') + 5, -1)
    expect(shellWords(tail)).toEqual(['vm', 'exec', '1234', 'mac', ...hostile])
  })

  test('--help beside an old form shows help, not the old-form message', async () => {
    const help = await exit(['exec', '7', '--help'])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('Usage: vm exec')
  })

  test('the pre-change form never reaches a command, even when a later word is a platform', async () => {
    expect((await exit(['pull', '7', '/tmp/a', 'mac'])).code).toBe(64)
  })

  test('pull keeps the VM path, names the host file after its last segment, and refuses a file name that is unsafe on the host', async () => {
    expect(await run(['pull', '7', 'mac', '/tmp/pr-review-qa/shot.png'])).toEqual({kind: 'pull', id: {pr: 7, platform: 'mac'}, path: '/tmp/pr-review-qa/shot.png', name: 'shot.png'})
    expect((await exit(['pull', '7', 'mac', '/tmp/.hidden'])).stderr).toContain("refusing file name '.hidden'")
  })

  test('pull on win splits the VM path on backslashes and slashes', async () => {
    expect(await run(['pull', '7', 'win', 'C:\\Users\\qa\\shot.png'])).toEqual({kind: 'pull', id: {pr: 7, platform: 'win'}, path: 'C:\\Users\\qa\\shot.png', name: 'shot.png'})
    expect(await run(['pull', '7', 'win', 'C:/Users/qa/shot.png'])).toMatchObject({name: 'shot.png'})
    expect((await exit(['pull', '7', 'win', 'C:\\Users\\.hidden'])).stderr).toContain("refusing file name '.hidden'")
  })

  test('pull on mac keeps a backslash as part of the file name, so the name stays what the guest calls the file', async () => {
    expect((await exit(['pull', '7', 'mac', '/tmp/a\\b.png'])).stderr).toContain("refusing file name 'a\\b.png'")
  })

  test('pull --to exits 64 and says where the file lands and that the caller copies it from there', async () => {
    const parsed = await exit(['pull', '7', 'mac', '/tmp/shot.png', '--to', 'qa/agents/run/unit'])
    expect(parsed.code).toBe(64)
    expect(parsed.stderr).toContain('vm pull has no --to. It writes the file to /Users/qa/Library/Caches/vm/drop/pr-qa-7-mac/shot.png. Copy it from there')
  })

  test('pull --to on win names the file after the last backslash segment', async () => {
    const parsed = await exit(['pull', '7', 'win', 'C:\\Windows\\win.ini', '--to', 'qa'])
    expect(parsed.code).toBe(64)
    expect(parsed.stderr).toContain('It writes the file to /Users/qa/Library/Caches/vm/drop/pr-qa-7-win/win.ini.')
  })

  test('pull help does not offer --to', async () => {
    expect((await exit(['pull', '--help'])).stdout).not.toContain('--to')
  })

  test('push takes a plain file name from the inbox, and --to names a guest directory', async () => {
    expect(await run(['push', '7', 'mac', 'shot.png'])).toEqual({kind: 'push', id: {pr: 7, platform: 'mac'}, name: 'shot.png'})
    expect(await run(['push', '7', 'mac', 'shot.png', '--to', '/tmp'])).toEqual({kind: 'push', id: {pr: 7, platform: 'mac'}, name: 'shot.png', to: '/tmp'})
    expect(await run(['push', '--secret', '7', 'win', 'token.txt'])).toEqual({kind: 'push', id: {pr: 7, platform: 'win'}, name: 'token.txt', secret: true})
    expect((await exit(['push', '--secret', '7', 'win', 'token.txt', '--to', 'C:\\x'])).code).toBe(64)
  })

  test('push refuses a name that is a path', async () => {
    expect((await exit(['push', '7', 'mac', '../x'])).code).toBe(64)
    expect((await exit(['push', '7', 'mac', 'a/b'])).code).toBe(64)
    expect((await exit(['push', '7', 'mac', '..'])).code).toBe(64)
  })

  test('record covers start, stop, and marks', async () => {
    expect(await run(['record', 'start', '7', 'mac', '2a', 'Open a note'])).toEqual({kind: 'record-start', id: MAC_7, step: requireStepName('2a'), caption: 'Open a note'})
    expect(await run(['record', 'stop', '7', 'mac'])).toEqual({kind: 'record-stop', id: MAC_7})
    expect(await run(['record', 'mark', '7', 'mac', 'key', 'Meta+n'])).toEqual({kind: 'record-mark', id: MAC_7, mark: 'key', text: 'Meta+n'})
    expect(await run(['record', 'mark', '7', 'mac', 'note', 'Dragged the file'])).toEqual({kind: 'record-mark', id: MAC_7, mark: 'note', text: 'Dragged the file'})
  })

  test('record pause takes an optional reason, and resume takes only the PR', async () => {
    expect(await run(['record', 'pause', '7', 'mac'])).toEqual({kind: 'record-pause', id: MAC_7, reason: 'human sign-in'})
    expect(await run(['record', 'pause', '7', 'mac', 'Google consent'])).toEqual({kind: 'record-pause', id: MAC_7, reason: 'Google consent'})
    expect(await run(['record', 'resume', '7', 'mac'])).toEqual({kind: 'record-resume', id: MAC_7})
  })

  test('record pause refuses a reason longer than the chip shows', async () => {
    expect((await exit(['record', 'pause', '7', 'mac', 'x'.repeat(41)])).code).toBe(64)
  })

  test('record refuses a step name that is not letters, digits, or dashes', async () => {
    expect((await exit(['record', 'start', '7', 'mac', '../x', 'caption'])).stderr).toContain('a step name is 1 to 32 letters, digits, or dashes, got "../x"')
  })

  test('render takes the PR, the platform, and a step name', async () => {
    expect(await run(['render', '7', 'win', '3'])).toEqual({kind: 'render', id: WIN_7, step: requireStepName('3')})
    expect((await exit(['render', '7', 'mac', 'A'.repeat(33)])).code).toBe(64)
    expect((await exit(['render', '7', 'mac', '../x'])).stderr).toContain('a step name is 1 to 32 letters, digits, or dashes')
  })

  test('render in the old form with no platform exits 64 and shows the new form', async () => {
    const refused = await exit(['render', '1234', '1'])
    expect(refused.code).toBe(64)
    expect(refused.stderr).toContain('vm render 1234 mac 1')
  })

  test('record rerender renders nothing, exits 64, and names vm render, because vm record runs outside the agent sandbox', async () => {
    const refused = await exit(['record', 'rerender', '7', 'mac', '3'])
    expect(refused.code).toBe(64)
    expect(refused.stderr).toContain('run vm render 7 mac 3')
  })

  test('vm help lists render and hides record rerender', async () => {
    expect((await exit([])).stdout).toContain('render')
    expect((await exit(['record', '--help'])).stdout).not.toContain('rerender')
  })

  test('record refuses a mark kind other than key or note', async () => {
    expect((await exit(['record', 'mark', '7', 'mac', 'click', 'x'])).code).toBe(64)
  })

  test('record refuses mark text longer than the chip shows', async () => {
    const refused = await exit(['record', 'mark', '7', 'mac', 'note', 'x'.repeat(41)])
    expect(refused.code).toBe(64)
    expect(refused.stderr).toContain('at most 40')
    expect(await run(['record', 'mark', '7', 'mac', 'note', 'x'.repeat(40)])).toMatchObject({text: 'x'.repeat(40)})
  })

  test('record counts characters, not UTF-16 code units', async () => {
    expect(await run(['record', 'mark', '7', 'mac', 'note', '𝔸'.repeat(40)])).toMatchObject({text: '𝔸'.repeat(40)})
  })

  test('down, browser, list, and doctor', async () => {
    expect(await run(['down', '7', 'mac'])).toEqual({kind: 'down', id: MAC_7, force: false})
    expect(await run(['down', '--force', '7', 'mac'])).toEqual({kind: 'down', id: MAC_7, force: true})
    expect(await run(['browser', '7', 'win'])).toEqual({kind: 'browser', id: WIN_7})
    expect(await run(['log', '7', 'win'])).toEqual({kind: 'log', id: WIN_7})
    expect(await run(['screenshot', '7', 'win', 'step-6'])).toEqual({kind: 'screenshot', id: WIN_7, name: 'step-6'})
  })

  test('down also takes the VM name that vm list prints', async () => {
    expect(await run(['down', 'pr-qa-7-mac'])).toEqual({kind: 'down', id: MAC_7, force: false})
    expect(await run(['down', '--force', 'pr-qa-7-win'])).toEqual({kind: 'down', id: WIN_7, force: true})
  })

  test('down refuses a VM name with a platform after it, a name that is not a QA VM, and a PR with no platform', async () => {
    for (const argv of [['down', 'pr-qa-7-mac', 'mac'], ['down', 'pr-qa-base-win-1'], ['down', 'Windows 11'], ['down', 'pr-qa-7'], ['down', '7']]) {
      const refused = await exit(argv)
      expect({argv, code: refused.code}).toEqual({argv, code: 64})
    }
    expect((await exit(['down', 'pr-qa-7-mac', 'win'])).stderr).toContain('pr-qa-7-mac already names the platform')
  })

  test('every PR command takes the VM name that vm list prints in place of <pr> <platform>', async () => {
    expect(await run(['exec', 'pr-qa-7-win', 'ls'])).toEqual(await run(['exec', '7', 'win', 'ls']))
    expect(await run(['screenshot', 'pr-qa-7-win', 'step-6'])).toEqual({kind: 'screenshot', id: WIN_7, name: 'step-6'})
    expect(await run(['record', 'mark', 'pr-qa-7-mac', 'note', 'Saved'])).toEqual(await run(['record', 'mark', '7', 'mac', 'note', 'Saved']))
    expect(await run(['input', 'click', 'pr-qa-7-win', '100', '200'])).toEqual(await run(['input', 'click', '7', 'win', '100', '200']))
  })

  test('options before the VM name, and their values, are skipped to find it', async () => {
    expect(await run(['exec', '--elevated', 'pr-qa-7-win', 'ls'])).toMatchObject({id: WIN_7, target: {token: 'elevated'}})
    expect(await run(['input', 'drag', '--steps', '3', 'pr-qa-7-win', '1', '2', '3', '4'])).toMatchObject({id: WIN_7, action: {kind: 'drag', steps: 3}})
    expect(await run(['input', 'drag', '--steps=3', 'pr-qa-7-win', '1', '2', '3', '4'])).toMatchObject({id: WIN_7, action: {kind: 'drag', steps: 3}})
  })

  test('a VM name later in the line is left as it is', async () => {
    expect(await run(['exec', '7', 'mac', 'echo', 'pr-qa-1-win'])).toMatchObject({id: MAC_7, commandLine: 'echo pr-qa-1-win'})
  })

  test('a VM name with a platform after it, or a legacy name, is refused with the command to run', async () => {
    const doubled = await exit(['exec', 'pr-qa-7-mac', 'mac', 'ls'])
    expect([doubled.code, doubled.stderr]).toEqual([64, expect.stringContaining('pr-qa-7-mac already names the platform')])
    const legacy = await exit(['screenshot', 'pr-qa-7', 'home'])
    expect([legacy.code, legacy.stderr]).toEqual([64, expect.stringContaining('vm screenshot 7 mac')])
  })

  test('input sends one real OS action, with screen pixel coordinates', async () => {
    expect(await run(['input', 'click', '7', 'win', '100', '200.5'])).toEqual({kind: 'input', id: WIN_7, action: {kind: 'click', point: {x: 100, y: 200.5}, button: 'left', double: false, modifiers: []}})
    expect(await run(['input', 'click', '--right', '--double', '7', 'win', '1', '2'])).toMatchObject({action: {button: 'right', double: true}})
    expect(await run(['input', 'move', '7', 'mac', '5', '6'])).toEqual({kind: 'input', id: MAC_7, action: {kind: 'move', point: {x: 5, y: 6}}})
    expect(await run(['input', 'drag', '7', 'win', '10', '20', '300', '20'])).toEqual({kind: 'input', id: WIN_7, action: {kind: 'drag', from: {x: 10, y: 20}, to: {x: 300, y: 20}, steps: 12}})
    expect(await run(['input', 'drag', '--steps', '3', '7', 'win', '1', '1', '2', '2'])).toMatchObject({action: {steps: 3}})
    expect(await run(['input', 'key', '7', 'win', 'Control+a'])).toEqual({kind: 'input', id: WIN_7, action: {kind: 'key', key: 'Control+a'}})
    expect(await run(['input', 'type', '--submit', '7', 'win', 'hello'])).toEqual({kind: 'input', id: WIN_7, action: {kind: 'type', text: 'hello', submit: true}})
  })

  test('input refuses a coordinate that is not a number and a step count below 1', async () => {
    expect((await exit(['input', 'click', '7', 'win', 'left', '2'])).code).toBe(64)
    expect((await exit(['input', 'click', '7', 'win', '-1', '2'])).code).toBe(64)
    expect((await exit(['input', 'drag', '--steps', '0', '7', 'win', '1', '1', '2', '2'])).code).toBe(64)
    expect(await run(['list'])).toEqual({kind: 'list', json: false})
    expect(await run(['ls'])).toEqual({kind: 'list', json: false})
    expect(await run(['list', '--json'])).toEqual({kind: 'list', json: true})
    expect(await run(['doctor'])).toEqual({kind: 'doctor'})
    expect(await run(['doctor', 'win'])).toEqual({kind: 'doctor', platform: 'win'})
  })

  test('setup network takes no arguments', async () => {
    expect(await run(['setup', 'network'])).toEqual({kind: 'setup-network'})
    expect((await exit(['setup', 'network', 'win'])).code).toBe(64)
  })

  test('doctor refuses a platform that is neither mac nor win', async () => {
    const refused = await exit(['doctor', 'linux'])
    expect(refused.code).toBe(64)
    expect(refused.stderr).toContain('mac')
    expect(refused.stderr).toContain('win')
  })

  test('restart takes a PR and refuses extra arguments', async () => {
    expect(await run(['restart', '7', 'mac'])).toEqual({kind: 'restart', id: MAC_7, window: true})
    expect((await exit(['restart', '7', 'mac', '8'])).code).toBe(64)
    expect((await exit(['restart', 'x', 'mac'])).stderr).toContain("PR number must be digits, got 'x'")
    expect(await exit(['restart', '--help'])).toMatchObject({code: 0, stdout: expect.stringContaining('Softnet')})
  })

  test('restart hides the window with --headless or PR_REVIEW_VM_WINDOW=0, the same rule as up', async () => {
    expect(await run(['restart', '--headless', '7', 'mac'])).toEqual({kind: 'restart', id: MAC_7, window: false})
    expect(await run(['restart', '7', 'mac'], {PR_REVIEW_VM_WINDOW: '0'})).toMatchObject({window: false})
  })

  test('restart keeps the lease device without --mic, and --mic sets one', async () => {
    expect(await run(['restart', '7', 'mac'])).not.toHaveProperty('mic')
    expect(await run(['restart', '--mic', 'loopback', '7', 'mac'])).toEqual({kind: 'restart', id: MAC_7, window: true, mic: 'loopback'})
  })

  test('restart refuses --mic-access and --mic host on mac, naming the option and the reason', async () => {
    const access = await exit(['restart', '--mic-access', 'granted', '7', 'mac'])
    expect(access.code).toBe(64)
    expect(access.stderr).toContain('--mic-access')
    expect(access.stderr).toContain('fresh clone')
    expect(access.stderr).toContain('vm down 7 mac, then vm up 7 mac <worktree>')
    const host = await exit(['restart', '--mic', 'host', '7', 'mac'])
    expect(host.code).toBe(64)
    expect(host.stderr).toContain('--mic host')
  })

  test('vm image build help lists every mac step in order, from the step table', async () => {
    const help = await exit(['image', 'build', '--help'])
    expect(help.stdout.replaceAll(/\s+/g, ' ')).toContain(`run only the image steps that are due: ${stepNames(MAC_STEPS).join(', ')}`)
  })

  for (const command of [['up'], ['restart'], ['image', 'build'], ['image', 'provision']]) {
    test(`vm ${command.join(' ')} help points to the README exit table instead of a partial list`, async () => {
      const help = (await exit([...command, '--help'])).stdout.replaceAll(/\s+/g, ' ')
      expect(help).toContain('Exit codes: see the exit code table in tools/vm/README.md')
      expect(help).not.toContain('75 the host')
    })
  }

  test('help and version print and exit 0', async () => {
    expect(await exit(['--version'])).toMatchObject({code: 0, stdout: expect.stringMatching(/^\d+\.\d+\.\d+/)})
    expect(await exit(['--help'])).toMatchObject({code: 0, stdout: expect.stringContaining('Usage: vm')})
    expect(await exit(['record', 'start', '--help'])).toMatchObject({code: 0, stdout: expect.stringContaining('<caption>')})
  })

  test('refuses a PR that is not digits', async () => {
    const result = await exit(['down', '7; rm -rf ~', 'mac'])
    expect(result.code).toBe(64)
    expect(result.stderr).toContain("PR number must be digits, got '7; rm -rf ~'")
  })

  test('refuses missing and extra arguments with exit 64', async () => {
    expect((await exit(['up', '7', 'mac'])).code).toBe(64)
    expect((await exit(['down', '7', 'mac', '8'])).code).toBe(64)
    expect((await exit(['exec', '7'])).code).toBe(64)
  })

  test('parses vm image build without a checkout', async () => {
    expect(await run(['image', 'build', 'mac'])).toEqual({kind: 'image-build', platform: 'mac', checkout: undefined})
  })

  test('parses vm image build with a checkout', async () => {
    expect(await run(['image', 'build', 'mac', '--checkout', '/tmp/checkout'])).toEqual({kind: 'image-build', platform: 'mac', checkout: '/tmp/checkout'})
  })

  test('parses vm image provision', async () => {
    expect(await run(['image', 'provision', 'win'])).toEqual({kind: 'image-provision', platform: 'win'})
  })

  test('parses vm image grant', async () => {
    expect(await run(['image', 'grant', 'win'])).toEqual({kind: 'image-grant', platform: 'win'})
  })

  test('parses vm image approve', async () => {
    expect(await run(['image', 'approve', 'win'])).toEqual({kind: 'image-approve', platform: 'win'})
  })

  test('parses vm image signin', async () => {
    expect(await run(['image', 'signin', 'win'])).toEqual({kind: 'image-signin', platform: 'win'})
  })

  test('parses vm image audio', async () => {
    expect(await run(['image', 'audio', 'mac'])).toEqual({kind: 'image-audio', platform: 'mac'})
  })

  test('parses vm image warm with a checkout', async () => {
    expect(await run(['image', 'warm', 'mac', '/tmp/checkout'])).toEqual({kind: 'image-warm', platform: 'mac', checkout: '/tmp/checkout'})
  })

  test('vm image warm needs a checkout', async () => {
    expect((await exit(['image', 'warm', 'mac'])).code).toBe(64)
    expect((await exit(['image', 'grant'])).code).toBe(64)
  })

  test('session inject-electron takes a PR and defaults to the Electron debugging port with no url', async () => {
    expect(await run(['session', 'inject-electron', '63933', 'mac'])).toEqual({
      kind: 'session-inject-electron',
      id: {pr: 63933, platform: 'mac'},
      port: 9224,
      url: undefined
    })
  })

  test('session inject-electron takes --port and --url', async () => {
    expect(await run(['session', 'inject-electron', '63933', 'mac', '--port', '9300', '--url', 'staging'])).toEqual({
      kind: 'session-inject-electron',
      id: {pr: 63933, platform: 'mac'},
      port: 9300,
      url: 'staging'
    })
  })

  test('session inject-electron refuses a port that is not digits', async () => {
    const result = await exit(['session', 'inject-electron', '63933', 'mac', '--port', 'abc'])
    expect(result.code).toBe(64)
    expect(result.stderr).toContain("port must be 1 to 65535, got 'abc'")
  })

  test('session inject-electron refuses a port outside 1 to 65535', async () => {
    const tooHigh = await exit(['session', 'inject-electron', '63933', 'mac', '--port', '70000'])
    expect(tooHigh.code).toBe(64)
    expect(tooHigh.stderr).toContain("port must be 1 to 65535, got '70000'")
    const zero = await exit(['session', 'inject-electron', '63933', 'mac', '--port', '0'])
    expect(zero.code).toBe(64)
    expect(zero.stderr).toContain("port must be 1 to 65535, got '0'")
  })

  test('names an unknown command', async () => {
    const result = await exit(['upp', '7'])
    expect(result.code).toBe(64)
    expect(result.stderr).toContain("unknown command 'upp'")
  })
})
