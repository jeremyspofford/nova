// The restic release Nova uses: where `npm run restic:install` puts it, how it
// was checked, and how the hub finds it.

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export const RESTIC_VERSION = "0.20.0";

/**
 * The oldest restic Nova accepts. 0.20.0 is the first that refuses a snapshot
 * whose link and folder share a name (restic #22180: it would write outside
 * the restore's folder). The adapter checks that itself too.
 */
export const RESTIC_MINIMUM = "0.20.0";

/** sha256 of restic_<version>_<platform>.bz2, from the release's SHA256SUMS (signed by restic's key, CF8F18F2844575973F79D4E191A6868BD3F7A907). */
export const RESTIC_SHA256: Readonly<Record<string, string>> = {
  linux_amd64: "0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7",
  linux_arm64: "1188daded239bccb5952a01d2ad33e77a0d3dc34f9d9fc1e7fdda618d44938ef",
};

/** Where `npm run restic:install` puts it. */
export const installedRestic = (): string => join(homedir(), ".local/share/nova-restic", RESTIC_VERSION, "restic");

const INSTALL = "run `npm run restic:install`, then start the hub again";

const runnable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** A version as numbers, to compare; undefined when it is not one. */
function parts(version: string): number[] | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return m ? m.slice(1).map(Number) : undefined;
}

function older(a: number[], b: number[]): boolean {
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i]! < b[i]!;
}

/** The restic to use: the one the config names, else the one Nova installed, else one on the PATH. Or why there is none, in plain words. */
/**
 * The restic to run. `unverified`, in plain words, when it is not the copy
 * `npm run restic:install` downloaded and checked against its release's
 * checksum (one named by backup.restic, or found on the PATH): only its
 * version is checked.
 */
export function findRestic(configured?: string): { path: string; unverified?: string } | { problem: string } {
  let path = configured;
  if (path !== undefined) {
    if (!runnable(path)) return { problem: `restic, the backup program, is not where backup.restic says: remove that setting and ${INSTALL}` };
  } else {
    const onPath = (process.env["PATH"] ?? "").split(delimiter).filter(isAbsolute).map((d) => join(d, "restic"));
    path = (existsSync(installedRestic()) ? [installedRestic()] : onPath).find(runnable);
    if (path === undefined) return { problem: `restic, the backup program, is not installed: ${INSTALL}` };
  }
  const r = spawnSync(path, ["version", "--json"], { env: {}, cwd: "/", encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
  let version: string | undefined;
  try {
    version = (JSON.parse(r.stdout) as { version: string }).version;
  } catch {
    version = /^restic (\d+\.\d+\.\d+)/.exec(r.stdout ?? "")?.[1]; // old ones answer in words
  }
  const have = parts(version ?? "");
  if (!have) return { problem: `restic, the backup program, does not run: ${INSTALL}` };
  if (older(have, parts(RESTIC_MINIMUM)!)) return { problem: `restic, the backup program, is too old (${have.join(".")}; Nova needs ${RESTIC_MINIMUM} or newer): ${INSTALL}` };
  if (path === installedRestic()) return { path };
  return { path, unverified: `the restic in use ${configured !== undefined ? "is the one backup.restic names" : "was found on the PATH"}, not the one npm run restic:install checks against its release, so only its version (${have.join(".")}) was checked` };
}
