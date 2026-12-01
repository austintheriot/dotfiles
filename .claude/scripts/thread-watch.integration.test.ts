import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "thread-watch.ts");
const thread = ["--channel", "C0TEST", "--thread", "1795535341.000849"];
let root: string;

function fakeClaude(body: string): void {
  const path = join(root, "bin", "claude");
  writeFileSync(path, `#!/bin/sh\ncat > "${root}/last-prompt.txt"\necho "$@" > "${root}/last-args.txt"\n${body}\n`);
  chmodSync(path, 0o755);
}

function envelope(result: unknown): string {
  return `printf '%s' '${JSON.stringify({ type: "result", is_error: false, result: JSON.stringify(result) })}'`;
}

function runWatch(args: string[]) {
  const proc = Bun.spawnSync(["bun", script, ...args], {
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, THREAD_WATCH_STATE_DIR: join(root, "state") },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "thread-watch-"));
  Bun.spawnSync(["mkdir", "-p", join(root, "bin")]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("thread-watch slack", () => {
  test("exits with the new reply, the latest mark, and the wake command", () => {
    fakeClaude(
      envelope({
        ok: true,
        replies: [
          { ts: "1796154000.000000", user: "U0OTHER", text: "old" },
          { ts: "1796154685.682989", user: "U0ME", text: "mine" },
          { ts: "1796154807.941649", user: "U0OTHER", text: "anything else\nto add?" },
        ],
      }),
    );
    const result = runWatch([
      "slack", ...thread, "--since", "1796154000.000000", "--ignore-user", "U0ME",
      "--interval-min", "0.001", "--on-wake", "/watch-thread --tick C0TEST 1795535341.000849 {latest}",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      [
        "thread-watch C0TEST/1795535341.000849: reply",
        "  1796154807.941649 U0OTHER anything else to add?",
        "latest: 1796154807.941649",
        "next: /watch-thread --tick C0TEST 1795535341.000849 1796154807.941649",
        "",
      ].join("\n"),
    );
    expect(readFileSync(join(root, "last-prompt.txt"), "utf8")).toContain('oldest "1796154000.000000"');
    expect(existsSync(join(root, "state")) ? readdirSync(join(root, "state")) : []).toEqual([]);
  });

  test("lets the headless child read the thread and nothing that writes", () => {
    fakeClaude(envelope({ ok: true, replies: [] }));
    runWatch(["slack", ...thread, "--since", "1796154000.000000", "--once"]);
    const args = readFileSync(join(root, "last-args.txt"), "utf8");
    expect(args).toContain("--model claude-haiku-5-5");
    expect(args).toContain("--allowedTools ToolSearch,mcp__claude_ai_Slack__slack_read_thread");
    expect(args).toMatch(/--disallowedTools \S*mcp__claude_ai_Slack__slack_send_message,/);
  });

  test("--once prints quiet when nothing is new", () => {
    fakeClaude(envelope({ ok: true, replies: [] }));
    const result = runWatch(["slack", ...thread, "--since", "1796154000.000000", "--once", "--on-wake", "x"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("thread-watch C0TEST/1795535341.000849: quiet\nlatest: 1796154000.000000\n");
  });

  test("exits 5 after three failed fetches in a row", () => {
    fakeClaude("echo 'auth expired' >&2; exit 1");
    const result = runWatch(["slack", ...thread, "--since", "1.0", "--interval-min", "0.001"]);
    expect(result.code).toBe(5);
    expect(result.stdout).toContain(": error\n  claude exited 1: auth expired");
  });

  test("exits 2 when the watch outlives --max-hours", () => {
    fakeClaude(envelope({ ok: true, replies: [] }));
    const result = runWatch(["slack", ...thread, "--since", "1.0", "--interval-min", "1", "--max-hours", "0.001"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain(": expired");
    expect(result.stdout).not.toContain("next:");
  });

  test("takes the thread from a permalink", () => {
    fakeClaude(envelope({ ok: true, replies: [] }));
    const url = "https://acme.slack.com/archives/C0TEST/p1796154821107369?thread_ts=1795535341.000849&cid=C0TEST";
    const result = runWatch(["slack", "--url", url, "--since", "1.0", "--once"]);
    expect(result.stdout).toStartWith("thread-watch C0TEST/1795535341.000849: quiet");
  });

  test("refuses a second watcher on the same thread", async () => {
    fakeClaude(envelope({ ok: true, replies: [] }));
    const env = { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, THREAD_WATCH_STATE_DIR: join(root, "state") };
    const first = Bun.spawn(["bun", script, "slack", ...thread, "--since", "1.0"], { env, stdout: "pipe" });
    for (let i = 0; i < 50 && !existsSync(join(root, "state")); i++) await Bun.sleep(50);
    await Bun.sleep(200);
    const second = runWatch(["slack", ...thread, "--since", "1.0"]);
    expect(second.code).toBe(3);
    expect(runWatch(["status"]).stdout).toContain(`slack C0TEST/1795535341.000849 pid=${first.pid}`);
    expect(runWatch(["stop", ...thread]).stdout).toContain(`stopped C0TEST/1795535341.000849 pid=${first.pid}`);
    expect(await first.exited).toBe(0);
  });
});
