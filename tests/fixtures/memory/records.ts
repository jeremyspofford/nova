// Memory records with real, plausible content, shared by the memory and
// memory-index contract suites and the hub e2e test.

import type { Provenance } from "@nova/contracts/schemas/common";
import type { LiveMemoryRecord } from "@nova/contracts/schemas/memory-record";

export function provenance(namespace: string, ref = "chat-2026-12-05"): Provenance {
  return {
    source: { kind: "conversation", ref },
    createdAt: "2026-12-05T14:03:00Z",
    namespace,
    author: { kind: "owner", id: "jeremy" },
    deviceId: "dell-xps-8960",
  };
}

export interface FixtureRecord {
  id: string;
  namespace: string;
  title: string;
  tags: string[];
  body: string;
}

export const fixtureRecords: FixtureRecord[] = [
  {
    id: "m-dell-tailnet",
    namespace: "personal",
    title: "The Dell is tailnet node 8950",
    tags: ["hardware", "glossary"],
    body: "The Dell XPS 8960 is tailnet node 8950. It has the RTX card and runs the local models.\n\nPeople call it \"the Dell\".",
  },
  {
    id: "m-beelink-hub",
    namespace: "personal",
    title: "Beelink is the always-on hub",
    tags: ["hardware", "hub"],
    body: "The Beelink mini PC is the always-on hub. It wakes the Dell with Wake-on-LAN when a local model is needed.",
  },
  {
    id: "m-acme-vpn",
    namespace: "client/acme",
    title: "Acme VPN",
    tags: ["client"],
    body: "Acme's VPN uses WireGuard on port 51820; the jump host is bastion.acme.example.",
  },
  {
    id: "m-vivid-standup",
    namespace: "vividcloud",
    title: "VividCloud standup",
    tags: ["work"],
    body: "VividCloud standup is at 09:30 Central on weekdays, in the #eng-daily huddle.",
  },
];

export function liveRecord(f: FixtureRecord, body = f.body): LiveMemoryRecord {
  return {
    id: f.id,
    namespace: f.namespace,
    path: `2026/12/${f.id}.md`,
    title: f.title,
    body,
    tags: f.tags,
    provenance: provenance(f.namespace),
    updatedAt: "2026-12-05T14:03:00Z",
    deletion: { state: "active" },
  };
}
