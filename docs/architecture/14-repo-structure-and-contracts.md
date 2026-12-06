# Nova — Repo Structure, Contracts & Interfaces

Written 2026-12-05. Companion to `13-build-vs-integrate-map-v3.md` (v3.2). This is the structure the new, empty `jeremyspofford/nova` repo is created with, before any feature code.

## The principle: ports & adapters (hexagonal architecture)

Nova is an integration of swappable services. Swapping only works if the thing being swapped sits behind a fixed interface. So:

- **Ports** = the interfaces Nova's core defines for every capability (search, memory, secrets, speech, browser, …). A port is a contract: method signatures, input/output schemas, error types, and behaviour guarantees.
- **Adapters** = one implementation of a port, wrapping one real service (SearXNG, Tavily, Vaultwarden, 1Password, Nod, browser-use, …). An adapter contains *all* the service-specific code. Nothing outside the adapter knows the service exists.
- **Core** = hub, memory, console logic, background-agent runtime, approvals, budgets. Core code talks only to ports. Core never imports an adapter.

Swapping a service = writing/selecting a different adapter for the same port. Core, console, skills, and every other service are untouched. That is the whole point of the v3.2 map, made structural.

### The five enforcement rules (CI fails the build if broken)

1. **Dependency direction is inward only.** Core → contracts. Adapters → contracts. Nothing → a concrete adapter except the hub's composition root (the one place adapters are wired in, driven by config). Enforced with import-boundary lint rules per folder.
2. **Every adapter must pass the shared contract test suite for its port.** One test suite per port, run against every adapter for that port (see `tests/contract/`). An adapter that fails is not a Nova adapter, whatever its README says. This suite *is* the swap guarantee.
3. **Every adapter and package ships a manifest** (capabilities, permissions — files/network/secrets scope, namespace access, health endpoint, version). No manifest, no install. The Service Manager and MCP gateway read only manifests + ports.
4. **Contracts are versioned (semver).** A breaking change to a port = major version bump + an ADR in `docs/adr/`. Adapters declare which contract version they implement. Old adapters keep working against the old contract during a deprecation window.
5. **Services never talk to each other directly.** Only through the hub (port calls) or the event bus (contract events). No adapter imports another adapter. No service reaches into another service's database.

## Stack

- **TypeScript / Node** — core, contracts, console, adapters (default).
- **Python** — only inside adapters/sidecars where the ecosystem demands it (e.g. Crawl4AI, WhisperX), wrapped behind the same port, in its own process.
- **Go** — novad boot agent only (small, static, self-healing, outside the upgrade path).
- **Contracts defined in TypeScript + JSON Schema** (schemas are the cross-language truth; TS types are generated from them, Python/Go stubs generated where needed).

## Repo layout

