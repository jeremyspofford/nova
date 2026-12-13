# Nova — Development Plan (MVP → Production) & Builder Starter Prompts

Written 2026-12-05; amended 2026-12-06 (operating model: `19-operating-model-fix.md`; interim PWA: Phase 1 item 3a; LLM gateway and restic moved to Track A: "Track reassignments" below). Companions: `13-build-vs-integrate-map-v3.md` (v3.2, the spec) and `14-repo-structure-and-contracts.md` (repo structure, ports & adapters).

## Who builds what

Fixed roles. Agents do not drift into each other's jobs.

There are **no pre-existing builder sessions**. The owner starts exactly ONE new Claude session and ONE new Codex session in the new repo. Each of those two sessions is a coordinator: it generates and manages its **own subagents internally** for parallel workstreams (each subagent in its own worktree; subagents do not spawn their own subagents). The "Integrator" is not a separate session — it is a function each builder session performs for the *other* tool's PRs: review, land contract changes, and merge, implementing nothing in that pass.

| Seat | Tool | Job |
| --- | --- | --- |
| Track A — primary builder | ONE Claude session (Claude Code, on the Dell), started new by the owner; spawns/manages its own subagents | Builds the core: contracts, hub, memory, novad, console, background-agent runtime. Since 2026-12-06 also the LLM gateway (`adapters/llm-litellm/`) and the restic backup adapter (`adapters/backup-restic/`). Acts as Integrator for Codex PRs: cross-reviews and merges them. |
| Track B — second builder | ONE Codex session (GPT-6.2 Sol), started new by the owner; spawns/manages its own subagents | Builds the parallel track: adapters/integrations (except the LLM gateway and restic, Track A since 2026-12-06), MCP gateway config, Site Adapter factory, packages. Acts as Integrator for Claude PRs: cross-reviews and merges them. |
| Reviewer only | Gemini — a fresh chat started by the owner for each review (no standing session) | Design/UX reviews, spec-drift audits ("read the whole repo, find where it drifts from the spec"), research. Never builds a screen it will later grade. |
| Owner | Jeremy | Starts the two builder sessions, rules on labelled decision items; one-line reactions to screenshots. Nothing else is asked of him. |

### Track reassignments

- **2026-12-06 (owner): the LLM gateway and the restic connection move from Track B to Track A.** Claude builds both and does not wait for Codex on either, because both are on the critical path: the interim PWA (Phase 1 item 3a) waits on the gateway, and real backups (item 5) wait on restic. Order: the gateway first, then restic. Both merge under the normal gate (`19-operating-model-fix.md`). Claude files a `cross-tool` issue for each PR, and Codex audits it after merge. Everything else on Track B stays there. This overrides Paste 1 and Paste 2 below where they conflict.

Mechanics:

- Work is issued as **milestones**, not tasks. One milestone = one shippable feature, acceptance criteria copied from the spec.
- Parallel work inside a track is done by that session's own subagents, coordinated by the parent session; the owner never manages subagents directly.
- Every milestone: work in an isolated worktree → tests (incl. contract suites) pass → PR → a fresh-context reviewer subagent returns no blocking findings → the builder merges it (gate in `docs/spec/19-operating-model-fix.md`, which overrides the prompts below where they conflict) → design changes include screenshots that reach the owner.
- Builders continue through milestones autonomously until done, blocked, or the owner says stop. Stopping at each milestone to ask "what's next?" is banned.
- A question addressed to the owner is a labelled decision item with a plain-words explanation and a concrete example. Builders never answer owner questions for him.
- Plan recommendations (Dec 2026, check before purchase — tiers/prices change): Claude Max $100/mo (5x) minimum for the primary builder, Ultra $200/mo (formerly Max 20x) during heavy build phases; ChatGPT Plus $20/mo is enough for Codex as cross-checker/second track, Pro $100 (5x) only if Codex becomes a daily parallel builder; Gemini AI Pro $19.99/mo is enough for the reviewer seat — no Ultra tier needed for reviews.
- **Current state (owner, 2026-12-05): Claude is on FREE (subscription expired — no Claude Code, so the primary-builder seat does not exist yet); Codex/ChatGPT is on Plus $20/mo ✓; Gemini is on AI Pro $20/mo ✓.** The only purchase needed to start building is Claude: Max $100/mo to start Phase 0–1 at a moderate pace, Ultra $200/mo if the primary builder will run all day. Total build stack at start: $100–200 (Claude) + $20 (Codex, already paid) + $20 (Gemini, already paid) = $140–240/mo, of which $40 is already being spent.

