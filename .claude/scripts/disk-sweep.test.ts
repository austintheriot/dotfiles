import { describe, expect, test } from "bun:test";
import {
  decideCleanup,
  decideDerivedData,
  decideSchedule,
  decideTurboEntry,
  decideWorktree,
  needsAttention,
  parseWorktreeList,
  policyFor,
  type IWorktreeFacts,
} from "./disk-sweep";

const normal = policyFor(false);
const lowSpace = policyFor(true);

function worktree(overrides: Partial<IWorktreeFacts> = {}): IWorktreeFacts {
  return {
    path: "/Users/someone/code/.claude/worktrees/tidy-otter-1a2b3c",
    branch: "at/tidy-otter",
    head: "abc123",
    locked: false,
    prunable: false,
    dirty: false,
    inUse: false,
    idleDays: 30,
    headOnRemote: true,
    pr: { state: "MERGED", headOid: "abc123" },
    ...overrides,
  };
}

describe("decideWorktree", () => {
  test("removes a clean, idle worktree whose pull request merged at this head", () => {
    expect(decideWorktree(worktree(), normal)).toEqual({ remove: true, reason: "pr-merged" });
  });

  test("removes a closed pull request's worktree", () => {
    expect(decideWorktree(worktree({ pr: { state: "CLOSED", headOid: "abc123" } }), normal)).toEqual({
      remove: true,
      reason: "pr-closed",
    });
  });

  test("keeps a numbered or other hand-made worktree, whatever its state", () => {
    expect(decideWorktree(worktree({ path: "/Users/someone/code/app/7" }), normal)).toEqual({
      remove: false,
      reason: "not-managed",
    });
  });

  test("treats session scratchpad worktrees as managed", () => {
    const path = "/private/tmp/claude-501/project/session/scratchpad/probe";
    expect(decideWorktree(worktree({ path }), normal).remove).toBe(true);
  });

  test("keeps locked, in-use, and dirty worktrees", () => {
    expect(decideWorktree(worktree({ locked: true }), normal).reason).toBe("locked");
    expect(decideWorktree(worktree({ inUse: true }), normal).reason).toBe("in-use");
    expect(decideWorktree(worktree({ dirty: true }), normal).reason).toBe("dirty");
  });

  test("keeps a recently used worktree until the idle limit passes", () => {
    expect(decideWorktree(worktree({ idleDays: normal.worktreeIdleDays - 1 }), normal).reason).toBe("recent");
    expect(decideWorktree(worktree({ idleDays: lowSpace.worktreeIdleDays }), lowSpace).remove).toBe(true);
  });

  test("keeps a worktree whose head moved past the merged pull request's head", () => {
    const facts = worktree({ head: "def456", headOnRemote: false });
    expect(decideWorktree(facts, normal)).toEqual({ remove: false, reason: "unpushed" });
  });

  test("keeps a worktree with an open pull request, which a watcher can still use", () => {
    expect(decideWorktree(worktree({ pr: { state: "OPEN", headOid: "abc123" } }), normal).reason).toBe("pr-open");
  });

  test("removes a pushed worktree with no pull request once it passes the stale limit", () => {
    const facts = worktree({ branch: null, pr: undefined, idleDays: normal.pushedIdleDays });
    expect(decideWorktree(facts, normal)).toEqual({ remove: true, reason: "pushed-stale" });
    expect(decideWorktree({ ...facts, idleDays: normal.pushedIdleDays - 1 }, normal).reason).toBe("recent");
  });

  test("keeps a worktree with no pull request and commits on no remote", () => {
    const facts = worktree({ branch: null, pr: undefined, headOnRemote: false });
    expect(decideWorktree(facts, normal).reason).toBe("unpushed");
  });

  test("leaves a prunable entry to git worktree prune", () => {
    expect(decideWorktree(worktree({ prunable: true }), normal).reason).toBe("prunable");
  });
});

describe("decideDerivedData", () => {
  test("removes a folder whose workspace no longer exists", () => {
    expect(decideDerivedData({ workspacePath: "/gone/App.xcodeproj", workspaceExists: false, idleDays: 0 }, normal)).toEqual({
      remove: true,
      reason: "orphaned",
    });
  });

  test("keeps a folder used today, even when its workspace is idle elsewhere", () => {
    expect(decideDerivedData({ workspacePath: "/wt/App.xcodeproj", workspaceExists: true, idleDays: 0.5 }, lowSpace).remove).toBe(false);
  });

  test("removes a live workspace's folder after the idle limit", () => {
    const facts = { workspacePath: "/wt/App.xcodeproj", workspaceExists: true, idleDays: normal.derivedDataIdleDays };
    expect(decideDerivedData(facts, normal)).toEqual({ remove: true, reason: "idle" });
    expect(decideDerivedData({ ...facts, idleDays: normal.derivedDataIdleDays - 1 }, normal).remove).toBe(false);
  });

  test("keeps shared folders that record no workspace", () => {
    expect(decideDerivedData({ workspacePath: null, workspaceExists: false, idleDays: 90 }, normal)).toEqual({
      remove: false,
      reason: "shared",
    });
  });
});

