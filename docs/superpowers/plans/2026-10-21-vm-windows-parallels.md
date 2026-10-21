# vm Platform Foundation (Plan 1 of 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `vm` platform-shaped on macOS: one shared pure core, the Tart code behind an `IPlatform` interface, the `<pr> <platform>` command surface, lease v2, admission, host file rules, audio options, and the profile changes. The Windows platform is Plan 2. Plan 2 is written after the two spikes in the spec run.

**Architecture:** Functional core, imperative shell. The core (`args`, `naming`, `lease`, `admission`, `teardown`, `host-paths`, `image/steps`, `image/plan`, `doctor-core`, `profile`) takes plain data and returns decisions. `src/platform/mac/` holds every Tart, Softnet, and macOS guest operation behind `IPlatform`. `main.ts` builds a registry from the profile and narrows on the platform name. A contract suite runs the same CLI behaviors against a real Tart VM before, during, and after the refactor.

**Tech Stack:** Bun (minimum 1.2.0), TypeScript 5.9.3, `@commander-js/extra-typings` 15.0.0, zod 3.25.76, `bun test`. Tart and Softnet on the host.

**Spec:** `~/docs/superpowers/specs/2026-10-21-vm-windows-parallels-design.md` (approved 2026-10-21). Read it before each task. The private addendum and the private caller plan live in config-gl: `~/.claude/local/vm/docs/specs/2026-10-21-vm-windows-profile.md` and `~/.claude/local/vm/docs/plans/2026-10-21-vm-windows-callers.md`.

## Global Constraints

- Code lives in `~/tools/vm`. That directory is tracked by the public dotfiles bare repo. Commit with `config commit -m "<msg>" -- <home-relative paths>`. Never `config add -A`, never `-f`, never `--no-verify`.
- No project names, hosts, paths, CI job names, or secret names in `~/tools/vm` or in this plan. They go in the private profile and the private plan.
- Exit codes: `EXIT = {usage: 64, noInput: 66, unavailable: 69, inUse: 73, ioErr: 74, tempFail: 75, config: 78}` plus `GUEST_CODE_OUT_OF_RANGE = 125` (Windows only, Plan 2). Every new refusal uses one of these, per the spec "Exit codes" table.
- Platform words are exactly `mac` and `win`. VM names are `pr-qa-<pr>-mac` and `pr-qa-<pr>-win`. Bases are `pr-qa-base-mac` and `pr-qa-base-win-<slot>` (slot from 1).
- Options go before `<pr>` on every command.
- No test asserts a `tart`, `prlctl`, or shell command string, or call order. Pure decisions get unit tests. Platform code gets the contract suite.
- No TypeScript `!` non-null assertion in production code. No single-letter names except numeric loop indices and math values. No `as any`, no `as unknown as`. No linter suppressions.
- No comments unless the why is non-obvious. Match the surrounding style: no semicolons, single quotes, `{a, b}` braces without spaces, 2-space indent.
- `bun run check` and `bun run test` pass at the end of every task. The contract suite (`bun run contract`) passes at the end of Tasks 1, 3, 7, and 15.
- Never stop, delete, or reclaim a VM that belongs to another live session. The contract suite uses only its reserved PR number.
- `vm up <pr> win` and every other `win` verb in this plan exit 69 with `the win platform is not available in this build`. Plan 2 replaces that.

## Review Focus

1. **A VM running at deploy time.** A bare `pr-qa-1234` VM and a v1 lease exist when the new code lands. `vm exec 1234 mac ...` and `vm down 1234 mac` must reach that VM, and reclaim must not treat it as abandoned. Test in Task 6 and Task 12.
2. **Two `vm up` calls at once.** Two processes race for the second macOS slot or the same PR. Exactly one wins, the loser exits 75 or 73 with the holder named, and no lease is half written. Test in Task 9.
3. **A `--to` target that is a symlink, or under `.git/` or `.claude/`, reached through a `..` or a symlinked parent.** `vm pull` refuses it with 64 after `realpath`. Test in Task 10.
4. **Old argv from a script nobody updated.** `vm exec 1234 'cd app'` must exit 64 and name the new form, never run on a default platform. `vm exec 1234 mac --elevated ls` must pass `--elevated` through as guest text on mac, not as an option. Test in Task 7.
5. **Interrupt during `vm up`.** SIGINT after the clone and before the lease write leaves no clone, no lease, and no admission lock. Test in Task 11 (pure plan) and Task 15 (contract case).

---

### Task 1: Contract suite on the current CLI

**Files:**
- Create: `contract/harness.ts`, `contract/mac.contract.ts`
- Modify: `package.json` (add `"contract": "bun test ./contract --timeout 600000"`), `tsconfig.json` (include `contract`)

**Interfaces:**
- Produces: `contract/harness.ts` exports
  - `const CONTRACT_PR = 990001`
  - `type Target = {platform: 'mac' | 'win'}`
  - `vmArgs(verb: string, target: Target, rest: string[]): string[]`. Today it returns `[verb, String(CONTRACT_PR), ...rest]` and ignores the platform. Task 7 changes only this function.
  - `runVm(args: string[], options?: {stdin?: Uint8Array}): Promise<{code: number; stdout: Uint8Array; stderr: string}>` runs `bin/vm`.
  - `skipUnless(target: Target): string | undefined` returns a skip reason: `hypervisor missing`, `base missing`, `disk below threshold`, `mac limit reached`, or a real lease exists for the reserved name. With `VM_CONTRACT_REQUIRED=1`, a reason throws instead.
  - `withVm(target, body)` runs `up`, the body, and `down` in a `finally`.

- [ ] **Step 1: Write the contract cases** in `contract/mac.contract.ts`, each through `vmArgs`:
  - up then down: after down, `tart list` has no `pr-qa-990001*` VM and the lease directory has no file for it.
  - exec exit codes: `exit 0`, `exit 3`, `exit 255` give 0, 3, 255.
  - binary stdout: `head -c 65536 /dev/urandom | tee /tmp/b | shasum -a 256` hash equals the SHA-256 of the received stdout bytes. Binary stdin: send 1 MB of random bytes, guest `shasum -a 256` matches.
  - empty stdin: `cat` with no stdin exits 0 with empty stdout.
  - quoting corpus arrives byte-exact through `printf %s`: single and double quotes, `$HOME`, `%VAR%`, non-ASCII, an emoji, a newline, and 3 KB of text.
  - `vm exec ... 'yes' | head -1` exits 141 and no `yes` process remains in the guest.
  - pull round trip: write a file in the guest, `vm pull` it, hashes match.
  - record a 3-second step, stop, check the MP4 with `ffprobe`: one video stream, duration within 1 s of wall time.
