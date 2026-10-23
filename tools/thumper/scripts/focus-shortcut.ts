import { X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SHORTCUT_NAME = "thumper-focus";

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

export function signedActions(signedPath: string, workDir: string): string[] {
  const headerPath = join(workDir, "header.plist");
  writeFileSync(headerPath, signingHeader(new Uint8Array(readFileSync(signedPath))));
  const publicKeyPath = join(workDir, "leaf-public.pem");
  const leaf = new X509Certificate(leafCertificate(headerPath));
  writeFileSync(publicKeyPath, leaf.publicKey.export({ type: "spki", format: "pem" }));
  const archivePath = join(workDir, "body.aar");
  const bodyDir = join(workDir, "body");
  mkdirSync(bodyDir, { recursive: true });
  runTool(["aea", "decrypt", "-i", signedPath, "-o", archivePath, "-sign-pub", publicKeyPath]);
  runTool(["aa", "extract", "-i", archivePath, "-d", bodyDir]);
  const workflow = JSON.parse(runTool(["plutil", "-convert", "json", "-o", "-", join(bodyDir, "Shortcut.wflow")]));
  return collectActionIdentifiers(workflow);
}

function collectActionIdentifiers(workflow: unknown): string[] {
  const actions = (workflow as { WFWorkflowActions?: Array<{ WFWorkflowActionIdentifier?: string }> }).WFWorkflowActions ?? [];
  return actions.flatMap((action) => (typeof action.WFWorkflowActionIdentifier === "string" ? [action.WFWorkflowActionIdentifier] : []));
}
