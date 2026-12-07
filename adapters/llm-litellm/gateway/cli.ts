// The LLM gateway's commands:
//
//   npm run llm -- start  [--config <hub config>]   build if needed, (re)start with the config's models
//   npm run llm -- stop   [--config <hub config>]
//   npm run llm -- status [--config <hub config>]   does each model answer, and if not, why
//
// The settings are the "llm" part of the hub config. Next to the key file
// (made here, 0600) goes the LiteLLM config written from it.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loopbackPort, parseLlmConfig, type LlmConfig } from "../src/config.ts";
import { gatewaySettings, MODEL_SERVER } from "../src/gateway-settings.ts";
import { readKeyFile } from "../src/key.ts";
import { LiteLlmProvider } from "../src/provider.ts";

function fail(why: string): never {
  console.error(why);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { config: { type: "string", default: join(import.meta.dirname, "../../../core/hub/composition-root/hub.dev.json") } },
});

function settings(): LlmConfig {
  const file = resolve(values.config);
  const problems: string[] = [];
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    fail(`cannot read the hub config ${file}`);
  }
  const c = parseLlmConfig(raw["llm"], dirname(file), problems);
  if (!c) fail(problems.length > 0 ? `the hub config's "llm" settings are invalid:\n  - ${problems.join("\n  - ")}` : `${file} has no "llm" settings`);
  return c;
}

const c = settings();
const dir = dirname(c.keyFile);

/** One docker compose command. Only what it needs of this shell's environment goes with it. */
function compose(...args: string[]): void {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? "",
    NOVA_LLM_DIR: dir,
    NOVA_LLM_USER: `${process.getuid!()}:${process.getgid!()}`,
    NOVA_LLM_PORT: String(loopbackPort(c.url)),
    NOVA_LLM_OLLAMA_PORT: String(loopbackPort(c.ollamaUrl)),
    NOVA_LLM_MODELS: c.models.map((m) => m.ollama).join(","),
  };
  if (process.env["DOCKER_HOST"]) env["DOCKER_HOST"] = process.env["DOCKER_HOST"];
  try {
    execFileSync("docker", ["compose", "-f", join(import.meta.dirname, "compose.yaml"), ...args], { stdio: ["ignore", "inherit", "inherit"], env });
  } catch {
    fail("docker compose failed (see above)");
  }
}

function provider(): LiteLlmProvider {
  return new LiteLlmProvider({ ...c, key: () => readKeyFile(c.keyFile), modelServer: MODEL_SERVER });
}

/** Waits until every model is ready, or a minute has passed. */
async function report(seconds: number): Promise<void> {
  const p = provider();
  const until = Date.now() + seconds * 1000;
  let left: string[] = [];
  do {
    const why = await p.check();
    left = c.models.map((m) => (why.get(m.id) === undefined ? "" : `${m.id}: ${why.get(m.id)}`)).filter(Boolean);
    if (left.length === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  } while (Date.now() < until);
  for (const m of c.models) if (!left.some((l) => l.startsWith(`${m.id}: `))) console.log(`${m.id}: ready (Ollama's ${m.ollama}, on this machine)`);
  if (left.length > 0) fail(left.join("\n"));
}

switch (positionals[0]) {
  case "start": {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(c.keyFile)) writeFileSync(c.keyFile, `sk-${randomBytes(32).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
    try {
      readKeyFile(c.keyFile);
    } catch (e) {
      fail((e as Error).message);
    }
    if (c.keyFile !== join(dir, "key")) fail('llm.keyFile must be a file named "key"');
    const file = join(dir, "litellm.yaml");
    writeFileSync(`${file}.new`, gatewaySettings(c), { mode: 0o600 });
    chmodSync(`${file}.new`, 0o600);
    renameSync(`${file}.new`, file);
    compose("build", "--quiet");
    compose("up", "--detach", "--no-build", "--force-recreate", "--remove-orphans");
    await report(60);
    break;
  }
  case "stop":
    compose("down");
    break;
  case "status":
    compose("ps");
    await report(0);
    break;
  default:
    fail("npm run llm -- start | stop | status [--config <hub config>]");
}
