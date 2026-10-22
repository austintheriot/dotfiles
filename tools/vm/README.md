# vm

`vm` runs QA for one pull request in its own macOS virtual machine (VM). Each VM is a Tart clone of the `pr-qa-base-mac` image. It holds a signed-in Chrome for web QA, a copy of the PR's checkout for desktop QA, and a screen recorder that edits each QA step into a short MP4 with the cursor, clicks, and keys marked.

The tool is project-neutral. A project profile, a JSON file that lives outside this repository, says which checkout paths to copy, which files the image needs, and how to fill its package caches. See [Project profile](#project-profile).

## Install

You need a Mac with Apple silicon, [Bun](https://bun.sh), and [Homebrew](https://brew.sh).

```sh
./install.sh
```

`install.sh` installs Tart, ffmpeg, and Softnet (it asks for your sudo password once), links `~/.local/bin/vm`, and runs `vm doctor`. Rerun it at any time: it skips what is already in place.

`vm doctor` names each missing piece and the command that fixes it. The last piece is the base image. To build it, follow [setup/README.md](setup/README.md).

## Quick start

```sh
vm up 1234 ~/code/project/pr-1234          # boot pr-qa-1234 with that checkout
vm exec 1234 'cd app && bun install'       # run a command in ~/wt inside the VM
vm record start 1234 1 'Open a new file'   # start recording QA step 1
vm record mark 1234 key Meta+n             # show a key press in the video
vm record stop 1234                        # edit the step into /tmp/pr-review-qa/pr-qa-1234-step-1.mp4
vm pull 1234 /tmp/shot.png                 # copy a VM file to /tmp/pr-review-qa/
vm down 1234                               # delete the VM
```

In the VM, `cdp.mjs <port> open '<url>'` opens a URL in the current tab and shows an `Opened` chip.

The editor already shows typing it sees through the CDP (Chrome DevTools Protocol) driver as a `Typed` chip, and it masks password fields. Use `vm record mark <pr> note <text>` only for input the editor cannot see.

For web QA, add `vm browser <pr>` to an MCP config as a stdio server. It is a Playwright MCP server attached to the VM's Chrome. Its clicks, typing, and key presses are real macOS input, so the cursor shows in recordings.

## Commands

| Command | What it does |
|---|---|
| `vm up <pr> <worktree> [--headless] [--mic none\|loopback] [--mic-access prompt\|granted]` | Clone `pr-qa-base-mac` as `pr-qa-<pr>-mac`, boot it, and copy the tracked files under the profile's `worktree.paths` into `~/wt`. By default the VM has no microphone: no input device, and the microphone and camera permissions at their fresh-user defaults. `--mic loopback` connects the BlackHole 2ch loopback input that `vm image audio` parks in the base. `--mic-access granted` grants the microphone to the guest agent, Chrome, and the desktop app in this clone only. The lease records both |
| `vm exec <pr> <command-line...>` | Run one zsh command line in `~/wt` inside the VM. The exit code is the command's. When the host reader of its stdout closes (for example `vm exec ... \| head`), it stops the command and exits 141. When the guest agent is not ready yet, it retries once, unless stdin carries data or the command already printed output. When the command fails, `vm exec` checks the VM network and can print a diagnosis line on stderr |
| `vm pull <pr> <platform> <vm-path> [--to <dir>]` | Copy one VM file to `/tmp/pr-review-qa/pr-qa-<pr>-<platform>-<name>`, or to `<dir>/<name>` with `--to`. `<dir>` must already exist, and its real path (after `realpath`) must be under `/tmp/pr-review-qa/` or a root that the profile lists in `hostRoots`. `vm pull` refuses a directory under any `.git` or `.claude` directory, a file named `.git` or `.claude` (in any letter case), an existing symlink or non-regular file at the target name, and a `/tmp/pr-review-qa` that is a symlink. It changes into the target directory once and checks that directory with `realpath`. It then writes the bytes through a temp file that it creates itself in that directory (mode 0600, never through a symlink), and renames that file into place, so a later swap of the directory path changes nothing. When the guest agent is not ready, it retries the copy once from byte 0 |
| `vm push <pr> <platform> <name> [--to <vm-dir>]` | Copy one file from the VM's host inbox, `/tmp/pr-review-qa/pr-qa-<pr>-<platform>/inbox/<name>`, into the VM. Put the file in the inbox first. `vm push` reads no other host path. It refuses a symlink, a hard link, a non-regular file, and an inbox or `/tmp/pr-review-qa` that is a symlink. It opens the file once and copies from that open file, so a later swap of the name changes nothing. Without `--to`, the file goes to `~/xfer` in the VM. stdout is exactly one line: the guest path |
| `vm record start <pr> <step> <caption>` | Start a full-screen recording of one QA step. It returns after the first frame is captured. When the recorder refuses (for example, a step is still recording), it prints the reason and exits 65 |
| `vm record stop <pr>` | Stop it and edit it into `/tmp/pr-review-qa/pr-qa-<pr>-mac-step-<step>.mp4`. After every file reaches the host, it deletes the guest movie files |
| `vm record rerender <pr> <step>` | Edit a stopped step again from its kept sources |
| `vm record mark <pr> key\|note <text>` | Show a key press or a described action in the video. The text is at most 40 characters |
| `vm record pause <pr> [reason]` | Stop capturing until `resume`. Optional: use it only for a step that shows a secret in plain text. The reason (default `human sign-in`, at most 40 characters) shows on a dark card in the video |
| `vm record resume <pr>` | Start capturing again after `pause`. It returns after the first frame is captured, so the next action is in the video |
| `vm browser <pr>` | Stdio Playwright MCP server attached to the VM's Chrome |
| `vm restart <pr> [--headless] [--mic none\|loopback]` | Stop the VM and boot it again. Without `--mic`, it keeps the device the lease records. `--mic` changes the device and keeps the microphone permission. `~/wt` and its builds stay, and the lease stays. Use it when the network breaks after the host sleeps (Softnet), and after any guest reboot. It runs the same guest setup as `vm up`, without the worktree copy. It applies the same ownership rule as `vm up`: it refuses a VM that another live session owns, or a running VM with no lease |
| `vm image build [--checkout <path>]` | Run only the image steps that are due: `provision`, `grant`, `audio`, `approve`, `warm`, `signin`. Needs a terminal. Without `--checkout`, it skips `warm`. When only the old base name `pr-qa-base` exists, it first renames that base to `pr-qa-base-mac` (it refuses with 73 while `pr-qa-base` runs). The host keeps the step markers and the Google session state of each base under its own name in `~/.cache/pr-review/vm-image-state.json` |
| `vm image provision` | Install the toolchain and the profile's `provision.files` in `pr-qa-base-mac` |
| `vm image grant` | Grant every macOS permission QA needs in `pr-qa-base-mac`, except the microphone and the camera: it removes their grants from the base, so a clone starts at the fresh-user defaults. `vm up --mic-access granted` grants the microphone per clone. Nothing grants the camera. `vm up` warns when the base was granted before this change. Needs SIP off in the guest |
| `vm image audio` | Install BlackHole 2ch in `pr-qa-base-mac` and park its plug-in in `/Library/Audio/Plug-Ins/HAL.disabled/`, so a clone has no input device until `vm up --mic loopback` connects it |
| `vm image approve` | Show the macOS prompts that no script can answer, in the VM window, and wait for you to click Allow. Then ask for confirmation. `vm up` warns when the approval is older than 28 days. Needs a terminal |
| `vm image signin` | Restore or capture the Google session in `pr-qa-base-mac`'s Chrome, then store it sealed on the host. Needs a terminal for the guided sign-in |
| `vm image warm <checkout>` | Fill the package caches in `pr-qa-base-mac` with the profile's `warm.installs`, run on a copy of the checkout |
| `vm session inject-electron <pr> [--port <port>] [--url <substring>]` | Write the stored Google cookies into an Electron app in the PR VM, so an OAuth2 Proxy page passes without a password |
| `vm down <pr>` | Stop and delete the VM, then delete its inbox, its Windows slot, its lease, and its fonts. Then delete `/tmp/pr-review-qa/<vm>/` when it is empty. `<vm>-image.txt` and `<vm>-video/` stay |
| `vm list [--json]` (alias `vm ls`) | List the QA VMs with platform, slot, audio, and the session that owns each one. `--json` prints one object, `{"data": [...]}`, to stdout. Rows are sorted by `pr`, then `platform`. Each row has `name`, `platform`, `pr`, `state`, and `lease` (`none`, `owned`, `ownerless`, or `unknown` for a lease version this `vm` cannot read). A row also has `slot` and `audio` (`mic`, `access`) when known. It has `owner` (`pid`, `alive`) only when `lease` is `owned`. It lists every enabled platform. A platform whose `tart list` fails prints a `WARNING:` line to stderr and is skipped |
| `vm doctor` | Check that this Mac can run QA VMs, and show which profile `vm` reads |

`vm up` warns when the Google session in the new VM is signed out or expired. When it does, run `vm image signin`.

`vm <command> --help` shows the arguments for each command.

## Exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | Success | |
| 64 | Bad arguments, or a host path that `pull` or `push` refuses (see `vm pull` and `vm push` in [Commands](#commands)) | Read the usage line or the reason it prints |
| 66 | A file to read is missing (`pull`, `push`, `rerender`), the VM does not exist (`restart`), `pr-qa-base-mac` is missing (image steps), only the old base name `pr-qa-base` exists (`up` and every image step except `vm image build`, and the message prints `tart rename pr-qa-base pr-qa-base-mac`), a provision file is missing (`vm image provision`), a required warm lockfile is missing (`vm image warm`), the clone has no BlackHole driver (`vm up --mic loopback`, fix: `vm image audio`), or the stored Google session is missing or invalid (`vm session inject-electron`) | Check the path. For `restart`, run `vm up`. For the image steps, follow [setup/README.md](setup/README.md). For the old base name, run `vm image build mac` or the printed `tart rename` command. For the session, run `vm image signin` |
| 69 | The VM did not boot, a `tart` command ran longer than its time bound (see [Admission](#admission)), `restart` could not stop it, `up` could not delete the old clone of that PR (it releases the lease), `up`, `restart`, `list`, or `down` could not read the VM list (`tart list` failed, could not start, or printed an unexpected shape), a command that acts on a PR's VM could not read the process table or a lease file (so ownership is unproven and the VM is left alone), Bun is missing or too old, a guest step of `vm image provision` failed, `vm image approve` or `vm image signin` has no terminal, SIP is on in the guest (`vm image grant`), `vm image approve` was not confirmed, or the Keychain read failed (`vm image signin`) | Read the reason it prints, then run `vm doctor`. For a missing terminal, run the command yourself in a terminal |
| 73 | Another live session owns that PR's VM (`up`, `restart`, `exec`, `pull`, `push`, `record`, `browser`, `session inject-electron`, `down`), `up` or `restart` found the VM in any state except stopped (running, suspended, or transitioning) with no lease, a lease has a newer version than this `vm` reads, another `vm` command held the lock of that VM for 30 s, `pr-qa-base-mac` is running (every image step and `vm up`), or the old `pr-qa-base` is running (`vm image build`) | Wait for it, or ask its owner (`vm list`) |
| 74 | `vm up` (mac and win), or `restart` of a stopped VM, found 10 GB or less of spare disk. Spare disk is free disk minus 5 GB for each running Windows clone. `up` reclaims abandoned VMs first, so their space counts as free. Or `record stop` or `rerender` found a file named like a kept segment (`segment-<n>.mov`) with no segment number, so the render cannot order it | For `up` and `restart`: free disk space, then retry. For `record`: delete or rename that file in the step directory, then run `vm record rerender` |
| 75 | The host already runs two macOS VMs, the most macOS allows (`up`, or `restart` of a stopped VM), or `up` or `restart` waited 1201 s for the admission lock (see [Admission](#admission)) | Retry later. Never stop another session's VM |
| 78 | The profile is invalid (`up`, `restart`, every image step), or it has no `warm` section (`vm image warm`) | Read the reason it prints, then fix the profile. `vm doctor` shows the same reason |
| 141 | `exec`: the host reader of stdout closed (for example `vm exec ... \| head`); the guest command was stopped | Nothing; this is the shell's closed-pipe code |

## VM ownership

macOS runs at most two macOS VMs at a time, so an abandoned VM blocks everyone. `vm up` writes a lease to `~/.cache/pr-review/vm-leases/` that names the owner: the nearest `claude` session above the caller, or the process in `QA_VM_OWNER_PID`. Before it clones, `up` deletes stopped VMs whose owner has exited and stopped VMs with no lease. It also deletes a VM in any state, running included, when its lease is a reservation of a `vm up` process that exited and the lease names no live owner. It deletes no other running VM. One `up` tries at most 2 reclaims. Each candidate that `up` checks again under the lock of that VM counts as one, also when the VM is already gone or the reclaim fails. It leaves the rest for the next `up`. When `up` cannot stop or delete a VM, it prints one line that names the VM and the cause, counts the VM as occupied, and continues. Apart from the reclaims, `up` deletes only VMs of its own PR: the old clone before it clones, and the new clone when a later step of `up` fails or `up` gets SIGINT, SIGTERM, or SIGHUP. Every command that acts on a PR's VM refuses with exit 73 when a different live session holds its lease. A lease whose owner exited blocks nobody, because a resumed session gets a new pid. Leases are schema v2 files named `pr-qa-<pr>-<platform>.json`. `vm` also reads the v1 files (`pr-qa-<pr>.json`) that older installs write, as mac leases, and never deletes them. For one release, `exec`, `pull`, `push`, `record`, `browser`, `restart`, and `down` reach a running mac VM that the older `vm` started as `pr-qa-<pr>`, when `pr-qa-<pr>-mac` does not exist. `up` never creates a bare name. `down` on such a VM deletes the VM and then deletes its v1 lease file when the holder is the caller or has exited, and keeps it while another live process holds it. A stopped bare VM is not reached: `down` and `restart` print `tart delete pr-qa-<pr>` as the way to remove it. `up`, `restart`, and `down` hold a lock directory per VM in `~/.cache/pr-review/vm-leases.locks/` while they check and change a lease. The installed older `vm` takes no lock, so a race between it and this `vm` on one VM cannot be closed.

## Admission

`vm up` decides under one host lock, `~/.cache/pr-review/vm-leases/admission.lock`. Under the lock, `up` checks that it can claim the VM, reclaims abandoned VMs on every enabled platform, checks the guest limit and the disk, writes the lease (and the Windows slot), clones, and launches. It releases the lock when `tart run` reports the VM running. It waits for the guest agent after it releases the lock. `vm restart` holds the same lock from the stop until the launch reports the VM running, so no `up` takes the guest that the restart frees for that moment. When the VM to restart is stopped, `restart` runs the same guest-limit and disk checks as `up` before it launches, so it also refuses with 74 at 10 GB or less of spare disk.

`vm up` and `vm restart` wait for the lock. The wait limit is the longest time one `up` can hold the lock under the bounds below, plus 60 s: 1201 s. That worst case counts every `tart list` with both platforms enabled, 2 reclaims, the delete of the old clone, the clone, the launch, the cleanup of a failed launch, and two 30 s waits for the lock of its VM. After that, the waiting command exits 75.

The disk check refuses with 74 when spare disk is 10 GB or less. A lower floor of 3 GB is for `exec`, `push`, and `record`. This build does not check that floor yet.

A hung `tart` command under the lock blocks every other `vm up` and `vm restart`. So `vm` gives each one a time bound:

| Command | Bound |
|---|---|
| `tart list` | 30 s |
| `tart clone` | 120 s |
| `tart stop` | 90 s |
| `tart delete` | 60 s |
| `tart run`, until it reports the VM running | 30 s |

When a command runs past its bound, `vm` kills it and exits 69. The message names the command, the bound, and the VM. The lease and the slot of a failed `up` name that `up` process. When `up` cannot delete the clone, the next `vm up` sees that process gone and deletes the clone, the lease, and the slot. The same cleanup runs when `vm up` crashes while it holds the lock, from the slot take until the launch reports the VM running, unless the lease names a live owner. A crash after the lock is released (during the guest agent wait or the worktree copy) leaves a normal lease. That VM stays until `vm down`.

`vm down`, a reclaim, and a failed or interrupted `vm up` release a VM with one plan, in this order: the clone (stop, then delete), the inbox, the fonts, the VM directory `/tmp/pr-review-qa/<vm>/` (only when it is empty), the Windows slot, and the lease. `<vm>-image.txt` and `<vm>-video/` are run results, so they stay. When the clone cannot be deleted, the fonts, the VM directory, the slot, and the lease stay, so admission still counts the VM, a recording of it still renders, and `vm down` can still find it. When a signal ends `tart stop` or `tart delete` early, `vm` runs it once more, within what is left of its bound. The other steps run after a failed step, and the command exits with the code of the first failure. After the admission, `vm up` creates the inbox `/tmp/pr-review-qa/<vm>/inbox/` as a real directory with mode 0700. It refuses with 64 when a symlink is at that path, and it deletes the inbox without following a symlink. On SIGINT, SIGTERM, or SIGHUP, `up` releases what it holds and then ends by the same signal, so the exit status shows the signal. When it holds something, it first prints one line to stderr that names what it releases and `vm down`. `vm` ignores a second signal until the release ends. A second terminal Ctrl-C also reaches the running `tart stop` or `tart delete`, and `vm` runs that command once more. A third Ctrl-C during that retry can stop it, and the release then leaves the VM and prints a warning that names `vm down`. `up` acts on a signal while it waits for the admission lock, during the guest agent wait (each probe of the agent has a 10 s bound), and between its other steps: after the admission, after the worktree copy, and after the guest setup. A signal during another step waits until that step ends, and the admission is the longest of them. A terminal Ctrl-C also stops the tart command of the current step. That step then fails, and `up` still ends by SIGINT, not with the exit code of the step. A signal during the release after a failed step also ends `up` by that signal.

## Environment

| Variable | Effect |
|---|---|
| `VM_PROFILE` | The project profile to read. Default: `~/.claude/local/vm/profile.json` |
| `QA_VM_OWNER_PID` | The process the VM serves, for callers that are not a Claude session (a scheduler sets it) |
| `PR_REVIEW_VM_WINDOW=0` | Same as `--headless` on `vm up` and `vm restart` |

## Project profile

`vm up`, `vm restart`, and the image steps read a project profile. `vm pull --to` reads only its `hostRoots`, and when the profile is invalid it warns and accepts only `/tmp/pr-review-qa/`. Other commands never read it, so a bad profile cannot break a running QA session. `vm` reads the file that `VM_PROFILE` names, or `~/.claude/local/vm/profile.json`. Keep the profile outside this repository: it names private paths, hosts, and secret names.

When no profile exists, `vm` copies the whole checkout into `~/wt` and adds no project setup. When the profile is invalid, those commands exit 78 and name the bad field. An unknown key is an error, so a typo cannot fall back to a default without a message.

Every section is optional.

| Key | Default | What it does |
|---|---|---|
| `version` | required, `1` | The profile format |
| `worktree.paths` | `["."]` | Git pathspecs, relative to the checkout. `vm up` copies only the tracked files under them into `~/wt`. `vm image warm` copies the same paths into `~/warm` |
| `fonts.ui`, `fonts.uiBold`, `fonts.mono` | none | `.woff2` files in the checkout. The video editor draws its captions and chips with them. Without them, it uses the system fonts |
| `hostRoots` | `[]` | Absolute or `~/` host directories where `vm pull --to` can write, in addition to `/tmp/pr-review-qa/`. A root that does not exist is ignored. `vm` resolves each root with `realpath`, so do not list a root that an agent can replace with a symlink (a root whose parent the agent can write) |
| `inputShims` | `[]` | CDP driver scripts in the checkout that take the `cdp.mjs` command line (`<port> <command> ...`). `vm up` keeps each driver as `cdp.real.mjs` and puts a shim in its place, so desktop clicks and keys become real macOS input and show in videos |
| `provision.files` | `[]` | `{host, guest}` pairs. `vm image provision` copies each host file (a leading `~` is your home) to `guest`, relative to the guest home, readable only by its owner |
| `warm.installs` | none | `{dir, command, lockfile, required}` entries. `vm image warm` runs `command` in `~/warm/<dir>`. The hash of each `lockfile` decides when warm is due again. A missing lockfile stops warm when `required` is `true` (the default) and skips the install when it is `false` |
| `warm.secretEnv` | `[]` | Environment variable names. `vm image warm` reads each one from an interactive zsh on the host and sends it to the guest on stdin for that one install only |
| `signin.tabs`, `signin.steps` | `[]` | Extra tabs that `vm image signin` opens after the Google tab, and the extra instructions it prints |
| `session.keepCookies` | `[]` | `{namePrefix, domain}` rules. The sealed session keeps the Google account cookies plus each cookie whose name starts with `namePrefix` on `domain` or one of its subdomains |
| `chrome.mediaOrigins` | `[]` | Origins that the Chrome policy lets use the microphone and camera without a prompt |

An example for a project with a web app under `app/`:

```json
{
  "version": 1,
  "worktree": {"paths": ["app", ".claude"]},
  "inputShims": [".claude/skills/drive-desktop/cdp.mjs"],
  "provision": {"files": [{"host": "~/.config/example/login.json", "guest": ".config/example/login.json"}]},
  "warm": {
    "installs": [{"dir": "app", "command": "bun install", "lockfile": "app/bun.lock"}],
    "secretEnv": ["REGISTRY_TOKEN"]
  },
  "signin": {"tabs": ["https://staging.example.com/app"], "steps": ["Click \"Sign in with Google\" in the staging tab and let it load."]},
  "session": {"keepCookies": [{"namePrefix": "_oauth2_proxy", "domain": "example.com"}]},
  "chrome": {"mediaOrigins": ["https://meet.google.com", "https://[*.]example.com"]}
}
```

## Development

```sh
bun install
bun test
bun run check
```

### How recording works

In the VM, `video/proxy.ts` sits in front of Playwright MCP. It logs each browser input with its screen position, and it sends clicks, typing, and key presses as real macOS input through `cliclick`. `vm up` replaces the VM copy of the desktop driver `cdp.mjs` with `video/cdp-shim.mjs`, which does the same for desktop input. `video/cli.ts` runs `screencapture`. macOS stops a running capture when another app starts a media capture (Chrome joining a Meet call), so `cli.ts` supervises it and starts a new segment each time.

On the host, `video/render.ts` joins the segments and holds the last frame across each gap, so the input marks stay aligned. It speeds up the pauses (each pause plays in 2 s or less), draws a ring at each click and a chip for each input, adds the step caption, and writes a 15 fps H.264 MP4.

### Layout

`src/` is the CLI. `src/args.ts` declares the commands with Commander, and `src/profile.ts` parses the project profile. The pure modules (`args.ts`, `profile.ts`, `lease.ts`, `doctor-core.ts`) have tests beside them. `video/` is the recorder, the input proxy, and the video editor. `vm up` copies the files listed in `src/config.ts` into the VM, where they run on the image's Bun.
