// Service records as plain JSON files: <dataDir>/services/<serviceId>.json.
// The files are the truth; the Service Manager's in-memory registry is
// rebuilt from them on every start. Writes are atomic (temp file + rename),
// so a crash mid-write leaves the previous version of the file intact.

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServiceRecord } from "@nova/contracts/schemas/service-record";
import { validateServiceRecord } from "@nova/shared/service-record-validator";

export interface LoadedRecords {
  records: ServiceRecord[];
  /** Files that could not be read as a valid record: service id -> reason. Never overwritten. */
  unreadable: Map<string, string>;
}

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export class RecordStore {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "services");
    mkdirSync(this.dir, { recursive: true });
  }

  pathOf(serviceId: string): string {
    if (!ID.test(serviceId)) throw new Error(`not a service id: ${JSON.stringify(serviceId)}`);
    return join(this.dir, `${serviceId}.json`);
  }

  load(): LoadedRecords {
    const records: ServiceRecord[] = [];
    const unreadable = new Map<string, string>();
    for (const name of readdirSync(this.dir).sort()) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
      } catch (e) {
        unreadable.set(id, `not valid JSON (${e instanceof Error ? e.message.slice(0, 200) : "parse error"})`);
        continue;
      }
      const v = validateServiceRecord(parsed);
      if (!v.ok) {
        unreadable.set(id, `${v.error.message}: ${v.error.issues.slice(0, 3).map((i) => `${i.path || "/"} ${i.message}`).join("; ")}`);
        continue;
      }
      if (v.value.serviceId !== id) {
        unreadable.set(id, `file name does not match serviceId "${v.value.serviceId}"`);
        continue;
      }
      records.push(v.value);
    }
    return { records, unreadable };
  }

  save(record: ServiceRecord): void {
    const target = this.pathOf(record.serviceId);
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flush: true });
    renameSync(tmp, target);
  }

  delete(serviceId: string): void {
    rmSync(this.pathOf(serviceId), { force: true });
  }
}
