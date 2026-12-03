#!/usr/bin/env bun
/**
 * Unsubscribe from pull requests whose review request to me was removed.
 *
 *   review-unsub plan [--days 60]   print the decision for every review-request thread, change nothing
 *   review-unsub run  [--days 60]   the launchd entry point: unsubscribe and mark read
 *
 * A thread qualifies when its notification reason is `review_requested`, the last direct request
 * event for me is `review_request_removed`, I am not the author, and I never reviewed, commented,
 * was mentioned, or was assigned. A team request has no direct event, so it is kept.
 *
 * Handled thread ids go to ~/.cache/review-unsub/done.json (REVIEW_UNSUB_STATE_DIR overrides), so
 * each pull request is unsubscribed once. `run` prints one line per unsubscribe and nothing else.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ITimelineEvent {
  event: string;
  createdAt: string;
  actor?: string;
  requestedReviewer?: string;
}

export type Decision = { action: "unsubscribe" } | { action: "keep"; reason: string };

const PARTICIPATION_EVENTS = new Set(["reviewed", "commented", "mentioned", "assigned"]);

export function decidePullRequest(input: { login: string; author: string; events: ITimelineEvent[] }): Decision {
  if (input.author === input.login) return { action: "keep", reason: "author" };
  const participation = input.events.find((item) => PARTICIPATION_EVENTS.has(item.event) && item.actor === input.login);
  if (participation) return { action: "keep", reason: `participant: ${participation.event}` };
  const requests = input.events
    .filter((item) => item.requestedReviewer === input.login && (item.event === "review_requested" || item.event === "review_request_removed"))
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  const last = requests.at(-1);
  if (last === undefined) return { action: "keep", reason: "no direct request" };
  return last.event === "review_request_removed" ? { action: "unsubscribe" } : { action: "keep", reason: "still requested" };
}

export function parsePullUrl(url: string): { owner: string; repo: string; number: number } | undefined {
  const match = /\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url);
  return match ? { owner: match[1], repo: match[2], number: Number(match[3]) } : undefined;
}

// ---- shell ----

const GH_TIMEOUT_MS = 60_000;

function gh(args: string[]): string {
  const proc = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe", timeout: GH_TIMEOUT_MS });
  if (proc.exitCode !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
  return proc.stdout.toString();
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.length > 0);
}

const TIMELINE_JQ =
  '.[] | {event, createdAt: (.created_at // .submitted_at), ' +
  'actor: (if .event == "assigned" then .assignee.login elif .event == "reviewed" then .user.login else .actor.login end), ' +
  "requestedReviewer: .requested_reviewer.login} | @json";

function fetchTimeline(owner: string, repo: string, number: number): ITimelineEvent[] {
  const out = gh(["api", "--paginate", `repos/${owner}/${repo}/issues/${number}/timeline?per_page=100`, "--jq", TIMELINE_JQ]);
  return lines(out).map((line) => {
    const raw = JSON.parse(line) as { event: string; createdAt: string; actor: string | null; requestedReviewer: string | null };
    return { event: raw.event, createdAt: raw.createdAt, actor: raw.actor ?? undefined, requestedReviewer: raw.requestedReviewer ?? undefined };
  });
}

interface IThread {
  id: string;
  url: string;
  title: string;
}

function fetchReviewThreads(days: number): IThread[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const jq = '.[] | select(.reason == "review_requested" and .subject.type == "PullRequest") | [.id, .subject.url, .subject.title] | @tsv';
  return lines(gh(["api", "--paginate", `notifications?all=true&per_page=50&since=${since}`, "--jq", jq])).map((line) => {
    const [id, url, title] = line.split("\t");
    return { id, url, title };
  });
}

const stateDir = process.env.REVIEW_UNSUB_STATE_DIR ?? join(homedir(), ".cache", "review-unsub");
const donePath = join(stateDir, "done.json");

function readDone(): Set<string> {
  return new Set(existsSync(donePath) ? (JSON.parse(readFileSync(donePath, "utf8")) as string[]) : []);
}

function writeDone(done: Set<string>): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(donePath, JSON.stringify([...done]));
}

function main(argv: string[]): void {
  const command = argv[0];
  if (command !== "plan" && command !== "run") {
    console.error("usage: review-unsub plan|run [--days N]");
    process.exit(4);
  }
  const daysIndex = argv.indexOf("--days");
  const days = daysIndex >= 0 ? Number(argv[daysIndex + 1]) : 60;
  if (!Number.isFinite(days) || days <= 0) {
    console.error(`review-unsub: bad --days: ${argv[daysIndex + 1]}`);
    process.exit(4);
  }

  const login = gh(["api", "user", "--jq", ".login"]).trim();
  const done = readDone();
  let failures = 0;

  for (const thread of fetchReviewThreads(days)) {
    if (done.has(thread.id)) {
      if (command === "plan") console.log(`done        ${thread.url}`);
      continue;
    }
    const pull = parsePullUrl(thread.url);
    if (pull === undefined) continue;
    const label = `${pull.owner}/${pull.repo}#${pull.number} ${thread.title}`;
    try {
      const author = gh(["api", `repos/${pull.owner}/${pull.repo}/pulls/${pull.number}`, "--jq", ".user.login"]).trim();
      const decision = decidePullRequest({ login, author, events: fetchTimeline(pull.owner, pull.repo, pull.number) });
      if (command === "plan") {
        console.log(`${decision.action === "unsubscribe" ? "unsubscribe" : `keep (${decision.reason})`.padEnd(11)} ${label}`);
        continue;
      }
      if (decision.action === "keep") continue;
      gh(["api", "-X", "DELETE", `notifications/threads/${thread.id}/subscription`]);
      gh(["api", "-X", "PATCH", `notifications/threads/${thread.id}`]);
      done.add(thread.id);
      writeDone(done);
      console.log(`${new Date().toISOString()} unsubscribed ${label}`);
    } catch (error) {
      failures++;
      console.error(`${new Date().toISOString()} ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures > 0) process.exit(1);
}

if (import.meta.main) main(Bun.argv.slice(2));
