// DEVELOPMENT ONLY: the demo background worker the agents demo registers
// (agents-demo.dev.ts), kept in its own module so the agent-worker contract
// suite (tests/contract/agent-worker/) runs against it too.
//
// "count-files" walks input.dir, one file per step, waiting input.stepMs
// between files. After each file it checkpoints { done, bytes } and reports 1
// cent of spend; a resume continues from the last file counted. The wait is
// the only thing in flight and it ends at once on abort, costing nothing, so
// an aborted call has no spend left to report.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { JsonValue } from "@nova/contracts/errors/errors";
import type { AgentWorker, WorkStep } from "@nova/contracts/ports/agent-worker.port";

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
    if (signal.aborted) return rej(new Error("aborted"));
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      rej(new Error("aborted"));
    }, { once: true });
  });

export const countFilesWorker: AgentWorker = {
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
    // No absolute path: the summary is read back over the hub API.
    yield { type: "result", summary: `${files.length} files, ${bytes} bytes`, output: { files: files.length, bytes } };
  },
};

