#!/usr/bin/env bun
/**
 * Scheduled disk cleanup for a machine that runs many git worktrees, Xcode builds, and agents.
 *
 *   disk-sweep plan [--repo PATH]... [--low-space-gb N] [--low-space]   print every decision, change nothing
 *   disk-sweep run  [--repo PATH]... [--low-space-gb N] [--force]       the launchd entry point
 *   disk-sweep inspect --worktree PATH    after a merge: blockers, leftover files, unpushed commits
 *   disk-sweep remove  --worktree PATH    remove it and its DerivedData; exit 1 when blocked
 *
 * Without --repo, the repositories come from ~/.claude/local/disk-sweep.repos, one path per line.
 *
 * `run` checks free space each time. It runs the daily pass (orphaned or idle DerivedData, old turbo
 * cache entries, unavailable simulators, Homebrew and uv caches) every 20 hours and the worktree pass
 * every 6.5 days. Below the low-space threshold (default 60 GB) it runs both passes with shorter idle
 * limits. `--force` runs both passes now.
 *
 * Worktrees go only through `git worktree remove` without `--force`, so git refuses any worktree with
 * modified or untracked files. Only worktrees under `/.claude/worktrees/` or a session `/scratchpad/`
 * are candidates. Hand-made worktrees (the numbered checkouts) are never touched.
 */
