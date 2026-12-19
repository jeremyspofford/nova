# M-00 Foundations: design note

Status: Approved by the owner on 19 Dec 2026 (D-23), with two changes to the original proposal: secrets reach the hub from a secrets manager at start (choices 7 and 9), and the hub image must run without Compose (choice 8). Nothing has been built.

Written 18 Dec 2026 against `docs/implementation-spec.md` at commit `fe8289c`. Version numbers were checked against the package indexes and official docs on that date.

## What M-00 is

From the spec:

- Repo layout, config system, database with migrations.
- Provider interfaces from Contracts, with one ModelProvider implemented.
- Users and devices tables; every request carries both IDs (HR-04).

Done when: the hub starts with one command and passes a health check.

Decided already: Python with FastAPI on PostgreSQL with pgvector (D-21), and Claude through the Anthropic API as the first ModelProvider (D-22).

## What M-00 is not

- No chat, no streaming to a client, no web app, no Tailscale. Those are M-01.
- No router, registry, harness or A2A code. Those start in M-02.
- No real authentication. The sign-in model is decided (D-24). How a device signs in is open (Q-13).
- No vault, no spend caps, no policy. Those are M-05 and M-06.

## Choices that need your approval

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 1 | Python version | 3.14 | 3.15 is out, but the Anthropic SDK, the A2A SDK and httpx do not yet declare support for it. |
| 2 | Project tool | uv, with one workspace and one lockfile | Used as the primary tool in the FastAPI and A2A SDK docs. A workspace lets the hub and later harnesses share one lockfile. |
| 3 | Web framework | FastAPI 0.168, served by `fastapi run` | D-21. FastAPI is still 0.x, so the version is pinned in the lockfile. |
| 4 | Database | PostgreSQL 18 with pgvector 1.0, image `pgvector/pgvector:1.0.0-pg18` | PostgreSQL 19 is one month old. 18 is the mature version. |
| 5 | Database access | SQLAlchemy 2.1 async with the psycopg 3 driver | One driver and one URL for both the hub and the migration tool. |
| 6 | Migrations | Alembic, async setup | The standard migration tool for SQLAlchemy. |
| 7 | Config | A TOML file for non-secret settings. The hub reads secrets from environment variables, which a secrets manager fills at start. Both are read through pydantic-settings | Keeps config out of the database (HR-02 separates config from state) and secrets out of files on disk. Reading the environment works the same on one machine, in a cloud or in a cluster. |
| 8 | One command | `docker compose up` starts PostgreSQL and the hub; the hub applies migrations, then serves. Compose is only the launcher for one machine: the hub image must run unchanged without it | Meets "starts with one command" on any machine with Docker, and keeps a later move to AWS, GCP or Kubernetes open. |
| 9 | Where the API key lives until the vault exists | In the owner's secrets manager. It reaches the hub only as the environment variable `ANTHROPIC_API_KEY`, injected at start. Never in the database, a config file, a `.env` file or logs | The vault is M-06. This is an explicit interim rule, to be replaced by C-12. One unlock token for the secrets manager still has to exist on the machine. |
| 10 | Identity in M-00 | User ID and device ID are read in one place and checked against the tables. Real sign-in replaces that one place in M-01. Until then the hub listens on localhost only | Meets HR-04 now. The sign-in model is decided (D-24); how a device signs in is Q-13. |
| 11 | Shared devices in the schema | `devices.user_id` is required. A shared device points at a general household user, never at a person (D-26). | Keeps HR-04 literally true. Whether all shared devices use one general user or each has its own is part of Q-04. |
| 12 | Record model usage from the first call | Add the `spend_ledger` table in M-00 and write one row per model call | Not in the spec's M-00 list. Model calls start costing money in M-00, and every call already passes through one place. Caps stay in M-06. |
| 13 | Message ID on every request | Reserve a client-made message ID in the request format from the start | Cheap now, and it is what later stops a resent message running twice (audit finding MJ-10). |
| 14 | Tests and checks | pytest, ruff for lint and format, mypy for types, a real PostgreSQL in tests | Standard current tooling. mypy is the conservative type checker. |
| 15 | Continuous integration | A GitHub Actions workflow that runs lint, types and tests on every pull request | Needs your yes because it runs on your GitHub account. |
| 16 | Where M-00 runs | On this development machine only, listening on localhost | The Beelink deployment arrives with Tailscale in M-01. |

