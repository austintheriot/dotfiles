import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureGitState } from "./pr-watch";

let root: string;
let work: string;
let other: string;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
}

function clone(name: string): string {
  const path = join(root, name);
  git(root, "clone", "-q", join(root, "origin.git"), path);
  git(path, "config", "user.email", "test@example.invalid");
  git(path, "config", "user.name", "Test");
  return path;
}

function state(layers = ["feature"], branch = "feature") {
  return captureGitState({ worktree: work, branch, remote: "origin", trunk: "staging", layers });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pr-watch-"));
  git(root, "init", "-q", "--bare", "-b", "staging", "origin.git");
  const seed = clone("seed");
  git(seed, "switch", "-q", "-c", "staging");
  commitFile(seed, "shared.txt", "one\ntwo\nthree\n", "base");
  git(seed, "push", "-q", "origin", "staging");
  git(seed, "switch", "-q", "-c", "feature");
  commitFile(seed, "feature.txt", "feature\n", "feature");
  git(seed, "push", "-q", "origin", "feature");
  work = clone("work");
  git(work, "switch", "-q", "feature");
  other = clone("other");
  git(other, "switch", "-q", "staging");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("captureGitState", () => {
  test("reports the trunk already in the branch", () => {
    expect(state()).toEqual({
      branchOk: true,
      operationInProgress: false,
      dirty: false,
      trunkInBottom: true,
      bottomMerge: "clean",
      layersMissingParent: [],
    });
  });

  test("fetches a trunk that moved and reports a clean merge", () => {
    commitFile(other, "other.txt", "other\n", "unrelated");
    git(other, "push", "-q", "origin", "staging");
    expect(state()).toMatchObject({ trunkInBottom: false, bottomMerge: "clean" });
  });

  test("reports conflicts with the moved trunk", () => {
    commitFile(other, "shared.txt", "one\nTRUNK\nthree\n", "trunk edit");
    git(other, "push", "-q", "origin", "staging");
    commitFile(work, "shared.txt", "one\nBRANCH\nthree\n", "branch edit");
    expect(state()).toMatchObject({ trunkInBottom: false, bottomMerge: "conflicts" });
  });

  test("reports a dirty tree", () => {
    writeFileSync(join(work, "feature.txt"), "edited\n");
    expect(state()).toMatchObject({ dirty: true });
  });

  test("ignores untracked files", () => {
    writeFileSync(join(work, "scratch.txt"), "new\n");
    expect(state()).toMatchObject({ dirty: false });
  });

  test("reports a merge in progress", () => {
    commitFile(other, "shared.txt", "one\nTRUNK\nthree\n", "trunk edit");
    git(other, "push", "-q", "origin", "staging");
    commitFile(work, "shared.txt", "one\nBRANCH\nthree\n", "branch edit");
    git(work, "fetch", "-q", "origin");
    Bun.spawnSync(["git", "merge", "origin/staging"], { cwd: work, stdout: "pipe", stderr: "pipe" });
    expect(state()).toMatchObject({ operationInProgress: true });
  });

  test("reports a worktree on another branch", () => {
    git(work, "switch", "-q", "staging");
    expect(state()).toMatchObject({ branchOk: false });
  });

  test("reports a stack layer that lacks its parent's tip", () => {
    git(work, "switch", "-q", "-c", "layer-2");
    commitFile(work, "layer2.txt", "layer 2\n", "layer 2");
    git(work, "switch", "-q", "feature");
    commitFile(work, "feature.txt", "feature fix\n", "fix on the lower layer");
    git(work, "switch", "-q", "layer-2");
    expect(state(["feature", "layer-2"], "layer-2")).toMatchObject({ layersMissingParent: ["layer-2"] });
  });
});

describe("pr-watch CLI", () => {
  let bin: string;
  let stateDir: string;
  const script = join(import.meta.dir, "pr-watch.ts");

  beforeEach(() => {
    bin = join(root, "bin");
    stateDir = join(root, "state");
    Bun.spawnSync(["mkdir", "-p", bin]);
    const fakeGh = [
      "#!/bin/sh",
      'case "$*" in',
      '  "pr view"*) echo "$FAKE_PR_STATE" ;;',
      '  *"/pulls/12/comments"*) printf "%b" "$FAKE_INLINE" ;;',
      "  *) : ;;",
      "esac",
    ].join("\n");
    writeFileSync(join(bin, "gh"), fakeGh);
    chmodSync(join(bin, "gh"), 0o755);
  });

  function runCli(args: string[], env: Record<string, string>) {
    const proc = Bun.spawnSync(["bun", script, ...args], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PR_WATCH_STATE_DIR: stateDir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: proc.exitCode, out: proc.stdout.toString() };
  }

  const feedbackArgs = ["feedback", "--repo", "o/r", "--pr", "12", "--since", "2026-11-24T10:00:00Z", "--interval-min", "0.01"];

  test("feedback mode exits with the new item and the wake command", () => {
    const result = runCli([...feedbackArgs, "--on-wake", "/fix-issues --tick 12 /wt"], {
      FAKE_PR_STATE: "OPEN",
      FAKE_INLINE: "1\\treviewer\\t2026-11-24T11:00:00Z\\thttps://example.invalid/c1\\t1\\n",
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      "pr-watch feedback o/r#12: feedback\n  https://example.invalid/c1\nnext: /fix-issues --tick 12 /wt\n",
    );
  });

  test("feedback mode stays silent until the cap, then exits 2 with no wake command", () => {
    const result = runCli([...feedbackArgs, "--max-hours", "0.0001", "--on-wake", "x"], {
      FAKE_PR_STATE: "OPEN",
      FAKE_INLINE: "",
    });
    expect(result.code).toBe(2);
    expect(result.out).toBe("pr-watch feedback o/r#12: expired\n");
  });

  test("an exited watcher leaves no pidfile, so a recycled pid cannot block the next one", () => {
    runCli([...feedbackArgs, "--max-hours", "0.0001"], { FAKE_PR_STATE: "OPEN", FAKE_INLINE: "" });
    expect(readdirSync(stateDir)).toEqual([]);
  });

  test("fresh mode exits closed for a merged pull request", () => {
    const result = runCli(
      ["fresh", "--repo", "o/r", "--pr", "12", "--worktree", work, "--branch", "feature", "--trunk", "staging", "--layers", "feature", "--once"],
      { FAKE_PR_STATE: "MERGED" },
    );
    expect(result.out).toBe("pr-watch fresh o/r#12: closed\n  MERGED\n");
  });

  test("fresh mode reports conflicts through the real git checks", () => {
    commitFile(other, "shared.txt", "one\nTRUNK\nthree\n", "trunk edit");
    git(other, "push", "-q", "origin", "staging");
    commitFile(work, "shared.txt", "one\nBRANCH\nthree\n", "branch edit");
    const result = runCli(
      ["fresh", "--repo", "o/r", "--pr", "12", "--worktree", work, "--branch", "feature", "--trunk", "staging", "--layers", "feature", "--once", "--on-wake", "/keep-fresh --tick {reason} 12 /wt"],
      { FAKE_PR_STATE: "OPEN" },
    );
    expect(result.out).toBe("pr-watch fresh o/r#12: conflicts\nnext: /keep-fresh --tick conflicts 12 /wt\n");
  });

  test("a second watcher for the same pull request exits 3 and the first one stops cleanly", async () => {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PR_WATCH_STATE_DIR: stateDir, FAKE_PR_STATE: "OPEN", FAKE_INLINE: "" };
    const first = Bun.spawn(["bun", script, ...feedbackArgs], { env, stdout: "pipe" });
    await Bun.sleep(1500);
    const second = runCli(feedbackArgs, { FAKE_PR_STATE: "OPEN", FAKE_INLINE: "" });
    expect(second.code).toBe(3);
    expect(second.out).toContain("already-running");
    const stop = runCli(["stop", "--repo", "o/r", "--pr", "12", "--kind", "feedback"], {});
    expect(stop.out).toContain("stopped feedback o/r#12");
    expect(await first.exited).toBe(0);
    expect(await new Response(first.stdout).text()).toBe("pr-watch feedback o/r#12: stopped\n");
    expect(runCli(["status"], {}).out).toBe("none\n");
  });
});
