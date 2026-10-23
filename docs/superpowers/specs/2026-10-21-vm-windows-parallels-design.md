# vm: Windows QA VMs on Parallels

Date: 2026-10-21. Status: revised after the builder check and the expert review, for owner approval.

## Intent

`vm` (`~/tools/vm`) runs QA for one pull request (PR) in its own macOS virtual machine (VM) on Tart. This change makes Windows a peer platform: a PR can get a Windows QA VM on Parallels Desktop, a macOS QA VM on Tart, or both at the same time, driven by two agents in parallel.

The reason: most PRs can be checked on Windows as well as on macOS, and some checks only make sense on Windows. Typical checks are the Electron app icon and theme on Windows, in-app styling, features in the Electron app and in the web app, and microphone permission behavior when a new app version installs over an old one.

`vm` stays project-neutral. Everything project-specific stays in the private project profile (see the README section "Project profile"), which lives outside this repository.

## Goals

1. One command surface for both platforms. Every command names its VM by PR and platform.
2. Windows VMs give the same QA building blocks as macOS VMs: copy a checkout, push and pull files, run commands as the desktop user, record a QA step into the same edited MP4, send real OS input, and drive a Chromium browser over the Chrome DevTools Protocol (CDP).
3. A macOS VM and a Windows VM for the same PR can run at once, each with its own lease and owner.
4. Windows clones keep the base image's Windows activation, and `vm` never runs two instances of one activation at once.
5. The Windows guest cannot read the Mac's files except its own transfer folder, cannot reach the Mac or the local network, and has no real microphone unless a person asks for one.
6. The code splits into a pure, shared core and two thin platform implementations behind one contract.

## Non-goals

- QA on real x64 Windows hardware. Windows 11 on Arm, with x64 apps under emulation, is close enough for this tool.
- Deciding which platform a PR gets, or whether a build comes from source or from a CI artifact. The caller decides (the Dev QA skill and the scheduled review). `vm` gives the building blocks.
- Activating Windows, entering product keys, or storing any license data. Activation is a one-time manual step in each base image.
- Keeping an agent from becoming `SYSTEM` inside the guest. The agent is root in the guest. The security boundary is the VM plus what the host does with bytes the guest supplies.
- Parallels running macOS, Tart running Linux, or any third platform.
- Linux hosts. `vm` stays macOS-on-Apple-silicon only.

## Anti-goals

These make the change a failure even if it works:

- A clone that loses activation, or two live instances of one activation.
- A Windows guest that can see the Mac home folder, iCloud, the clipboard, a host device it was not given, the Mac's own network services, or the local network.
- A `vm` command that reports success for a guest command that failed.
- A `vm` verb that reads or writes a host path outside `vm`'s own directories on behalf of an agent.
- Tests that assert `prlctl` or `tart` command strings or call order. Pure decisions get unit tests. Platform code gets integration tests against a real VM.
- Project names, hosts, paths, CI job names, or secret names in this repository. They belong in the private profile.
- A visible console window from `vm` itself in a Windows recording.

## Constraints

- Host: Apple silicon Mac, 64 GB of memory, 10 CPUs. The disk is nearly full (about 20 GB free on 2026-10-21). A running Windows clone grew about 5 GB in 10 minutes during the spike.
- Parallels Desktop 27 with a Pro or Business license (the `prlctl` CLI needs it). Measured on 27.0.3. `vm doctor win` enforces a minimum version (the builder sets it at the version tested), because past Parallels guest-to-host escapes needed only privileged guest code.
- macOS allows at most two macOS guests at once. That limit does not count Windows guests.
- Windows license terms: each running Windows 11 instance needs its own license. The owner does not have a license yet and plans to buy one.
- Existing callers (the scheduled PR review and the Dev QA skills, in the private repo) move to the new command surface in the same change. The same change adds the private platform-selection rules and the two-agent run (see the private addendum).
- The scheduled review runs agents under the Claude Code sandbox. `vm exec`, `vm pull`, and `vm record` are in its `excludedCommands`, so they run with full host access. `vm` itself must therefore enforce every host-path rule.

## Spike findings (Parallels 27.0.3, Windows 11 Arm build 26300)

These facts drive the Windows design. Each was measured, not assumed, unless marked.

