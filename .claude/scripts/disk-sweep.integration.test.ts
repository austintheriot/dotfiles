import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "disk-sweep.ts");

let root: string;
let repo: string;
let home: string;
let bin: string;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function ageGitDir(worktree: string, days: number): void {
  const gitDir = git(worktree, "rev-parse", "--absolute-git-dir");
  const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  for (const file of ["index", "HEAD", join("logs", "HEAD")]) {
    const path = join(gitDir, file);
    if (existsSync(path)) utimesSync(path, then, then);
  }
}

function addWorktree(name: string, branch: string, managed = true): string {
  const path = managed ? join(root, ".claude", "worktrees", name) : join(root, name);
  git(repo, "worktree", "add", "-q", "-b", branch, path, "origin/staging");
  git(path, "config", "user.email", "test@example.invalid");
  git(path, "config", "user.name", "Test");
  return path;
}

function commitAndPush(worktree: string, branch: string): string {
  writeFileSync(join(worktree, `${branch.replaceAll("/", "-")}.txt`), "work\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", branch);
  git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  git(repo, "fetch", "-q", "origin");
  return git(worktree, "rev-parse", "HEAD");
}

function sweep(args: string[], prs: Record<string, string>) {
  const proc = Bun.spawnSync([process.execPath, script, ...args, "--repo", repo], {
    env: {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin`,
      DISK_SWEEP_STATE_DIR: join(root, "state"),
      FAKE_PRS: Object.entries(prs).map(([branch, value]) => `${branch}=${value}`).join("\n"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "disk-sweep-")));
  home = join(root, "home");
  bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "staging", origin);
  const seed = join(root, "seed");
  git(root, "clone", "-q", origin, seed);
  git(seed, "switch", "-q", "-c", "staging");
  writeFileSync(join(seed, "readme.txt"), "seed\n");
  git(seed, "add", "readme.txt");
  git(seed, "-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "origin", "staging");

  repo = join(root, "repo.git");
  git(root, "clone", "-q", "--bare", origin, repo);
  git(repo, "config", "remote.origin.url", "https://github.com/owner/repo.git");
  git(repo, "config", `url.${origin}.insteadOf`, "https://github.com/owner/repo.git");
  git(repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(repo, "fetch", "-q", "origin");

  const fakeGh = [
    "#!/bin/sh",
    'while [ $# -gt 0 ]; do [ "$1" = "--head" ] && head="$2"; shift; done',
    'printf "%s\\n" "$FAKE_PRS" | sed -n "s|^$head=||p"',
  ].join("\n");
  writeFileSync(join(bin, "gh"), fakeGh);
  writeFileSync(join(bin, "xcrun"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(bin, "osascript"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "osascript"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "xcrun"), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("disk-sweep worktree pass", () => {
  test("removes an idle merged worktree and keeps dirty, unpushed, open, and hand-made ones", () => {
    const merged = addWorktree("merged", "at/merged");
    const mergedHead = commitAndPush(merged, "at/merged");
    ageGitDir(merged, 10);

    const dirty = addWorktree("dirty", "at/dirty");
    const dirtyHead = commitAndPush(dirty, "at/dirty");
    writeFileSync(join(dirty, "notes.txt"), "keep me\n");
    ageGitDir(dirty, 10);

    const unpushed = addWorktree("unpushed", "at/unpushed");
    writeFileSync(join(unpushed, "local.txt"), "local\n");
    git(unpushed, "add", "local.txt");
    git(unpushed, "commit", "-q", "-m", "local only");
    ageGitDir(unpushed, 30);

    const open = addWorktree("open", "at/open");
    const openHead = commitAndPush(open, "at/open");
    ageGitDir(open, 30);

    const handMade = addWorktree("7", "at/hand-made", false);
    const handMadeHead = commitAndPush(handMade, "at/hand-made");
    ageGitDir(handMade, 30);

    const prs = {
      "at/merged": `MERGED ${mergedHead}`,
      "at/dirty": `MERGED ${dirtyHead}`,
      "at/open": `OPEN ${openHead}`,
      "at/hand-made": `MERGED ${handMadeHead}`,
    };
    const result = sweep(["run", "--force"], prs);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain(`removed pr-merged    ${merged}`);
    expect(existsSync(merged)).toBe(false);
    expect(existsSync(join(dirty, "notes.txt"))).toBe(true);
    expect(existsSync(join(unpushed, "local.txt"))).toBe(true);
    expect(existsSync(open)).toBe(true);
    expect(existsSync(handMade)).toBe(true);
    expect(git(repo, "worktree", "list")).not.toContain(merged);
  });

  test("plan mode reports the removal and changes nothing", () => {
    const merged = addWorktree("merged", "at/merged");
    const head = commitAndPush(merged, "at/merged");
    ageGitDir(merged, 10);
    const result = sweep(["plan"], { "at/merged": `MERGED ${head}` });
    expect(result.out).toContain(`remove  pr-merged    ${merged}`);
    expect(existsSync(merged)).toBe(true);
    expect(existsSync(join(root, "state"))).toBe(false);
  });
});

describe("disk-sweep DerivedData pass", () => {
  function derivedData(name: string, workspacePath: string, lastAccessed: Date): string {
    const dir = join(home, "Library", "Developer", "Xcode", "DerivedData", name);
    mkdirSync(join(dir, "Build"), { recursive: true });
    writeFileSync(join(dir, "Build", "big.o"), "x");
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      `<key>LastAccessedDate</key><date>${lastAccessed.toISOString().replace(/\.\d+Z$/, "Z")}</date>`,
      `<key>WorkspacePath</key><string>${workspacePath}</string>`,
      "</dict></plist>",
    ].join("\n");
    writeFileSync(join(dir, "info.plist"), plist);
    return dir;
  }

  test("removes orphaned and idle folders and keeps active and shared ones", () => {
    const liveWorkspace = join(root, "App.xcodeproj");
    mkdirSync(liveWorkspace);
    const orphan = derivedData("Orphan-aaa", join(root, "gone", "App.xcodeproj"), new Date());
    const idle = derivedData("Idle-bbb", liveWorkspace, new Date(Date.now() - 20 * 24 * 60 * 60 * 1000));
    const active = derivedData("Active-ccc", liveWorkspace, new Date());
    const shared = join(home, "Library", "Developer", "Xcode", "DerivedData", "ModuleCache.noindex");
    mkdirSync(shared, { recursive: true });

    const result = sweep(["run", "--force"], {});
    expect(result.code).toBe(0);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(idle)).toBe(false);
    expect(existsSync(active)).toBe(true);
    expect(existsSync(shared)).toBe(true);
  });
});

describe("disk-sweep inspect and remove", () => {
  function cli(args: string[], prs: Record<string, string>) {
    return sweep(args, prs);
  }

  test("removes a merged worktree and the DerivedData that points into it", () => {
    const merged = addWorktree("done", "at/done");
    const head = commitAndPush(merged, "at/done");
    const dd = join(home, "Library", "Developer", "Xcode", "DerivedData", "App-ddd");
    mkdirSync(dd, { recursive: true });
    writeFileSync(
      join(dd, "info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>WorkspacePath</key><string>${merged}/ios/App.xcodeproj</string></dict></plist>`,
    );
    const prs = { "at/done": `MERGED ${head}` };

    const inspected = cli(["inspect", "--worktree", merged], prs);
    expect(inspected.out).toContain("ready: yes");
    expect(inspected.out).toContain(`DerivedData: ${dd}`);

    const removed = cli(["remove", "--worktree", merged], prs);
    expect(removed.code).toBe(0);
    expect(existsSync(merged)).toBe(false);
    expect(existsSync(dd)).toBe(false);
  });

  test("refuses a worktree with leftover files and lists them", () => {
    const merged = addWorktree("leftovers", "at/leftovers");
    const head = commitAndPush(merged, "at/leftovers");
    writeFileSync(join(merged, "results.json"), "{}\n");
    const prs = { "at/leftovers": `MERGED ${head}` };

    expect(cli(["inspect", "--worktree", merged], prs).out).toContain("?? results.json");
    const removed = cli(["remove", "--worktree", merged], prs);
    expect(removed.code).toBe(1);
    expect(removed.out).toContain("blocked: dirty");
    expect(existsSync(join(merged, "results.json"))).toBe(true);
  });

  test("never removes a hand-made checkout", () => {
    const handMade = addWorktree("3", "at/three", false);
    const head = commitAndPush(handMade, "at/three");
    const removed = cli(["remove", "--worktree", handMade], { "at/three": `MERGED ${head}` });
    expect(removed.code).toBe(1);
    expect(existsSync(handMade)).toBe(true);
  });

  test("the scheduled run names a merged worktree it kept for leftover files", () => {
    const merged = addWorktree("stuck", "at/stuck");
    const head = commitAndPush(merged, "at/stuck");
    writeFileSync(join(merged, "scratch.txt"), "x\n");
    ageGitDir(merged, 10);
    const result = sweep(["run", "--force"], { "at/stuck": `MERGED ${head}` });
    expect(result.out).toContain(`needs you: ${merged} (pr merged, dirty)`);
  });
});
