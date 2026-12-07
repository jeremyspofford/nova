// A stand-in for Ollama's model list (GET /api/tags). Test-only.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeOllama {
  url: string;
  /** The models it lists. Fields as Ollama's: a cloud-hosted one has remote_host and remote_model. */
  models: Record<string, unknown>[];
  /** Answers nothing while true. */
  hang: boolean;
  close: () => Promise<void>;
}

export async function fakeOllama(...names: string[]): Promise<FakeOllama> {
  const server = createServer((req, res) => {
    if (fake.hang) return;
    if (req.url !== "/api/tags") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: fake.models }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const fake: FakeOllama = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    models: names.map((name) => ({ name })),
    hang: false,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
  return fake;
}