| Topic | Finding |
|---|---|
| Linked clone | `prlctl clone --linked` refuses a suspended source. A snapshot of a suspended VM saves its full memory image (8.2 GB) |
| Copy-on-write copy | `cp -c -R` of the `.pvm` bundle takes 0.015 s and no disk space. `prlctl register` adds it. A suspended copy resumes ready for `exec` in 10 s (a Tart boot takes about 50 s). The spike registered with `--regenerate-src-uuid`, which per the man page also changes the SMBIOS product ID |
| `exec` identity | Default `prlctl exec` runs as `NT AUTHORITY\SYSTEM` in session 0: no desktop window, wrong user profile. `--current-user` runs as the desktop user, but opens a visible Windows Terminal window |
| Hidden user-session run | `SYSTEM` registers a scheduled task with an Interactive principal for the signed-in user, running `conhost.exe --headless`. The command runs as the user with no window. Output goes to a file |
| Exit codes | `prlctl exec` returns the guest exit code. Only 3 and 7 were tested |
| Argument limit | About 1 KB of arguments works. 2 KB fails with `PrlJob_GetRetCode: Invalid argument` |
| Quoting | `prlctl` joins argv into one command line. Inner quotes are lost and `%VAR%` does not expand |
| stdin and stdout | Both pass binary data intact (SHA-256 checked), but stdin moves only 1.7 MB/s and loads the host CPU |
| Shared folder | One host folder shared read-write moves 100 MB in about 4 s. `SYSTEM` reaches it by UNC path (`\\Mac\<name>`), the user also gets a drive letter. Shares can change while the VM runs |
| Default sharing | The default VM maps the Mac home (`Z:`) and iCloud (`Y:`) read-write, and shares the clipboard, apps, mounted volumes, and cloud folders. `prlctl set` turns each off, live |
| Network | Shared networking put the guest at 10.211.55.3, with the Mac at 10.211.55.2. The guest port was not reachable from the host (firewall suspected) |
| Screenshot | `prlctl capture` writes a host PNG at the guest resolution, with no cursor |
| Recording | `ffmpeg` 9 (x64 build from winget, emulated) records the desktop. `ddagrab` held about 14.6 fps at 15 requested on a 3456x2094 screen, `gdigrab` about 10.5 fps. The cursor is drawn |
| Input | `SendInput` from a user-session process moves the real cursor and clicks. The process must be DPI-aware. Coordinates are physical pixels |
| Browser | Edge with `--remote-debugging-port` answers CDP inside the guest |
| Display | The 3456x2094 size is 2x the Mac window. The man page lists `--high-resolution`, `--high-resolution-in-guest`, and `--native-scaling-in-guest` (not tested) |
| PowerShell output | The default edition (Windows PowerShell 5.1) emits CLIXML for errors unless progress is silenced, and `*>` writes UTF-16 |
| Prompts | Changing sharing makes Parallels Tools ask the user to sign out of Windows |

Not measured:

- activation behavior of copies
- microphone and camera device sharing defaults
- Chrome install on Arm, and Bun or Node in the guest
- Electron installers under emulation
- Windows Update control
- whether host reads see guest writes to a share before the file closes
- symlink creation through a share
- the guest clock after resume

## Design

### Command surface

Every command that acts on a VM takes `<pr> <platform>`. The platform words are `mac` and `win`, as a closed choice. VM names carry the platform: `pr-qa-<pr>-mac` and `pr-qa-<pr>-win`. Options go before `<pr>` on every command. On `vm exec` this is required, because everything after `<platform>` is guest command text.