- [ ] **Step 2: Run** `bun run contract`. Expected: all pass on the current code, or skip with a named reason. Fix the harness, not the product, if a case fails because of the harness. If a case fails because of the product, stop and report it.
- [ ] **Step 3: Run** `VM_CONTRACT_REQUIRED=1 bun run contract`. Expected: PASS (no skips on this host).
- [ ] **Step 4: Commit** `config commit -m "vm: add the contract suite against Tart" -- tools/vm/contract tools/vm/package.json tools/vm/tsconfig.json`

### Task 2: Core moves and the import-graph test

**Files:**
- Create: `src/core-imports.test.ts`, `src/image/steps.ts`, `src/platform/mac/constants.ts`, `src/platform/mac/tart.ts`
- Modify: `src/config.ts`, `src/lease.ts`, `src/image/base-image.ts`, `src/image/plan.ts`, `src/doctor-core.ts`, every importer of a moved name

**Interfaces:**
- Produces:
  - `src/image/steps.ts`: `ImageStep`, `IMAGE_STEPS`, the marker types, and `parseMarkerListing`. No imports outside `src/image/steps.ts`, `src/config.ts`, `zod`.
  - `src/platform/mac/tart.ts`: `parseTartList(text: string): Vm[]` (moved from `lease.ts`).
  - `src/platform/mac/constants.ts`: `VM_BUN`, `VM_SCREEN`, `VM_VIDEO_TOOLS`, `VM_TOOL_FILES`, `GUEST_DIR`, `VM_GUEST_TOOLS`, `CHROME_PORT`, `ELECTRON_PORT`.
  - `src/config.ts` keeps `EXIT`, `PULL_DIR`, `LEASE_DIR`, `VIDEO_DIR`, `SESSION_FILE`, `IMAGE_STATE_FILE`, and adds `ioErr: 74` to `EXIT`.
  - `CORE_FILES` constant in the test: `src/args.ts`, `src/naming.ts` (Task 5), `src/lease.ts`, `src/admission.ts` (Task 9), `src/teardown.ts` (Task 11), `src/host-paths.ts` (Task 10), `src/profile-core.ts` (Task 13), `src/image/steps.ts`, `src/image/plan.ts`, `src/doctor-core.ts`, `video/cli-core.ts` if Task 14 extracts it, `video/core.ts`, `video/timeline.ts`, `video/render.ts`, `video/overlays.ts`, `video/recording-state.ts`. Files that do not exist yet are skipped by the test until they exist.

- [ ] **Step 1: Write the failing test** `core files never import platform code`: walk each core file's static imports transitively (parse `import ... from '...'` and `export ... from '...'` with a regex over the source) and fail on any path under `src/platform/`, `src/proc.ts`, `src/boot.ts`, `src/leases.ts`, `src/commands.ts`, or `node:child_process`. The message names the core file and the import chain.
- [ ] **Step 2: Run** `bun test src/core-imports.test.ts`. Expected: FAIL naming `src/image/plan.ts -> src/image/base-image.ts -> src/boot.ts` and `src/lease.ts` (Tart parsing).
- [ ] **Step 3: Move** the names listed above. `src/profile.ts` reads files and throws `VmError`, so split it: the schema, `parseProfile`, `expandHome`, and `resolveProfilePath` go to `src/profile-core.ts`, and `loadProfile`/`profileStatus` stay in `src/profile.ts`. `VmError` moves from `proc.ts` to `src/errors.ts` (pure) and `proc.ts` re-exports nothing: update importers.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS, including the new test.
- [ ] **Step 5: Run** `bun run contract`. Expected: PASS.
- [ ] **Step 6: Commit** `config commit -m "vm: move platform code out of the core and test the import graph" -- tools/vm/src tools/vm/video`

### Task 3: The `IPlatform` interface and the mac platform behind it

**Files:**
- Create: `src/vm-types.ts` (core), `src/platform/types.ts`, `src/platform/mac/index.ts`, `src/platform/mac/hypervisor.ts`, `src/platform/mac/guest.ts`, `src/platform/mac/capture.ts`, `src/platform/registry.ts`, `src/platform/registry.test.ts`
- Modify: `src/commands.ts` (callers go through `IPlatform`), `src/main.ts`, `src/leases.ts`, `src/doctor.ts`, `src/core-imports.test.ts` (add `src/vm-types.ts` to `CORE_FILES`)

**Interfaces:**
- Consumes: Task 2 module layout.
- Produces `src/vm-types.ts`. These are data, so they live in the core, and core files import them:

```ts
export type VmState = 'stopped' | 'running' | 'suspended' | 'paused' | 'transitioning' | 'missing'
export type HypervisorVm = {name: string; state: VmState; source?: string}
export type GuestRun = {code: number; stdoutClosed: boolean}
export type GuestCommand = {commandLine: string; cwd: 'checkout' | 'home'; stdinPiped: boolean}
export type Capacity = {kind: 'guests'; max: number} | {kind: 'slots'}
export type PlatformFacts = {platform: 'mac'; facts: HostFacts}
```

`PlatformName` lives here until Task 5 moves it to `src/naming.ts`. `HostFacts` moves here from `src/doctor-core.ts` if it is not already pure data there. `PlatformFacts` is the union Task 16 consumes. It gains a `win` variant in Plan 2.

- Produces `src/platform/types.ts`. These are the shell boundary. Only shell files import them. Each interface uses the `I` prefix:

