#!/usr/bin/env bun
/**
 * Quiet background watcher for pull-request skills (/fix-issues, /keep-fresh).
 *
 * Run it with the Bash tool's `run_in_background: true`. It polls, stays silent while there is
 * nothing to do, and exits only when the calling skill has work. The harness wakes the session on
 * exit, so a quiet hour adds nothing to the conversation.
 *
 *   pr-watch feedback --repo O/R --pr N --since ISO [--ignore-author LOGIN]... [--on-wake TEXT]
 *   pr-watch fresh --repo O/R --pr N --worktree PATH --branch B --trunk T --layers B1,B2
 *                  [--remote origin] [--daily HH:MM] [--quiet-worktree] [--on-wake TEXT]
 *   pr-watch stop --repo O/R --pr N --kind feedback|fresh
 *   pr-watch status [--repo O/R] [--pr N]
 *
 * Shared flags: --interval-min (feedback 20, fresh 60), --max-hours (168), --once (one check, no
 * loop, no pidfile: the foreground test before arming).
 *
 * Exit output: one line `pr-watch <kind> <repo>#<pr>: <reason>`, detail lines, then `next: <on-wake>`
 * with `{reason}` replaced. No `next:` line for `quiet` or `expired`.
 * Exit codes: 0 work or closed, 2 expired, 3 already running, 4 bad usage, 5 repeated errors.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Decision = { kind: "continue" } | { kind: "exit"; reason: string; detail: string[] };

export interface IFeedbackItem {
  id: string;
  author: string;
  createdAt: string;
  url: string;
  hasBody: boolean;
}

export function decideFeedback(input: {
  prState: string;
  items: IFeedbackItem[];
  since: string;
  ignoredAuthors: string[];
}): Decision {
  if (input.prState !== "OPEN") return { kind: "exit", reason: "closed", detail: [input.prState] };
  const sinceMs = Date.parse(input.since);
  const ignored = new Set(input.ignoredAuthors);
  const fresh = input.items.filter(
    (item) => item.hasBody && !ignored.has(item.author) && Date.parse(item.createdAt) > sinceMs,
  );
  if (fresh.length === 0) return { kind: "continue" };
  return { kind: "exit", reason: "feedback", detail: fresh.map((item) => item.url) };
}

export interface IFreshSnapshot {
  prState: string;
  branchOk: boolean;
  operationInProgress: boolean;
  dirty: boolean;
  trunkInBottom: boolean;
  bottomMerge: "clean" | "conflicts" | "error";
  layersMissingParent: string[];
  dailyDue: boolean;
}

export function decideFresh(snapshot: IFreshSnapshot, options: { reportWorktree: boolean }): Decision {
  if (snapshot.prState !== "OPEN") return { kind: "exit", reason: "closed", detail: [snapshot.prState] };
  if (!snapshot.branchOk) {
    return options.reportWorktree ? { kind: "exit", reason: "worktree", detail: [] } : { kind: "continue" };
  }
  if (snapshot.operationInProgress || snapshot.dirty) return { kind: "continue" };
  if (snapshot.layersMissingParent.length > 0) {
    return { kind: "exit", reason: "needs-merge", detail: snapshot.layersMissingParent };
  }
  if (snapshot.trunkInBottom) return { kind: "continue" };
  if (snapshot.bottomMerge === "error") return { kind: "exit", reason: "error", detail: ["git merge-tree failed"] };
  if (snapshot.bottomMerge === "conflicts") return { kind: "exit", reason: "conflicts", detail: [] };
  if (snapshot.dailyDue) return { kind: "exit", reason: "daily", detail: [] };
  return { kind: "continue" };
}

export function nextDailyMark(after: Date, hhmm: string): Date {
  const [hours, minutes] = hhmm.split(":").map(Number);
  const mark = new Date(after.getFullYear(), after.getMonth(), after.getDate(), hours, minutes);
  if (mark.getTime() <= after.getTime()) mark.setDate(mark.getDate() + 1);
  return mark;
}

export function formatWake(onWake: string | undefined, reason: string): string | undefined {
  if (onWake === undefined || reason === "quiet" || reason === "expired") return undefined;
  return onWake.replaceAll("{reason}", reason);
}

export function parseArgs(argv: string[]): { command: string; flags: Map<string, string[]> } {
  const [command = "", ...rest] = argv;
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("--")) throw new Error(`unexpected argument: ${token}`);
    const name = token.slice(2);
    const next = rest[i + 1];
    const value = next === undefined || next.startsWith("--") ? "true" : (i++, next);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, flags };
}

// ---- shell ----

interface IRun {
  code: number;
  stdout: string;
  stderr: string;
}

function run(cmd: string[], cwd?: string): IRun {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function runOrThrow(cmd: string[], cwd?: string): string {
  const result = run(cmd, cwd);
  if (result.code !== 0) throw new Error(`${cmd.join(" ")} exited ${result.code}: ${result.stderr.trim()}`);
  return result.stdout;
}

function fetchPrState(repo: string, pr: string): string {
  return runOrThrow(["gh", "pr", "view", pr, "--repo", repo, "--json", "state", "--jq", ".state"]).trim();
}

function fetchFeedbackItems(repo: string, pr: string): IFeedbackItem[] {
  const sources: Array<{ path: string; jq: string }> = [
    {
      path: `repos/${repo}/pulls/${pr}/comments`,
      jq: '.[] | [(.id|tostring), .user.login, .created_at, .html_url, "1"] | @tsv',
    },
    {
      path: `repos/${repo}/issues/${pr}/comments`,
      jq: '.[] | [(.id|tostring), .user.login, .created_at, .html_url, "1"] | @tsv',
    },
    {
      path: `repos/${repo}/pulls/${pr}/reviews`,
      jq: '.[] | select(.submitted_at != null) | [(.id|tostring), .user.login, .submitted_at, .html_url, (if (.body // "") == "" then "0" else "1" end)] | @tsv',
    },
  ];
  return sources.flatMap((source) =>
    runOrThrow(["gh", "api", "--paginate", source.path, "--jq", source.jq])
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const [id, author, createdAt, url, hasBody] = line.split("\t");
        return { id, author, createdAt, url, hasBody: hasBody === "1" };
      }),
  );
}

function isAncestor(worktree: string, ancestor: string, descendant: string): boolean {
  const result = run(["git", "merge-base", "--is-ancestor", ancestor, descendant], worktree);
  if (result.code > 1) throw new Error(`git merge-base ${ancestor} ${descendant}: ${result.stderr.trim()}`);
  return result.code === 0;
}

function gitPathExists(worktree: string, name: string): boolean {
  const path = runOrThrow(["git", "rev-parse", "--git-path", name], worktree).trim();
  return existsSync(path.startsWith("/") ? path : join(worktree, path));
}

export type GitState = Omit<IFreshSnapshot, "prState" | "dailyDue">;

export function captureGitState(options: {
  worktree: string;
  branch: string;
  remote: string;
  trunk: string;
  layers: string[];
}): GitState {
  const blocked: GitState = {
    branchOk: false,
    operationInProgress: false,
    dirty: false,
    trunkInBottom: true,
    bottomMerge: "clean",
    layersMissingParent: [],
  };
  if (!existsSync(options.worktree)) return blocked;
  const current = run(["git", "branch", "--show-current"], options.worktree).stdout.trim();
  if (current !== options.branch) return blocked;

  const operationInProgress = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"].some((name) =>
    gitPathExists(options.worktree, name),
  );
  const dirty = runOrThrow(["git", "status", "--porcelain", "--untracked-files=no"], options.worktree).trim() !== "";
  runOrThrow(["git", "fetch", "--quiet", options.remote, options.trunk], options.worktree);

  const trunkRef = `${options.remote}/${options.trunk}`;
  const layerRefs = options.layers.map((layer) => `refs/heads/${layer}`);
  const bottom = layerRefs[0];
  const trunkInBottom = isAncestor(options.worktree, trunkRef, bottom);
  let bottomMerge: IFreshSnapshot["bottomMerge"] = "clean";
  if (!trunkInBottom) {
    const mergeTree = run(["git", "merge-tree", "--write-tree", "--name-only", bottom, trunkRef], options.worktree);
    bottomMerge = mergeTree.code === 0 ? "clean" : mergeTree.code === 1 ? "conflicts" : "error";
  }
  const layersMissingParent = options.layers.filter(
    (layer, index) => index > 0 && !isAncestor(options.worktree, layerRefs[index - 1], layerRefs[index]),
  );
  return { branchOk: true, operationInProgress, dirty, trunkInBottom, bottomMerge, layersMissingParent };
}

function captureFreshSnapshot(options: {
  repo: string;
  pr: string;
  worktree: string;
  branch: string;
  remote: string;
  trunk: string;
  layers: string[];
  dailyDue: boolean;
}): IFreshSnapshot {
  const prState = fetchPrState(options.repo, options.pr);
  if (prState !== "OPEN") {
    return {
      prState,
      dailyDue: options.dailyDue,
      branchOk: false,
      operationInProgress: false,
      dirty: false,
      trunkInBottom: true,
      bottomMerge: "clean",
      layersMissingParent: [],
    };
  }
  return { prState, dailyDue: options.dailyDue, ...captureGitState(options) };
}

const stateDir = process.env.PR_WATCH_STATE_DIR ?? join(homedir(), ".cache", "pr-watch");

function pidfilePath(repo: string, pr: string, kind: string): string {
  return join(stateDir, `${repo.replace("/", "-")}-${pr}-${kind}.json`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface IPidRecord {
  pid: number;
  repo: string;
  pr: string;
  kind: string;
  startedAt: string;
  args: string[];
}

function readPidRecords(): IPidRecord[] {
  if (!existsSync(stateDir)) return [];
  return readdirSync(stateDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(stateDir, name), "utf8")) as IPidRecord)
    .filter((record) => isAlive(record.pid));
}

function requireFlag(flags: Map<string, string[]>, name: string): string {
  const value = flags.get(name)?.[0];
  if (value === undefined) {
    console.error(`pr-watch: missing --${name}`);
    process.exit(4);
  }
  return value;
}

async function main(argv: string[]): Promise<void> {
  const { command, flags } = parseArgs(argv);
  const flag = (name: string) => flags.get(name)?.[0];

  if (command === "status") {
    const records = readPidRecords().filter(
      (record) => (!flag("repo") || record.repo === flag("repo")) && (!flag("pr") || record.pr === flag("pr")),
    );
    for (const record of records) console.log(`${record.kind} ${record.repo}#${record.pr} pid=${record.pid} since=${record.startedAt}`);
    if (records.length === 0) console.log("none");
    return;
  }

  const repo = requireFlag(flags, "repo");
  const pr = requireFlag(flags, "pr");

  if (command === "stop") {
    const kind = requireFlag(flags, "kind");
    const path = pidfilePath(repo, pr, kind);
    const record = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as IPidRecord) : undefined;
    if (record && isAlive(record.pid)) {
      process.kill(record.pid, "SIGTERM");
      console.log(`stopped ${kind} ${repo}#${pr} pid=${record.pid}`);
    } else {
      console.log(`no running ${kind} watcher for ${repo}#${pr}`);
    }
    rmSync(path, { force: true });
    return;
  }

  if (command !== "feedback" && command !== "fresh") {
    console.error(`pr-watch: unknown command "${command}"`);
    process.exit(4);
  }

  const once = flag("once") === "true";
  const intervalMs = Number(flag("interval-min") ?? (command === "feedback" ? 20 : 60)) * 60_000;
  const deadline = Date.now() + Number(flag("max-hours") ?? 168) * 3_600_000;
  const onWake = flag("on-wake");
  const path = pidfilePath(repo, pr, command);

  if (!once) {
    const existing = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as IPidRecord) : undefined;
    if (existing && isAlive(existing.pid)) {
      console.log(`pr-watch ${command} ${repo}#${pr}: already-running pid=${existing.pid}`);
      process.exit(3);
    }
    mkdirSync(stateDir, { recursive: true });
    const record: IPidRecord = { pid: process.pid, repo, pr, kind: command, startedAt: new Date().toISOString(), args: argv };
    writeFileSync(path, JSON.stringify(record));
    const cleanup = () => rmSync(path, { force: true });
    process.on("exit", cleanup);
    process.on("SIGTERM", () => {
      console.log(`pr-watch ${command} ${repo}#${pr}: stopped`);
      process.exit(0);
    });
  }

  let check: () => Decision;
  if (command === "feedback") {
    const since = requireFlag(flags, "since");
    const ignoredAuthors = flags.get("ignore-author") ?? [];
    check = () =>
      decideFeedback({ prState: fetchPrState(repo, pr), items: fetchFeedbackItems(repo, pr), since, ignoredAuthors });
  } else {
    const worktree = requireFlag(flags, "worktree");
    const branch = requireFlag(flags, "branch");
    const trunk = requireFlag(flags, "trunk");
    const layers = requireFlag(flags, "layers").split(",").filter(Boolean);
    const remote = flag("remote") ?? "origin";
    const daily = flag("daily") ?? "04:57";
    const reportWorktree = flag("quiet-worktree") !== "true";
    let dailyMark = nextDailyMark(new Date(), daily);
    check = () => {
      const now = new Date();
      const dailyDue = now.getTime() >= dailyMark.getTime();
      const snapshot = captureFreshSnapshot({ repo, pr, worktree, branch, remote, trunk, layers, dailyDue });
      const decision = decideFresh(snapshot, { reportWorktree });
      if (dailyDue && decision.kind === "continue" && snapshot.branchOk && snapshot.trunkInBottom) {
        dailyMark = nextDailyMark(now, daily);
      }
      return decision;
    };
  }

  const finish = (reason: string, detail: string[], code: number): never => {
    console.log(`pr-watch ${command} ${repo}#${pr}: ${reason}`);
    for (const line of detail) console.log(`  ${line}`);
    const next = formatWake(onWake, reason);
    if (next !== undefined) console.log(`next: ${next}`);
    process.exit(code);
  };

  let consecutiveErrors = 0;
  while (true) {
    try {
      const decision = check();
      consecutiveErrors = 0;
      if (decision.kind === "exit") finish(decision.reason, decision.detail, decision.reason === "error" ? 5 : 0);
      if (once) finish("quiet", [], 0);
    } catch (error) {
      consecutiveErrors++;
      const message = error instanceof Error ? error.message : String(error);
      if (once || consecutiveErrors >= 3) finish("error", [message], 5);
    }
    if (Date.now() + intervalMs > deadline) finish("expired", [], 2);
    await Bun.sleep(intervalMs);
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
