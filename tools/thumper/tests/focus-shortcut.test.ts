import { afterEach, beforeEach, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPLE_ROOT_G3_SHA256,
  EXPECTED_ACTIONS,
  EXPECTED_ARCHIVE_ENTRIES,
  EXPECTED_WORKFLOW,
  gatherShortcutFacts,
  leafCertificate,
  notAfter,
  parseBinaryAllowlist,
  readPinnedSha256,
  SHORTCUT_NAME,
  SHORTCUT_REPO_PATH,
  signatureRecord,
  signingHeader,
  signingSummary,
  verifyShortcut,
  verifyShortcutAgainstRepo,
  verifyShortcutFile,
  WORKFLOW_VERSION_KEYS,
  type ShortcutFacts,
} from "../scripts/focus-shortcut";

const resources = join(import.meta.dir, "../app/resources");
const SIGNED = join(resources, "thumper-focus.shortcut");
const RECORD = join(resources, "thumper-focus.signature.json");
const repoRoot = join(import.meta.dir, "../../..");
const cratesDirectory = join(repoRoot, "crates");
const onDarwin = process.platform === "darwin";

const PINNED = "44e342309ffd88cc7eb21498220e87039073e906bf5f1a57d08c97284fb07108";
const OTHER_SHA = "6f27db7b8781c5e63d46e5cbfd612a30e1a5461cf10f3e2db00e1d3495d573a7";
const PADDING_OFFSET = 2300;

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "thumper-focus-test-"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

const record = (): { not_after: string; leaf_subject: string } => JSON.parse(readFileSync(RECORD, "utf8"));

function container(magic: string, declaredSize: number, header: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(12 + header.length);
  bytes.set(new TextEncoder().encode(magic), 0);
  new DataView(bytes.buffer).setUint32(8, declaredSize, true);
  bytes.set(header, 12);
  return bytes;
}

function writeHeaderFile(): string {
  const path = join(work, "header.plist");
  writeFileSync(path, signingHeader(new Uint8Array(readFileSync(SIGNED))));
  return path;
}

function goodFacts(overrides: Partial<ShortcutFacts> = {}): ShortcutFacts {
  return {
    sha256: PINNED,
    rootSha256: APPLE_ROOT_G3_SHA256,
    chainLinked: true,
    archiveEntries: EXPECTED_ARCHIVE_ENTRIES.map((entry) => ({ ...entry })),
    workflow: { ...structuredClone(EXPECTED_WORKFLOW), WFWorkflowClientVersion: "4711", WFWorkflowMinimumClientVersion: 900, WFWorkflowMinimumClientVersionString: "900" },
    ...overrides,
  };
}

function workflowWith(change: (workflow: Record<string, unknown>) => void): Record<string, unknown> {
  const workflow = structuredClone(goodFacts().workflow) as Record<string, unknown>;
  change(workflow);
  return workflow;
}

function copyOfSigned(name: string): string {
  const path = join(work, name);
  copyFileSync(SIGNED, path);
  return path;
}

type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

function parseXmlPlist(text: string): PlistValue {
  const tokens = [...text.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>/g, "").matchAll(/<(\/?)([a-z]+)(?: [^>/]*)?(\/?)>|([^<]+)/g)]
    .map((match): { tag: string } | { text: string } => {
      const content = match[4];
      return content === undefined ? { tag: `${match[1]}${match[2]}${match[3]}` } : { text: content };
    })
    .filter((token) => !("text" in token && token.text.trim() === ""));
  let position = 0;
  const peekTag = (): string | undefined => {
    const token = tokens[position];
    return token !== undefined && "tag" in token ? token.tag : undefined;
  };
  const next = () => {
    const token = tokens[position++];
    if (token === undefined) throw new Error("the plist ends early");
    return token;
  };
  const textUntil = (closing: string): string => {
    const token = next();
    if ("text" in token) {
      const end = next();
      if (!("tag" in end) || end.tag !== closing) throw new Error(`expected <${closing}>`);
      return token.text;
    }
    if (token.tag !== closing) throw new Error(`expected <${closing}>, found <${token.tag}>`);
    return "";
  };
  const value = (): PlistValue => {
    const token = next();
    if (!("tag" in token)) throw new Error(`unexpected text ${JSON.stringify(token.text)}`);
    switch (token.tag) {
      case "string":
        return textUntil("/string");
      case "integer":
        return Number.parseInt(textUntil("/integer"), 10);
      case "true/":
        return true;
      case "false/":
        return false;
      case "array/":
        return [];
      case "dict/":
        return {};
      case "array": {
        const items: PlistValue[] = [];
        while (peekTag() !== "/array") items.push(value());
        next();
        return items;
      }
      case "dict": {
        const entries: Record<string, PlistValue> = {};
        for (;;) {
          const key = next();
          if ("tag" in key && key.tag === "/dict") return entries;
          if (!("tag" in key) || key.tag !== "key") throw new Error("expected <key> in a dict");
          entries[textUntil("/key")] = value();
        }
      }
      default:
        throw new Error(`unsupported plist element <${token.tag}>`);
    }
  };
  const open = next();
  if (!("tag" in open) || open.tag !== "plist") throw new Error("expected <plist>");
  return value();
}

