// Phase 1 item 3 (part B), end to end: a real hub (as its composition root
// wires it), a real novad (built from source here) paired as the machine
// "beelink", and a fake Claude Code CLI (tests/fixtures/fake-cli/fake-claude.mjs)
// that acts like `claude -p --output-format stream-json` without any model or
// login.
//
//   before novad: the subscription seats are not connected, and the picker says why
//   -> novad runs with the owner's seat list -> the seats are connected
//   -> a chat message on the subscription seat streams the CLI's reply, stored
//   -> the CLI reports its usage limit -> the session moves to the other seat,
//      which answers the same message; the limited seat reads usage-limited
//   -> novad stops -> the seats read offline again
//
// and, across all of it, the owner's text never appears in the hub's log,
// novad's output, or the CLI's command line, and the CLI runs only in the
// project folder the seat list allows.

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeviceRecord } from "@nova/contracts/schemas/device";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { waitFor } from "../contract/wait.ts";

const repo = join(import.meta.dirname, "../..");
const FAKE = join(repo, "tests/fixtures/fake-cli/fake-claude.mjs");
const RESETS_AT = Math.floor(Date.now() / 1000) + 2 * 3600;
const SECRET = "leak-check-5d1e";

function findGo(): string {
  for (const c of [process.env["GO"], "go", join(homedir(), ".local/go/bin/go"), "/usr/local/go/bin/go"]) {
    if (c && spawnSync(c, ["version"]).status === 0) return c;
  }
  throw new Error("the Go toolchain is needed to build novad for this test (set GO=/path/to/go)");
}

let work: string;
let novadBin: string;
let hub: Hub;
const hubLog: string[] = [];
const procs: ChildProcessWithoutNullStreams[] = [];
let novadErr = "";
let novadOut = "";

const api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(new URL(path, hub.url()), {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${hub.devToken}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: res.status, text: await res.text() };
};
const json = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const r = await api(path, init);
  return { status: r.status, body: JSON.parse(r.text) as Record<string, unknown> };
};

function sse(text: string): [string, Record<string, unknown>][] {
  return text
    .split("\n\n")
    .filter((f) => f.trim() !== "")
    .map((f) => [/^event: (.*)$/m.exec(f)?.[1] ?? "", JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "{}") as Record<string, unknown>]);
}

interface SeatRow {
  id: string;
  connected: boolean;
  availability: { state: string; until?: string; reason?: string };
}
const seatRows = async () => ((await json("/api/seats")).body["seats"] as SeatRow[]);

async function pair(stateDir: string, name: string): Promise<string> {
  const started = (await json("/api/pairings", { method: "POST" })).body as { pairing: { pairingId: string }; code: string; command: string };
  const [, ...args] = started.command.split(" ");
  const child = spawn(novadBin, [...args, "--name", name, "--state-dir", stateDir, "--poll", "100ms"], { stdio: ["pipe", "pipe", "pipe"] });
  procs.push(child);
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stdin.write(`${started.code}\n`);
  const FP = /fingerprint reads:\s+([0-9a-f]{4}(?:-[0-9a-f]{4}){7})/;
  await waitFor("novad pair printing its fingerprint", () => FP.test(out), 10_000, 50);
  const confirmed = await json(`/api/pairings/${started.pairing.pairingId}/confirm`, { method: "POST", body: { fingerprint: FP.exec(out)![1] } });
  expect(confirmed.status).toBe(200);
  await new Promise<void>((r) => child.on("exit", () => r()));
  return (confirmed.body as unknown as DeviceRecord).deviceId;
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "nova-seat-e2e-"));
  novadBin = join(work, "novad");
  const build = spawnSync(findGo(), ["build", "-o", novadBin, "./cmd/novad"], { cwd: join(repo, "apps/novad"), encoding: "utf8" });
  if (build.status !== 0) throw new Error(`go build failed:\n${build.stderr}`);
  const seat = (id: string, label: string) => ({
    id, label, kind: "subscription", agent: "claude-code", machine: "beelink", account: "owner-claude",
    models: ["claude-sonnet"], capabilities: ["chat", "code"], costClass: "front", location: "cloud",
  });
  const config = parseHubConfig(
    {
      listen: { host: "127.0.0.1", port: 0 },
      dataDir: join(work, "hub"),
      devAuthNamespaces: ["system", "personal"],
      devices: { heartbeatMs: 200, offlineAfterMs: 1500, pairingTtlMs: 60_000 },
      seatDriving: { pollWaitMs: 300, staleAfterMs: 1500, firstEventMs: 15_000 },
      seats: { default: "claude-sub", list: [seat("claude-sub", "Claude (subscription)"), seat("claude-b", "Claude (second account)")] },
    },
    work,
  );
  hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: (l) => hubLog.push(l) });
  await hub.listen();
}, 120_000);