```ts
export interface IHypervisor {
  listVms(): HypervisorVm[]
  clone(base: string, vm: string): void
  start(vm: string, options: {window: boolean}): void
  stop(vm: string): void
  destroy(vm: string): void
}
export interface IGuest {
  exec(vm: string, command: GuestCommand): Promise<GuestRun>
  push(vm: string, hostFile: string, guestDir: string | undefined): string
  pull(vm: string, guestPath: string, hostFile: string): void
  copyCheckout(vm: string, checkout: string, paths: readonly string[]): void
  performOs(vm: string, action: OsAction): Promise<number>
  browser(vm: string): Promise<number>
}
export interface ICapture { /* the operations video/cli.ts and src/recorder.ts call today */ }
export interface IImageBuilder {
  steps: readonly StepPolicy[]
}
export interface IPlatform {
  name: PlatformName
  capacity: Capacity
  hypervisor: IHypervisor
  guest: IGuest
  capture: ICapture
  image: IImageBuilder
  doctorFacts(): PlatformFacts
}
```

`ICapture` holds the operations `video/cli.ts` and `src/recorder.ts` call today (start segment, is running, stop segment, first frame seen, screen size, stop diagnostics) with the signatures they already have. `StepPolicy` is a placeholder `{step: string}` until Task 12 defines it.

Amended after the Task 3 implementer's report (C1 to C6): `IGuest` adds `prepare(vm, setup: GuestSetup): void` (the mac post-boot sequence, with `GuestSetup` as plain data the shell builds from the profile), `sync(vm): void`, and `explainExecFailure(vm): string | undefined` (the network probe). There is no raw-string `query` on the interface: the captured-output helper stays private to `src/platform/mac/`. `IPlatform.capture: ICapture` becomes `recorder: IRecorder`, the host-side recorder control (`start(vm, step, caption)`, `stop(vm)`, `pause(vm, reason)`, `resume(vm)`, `mark(vm, kind, text)`, `segmentPattern`), with argv passed as data and no shell quoting. The guest-side capture adapter (what `video/cli.ts` runs inside the VM) is not part of `IPlatform`. It gets its own interface when `video/cli-core.ts` is extracted. `IHypervisor.stop` returns `{ok: true} | {ok: false; detail: string}`. `start` options gain `network: 'isolated' | 'shared'`. `listVms` returns every VM including bases, maps each hypervisor state to `VmState` exactly (an unknown state maps to `transitioning`), and the core does the filtering and the base-is-stopped check.

Boundary rules for this task:
- `exec` takes intent, not a shell script. `commandLine` is the user's command in the guest's native shell, passed through unchanged. Each platform builds its own wrapper for `cwd` (on mac, `macExecScript` from Task 4 lives in `src/platform/mac/guest.ts`). The core never writes shell code for a guest.
- Base image names come from `baseName` in `src/naming.ts` (Task 5), which is pure. `IImageBuilder` has no `base(slot?)` member.
- The mac platform is built by `createMacPlatform(): IPlatform` in `src/platform/mac/index.ts`, as a plain object. Its sub-objects are built in their own files. No classes.
- The functional core never receives an `IPlatform`. Shell files (`commands.ts`, `main.ts`, `leases.ts`, `doctor.ts`) read through the interface, pass plain data (`HypervisorVm[]`, profile text, lease records) to the core, and apply the plan the core returns.

- `src/platform/registry.ts`: `type Registry = Partial<Record<PlatformName, IPlatform>>`, `buildRegistry(enabled: readonly PlatformName[], available: Record<'mac', () => IPlatform>): Registry`, and `platformFor(registry, name): IPlatform | {refuse: string; code: number}`. A name the profile does not enable gives code 78. `win` with no implementation gives 69 and `the win platform is not available in this build`.