test("the header reader returns the plist bytes after the 12 byte prefix", () => {
  const header = new TextEncoder().encode("bplist-bytes");
  expect(signingHeader(container("AEA1", header.length, header))).toEqual(header);
});

test("the header reader refuses a file that is not AEA1", () => {
  expect(() => signingHeader(container("AEA2", 3, new Uint8Array(3)))).toThrow(/AEA1/);
});

test("the header reader refuses a size past the end", () => {
  expect(() => signingHeader(container("AEA1", 4, new Uint8Array(3)))).toThrow(/size/);
});

test("the header reader refuses a file shorter than the prefix", () => {
  expect(() => signingHeader(new Uint8Array(5))).toThrow(/short/);
});

test("the allowlist parser returns the sha256 listed for the path", () => {
  const text = `# comment\n\n  # indented comment\nother/file.bin ${OTHER_SHA}\n${SHORTCUT_REPO_PATH} ${PINNED}\n`;
  expect(parseBinaryAllowlist(text, SHORTCUT_REPO_PATH)).toEqual({ ok: true, sha256: PINNED });
});

test.each([
  { name: "a malformed line", text: `${SHORTCUT_REPO_PATH} ${PINNED}\nnot a valid line\n`, reason: /line 2/ },
  { name: "an uppercase hash", text: `${SHORTCUT_REPO_PATH} ${PINNED.toUpperCase()}\n`, reason: /line 1/ },
  { name: "a short hash", text: `${SHORTCUT_REPO_PATH} ${PINNED.slice(1)}\n`, reason: /line 1/ },
  { name: "trailing whitespace", text: `${SHORTCUT_REPO_PATH} ${PINNED} \n`, reason: /line 1/ },
  { name: "a carriage return", text: `${SHORTCUT_REPO_PATH} ${PINNED}\r\n`, reason: /line 1/ },
  { name: "no entry for the path", text: `other/file.bin ${PINNED}\n`, reason: /no entry/ },
  { name: "only a longer path", text: `vendor/${SHORTCUT_REPO_PATH} ${PINNED}\n`, reason: /no entry/ },
  { name: "two entries for the path", text: `${SHORTCUT_REPO_PATH} ${PINNED}\n${SHORTCUT_REPO_PATH} ${OTHER_SHA}\n`, reason: /2 entries/ },
])("the allowlist parser refuses $name", ({ text, reason }) => {
  const result = parseBinaryAllowlist(text, SHORTCUT_REPO_PATH);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason).toMatch(reason);
});

test("the pinned sha256 comes from the repo's leak allowlist", () => {
  expect(readPinnedSha256(repoRoot)).toEqual({ ok: true, sha256: PINNED });
});

test("a missing allowlist is a refusal, not an exception", () => {
  const result = readPinnedSha256(work);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason).toMatch(/leak-binary-allow/);
});