## The plan — value first, nothing half-built

Definition of done for every item: works in daily use, tests pass (incl. contract suite where a port is involved), designed states included (loading/empty/error/offline), screenshot-reviewed where UI is involved, restore-safe, documented in the spec's terms.

### Phase 0 — Foundation (no user-facing features)

1. Repo created (empty, private), spec + repo-structure doc in `/docs`, `AGENTS.md`, CI with import-boundary and contract-drift checks.
2. Design System — tokens, themes, component library, reference board pinned. Before any screen exists.
3. Hub skeleton + Service Manager (install/health/update/rollback) + Authentik SSO + contracts scaffolding (schemas, error taxonomy, manifest formats).

### Phase 1 — MVP: the daily-use core

1. novad + pairing + Tailscale/Headscale mesh — machines see each other.
2. Memory as files + journal + retrieval (grep/vector) + Syncthing sync.
3. Chat console (design-system built) — sessions per machine/agent/project; LiteLLM gateway underneath *(Track A since 2026-12-06)*; Claude/Codex/Gemini/local seats; seat picker that says which seat and why.
   - **3a.** *(Added 2026-12-06, owner amendment.)* Interim phone client for the early build stages: the console ships as an installable PWA. Sequenced right after the LLM gateway lands and a model reply streams into the console. Web app manifest (name; icons from the owner's Nova icon artwork; theme colours from the design-system tokens only). A service worker caches the app shell so it opens fast and shows the designed offline screen when the hub is unreachable. No offline data sync: the hub is the only source of truth. It works installed from Safari on iOS (Add to Home Screen) and is fully usable at phone size; the designed phone layouts and the one-scroll-region rule already apply. The screenshot gate includes the installed-PWA phone view, light and dark. Tailnet only, behind Nova's existing sign-in: no public exposure, no new auth system. Non-goals: background execution, push-notification promises beyond what the platform allows a PWA, on-phone model fallback; those remain native-app territory. This is interim: the native clients in Phase 3 item 2 remain the end state. See `13-build-vs-integrate-map-v3.md`, Amendments. *(2026-12-06, owner: the installed app signs in by pairing the phone at the desk; spec 13, Amendments.)*
4. Background agent runtime — parallel workers, coordinator, limits, Activity view, checkpoint/resume.
5. Backup/restore (restic; *adapter: Track A since 2026-12-06*) + recovery page — wipe-and-restore proven in this phase, not later.
6. First integrations only: Ollama, SearXNG, Vaultwarden, ntfy.

**MVP exit test:** Nova is in daily use for chat + memory across at least two machines, and a full wipe-and-restore has been demonstrated.

### Phase 2 — High-value features

 1. Brain — memory graph UI at 60fps; Graphiti index under the files.
 2. Work Ledger — Screenpipe capture → timesheets / standups / accomplishments.
 3. Site Adapter factory — tiers 1–2, then tier 3 (recorded flows).
 4. Open Notebook integration — sources, cited chat, podcasts.
 5. Home Assistant bridge + Frigate events (Apple Home untouched).
 6. Voice — Speaches/Kokoro voice notes + spoken replies; meeting transcription (Speakr/Meetily).
 7. Life-admin services — Radicale calendar/contacts, email triage, Paperless-ngx, Karakeep, FreshRSS; morning briefing skill.

### Phase 3 — Production quality

 1. Security hardening — Jev/Noul screener live; skill signing/audit; Langfuse traces + verifier scores; scheduled self-audit.
 2. Native mobile clients + hub-down fallback tiers (cloud API, then local models). *(2026-12-06: unchanged by the interim PWA in Phase 1 item 3a; native replaces it here.)*
 3. Marketplace stages 1–2 — external sources, then the Nova catalogue.
 4. Inbound control — Nova as MCP server / A2A agent; scoped tokens; read-only first.
 5. Phone calling (Dograh), remote desktop (RustDesk), finance (Actual Budget), photos (Immich).

### Phase 4 — Product (Aria Labs)

 1. Multi-user; marketplace stage 3 (publishing, paid packages); licence review of every integrated service.
 2. Nova-built replacements for any 3rd-party service where the swap-out case is proven — users keep the choice of built-in vs 3rd-party.

## Starter prompts

One paste per session. There are no pre-existing builder sessions to reuse or address: Paste 1 starts the project's ONE Claude session, Paste 2 starts its ONE Codex session, and Paste 3 is used in a brand-new Gemini chat each time a review is wanted.

### Paste 1 — destination: the new Claude session (started by the owner, Dell, in the new nova repo)

> You are the Claude builder session for Nova — Track A, primary builder — a personal AI agent harness built from scratch in this repo. You are the only Claude session on this project. Before writing any code: read `docs/spec/` (the build-vs-integrate map v3.2) and `docs/architecture/` (repo structure, ports & adapters) in full, plus `AGENTS.md`. The spec is the contract; if you believe part of it is wrong, raise it as a labelled decision item for the owner — do not silently deviate.
>
> How you work: you are a coordinator as well as a builder. For parallel workstreams inside your track, spawn and manage your OWN subagents — one per workstream, each in its own isolated worktree, each given the spec sections relevant to its task. You assemble their results; subagents never spawn their own subagents, and the owner never manages them. Rules: core code imports contracts only, never a concrete adapter (CI enforces this). Contracts land before features. Work milestone by milestone from the development plan (`docs/spec/15-development-plan-and-builder-prompts.md`), starting at Phase 0 item 1. For each milestone: isolated worktree, tests (including contract suites) green, open a PR for cross-review by the Codex session. Design work follows the Design System & UX Quality Gates in the spec and the UI reference board (`docs/spec/18-ui-reference-board.md`): approved components only, side-by-side screenshots (phone + desktop, light + dark) attached to the PR. You also act as Integrator for the Codex session's PRs: cross-review them (contract compliance, test coverage, spec drift — cite files and lines) and merge them when gates pass; implement nothing of your own in that pass, and never merge your own PRs. Continue through milestones autonomously until the plan is done, you are genuinely blocked, or the owner says stop — do not stop at each milestone to ask what is next. Questions for the owner must be labelled decision items with a plain-words explanation and a concrete example. Keep a `STATE.md` in your worktree (current milestone, done/next, blockers) updated at every milestone boundary. Report at each merge: what shipped, what was verified live (not just merged), and what remains.

### Paste 2 — destination: the new Codex session (started by the owner, in the new nova repo; model: GPT-6.2 Sol)

> You are the Codex builder session for Nova — Track B, second builder — a personal AI agent harness built from scratch in this repo, running GPT-6.2 Sol. You are the only Codex session on this project. Before writing any code: read `docs/spec/` (the build-vs-integrate map v3.2) and `docs/architecture/` (repo structure, ports & adapters) in full, plus `AGENTS.md`. The spec is the contract; raise disagreements as labelled decision items for the owner, never silent deviations.
>
> How you work: you are a coordinator as well as a builder. For parallel workstreams inside your track, spawn and manage your OWN parallel agents — one per workstream, each in its own isolated worktree, each given the spec sections relevant to its task. You assemble their results; your agents never spawn their own agents, and the owner never manages them. Your track: adapters and integrations (one folder per service under `adapters/`, each implementing its port in `contracts/ports/`, each with a manifest and passing the shared contract suite for its port), the MCP gateway and UTCP manual registry, the Site Adapter factory, and the package manager. You also act as Integrator for the Claude session's PRs: cross-review every Track A PR (contract compliance — no adapter imports in core, no port bent to fit a vendor — test coverage, and spec drift; reviews are evidence-based, cite files and lines) and merge them when gates pass; implement nothing of your own in that pass, and never merge your own PRs. Work milestone by milestone from the development plan, in the phase order, continuing autonomously until done, blocked, or told to stop. Keep a `STATE.md` in your worktree (current milestone, done/next, blockers) updated at every milestone boundary.

### Paste 3 — destination: Gemini reviewer (a fresh chat started by the owner, used per review, not a standing session)

> You are a fresh Gemini chat started by the owner to review Nova, a personal AI agent harness, for this one review. You review; you never build, and you have no history with this code — judge only what is in front of you. Attached/linked: the spec (`docs/spec/`, build-vs-integrate map v3.2), the repo structure doc, and the change under review (PR / screenshots / milestone report). Check, in order: (1) spec drift — does this do what the spec says, no more, no less; (2) contract compliance — core imports contracts only, adapters pass their port's contract suite, no port bent to fit a vendor; (3) if UI is involved, the Design System & UX Quality Gates — approved components only, calm low-density layout, designed loading/empty/error/offline states, performance gates (CLS ≤0.1, INP ≤200ms, 4.5:1 contrast), no generic AI-generated look (gradients, glassy cards, emoji icons, placeholder content); (4) plain-words copy, no marketing speak. Output: scored findings, each with severity, the exact file/screen, and a builder-ready fix. Do not soften findings to be agreeable; a clean pass must say what you actually checked.