| Command | Change |
|---|---|
| `vm up [--headless] [--mic none\|loopback\|host] [--mic-access prompt\|granted] <pr> <platform> <worktree>` | New platform argument. Audio options: see "Audio" |
| `vm exec [--elevated] [--script <name>] <pr> <platform> [<command-line...>]` | On Windows, the command line is PowerShell 7, run as the desktop user (see "Running commands on Windows"). `--elevated` (Windows only) runs it with the admin token, for installers. `--script` runs a `.ps1` already pushed into the VM's inbox, so agents avoid two layers of quoting |
| `vm pull <pr> <platform> <vm-path> [--to <dir>]` | Platform argument. A Windows `<vm-path>` accepts `\` and `/`, drive-letter, and UNC forms. The file name is the last segment for either separator. See "Host file rules" for `--to` |
| `vm push <pr> <platform> <name> [--to <vm-dir>]` | New. `<name>` is a file the caller already placed in the VM's host inbox (`/tmp/pr-review-qa/<vm>/inbox/`) with a sandboxed `cp`. `vm push` never reads any other host path. Without `--to`, the file goes to the guest transfer directory. stdout is exactly one line: the guest path as the desktop user sees it |
| `vm record start\|stop\|rerender\|mark\|pause\|resume <pr> <platform> ...` | Platform argument. Output files are `pr-qa-<pr>-<platform>-step-<step>.mp4`. `vm record stop` prints only the output path on stdout. Status lines go to stderr |
| `vm browser <pr> <platform>` | Platform argument |
| `vm restart [--headless] [--mic none\|loopback\|host] <pr> <platform>` | Platform argument. Without `--mic`, keeps the device recorded in the lease. `--mic-access` exits 64 here, because only a fresh clone can be trusted as "not granted" |
| `vm down <pr> <platform>` | Platform argument. Runs the teardown plan (see "Teardown") |
| `vm session inject-electron <pr> <platform> ...` | Platform argument |
| `vm image build\|provision\|grant\|approve\|signin\|warm\|audio <platform> ...` | Platform argument. Each platform accepts only its own step names (see "Image steps"). `vm image grant win` exits 64 |
| `vm list [--json]` | Shows platform, state, slot, audio device and access, and owner. `--json` is the stable format for the two-agent run |
| `vm doctor [<platform>]` | Without a platform, checks the platforms the profile enables. A named platform is checked in full, and exits 78 if the profile does not enable it |

Parse-time rules (exit 64 with a message that names the option and the reason):

- A Windows-only option (`--elevated`, `--script`) with `mac`.
- `--mic host` on `mac`, unless the builder fixes the Tart Core Audio hang that forces `--no-audio` today (`src/commands.ts`).
- The pre-change form (`vm exec 1234 'cd app'`, `vm down 1234`). The message names the new form. It never runs on a default platform.

`Command` is a discriminated union in which these options exist only on the variant that accepts them, for example `{kind: 'exec'; pr; commandLine; target: {platform: 'mac'} | {platform: 'win'; token: 'standard' | 'elevated'}}`. Illegal combinations cannot be represented after parsing.

#### Exit codes

Exit codes keep their meanings on both platforms. New and clarified rows (all go in the README table):

| Code | Meaning |
|---|---|
| 75 | The host is at a limit and a retry later can work: two macOS guests running, or every Windows slot in use. stderr names the cause and the VMs and owners holding the capacity. Callers already retry on 75 |
| 74 | Free disk below the hard floor. A retry does not help until someone frees space, so this is not 75 |
| 78 | The VM shares more than the isolation allowlist, the network rules are missing, or the profile does not enable the named platform |
| 69 | A hypervisor or its license is missing, or the Windows runner lost the command (task never started after one retry, or the guest rebooted mid-command). Never 0 |
| 125 | Windows only: the guest command exited with a code outside 0 to 124. stderr prints `vm: guest exit code <n> (0x<hex>)` |

A guest exit code from 0 to 124 passes through unchanged, as on macOS today.

#### Machine-readable output

These lines are a contract on both platforms, because the private run script parses them: `image: <versions>` from `vm up`, and lines starting with `WARNING:`. `vm up win` with no license prints "Windows is not activated" as a plain note, without `WARNING:`, because that state is expected. `WARNING:` is only for the unexpected case: the base is activated and the clone is not.

Person-facing decoration (the dim retry note in `src/proc.ts` today) is printed only when stderr is a terminal.

#### Migration

- `vm image build mac` renames `pr-qa-base` to `pr-qa-base-mac` once, if the old name exists and the new one does not. `vm up <pr> mac` exits 66 with the exact rename command if it finds only the old name.
- For one release, `<pr> mac` resolves to a running bare `pr-qa-<pr>` VM, so `exec`, `pull`, and `down` still reach VMs that were running at deploy time.
- Version 1 leases (bare names) read as mac leases. The compatibility code is deleted in a later change, only after `vm doctor` reports no bare VMs and no bare leases.
- The `vm-qa.sh` shim in the private repo is deleted in this change, because every caller moves now.

### Architecture

#### The core

The core stays pure and takes plain data in:

- argument and command parsing (`args.ts`)
- the project profile and its per-platform projection (`profile.ts`)
- VM naming: `vmName(id)` and `parseVmName(name)`, with `parseVmName` returning `{kind: 'current' | 'legacy'; id}` or nothing
- leases, slots, and admission decisions (`lease.ts`)
- the image-step planner, driven by step policy data (`image/plan.ts`)
- doctor decisions (`doctor-core.ts`)
- teardown plans
- the recording state machine (`video/cli.ts` decisions and `video/recording-state.ts`), the timeline, chip layout, and video editing (`video/core.ts`, `video/timeline.ts`, `video/render.ts`, `video/overlays.ts`)
- the Windows exit-code mapping, run-id paths, and retry rule

The core does not meet that rule today. These moves come first:

- `parseTartList` and the "tart stop" wording leave `lease.ts` for the mac platform.
- `IMAGE_STEPS` and the marker types leave `image/base-image.ts` (which imports `boot`, `chrome`, and `proc`) for a pure module. `image/plan.ts` and `doctor-core.ts` then stop loading Tart code.
- `config.ts` splits into core constants (`EXIT`, naming) and per-platform constants (`VM_BUN`, `VM_SCREEN`, guest paths).

A test walks the import graph of the core files and fails on any import of a platform module, `proc`, `boot`, or `node:child_process`.

#### The platform contract

A **platform** is everything that differs between Tart plus macOS and Parallels plus Windows. `Platform` is a record of the operations both share:

- **Hypervisor facts and actions:** list VMs with a state enum (`stopped`, `running`, `suspended`, `paused`, `transitioning`, `missing`), clone a base, start or resume (visible or headless), stop, delete
- **Guest:** run a command as the desktop user with exit code and output, push a file from the inbox, pull a file, and copy the tracked files under the profile's worktree paths
- **Capture adapter:** start a segment, check whether capture is running, stop a segment, check for the first frame, report the screen size, collect stop diagnostics. The one recorder state machine drives it on both platforms
- **Input:** perform an `OsAction` (the existing type in `video/os-input.ts`) and return the time it acted
- **Browser:** start the QA browser with CDP, and run the Playwright MCP stdio server for `vm browser`
- **Image:** the step list with each step's policy, the inputs that decide each step's marker, and each step's action
- **Doctor facts:** the platform's host checks

`WinPlatform` extends `Platform` with Windows-only operations: activation facts, isolation and network facts, and the elevated token. `main.ts` narrows on `target.platform` with an exhaustive switch. A type-level map from platform to options is the option to take if a third platform ever appears. Not now.

`main.ts` builds a registry, `Record<PlatformName, Platform>`, from the platforms the profile enables, and passes it in. Single-VM commands use one entry. Reclaim, `vm list`, and `vm doctor` iterate every entry. A platform whose hypervisor list fails is skipped with a warning that names it, and only commands for that platform fail.

Admission is one pure decider in the core, not a hypervisor field: `admit({platform, capacity, slots, vms, leases, processes, disk}) -> Admit | Refuse(reason, exitCode)`. The mac platform supplies its limit (two guests) as data, so the mac limit gets an early, clear refusal instead of a failed boot.

#### Order of work

1. Write the contract suite and run it against Tart on the current code and the current command surface.
2. Do the core moves and put the macOS code behind the contract, keeping the old command surface. The same suite passes.
3. Change argv to `<pr> <platform>` and the lease schema. The suite moves with it.
4. Add the Windows platform.

The two Windows spikes in "Spikes before building" run before step 4.

### Leases, slots, and admission

#### Leases

The lease file gets a version 2 schema, parsed with `z.discriminatedUnion('platform', ...)`:

- `{version: 2, platform: 'mac', pr, owner, audio}`
- `{version: 2, platform: 'win', pr, owner, slot, audio}`

The platform is a field, not a suffix parsed from the name. A legacy reader maps a version 1 lease (`{vm: 'pr-qa-<n>', owner}`) to a mac lease. Lease writes use a temp file plus rename, as the host image state already does. Leases and claims are keyed on `{pr, platform}`, not on name strings, so a legacy `pr-qa-12` lease matches the `pr-qa-12-mac` request.

Every VM verb (`exec`, `pull`, `push`, `record`, `browser`, `restart`, `down`), not only `up`, checks that the caller's owner matches the lease. A missing owner is allowed only when the lease has no owner either, as today for runs outside a Claude Code process tree.

#### Windows slots

- `windows.licenses` in the profile is parsed once into `WinCapacity = {kind: 'unlicensed'} | {kind: 'licensed'; count: number}` (count at least 1). Both kinds give slots: unlicensed gives one slot, licensed gives `count` slots.
- Each slot has its own base image, always named `pr-qa-base-win-<slot>`, starting at 1. Buying the first license means activating `pr-qa-base-win-1` in place. A second license adds `pr-qa-base-win-2`. No base is ever renamed.
- A slot is its own host file, `slots/win-<slot>.json`, created with exclusive create (`O_EXCL`). It holds the VM name and the owner, or no owner. A slot is held from clone to teardown, while the clone is in any state other than `missing`, including `suspended` and `paused`. A slot with no owner stays held until `vm down` or reclaim of that VM. It is never dropped the way an ownerless lease is dropped.
- The clone records its source base in its Parallels VM description, so the hypervisor list tells which slot a clone holds even if a host file is lost. A registered clone with no slot file counts as holding an unknown slot, and blocks admission until it is reclaimed.
- Every image step on base `k` takes slot `k` for its whole run. "Base running" and "clone running" are then one rule: one live instance per slot.
- `vm doctor win` reports each base's activation state and suspend age. With a licensed capacity, an unactivated base is a failed row. With no license, it is a note.

#### Admission order

`vm up` takes a host-wide admission lock (`flock` on a lock file) and, inside it, runs: claim, reclaim of abandoned VMs on every enabled platform, the disk check, the slot choice, the clone. The slot file and lease are written before the lock is released. Reclaim inside the lock first confirms the dead owner again, so a slow `vm up` cannot act on a slot another `vm up` took over.

#### Disk

- The disk decision is pure: it takes `{freeBytes, runningClones, reclaimable}` and counts the space reclaim frees. It requires free space minus a headroom per running clone (both platforms) to exceed the threshold. The numbers are the builder's call. Starting points: 10 GB threshold, 5 GB headroom per running Windows clone.
- `vm exec`, `vm push`, and `vm record start` re-check against a lower hard floor and exit 74 below it.
- `vm doctor` reports free space and, when it can, local Time Machine snapshots that hold deleted clone blocks.

#### Concurrency between platforms

- `mac`: at most two running macOS guests on the host, as today.
- `win`: the slot rule and the disk check.
- The two platforms do not limit each other.

### Host file rules

`vm` verbs run outside the agent sandbox, so `vm` enforces these:

- `vm push` reads only from the VM's inbox, `/tmp/pr-review-qa/<vm>/inbox/`. The agent fills the inbox with a sandboxed `cp`, where the sandbox's read rules apply.
- `vm pull` writes into `/tmp/pr-review-qa/` by default. `--to` is accepted only under `/tmp/pr-review-qa/` or the roots the profile lists in `hostRoots` (for example a review worktree). The target is canonicalized with `realpath`. A target under any `.git/` or `.claude/` directory, a symlink, or a non-regular existing file is refused with exit 64. This rule also applies to macOS, where `vm pull --to` can write anywhere today.
- The guest transfer share is a separate host directory, not under `/tmp/pr-review-qa/`: `~/.cache/vm/xfer/<vm>/`. The agent cannot write there. `vm` copies between the inbox, the share, and pull targets.
- Every host read or write inside the share uses `lstat` or `O_NOFOLLOW`, accepts regular files only, writes by temp file plus rename, and checks with `realpath` that the result stays under the share root. The builder measures whether a guest can create a host-visible symlink, and the rules apply either way.

### Teardown

One core plan, `teardownPlan(vm, lease, slot)`, and one platform action, `destroy(vm)`, serve `vm down`, reclaim, the `vm up` failure path, and the signal handlers of `vm up`. Each resource and its release:

| Resource | Released by |
|---|---|
| Guest tasks, recorder, browser server, input helper | Stop by run id, then a sweep of tasks with the `vm-` prefix |
| Registered clone | `prlctl stop --kill`, `prlctl delete` |
| Unregistered copy (`<vm>.pvm.partial-*`) | Deleted. Reclaim also sweeps the clone directory for unregistered `pr-qa-*-win.pvm*` bundles with no live lease |
| Host transfer share and inbox | Deleted |
| Host fonts and the per-VM pull directory | Deleted after the clone is gone. Kept when the clone cannot be deleted. `<vm>-image.txt` and `<vm>-video` stay |
| Slot file | Deleted after the clone is gone |
| Lease | Deleted last |

`vm up` installs SIGINT, SIGTERM, and SIGHUP handlers that run this plan for whatever it acquired. A refusal (isolation, network, disk) runs it too.

### Testing

- **Pure core:** unit tests with plain data, as today. Named cases:
  - `vmName` and `parseVmName` round trip, including legacy names and base names (which never parse as a QA VM)
  - lease parsing: version 1, version 2 mac, version 2 win, a mixed set for one PR
  - admission: the mac limit, Windows slots for unlicensed, one, and several licenses, a slot held by a dead owner, a clone with no slot file, a suspended clone, and the reverse case of an image step while a clone runs
  - the disk decision at, below, and above the threshold, with reclaimable space
  - the Windows exit-code mapping at 0, 124, 125, 255, 256, 1603, 3010, -1, and 0xC0000005
  - the output tailer: for any chunking of a file, the emitted bytes equal the final file, and a split UTF-8 character stays intact (a seeded random-chunk loop)
  - the retry rule: retry only when the run never started
  - the isolation check as a parse of `prlctl list -i` output into a share and device set, then an allowlist decision
  - the step planner over each platform's step policy table
  - doctor rows for enabled and disabled platforms
  - the per-platform profile projection
  - the platform choice and the two-report merge in the private scheduled review (cases in the addendum)
  - parse errors: Windows-only options with `mac`, `--mic-access` on `restart`, the pre-change forms, and `exec` option order
- **No tests of wrapper text as a string.** A pure test of the Windows wrapper checks properties only: the user's text appears verbatim inside the literal, and it is never interpolated into the prelude. The existing exact-string test of `inputShimScript` (`src/worktree.test.ts`) is rewritten to properties too.
- **Contract suite:** the same behaviors against each platform, against a real VM. Cases:
  - up and down, with down leaving no VM, bundle, share, slot, or lease, and free disk back within a tolerance
  - exec exit codes 0, 3, 255, 256, 1603, a terminating error, a failed last native command, and `cmd /c exit 3; Write-Output ok`
  - binary stdout and binary stdin with hash checks, empty stdin, and a prompt with no stdin that fails fast instead of hanging
  - a quoting corpus: single and double quotes, `%VAR%`, `$env:X`, non-ASCII and emoji text, a newline, and more than 2 KB of text, arriving byte-exact
  - output: UTF-8 with no BOM and no NUL bytes, the CRLF rule, no `#< CLIXML` on stderr
  - `| head -1` gives 141 and leaves no task or process. SIGINT during `Start-Sleep 600` leaves no task or process
  - two concurrent `vm exec` calls on one VM each get their own output and exit code
  - push and pull round trip with a hash check, and refused `--to` targets
  - record a short step, render it, and check the MP4 stream, duration against wall time, frame rate, and marks inside the duration. Force the capture fallback once. Kill the recorder mid-segment, then render
  - the guest clock within one second of the host right after `up`
  - isolation refusal after an extra share is added to a suspended copy, and the network rule check
  - slot refusal with exit 75, naming the holder
  - mac and win `up` for the same PR in parallel: two leases, neither blocks the other, record outputs do not collide
  - the anti-goals: the guest sees only the transfer share (`Get-PSDrive`, `net use`, `Test-Path` on `\\Mac\` home), cannot reach the Mac's address or a private range, has no window from `vm` during an exec, and still has the suspended desktop session after `up` (logon time before resume)
  - before a license exists: the clone's SMBIOS UUID, serial, and MAC match the base. After: the clone's activation matches the base
  - after `vm restart win` with automatic sign-in, exec still works (the session is found at run time, not assumed to be 2)
- **Running the suite:** it has its own package script, so `bun test` stays fast. It uses a reserved PR number, refuses to start when a real lease exists for a name it would use, and always runs `down` at the end. Each skip names its reason: hypervisor missing, base missing, base not suspended, disk below threshold, slot busy, or the mac limit reached. `VM_CONTRACT_REQUIRED=1` turns every skip into a failure, for the run before a merge.

### Windows platform

#### Spikes before building

1. **Exec channel.** Test whether a GUI-subsystem launcher (a Bun executable compiled with `--windows-hide-console`) started by `prlctl exec --current-user` gets no window and still passes stdin, stdout, and the exit code. If it does, the standard-token path uses it, and the scheduled-task runner exists only for `--elevated`. If not, every exec uses the task runner below. Also measure whether host reads of a share file see guest writes before the file closes. If they do, the host tails output files directly. Otherwise the guest relays bytes.
2. **Browser channel.** Build the `vm browser` transport first (see "Browser"). Its first test: one short JSON-RPC line arrives and its reply returns within a bound, and host EOF makes the guest server exit.

#### Base image and clones

- The base images are Parallels VMs named `pr-qa-base-win-<slot>`, each kept **suspended** at the signed-in desktop.
- Clone recipe, to be confirmed by the builder: under the base's shared lock, `cp -c -R` the base bundle to `<vm>.pvm.partial-<pid>`, set the VM name in the copy's config, rename the copy to `<vm>.pvm` (failing if that exists), then `prlctl register` **without** `--regenerate-src-uuid`, so Parallels gives a new VM ID and the SMBIOS identity stays the base's. Set the network MAC to the base's (`--device-set net0 --mac`). Import the TPM key if the new VM ID loses TPM state (`--tpm-key`). After the copy, check the base state again and discard the copy if it changed. Address the clone by UUID after registration.
- The builder confirms this keeps activation once a license exists (activate a base, clone it, check "activated") and records the result in the README. If it does not, the fallback is to keep the base bundle unregistered except during `vm image` steps, and register each clone with the base's full identity. The slot owns the registration state in that case, and reclaim re-registers the base.
- Image steps take the base's exclusive lock. `vm up` copies under the shared lock.

#### Running commands on Windows

Every `vm exec` gets a random run id. The task name, script, stdin, stdout, stderr, status, and exit files all derive from it, under `runs/<run-id>/` in the share. That makes concurrent calls on one VM safe.

The command runs in PowerShell 7 (`pwsh`, Arm64, version pinned by `provision` and recorded in its marker), never in Windows PowerShell 5.1:

1. The host writes `runs/<run-id>/cmd.ps1` as UTF-8 with a BOM: a fixed prelude, the agent's text verbatim, and a fixed postlude.
   - Prelude: `$ProgressPreference = 'SilentlyContinue'`, `$ErrorActionPreference = 'Continue'` (zsh-like: a failing command does not end the script), UTF-8 for `[Console]::OutputEncoding`, `[Console]::InputEncoding`, and `$OutputEncoding`, then `Set-Location -LiteralPath '<worktree>' -ErrorAction Stop`, exiting with a distinct code if it fails. The worktree is a platform constant (`C:\Users\<qa-user>\wt`), not a profile value.
   - Postlude: the last statement's status decides, and an explicit `exit N` in the agent's text wins: `$ok = $?; if ($ok) { exit 0 } elseif ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }`.
   - With `--script <name>`, the agent's text is replaced by a call to that pushed file.
2. The host starts a fixed launcher installed in the image, through a short `prlctl exec` whose only arguments are the launcher path and the run id. No command text goes through `prlctl` argv.
3. The launcher starts `pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -File cmd.ps1` with process-level standard handles: stdin from `stdin` or `NUL`, stdout and stderr to their files. The command runs inside a Job object with kill-on-close, so killing the job ends every descendant. The task's working directory is set too.
4. On the task path (`--elevated`, or every exec if spike 1 fails), the launcher registers a one-shot scheduled task for the desktop user with an Interactive principal, with these settings set explicitly: allow start on batteries, do not stop on batteries, no execution time limit (the host enforces deadlines), and parallel instances. The run level is highest for `--elevated`, limited otherwise. The session is found at run time.
5. The wrapper writes `started` to the status file when it begins, and its full exit code to the exit file (temp file plus rename) as its last action. The exit file is the only completion signal. `LastTaskResult` is never read. A start timeout covers a task that never starts.
6. Output reaches the host as raw bytes: read directly from the share files, or relayed as bytes by the launcher, per spike 1. Never through a PowerShell pipeline.

Rules on the host side:

- **Exit code:** see "Exit codes".
- **stdin:** read to EOF on the host before the guest command starts, and written to the stdin file. When the host stdin carries no data, the guest gets `NUL`. stdin does not stream on Windows. This is documented.
- **stdout bytes:** UTF-8 without a BOM. CRLF line endings pass through unchanged, because the stream stays binary-clean. This is documented.
- **Terminal output:** when host stdout or stderr is a terminal, `vm exec` removes ESC, C1, and C0 control bytes except tab, newline, and carriage return from guest output. When it is not a terminal, bytes pass through unchanged. Every `vm` message that quotes guest text is sanitized always.
- **Cancellation:** on SIGINT, SIGTERM, SIGHUP, or a closed host reader, `vm exec` runs a second short `SYSTEM` exec that stops the run id's task and closes its job, then exits 141 on a closed pipe or re-raises the signal. The launcher also ends the job when its own parent goes away.
- **Retry:** one retry, only when the status file has no `started` record. The launcher refuses a run id that already has a task or status file, so a retry can never run the command twice. `started` with no exit file after the task ends (a reboot or a lost runner) exits 69.
- **Sweep:** each `vm exec` start removes `vm-` tasks whose run has an exit file or is older than a bound.
- **Not on Windows:** the zsh network probe that macOS runs after a failed exec.

Image steps that need `SYSTEM` use a separate internal path, and agents never get it through `vm exec`. That is a matter of keeping the agent surface small, not a security boundary (see "Non-goals"). An app started from an `--elevated` command runs elevated, so callers start the app under QA without `--elevated`, and installers run with flags that suppress the launch after install.

#### Files

- The checkout copy: the host builds a tar of the tracked files (`git ls-files --recurse-submodules -z`, `tar -n`, with `COPYFILE_DISABLE=1` so no `._` files appear) into the share, and the guest extracts it into the worktree as the desktop user with Windows `git` and `bsdtar` from `provision`. The image turns on long paths. Symlinks, reserved names, case-only collisions, and paths over 260 characters fail the copy with a message that names the file.
- `vm push` and `vm pull` follow "Host file rules". Single files can also go over `prlctl exec` stdin and stdout, which the spike showed byte-exact. The builder picks per size.
- Secrets never use the file channel. Image steps that need secrets (warm installs) send them over `prlctl exec` stdin to the `SYSTEM` path, which writes them to a file outside the share readable only by the QA user and deletes it when the step ends. After `warm`, a check confirms no secret value remains in the user profile or the package manager config.

The spike saw a Parallels Tools "sign out of Windows" prompt after a sharing change. Signing out discards the suspended desktop, and the prompt lands in recordings. The builder measures which change triggers it, and whether setting the share on the copy before resume avoids it. Preference order:

1. A per-VM share with no prompt.
2. One fixed share root, set once in each base image, outside `/tmp`, with one subfolder per VM. Guests can then read and write each other's transfer files. With unpredictable run ids and the host file rules this is acceptable for one owner's QA guests, and with one license only one guest runs.
3. Never: a prompt that a person must answer on every `vm up`.

#### Isolation and network

- `vm up win` applies the isolation settings to the registered copy **while it is still suspended**, then reads back the effective configuration (`prlctl list -i`) and checks it against an allowlist. The allowlist names the one transfer share and the devices the audio options ask for. Anything else that is enabled fails the check, including a setting a Parallels update adds: predefined host shares, the shared profile, guest-to-host shares, shared applications, SmartMount, clipboard, cloud, camera, microphone, USB auto-connect, printers, Bluetooth, location, and drag and drop. A failed check deletes the copy without resuming it and exits 78. The same check runs on `vm restart win` and in `vm doctor win`. The builder evaluates `--isolate-vm on` as the single switch, if it keeps the transfer share.
- **Network:** the guest reaches the internet (QA needs staging), but not the Mac or the local network. Host `pf` rules, in their own anchor on the Parallels shared-network bridge, drop guest traffic to the Mac's own addresses and to private ranges (RFC 1918, link-local, and their IPv6 equivalents), except DNS and DHCP to the Parallels gateway. A guest firewall does not count, because the agent is root in the guest. Installing the anchor needs root once (`vm setup network`, run by a person). `vm doctor win` checks that the anchor is loaded, and `vm up win` refuses with 78 when it is not. This matches what Softnet gives macOS guests.

#### Recording

- One recorder state machine for both platforms. The Windows capture adapter runs `ffmpeg` with `ddagrab`, falling back to `gdigrab` when `ddagrab` fails. The fallback is a pure, unit-tested decision.
- `ffmpeg` runs with `-nostats -hide_banner -loglevel warning`, logs to a file, and has a stdin pipe the recorder keeps open. Stop writes `q`. Segments use a container that survives a crash (Matroska or fragmented MP4), with wall-clock timestamps.
- The recording contract is named in the README: segment container and file name pattern, codec, frame rate field, the `recording.json` schema, and the clock for timestamps. Today the host collects only `segment-<n>.mov`, so the pattern becomes per platform data.
- The recorder takes one wall-clock anchor and monotonic offsets, so a clock step mid-recording cannot split the timeline. `vm up win` waits until the guest clock is within one second of the host before it reports ready.
- The recorder measures capture lag on Windows, as `render.ts` needs it.
- The `prompts` step turns off display sleep, the screen saver, and lock on resume, so capture never sees a locked or black screen.

#### Input

- The input backend performs an `OsAction` with `SendInput`, as a DPI-aware process in the user session, and returns the time it acted. `KEYEVENTF_UNICODE` types any character, so the macOS US-layout limit and the System Events chord path are not ported.
- The Playwright MCP proxy and the CDP driver shim keep calling `performOs`, so only the backend changes.

#### Guest tools

`vm`'s own guest tools (launcher, recorder, input backend, browser relay) are Bun executables compiled on the host for `bun-windows-arm64` with `--windows-hide-console`, or Bun in the guest if the builder finds compiled executables unworkable. Node is installed for the Playwright MCP server. `vm up` copies the current tools into each clone, as macOS does with the video tools, so the host owns their version and an old image cannot run an old protocol.

#### Browser

- The QA browser is Chrome, installed in the image, started in the user session with a fixed profile directory and a CDP port. If Chrome on Windows on Arm blocks the work, Edge is the fallback, and the builder records why.
- `vm browser <pr> win` runs the Playwright MCP stdio server in the guest as the desktop user, attached to that CDP port. The Chrome policy (media origins from the profile, startup page, prompts off) is written as Windows policy registry values.
- The transport is a byte pipe at every hop: a pipe or a socket, never a console, ConPTY, or PowerShell pipeline. The server's stdio binds directly to the pipe. Nothing in the relay writes to stdout. The server's stderr goes to a guest log file. Host EOF and host signals end the guest server. The host end opens no host path named in a guest message and puts no guest text in `prlctl` argv. The candidate shape: a `SYSTEM`-side relay over `prlctl exec` stdio to a user-session server over a local named pipe. A resident session agent that serves exec, input, and the browser over one channel is the alternative the builder can take if spike 1 favors it.

#### Audio

The default on both platforms is no microphone: no device connected, and the OS microphone and camera permissions at their fresh-user defaults.

- `--mic none|loopback|host` picks the connected device. `none` is the default. `loopback` connects a virtual loopback device (BlackHole on macOS, a virtual audio cable driver on Windows, chosen by the builder), so capture works with no room audio. `host` connects the real Mac microphone.
- `--mic-access prompt|granted` sets the OS permission. `prompt` is the default. The permission-upgrade check uses `--mic loopback --mic-access prompt`: a device present, permission not granted. `granted` runs on the new clone.
- `--mic host` is for a person doing manual QA. Three layers keep scheduled agents from using it: `vm up` and `vm restart` stay off the agent allowlist (the run script owns them), the allowlist denies `*--mic host*` and `*--mic=host*`, and `vm` itself exits 69 for `--mic host` unless stdin is a terminal.
- `vm image audio <platform>` installs the loopback driver in the base and leaves it disconnected. `vm image build` runs it as a planner step. `vm up --mic loopback` only connects it.
- The lease records `mic` and `access`. `vm list` shows them. `vm doctor <platform>` shows one row, "loopback driver in base", with the fix `vm image audio <platform>`.
- This changes macOS too: the `grant` step stops pre-granting the microphone. Callers that need today's behavior pass `--mic loopback --mic-access granted`. The private scheduled review does this for mac runs.

#### Windows image steps

`vm image build win` runs only the steps that are due. Each platform supplies its step list as data: `{step, rerun: 'when-due' | 'always', maxAgeDays?, needsCheckout?, invalidatesLater?}`. The planner is generic over that table, so a Windows step never inherits a macOS rule by name.

| Step | Does |
|---|---|
| `provision` | Installs pinned `pwsh` 7, `git`, `bsdtar`, `ffmpeg`, Chrome, Node, and the launcher. Copies the profile's provision files to the user profile. Turns on long paths. Invalidates later steps |
| `isolate` | Applies and checks the isolation allowlist (see "Isolation and network") |
| `display` | Sets `--high-resolution off`, fixes the guest screen at 1680x1050 at 100% scale, and keeps Parallels Tools from resizing it |
| `logon` | Turns on automatic sign-in for the local QA account, so a reboot brings the desktop session back with no person. The password is random per base build, nobody types or reuses it, it lives only in the image, and the account has no network logon. The builder prefers LSA secret storage over the plain registry value |
| `prompts` | Turns off notifications, tips, suggestions, display sleep, the screen saver, and lock on resume. Disables Windows Update by policy and service, not by a pause that expires (the GitHub `actions/runner-images` `Configure-System.ps1` recipe covers updates, maintenance, defrag, and SysMain). Sets `--tools-autoupdate no` and `--pause-idle off` |
| `audio` | Installs the loopback driver, disconnected |
| `signin` | Restores or guides the Google session in the QA Chrome, as on macOS. Always due |
| `warm` | Fills package caches from a checkout with the profile's Windows warm installs. Needs a checkout |

The Windows `approve` step is gone: microphone access is now per clone (see "Audio"). The step order is the table order. macOS runs `warm` before `signin`. On Windows the order between them does not matter, and the builder can match macOS.

Base state rules for image steps:

- Each step first takes a copy-on-write copy of the base bundle (cheap, per the spike). On failure or interrupt, the copy is restored instead of suspending a half-applied desktop.
- Before suspending, a pure quiescence check over the guest's process and task list must pass: no `vm-` tasks, no `ffmpeg`, no share other than the base's own, no installer, and only the expected Chrome. A failed check refuses to suspend and reports the reason.
- The host image state is keyed by base image name (`{bases: {"pr-qa-base-mac": {...}, "pr-qa-base-win-1": {...}}}`), so bases never overwrite each other's markers or Google session state. Step markers live per base.
- Image steps never enter a product key and never change activation.
- Image steps that need a person (Google sign-in, any prompt a script cannot answer) check for a terminal first and exit 69 without one, as on macOS.

### Profile changes

| Key | Default | Does |
|---|---|---|
| `platforms` | `{mac: {}}` | Which platforms the project uses, as a keyed object. A key's presence enables the platform, and at least one key must exist. `win` takes `{licenses?: number}` (default `0`) |
| `hostRoots` | `[]` | Extra host directories `vm pull --to` may write into |
| `inputShims`, `provision.files` | as today | Each entry can be a path or `{path, platforms}` with a non-empty list. A bare entry applies to every enabled platform |
| `warm.installs` | as today | An entry with no `platforms` list applies to `mac` only, because its `command` is zsh text. A Windows entry names `platforms: ["win"]` and a PowerShell `command`. The Windows warm script checks `$LASTEXITCODE` after each install |
| `chrome.mediaOrigins` | as today | Applies to both platforms |

`provision.files[].guest` is relative to the guest user's home on both platforms.

`profileFor(profile, platform)` is the one pure projection at the boundary. It filters every list and drops the `platforms` fields, so platform code never sees another platform's entries. `vm up <pr> win` exits 78 when the profile does not enable `win`. Windows `vm exec` does not read the profile, so a bad profile still cannot break `exec` or `record`.

A per-platform override of `worktree.paths` and `fonts` is not added now.

### Pre-existing fixes this change carries

- `FONTS_DIR` is host-wide and every `vm up` deletes it, so in a two-agent run one `vm up` can delete fonts while the other agent renders. The fonts directory becomes per VM and is passed to the render.
- The macOS exec prefix `cd ~/wt && <cmd>` runs the rest of `a; b` in `$HOME` when the `cd` fails. It becomes `cd ~/wt || exit <code>` followed by a newline.
- The dim retry note is printed only on a terminal.
- `vm pull --to` follows "Host file rules" on macOS too.

## The private side

The owner's project profile and its Windows specifics stay in a private repository, with a private addendum to this spec. The callers that move to the new command surface are also private.

## Left to the builder

- Confirming the clone recipe keeps activation, and the fallback if it does not.
- The two spikes, and the choices they decide (exec channel, output path, browser transport).
- The disk numbers and the minimum Parallels version.
- The Windows loopback audio driver.
- Whether `--isolate-vm on` replaces the individual sharing switches.
- Whether a share set before resume avoids the sign-out prompt.

## Decisions log

- Owner, 2026-10-21: no microphone by default on both platforms. Device and permission are separate options, and a virtual loopback device is easy to turn on. (This reverses the earlier "granted by default".)
- Owner: the guest is blocked from the Mac and the local network by host `pf` rules.
- Owner: a full Windows slot exits 75.
- Owner: this change includes the private platform-selection rules and the two-agent run.
- My calls, from the builder check and the review:
  - one base per slot, always numbered
  - standard token by default, with `vm exec --elevated`
  - automatic sign-in
  - the share preference order
  - a user-session browser server over a byte pipe
  - `vm push` reads only an inbox, and `vm pull --to` is limited to allowed roots
  - exit codes 74, 78, 69, and 125 as above
  - PowerShell 7 pinned
  - macOS `grant` stops pre-granting the microphone

The owner has not bought a license yet. The design works before and after the purchase.
