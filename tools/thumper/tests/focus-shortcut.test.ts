import { afterEach, beforeEach, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leafCertificate, notAfter, SHORTCUT_NAME, signatureRecord, signedActions, signingHeader } from "../scripts/focus-shortcut";

const resources = join(import.meta.dir, "../app/resources");
const SIGNED = join(resources, "thumper-focus.shortcut");
const RECORD = join(resources, "thumper-focus.signature.json");
const cratesDirectory = join(import.meta.dir, "../../../crates");
const onDarwin = process.platform === "darwin";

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

test.skipIf(!onDarwin)("the signed shortcut holds exactly the Get Current Focus action", () => {
  expect(signedActions(SIGNED, work)).toEqual(["is.workflow.actions.dnd.getfocus"]);
});

test.skipIf(!onDarwin)("the unsigned source holds the same single action", () => {
  const source = readFileSync(join(resources, "thumper-focus.plist"), "utf8");
  expect([...source.matchAll(/<key>WFWorkflowActionIdentifier<\/key><string>([^<]+)<\/string>/g)].map((match) => match[1])).toEqual([
    "is.workflow.actions.dnd.getfocus",
  ]);
});

test.skipIf(!onDarwin)("the expiry record matches the signing certificate", () => {
  const der = leafCertificate(writeHeaderFile());
  expect(notAfter(der).toISOString()).toBe(new Date(record().not_after).toISOString());
  expect(signatureRecord(der)).toEqual(record());
  expect(record().leaf_subject).toBe(new X509Certificate(der).subject);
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
