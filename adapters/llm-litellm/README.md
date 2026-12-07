# llm-litellm

Nova's language models, through a LiteLLM gateway on this machine. Local models only for now, run by this machine's Ollama.

| | |
|---|---|
| Port | `contracts/ports/llm-provider.port.ts` |
| Contract version | 1.1.0 |
| Service wrapped | LiteLLM 1.111.1 (spec 13 #23), in front of Ollama |
| Licence | LiteLLM: MIT (its gated `enterprise` code is not installed). Ollama: MIT |
| Contract suite | `tests/contract/llm-provider/` (wired in `litellm.test.ts`) |

## Running it

Needs Docker Desktop and a running Ollama with the model installed.

```sh
npm run llm -- start     # build if needed, start, and say whether each model is ready
npm run llm -- status    # does each model answer, and if not, why
npm run llm -- stop
```

Each takes `--config <hub config>` (default: the dev config). The models are the config's `llm` setting (`src/config.ts`); after changing it, run `start` again and restart the hub. The hub may start before or after the gateway: its seat reads "offline", with the reason, until the gateway answers, and comes back within seconds.

`start` makes the access key on first use: `~/.config/nova/llm-gateway/key`, readable only by you, outside the repo and the backups. To change the key, delete that file and run `start`.

Why not the Service Manager: its runtime starts plain processes on a port it picks, and stops them with the hub. These are containers with their own networks, and they outlive a hub restart. A container runtime adapter would be the place.

## How it is contained

```
hub -> 127.0.0.1:7410 -> relay -> LiteLLM       a Docker network with no way out
                         relay <- LiteLLM
                         relay -> this machine's Ollama
```

LiteLLM can talk to one thing, `gateway/relay`: a small Go program of Nova's own, standard library only. It passes the hub's four calls in, and chats with the listed models out to Ollama. It passes no pull or push (Ollama would fetch from any host named in one), no unlisted model and none of Ollama's cloud-hosted models.

LiteLLM runs as your user id without privileges, on a read-only file system, with memory, CPU and process limits, no Docker socket and no log (its errors can hold a prompt). It has no database, callbacks, telemetry or cloud key. The relay has ordinary network access; it connects only to the two addresses it is started with.

The hub trusts none of that. Before each request it reads LiteLLM's deployments and Ollama's list, and sends nothing unless both show the model runs here.

To check the isolation yourself, while it runs (both must fail):

```sh
docker exec nova2-llm-litellm python3 -c "import socket; socket.create_connection(('1.1.1.1', 443), 3)"
docker exec nova2-llm-litellm python3 -c "import socket; socket.getaddrinfo('example.com', 443)"
```

## What was checked before adopting 1.111.1 (2026-12-06)

- **The bad releases** were 1.82.7 and 1.82.8 (GHSA-5mg7-485q-xm76). No advisory GitHub lists for LiteLLM covers 1.111.1. It was eight days old, so a bad release had time to be noticed; every other package in the lock file is at least a week old too.
- **Where the file came from:** its PyPI attestation verifies as published by the `BerriAI/project-releaser` workflow. The bad releases were uploaded with a stolen PyPI token, which cannot produce that.
- **What is in it:** every Python file in the wheel is identical to the source at tag `v1.111.1` (commit `5da7b235`), and it has no `.pth` file (how 1.82.8 ran at start). Two parts cannot be compared: the prebuilt admin site, which the image deletes, and a compiled library (`_native.abi3.so`), which stays. The container's isolation is what covers that one, and the 97 other packages, which were hash-locked but not inspected.
- **Enterprise code:** `litellm-enterprise` is not in the lock file, and the build fails if any of it appears.

## Updating LiteLLM

Nothing updates itself. To move to a new version, at least a week old:

1. Check its advisories: <https://github.com/advisories?query=litellm>.
2. Check the wheel's origin: `uv tool run pypi-attestations verify pypi --repository https://github.com/BerriAI/project-releaser pypi:litellm-<version>-cp310-abi3-manylinux_2_28_x86_64.whl`
3. Unpack the wheel and the tag's source into empty folders and compare them: `diff -rq <wheel>/litellm <source>/litellm`. No `.py` file may differ, and there must be no `.pth` file.
4. In `gateway/litellm`, change the version in `requirements.in` (and other bounds, from LiteLLM's own `proxy` extra), then lock with a date a week back:
   `uv pip compile --python-version 3.13 --python-platform x86_64-manylinux_2_28 --only-binary :all: --generate-hashes --exclude-newer <date> --no-annotate --no-header requirements.in -o requirements.txt`
5. Change the version in `gateway/compose.yaml`, `manifest.yaml` and this file. Run `npm run llm -- start`, then the live check below.

## Live check

CI has no models, so this is done by hand: start the gateway and the hub, send a message in the console, and watch the reply stream in. Then stop the gateway part-way through a long reply (the message stays, the reply is marked not saved, the seat goes offline) and start it again. Last results are in the pull request.

## Adding a cloud model

Refused at start today. It needs all of these first:

- the owner's approval to spend money and to use a real key;
- the budget caps of spec 13 ($10 cheap, $70 front, $30 frontier, $100 in all a month) enforced by the gateway. LiteLLM keeps spend in a database, which this setup deliberately lacks;
- the key from the secrets vault, and a key of the hub's own without LiteLLM's admin rights;
- a separate LiteLLM with a way out to that provider only, so the local one stays sealed.

## Known gaps

- Thinking is off by default (`"think": true` per model turns it on). It is slower but better at multi-step questions, and counts towards `maxTokens`.
- A reply that writes the literal text `<think>` loses what follows: LiteLLM takes it for thinking.
- Docker on Linux without Docker Desktop: a container cannot reach an Ollama that listens on loopback only. Not supported yet.
- `GET /health` does not include the gateway; the seat's state does.