## Repo layout

```text
nova/
  CLAUDE.md
  README.md
  pyproject.toml            workspace root, shared tool settings
  uv.lock
  compose.yaml              PostgreSQL and the hub
  config/
    nova.example.toml       non-secret settings, copied to nova.toml
  docs/
  hub/
    pyproject.toml
    Dockerfile
    alembic.ini
    migrations/             Alembic migration scripts
    src/nova_hub/
      main.py               app factory and startup
      settings.py           config loading
      db.py                 engine and sessions
      identity.py           the one place user and device IDs are resolved
      health.py             health endpoints
      models/               database tables
      providers/            one file per provider interface
        model.py
        embedding.py
        speech.py
        storage.py
        vault.py
        network.py
        anthropic_model.py  the one implementation in M-00
      cli.py                bootstrap and migrate commands
    tests/
  harnesses/                empty until M-02
  web/                      empty until M-01
```

Harnesses are separate services (HR-06, HR-17), so each will be its own package under `harnesses/`. If a harness ever needs dependencies that conflict with the hub's, it leaves the shared workspace and becomes an independent project.

## Config

- `config/nova.toml` holds non-secret settings: database address, log level, and which provider and model each hub job uses.
- Secrets come only from environment variables, filled at start by a secrets manager. In the reference deployment no real secret is stored in a file on disk. `.env` stays git-ignored.
- The hub does not know which secrets manager filled its environment, so the choice of manager needs no code.
- Whether Nova also documents a plain `.env` fallback for users without a secrets manager is not decided.
- Each job names its provider and model in config, so swapping a job to another provider is a config change only (C-11 done check).
- Model IDs and prices live in config, never in code. HR-02: the hub core knows no specific model.

Example of the jobs section:

```toml
[jobs.smoke_test]
provider = "anthropic"
model = "claude-haiku-5-5"

[providers.anthropic]
api_key_env = "ANTHROPIC_API_KEY"
```

M-00 has one job, a smoke test that proves the provider works. Planner, reply polish and example generation get their own entries when those jobs arrive. Which model each of those uses is your call at that point, because it sets the cost.

## Database

- All hub state lives in PostgreSQL (HR-03). The hub process keeps nothing between requests.
- The first migration enables the `vector` extension and creates the tables below.
- IDs are UUIDs generated by the database.
- Every table has `created_at`.

### users

| Column | Notes |
| --- | --- |
| id | UUID |
| name | Display name |
| role | owner, member, restricted or guest |
| created_at | |

### devices

| Column | Notes |
| --- | --- |
| id | UUID |
| user_id | Required. The user this device speaks as. See choice 11. |
| kind | personal, shared or worker |
| name | Display name |
| capabilities | A list such as "has a GPU". Empty until worker spokes exist. |
| revoked_at | Empty unless the device was revoked |
| created_at | |

### spend_ledger (if choice 12 is approved)

| Column | Notes |
| --- | --- |
| id | UUID |
| provider | For example anthropic |
| model | The model ID used |
| job | The hub job that made the call |
| harness_id | Empty for hub jobs. Used from M-06. |
| input_tokens, output_tokens, cache_write_tokens, cache_read_tokens | Stored separately because each is priced differently |
| cost | Worked out from the price table in config |
| created_at | |

## Identity (HR-04)

- One function, `current_principal`, returns the user ID and device ID for a request. Every route except the health checks depends on it.
- In M-00 it reads two request headers and checks that the user exists, the device exists, the device belongs to that user and the device is not revoked. Anything else is rejected.
- This is a presence and validity check, not authentication. It is safe in M-00 only because the hub listens on localhost.
- In M-01 the inside of that one function is replaced by real authentication, once you have decided how users and devices sign in. No route changes.
- A `bootstrap` command creates the first owner and their first personal device, so there is something to test with.

## Provider interfaces (C-11)

All seven interfaces from the spec's Contracts section are defined in M-00. Only ModelProvider gets an implementation.

