import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leafCertificate, SHORTCUT_NAME, signatureRecord, signingHeader } from "./focus-shortcut";

const resources = join(import.meta.dir, "../app/resources");
const sourcePath = join(resources, `${SHORTCUT_NAME}.plist`);
const signedPath = join(resources, `${SHORTCUT_NAME}.shortcut`);
const recordPath = join(resources, `${SHORTCUT_NAME}.signature.json`);

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(`${command.join(" ")} failed with exit ${result.exitCode}`);
}

if (process.platform !== "darwin") {
  console.error("sign-focus-shortcut: macOS only");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "thumper-sign-"));
try {
  const unsigned = join(work, `${SHORTCUT_NAME}.shortcut`);
  run(["plutil", "-convert", "binary1", "-o", unsigned, sourcePath]);
  run(["shortcuts", "sign", "--mode", "anyone", "--input", unsigned, "--output", signedPath]);
  const headerPath = join(work, "header.plist");
  writeFileSync(headerPath, signingHeader(new Uint8Array(readFileSync(signedPath))));
  const record = signatureRecord(leafCertificate(headerPath));
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`sign-focus-shortcut: signed ${signedPath}`);
  console.log(`sign-focus-shortcut: the signature expires ${record.not_after}`);
  console.log(`sign-focus-shortcut: set SIGNED_SHORTCUT_EXPIRES to "${record.not_after}" and SIGNED_SHORTCUT_EXPIRES_MS to ${Date.parse(record.not_after)} in crates/thumper/src/doctor.rs`);
  console.log("sign-focus-shortcut: bun test fails until the two constants match");
} catch (error) {
  console.error(`sign-focus-shortcut: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
