import { describe, expect, test } from "bun:test";
import { decidePullRequest, parsePullUrl, type ITimelineEvent } from "./review-unsub";

const ME = "u-me";

function requested(at: string, reviewer = ME): ITimelineEvent {
  return { event: "review_requested", createdAt: at, actor: "u-author", requestedReviewer: reviewer };
}

function removed(at: string, reviewer = ME): ITimelineEvent {
  return { event: "review_request_removed", createdAt: at, actor: "u-author", requestedReviewer: reviewer };
}

describe("decidePullRequest", () => {
  test("unsubscribes when my request was removed and never added back", () => {
    const events = [requested("2026-11-01T10:00:00Z"), removed("2026-11-01T11:00:00Z")];
    expect(decidePullRequest({ login: ME, author: "u-author", events })).toEqual({ action: "unsubscribe" });
  });

  test("keeps a pull request where the request came back after the removal", () => {
    const events = [requested("2026-11-01T10:00:00Z"), removed("2026-11-01T11:00:00Z"), requested("2026-11-02T09:00:00Z")];
    expect(decidePullRequest({ login: ME, author: "u-author", events })).toEqual({ action: "keep", reason: "still requested" });
  });

  test("orders events by time, not by list position", () => {
    const events = [removed("2026-11-01T11:00:00Z"), requested("2026-11-01T10:00:00Z")];
    expect(decidePullRequest({ login: ME, author: "u-author", events }).action).toBe("unsubscribe");
  });

  test("ignores requests for other reviewers", () => {
    const events = [requested("2026-11-01T10:00:00Z"), removed("2026-11-01T11:00:00Z", "u-other")];
    expect(decidePullRequest({ login: ME, author: "u-author", events })).toEqual({ action: "keep", reason: "still requested" });
  });

  test("keeps a pull request with no direct request to me, such as a team request", () => {
    expect(decidePullRequest({ login: ME, author: "u-author", events: [] })).toEqual({ action: "keep", reason: "no direct request" });
  });

  test("keeps my own pull request", () => {
    const events = [requested("2026-11-01T10:00:00Z"), removed("2026-11-01T11:00:00Z")];
    expect(decidePullRequest({ login: ME, author: ME, events })).toEqual({ action: "keep", reason: "author" });
  });

  test.each(["reviewed", "commented", "mentioned", "assigned"])("keeps a pull request where I was %s", (kind) => {
    const events = [
      requested("2026-11-01T10:00:00Z"),
      { event: kind, createdAt: "2026-11-01T10:30:00Z", actor: ME },
      removed("2026-11-01T11:00:00Z"),
    ];
    expect(decidePullRequest({ login: ME, author: "u-author", events })).toEqual({ action: "keep", reason: `participant: ${kind}` });
  });

  test("does not count another person's comment as my participation", () => {
    const events = [
      requested("2026-11-01T10:00:00Z"),
      { event: "commented", createdAt: "2026-11-01T10:30:00Z", actor: "u-other" },
      removed("2026-11-01T11:00:00Z"),
    ];
    expect(decidePullRequest({ login: ME, author: "u-author", events }).action).toBe("unsubscribe");
  });
});

describe("parsePullUrl", () => {
  test("reads owner, repo, and number from an API pull URL", () => {
    expect(parsePullUrl("https://api.github.com/repos/acme/app/pulls/123")).toEqual({ owner: "acme", repo: "app", number: 123 });
  });

  test("rejects an issue URL", () => {
    expect(parsePullUrl("https://api.github.com/repos/acme/app/issues/123")).toBeUndefined();
  });
});
