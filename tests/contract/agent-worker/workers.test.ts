// Every worker implementation in the repo keeps the agent-worker port's
// contract: the dev demo worker and the test fakes the runtime tests rely on
// (a fake that broke the contract would make those tests prove nothing).

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countFilesWorker } from "@nova/core/hub/composition-root/count-files-worker.dev";
import { counter, fakeSeatWorker, Pacer, paidCalls } from "../../agents/support.ts";
import { agentWorkerContract } from "./suite.ts";

agentWorkerContract("count-files (dev demo, core/hub/composition-root/count-files-worker.dev.ts)", () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-count-files-"));
  writeFileSync(join(dir, "a.txt"), "alpha");
  writeFileSync(join(dir, "b.txt"), "bravo!");
  return { worker: countFilesWorker, finishing: { input: { dir, stepMs: 1 } }, long: { input: { dir, stepMs: 60_000 } } };
});

agentWorkerContract("counter (test fake, tests/agents/support.ts)", () => {
  const pacer = new Pacer();
  return { worker: counter("count", pacer).worker, finishing: { input: { total: 3 } }, long: { input: { total: 1000 } }, advance: () => pacer.release(1) };
});

agentWorkerContract("paidCalls (test fake, tests/agents/support.ts)", () => {
  const p = paidCalls("llm");
  return { worker: p.worker, finishing: { input: { calls: 2 } }, long: {}, advance: () => void p.finishCall() };
});

agentWorkerContract("fakeSeatWorker (test fake for an LLM seat, tests/agents/support.ts)", () => ({
  worker: fakeSeatWorker(),
  finishing: { input: { calls: 3 } },
  long: { input: { calls: 3, callMs: 60_000 } },
  usageLimit: { input: { usageLimit: true } },
}));
