// Installs restic, the backup program, for this user (no root):
//   npm run restic:install
// Downloads the pinned official release, checks its sha256 against the one in
// src/release.ts, and puts it in ~/.local/share/nova-restic/<version>/.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { findRestic, installedRestic, RESTIC_SHA256, RESTIC_VERSION } from "./src/release.ts";

function fail(why: string): never {
  console.error(why);
  process.exit(1);
}

const target = installedRestic();
if (existsSync(target)) {
  const found = findRestic(target);
  if ("problem" in found) fail(`${target} is there but does not work. Remove it and run this again.`);
  console.log(`restic ${RESTIC_VERSION} is already installed: ${target}`);
  process.exit(0);
}

const platform = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
const want = RESTIC_SHA256[platform];
if (!want) fail(`Nova has no checked restic for ${platform}. Install restic ${RESTIC_VERSION} yourself and name it in the hub config as backup.restic.`);

const url = `https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_${platform}.bz2`;
let packed: Buffer | undefined;
for (let attempt = 1; !packed; attempt++) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    packed = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    if (attempt === 3) fail(`restic could not be downloaded (${e instanceof Error ? e.message : "error"}): ${url}`);
  }
}
const got = createHash("sha256").update(packed).digest("hex");
if (got !== want) fail(`The download does not match its checksum, so it was not installed.\n  expected ${want}\n  got      ${got}`);

const unpacked = spawnSync("bzip2", ["-dc"], { input: packed, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"] });
if (unpacked.status !== 0) fail("restic could not be unpacked: is bzip2 installed?");
mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
const tmp = `${target}.${process.pid}.tmp`;
writeFileSync(tmp, unpacked.stdout, { flag: "wx", mode: 0o755 });
chmodSync(tmp, 0o755);
renameSync(tmp, target);
const found = findRestic(target);
if ("problem" in found) fail(found.problem);
console.log(`restic ${RESTIC_VERSION} installed: ${target}`);