test("facts that match every pin pass, whatever the version keys hold", () => {
  expect(verifyShortcut(goodFacts(), PINNED)).toEqual({ ok: true });
  expect(verifyShortcut(goodFacts({ workflow: workflowWith((workflow) => delete workflow.WFWorkflowMinimumClientVersionString) }), PINNED)).toEqual({ ok: true });
});

test.each([
  { name: "a wrong sha256", facts: () => goodFacts({ sha256: OTHER_SHA }), reason: /sha256/ },
  { name: "a wrong root", facts: () => goodFacts({ rootSha256: "00".repeat(32) }), reason: /root/ },
  { name: "a chain that does not link", facts: () => goodFacts({ chainLinked: false }), reason: /chain/ },
  { name: "an extra archive entry", facts: () => goodFacts({ archiveEntries: [...EXPECTED_ARCHIVE_ENTRIES, { type: "F", path: "extra" }] }), reason: /archive/ },
  { name: "a changed entry type", facts: () => goodFacts({ archiveEntries: [{ type: "D", path: "" }, { type: "L", path: "Shortcut.wflow" }] }), reason: /archive/ },
  {
    name: "a second action",
    facts: () => goodFacts({ workflow: workflowWith((workflow) => (workflow.WFWorkflowActions as unknown[]).push({ WFWorkflowActionIdentifier: "is.workflow.actions.runshellscript", WFWorkflowActionParameters: {} })) }),
    reason: /actions/,
  },
  {
    name: "an action with parameters",
    facts: () =>
      goodFacts({
        workflow: workflowWith((workflow) => {
          const [action] = workflow.WFWorkflowActions as Array<Record<string, unknown>>;
          if (action !== undefined) action.WFWorkflowActionParameters = { Mode: "x" };
        }),
      }),
    reason: /actions/,
  },
  { name: "an extra workflow key", facts: () => goodFacts({ workflow: workflowWith((workflow) => (workflow.WFWorkflowExtra = true)) }), reason: /WFWorkflowExtra/ },
  { name: "a missing workflow key", facts: () => goodFacts({ workflow: workflowWith((workflow) => delete workflow.WFWorkflowTypes) }), reason: /WFWorkflowTypes/ },
  { name: "a changed workflow value", facts: () => goodFacts({ workflow: workflowWith((workflow) => (workflow.WFWorkflowHasOutputFallback = true)) }), reason: /WFWorkflowHasOutputFallback/ },
  { name: "a workflow that is not a dict", facts: () => goodFacts({ workflow: [] }), reason: /dict/ },
])("verification refuses $name", ({ facts, reason }) => {
  const result = verifyShortcut(facts(), PINNED);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason).toMatch(reason);
});

test("the expected actions are the one Get Current Focus action", () => {
  expect([...EXPECTED_ACTIONS]).toEqual(["is.workflow.actions.dnd.getfocus"]);
});

test("the unsigned source parses to the expected single action and agrees with the expected workflow", () => {
  const source = parseXmlPlist(readFileSync(join(resources, "thumper-focus.plist"), "utf8")) as Record<string, PlistValue>;
  expect(source.WFWorkflowActions).toEqual(EXPECTED_ACTIONS.map((identifier) => ({ WFWorkflowActionIdentifier: identifier, WFWorkflowActionParameters: {} })));
  const versionFree = Object.entries(source).filter(([key]) => !WORKFLOW_VERSION_KEYS.includes(key));
  expect(versionFree.length).toBeGreaterThan(1);
  for (const [key, value] of versionFree) expect({ key, value: value as unknown }).toEqual({ key, value: EXPECTED_WORKFLOW[key] });
});

test.skipIf(!onDarwin)("the real signed shortcut passes verification", () => {
  expect(verifyShortcutFile(SIGNED, PINNED)).toEqual({ ok: true });
});

test.skipIf(!onDarwin)("the real signed shortcut passes against the repo's own allowlist", () => {
  expect(verifyShortcutAgainstRepo(SIGNED, repoRoot)).toEqual({ ok: true });
});

test("verification against a repo with no allowlist refuses before reading the shortcut", () => {
  const result = verifyShortcutAgainstRepo(SIGNED, work);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason).toMatch(/leak-binary-allow/);
});

