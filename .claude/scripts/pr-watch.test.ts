import { describe, expect, test } from "bun:test";
import { decideFeedback, decideFresh, formatWake, nextDailyMark, parseArgs, type IFreshSnapshot } from "./pr-watch";

const since = "2026-11-24T10:00:00Z";

describe("decideFeedback", () => {
  test("continues when every item predates the watermark", () => {
    const decision = decideFeedback({
      prState: "OPEN",
      items: [{ id: "1", author: "reviewer", createdAt: "2026-11-24T09:59:59Z", url: "u1", hasBody: true }],
      since,
      ignoredAuthors: [],
    });
    expect(decision).toEqual({ kind: "continue" });
  });

  test("exits with the new items after the watermark", () => {
    const decision = decideFeedback({
      prState: "OPEN",
      items: [
        { id: "1", author: "reviewer", createdAt: "2026-11-24T10:00:01Z", url: "u1", hasBody: true },
        { id: "2", author: "reviewer", createdAt: "2026-11-24T09:00:00Z", url: "u2", hasBody: true },
      ],
      since,
      ignoredAuthors: [],
    });
    expect(decision).toEqual({ kind: "exit", reason: "feedback", detail: ["u1"] });
  });

  test("ignores listed authors and bodiless reviews", () => {
    const decision = decideFeedback({
      prState: "OPEN",
      items: [
        { id: "1", author: "ci-status[bot]", createdAt: "2026-11-24T11:00:00Z", url: "u1", hasBody: true },
        { id: "2", author: "reviewer", createdAt: "2026-11-24T11:00:00Z", url: "u2", hasBody: false },
      ],
      since,
      ignoredAuthors: ["ci-status[bot]"],
    });
    expect(decision).toEqual({ kind: "continue" });
  });

  test("exits when the pull request is no longer open", () => {
    expect(decideFeedback({ prState: "MERGED", items: [], since, ignoredAuthors: [] })).toEqual({
      kind: "exit",
      reason: "closed",
      detail: ["MERGED"],
    });
  });
});

function freshSnapshot(overrides: Partial<IFreshSnapshot> = {}): IFreshSnapshot {
  return {
    prState: "OPEN",
    branchOk: true,
    operationInProgress: false,
    dirty: false,
    trunkInBottom: true,
    bottomMerge: "clean",
    layersMissingParent: [],
    dailyDue: false,
    ...overrides,
  };
}

describe("decideFresh", () => {
  test("continues when the trunk is already in the bottom layer", () => {
    expect(decideFresh(freshSnapshot(), { reportWorktree: true })).toEqual({ kind: "continue" });
  });

  test("continues on a clean merge that is not the daily mark", () => {
    expect(decideFresh(freshSnapshot({ trunkInBottom: false }), { reportWorktree: true })).toEqual({ kind: "continue" });
  });

  test("exits on conflicts", () => {
    expect(
      decideFresh(freshSnapshot({ trunkInBottom: false, bottomMerge: "conflicts" }), { reportWorktree: true }),
    ).toEqual({ kind: "exit", reason: "conflicts", detail: [] });
  });

  test("exits on the daily mark when the trunk moved", () => {
    expect(decideFresh(freshSnapshot({ trunkInBottom: false, dailyDue: true }), { reportWorktree: true })).toEqual({
      kind: "exit",
      reason: "daily",
      detail: [],
    });
  });

  test("exits when a stack layer is missing its parent tip", () => {
    expect(decideFresh(freshSnapshot({ layersMissingParent: ["layer-2"] }), { reportWorktree: true })).toEqual({
      kind: "exit",
      reason: "needs-merge",
      detail: ["layer-2"],
    });
  });

  test("stays quiet on a dirty tree or an operation in progress", () => {
    const options = { reportWorktree: true };
    expect(decideFresh(freshSnapshot({ dirty: true, bottomMerge: "conflicts", trunkInBottom: false }), options)).toEqual({
      kind: "continue",
    });
    expect(decideFresh(freshSnapshot({ operationInProgress: true, trunkInBottom: false }), options)).toEqual({
      kind: "continue",
    });
  });

  test("reports a moved worktree only when asked to", () => {
    const snapshot = freshSnapshot({ branchOk: false, trunkInBottom: false, bottomMerge: "conflicts" });
    expect(decideFresh(snapshot, { reportWorktree: true })).toEqual({ kind: "exit", reason: "worktree", detail: [] });
    expect(decideFresh(snapshot, { reportWorktree: false })).toEqual({ kind: "continue" });
  });

  test("exits when the pull request closed, before any git check", () => {
    expect(decideFresh(freshSnapshot({ prState: "CLOSED", branchOk: false }), { reportWorktree: false })).toEqual({
      kind: "exit",
      reason: "closed",
      detail: ["CLOSED"],
    });
  });

  test("exits on a merge-tree error", () => {
    expect(decideFresh(freshSnapshot({ trunkInBottom: false, bottomMerge: "error" }), { reportWorktree: true })).toEqual({
      kind: "exit",
      reason: "error",
      detail: ["git merge-tree failed"],
    });
  });
});

describe("nextDailyMark", () => {
  test("returns today's mark when it is still ahead", () => {
    const after = new Date(2026, 10, 24, 3, 0);
    expect(nextDailyMark(after, "04:57")).toEqual(new Date(2026, 10, 24, 4, 57));
  });

  test("returns tomorrow's mark when today's has passed", () => {
    const after = new Date(2026, 10, 24, 4, 57);
    expect(nextDailyMark(after, "04:57")).toEqual(new Date(2026, 10, 25, 4, 57));
  });
});

describe("formatWake", () => {
  test("fills the reason placeholder", () => {
    expect(formatWake("/keep-fresh --tick {reason} 12 /wt", "daily")).toBe("/keep-fresh --tick daily 12 /wt");
  });

  test("prints nothing for reasons that need no tick", () => {
    expect(formatWake("/fix-issues --tick 12 /wt", "quiet")).toBeUndefined();
    expect(formatWake("/fix-issues --tick 12 /wt", "expired")).toBeUndefined();
    expect(formatWake(undefined, "feedback")).toBeUndefined();
  });
});

describe("parseArgs", () => {
  test("collects repeated flags into lists", () => {
    const parsed = parseArgs(["feedback", "--pr", "12", "--ignore-author", "a", "--ignore-author", "b", "--once"]);
    expect(parsed.command).toBe("feedback");
    expect(parsed.flags.get("pr")).toEqual(["12"]);
    expect(parsed.flags.get("ignore-author")).toEqual(["a", "b"]);
    expect(parsed.flags.get("once")).toEqual(["true"]);
  });
});
