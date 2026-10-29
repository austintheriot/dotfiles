# vm

`vm` runs QA for one pull request in its own virtual machine (VM). On macOS, each VM is a Tart clone of the base image `pr-qa-base-mac`. On Windows, each VM is a Parallels clone of a base image `pr-qa-base-win-<slot>`. The VM holds a signed-in Chrome for web QA, a copy of the PR's checkout for desktop QA, and a screen recorder that edits each QA step into a short MP4 with the cursor, clicks, and keys marked.

Every command that acts on a VM names the VM by pull request (PR) number and platform: `<pr> <platform>`. The platforms are `mac` and `win`. See [Platforms](#platforms).

The tool is project-neutral. A project profile, a JSON file that lives outside this repository, says which checkout paths to copy, which files the image needs, and how to fill its package caches. See [Project profile](#project-profile).

## Install

You need a Mac with Apple silicon, [Homebrew](https://brew.sh), and [Bun](https://bun.sh) installed with Homebrew (`brew install oven-sh/bun/bun`). `bin/vm` uses Bun only from `/opt/homebrew/bin/bun` or `/usr/local/bin/bun`, and exits 69 when neither exists.

```sh
./install.sh
```

`install.sh` installs Tart, ffmpeg, and Softnet (it asks for your sudo password once), links `~/.local/bin/vm`, and runs `vm doctor`. Rerun it at any time: it skips what is already in place.

`vm doctor` names each missing piece and the command that fixes it. The last piece is the base image. To build it, follow [setup/README.md](setup/README.md).

## Quick start

```sh
vm up 1234 mac ~/code/project/pr-1234          # boot pr-qa-1234-mac with that checkout
vm exec 1234 mac 'cd app && bun install'       # run a command in ~/wt inside the VM
vm record start 1234 mac 1 'Open a new file'   # start recording QA step 1
vm record mark 1234 mac key Meta+n             # show a key press in the video
vm record stop 1234 mac                        # keep the sources in ~/Library/Caches/vm/drop/pr-qa-1234-mac-video/step-1/
vm render 1234 mac 1                           # edit the step into /tmp/pr-review-qa/pr-qa-1234-mac-step-1.mp4
vm pull 1234 mac /tmp/shot.png                 # copy a VM file to ~/Library/Caches/vm/drop/pr-qa-1234-mac/<run>/shot.png
vm down 1234 mac                               # delete the VM
```

In the VM, `cdp.mjs <port> open '<url>'` opens a URL in the current tab and shows an `Opened` chip.

The editor already shows typing it sees through the CDP (Chrome DevTools Protocol) driver as a `Typed` chip, and it masks password fields. Use `vm record mark <pr> <platform> note <text>` only for input the editor cannot see.

For web QA, add `vm browser <pr> <platform>` to an MCP (Model Context Protocol) config as a stdio server. It is a Playwright MCP server attached to the VM's Chrome. On `mac`, its clicks, typing, and key presses are real macOS input, so the cursor shows in recordings.

## Platforms

| Platform | Hypervisor | Base image | Status |
|---|---|---|---|
| `mac` | Tart | `pr-qa-base-mac` | Available |
| `win` | Parallels | `pr-qa-base-win-<slot>` (Windows 11 Arm64) | Available. Windows is not activated yet. See [Windows activation](#windows-activation) |

A VM name carries its platform: `pr-qa-<pr>-mac` or `pr-qa-<pr>-win`. A macOS VM and a Windows VM of one PR have separate leases and separate owners.

When the profile does not enable `win`, a command that names `win` exits 78 and prints `the profile does not enable win`. The default profile enables `mac` only. To enable `win`, add a `win` key to `platforms` in the profile. See [Project profile](#project-profile).

Windows needs Parallels Desktop Pro or Business 27.0.3 or later, and a Mac with Apple silicon. See [Windows isolation and network](#windows-isolation-and-network) and [Running commands on Windows](#running-commands-on-windows).

The old call form, with no platform, never runs. `vm exec 1234 'cd app'` exits 64 and prints the new form: `vm exec 1234 mac 'cd app'`. A default platform can act on the wrong VM.

## Commands

Every command that takes `<pr> <platform>` also takes the VM name that `vm list` prints in their place: `vm down pr-qa-179-mac` is `vm down 179 mac`. A VM name followed by a platform exits 64, and so does a legacy name such as `pr-qa-7`. Each message names the command to run instead.

| Command | What it does |
|---|---|
| `vm up [--headless] [--mic none\|loopback\|host] [--mic-access prompt\|granted] <pr> <platform> <worktree>` | Clone `pr-qa-base-mac` as `pr-qa-<pr>-mac`, boot it, and copy the tracked files under the profile's `worktree.paths` into `~/wt`. For `win`, clone the base of the Windows slot as `pr-qa-<pr>-win`, copy the files into `%USERPROFILE%\wt`, and print an activation note on stderr (see [Windows activation](#windows-activation)). Before `vm up win` starts a clone, it checks isolation, and it exits 78 when the check fails (see [Windows isolation and network](#windows-isolation-and-network)). The VM has no microphone by default. See [Audio](#audio). `--mic host` is for `win` only, so `vm up <pr> mac --mic host` exits 64. The lease records the audio options |
| `vm exec [--elevated] [--script <name>] <pr> <platform> <command-line...>` | Run one command line in the VM: zsh in `~/wt` on `mac`, PowerShell 7 in `%USERPROFILE%\wt` on `win`. The exit code is the command's. On `win`, a guest code above 124 becomes 125 (see [Exit codes](#exit-codes)). `--elevated` runs the command as the same desktop user with the administrator token. `--script <name>` runs a `.ps1` file that `vm push` copied, instead of a command line, and passes the words after `<platform>` to it as arguments. `--detach` starts the command from a scheduled task, so a process it starts outlives the exec (`win` only). `--stdin` sends stdin even when it is a socket (see [Running commands on Windows](#running-commands-on-windows)). Both options are for `win` only, so with `mac` they exit 64. See [Running commands on Windows](#running-commands-on-windows). Put every option before `<pr>`: `vm exec` treats each word after `<platform>` as guest text. When `~/wt` does not exist in the guest, `vm exec` prints `vm: ~/wt does not exist in this VM, so the command did not run` to stderr and exits 66. A guest command can also exit 66, so read stderr to tell the two apart. When the host reader of its stdout closes (for example `vm exec ... \| head`), it stops the command and exits 141. When the guest agent is not ready yet, it retries once, unless stdin carries data or the command already printed output. When the command fails, `vm exec` checks the VM network and can print a diagnosis line on stderr |
| `vm pull <pr> <platform> <vm-path>` | Copy one VM file to `~/Library/Caches/vm/drop/pr-qa-<pr>-<platform>/<run>/<name>`. `<run>` is `run-<UTC start of vm up>`, for example `run-20261028-134100`, so the files of an earlier VM with the same name stay in their own folder. A VM booted before runs existed has no `<run>` folder. `<name>` is the last segment of `<vm-path>`. stdout is one line: the host path. Copy the file from there to where you need it. `--to` exits 64 and names the drop path. See [Host file rules](#host-file-rules). When the guest agent is not ready, it retries the copy once from byte 0 |
| `vm screenshot <pr> <platform> <name>` | Capture the whole VM screen, then pull it to `~/Library/Caches/vm/drop/pr-qa-<pr>-<platform>/<run>/<name>.png` and print that path. `<name>` is letters, digits, `_`, and `-`, with no extension. On `win`, it grabs one desktop frame with the base's ffmpeg (`gdigrab`) as the desktop user. On `mac`, it runs `screencapture -x`. Use it for a desktop app or a system dialog, which the browser screenshot tools cannot see. A failed capture exits 69 and pulls nothing |
| `vm input <action> <pr> <platform> ...` | Send real OS input to the VM screen: `click <x> <y> [--right] [--double]`, `move <x> <y>`, `drag <x1> <y1> <x2> <y2> [--steps n]`, `key <key>`, or `type <text> [--submit]`. Prints `acted at <ISO time>`. See [Real input](#real-input) |
| `vm push [--secret] <pr> <platform> <name> [--to <vm-dir>]` | Copy one file from the VM's host inbox, `/tmp/pr-review-qa/pr-qa-<pr>-<platform>/inbox/<name>`, into the VM. Put the file in the inbox first. `vm push` reads no other host path. Without `--to`, the file goes to `~/xfer` in the VM (`%USERPROFILE%\xfer` on `win`). On `win`, `vm push` also leaves the file in the share inbox that `vm exec --script` reads. stdout is exactly one line: the guest path. For a token or a password, use `--secret` (see [vm push](#vm-push)). See [Host file rules](#host-file-rules) |
| `vm record start <pr> <platform> <step> <caption>` | Start a full-screen recording of one QA step. The step name is 1 to 32 letters, digits, or dashes. It returns after the first frame is captured. When the recorder refuses (for example, a step is still recording), it prints the reason and exits 65 |
| `vm record stop <pr> <platform>` | Stop the recording and copy its sources into `~/Library/Caches/vm/drop/pr-qa-<pr>-<platform>-video/step-<step>/`. It renders nothing. stdout is the step directory and nothing else. The last stderr line is the next command, `next: vm render <pr> <platform> <step>`. The step in the guest's `recording.json` must equal the step that `record start` recorded on the host. When the two differ, or the host has no record, it exits 65, keeps nothing, and deletes nothing. The sources then stay in `<vm>-video/incoming/`. After the host keeps the sources, it deletes the guest movie files |
| `vm render <pr> <platform> <step>` | Edit a stopped step from its kept sources in `~/Library/Caches/vm/drop/<vm>-video/step-<step>/` into `/tmp/pr-review-qa/pr-qa-<pr>-<platform>-step-<step>.mp4`. Run it inside the agent sandbox. stdout is the MP4 path and nothing else. `vm down` deletes the fonts of the VM and never touches the drop root. After `vm down`, a render prints a `WARNING:` line and uses system fonts. A failed render exits 70 |
| `vm record rerender <pr> <platform> <step>` | Renders nothing and exits 64. The message names the `vm render` command to run instead. `vm record` runs outside the agent sandbox, and the render must run inside it. This form goes in the next release |
| `vm record mark <pr> <platform> key\|note <text>` | Show a key press or a described action in the video. The text is at most 40 characters |
| `vm record pause <pr> <platform> [reason]` | Stop capturing until `resume`. Use it only for a step that shows a secret in plain text. The reason (default `human sign-in`, at most 40 characters) shows on a dark card in the video |
| `vm record resume <pr> <platform>` | Start capturing again after `pause`. It returns after the first frame is captured, so the next action is in the video |
| `vm browser <pr> <platform>` | Stdio Playwright MCP server attached to the VM's Chrome |
| `vm restart [--headless] [--mic none\|loopback\|host] <pr> <platform>` | Stop the VM and boot it again. Without `--mic`, it keeps the device the lease records. `--mic` changes the device and keeps the microphone permission. When admission refuses or the relaunch fails, the lease keeps the device the VM booted with. `--mic-access` exits 64, because only a fresh clone can be trusted as "not granted". `~/wt` and its builds stay, and the lease stays. Use it when the network breaks after the host sleeps (Softnet), and after any guest reboot. It runs the same guest setup as `vm up`, without the worktree copy. It applies the same ownership rule as `vm up`: it refuses a VM that another live session owns, or a running VM with no lease |
| `vm image build <platform> [--checkout <path>]` | Run only the image steps that are due. For `mac`, the steps are `provision`, `grant`, `audio`, `approve`, `warm`, `signin`. For `win`, the steps are `provision`, `isolate`, `display`, `logon`, `prompts`, `audio`, `signin`, `warm`. Windows has no `approve` step. Needs a terminal. Without `--checkout`, it skips `warm`. When only the old base name `pr-qa-base` exists, it first renames that base to `pr-qa-base-mac` (it refuses with 73 while `pr-qa-base` runs). See [Migration](#migration). The host keeps the step markers and the Google session state of each base under its own name in `~/.cache/pr-review/vm-image-state.json` |
| `vm image provision <platform>` | Install the toolchain and copy the profile's `provision.files` into the base of that platform |
| `vm image grant <platform>` | Grant every macOS permission QA needs in `pr-qa-base-mac`, except the microphone and the camera: it removes their grants from the base, so a clone starts at the fresh-user defaults. Nothing grants the camera. `vm up` warns when the base was granted before this change. Needs SIP off in the guest |
| `vm image audio <platform>` | Install BlackHole 2ch in `pr-qa-base-mac` and park its plug-in in `/Library/Audio/Plug-Ins/HAL.disabled/`, so a clone has no input device until `vm up --mic loopback` connects it |
| `vm image approve <platform>` | Show the macOS prompts that no script can answer, in the VM window, and wait for you to click Allow. Then ask for confirmation. `vm up` warns when the approval is older than 28 days. Needs a terminal |
| `vm image signin <platform>` | Restore or capture the Google session in `pr-qa-base-mac`'s Chrome, then store it sealed on the host. Needs a terminal for the guided sign-in |
| `vm image warm <platform> <checkout>` | Fill the package caches in `pr-qa-base-mac` with the profile's `warm.installs`, run on a copy of the checkout |
| `vm session inject-electron <pr> <platform> [--port <port>] [--url <substring>]` | Write the stored Google cookies into an Electron app in the PR VM, so an OAuth2 Proxy page passes without a password |
| `vm down [--force] <pr> <platform>` | Stop and delete the VM, then delete its inbox, its Windows slot, its lease, and its fonts. Then delete `/tmp/pr-review-qa/<vm>/` when it is empty. `<vm>-image.txt` stays. `vm down` runs inside the agent sandbox, so it cannot delete the drop root. It refuses with 73 a VM that another running session owns. `--force` deletes that VM anyway, with the same full cleanup, and prints `vm: --force: deleting it anyway: <vm> belongs to pid <n>, which is still running` on stderr. The session that owned the VM loses it. `--force` still refuses a lease that this vm cannot read, because its owner is unknown. See [The rule](#the-rule) |
| `vm log <pr> <platform>` | Print the run log of one VM: one JSON line for each `vm` command that named the VM. See [vm log](#vm-log). A VM with no log exits 66 and names the path |
| `vm setup network` | Load the pf rules that keep Windows guests off this Mac and the local network. Run it as `sudo vm setup network` in a terminal. It is not tied to one VM. See [Windows isolation and network](#windows-isolation-and-network) |
| `vm list [--json]` (alias `vm ls`) | List the QA VMs of every enabled platform with platform, state, slot, audio, and the session that owns each one. See [vm list](#vm-list) |
| `vm doctor [<platform>]` | Check that this Mac can run QA VMs, and show which profile `vm` reads. See [vm doctor](#vm-doctor) |

`vm up` warns when the Google session in the new VM is signed out or expired. When it does, run `vm image signin mac`.

`vm <command> --help` shows the arguments for each command.

### vm log

Each `vm` command that names a VM appends one JSON line to `~/Library/Logs/vm/<vm>.jsonl`. The line has `at`, `vm`, `verb`, `pid`, `ppid`, `exit`, and `durationMs`. A failed command also has `diagnosis`: the first line of its error, at most 300 characters. An `exec` line has `detail` with the SHA-256 and the length of the command line, the token, and the script name. The log never holds the command line text or stdin, because a command line can carry a token. `vm down` does not delete the log, so it is the record of a run after the VM is gone. When the log cannot be written (for example, inside the agent sandbox), `vm` prints one warning and the command keeps its exit code.

### Real input

`vm input` drives the real mouse and keyboard of the guest, so the OS does its own hit test. Use it for anything a synthetic page event bypasses: a window caption or drag region, a window edge, a system dialog, a native menu. Coordinates are guest screen pixels, measured from the top-left corner of a `vm screenshot`. A coordinate must be a number of 0 or more. On `win`, a point outside the screen is clamped to the screen edge.

`drag` presses the left button at the first point, moves to the second point in `--steps` equal moves (12 by default), and releases there. On `win`, it holds the button for 150 ms after the press and waits 16 ms after each move. Windows starts its window-move loop late, so an instant drag on a window caption moves nothing. When the guest cannot perform an action (for example, a key name that Windows input does not know), the command exits 69 and names the reason.

While a step records, each action is logged in the step's timeline at the time the guest acted, so `vm render` shows it: a ring for `click` and `drag` (at the end point), and a chip for `key` and `type`. The chip for `type` shows the number of characters, never the text, because the text can be a password. `move` logs nothing. A mark that fails prints `vm: the <action> happened, but the video will not show it: <reason>` on stderr, and the command still exits 0.

### vm list

`vm list` reads the VM list of every enabled platform's hypervisor. That is `tart list` for `mac` and `prlctl list` for `win`.

When one platform fails, `vm list` prints `WARNING: <platform> VMs are not listed: <reason>` to stderr, skips that platform, and lists the others. A platform whose hypervisor tool fails is skipped the same way. `vm list` never needs `mac` to be enabled. When every enabled platform fails, it exits 69, because an empty list reads as "no VMs". With no VMs, the text output is `no QA VMs`.

`--json` prints one line to stdout, `{"data": [...]}`. The rows are sorted by `pr`, then `platform`. The text output has the same order. Each row has these fields:

| Field | Value |
|---|---|
| `name` | The VM name |
| `platform` | `mac` or `win` |
| `pr` | The PR number |
| `state` | `stopped`, `running`, `suspended`, `paused`, `transitioning`, or `missing` |
| `lease` | `none`, `owned`, `ownerless`, or `unknown` for a lease version that this `vm` cannot read |
| `slot` | The Windows slot, when the VM holds one |
| `audio` | `{mic, access}`, when a lease records it |
| `owner` | `{pid, alive}`, only when `lease` is `owned` |

### vm doctor

`vm doctor` prints one row for each check to stdout, not to stderr. A passing row starts with `ok`. A failing row starts with `MISSING` and is followed by a `fix:` line. The last line says that the host is ready, or counts the missing pieces.

Without a platform, `vm doctor` checks the profile, each platform that the profile enables, the free disk, and the local Time Machine snapshots. It also reports any bare names left from before the rename (see [Migration](#migration)). A local snapshot can hold the disk blocks of a deleted clone, so the space does not come back until the snapshot goes. The `local snapshots` row is always `ok`. When `tmutil listlocalsnapshots /` fails, the row says that the query failed. With a platform, it runs the same checks for that platform only.

If no row fails, the exit code is 0. If a row fails, the exit code is the code of the first failing row. Every failing row carries a code.

| Case | Exit |
|---|---|
| `vm doctor <platform>` names a platform that the profile does not enable, or the profile is invalid | 78 |
| A `win` host check fails: the Parallels version or edition, the guest tools state, or the VM list of `prlctl` | 69 |
| A `win` base is missing, the guest tools are not built or are older than their sources, or a licensed base is not activated | 66 |
| A `win` base has host sharing on | 78 |
| A host tool is missing or too old: Apple silicon, `bun`, `tart`, `softnet`, `ffmpeg`, Google Chrome, or `vm` on `PATH`. The `ffmpeg 7.0 or later` row reads `ffmpeg -version` and `ffprobe -version`. It fails for a version before 7.0, because the video editor passes the filter graph with `-/filter_complex`, which ffmpeg 7.0 added. It also fails when it cannot read the version, and it then prints the first line of the output. The fix is `brew upgrade ffmpeg` | 69 |
| The base image, an image step, the loopback driver in the base, or the Google session is missing or lapsed | 66 |
| Free disk is 10 GB or less | 74 |
| The free disk space could not be read | 69 |

## Machine-readable output

These lines are a contract, because scripts parse them.

| Output | Where | Form |
|---|---|---|
| `image: <versions>` | stdout of `vm up` and `vm restart` | One line: `image: macOS <version>, Chrome <version>, node <version>, bun <version>, cliclick <version>, image provisioned <date or unknown>`. When the version query fails, the line is `image: unknown: the version query failed`. The same text, without `image: `, goes to `/tmp/pr-review-qa/<vm>-image.txt` |
| `WARNING: <reason>` | stderr | One line for each unexpected case. Examples: the Google session is signed out, the base image needs `vm image grant mac`, a render has an input warning, and `vm list` skipped a platform. When Chrome does not open its port, `vm up` prints `<vm> ready` and then `WARNING: Chrome did not open port <port>, so qa-browser will fail` on its own line |
| `vm record stop` | stdout | The step directory `~/Library/Caches/vm/drop/pr-qa-<pr>-<platform>-video/step-<step>` (home expanded), and nothing else |
| `vm record stop` | stderr | The last line is `next: vm render <pr> <platform> <step>` |
| `vm render` | stdout | The path of the MP4, and nothing else. When the render fails, stdout is empty |
| `vm push` | stdout | One line: the guest path |
| `vm pull` | stdout | One line: the host path `~/Library/Caches/vm/drop/<vm>/<run>/<name>` (home expanded) |
| `vm list --json` | stdout | `{"data": [...]}`. See [vm list](#vm-list) |

Status lines of `vm record start`, `mark`, `pause`, and `resume` go to stdout and are not a contract.

When the guest agent is not ready and stderr is a terminal, `vm exec` prints a dim `vm: guest agent not ready, retrying once` line to stderr. When stderr is not a terminal, it prints no note. The retry happens in both cases.

## Exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | Success | |
| 1 | `vm` crashed with an error that it did not expect. No known failure exits 1. A guest command (`exec`) or the guest recorder (`record start`, `mark`, `pause`, `resume`) can also return 1, because `vm` passes their exit code through | Report the stack trace |
| 64 | Bad arguments, `vm record rerender` (it names `vm render` instead), a worktree path that does not exist (`up`), the old call form with no platform, an option that the platform does not take (`--elevated`, `--script`, or `--mic host` with `mac`, `--mic-access` on `restart`), `--to` on `pull` (the message names the drop path), a file name that `pull` or `push` refuses (see [Host file rules](#host-file-rules)), or a file name longer than 238 bytes in UTF-8 (`pull`, `push`), because the temp name adds 17 bytes to the 255-byte limit | Read the usage line or the reason it prints |
| 65 | The recorder refused (`record start`, `record stop`, and the other `record` commands). Or `record stop` found a guest `recording.json` that names no step, or names a step that is not a step name | Read the reason it prints. The sources stay in `<vm>-video/incoming/`. For a step problem, run `vm record start` again |
| 66 | A file to read is missing (`pull`, `push`, `render`), `vm doctor` found the base image, an image step, or the Google session missing, `~/wt` is missing in the guest (`exec`), the VM does not exist (`restart`), `pr-qa-base-mac` is missing (image steps), only the old base name `pr-qa-base` exists (`up` and every image step except `vm image build`, and the message prints `tart rename pr-qa-base pr-qa-base-mac`), a provision file is missing (`vm image provision`), a required warm lockfile is missing (`vm image warm`), the clone has no BlackHole driver (`vm up --mic loopback`, fix: `vm image audio mac`), or the stored Google session is missing or invalid (`vm session inject-electron`) | Check the path. For `restart`, run `vm up`. For the image steps, follow [setup/README.md](setup/README.md). For the old base name, run `vm image build mac` or the printed `tart rename` command. For the session, run `vm image signin mac` |
| 69 | The VM did not boot, a `tart` command ran longer than its time bound (see [Admission](#admission)), `restart` could not stop it, `up` could not delete the old clone of that PR (it releases the lease), `up`, `restart`, or `down` could not read the VM list (`tart list` failed, could not start, or printed an unexpected shape), `vm list` could not read the list of any enabled platform, a command that acts on a PR's VM could not read the process table or a lease file (so ownership is unproven and the VM is left alone), a guest run of `vm exec` on `win` was lost (the guest did not start it, or restarted while it ran) or its VM is not running, Bun is missing or too old, a guest step of `vm image provision` failed, `vm image approve` or `vm image signin` has no terminal, `--mic host` has no terminal on stdin, SIP is on in the guest (`vm image grant`), `vm image approve` was not confirmed, the Keychain read failed (`vm image signin`), `tart delete` failed (`vm down`), `ps` failed (`vm list` and every ownership check), a file copy into the guest failed (`vm push`), the loopback device check in the guest failed (`vm up` and `vm restart`), or `vm doctor` found a host tool missing | Read the reason it prints, then run `vm doctor`. For a missing terminal, run the command yourself in a terminal |
| 70 | The recorder in the guest printed a result that does not match the protocol, or it crashed during `record stop`. Or the render failed (`render`) | Read the reason it prints. For the recorder, run `vm record stop` again, or `vm down` and `vm up` to get a new VM. For a failed render, the sources stay in the step directory: run the `vm render` command that the message names |
| 73 | Another live session owns that PR's VM (`up`, `restart`, `exec`, `pull`, `push`, `record`, `browser`, `session inject-electron`, `down`), `up` found a VM of that PR that is not stopped and whose lease owner exited (only `vm down <pr> <platform>` clears it, so a retry does not help), `up` or `restart` found the VM in any state except stopped (running, suspended, paused, or transitioning) with no lease, a lease has a newer version than this `vm` reads, another `vm` command held the lock of that VM for 30 s, `pr-qa-base-mac` is running (every image step and `vm up`), or the old `pr-qa-base` is running (`vm image build`) | Wait for it, or ask its owner (`vm list`). For a VM whose owner exited, run the `vm down` command that the message names |
| 74 | `vm up`, or `restart` of a stopped or suspended VM, found 10 GB or less of spare disk. `up` reclaims abandoned VMs first, so their space counts as free. Or `vm doctor` found 10 GB or less of free disk. Or `exec`, `push`, or `record start` found less than 3 GB of free disk. Or `record stop` could not copy a source file from the guest. Or `vm` could not delete a file or directory under `/tmp/pr-review-qa` or the drop root (`record stop`, `render`, `down`, `up`), and the message names the path. A failed delete in the 7-day cleanup of `pull` and `record start` prints a `WARNING:` line and does not exit 74. Or `record stop` or `render` found a file named like a kept segment (`segment-<n>.mov` on `mac`, `segment-<n>.mkv` on `win`) with no segment number, so the render cannot order it. Or `pull` or `record start` or `record stop` found a directory from home down to the drop root that is a symlink, is not a directory, or has another owner, and the message names it | For `up`, `restart`, `exec`, `push`, and `record start`: free disk space, then retry. For a failed copy, read the reason it prints. The guest files stay in the VM, and `<vm>-video/incoming/` holds the files that arrived. For a failed delete: fix the permissions of the path it names, or delete that path, then retry. For a segment name: delete or rename that file in the step directory, then run `vm render`. For the drop root: make the path that it names a real directory that you own |
| 75 | The host already runs two macOS guests, Tart or Parallels, the most macOS allows (`up`, or `restart` of a stopped or suspended VM). The admission check or `tart run` reports the limit. Or `up` or `restart` waited 1231 s for the admission lock (see [Admission](#admission)) | Retry later. Never stop another session's VM. A full host can also follow a spent reclaim credit (see [VM ownership](#vm-ownership)): retry, and the next `up` reclaims the VM that this `up` left |
| 78 | `VM_PROFILE` is set for `exec`, `pull`, or `record`, which read only the default profile. Or the profile is invalid (`up`, `restart`, every image step, `vm doctor`). Or the profile has no `warm` section (`vm image warm`), or a command names a platform that the profile does not enable. Or `vm up win` found host sharing on in the clone. Or a step of `vm image build win` found host sharing on in the stopped base, or `logon` found automatic sign-in off (see [Windows isolation and network](#windows-isolation-and-network) and [Windows sign-in](#windows-sign-in)) | Read the reason it prints, then fix the profile. `vm doctor` shows the same reason |
| 125 | `vm exec` on `win`: the guest command exited with a code outside 0 to 124. `vm` prints `vm: guest exit code <n> (0x<hex>)` on stderr. When the guest code is only the low 8 bits of the real code, `vm` prints a note about that first. That note also appears for a code from 0 to 124, and then it is the only note | Read the note for the real code |
| 141 | `exec`: the host reader of stdout closed (for example `vm exec ... \| head`), and `vm` stopped the guest command | Nothing. This is the shell's closed-pipe code |

When `vm up` gets SIGHUP, SIGINT, or SIGTERM, it ends by that signal, so the shell shows exit 129, 130, or 143. See [Interrupting `vm up`](#interrupting-vm-up).

## VM ownership

macOS runs at most two macOS VMs at a time, so an abandoned VM blocks everyone. `vm up` writes a lease to `~/.cache/pr-review/vm-leases/` that names the owner: the nearest `claude` session above the caller, or the process in `QA_VM_OWNER_PID`. Before it clones, `up` deletes stopped VMs whose owner has exited and stopped VMs with no lease. It also deletes a VM in any state, running included, when its lease is a reservation of a `vm up` process that exited and the lease names no live owner. It deletes no other running VM.

One `up` tries at most 2 reclaims. Each candidate that `up` checks again under the lock of that VM counts as one, also when the VM is already gone or the reclaim fails. It leaves the rest for the next `up`. A spent credit can end in exit 75 on a full host. Suppose both credits go to candidates that are already gone or that fail to delete. A third abandoned VM then stays in place. If the host runs two macOS VMs, `up` refuses with 75, although a reclaimable VM waits. Retry. The next `up` has its own 2 credits and reclaims that VM.

When `up` cannot stop or delete a VM, it prints one line that names the VM and the cause, counts the VM as occupied, and continues. Apart from the reclaims, `up` deletes only VMs of its own PR: the old clone before it clones, and the new clone when a later step of `up` fails or `up` gets SIGINT, SIGTERM, or SIGHUP.

Every command that acts on a PR's VM refuses with exit 73 when a different live session holds its lease. A lease whose owner exited blocks nobody, because a resumed session gets a new pid. The one exception is `vm up`: when the VM of its own PR is not stopped and its owner exited, `up` leaves the VM alone and exits 73. A retry does not clear that VM, so the exit is not 75. The message names `vm down <pr> <platform>` as the way to remove it.

Leases are schema v2 files named `pr-qa-<pr>-<platform>.json`. `up`, `restart`, and `down` hold a lock directory per VM in `~/.cache/pr-review/vm-leases.locks/` while they check and change a lease. The installed older `vm` takes no lock, so a race between it and this `vm` on one VM cannot be closed. For the older names and files, see [Migration](#migration).

## Admission

`vm up` decides under one host lock, `~/.cache/pr-review/vm-leases/admission.lock`. Under the lock, `up` checks that it can claim the VM, reclaims abandoned VMs on every enabled platform, checks the guest limit and the disk, writes the lease (and the Windows slot), clones, and launches. It releases the lock when `tart run` reports the VM running. It waits for the guest agent after it releases the lock. `vm restart` holds the same lock from the stop until the launch reports the VM running, so no `up` takes the guest that the restart frees for that moment. When the VM to restart is stopped, `restart` runs the same guest-limit and disk checks as `up` before it launches, so it also refuses with 74 at 10 GB or less of spare disk.

`vm up` and `vm restart` wait for the lock. The wait limit is the longest time one `up` can hold the lock under the bounds below, plus 60 s: 1231 s. That worst case counts every `tart list` with both platforms enabled, the one `prlctl list` of the guest census, 2 reclaims, the delete of the old clone, the clone, the launch, the cleanup of a failed launch, and two 30 s waits for the lock of its VM. After that, the waiting command exits 75.

The guest limit counts every macOS guest on the host: each Tart VM that runs, and each Parallels VM whose OS is macOS and that runs, when `prlctl` is on the PATH. The refusal names each guest with its hypervisor. A Windows guest and a suspended guest do not count. A guest that `vm` cannot see, such as one that another app runs, still makes `tart run` fail with the limit text. Then `up` exits 75 and deletes the clone.

The disk check refuses with 74 when spare disk is 10 GB or less. Spare disk is free disk minus 5 GB for each running Windows clone that `prlctl` lists, whichever platform `up` starts. `vm exec`, `vm push`, and `vm record start` check a lower floor before they act. Below 3 GB of free disk, they exit 74 and print the free space.

A hung `tart` command under the lock blocks every other `vm up` and `vm restart`. So `vm` gives each one a time bound:

| Command | Bound |
|---|---|
| `tart list` | 30 s |
| `prlctl list` | 60 s |
| `tart clone` | 120 s |
| `tart stop` | 90 s |
| `tart delete` | 60 s |
| `tart run`, until it reports the VM running | 30 s |

When a command runs past its bound, `vm` kills it and exits 69. The message names the command, the bound, and the VM. The lease and the slot of a failed `up` name that `up` process. When `up` cannot delete the clone, the next `vm up` sees that process gone and deletes the clone, the lease, and the slot. The same cleanup runs when `vm up` crashes while it holds the lock, from the slot take until the launch reports the VM running, unless the lease names a live owner. A crash after the lock is released (during the guest agent wait or the worktree copy) leaves a normal lease. That VM stays until `vm down`.

When the Windows guest agent does not answer in time (after `vm up`, `vm restart`, or an image step), `vm` reads the host process table. When processes use 85% or more of the Mac's cores, the message adds a note: the CPU use, the core count, and the three busiest processes. A Parallels guest on a saturated Mac boots many times slower. On 2026-10-28, a cold boot at 0% host idle took 13 minutes instead of under 1. Free the CPU, then run the command again.

### Teardown

`vm down`, a reclaim, and a failed or interrupted `vm up` release a VM with one plan, in this order: the clone (stop, then delete), the inbox, the fonts, the VM directory `/tmp/pr-review-qa/<vm>/` (only when it is empty), the Windows slot, and the lease. `<vm>-image.txt` is a run result, so it stays. The recording is in the drop root, and the release never touches the drop root. When the clone cannot be deleted, the fonts, the VM directory, the slot, and the lease stay, so admission still counts the VM, a recording of it still renders, and `vm down` can still find it. The other steps run after a failed step, and the command exits with the code of the first failure.

When a signal ends `tart stop` or `tart delete` early, `vm` runs that command once more, in what is left of its bound. A command that ran past its bound is not run again. When the retry also ends by a signal, two cases follow:

- For `tart stop`, the release goes on to `tart delete`.
- For `tart delete`, the release leaves the VM when it is still listed. `vm down` then exits with the failure. A failed `up` prints a warning that names `vm down <pr> <platform>`. A reclaim prints a note and leaves the VM for the next `up`.

After the admission, `vm up` creates the inbox `/tmp/pr-review-qa/<vm>/inbox/` as a real directory with mode 0700. It refuses with 64 when a symlink is at that path, and it deletes the inbox without following a symlink.

### Interrupting `vm up`

On SIGINT, SIGTERM, or SIGHUP, `up` releases what it holds and then ends by the same signal, so the exit status shows the signal. When it holds something, it first prints one line to stderr that names what it releases and `vm down`. `vm` ignores a second signal until the release ends.

A second terminal Ctrl-C also reaches the running `tart stop` or `tart delete`, because the terminal sends it to the whole process group. `vm` then runs that command once more, as described under [Teardown](#teardown). A third Ctrl-C can end the retry.

`up` acts on a signal while it waits for the admission lock, during the guest agent wait (each probe of the agent has a 10 s bound), and between its other steps: after the admission, after the worktree copy, and after the guest setup. A signal during another step waits until that step ends, and the admission is the longest of them. A terminal Ctrl-C also stops the tart command of the current step. That step then fails, and `up` still ends by SIGINT, not with the exit code of the step. A signal during the release after a failed step also ends `up` by that signal.

## Migration

The platform change renamed the base image, the VM names, and the lease files. `vm` reads the old forms for a transition. Nothing in this section needs a manual step, except the base rename when you do not run `vm image build mac`.

### Base rename

The base `pr-qa-base` is now `pr-qa-base-mac`.

- `vm image build mac` renames `pr-qa-base` to `pr-qa-base-mac` once, when the old name exists and the new name does not. It prints `renamed pr-qa-base to pr-qa-base-mac`. It exits 73 while `pr-qa-base` runs.
- Every other command that needs the base (`vm up` and each image step) exits 66 when only the old name exists. The message prints `tart rename pr-qa-base pr-qa-base-mac`. Run that command, or run `vm image build mac`.
- The host image state file, `~/.cache/pr-review/vm-image-state.json`, is now keyed by base name. `vm` reads the old file, which holds one base, as the state of `pr-qa-base-mac`. It also copies the `pr-qa-base-mac` entry to the top level of the file, because the older `vm` reads only the top level.

### Bare VM names

A VM that an older `vm` started is named `pr-qa-<pr>`, with no platform. For one release, `exec`, `pull`, `push`, `record`, `browser`, `session inject-electron`, `restart`, and `down` reach a running bare VM for `<pr> mac`, when `pr-qa-<pr>-mac` does not exist. `up` never creates a bare name.

- `down` on a bare VM deletes the VM. It then deletes the v1 lease file if the holder is the caller or the holder exited. It keeps the file while another live process holds it.
- A stopped bare VM is not reached. `down` and `restart` print `tart delete pr-qa-<pr>` as the way to remove it.

### Version 1 leases

An older `vm` writes v1 lease files, named `pr-qa-<pr>.json`. `vm` reads each one as a `mac` lease. It writes only v2 files, and it deletes a v1 file only as `down` does above. A lease with a version that this `vm` cannot read blocks the VM with exit 73, and `vm list` shows `lease` as `unknown`.

### When the compatibility code goes

A later change deletes the bare-name and v1 code. It goes only when `vm doctor` reports no bare VMs and no bare leases. While any remain, `vm doctor` prints a `bare names left` row that names them. When the row is absent, none remain.

## Host file rules

### The rule

The agent sandbox config runs `vm exec`, `vm pull`, and `vm record` outside the sandbox. Every other `vm` command runs inside it, `vm render` too. An unsandboxed `vm` command writes host files only under the drop root, `~/Library/Caches/vm/drop`. No sandbox `allowWrite` entry covers the drop root or a parent of it, so the agent cannot create, rename, or link anything there. A sandboxed command only reads the drop root, because the sandbox refuses a write there.

### Threat model

The agent runs as the same user as `vm`. The sandbox `allowWrite` list is `~/.cache/pr-review`, `/tmp`, `/private/tmp`, `~/.npm`, `~/Library/Caches/Yarn`, `~/Library/Caches/electron`, `~/Library/Caches/electron-builder`, `~/.cache/yarn`, and `~/.bun`. The agent also writes its working directory. So an unsandboxed `vm` command keeps no state in a directory that the agent can write, and it opens each file there without following a link. Work that reads files the agent chose, such as the render, runs inside the sandbox, so the sandbox read rules apply to it.

The agent sandbox must not run `vm render` unsandboxed, must not grant writes to vm's install directory, and must not grant writes to the drop root or a parent of it. `vm` does not enforce that sentence. The sandbox config enforces it.

An unsandboxed command inherits the environment of the agent. `bin/vm` runs under `/bin/sh -p`, so the shell does not import `SHELLOPTS`, `BASH_ENV`, or exported functions. Its first statement sets `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, it unsets `CDPATH`, and it calls every command by its absolute path. So no caller variable runs code in the launcher. The `-p` rule holds for the bash 3.2 that `/bin/sh` starts on macOS. No test ran it with dash or zsh selected as `/bin/sh`. `bin/vm` then starts Bun under `env -i`. It sets `HOME` from the password database (`id -P`), `BUN_INSTALL_CACHE_DIR` to `~/Library/Caches/vm/bun-install`, and `PATH` to `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:~/.local/bin`, with `~/.local/bin` last because Tart can live there. It passes only the variables in [Environment](#environment). `vm` itself reads the home and the user name from the password database, never from `$HOME` or `$USER`. The user name names the Keychain account of the Google session key. `vm exec`, `vm pull`, and `vm record` read only `~/.claude/local/vm/profile.json`, which the sandbox cannot write. When `VM_PROFILE` is set, they exit 78 and name it. The render runs headless Chrome. No test ran that render under the macOS Seatbelt sandbox.

### Exit codes of a refusal

Every refusal exits 64, except a missing file, which exits 66, a guest recording step that is not a step name, which exits 65, and a drop root chain that is not real directories that you own, which exits 74.

### Reads in a directory that the agent can write

- `vm` opens each file that it reads or copies in such a directory once, with `O_NOFOLLOW` and `O_NONBLOCK`. It uses the file only when the open file is a regular file with one link. So a symlink, a hard link, or a FIFO at the name is refused, and a FIFO never makes `vm` wait.
- This rule covers the lease files in `~/.cache/pr-review/vm-leases/`, the sources that `vm record stop` reads, and the font files that `vm up` copies. A lease file that `vm` refuses exits 69, so the VM is left alone. A lease directory that is a symlink or not a directory exits 64. A refused font prints the reason, and the videos use the system fonts.

### vm push

- `vm push` reads only the inbox of the VM, `/tmp/pr-review-qa/<vm>/inbox/<name>`. Fill the inbox with a sandboxed `cp`, so the sandbox's read rules apply.
- `<name>` has no directory part. It starts with a letter or a digit, and it holds only letters, digits, dots, underscores, and dashes (`^[A-Za-z0-9][A-Za-z0-9._-]*$`). It is not `.git` or `.claude` in any letter case.
- `/tmp/pr-review-qa`, the VM directory, and the inbox must be real directories that you own. A symlink at any of them is refused.
- `vm push` refuses a symlink, a hard link (a file made with `cp` has one link), and a non-regular file. It opens the file once, without following a symlink. It copies from that open file, so a swap of the name after the checks changes nothing.
- `vm push --secret <pr> <platform> <name>` is for a token or a password file. It sends the bytes on exec stdin, never through the share or a command line, and writes `~/xfer/<name>` (`%USERPROFILE%\xfer\<name>` on `win`) so that only the desktop user can read it. On `win`, the write runs as SYSTEM and sets the access list with `icacls`, as the provision files do. On `mac`, it uses `umask 077`. After the guest copy, `vm push` deletes the inbox copy. When that delete fails, it prints a warning with the path, and the push still succeeds. `--secret` cannot take `--to`, and the file is not left in the share inbox, so `vm exec --script` cannot run it.

### vm pull

- `vm pull` writes the file to `~/Library/Caches/vm/drop/<vm>/<run>/<name>` and nowhere else. `<run>` comes from the lease and passes the same name rule. `<name>` is the last segment of the VM path. It follows the same name rule as `vm push`. The guest path chooses only the name, never the directory.
- `vm pull` has no `--to`. Copy the file from the drop path that it prints.
- `vm` creates the drop root and `<vm>/` with mode 0700. Before each write, it checks every directory from your home down to `<vm>/` with `lstat`. Each one must be a real directory that you own. Otherwise `vm pull` exits 74 and names the path. This check proves that the drop root is outside the sandbox. The agent cannot write those directories, so it cannot race the check.
- `vm pull` refuses an existing symlink, hard link, or non-regular file at the target name. It writes the bytes through a temp file that it creates itself (mode 0600, `O_EXCL`, never through a symlink), and it renames the file into place.
- `vm down` runs inside the sandbox and cannot delete the drop root. So each `vm pull` and `vm record start` first deletes the entries in the drop root whose modification time is more than 7 days old. It deletes a symlink as a link and never follows it. A failed delete prints a `WARNING:` line, and the command goes on.

### vm record

- `vm record` writes everything on the host under `~/Library/Caches/vm/drop/<vm>-video/`: the sources directory `incoming/`, the kept `step-<step>/` directories, and the segments, `recording.json`, `timeline.jsonl`, and stop logs in them. `vm` creates and checks `<vm>-video/` as `vm pull` does `<vm>/`, and a broken chain exits 74. `record stop` prints the drop path of the step that it kept.
- The guest writes `recording.json`, so its step is untrusted. `vm record stop` keeps the sources under that step only when the step is a step name. Otherwise it keeps nothing and exits 65. The step name rule is the guard for the path, so a guest step cannot name a directory outside `<vm>-video/`.
- `vm` keeps no host state for a recording. The guest or the agent can choose which valid step name `vm record stop` keeps. That choice changes only which `step-<step>/` directory the sources go to.
- A step name is 1 to 32 letters, digits, or dashes. `vm` checks this rule at every place that builds a host path from a step: the step directory and the MP4 name.
- `vm render` runs inside the agent sandbox, so the sandbox read rules bind the renderer, ffmpeg, and Chrome. It reads the kept step from the drop root and writes nothing there. The renderer writes the MP4 in a work directory `/tmp/pr-review-qa/<vm>-render-<random>/` first. It also makes the scratch directories `qa-video-render-*`, `qa-video-join-*`, and `qa-video-chrome-*` in the temp directory. The launcher drops `TMPDIR`, so that directory is `/tmp`. `vm` then copies it to `/tmp/pr-review-qa` through a temp file and a rename, and deletes the work directory one directory at a time. A symlink at the MP4 name loses only its name. `vm` writes `<vm>-image.txt` the same way.
- `vm` deletes a directory one directory at a time. It changes into each directory and checks it with `realpath` before it deletes the entries in it.

## Audio

The default on every platform is no microphone: no device connected, and the OS microphone and camera permissions at their fresh-user defaults.

| Option | Values | Effect |
|---|---|---|
| `--mic` | `none` (default), `loopback`, `host` | The device that the VM connects. `loopback` connects the BlackHole 2ch loopback input that `vm image audio` parks in the base, so capture works with no room audio. `host` connects the real microphone and is for `win` only |
| `--mic-access` | `prompt` (default), `granted` | The OS microphone permission. `granted` grants the microphone to the guest agent, Chrome, and the desktop app in this clone only |

- `vm up` and `vm restart` take `--mic`. Only `vm up` takes `--mic-access`.
- A permission-upgrade check uses `--mic loopback --mic-access prompt`: a device is present and the permission is not granted.
- `--mic host` is for a person who does manual QA. Without a terminal on stdin, `vm up` and `vm restart` exit 69 for `--mic host`. With `mac`, the option exits 64 first.
- `vm image grant mac` removes the microphone and camera grants from the base, and `vm up` warns about a base that was granted before this change. Nothing grants the camera.
- `vm image audio <platform>` installs the loopback driver in the base and leaves it disconnected. `vm image build` runs it as a step. `vm up --mic loopback` only connects the driver. When the clone has no driver, the command exits 66.
- The lease records `mic` and `access`. `vm list` shows them in the `audio` column as `<mic>/<access>`. `vm doctor mac` shows one row, `loopback driver in base`, with the fix `vm image audio mac`.

### Windows audio

The Windows base keeps the Parallels sound device `sound0` disconnected. The mixer of `sound0` is the Mac default input, and `prlctl` cannot clear the mixer alone. So the Mac microphone is connected exactly when `sound0` is connected.

| `--mic` | Host side (`prlctl`) | Guest side (as `system`) |
|---|---|---|
| `none` | Disconnect `sound0` | Disable the loopback input |
| `loopback` | Disconnect `sound0` | Enable the loopback input. When the guest has no loopback input, the step exits 66 |
| `host` | Connect `sound0` | Disable the loopback input |

- The isolation check allows a connected Mac microphone only for `--mic host`.
- With `none` and `loopback`, the guest has no audio output to the Mac speakers, because `sound0` carries both directions.
- `--mic-access granted` sets `Value` to `Allow` under the desktop user's `ConsentStore\microphone` key and its `NonPackaged` subkey. `prompt` changes nothing.

#### Loopback driver: open decision

The guest loopback driver is not chosen yet. The guest is Windows 11 on Arm64. As of 2026-10-24, these are the Arm64 candidates:

| Driver | Version | License | Arm64 | Download source | Checksum source |
|---|---|---|---|---|---|
| VB-Audio VB-CABLE | Driver Pack 45 (October 2024) | Donationware. The VB-Audio licensing page says that professional use in a company needs a paid license (per PC, volume prices from 100 licenses) | Native, "XP to WIN11 32/64 bits/Arm64" | https://vb-audio.com/Cable/ (`VBCABLE_Driver_Pack45.zip`) | None published. Pin the SHA-256 of the downloaded zip |
| Thesycon TVirtAudio | Not checked | Commercial. The free evaluation stops after 60 days | Windows 11 Arm64 listed | https://thesycon.de/eng/virtual_audiodriver.shtml | Not checked |
| VirtualDrivers Virtual-Audio-Driver | No release (source only, beta) | MIT | Arm64 built in CI with driver validation and signing turned off | https://github.com/VirtualDrivers/Virtual-Audio-Driver | None. A build from source has no published checksum |

- Of the three drivers checked (VB-CABLE, Virtual-Audio-Driver, TVirtAudio), VB-CABLE is the only free-to-try one with a production-signed Arm64 driver and a true cable (playback `CABLE Input` to recording `CABLE Output`). It needs a paid license for company use.
- Virtual-Audio-Driver is free, but its Arm64 driver is not production signed. It needs `bcdedit /set testsigning on`, which needs Secure Boot off in the base.
- `LOOPBACK_INPUT_NAME` in `src/platform/win/audio.ts` holds the VB-CABLE recording endpoint name, `CABLE Output (VB-Audio Virtual Cable)`. The name is provisional. When the choice is a different driver, change that constant.
- No driver is pinned in the code today (`LOOPBACK_DRIVER` in `src/platform/win/constants.ts` is unset). The `audio` image step allows the microphone in the base and skips the driver install with the reason `no loopback driver pinned`. Until a driver is pinned, `--mic loopback` on `win` exits 66, and `vm doctor win` says that no loopback driver is chosen yet.

## Windows

The sections below describe what `win` does today. `vm pull`, `vm record`, `vm browser`, and `vm down` take the same arguments on `win` as on `mac`.

### The worktree copy on Windows

`vm up <pr> win` copies the tracked files under the profile's `worktree.paths` into `%USERPROFILE%\wt`. Before it copies anything, it checks every path, and it exits 64 and names every path that a Windows guest cannot hold:

- A name that Windows reserved for a device (`CON`, `NUL`, `COM1`, and so on), a name with a character that Windows forbids, or a name that ends in a dot or a space.
- Two paths that differ only in case.
- A path longer than the 259-character Windows limit inside the guest worktree.

The copy never makes a symbolic link in the guest. A link to a file inside the checkout goes in as a plain file with the content of its target. Every other link stays out, and `vm up` prints one `vm: skipped <path>: <reason>` line on stderr for each: a link to a folder (the folder itself goes in under its own path), a link to a path outside the checkout, a broken link, and a tracked link that is a plain file on disk. So no host file outside the checkout reaches the guest.

### Running commands on Windows

- `vm exec <pr> win '<command-line>'` runs the command line in PowerShell 7 (`pwsh`). The `provision` image step installs PowerShell 7 in the base.
- The command starts in the worktree, `%USERPROFILE%\wt`. When that folder does not exist, `vm exec` prints `vm: the guest worktree is missing` to stderr and exits 66.
- Without `--elevated`, the command runs as the signed-in desktop user. With `--elevated`, it runs as the same desktop user with the administrator token. `vm` starts it through a scheduled task. `HKCU`, `%USERPROFILE%`, and the start folder `%USERPROFILE%\wt` are the desktop user's, as without `--elevated`. When no desktop session exists, the run is lost and `vm exec` exits 69.
- `--script <name>` runs the `.ps1` file `<name>` from the share inbox. Run `vm push <pr> win <name>` first. The name is a plain file name that ends in `.ps1`. Each word after `<platform>` goes to the script as one argument, in a PowerShell single-quoted literal, so `$`, a backtick, and quotes arrive as typed. An argument with a line break exits 64. Example: `vm exec --script cdp.ps1 7 win eval "document.title"`.
- A process that the command starts ends when the exec ends, because `vm-launcher` runs each command in a job object that kills its processes when the launcher exits. To start an app that must keep running (a desktop app under test, a server), pass `--detach`. `vm exec --detach` writes the command to `%LOCALAPPDATA%\vm\detached\<id>.ps1`, starts it from a scheduled task in the signed-in desktop session without the admin token, and exits 0. The task removes itself when the command ends. The command's output goes to `<id>.log` in the transfer share, which is a folder on the Mac, so you can read it while the command runs. `vm exec` prints the Mac path on stderr. `vm down` moves each such log to `~/Library/Logs/vm/<vm>-detached/` (mode 0700), beside the run log, so the logs outlive the VM. It moves only plain `.log` files with a run-id name. It never replaces a kept log, and it names any file it leaves behind. `--detach` takes `--script` and its arguments, but not `--elevated`.
- `vm` reads all of stdin to the end before the command starts. It does not stream stdin. A command that reads stdin gets the whole input, then end of file. When stdin has not ended after 3 seconds, `vm` prints `vm: waiting for end of file on stdin` on stderr, and keeps waiting.
- `vm exec` sends stdin only when it is a pipe or a file. A socket on stdin is not sent, because a background command in Claude Code gets a socket that never sends data or end of file, and reading it hangs the exec. A caller that sends data through a socket (a Node parent with a stdin pipe) passes `--stdin`, which sends any stdin that is open. A terminal and `/dev/null` are not sent.
- `vm` does not change line endings in stdin, stdout, or stderr. PowerShell can change them in its own output.
- `Write-Warning` writes `WARNING: <message>` to stderr, so stdout holds only the output of the command. A compiled cmdlet that writes its own warning still writes it to stdout, because PowerShell sends warnings to stdout when stdout is a file.
- When the last command writes a non-terminating error, the exit code is 1, as with `pwsh -Command`. `-ErrorAction SilentlyContinue` hides the error text but does not change the exit code. To exit 0, end the command line with a command that succeeds, or test first (for example `if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }`).
- Each run has a folder `~/.cache/vm/xfer/<vm>/runs/<run-id>/` on the host. The guest reaches it as `\\Mac\vm-xfer\<vm>\runs\<run-id>`. The folder holds the script, the stdin, the stdout, the stderr, and the status, exit, code, and launcher files. When the run ends, `vm` deletes the folder.
- The exit code of `prlctl` is not the result of the command. The guest launcher writes the real code to the exit file, and `vm` reads it from there. A failed `prlctl` call only makes `vm` call the launcher again.
- A guest code from 0 to 124 passes through. Any other guest code becomes 125, and `vm` prints a stderr note with the real code in decimal and hex.
- When the guest does not start the command after two launcher calls, or restarts while the command runs, `vm exec` exits 69. When the VM is not running, `vm exec` exits 69 and keeps the run folder.
- To cancel, send SIGINT, SIGTERM, or SIGHUP to `vm exec`, or close the host pipe of stdout. `vm` then calls the guest launcher in `stop` mode for that run, and the launcher stops the command. A closed stdout pipe exits 141. A signal ends `vm exec` with the exit code of that signal. When the stop call fails twice, `vm` prints a note that the command can still run.

### Windows activation

`vm` has no activation flow. It reads the status and prints a note.

- With no licenses in the profile (`"win": {}` or `"licenses": 0`), the capacity is unlicensed and runs one Windows VM at a time. With `"licenses": <n>`, it runs `n` Windows VMs, one in each slot.
- `vm up win` reads the Windows license status of the clone. When Windows is not activated, it prints `Windows is not activated` to stderr. When it cannot read the status, it prints `Windows activation is unknown`. In both cases, `vm up` goes on.
- Windows itself shows an "Activate Windows" watermark on an unactivated install. `vm` does not remove it.
- `vm doctor win` shows an `activation of win base <slot>` row. With no licenses in the profile, the row always passes. With licenses, the row fails with exit 66 for a base that is not activated or whose state `vm` cannot read. The fix is to activate Windows in the base by hand.
- On an unactivated guest, `vm up win` prints `Windows is not activated` (measured 2026-10-27).
- The guest screen size follows the Parallels view, not the `display` step. Headless clones measured 1274x1363 and 1720x1038, so recordings of two clones can have different sizes.

### Windows isolation and network

A Windows clone must not share files, devices, or the clipboard with the Mac. The isolation check enforces this. It runs before `vm up win` starts or resumes a clone.

- **Isolation check.** `vm` reads the sharing state of the clone through `prlctl`. Any of these makes `vm` refuse the clone:
  - A host share other than `vm-xfer` exists.
  - A sharing switch is on, other than `Host Shared Folders/enabled` and `Shared Applications/enabled`. Shared clipboard and automatic USB sharing are examples.
  - `Host defined sharing` is not `Off`. One exception: `Unknown` counts as off when the `config.pvs` of the clone has `ShareAllMacDisks` 0 and `ShareUserHomeDir` 0. Parallels shows `Unknown` on every clone of a suspended base, and `prlctl` cannot change a suspended VM.
  - A connected device is not on the allowed list: hard disk, CD-ROM, sound, USB controller, CPU, memory, video, and a network adapter of type `shared`.
  - A host microphone (`sound<n>/input`) is connected, and the VM does not have `--mic host`. Before `vm` starts a stopped clone, it sets `sound0` to the microphone of the lease. So `vm restart --mic none` disconnects the host microphone of a clone.
- **pf rules.** `vm up win` does not check the pf rules now. Only root can read pf, and `vm up win` runs as your user. The check is parked as a hardening task. Until you load the rules with `sudo vm setup network`, a clone can reach this Mac and the local network.

When the isolation check fails, `vm up win` exits 78, prints the cause, and deletes the clone. The base does not start.

Every Windows image step isolates the stopped base before it starts the base. The step turns the switches off, removes every host share other than `vm-xfer`, and disconnects `sound0`. Then it runs the same check as `vm up`. When the check fails, the step exits 78, and the base does not start. So `provision` never runs while the base shares the Mac home folder, and `warm` writes no secret into a base that shares with the host. The `isolate` step runs the check again and records its marker.

The `signin` step is the one exception to the shared clipboard rule, because the person pastes credentials into the base. After the check and the cold start, the step turns the shared clipboard on. When the person presses Enter, the step turns it off, runs the check again, and then suspends the base. A failed step restores the copy of the base from before the step, which has the clipboard off.

Parallels turns automatic gamepad sharing back on at every other `prlctl set`. So every `prlctl set` from `vm` also sets `--auto-share-gamepad off` in the same call.

No `prlctl` flag turns `Shared Applications/enabled` off, so the check allows it. The image steps still turn off the four Shared Applications sub-switches, which have `prlctl` flags.

`vm setup network` needs a terminal and root. Run `sudo vm setup network`. It does these steps:

1. Read the Parallels shared network (`prlsrvctl net info Shared`) and the host interfaces (`ifconfig`).
2. Write the rules to `/etc/pf.anchors/com.vm.win`.
3. Load the rules into the anchor `com.apple/com.vm.win`, and enable pf.
4. Read the anchor back as root and compare it with the expected rules. When they differ, exit 69.
5. Print what it did. The output also says that `vm up win` does not check these rules.

The rules match traffic that enters the Parallels shared bridge from the guest. They pass UDP to the gateway on ports 53 and 67 (name lookup and address assignment). They drop traffic to every routable address of this Mac and to these ranges: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `fc00::/7`, and `fe80::/10`. The rules do not block other internet traffic.

- The rules last until the Mac restarts. After a restart, run `sudo vm setup network` again. `vm doctor win` does not show the pf rules.
- The rules hold the addresses of this Mac at load time. When the host addresses change, run `vm setup network` again.
- Not measured yet: the pf filter on guest traffic at the Parallels shared bridge (a name like `bridge101`). The tests cover the rule text and the read-back, not a real guest.

### Windows recording

`vm record` takes the same arguments on `win` as on `mac`. The recorder runs ffmpeg in the guest.

- A recording is a set of segment files named `segment-<n>.mkv`, with `<n>` from 1. Each file is Matroska with H.264 video (`libx264`, `ultrafast`, `yuv420p`) at a requested 15 frames per second.
- The recorder tries the `ddagrab` capture source first. When it gives no first frame, the recorder tries `gdigrab`. When both fail, `vm record start` refuses and prints the reasons.
- `vm record stop` keeps `recording.json`, `timeline.jsonl`, every `segment-<n>.mkv`, and every `stop-<n>.log` in `~/Library/Caches/vm/drop/pr-qa-<pr>-win-video/step-<step>/`. The guest writes `recording.json`. `vm record stop` applies the step rules of [vm record](#vm-record) to it.
- Clock rule: the guest stamps every input mark with its own clock. `vm record start` measures the guest clock against the Mac clock. When the two differ by more than 1000 ms, it refuses to start.
- When the display is dark, the recorder wakes it before the first frame. Dismiss any toast, notification, or prompt before the first action, because it shows in the video.

### Windows sign-in

The `logon` image step checks that Windows signs in the existing desktop user by itself. It reads the `AutoAdminLogon` and `DefaultUserName` values of the Winlogon registry key in the base. The check passes with two facts: `AutoAdminLogon` is `1`, and `DefaultUserName` names the desktop user.

The step only reads. It does not create an account, set a password, or change a Winlogon value. When the check fails, `vm image build win` exits 78 and prints the cause. When the step cannot read the Winlogon values, it exits 69. Turn on automatic sign-in for the desktop user in the base by hand, then run `vm image build win` again.

Every image step starts the base cold, and `vm restart win` starts the clone cold. After a cold start, `vm` waits up to 3 minutes for the automatic sign-in before it runs a guest command. When no user signs in during that time, the command exits 69. When `prlctl exec` fails during the wait, the command exits 69 at once and prints the `prlctl` error.

## Environment

`bin/vm` passes only these variables, and `TERM`, `NO_COLOR`, `LANG`, `LC_ALL`, and `VM_CONTRACT_REQUIRED`, to `vm`. It drops every other variable of the caller.

| Variable | Effect |
|---|---|
| `VM_PROFILE` | The project profile to read. Default: `~/.claude/local/vm/profile.json`. `vm exec`, `vm pull`, and `vm record` refuse it and exit 78, because they run outside the agent sandbox. Unset it for those commands |
| `QA_VM_OWNER_PID` | The process the VM serves, for callers that are not a Claude session (a scheduler sets it) |
| `PR_REVIEW_VM_WINDOW=0` | Same as `--headless` on `vm up` and `vm restart` |

## Project profile

`vm up`, `vm restart`, and the image steps read a project profile. Other commands read only its platform list, and an invalid profile falls back to the default list, so a bad profile cannot break a running QA session. `vm` reads the file that `VM_PROFILE` names, or `~/.claude/local/vm/profile.json`. `vm exec`, `vm pull`, and `vm record` read only `~/.claude/local/vm/profile.json`. When `VM_PROFILE` is set and not empty, they exit 78. Keep the profile outside this repository: it names private paths, hosts, and secret names.

When no profile exists, `vm` copies the whole checkout into `~/wt` and adds no project setup. When the profile is invalid, those commands exit 78 and name the bad field. An unknown key is an error, so a typo cannot fall back to a default without a message. A removed key is not an error: a profile that still has `hostRoots` loads, and every command prints one `WARNING:` line that names the key as removed.

Every section is optional.

| Key | Default | What it does |
|---|---|---|
| `version` | required, `1` | The profile format |
| `platforms` | `{"mac": {}}` | The platforms that the project uses, as an object. A key enables its platform, and at least one key must exist. `mac` takes `{}`. `win` takes `{"licenses": <number>}`, a whole number of 0 or more that defaults to 0. A command for a platform that the profile does not enable exits 78. `licenses` is the number of Windows VMs that can run at once. With 0, the capacity is unlicensed and runs one Windows VM (see [Windows activation](#windows-activation)) |
| `worktree.paths` | `["."]` | Git pathspecs, relative to the checkout. `vm up` copies only the tracked files under them into `~/wt`. `vm image warm` copies the same paths into `~/warm` |
| `fonts.ui`, `fonts.uiBold`, `fonts.mono` | none | `.woff2` files in the checkout. The video editor draws its captions and chips with them. Without them, it uses the system fonts |
| `inputShims` | `[]` | CDP driver scripts in the checkout that take the `cdp.mjs` command line (`<port> <command> ...`). An entry is a path, or `{"path": <path>, "platforms": [...]}` with a non-empty platform list. A path applies to every enabled platform. `vm up` keeps each driver as `cdp.real.mjs` and puts a shim in its place, so desktop clicks and keys become real macOS input and show in videos |
| `provision.files` | `[]` | `{host, guest}` pairs, with an optional `platforms` list. `vm image provision` copies each host file (a leading `~` is your home) to `guest`, relative to the guest home, readable only by its owner. On `win`, the guest home is the desktop user's `%USERPROFILE%`, and the content goes over `prlctl exec` stdin, never through the `vm-xfer` share. A change to a host file does not make the step due. Run `vm image provision <platform>` to copy it again. That command runs the provision step alone and keeps the markers of the later steps |
| `warm.installs` | none | `{dir, command, lockfile, required}` entries, with an optional `platforms` list. An entry with no list applies to `mac` only, because its `command` is zsh text. `vm image warm` runs `command` in `~/warm/<dir>`. The hash of each `lockfile` decides when warm is due again. A missing lockfile stops warm when `required` is `true` (the default) and skips the install when it is `false` |
| `warm.secretEnv` | `[]` | Environment variable names. `vm image warm` reads each one from an interactive zsh on the host and sends it to the guest on stdin for that one install only |
| `signin.tabs`, `signin.steps` | `[]` | Extra tabs that `vm image signin` opens after the Google tab, and the extra instructions it prints |
| `session.keepCookies` | `[]` | `{namePrefix, domain}` rules. The sealed session keeps the Google account cookies plus each cookie whose name starts with `namePrefix` on `domain` or one of its subdomains |
| `chrome.mediaOrigins` | `[]` | Origins that the Chrome policy lets use the microphone and camera without a prompt |

An example for a project with a web app under `app/`:

```json
{
  "version": 1,
  "platforms": {"mac": {}},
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

`bun run contract` runs the contract suite against a real VM, with the reserved PR number 990001. `bun test` does not run it.

### How recording works

In the VM, `video/proxy.ts` sits in front of Playwright MCP. It logs each browser input with its screen position, and it sends clicks, typing, and key presses as real macOS input through `cliclick`. `vm up` replaces the VM copy of the desktop driver `cdp.mjs` with `video/cdp-shim.mjs`, which does the same for desktop input. `video/cli.ts` runs `screencapture`. macOS stops a running capture when another app starts a media capture (Chrome joining a Meet call), so `cli.ts` supervises it and starts a new segment each time.

On the host, `video/render.ts` joins the segments and holds the last frame across each gap, so the input marks stay aligned. It speeds up the pauses (each pause plays in 2 s or less), draws a ring at each click and a chip for each input, adds the step caption, and writes a 15 fps H.264 MP4.

### Layout

`src/` is the CLI. `src/args.ts` declares the commands with Commander, and `src/profile-core.ts` parses the project profile. The platform contract is `src/platform/types.ts`. `src/platform/mac/` holds the Tart and macOS code, and `src/platform/registry.ts` picks the platform for a command. `src/core-imports.test.ts` lists the pure core files and fails when one of them imports platform code. The pure modules, such as `args.ts`, `lease.ts`, `admission.ts`, `teardown.ts`, and `doctor-core.ts`, have tests beside them. `video/` is the recorder, the input proxy, and the video editor. `vm up` copies the video tools into the VM, where they run on the image's Bun.