- [ ] **Step 1: Write failing tests** in `registry.test.ts`: `platformFor` returns the mac entry when enabled, 78 with `the profile does not enable win` for a disabled name, and 69 with the exact message above for an enabled `win` with no implementation.
- [ ] **Step 2: Run** `bun test src/platform/registry.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the registry, then the mac platform by moving code out of `commands.ts`, `boot.ts`, `guest.ts`, `recorder.ts`, and `leases.ts` (`tartVms` becomes `listVms`, mapping Tart `running` to `running` and everything else to `stopped`). `commands.ts` keeps orchestration only and receives `IPlatform` as a parameter. The command surface does not change in this task: `main.ts` always picks `mac`.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Run** `VM_CONTRACT_REQUIRED=1 bun run contract`. Expected: PASS.
- [ ] **Step 6: Commit** `config commit -m "vm: put the Tart platform behind the IPlatform interface" -- tools/vm/src`

### Task 4: Pre-existing fixes

**Files:**
- Modify: `src/platform/mac/guest.ts` (exec prefix), `src/proc.ts` (retry note), `src/commands.ts` (`FONTS_DIR` use), `src/worktree.ts`, `src/worktree.test.ts`, `src/config.ts`
- Test: `src/proc.test.ts`, `src/worktree.test.ts`, new `src/platform/mac/guest.test.ts`

**Interfaces:**
- Produces: `fontsDir(vm: string): string` in `src/config.ts`, returning `join(PULL_DIR, vm, 'fonts')`. `macExecScript(commandLine: string): string` in `guest.ts`, returning `cd ~/wt || exit 66` + `\n` + the command line. `retryNote(stderrIsTty: boolean): string` in `proc.ts`, returning the dim note for a TTY and `vm: guest agent not ready, retrying once\n` without escapes otherwise.

- [ ] **Step 1: Write failing tests:**
  - `fontsDir('pr-qa-1-mac') !== fontsDir('pr-qa-2-mac')` and both are under `PULL_DIR`.
  - `macExecScript('a; b')`: the command line appears verbatim after the first newline, and the text before it contains `|| exit` and no `&&`.
  - `retryNote(false)` contains no `\x1b`. `retryNote(true)` contains `\x1b[2m`.
  - Rewrite both `inputShimScript` tests to properties: the driver directory and file name appear shell-quoted, the shim source path ends with `cdp-shim.mjs`, and the script is a no-op guard on an existing `cdp.real.mjs` (contains `! -f cdp.real.mjs`). Delete the exact-string assertions.
- [ ] **Step 2: Run** `bun run test`. Expected: the three new tests FAIL.
- [ ] **Step 3: Implement.** `vm up` deletes only `fontsDir(vm)`, and the render receives that directory. Exit 66 for a failed `cd` is my call (the worktree is missing input). Write it in the README in Task 17.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: per-VM fonts, a cd that cannot fall through, and a TTY-only retry note" -- tools/vm/src`

### Task 4a: Never auto-reclaim an occupied VM

Owner decision 2026-10-21: when a Claude session is resumed, it gets a new pid, so its lease names a dead owner while the session still uses the VM. Today `planReclaim` deletes any VM whose lease owner exited, even a running one.

**Files:**
- Modify: `src/lease.ts` (`planReclaim`, `VmRow`), `src/leases.ts`, `src/commands.ts` (`list` output)
- Test: `src/lease.test.ts`

**Interfaces:**
- Produces: `planReclaim(vms, leases, table): Reclaim[]` keeps its signature. A new pure `staleLeases(vms, leases, table): Stale[]`, where `Stale = {vm: string; ownerPid: number; state: VmState}`.

- [ ] **Step 1: Write failing tests:**
  - A leased VM whose owner pid exited and whose state is `running`, `suspended`, or transitioning: `planReclaim` returns no entry for it, and `staleLeases` returns one entry with that pid and state.
  - A leased VM whose owner exited and whose state is `stopped`: `planReclaim` still reclaims it, with the existing reason text.
  - A lease-less stopped VM: still reclaimed. A lease-less occupied VM: still refused, as today.
- [ ] **Step 2: Run** `bun run test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `planReclaim` returns an entry only when `occupied(vm.state)` is false. `vm list` marks each stale lease with `stale (owner <pid> exited)`. `vm up` for a different PR prints one stderr line per stale VM and continues. Only `vm down <pr>` deletes an occupied VM.
- [ ] **Step 4: Run** `bun run check && bun run test`, then `VM_CONTRACT_REQUIRED=1 bun run contract`. Expected: PASS. Record `tart list` before and after the contract run.
- [ ] **Step 5: Commit** `git commit -m "vm: never reclaim an occupied VM, flag stale leases" -- tools/vm/src`

### Task 5: VM naming

**Files:**
- Create: `src/naming.ts`, `src/naming.test.ts`
- Modify: `src/config.ts` (delete `vmName`, `BASE_IMAGE`)

**Interfaces:**
- Produces:

```ts
export type VmId = {pr: number; platform: PlatformName}
export const vmName: (id: VmId) => string            // pr-qa-<pr>-<platform>
export const parseVmName: (name: string) => {kind: 'current' | 'legacy'; id: VmId} | undefined
export const baseName: (platform: PlatformName, slot?: number) => string
export const LEGACY_BASE = 'pr-qa-base'
```

`PlatformName` moves from `src/platform/types.ts` to `src/naming.ts`, and `types.ts` re-imports it. `parseVmName('pr-qa-12')` is `{kind: 'legacy', id: {pr: 12, platform: 'mac'}}`. `baseName('win')` without a slot throws a `VmError` with code 64.

- [ ] **Step 1: Write failing tests:**
  - round trip: for `pr` in `[1, 42, 990001]` and both platforms, `parseVmName(vmName(id))` equals `{kind: 'current', id}`.
  - legacy: `pr-qa-12` parses as legacy mac 12.
  - never a QA VM: `pr-qa-base`, `pr-qa-base-mac`, `pr-qa-base-win-1`, `pr-qa-12-linux`, `pr-qa-012-mac`, `pr-qa--mac`, `pr-qa-12-mac.pvm`, `xpr-qa-12-mac` all give `undefined`.
  - `baseName('mac')` is `pr-qa-base-mac`, `baseName('win', 2)` is `pr-qa-base-win-2`.
- [ ] **Step 2: Run** `bun test src/naming.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** with one anchored regex per form. Replace every `vmName(pr)` call site with `vmName({pr, platform: 'mac'})` for now.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: name VMs by PR and platform" -- tools/vm/src`

### Task 6: Lease v2

**Files:**
- Modify: `src/lease.ts`, `src/lease.test.ts`, `src/leases.ts`

**Interfaces:**
- Consumes: `VmId`, `vmName`, `parseVmName` (Task 5).
- Produces in `src/lease.ts`:

```ts
export type Audio = {mic: 'none' | 'loopback' | 'host'; access: 'prompt' | 'granted'}
export type Lease =
  | {version: 2; platform: 'mac'; pr: number; owner?: Owner; audio: Audio}
  | {version: 2; platform: 'win'; pr: number; owner?: Owner; slot: number; audio: Audio}
export const parseLease: (text: string) => Lease | undefined   // v1 maps to mac with audio {mic: 'loopback', access: 'granted'}
export const leaseId: (lease: Lease) => VmId
export const checkOwner: (lease: Lease | undefined, caller: Owner | undefined) => {ok: true} | {ok: false; reason: string}
```

`planReclaim`, `claimVm`, `describeVms`, `planRestart`, and `confirmStopped` take `HypervisorVm[]` and key on `VmId`, not on name strings. A v1 lease audio of loopback plus granted is my call: it is what a VM booted by today's code has.
- `src/leases.ts`: `writeLease(lease)` writes a temp file in `LEASE_DIR` and renames it to `<vmName>.json`. `readLeases()` reads both `<name>.json` and the v1 file names.

- [ ] **Step 1: Write failing tests:**
  - parse v1 `{vm: 'pr-qa-12', owner}`, v2 mac, v2 win with slot 1, and reject v2 win without a slot and an unknown version.
  - a mixed set for PR 12 (a v1 lease and a v2 win lease) gives two distinct `VmId`s.
  - a legacy `pr-qa-12` lease matches the claim for `{pr: 12, platform: 'mac'}`.
  - reclaim does not touch a bare running `pr-qa-12` VM whose lease owner is alive.
  - `checkOwner`: same owner ok, different owner refused with a reason naming the holder pid, missing caller with an ownerless lease ok, missing caller with an owned lease refused.
- [ ] **Step 2: Run** `bun test src/lease.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `z.discriminatedUnion('platform', ...)` for v2 and a separate v1 schema tried second. Every VM verb in `commands.ts` (`exec`, `pull`, `push`, `record`, `browser`, `restart`, `down`) calls `checkOwner` and exits 73 on refusal.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: lease schema v2 keyed on PR and platform" -- tools/vm/src`

### Task 7: The `<pr> <platform>` command surface

**Files:**
- Modify: `src/args.ts`, `src/args.test.ts`, `src/main.ts`, `src/commands.ts`, `contract/harness.ts` (`vmArgs` only)

**Interfaces:**
- Consumes: `VmId` (Task 5), `Audio` (Task 6), `platformFor` (Task 3).
- Produces: `Command` where every VM verb carries `id: VmId` instead of `pr`, plus these variants:

```ts
| {kind: 'up'; id: VmId; worktree: string; window: boolean; audio: Audio}
| {kind: 'exec'; id: VmId; commandLine: string; target: {platform: 'mac'} | {platform: 'win'; token: 'standard' | 'elevated'; script?: string}}
| {kind: 'push'; id: VmId; name: string; to?: string}
| {kind: 'restart'; id: VmId; window: boolean; mic?: Audio['mic']}
| {kind: 'list'; json: boolean}
| {kind: 'doctor'; platform?: PlatformName}
| {kind: `image-${'build' | 'provision' | 'grant' | 'approve' | 'signin' | 'warm' | 'audio'}`; platform: PlatformName; ...existing fields}
```

`parsePlatform(value: string): PlatformName` throws `InvalidArgumentError` naming `mac` and `win`.

- [ ] **Step 1: Write failing tests** (rewrite the existing ones to the new argv, then add):
  - `up 7 mac /tmp/wt` gives `id: {pr: 7, platform: 'mac'}`, `audio: {mic: 'none', access: 'prompt'}`.
  - `up --mic loopback --mic-access granted 7 mac /tmp/wt` sets both.
  - `exec 7 mac ls -la` gives `commandLine: 'ls -la'` and `target: {platform: 'mac'}`.
  - `exec --elevated 7 win ls` gives `token: 'elevated'`. `exec --script t.ps1 7 win` gives `script: 't.ps1'`.
  - `exec 7 mac --elevated ls` gives `commandLine: '--elevated ls'` (guest text after the platform).
  - exit 64 with the option and the reason in stderr: `exec --elevated 7 mac ls`, `exec --script t.ps1 7 mac`, `up --mic host 7 mac /tmp/wt`, `restart --mic-access granted 7 mac`.
  - pre-change forms exit 64 and stderr contains the new form: `exec 1234 'cd app'` contains `vm exec 1234 mac`, `down 1234` contains `vm down 1234 mac`, `up 1234 /tmp/wt` contains `vm up 1234 mac /tmp/wt`.
  - `exec 7 linux ls` exits 64 and names `mac` and `win`.
  - `push 7 mac shot.png` and `push 7 mac shot.png --to /tmp` parse. `push 7 mac ../x` and `push 7 mac a/b` exit 64.
  - `image audio mac`, `doctor`, `doctor win`, and `list --json` parse.
  - `--mic host` with stdin that is not a terminal: the parse succeeds, and `main.ts` exits 69. Test that rule as a pure function `micHostAllowed(stdinIsTty: boolean)`.
  - `recordOutput(id: VmId, step: string): string` (new, in `src/naming.ts`) gives `PULL_DIR/pr-qa-7-mac-step-2a.mp4`, and the mac and win outputs for one PR and step differ.
- [ ] **Step 2: Run** `bun test src/args.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Detect the pre-change form before commander runs: when the second word is digits and the third word is not `mac` or `win`, return the 64 exit with the rewritten command line. `vm record stop` prints only the output path on stdout and moves status lines to stderr. The segment file pattern (`segment-<n>.mov` on mac) becomes an `IRecorder` field. `main.ts` resolves the platform through `platformFor` and switches on `command.kind` and `target.platform` exhaustively (`satisfies never` in the default branch). Change `vmArgs` in the contract harness to `[verb, String(CONTRACT_PR), target.platform, ...rest]`.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Run** `VM_CONTRACT_REQUIRED=1 bun run contract`. Expected: PASS.
- [ ] **Step 6: Commit** `config commit -m "vm: name every VM by PR and platform on the command line" -- tools/vm/src tools/vm/contract`

### Task 8: Profile changes

**Files:**
- Modify: `src/profile-core.ts`, `src/profile.test.ts`, `src/main.ts`

**Interfaces:**
- Produces:
  - `Profile.platforms: {mac?: {}; win?: {licenses: number}}`, default `{mac: {}}`, at least one key (`licenses` default 0, integer, at least 0).
  - `Profile.hostRoots: string[]`, default `[]`, each absolute or `~/`-prefixed.
  - `inputShims` and `provision.files` entries accept a bare value or `{path | host+guest, platforms: PlatformName[]}` with a non-empty list. `warm.installs[]` gains optional `platforms`.
  - `profileFor(profile: Profile, platform: PlatformName): PlatformProfile`, where `PlatformProfile` is `Profile` with every list filtered to the platform and every `platforms` field removed. A warm install with no `platforms` applies to `mac` only. A bare `inputShims` or `provision.files` entry applies to every enabled platform.
  - `enabledPlatforms(profile): PlatformName[]`.

- [ ] **Step 1: Write failing tests:**
  - the default profile enables only mac.
  - `platforms: {}` is rejected with a reason naming `platforms`.
  - `profileFor(p, 'win')` drops a warm install with no `platforms` and keeps one with `platforms: ['win']`. `profileFor(p, 'mac')` keeps the bare one.
  - a bare input shim appears in both projections. `{path, platforms: ['win']}` appears only in `win`.
  - `{path, platforms: []}` is rejected.
  - the output of `profileFor` has no `platforms` key at any depth (walk the object).
- [ ] **Step 2: Run** `bun test src/profile.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Platform code receives only `PlatformProfile`. The profile `version` stays `1`, because every new key has a default.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: per-platform profile entries and profileFor" -- tools/vm/src`

### Task 9: Admission, the lock, and slots

**Files:**
- Create: `src/admission.ts`, `src/admission.test.ts`, `src/admission-lock.ts`, `src/slots.ts`, `src/slots.test.ts`
- Modify: `src/leases.ts` (`prepareLease` becomes the admission sequence), `src/commands.ts` (`up`)

**Interfaces:**
- Consumes: `Lease`, `VmId`, `HypervisorVm`, `parseVmName`.
- Produces in `src/admission.ts`:

```ts
export type WinCapacity = {kind: 'unlicensed'} | {kind: 'licensed'; count: number}
export const parseCapacity: (licenses: number) => WinCapacity
export const slotCount: (capacity: WinCapacity) => number
export type Slot = {slot: number; vm: string; owner?: Owner}
export type DiskFacts = {freeBytes: number; runningClones: Record<PlatformName, number>; reclaimableBytes: number}
export const DISK = {thresholdBytes: 10 * 2 ** 30, headroomPerCloneBytes: {mac: 0, win: 5 * 2 ** 30}, hardFloorBytes: 3 * 2 ** 30}
export const diskOk: (facts: DiskFacts) => boolean
export type AdmitInput = {id: VmId; capacity: Capacity; winCapacity?: WinCapacity; vms: HypervisorVm[]; leases: Lease[]; slots: Slot[]; disk: DiskFacts}
export type Admit = {kind: 'admit'; slot?: number} | {kind: 'refuse'; reason: string; code: 73 | 74 | 75}
export const admit: (input: AdmitInput) => Admit
```

- `src/admission-lock.ts`: `withAdmissionLock<Result>(body: () => Promise<Result>): Promise<Result>`. It opens `LEASE_DIR/admission.lock` and calls libc `flock(fd, LOCK_EX)` through `bun:ffi` (`dlopen('libc.dylib', ...)`), so the kernel releases the lock when the process dies. The 3 GB hard floor is my call.
- `src/slots.ts`: `takeSlot(dir, slot, vm, owner): boolean` (`openSync(path, 'wx')`, write, `fsync`), `readSlots(dir): Slot[]`, `releaseSlot(dir, slot)`. Directory: `LEASE_DIR/../vm-slots/`.

- [ ] **Step 1: Write failing tests** in `admission.test.ts`:
  - mac: two running mac VMs owned by live processes refuse with 75 and the reason names both VMs and owner pids. One running mac VM admits.
  - mac: the same `VmId` already leased to another live owner refuses with 73.
  - win: unlicensed gives one slot. Licensed 1 gives one, licensed 3 gives three. `parseCapacity(0)` is unlicensed, `parseCapacity(2)` is licensed 2.
  - win: slot 1 held by a slot file refuses with 75 naming the holder. A registered `pr-qa-5-win` clone with no slot file refuses with 75 (`unknown slot`). A suspended clone holds its slot. An image step holding slot 1 blocks a clone on slot 1.
  - win, licensed 2, slot 1 held: admits with `slot: 2`.
  - disk: below, at, and above `thresholdBytes` with no clones. Above the threshold but not after 5 GB per running win clone refuses with 74. Reclaimable bytes count toward free space.
- [ ] **Step 2: Write failing tests** in `slots.test.ts` against a temp directory: two `takeSlot` calls for slot 1 return `true` then `false`. `readSlots` returns what was written. `releaseSlot` then `takeSlot` returns `true`.
- [ ] **Step 3: Write a failing race test** in `slots.test.ts`: spawn 8 Bun subprocesses that each run `withAdmissionLock` around a read-check-write of one counter file. The final counter is 8.
- [ ] **Step 4: Run** `bun test src/admission.test.ts src/slots.test.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.** `vm up` runs, inside `withAdmissionLock`: claim, reclaim on every registry entry (confirm the owner is dead again first), `diskOk`, `admit`, clone, `takeSlot` (win), `writeLease`. An ownerless `vm up` still writes a lease, with no owner.
- [ ] **Step 6: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 7: Commit** `config commit -m "vm: one admission decider under a host lock, with Windows slots" -- tools/vm/src`

### Task 10: Host file rules and `vm push`

**Files:**
- Create: `src/host-paths.ts`, `src/host-paths.test.ts`, `src/host-files.ts`
- Modify: `src/commands.ts` (`pull`, new `push`), `src/platform/mac/guest.ts` (`push`)

**Interfaces:**
- Produces in `src/host-paths.ts` (pure):

```ts
export const inboxDir: (vm: string) => string          // PULL_DIR/<vm>/inbox
export type PullTarget = {ok: true; dir: string} | {ok: false; reason: string}
export const pullTargetDecision: (input: {canonicalDir: string; isDirectory: boolean; allowedRoots: string[]}) => PullTarget
export const fileTargetDecision: (input: {existing: 'none' | 'regular' | 'symlink' | 'other'}) => {ok: true} | {ok: false; reason: string}
```

`allowedRoots` is `[PULL_DIR, ...profile.hostRoots]`, each canonicalized by the shell first. A target under a `.git` or `.claude` path segment is refused.
- `src/host-files.ts` (shell): `canonicalPullDir(to: string | undefined): string` uses `realpathSync`. `writeNoFollow(path, bytes)` writes a temp file in the same directory, then renames, and refuses when `lstat` says the target is a symlink or not a regular file. `readInbox(vm, name): string` returns a path after `lstat` checks the file is regular and `realpath` stays in the inbox.
- mac `push` copies with `tart exec -i <vm> zsh -c 'cat > "$1"'` style positional arguments into the guest transfer directory `~/xfer` (my call), or `--to`, and returns the guest path. stdout is exactly that one line.

- [ ] **Step 1: Write failing tests** in `host-paths.test.ts`: allowed under `PULL_DIR`, allowed under a host root, refused outside every root, refused for `/x/.git/hooks` and `/x/.claude/hooks` under an allowed root, refused when `isDirectory` is false, and `fileTargetDecision` refuses `symlink` and `other`.
- [ ] **Step 2: Write failing shell tests** in the same file with a temp tree: a `--to` that is a symlink to `~/.claude` resolves out of the roots and is refused. A `..` path that climbs out of `PULL_DIR` is refused. An existing symlink at the target file name is refused and not followed.
- [ ] **Step 3: Run** `bun test src/host-paths.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** `vm pull` and `vm push` exit 64 with the reason on refusal. `vm push` never reads a path outside `inboxDir(vm)`.
- [ ] **Step 5: Add contract cases** to `contract/mac.contract.ts`: push then pull round trip with a hash check, and `pull --to ~/.claude` exits 64.
- [ ] **Step 6: Run** `bun run check && bun run test && bun run contract`. Expected: PASS.
- [ ] **Step 7: Commit** `config commit -m "vm: confine pull targets and add push from an inbox" -- tools/vm/src tools/vm/contract`

### Task 11: Teardown plan and signal handling in `vm up`

**Files:**
- Create: `src/teardown.ts`, `src/teardown.test.ts`
- Modify: `src/commands.ts` (`down`, `up` failure path), `src/leases.ts` (reclaim)

**Interfaces:**
- Produces:

```ts
export type Acquired = {clone: boolean; partialCopy?: string; share?: string; inbox?: string; slot?: number; lease: boolean; guestTasks: boolean}
export type Release =
  | {kind: 'stop-guest-tasks'} | {kind: 'destroy-clone'} | {kind: 'delete-partial'; path: string}
  | {kind: 'delete-share'; path: string} | {kind: 'delete-inbox'; path: string}
  | {kind: 'release-slot'; slot: number} | {kind: 'delete-lease'}
export const teardownPlan: (acquired: Acquired) => Release[]
```

The order is the spec "Teardown" table order, with `release-slot` after `destroy-clone`. `applyTeardown(plan, vm, platform)` in `commands.ts` runs each release and continues past a failed one, then exits with the first failure's code.

- [ ] **Step 1: Write failing tests:** an empty `Acquired` gives `[]`. A full `Acquired` gives every release, and `release-slot` comes after `destroy-clone`. A refusal after the clone (isolation) still destroys the clone and releases the slot. For every subset of `Acquired` flags (enumerate them), the plan has one release per acquired resource and no others.
- [ ] **Step 2: Run** `bun test src/teardown.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `vm up` tracks `Acquired` as it goes and installs SIGINT, SIGTERM, and SIGHUP handlers that run the plan, then re-raise the signal. `vm down` and reclaim use the same plan.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: one teardown plan for down, reclaim, and an interrupted up" -- tools/vm/src`

### Task 12: Step policy, host image state per base, and the base migration

**Files:**
- Modify: `src/image/steps.ts`, `src/image/plan.ts`, `src/image/plan.test.ts`, `src/image/base-image.ts`, `src/image/base-image.test.ts`, `src/platform/mac/index.ts`, `src/commands.ts` (`imageBuild`, `up`)

**Interfaces:**
- Produces in `src/image/steps.ts`:

```ts
export type StepPolicy = {step: string; rerun: 'when-due' | 'always'; maxAgeDays?: number; needsCheckout?: boolean; invalidatesLater?: boolean; warning?: string}
export const MAC_STEPS: readonly StepPolicy[]   // provision, grant, audio, approve (maxAgeDays 28), warm (needsCheckout), signin (always)
export type HostImageState = {bases: Record<string, {steps: Record<string, string>; google?: unknown}>}
export const parseHostImageState: (json: unknown) => HostImageState   // the old {steps, google} maps to bases['pr-qa-base-mac']
```

`planImageBuild(policies, markers, current, {checkout, now})` takes the table as its first argument and has no step name in its body. `approvalWarning` becomes the `warning` text of the mac `approve` row. `MAC_STEPS` replaces `IMAGE_STEPS`.
- `baseMigration(vms: HypervisorVm[]): {kind: 'none'} | {kind: 'rename'; from: 'pr-qa-base'; to: 'pr-qa-base-mac'} | {kind: 'refuse'; command: string}` (pure). `vm image build mac` applies `rename`. `vm up <pr> mac` exits 66 and prints `tart rename pr-qa-base pr-qa-base-mac` when only the old name exists.

- [ ] **Step 1: Write failing tests:**
  - the planner over `MAC_STEPS` gives today's plans for every case in the current `plan.test.ts` (port the cases to the new signature).
  - a synthetic table with a step `x` that has `maxAgeDays: 1` and another step `approve` with no age rule: `approve` never goes due by age. This proves rules come from data, not names.
  - `invalidatesLater` on `provision` makes every later step due.
  - `parseHostImageState` of the old shape gives `bases['pr-qa-base-mac']` with the same steps. Writing markers for two bases keeps both.
  - `baseMigration`: old only gives `rename` for build and `refuse` for up. Both names give `none`. New only gives `none`.
- [ ] **Step 2: Run** `bun test src/image`. Expected: FAIL.
- [ ] **Step 3: Implement.** `writeMarker` and `updateHostImageState` take the base name.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: image steps as policy data, host state per base, base rename" -- tools/vm/src`

### Task 13: Bare-name compatibility for one release

**Files:**
- Modify: `src/commands.ts` (VM resolution), `src/lease.ts`, `src/lease.test.ts`

**Interfaces:**
- Produces: `resolveVm(id: VmId, vms: HypervisorVm[]): string` (pure). For `mac`, it returns `pr-qa-<pr>` when that bare VM is running and `pr-qa-<pr>-mac` is missing. Otherwise it returns `vmName(id)`. Mark the function with one comment that it is deleted after `vm doctor` reports no bare VMs and no bare leases.

- [ ] **Step 1: Write failing tests:** bare running and new missing gives the bare name. Both present gives the new name. Bare present for `win` gives the new name. Bare stopped gives the new name.
- [ ] **Step 2: Run** `bun test src/lease.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `exec`, `pull`, `push`, `record`, `browser`, `restart`, and `down` resolve through `resolveVm`. `up` never creates a bare name.
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: reach VMs started before the rename for one release" -- tools/vm/src`

### Task 14: Audio options on macOS

**Files:**
- Create: `src/platform/mac/audio.ts`
- Modify: `src/image/grants.ts`, `src/image/grants.test.ts`, `src/platform/mac/index.ts`, `src/commands.ts` (`up`, `restart`, `ensureLoopbackMic`), `src/image/steps.ts` (`audio` row)

**Interfaces:**
- Consumes: `Audio` (Task 6), `MAC_STEPS` (Task 12).
- Produces:
  - `grantTable(agentPath)` no longer contains `kTCCServiceMicrophone` rows. `micGrantTable(agentPath): TccGrant[]` holds them, applied per clone for `access: 'granted'`.
  - `vm image audio mac` installs BlackHole in the base with its HAL plug-in parked at `/Library/Audio/Plug-Ins/HAL.disabled/` (my call: macOS has no per-device disconnect, so parking the plug-in is "installed, not connected"). `vm up --mic loopback` moves it into `/Library/Audio/Plug-Ins/HAL/` and restarts `coreaudiod`. `none` leaves it parked.
  - The `ensureLoopbackMic` work in `vm up` happens only for `mic: 'loopback'`. Tart keeps `--no-audio`.
  - `restart` without `--mic` reads `audio.mic` from the lease.

- [ ] **Step 1: Write failing tests:** `grantTable` has no microphone service. `micGrantTable` has the microphone rows that `grantTable` had before (copy the old expected rows into the test). `MAC_STEPS` has an `audio` step before `approve`.
- [ ] **Step 2: Run** `bun test src/image`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add contract cases:** `up` with default audio: the guest has no BlackHole input device (`system_profiler SPAudioDataType` has no `BlackHole`). `up --mic loopback --mic-access granted`: the device is present and the TCC check SQL from `tccCheckSql(micGrantTable(...))` finds the rows.
- [ ] **Step 5: Run** `bun run check && bun run test && bun run contract`. Expected: PASS. The base needs `vm image audio mac` first. The harness skips with `base missing audio step` until then, and `VM_CONTRACT_REQUIRED=1` fails.
- [ ] **Step 6: Commit** `config commit -m "vm: no microphone by default, with --mic and --mic-access" -- tools/vm/src tools/vm/contract`

### Task 15: `vm list --json` and a parallel contract case

**Files:**
- Modify: `src/lease.ts` (`describeVms`), `src/commands.ts` (`list`), `src/lease.test.ts`, `contract/mac.contract.ts`

**Interfaces:**
- Produces: `listRows(vms, leases, slots): ListRow[]` (pure), with `ListRow = {name: string; platform: PlatformName; pr: number; state: VmState; slot?: number; audio?: Audio; owner?: {pid: number; alive: boolean}}`. `--json` prints `{"data": ListRow[]}` (an object, so it can gain fields). Text output keeps today's columns and adds platform, slot, and audio.

- [ ] **Step 1: Write failing tests:** a mac lease and a win lease for PR 12 give two rows sorted by name. A VM with no lease shows no owner. The JSON shape parses with a zod schema in the test.
- [ ] **Step 2: Run** `bun test src/lease.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add contract cases:** SIGINT to `vm up` after the clone exists leaves no VM and no lease (poll `tart list` for the clone, then send the signal). `vm list --json` during a run shows the VM with `platform: 'mac'`.
- [ ] **Step 5: Run** `bun run check && bun run test && VM_CONTRACT_REQUIRED=1 bun run contract`. Expected: PASS.
- [ ] **Step 6: Commit** `config commit -m "vm: list --json and interrupt coverage" -- tools/vm/src tools/vm/contract`

### Task 16: Doctor per platform

**Files:**
- Modify: `src/doctor-core.ts`, `src/doctor-core.test.ts`, `src/doctor.ts`, `src/platform/types.ts`

**Interfaces:**
- Produces: `diagnose(facts: {enabled: PlatformName[]; requested?: PlatformName; perPlatform: Partial<Record<PlatformName, PlatformFacts>>; disk: {freeBytes: number}; legacy: {bareVms: string[]; bareLeases: string[]}}, now: Date): Check[]`. `PlatformFacts` is a union tagged by platform. The mac member is today's `HostFacts`. The `win` member is `{platform: 'win'; available: false}` until Plan 2. New rows: `loopback driver in base` (fix `vm image audio mac`), free disk, and `bare names left` (a note listing them, so the compatibility code can be deleted later).
- `vm doctor win` with `win` not enabled: one failed row and exit 78. `vm doctor` with only mac enabled shows no win rows.

- [ ] **Step 1: Write failing tests** for: only mac enabled, `requested: 'win'` not enabled (exit code 78 in the result), `win` enabled but unavailable (a failed row with exit 69 and the "not available in this build" text), a missing audio step marker, and bare names present versus absent.
- [ ] **Step 2: Run** `bun test src/doctor-core.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun run check && bun run test`. Expected: PASS.
- [ ] **Step 5: Commit** `config commit -m "vm: doctor checks each enabled platform" -- tools/vm/src`

### Task 17: README

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Update** the command table to the spec "Command surface" table, minus Windows details Plan 2 owns (mark `win` as "not available in this build").
- [ ] **Step 2: Update** the exit code table with 64, 66 (missing worktree in the guest, missing old base name), 69, 73, 74, 75, 78, and 125 (reserved for Windows).
- [ ] **Step 3: Add** a "Machine-readable output" section: the `image:` line, `WARNING:` lines, `vm record stop` stdout, `vm push` stdout, and `vm list --json`.
- [ ] **Step 4: Add** "Migration": the base rename, bare names for one release, v1 leases, and the removal condition.
- [ ] **Step 5: Add** "Host file rules" and "Audio" sections from the spec. Document `hostRoots` and `platforms` under "Project profile".
- [ ] **Step 6: Run** `python3 ~/.claude/scripts/ste_lint.py tools/vm/README.md` from `~`. Expected: no new semicolons or banned words in the changed sections.
- [ ] **Step 7: Commit** `config commit -m "vm: document the platform command surface" -- tools/vm/README.md`

### Task 18: Private callers

Run the private plan `~/.claude/local/vm/docs/plans/2026-10-21-vm-windows-callers.md`. It moves every private caller to the new argv, deletes the old shim, and adds the platform rules and the two-agent run. It commits to config-gl, never to the public repo. Run it after Task 17, because the callers need the final argv. It also needs the skill split (`~/docs/superpowers/plans/2026-10-21-split-review-and-dev-qa.md`) and the private review orchestrator plan to be done first.

---

## After Plan 1

1. Run the two spikes in the spec ("Spikes before building") against the Parallels VM. Record results in `~/docs/superpowers/specs/2026-10-21-vm-windows-spikes.md`.
2. Write Plan 2 (the Windows platform) from the spec and the spike results: the clone recipe, the exec runner, the share, isolation and `vm setup network`, recording, input, browser, Windows image steps, and the Windows contract cases.