import { existsSync, readdirSync, rmSync, statSync, statfsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const GIB = 1024 ** 3;
const TOOL_TIMEOUT_MS = 10 * 60 * 1000;

export interface IPolicy {
  worktreeIdleDays: number;
  pushedIdleDays: number;
  derivedDataIdleDays: number;
  turboIdleDays: number;
}

export function policyFor(lowSpace: boolean): IPolicy {
  return lowSpace
    ? { worktreeIdleDays: 1, pushedIdleDays: 3, derivedDataIdleDays: 3, turboIdleDays: 1 }
    : { worktreeIdleDays: 3, pushedIdleDays: 14, derivedDataIdleDays: 14, turboIdleDays: 7 };
}

export interface IPullRequest {
  state: "OPEN" | "MERGED" | "CLOSED";
  headOid: string;
}

export interface IWorktreeEntry {
  path: string;
  head: string;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

export interface IWorktreeFacts extends IWorktreeEntry {
  dirty: boolean;
  inUse: boolean;
  idleDays: number;
  headOnRemote: boolean;
  pr?: IPullRequest;
}

export type WorktreeReason =
  | "prunable"
  | "not-managed"
  | "locked"
  | "in-use"
  | "dirty"
  | "recent"
  | "pr-open"
  | "pr-merged"
  | "pr-closed"
  | "unpushed"
  | "pushed-stale";

export interface IVerdict<Reason extends string> {
  remove: boolean;
  reason: Reason;
}

function isManagedWorktree(path: string): boolean {
  return path.includes("/.claude/worktrees/") || path.includes("/scratchpad/");
}

export function decideWorktree(facts: IWorktreeFacts, policy: IPolicy): IVerdict<WorktreeReason> {
  if (facts.prunable) return { remove: false, reason: "prunable" };
  if (!isManagedWorktree(facts.path)) return { remove: false, reason: "not-managed" };
  if (facts.locked) return { remove: false, reason: "locked" };
  if (facts.inUse) return { remove: false, reason: "in-use" };
  if (facts.dirty) return { remove: false, reason: "dirty" };
  if (facts.pr?.state === "OPEN") return { remove: false, reason: "pr-open" };
  if (facts.pr && facts.pr.headOid === facts.head) {
    if (facts.idleDays < policy.worktreeIdleDays) return { remove: false, reason: "recent" };
    return { remove: true, reason: facts.pr.state === "MERGED" ? "pr-merged" : "pr-closed" };
  }
  if (!facts.headOnRemote) return { remove: false, reason: "unpushed" };
  if (facts.idleDays < policy.pushedIdleDays) return { remove: false, reason: "recent" };
  return { remove: true, reason: "pushed-stale" };
}

export interface ICleanupDecision {
  ready: boolean;
  blockers: Array<"locked" | "dirty" | "pr-open" | "unpushed">;
}

export function decideCleanup(facts: IWorktreeFacts): ICleanupDecision {
  const mergedAtHead = facts.pr !== undefined && facts.pr.state !== "OPEN" && facts.pr.headOid === facts.head;
  const blockers: ICleanupDecision["blockers"] = [];
  if (facts.locked) blockers.push("locked");
  if (facts.dirty) blockers.push("dirty");
  if (facts.pr?.state === "OPEN") blockers.push("pr-open");
  if (!mergedAtHead && !facts.headOnRemote) blockers.push("unpushed");
  return { ready: blockers.length === 0, blockers };
}

export function needsAttention(facts: IWorktreeFacts, verdict: IVerdict<WorktreeReason>): boolean {
  const finished = facts.pr?.state === "MERGED" || facts.pr?.state === "CLOSED";
  return finished && !verdict.remove && (verdict.reason === "dirty" || verdict.reason === "unpushed");
}

export interface IDerivedDataFacts {
  workspacePath: string | null;
  workspaceExists: boolean;
  idleDays: number;
}

export function decideDerivedData(
  facts: IDerivedDataFacts,
  policy: IPolicy,
): IVerdict<"shared" | "orphaned" | "idle" | "active"> {
  if (facts.workspacePath === null) return { remove: false, reason: "shared" };
  if (!facts.workspaceExists) return { remove: true, reason: "orphaned" };
  if (facts.idleDays >= policy.derivedDataIdleDays) return { remove: true, reason: "idle" };
  return { remove: false, reason: "active" };
}

export function decideTurboEntry(facts: { idleDays: number }, policy: IPolicy): boolean {
  return facts.idleDays >= policy.turboIdleDays;
}

export interface IScheduleInput {
  now: Date;
  freeBytes: number;
  lowSpaceBytes: number;
  lastDaily?: Date;
  lastWorktrees?: Date;
}

export interface ISchedule {
  lowSpace: boolean;
  daily: boolean;
  worktrees: boolean;
}

function elapsedAtLeast(now: Date, last: Date | undefined, ms: number): boolean {
  return last === undefined || now.getTime() - last.getTime() >= ms;
}

export function decideSchedule(input: IScheduleInput): ISchedule {
  const lowSpace = input.freeBytes < input.lowSpaceBytes;
  return {
    lowSpace,
    daily: lowSpace || elapsedAtLeast(input.now, input.lastDaily, 20 * 60 * 60 * 1000),
    worktrees: lowSpace || elapsedAtLeast(input.now, input.lastWorktrees, 6.5 * DAY_MS),
  };
}

export function parseWorktreeList(porcelain: string): IWorktreeEntry[] {
  const entries: IWorktreeEntry[] = [];
  for (const block of porcelain.split(/\n\n+/)) {
    const lines = block.split("\n").filter(Boolean);
    const pathLine = lines.find((line) => line.startsWith("worktree "));
    if (!pathLine || lines.includes("bare")) continue;
    const branchLine = lines.find((line) => line.startsWith("branch "));
    entries.push({
      path: pathLine.slice("worktree ".length),
      head: lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length) ?? "",
      branch: branchLine ? branchLine.slice("branch refs/heads/".length) : null,
      locked: lines.some((line) => line === "locked" || line.startsWith("locked ")),
      prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
    });
  }
  return entries;
}

interface IRun {
  code: number;
  out: string;
  err: string;
}

function run(cmd: string[], cwd?: string, timeoutMs?: number): IRun {
  try {
    const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    return { code: proc.exitCode ?? 1, out: proc.stdout.toString().trim(), err: proc.stderr.toString().trim() };
  } catch (error) {
    return { code: 127, out: "", err: `${cmd[0]}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function hasCommand(name: string): boolean {
  return run(["/usr/bin/which", name]).code === 0;
}

function idleDaysOf(paths: string[], now: number): number {
  const times = paths.flatMap((path) => {
    try {
      return [statSync(path).mtimeMs];
    } catch {
      return [];
    }
  });
  return times.length === 0 ? Number.POSITIVE_INFINITY : (now - Math.max(...times)) / DAY_MS;
}

function processWorkingDirectories(): string[] {
  const result = run(["lsof", "-a", "-d", "cwd", "-u", String(process.getuid?.() ?? ""), "-Fn"]);
  return result.out
    .split("\n")
    .filter((line) => line.startsWith("n/"))
    .map((line) => line.slice(1));
}

function isInside(dir: string, path: string): boolean {
  return dir === path || dir.startsWith(`${path}/`);
}

function repoSlug(repo: string): string | undefined {
  const url = run(["git", "-C", repo, "config", "--get", "remote.origin.url"]).out;
  return url.match(/github\.com[:/]([^/]+\/[^/.]+)(\.git)?$/)?.[1];
}

function pullRequestFor(slug: string, branch: string): IPullRequest | undefined {
  const result = run([
    "gh", "pr", "list", "--repo", slug, "--head", branch, "--state", "all", "--limit", "1",
    "--json", "state,headRefOid", "--jq", '.[0] | "\\(.state) \\(.headRefOid)"',
  ]);
  const [state, headOid] = result.out.split(" ");
  if (result.code !== 0 || !headOid || !["OPEN", "MERGED", "CLOSED"].includes(state ?? "")) return undefined;
  return { state: state as IPullRequest["state"], headOid };
}

function gatherWorktree(entry: IWorktreeEntry, cwds: string[], slug: string | undefined, now: number): IWorktreeFacts {
  const base = { ...entry, dirty: true, inUse: false, idleDays: 0, headOnRemote: false };
  if (entry.prunable || !existsSync(entry.path) || !isManagedWorktree(entry.path)) return base;
  const gitDir = run(["git", "rev-parse", "--absolute-git-dir"], entry.path).out;
  const idleDays = idleDaysOf([join(gitDir, "index"), join(gitDir, "HEAD"), join(gitDir, "logs", "HEAD")], now);
  const status = run(["git", "--no-optional-locks", "status", "--porcelain"], entry.path);
  const unpushed = run(["git", "rev-list", "--count", "HEAD", "--not", "--remotes"], entry.path);
  return {
    ...entry,
    dirty: status.code !== 0 || status.out !== "",
    inUse: cwds.some((dir) => isInside(dir, entry.path)),
    idleDays,
    headOnRemote: unpushed.code === 0 && unpushed.out === "0",
    pr: entry.branch && slug ? pullRequestFor(slug, entry.branch) : undefined,
  };
}

function plistValue(plist: string, key: string): string | undefined {
  const result = run(["plutil", "-extract", key, "raw", "-o", "-", plist]);
  return result.code === 0 && result.out !== "" ? result.out : undefined;
}

function derivedDataFacts(dir: string, now: number): IDerivedDataFacts {
  const plist = join(dir, "info.plist");
  if (!existsSync(plist)) return { workspacePath: null, workspaceExists: false, idleDays: 0 };
  const workspacePath = plistValue(plist, "WorkspacePath") ?? null;
  const lastAccessed = plistValue(plist, "LastAccessedDate");
  const accessedMs = lastAccessed ? Date.parse(lastAccessed) : Number.NaN;
  const idleDays = Number.isNaN(accessedMs) ? idleDaysOf([plist, dir], now) : (now - accessedMs) / DAY_MS;
  return { workspacePath, workspaceExists: workspacePath !== null && existsSync(workspacePath), idleDays };
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

function listEntries(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function freeBytes(path: string): number {
  const stats = statfsSync(path);
  return stats.bavail * stats.bsize;
}

interface IState {
  lastDaily?: string;
  lastWorktrees?: string;
}

const stateDir = process.env.DISK_SWEEP_STATE_DIR ?? join(homedir(), ".cache", "disk-sweep");
const statePath = join(stateDir, "state.json");

function readState(): IState {
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as IState;
  } catch {
    return {};
  }
}

function writeState(state: IState): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

interface IReport {
  apply: boolean;
  lines: string[];
}

function act(report: IReport, label: string, verdict: IVerdict<string>, remove: () => string | undefined): void {
  if (!verdict.remove) {
    if (!report.apply) report.lines.push(`  keep    ${verdict.reason.padEnd(12)} ${label}`);
    return;
  }
  if (!report.apply) {
    report.lines.push(`  remove  ${verdict.reason.padEnd(12)} ${label}`);
    return;
  }
  const failure = remove();
  report.lines.push(failure ? `  failed  ${verdict.reason.padEnd(12)} ${label}: ${failure}` : `  removed ${verdict.reason.padEnd(12)} ${label}`);
}

function worktreePass(repo: string, policy: IPolicy, report: IReport, attention: string[]): string[] {
  const listing = run(["git", "-C", repo, "worktree", "list", "--porcelain"]);
  if (listing.code !== 0) {
    report.lines.push(`worktrees: git worktree list failed: ${listing.err}`);
    return [];
  }
  const entries = parseWorktreeList(listing.out);
  const cwds = processWorkingDirectories();
  const slug = repoSlug(repo);
  const now = Date.now();
  report.lines.push(`worktrees in ${repo} (${entries.length}):`);
  for (const entry of entries) {
    const facts = gatherWorktree(entry, cwds, slug, now);
    const verdict = decideWorktree(facts, policy);
    if (needsAttention(facts, verdict)) attention.push(`${entry.path} (pr ${facts.pr?.state.toLowerCase()}, ${verdict.reason})`);
    act(report, entry.path, verdict, () => {
      const result = run(["git", "-C", repo, "worktree", "remove", entry.path]);
      return result.code === 0 ? undefined : result.err.split("\n")[0];
    });
  }
  if (report.apply) run(["git", "-C", repo, "worktree", "prune"]);
  return entries.filter((entry) => existsSync(entry.path)).map((entry) => entry.path);
}

function derivedDataPass(policy: IPolicy, report: IReport): void {
  const root = join(homedir(), "Library", "Developer", "Xcode", "DerivedData");
  const now = Date.now();
  report.lines.push("DerivedData:");
  for (const dir of listDirs(root)) {
    const facts = derivedDataFacts(dir, now);
    act(report, `${dir} (${facts.workspacePath ?? "no workspace"})`, decideDerivedData(facts, policy), () => {
      rmSync(dir, { recursive: true, force: true });
      return undefined;
    });
  }
}

function turboPass(worktrees: string[], policy: IPolicy, report: IReport): void {
  const now = Date.now();
  let removed = 0;
  let kept = 0;
  for (const worktree of worktrees) {
    for (const entry of listEntries(join(worktree, "Backend", ".turbo", "cache"))) {
      if (!decideTurboEntry({ idleDays: idleDaysOf([entry], now) }, policy)) {
        kept += 1;
        continue;
      }
      removed += 1;
      if (report.apply) rmSync(entry, { recursive: true, force: true });
    }
  }
  report.lines.push(`turbo cache: ${report.apply ? "removed" : "would remove"} ${removed} entries, kept ${kept}`);
}

function toolPass(report: IReport): void {
  const commands: string[][] = [
    ["xcrun", "simctl", "delete", "unavailable"],
    ["brew", "cleanup", "--prune=14", "--quiet"],
    ["uv", "cache", "prune"],
  ];
  for (const command of commands) {
    const [name] = command;
    if (!name || !hasCommand(name)) continue;
    if (!report.apply) {
      report.lines.push(`tools: would run ${command.join(" ")}`);
      continue;
    }
    const result = run(command, undefined, TOOL_TIMEOUT_MS);
    report.lines.push(`tools: ${command.join(" ")} -> exit ${result.code}${result.code === 0 ? "" : `: ${result.err.split("\n")[0]}`}`);
  }
}

function notify(message: string): void {
  run(["osascript", "-e", `display notification ${JSON.stringify(message)} with title "disk-sweep"`]);
}

function flag(args: string[], name: string): string | undefined {
  return flags(args, name)[0];
}

function flags(args: string[], name: string): string[] {
  return args.flatMap((arg, index) => (arg === `--${name}` && args[index + 1] ? [args[index + 1] as string] : []));
}

function configuredRepos(): string[] {
  try {
    return readFileSync(join(homedir(), ".claude", "local", "disk-sweep.repos"), "utf8")
      .split("\n")
      .map((line) => line.trim().replace(/^~(?=\/)/, homedir()))
      .filter((line) => line !== "" && !line.startsWith("#"));
  } catch {
    return [];
  }
}

function inspectWorktree(path: string): { facts: IWorktreeFacts; decision: ICleanupDecision; commonDir: string } | string {
  if (!existsSync(path)) return `no such worktree: ${path}`;
  const top = run(["git", "rev-parse", "--show-toplevel"], path).out;
  const commonDir = run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], path).out;
  if (!top || !commonDir) return `not a git worktree: ${path}`;
  const entry = parseWorktreeList(run(["git", "-C", commonDir, "worktree", "list", "--porcelain"]).out).find(
    (candidate) => candidate.path === top,
  );
  if (!entry) return `not listed by git worktree list: ${top}`;
  if (!isManagedWorktree(entry.path)) return `not managed (a reused checkout, nothing to remove): ${entry.path}`;
  const facts = gatherWorktree(entry, [], repoSlug(commonDir), Date.now());
  return { facts, decision: decideCleanup(facts), commonDir };
}

function derivedDataFor(worktree: string): string[] {
  const root = join(homedir(), "Library", "Developer", "Xcode", "DerivedData");
  return listDirs(root).filter((dir) => {
    const workspace = plistValue(join(dir, "info.plist"), "WorkspacePath");
    return workspace !== undefined && isInside(workspace, worktree);
  });
}

function inspectCommand(path: string): number {
  const inspected = inspectWorktree(path);
  if (typeof inspected === "string") {
    console.log(inspected);
    return 0;
  }
  const { facts, decision } = inspected;
  const lines = [
    `worktree: ${facts.path}`,
    `branch: ${facts.branch ?? "(detached)"}  pr: ${facts.pr ? `${facts.pr.state} ${facts.pr.headOid.slice(0, 10)}` : "none"}`,
    `ready: ${decision.ready ? "yes" : `no (${decision.blockers.join(", ")})`}`,
  ];
  const leftovers = run(["git", "--no-optional-locks", "status", "--porcelain"], facts.path).out;
  if (leftovers) lines.push("leftover files:", ...leftovers.split("\n").map((line) => `  ${line}`));
  if (decision.blockers.includes("unpushed")) {
    const commits = run(["git", "log", "--oneline", "HEAD", "--not", "--remotes"], facts.path).out;
    lines.push("unpushed commits:", ...commits.split("\n").map((line) => `  ${line}`));
  }
  for (const dir of derivedDataFor(facts.path)) lines.push(`DerivedData: ${dir}`);
  if (decision.ready) lines.push(`next: bun ~/.claude/scripts/disk-sweep.ts remove --worktree ${facts.path}`);
  console.log(lines.join("\n"));
  return 0;
}

function removeCommand(path: string): number {
  const inspected = inspectWorktree(path);
  if (typeof inspected === "string") {
    console.log(inspected);
    return 1;
  }
  const { facts, decision, commonDir } = inspected;
  if (!decision.ready) {
    console.log(`blocked: ${decision.blockers.join(", ")}: ${facts.path}`);
    return 1;
  }
  const derivedData = derivedDataFor(facts.path);
  const result = run(["git", "-C", commonDir, "worktree", "remove", facts.path]);
  if (result.code !== 0) {
    console.log(`git worktree remove failed: ${result.err.split("\n")[0]}`);
    return 2;
  }
  for (const dir of derivedData) rmSync(dir, { recursive: true, force: true });
  console.log([`removed ${facts.path}`, ...derivedData.map((dir) => `removed ${dir}`)].join("\n"));
  return 0;
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  const worktreeFlag = flag(args, "worktree");
  if ((command === "inspect" || command === "remove") && worktreeFlag) {
    return command === "inspect" ? inspectCommand(worktreeFlag) : removeCommand(worktreeFlag);
  }
  if (command !== "plan" && command !== "run") {
    console.error(
      "usage: disk-sweep plan|run [--repo PATH]... [--low-space-gb N] [--low-space] [--force]\n" +
        "       disk-sweep inspect|remove --worktree PATH",
    );
    return 4;
  }
  const cliRepos = flags(args, "repo");
  const repos = cliRepos.length > 0 ? cliRepos : configuredRepos();
  const lowSpaceBytes = Number(flag(args, "low-space-gb") ?? "60") * GIB;
  const apply = command === "run";
  const now = new Date();
  const state = readState();
  const before = freeBytes(homedir());
  const scheduled = decideSchedule({
    now,
    freeBytes: before,
    lowSpaceBytes,
    lastDaily: state.lastDaily ? new Date(state.lastDaily) : undefined,
    lastWorktrees: state.lastWorktrees ? new Date(state.lastWorktrees) : undefined,
  });
  const runAll = !apply || args.includes("--force");
  const lowSpace = scheduled.lowSpace || args.includes("--low-space");
  const schedule = runAll ? { lowSpace, daily: true, worktrees: true } : scheduled;
  if (!schedule.daily && !schedule.worktrees) return 0;

  const policy = policyFor(schedule.lowSpace);
  const report: IReport = { apply, lines: [] };
  report.lines.push(
    `disk-sweep ${command} ${now.toISOString()}: ${(before / GIB).toFixed(1)} GB free, ${schedule.lowSpace ? "low-space" : "normal"} policy`,
  );
  const attention: string[] = [];
  const worktrees = repos.flatMap((repo) =>
    schedule.worktrees
      ? worktreePass(repo, policy, report, attention)
      : parseWorktreeList(run(["git", "-C", repo, "worktree", "list", "--porcelain"]).out).map((entry) => entry.path),
  );
  if (schedule.daily || schedule.worktrees) {
    derivedDataPass(policy, report);
    turboPass(worktrees, policy, report);
  }
  if (schedule.daily) toolPass(report);

  for (const line of attention) report.lines.push(`needs you: ${line}`);
  const after = freeBytes(homedir());
  report.lines.push(`done: ${(after / GIB).toFixed(1)} GB free (${((after - before) / GIB).toFixed(1)} GB reclaimed)`);
  console.log(report.lines.join("\n"));

  if (apply) {
    writeState({
      lastDaily: schedule.daily ? now.toISOString() : state.lastDaily,
      lastWorktrees: schedule.worktrees ? now.toISOString() : state.lastWorktrees,
    });
    if (attention.length > 0) {
      notify(`${attention.length} finished worktrees kept for leftover files or unpushed commits. Run: bun ~/.claude/scripts/disk-sweep.ts plan`);
    }
    if (after < lowSpaceBytes) notify(`Only ${(after / GIB).toFixed(0)} GB free after cleanup. Run: bun ~/.claude/scripts/disk-sweep.ts plan`);
  }
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