```
nova/
├── AGENTS.md                  # any agent: read spec first, your role, the gates
├── docs/
│   ├── spec/                  # the v3.2 build-vs-integrate map + plain-words doc
│   ├── adr/                   # architecture decision records, one file per decision
│   └── architecture/          # this doc, protocol docs (UTCP/MCP), threat model
│
├── contracts/                 # THE LAW — ports, schemas, events. No implementations.
│   ├── ports/                 # one file per capability interface
│   │   ├── memory.port.ts         # read/write/search/delete + provenance + deletion guarantees
│   │   ├── llm-provider.port.ts   # chat/complete/stream, model list, usage reporting
│   │   ├── tool.port.ts           # MCP/UTCP tool discovery + invocation
│   │   ├── search.port.ts         # search + extract
│   │   ├── browser.port.ts        # navigate/act/observe (Nod, browser-use, built-in)
│   │   ├── secrets.port.ts        # get/put secret by reference — values never logged
│   │   ├── speech.port.ts         # STT + TTS
│   │   ├── notification.port.ts   # push/notify with quiet-hours + priority
│   │   ├── mail.port.ts           # read/triage/draft/send
│   │   ├── calendar.port.ts       # events, availability, scheduling
│   │   ├── contacts.port.ts
│   │   ├── home.port.ts           # devices, scenes, events (Home Assistant, …)
│   │   ├── capture.port.ts        # screen/meeting capture (Screenpipe, Speakr, …)
│   │   ├── notebook.port.ts       # sources, cited chat, audio overviews (Open Notebook)
│   │   ├── documents.port.ts      # archive/parse/intake (Paperless, Docling, Karakeep)
│   │   ├── photos.port.ts         # (Immich)
│   │   ├── finance.port.ts        # (Actual Budget, Firefly, Plaid)
│   │   ├── sandbox.port.ts        # code execution (E2B, microsandbox)
│   │   ├── calling.port.ts        # outbound calls (Dograh, …)
│   │   ├── sync.port.ts           # file sync (Syncthing)
│   │   ├── backup.port.ts         # backup/restore (restic)
│   │   ├── identity.port.ts       # pairing, SSO, tokens (Authentik, …)
│   │   ├── observability.port.ts  # traces/evals export (Langfuse, Opik, OTel)
│   │   └── site-adapter.port.ts   # generated site APIs (#44): describe, call, health
│   ├── schemas/               # JSON Schemas: service manifest, package manifest,
│   │                          # skill manifest, memory record, journal entry, run, …
│   ├── events/                # event-bus event types (agent.*, memory.*, service.*, …)
│   └── errors/                # shared error taxonomy (every port returns these, not raw service errors)
│
├── core/                      # Nova itself. Imports contracts only.
│   ├── hub/                   # composition root lives here — the ONLY place adapters are wired
│   ├── memory/                # file-based memory store, journal, ingest, retrieval
│   ├── agents/                # background-agent runtime, coordinator, Runs engine, idle loop
│   ├── approvals/             # approval tiers, budget caps, policy checks
│   ├── decision/              # Decision Service seam (Jev/verifier/screener interfaces + registry)
│   ├── context/               # context assembly (SOUL + window + retrieved slices)
│   └── scheduler/             # Nova-native scheduled jobs
│
├── adapters/                  # one folder per service. All service-specific code lives here.
│   ├── search-searxng/            # implements SearchPort
│   ├── search-tavily/             # implements SearchPort (paid swap)
│   ├── llm-litellm/               # implements LLMProviderPort
│   ├── secrets-vaultwarden/       # implements SecretsPort
│   ├── secrets-onepassword/       # implements SecretsPort (swap)
│   ├── browser-nod/               # implements BrowserPort
│   ├── memory-graphiti/           # implements the memory index side of MemoryPort
│   ├── notebook-open-notebook/    # implements NotebookPort
│   ├── home-homeassistant/        # implements HomePort
│   ├── capture-screenpipe/        # implements CapturePort
│   ├── notify-ntfy/               # implements NotificationPort
│   └── …                          # one per INTEGRATE row in the map
│       # every adapter folder: src/, manifest.yaml, README (service, licence), contract tests wired
│
├── services/                  # Nova's own deployable services (not adapters):
│   ├── service-manager/       # install/health/update/rollback of adapters + services
│   ├── gateway/               # MCP gateway config (ContextForge/MCPJungle) + UTCP manual registry
│   └── site-adapter-factory/  # #44: builds site APIs, publishes UTCP manual + MCP tool
│
├── apps/
│   ├── console/               # the frontend (web shell + native wrappers)
│   ├── novad/                 # per-device daemon (Go boot agent + TS runtime agent)
│   └── mobile/                # native phone clients (thin; fallback tiers live here)
│
├── packages/
│   ├── design-system/         # tokens, themes, component library — built before console screens
│   ├── package-manager/       # install/audit/sign/verify for skills/plugins/MCP/connectors/themes/site APIs
│   └── shared/                # utilities that are NOT contracts (keep this small)
│
├── skills/                    # first-party skills, agentskills.io SKILL.md format, one folder each
│
├── tests/
│   ├── contract/              # one suite per port; CI runs every adapter against its port's suite
│   ├── schemas/               # contracts/ data schemas vs their generated types (Ajv + tsc); not a port suite
│   ├── e2e/                   # end-to-end flows against real (dev) services
│   └── fixtures/              # shared test data, recorded service responses (schemas/: manifest examples)
│
├── infra/
│   ├── compose/               # dev/local deployment of the integrated services (Docker)
│   ├── mesh/                  # Tailscale/Headscale config
│   └── ci/                    # CI helpers: import-boundary check, contract-drift (API snapshot) check
│
└── tools/
    └── nova-cli/              # scaffolding: `nova adapter new <port> <service>` generates
                               # adapter skeleton + manifest + contract-test wiring
```

## What a port looks like (example)

```ts
// contracts/ports/search.port.ts
export interface SearchPort {
  search(query: string, opts?: SearchOptions): Promise<Result<SearchHit[]>>;
  extract(url: string, schema?: JsonSchema): Promise<Result<ExtractedPage>>;
  health(): Promise<ServiceHealth>;
}
```

`search-searxng` and `search-tavily` both implement it. The contract suite in `tests/contract/search/` runs identical cases against both: same query shapes, same error taxonomy (a timeout is a `NovaTimeoutError` from both, never a raw vendor error), same result schema. The console and the research skill call `SearchPort` — they cannot tell which adapter is live. Changing the default search service is a one-line config change in the composition root.

## Rules for integrated items specifically

- If a service has a native API/OpenAPI spec, the adapter is generated where possible and hand-finished; the generated code still lives inside the adapter folder only.
- If a service only has a UI, it enters through the Site Adapter factory (#44) and still lands behind a port.
- If a service cannot satisfy a port (missing capability), the port is NOT bent to fit it. Options, in order: (a) adapter fills the gap itself, (b) the capability is marked optional in the manifest and core degrades gracefully, (c) the service is not integrated. Bending contracts to fit vendors is how swap-ability dies.
- Every adapter README records: service, licence, contract version implemented, known gaps vs the port.

## Build order inside the repo

Contracts for a capability land *before* its core feature and its first adapter — interface first, then one adapter, then core use. Never two adapters for a port before the first is in daily use (exception: a paid swap the owner already uses, e.g. 1Password).