| Interface | Purpose | M-00 |
| --- | --- | --- |
| ModelProvider | Planning, reply polish, example generation | Implemented for Claude |
| EmbeddingProvider | Similarity match | Interface only. First model chosen before M-02. |
| SpeechToText | Voice in | Interface only |
| TextToSpeech | Voice out | Interface only |
| StorageTarget | Backups | Interface only |
| VaultBackend | Secret storage | Interface only |
| NetworkLayer | Private reachability | Interface only |

ModelProvider has two operations: get a full reply, and stream a reply piece by piece. Both return the token usage for the call, split into the four counters above. A thin wrapper around every provider looks up the job's provider and model from config, makes the call, and writes the ledger row. No other code calls a model directly.

The Claude implementation uses the official `anthropic` package with its async client. Usage is taken from the final message of each call.

## Health checks

- `/healthz`: the process is up. No database call.
- `/readyz`: the database is reachable and migrations are at the latest version.

"Passes a health check" in the spec's done check means `/readyz` returns success.

## Secrets from day one (HR-09)

- The API key value is never logged. A log filter replaces it if it ever appears.
- A test plants a known fake key, makes a call through the provider wrapper with a fake transport, and scans the logs for the value.

## Things M-00 must not close off

- **A2A:** keep the path `/.well-known/agent-card.json` free on the hub. Keep the A2A SDK's own types behind an adapter and never use them as database models.
- **A2A database extra:** the A2A SDK's optional PostgreSQL support pulls in a second database driver. Do not use it; the hub stores task state in its own tables.
- **Standby:** pin the PostgreSQL major version and the pgvector version in `compose.yaml`, because a standby must match both. No other replication setting is needed yet.
- **Multi-user:** every table that will hold user data gets a user column from its first migration.

## Done checks

The spec's check is "the hub starts with one command and passes a health check". These make it testable:

- `docker compose up` on a clean machine brings up PostgreSQL and the hub with no other step.
- The hub image also starts without Compose, given only environment variables and a database address.
- The hub listens on localhost only.
- Migrations apply to an empty database and `/readyz` returns success.
- A request with no user ID or device ID is rejected. So is one with a revoked device, or a device that belongs to another user (HR-04).
- A test call through the provider wrapper with a fake transport returns text and writes one ledger row.
- Changing the smoke-test job's model in config changes the model used, with no code change (C-11).
- The planted fake key does not appear in any log line (HR-09).
- Lint, type check and tests pass in continuous integration.

One optional check costs money: a single live call to Claude through the smoke-test job. It runs only when you say so and only with your API key.

## Tasks

| Task | Covers |
| --- | --- |
| Workspace, repo layout, lint, types and test setup | M-00 |
| Compose file, hub image, one-command start | M-00 |
| Config loading from TOML and environment | M-00, C-11, HR-02 |
| Database engine, sessions, Alembic, first migration | M-00, HR-03 |
| Users and devices tables, bootstrap command | M-00, HR-04, D-14 |
| `current_principal` and rejection of requests without valid IDs | M-00, HR-04, C-01 |
| Seven provider interfaces | M-00, C-11 |
| Claude ModelProvider and the provider wrapper | M-00, C-11, D-22 |
| Spend ledger table and write (if approved) | C-13, D-17 |
| Health endpoints | M-00 |
| Log filter and planted-key test | HR-09 |
| Continuous integration workflow (if approved) | M-00 |

M-00 is small and mostly sequential, so one agent should build it and a separate reviewer should check it against this note and the hard rules before it merges.

## Not verified

- The FastAPI startup pattern (a lifespan function) was not re-read in the current docs; it is from memory.
- FastAPI's docs do not prescribe health endpoints. The two above are this note's design.
- Python 3.15 support in the Anthropic SDK, A2A SDK and httpx is undeclared, not known to be broken. 3.14 avoids the question.
- Nothing here has been run.

## Approval record

- 19 Dec 2026: the owner approved all sixteen choices (D-23), with the changes to choices 7, 8 and 9 shown in the table.
- Continuous integration (choice 15) and the spend ledger in M-00 (choice 12) are in.
- Shared devices: the owner's direction is a general household user (D-26). Choice 11 follows it.
- Build order: M-00 is built first. The order of M-01 to M-11 is still Proposed in the spec.