afterAll(async () => {
  for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL");
  await hub?.close();
  rmSync(work, { recursive: true, force: true });
});

describe("subscription seat driving: hub + novad + a fake Claude CLI", () => {
  const stateDir = () => join(work, "beelink");
  const projectDir = () => join(work, "projects", "nova");
  const cliLog = () => join(work, "fake-cli.log");
  let sessionId = "";
  let novad: ChildProcessWithoutNullStreams;
  const runNovad = () => {
    novad = spawn(novadBin, ["run", "--state-dir", stateDir(), "--mesh", "loopback-dev", "--listen", "off"], { stdio: ["pipe", "pipe", "pipe"] });
    procs.push(novad);
    novad.stdout.on("data", (d: Buffer) => (novadOut += d.toString()));
    novad.stderr.on("data", (d: Buffer) => (novadErr += d.toString()));
  };

  it("before any machine drives them, the seats are not connected and the picker says why", async () => {
    const rows = await seatRows();
    expect(rows.map((r) => [r.id, r.connected])).toEqual([["claude-sub", false], ["claude-b", false]]);
    const pick = (await json("/api/seats?namespace=personal")).body["pick"] as { seatId: string | null; reason: string };
    expect(pick.seatId).toBeNull();
    expect(pick.reason).toContain("No model seat is connected yet");
    expect(pick.reason).toContain("it is not connected: no paired machine named beelink offers it");
  });

  it("novad on the machine named beelink, with the owner's seat list, connects both seats", async () => {
    await pair(stateDir(), "beelink");
    mkdirSync(projectDir(), { recursive: true });
    mkdirSync(join(work, "projects", "general"), { recursive: true });
    const wrapper = (name: string) => {
      const p = join(work, `claude-${name}`);
      writeFileSync(p, `#!/bin/sh\nFAKE_CLAUDE_NAME=${name} FAKE_CLAUDE_LOG='${cliLog()}' FAKE_CLAUDE_RESETS_AT=${RESETS_AT} exec '${process.execPath}' '${FAKE}' "$@"\n`);
      chmodSync(p, 0o700);
      return p;
    };
    const projects = { nova: projectDir(), general: join(work, "projects", "general") };
    const seats = {
      seats: [
        { id: "claude-sub", agent: "claude-code", command: wrapper("limited"), projects },
        { id: "claude-b", agent: "claude-code", command: wrapper("b"), projects },
      ],
    };
    writeFileSync(join(stateDir(), "seats.json"), JSON.stringify(seats), { mode: 0o600 });
    runNovad();
    await waitFor("both seats connected", async () => (await seatRows()).every((r) => r.connected && r.availability.state === "available"), 15_000, 50);
    const pick = (await json("/api/seats?namespace=personal")).body["pick"] as { seatId: string; reason: string };
    expect(pick.seatId).toBe("claude-sub");
    expect(pick.reason).toContain("Default Seat");
  });

  it("a chat message on the subscription seat streams the CLI's reply, and the reply is stored", async () => {
    const created = await json("/api/sessions", { method: "POST", body: { namespace: "personal", project: "nova" } });
    expect(created.status).toBe(201);
    const session = created.body["session"] as { id: string; seatId: string; machine: string };
    expect(session).toMatchObject({ seatId: "claude-sub", machine: "beelink" });
    sessionId = session.id;

    const r = await api(`/api/sessions/${sessionId}/messages`, { method: "POST", body: { text: `What is on my list today? ${SECRET}` } });
    expect(r.status).toBe(200);
    const events = sse(r.text);
    const types = events.map(([e]) => e);
    expect(types[0]).toBe("owner-message");
    expect(types).toContain("seat");
    expect(types.filter((t) => t === "text").length).toBeGreaterThan(1); // streamed in pieces
    expect(types.at(-1)).toBe("reply");
    const streamed = events.filter(([e]) => e === "text").map(([, d]) => d["text"]).join("");
    const reply = events.at(-1)![1]["message"] as { text: string; seatId: string; usage: { model: string; inputTokens: number } };
    expect(reply.text).toBe(`Fake Claude (limited) heard: What is on my list today? ${SECRET}`);
    expect(streamed).toBe(reply.text);
    expect(reply.seatId).toBe("claude-sub");
    expect(reply.usage.inputTokens).toBeGreaterThan(0);

    const stored = (await json(`/api/sessions/${sessionId}/messages`)).body["messages"] as { role: string; text: string }[];
    expect(stored.map((m) => m.role)).toEqual(["owner", "agent"]);
    expect(stored[1]!.text).toBe(reply.text);

    // The CLI ran in the allowed project folder, with the fixed arguments, the prompt on stdin only.
    const runs = readFileSync(cliLog(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string; args: string[]; cwd: string; promptInArgs: boolean });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cwd).toBe(projectDir());
    // The fixed read-only argv (review 1, B1; review 2): pinned tools, no project or local settings, no hooks, reads
    // refused outside the working directories, no transcript on disk, no MCP, no slash commands.
    expect(runs[0]!.args).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--tools", "Read,Grep,Glob",
      "--disallowedTools", "mcp__*",
      "--setting-sources", "user",
      "--settings", '{"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}',
      "--no-session-persistence",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--disable-slash-commands",
      "--permission-mode", "dontAsk",
    ]);
    expect(runs[0]!.promptInArgs).toBe(false);
  }, 30_000);

  it("a usage limit from the CLI moves the session to the other seat, which answers the same message", async () => {
    const r = await api(`/api/sessions/${sessionId}/messages`, { method: "POST", body: { text: "[[usage-limit]] and then summarise the week" } });
    expect(r.status).toBe(200);
    const events = sse(r.text);
    const moved = events.find(([e]) => e === "seat-changed");
    expect(moved?.[1]).toMatchObject({ from: "claude-sub", to: "claude-b" });
    expect(String(moved?.[1]["reason"])).toContain("hit its usage limit");
    const last = events.at(-1)!;
    expect(last[0]).toBe("reply");
    expect((last[1]["message"] as { text: string; seatId: string })).toMatchObject({ text: "Fake Claude (b) heard: [[usage-limit]] and then summarise the week", seatId: "claude-b" });

    const session = (await json(`/api/sessions/${sessionId}`)).body as { seatId: string; seatReason: string };
    expect(session.seatId).toBe("claude-b");
    const limited = (await seatRows()).find((s) => s.id === "claude-sub")!;
    expect(limited.availability.state).toBe("usage-limited");
    // The CLI's reset time (chat re-marks it from retryAfterMs, so allow a few milliseconds).
    expect(Math.abs(new Date(limited.availability.until!).getTime() - RESETS_AT * 1000)).toBeLessThan(1000);
    expect(hubLog.some((l) => l.includes("claude-sub is usage-limited until"))).toBe(true);
  }, 30_000);

  it("novad killed mid-reply and restarted before its machine reads offline: the reply ends and the seat is free (#32)", async () => {
    const busy = async () => ((await json("/api/seats")).body["seats"] as { id: string; busy: boolean }[]).find((s) => s.id === "claude-b")!.busy;
    const res = await fetch(new URL(`/api/sessions/${sessionId}/messages`, hub.url()), {
      method: "POST",
      headers: { authorization: `Bearer ${hub.devToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "[[slow:60000]] tell me a long story" }),
    });
    let seen = "";
    const reading = (async () => {
      for await (const chunk of res.body!) seen += Buffer.from(chunk).toString();
    })();
    await waitFor("the reply to begin", () => seen.includes("event: text"), 10_000, 20);
    expect(await busy()).toBe(true);
    const polled = new Promise<void>((r) => novad.on("exit", () => r()));
    novad.kill("SIGKILL");
    await polled;
    runNovad();
    await reading;
    const last = sse(seen).at(-1)!;
    expect(last[0]).toBe("error");
    expect((last[1]["error"] as { message: string }).message).toContain("novad on the seat's machine was restarted");
    expect(await busy()).toBe(false);
    const again = sse((await api(`/api/sessions/${sessionId}/messages`, { method: "POST", body: { text: "and now a short one" } })).text);
    expect(again.at(-1)![0]).toBe("reply");
  }, 30_000);

  it("the owner's text never reaches a log line, novad's output or a command line", () => {
    const everything = [hubLog.join("\n"), novadErr, novadOut, readFileSync(cliLog(), "utf8")].join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain("summarise the week");
    expect(everything).not.toContain("Fake Claude");
  });

  it("when novad stops, the seats read not connected again, saying the machine is offline", async () => {
    novad.kill("SIGTERM");
    await new Promise<void>((r) => (novad.exitCode !== null ? r() : novad.on("exit", () => r())));
    await waitFor("the seats offline", async () => (await seatRows()).every((r) => !r.connected), 10_000, 100);
    const pick = (await json("/api/seats?namespace=personal")).body["pick"] as { reason: string };
    expect(pick.reason).toContain("its machine beelink is offline");
  }, 20_000);
});
