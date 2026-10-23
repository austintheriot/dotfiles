import { createHash, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SHORTCUT_NAME = "thumper-focus";
export const SHORTCUT_REPO_PATH = `tools/thumper/app/resources/${SHORTCUT_NAME}.shortcut`;
export const BINARY_ALLOWLIST_PATH = "tests/leak-binary-allow";
export const EXPECTED_ACTIONS: ReadonlyArray<string> = ["is.workflow.actions.dnd.getfocus"];
export const APPLE_ROOT_G3_SHA256 = "63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179";

export type ArchiveEntry = { type: string; path: string };
export const EXPECTED_ARCHIVE_ENTRIES: ReadonlyArray<ArchiveEntry> = [
  { type: "D", path: "" },
  { type: "F", path: "Shortcut.wflow" },
];

export const WORKFLOW_VERSION_KEYS: ReadonlyArray<string> = ["WFWorkflowClientVersion", "WFWorkflowMinimumClientVersion", "WFWorkflowMinimumClientVersionString"];

// What `shortcuts sign` produced from thumper-focus.plist, minus the version keys. Signing adds
// WFQuickActionSurfaces and WFWorkflowHasShortcutInputVariables, so the source plist is a subset of this.
export const EXPECTED_WORKFLOW: Readonly<Record<string, unknown>> = {
  WFWorkflowActions: EXPECTED_ACTIONS.map((identifier) => ({ WFWorkflowActionIdentifier: identifier, WFWorkflowActionParameters: {} })),
  WFWorkflowIcon: { WFWorkflowIconStartColor: 463140863, WFWorkflowIconGlyphNumber: 59511 },
  WFWorkflowHasOutputFallback: false,
  WFWorkflowOutputContentItemClasses: [],
  WFWorkflowInputContentItemClasses: [],
  WFWorkflowImportQuestions: [],
  WFWorkflowTypes: [],
  WFQuickActionSurfaces: [],
  WFWorkflowHasShortcutInputVariables: false,
};

export type ShortcutFacts = { sha256: string; rootSha256: string; chainLinked: boolean; archiveEntries: ReadonlyArray<ArchiveEntry>; workflow: unknown };
export type Verdict = { ok: true } | { ok: false; reason: string };
export type PinnedSha256 = { ok: true; sha256: string } | { ok: false; reason: string };

const MAGIC = "AEA1";
const SIZE_OFFSET = 8;
const HEADER_OFFSET = 12;

export type SignatureRecord = { not_after: string; leaf_subject: string };

export function signingHeader(bytes: Uint8Array): Uint8Array {
  if (bytes.length < HEADER_OFFSET) throw new Error(`signed shortcut is too short: ${bytes.length} bytes, need at least ${HEADER_OFFSET}`);
  const magic = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (magic !== MAGIC) throw new Error(`signed shortcut does not start with ${MAGIC}, found ${JSON.stringify(magic)}`);
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(SIZE_OFFSET, true);
  if (HEADER_OFFSET + size > bytes.length) {
    throw new Error(`signed shortcut header size ${size} runs past the end of the file (${bytes.length - HEADER_OFFSET} bytes after the prefix)`);
  }
  return bytes.slice(HEADER_OFFSET, HEADER_OFFSET + size);
}

function runTool(command: string[]): string {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (!result.success) {
    throw new Error(`${command.join(" ")} failed with exit ${result.exitCode}: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString();
}

export function leafCertificate(headerPlistPath: string): Uint8Array {
  const encoded = runTool(["plutil", "-extract", "SigningCertificateChain.0", "raw", "-o", "-", headerPlistPath]).trim();
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

export function notAfter(der: Uint8Array): Date {
  return new Date(new X509Certificate(der).validTo);
}

export function signatureRecord(der: Uint8Array): SignatureRecord {
  return { not_after: notAfter(der).toISOString().replace(".000Z", "Z"), leaf_subject: new X509Certificate(der).subject };
}

const ALLOWLIST_SKIPPED = /^\s*(#.*)?$/;
const ALLOWLIST_ENTRY = /^(\S(?:.*\S)?) ([0-9a-f]{64})$/;

// Mirrors allowlist_permits in tests/leak-check.sh: one unparseable line voids the whole list.
export function parseBinaryAllowlist(text: string, path: string): PinnedSha256 {
  const lines = text.split("\n");
  const malformed = lines.findIndex((line) => !ALLOWLIST_SKIPPED.test(line) && !ALLOWLIST_ENTRY.test(line));
  if (malformed !== -1) {
    return { ok: false, reason: `${BINARY_ALLOWLIST_PATH} line ${malformed + 1} is not "<path> <sha256>": ${JSON.stringify(lines[malformed])}` };
  }
  const hashes = lines.flatMap((line) => {
    const match = ALLOWLIST_SKIPPED.test(line) ? null : ALLOWLIST_ENTRY.exec(line);
    return match !== null && match[1] === path && match[2] !== undefined ? [match[2]] : [];
  });
  const [only] = hashes;
  if (only === undefined) return { ok: false, reason: `${BINARY_ALLOWLIST_PATH} has no entry for ${path}` };
  if (hashes.length > 1) return { ok: false, reason: `${BINARY_ALLOWLIST_PATH} has ${hashes.length} entries for ${path}, expected one` };
  return { ok: true, sha256: only };
}

export function readPinnedSha256(repoRoot: string): PinnedSha256 {
  const listPath = join(repoRoot, BINARY_ALLOWLIST_PATH);
  try {
    return parseBinaryAllowlist(readFileSync(listPath, "utf8"), SHORTCUT_REPO_PATH);
  } catch (error) {
    return { ok: false, reason: `cannot read ${listPath}: ${errorMessage(error)}` };
  }
}

function isDict(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hashVerdict(sha256: string, pinnedSha256: string): Verdict {
  return sha256 === pinnedSha256 ? { ok: true } : { ok: false, reason: `sha256 is ${sha256}, expected ${pinnedSha256} from ${BINARY_ALLOWLIST_PATH}` };
}

function workflowVerdict(workflow: unknown): Verdict {
  if (!isDict(workflow)) return { ok: false, reason: "the workflow is not a dict" };
  const expectedActions = EXPECTED_WORKFLOW.WFWorkflowActions;
  if (!Bun.deepEquals(workflow.WFWorkflowActions, expectedActions, true)) {
    return { ok: false, reason: `workflow actions are ${JSON.stringify(workflow.WFWorkflowActions)}, expected ${JSON.stringify(expectedActions)}` };
  }
  const keys = (record: Record<string, unknown>): string[] => Object.keys(record).filter((key) => !WORKFLOW_VERSION_KEYS.includes(key));
  const extra = keys(workflow).find((key) => !Object.hasOwn(EXPECTED_WORKFLOW, key));
  if (extra !== undefined) return { ok: false, reason: `unexpected workflow key ${extra}` };
  const missing = keys(EXPECTED_WORKFLOW).find((key) => !Object.hasOwn(workflow, key));
  if (missing !== undefined) return { ok: false, reason: `missing workflow key ${missing}` };
  const changed = keys(EXPECTED_WORKFLOW).find((key) => !Bun.deepEquals(workflow[key], EXPECTED_WORKFLOW[key], true));
  if (changed !== undefined) {
    return { ok: false, reason: `workflow key ${changed} is ${JSON.stringify(workflow[changed])}, expected ${JSON.stringify(EXPECTED_WORKFLOW[changed])}` };
  }
  return { ok: true };
}

export function verifyShortcut(facts: ShortcutFacts, pinnedSha256: string): Verdict {
  const hash = hashVerdict(facts.sha256, pinnedSha256);
  if (!hash.ok) return hash;
  if (facts.rootSha256 !== APPLE_ROOT_G3_SHA256) {
    return { ok: false, reason: `the certificate chain root is ${facts.rootSha256}, expected Apple Root CA - G3 ${APPLE_ROOT_G3_SHA256}` };
  }
  if (!facts.chainLinked) return { ok: false, reason: "the certificate chain does not link the leaf to the root" };
  if (!Bun.deepEquals(facts.archiveEntries, EXPECTED_ARCHIVE_ENTRIES, true)) {
    return { ok: false, reason: `the archive entries are ${JSON.stringify(facts.archiveEntries)}, expected ${JSON.stringify(EXPECTED_ARCHIVE_ENTRIES)}` };
  }
  return workflowVerdict(facts.workflow);
}

export function signingSummary(signedPath: string, record: SignatureRecord, sha256: string): string[] {
  return [
    `sign-focus-shortcut: signed ${signedPath}`,
    `sign-focus-shortcut: the signature expires ${record.not_after}`,
    `sign-focus-shortcut: set SIGNED_SHORTCUT_EXPIRES to "${record.not_after}" and SIGNED_SHORTCUT_EXPIRES_MS to ${Date.parse(record.not_after)} in crates/thumper/src/doctor.rs`,
    "sign-focus-shortcut: bun test fails until the two constants match",
    `sign-focus-shortcut: the new sha256 is ${sha256}`,
    `sign-focus-shortcut: update the line in ${BINARY_ALLOWLIST_PATH} to "${SHORTCUT_REPO_PATH} ${sha256}"`,
    "sign-focus-shortcut: the leak check and install refuse the new file until that line matches",
  ];
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function certificateChain(headerPlistPath: string): X509Certificate[] {
  const count = Number(runTool(["plutil", "-extract", "SigningCertificateChain", "raw", "-o", "-", headerPlistPath]).trim());
  if (!Number.isInteger(count) || count < 1) throw new Error(`the signing header has no certificate chain (count ${count})`);
  return Array.from({ length: count }, (_, index) => {
    const encoded = runTool(["plutil", "-extract", `SigningCertificateChain.${index}`, "raw", "-o", "-", headerPlistPath]).trim();
    return new X509Certificate(Buffer.from(encoded, "base64"));
  });
}

function chainLinks(chain: ReadonlyArray<X509Certificate>): boolean {
  return chain.every((certificate, index) => {
    const issuer = chain[index + 1] ?? certificate;
    return certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey);
  });
}

function parseArchiveListing(listing: string): ArchiveEntry[] {
  const parsed: unknown = JSON.parse(listing);
  if (!Array.isArray(parsed)) throw new Error("aa list did not return a JSON array");
  return parsed.map((entry: unknown) => {
    if (!isDict(entry) || typeof entry.TYP !== "string" || typeof entry.PAT !== "string") {
      throw new Error(`aa list returned an entry without TYP and PAT: ${JSON.stringify(entry)}`);
    }
    return { type: entry.TYP, path: entry.PAT };
  });
}

// Every tool reads the private copy in the work directory, never the original path, so the hash
// describes the same bytes that aea, aa and plutil judged.
export function gatherShortcutFacts(signedPath: string): ShortcutFacts {
  const bytes = new Uint8Array(readFileSync(signedPath));
  const work = mkdtempSync(join(tmpdir(), "thumper-verify-"));
  try {
    const copyPath = join(work, "signed.shortcut");
    writeFileSync(copyPath, bytes);
    const headerPath = join(work, "header.plist");
    writeFileSync(headerPath, signingHeader(bytes));
    const chain = certificateChain(headerPath);
    const [leaf] = chain;
    const root = chain[chain.length - 1];
    if (leaf === undefined || root === undefined) throw new Error("the signing header has no certificate chain");
    const leafKeyPath = join(work, "leaf-public.pem");
    writeFileSync(leafKeyPath, leaf.publicKey.export({ type: "spki", format: "pem" }));
    const archivePath = join(work, "body.aar");
    runTool(["aea", "decrypt", "-i", copyPath, "-o", archivePath, "-sign-pub", leafKeyPath]);
    const archiveEntries = parseArchiveListing(runTool(["aa", "list", "-i", archivePath, "-list-format", "json"]));
    const bodyDir = join(work, "body");
    mkdirSync(bodyDir);
    runTool(["aa", "extract", "-i", archivePath, "-d", bodyDir, "-include-path", "Shortcut.wflow"]);
    const workflow: unknown = JSON.parse(runTool(["plutil", "-convert", "json", "-o", "-", join(bodyDir, "Shortcut.wflow")]));
    return { sha256: sha256Hex(bytes), rootSha256: sha256Hex(root.raw).toUpperCase(), chainLinked: chainLinks(chain), archiveEntries, workflow };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// The hash is checked before any tool parses the file, so a file that is not the pinned one never
// reaches aea, aa or plutil.
export function verifyShortcutFile(signedPath: string, pinnedSha256: string): Verdict {
  try {
    const hash = hashVerdict(sha256Hex(new Uint8Array(readFileSync(signedPath))), pinnedSha256);
    if (!hash.ok) return hash;
    return verifyShortcut(gatherShortcutFacts(signedPath), pinnedSha256);
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

export function verifyShortcutAgainstRepo(signedPath: string, repoRoot: string): Verdict {
  const pinned = readPinnedSha256(repoRoot);
  return pinned.ok ? verifyShortcutFile(signedPath, pinned.sha256) : pinned;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
