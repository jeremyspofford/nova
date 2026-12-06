// DEVELOPMENT ONLY: runs the hub (dev sign-in on) with a demo background
// worker registered, to see the agent runtime work end to end without any
// LLM. Not part of the product; production workers arrive as adapters.
//
//   npm run hub:agents-demo -- --spawn 3     start the hub and spawn 3 demo runs
//   npm run hub:agents-demo                  start the hub; runs on disk resume
//
// The demo worker ("count-files") walks a directory (default docs/spec), one
// file per step, waiting --step-ms between files. After each file it
// checkpoints { files done, bytes so far } and reports 1 cent of spend, so the
// Activity list shows progress and spend, and a hub restart resumes from the
// last file counted instead of from the start.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { JsonValue } from "@nova/contracts/errors/errors";
import type { AgentWorker, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import { buildHub } from "./build.ts";
import { loadHubConfig } from "./config.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: join(import.meta.dirname, "hub.dev.json") },
    spawn: { type: "string", default: "0" },
    dir: { type: "string", default: resolve(import.meta.dirname, "../../../docs/spec") },
    "step-ms": { type: "string", default: "1500" },
  },
});

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      rej(new Error("aborted"));
    }, { once: true });
  });

const countFiles: AgentWorker = {
  id: "count-files",
  health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
  async *run(ctx): AsyncGenerator<WorkStep> {
    const input = ctx.input as { dir: string; stepMs: number };
    const files = listFiles(input.dir);
    const cp = (ctx.checkpoint ?? { done: 0, bytes: 0 }) as { done: number; bytes: number };
    let { done, bytes } = cp;
    if (done > 0) yield { type: "progress", note: `resuming from checkpoint: ${done} of ${files.length} files counted` };
    while (done < files.length) {
      await sleep(input.stepMs, ctx.signal);
      bytes += readFileSync(files[done]!).length;
      done++;
      yield {
        type: "checkpoint",
        state: { done, bytes } as JsonValue,
        note: `counted ${done} of ${files.length} files (${relative(input.dir, files[done - 1]!)})`,
        spentCents: 1,
      };
    }
    yield { type: "result", summary: `${files.length} files, ${bytes} bytes under ${input.dir}`, output: { files: files.length, bytes } };
  },
};

const config = loadHubConfig(values.config);
const hub = await buildHub(config, { devAuth: true, version: "dev-agents-demo", log, workers: [countFiles] });
await hub.listen();
log(`agents demo: hub listening on ${hub.url()} (DEV sign-in; data: ${config.dataDir})`);

// The handoff carries ids and the outcome only; the words (summary, question) are read from the run.
hub.agents.onHandoff({ kind: "session", ref: "dev-demo" }, ["personal"], async (h) => {
  const v = await hub.agents.get(h.runId);
  const said = v.ok ? v.value.doing : "(run not found)";
  log(`agents demo: handoff to session dev-demo: ${h.runId} ${h.kind}${h.kind === "finished" ? ` ${h.status}` : ""}: ${said}`);
});

const n = Number(values.spawn);
for (let i = 1; i <= n; i++) {
  const r = await hub.agents.spawn({
    kind: "worker",
    worker: "count-files",
    goal: `demo ${i}: count the files under ${relative(process.cwd(), values.dir) || "."}`,
    input: { dir: values.dir, stepMs: Number(values["step-ms"]) },
    spawnedBy: { kind: "session", ref: "dev-demo" },
    authority: { approvalTier: 1, namespaces: ["personal"] },
    budget: { limitCents: 50 },
  });
  log(r.ok ? `agents demo: spawned ${r.value.id} (${r.value.status})` : `agents demo: spawn failed: ${r.error.message}`);
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log(`agents demo: ${signal}, shutting down (runs stay on disk and resume next start)`);
    hub.close().then(() => process.exit(0), () => process.exit(1));
  });
}