describe("decideTurboEntry", () => {
  test("removes cache entries older than the policy limit", () => {
    expect(decideTurboEntry({ idleDays: normal.turboIdleDays }, normal)).toBe(true);
    expect(decideTurboEntry({ idleDays: normal.turboIdleDays - 1 }, normal)).toBe(false);
    expect(decideTurboEntry({ idleDays: lowSpace.turboIdleDays }, lowSpace)).toBe(true);
  });
});

describe("decideSchedule", () => {
  const now = new Date("2026-11-24T12:00:00Z");
  const gib = 1024 ** 3;

  test("runs the daily pass after 20 hours and the worktree pass after 6.5 days", () => {
    const decision = decideSchedule({
      now,
      freeBytes: 200 * gib,
      lowSpaceBytes: 60 * gib,
      lastDaily: new Date("2026-11-23T15:00:00Z"),
      lastWorktrees: new Date("2026-11-17T23:00:00Z"),
    });
    expect(decision).toEqual({ lowSpace: false, daily: true, worktrees: true });
  });

  test("does nothing between passes while space is fine", () => {
    const decision = decideSchedule({
      now,
      freeBytes: 200 * gib,
      lowSpaceBytes: 60 * gib,
      lastDaily: new Date("2026-11-24T06:00:00Z"),
      lastWorktrees: new Date("2026-11-22T12:00:00Z"),
    });
    expect(decision).toEqual({ lowSpace: false, daily: false, worktrees: false });
  });

  test("runs every pass when free space is below the threshold", () => {
    const decision = decideSchedule({
      now,
      freeBytes: 59 * gib,
      lowSpaceBytes: 60 * gib,
      lastDaily: now,
      lastWorktrees: now,
    });
    expect(decision).toEqual({ lowSpace: true, daily: true, worktrees: true });
  });

  test("runs every pass on the first run", () => {
    const decision = decideSchedule({ now, freeBytes: 200 * gib, lowSpaceBytes: 60 * gib });
    expect(decision).toEqual({ lowSpace: false, daily: true, worktrees: true });
  });
});

describe("parseWorktreeList", () => {
  test("parses porcelain output and skips the bare entry", () => {
    const porcelain = [
      "worktree /repo.git",
      "bare",
      "",
      "worktree /wt/one",
      "HEAD abc123",
      "branch refs/heads/at/one",
      "",
      "worktree /wt/two",
      "HEAD def456",
      "detached",
      "locked",
      "",
      "worktree /tmp/gone",
      "HEAD 999999",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");
    expect(parseWorktreeList(porcelain)).toEqual([
      { path: "/wt/one", head: "abc123", branch: "at/one", locked: false, prunable: false },
      { path: "/wt/two", head: "def456", branch: null, locked: true, prunable: false },
      { path: "/tmp/gone", head: "999999", branch: null, locked: false, prunable: true },
    ]);
  });
});

describe("decideCleanup", () => {
  test("is ready when the pull request merged at this head and the tree is clean", () => {
    expect(decideCleanup(worktree({ idleDays: 0, inUse: true }))).toEqual({ ready: true, blockers: [] });
  });

  test("lists every blocker, not only the first", () => {
    const facts = worktree({ dirty: true, locked: true, head: "def456", headOnRemote: false });
    expect(decideCleanup(facts)).toEqual({ ready: false, blockers: ["locked", "dirty", "unpushed"] });
  });

  test("blocks on an open pull request", () => {
    expect(decideCleanup(worktree({ pr: { state: "OPEN", headOid: "abc123" } })).blockers).toEqual(["pr-open"]);
  });

  test("accepts a pushed head with no pull request", () => {
    expect(decideCleanup(worktree({ pr: undefined, branch: null }))).toEqual({ ready: true, blockers: [] });
  });
});

describe("needsAttention", () => {
  test("flags a merged worktree that the sweep kept for leftover files or unpushed commits", () => {
    expect(needsAttention(worktree({ dirty: true }), { remove: false, reason: "dirty" })).toBe(true);
    expect(needsAttention(worktree({ head: "x", headOnRemote: false }), { remove: false, reason: "unpushed" })).toBe(true);
  });

  test("ignores worktrees with an open or no pull request, and ones the sweep removes", () => {
    expect(needsAttention(worktree({ dirty: true, pr: undefined }), { remove: false, reason: "dirty" })).toBe(false);
    expect(needsAttention(worktree(), { remove: true, reason: "pr-merged" })).toBe(false);
    expect(needsAttention(worktree({ idleDays: 0 }), { remove: false, reason: "recent" })).toBe(false);
  });
});