test.skipIf(!onDarwin)("the real signed shortcut holds exactly the Get Current Focus action", () => {
  const facts = gatherShortcutFacts(SIGNED);
  expect((facts.workflow as { WFWorkflowActions: unknown }).WFWorkflowActions).toEqual([{ WFWorkflowActionIdentifier: "is.workflow.actions.dnd.getfocus", WFWorkflowActionParameters: {} }]);
  expect(facts.archiveEntries).toEqual([...EXPECTED_ARCHIVE_ENTRIES]);
  expect(facts.rootSha256).toBe(APPLE_ROOT_G3_SHA256);
});

test.skipIf(!onDarwin)("a copy with one byte appended fails, and only the hash catches it", () => {
  const appended = copyOfSigned("appended.shortcut");
  appendFileSync(appended, new Uint8Array([0]));
  const result = verifyShortcutFile(appended, PINNED);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason).toMatch(/sha256/);
  expect(verifyShortcut({ ...gatherShortcutFacts(appended), sha256: PINNED }, PINNED)).toEqual({ ok: true });
});

test.skipIf(!onDarwin)("a copy with one padding byte flipped fails, and only the hash catches it", () => {
  const flipped = copyOfSigned("flipped.shortcut");
  const bytes = new Uint8Array(readFileSync(flipped));
  bytes[PADDING_OFFSET] = (bytes[PADDING_OFFSET] ?? 0) ^ 0x01;
  writeFileSync(flipped, bytes);
  const result = verifyShortcutFile(flipped, PINNED);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason).toMatch(/sha256/);
  expect(verifyShortcut({ ...gatherShortcutFacts(flipped), sha256: PINNED }, PINNED)).toEqual({ ok: true });
});

test.skipIf(!onDarwin)("a file that is not a signed shortcut is a refusal, not an exception", () => {
  const garbage = join(work, "garbage.shortcut");
  writeFileSync(garbage, "not a shortcut");
  const result = verifyShortcutFile(garbage, PINNED);
  expect(result.ok).toBe(false);
});

test.skipIf(!onDarwin)("the expiry record matches the signing certificate", () => {
  const der = leafCertificate(writeHeaderFile());
  expect(notAfter(der).toISOString()).toBe(new Date(record().not_after).toISOString());
  expect(signatureRecord(der)).toEqual(record());
  expect(record().leaf_subject).toBe(new X509Certificate(der).subject);
});

test("the signing summary prints the new sha256 and the allowlist line to update", () => {
  const signed = { not_after: "2027-11-16T20:04:16Z", leaf_subject: "CN=test" };
  const lines = signingSummary("/tmp/thumper-focus.shortcut", signed, OTHER_SHA);
  expect(lines).toContain(`sign-focus-shortcut: the new sha256 is ${OTHER_SHA}`);
  expect(lines).toContain(`sign-focus-shortcut: update the line in tests/leak-binary-allow to "${SHORTCUT_REPO_PATH} ${OTHER_SHA}"`);
  expect(lines).toContain(`sign-focus-shortcut: set SIGNED_SHORTCUT_EXPIRES to "2027-11-16T20:04:16Z" and SIGNED_SHORTCUT_EXPIRES_MS to 1826395456000 in crates/thumper/src/doctor.rs`);
});

test("the CLI's expiry constants match the expiry record", () => {
  const source = readFileSync(join(cratesDirectory, "thumper/src/doctor.rs"), "utf8");
  const text = source.match(/pub const SIGNED_SHORTCUT_EXPIRES: &str = "([^"]+)";/)?.[1];
  const millis = source.match(/pub const SIGNED_SHORTCUT_EXPIRES_MS: i64 = ([0-9_]+);/)?.[1];
  expect(text).toBe(record().not_after);
  expect(Number((millis ?? "").replaceAll("_", ""))).toBe(Date.parse(record().not_after));
});

test("the shortcut name matches the daemon's", () => {
  const source = readFileSync(join(import.meta.dir, "../daemon/src/system_focus.rs"), "utf8");
  const match = source.match(/pub const SHORTCUT_NAME: &str = "([^"]+)";/);
  expect(match?.[1]).toBe(SHORTCUT_NAME);
});
