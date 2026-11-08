<p align="center">
  <img src="docs/banner.svg" alt="dsh-plugin-agentos banner" width="100%">
</p>

# dsh-plugin-agentos

![License](https://img.shields.io/github/license/Pasumao/dsh-plugin-agentos)
![Stars](https://img.shields.io/github/stars/Pasumao/dsh-plugin-agentos?style=social)
![AI Assisted](https://img.shields.io/badge/AI-Assisted-8A2BE2)
![dsh](https://img.shields.io/badge/dsh-0.2.1--rc.x-0969da?labelColor=161b22)
![tests](https://img.shields.io/badge/tests-843%20passing-2f6f4f?labelColor=161b22)
![Node](https://img.shields.io/badge/node-%E2%89%A518-0969da?labelColor=161b22)

[中文](./README.md) | [**English**](./README.en.md)

> **Take back control of when and who hits your model upstreams.**
> The host-side LLM scheduling gateway for DeepSeek Harness (dsh): concurrency
> semaphores, three-queue fair scheduling, transparent retries, budget gates, a
> Windows-Task-Manager-style live panel, and a hybrid channel that turns your
> configured dsh providers into schedulable upstreams.

Pure TypeScript, zero runtime dependencies on the gateway side (`node:` builtins
only; the hybrid channel's only dependency, `@deepseek-ai/dsh-llm`, fails open when
absent). The full design bible ([`DESIGN.md`](DESIGN.md), v2.4, the single source of
semantic truth) and the design↔code companion ([`设计说明.md`](设计说明.md), in
Chinese) live in the source repository. Release history: [`CHANGELOG.md`](CHANGELOG.md)
(Chinese).

## What you get after installing

- An **AgentOS chip** on the left of the chat input box → opens the **task-manager
  panel** in the right sidebar, three tabs:
  - **Overview** — a processor matrix where each core is one semaphore slot (busy/idle
    fill, bound session, per-session tok/s), AIMD scale badges, utilization/tok/s
    rolling chart, and high/normal/batch queue depths;
  - **Sessions** — live sessions with per-session in-flight/queued/tok-s/token ledgers;
  - **Settings** — chart windows, gateway on/off, and per-module runtime switches for
    the seven submodules.
- A **"AgentOS hybrid channel" group** appears in the model selector (when enabled):
  `auto` = schedule across enabled upstreams by headroom; pick a specific model to bind
  the current session to that upstream (TTL 6h).
- Or run it standalone: one `agentos-gateway` process with an HTTP endpoint — anything
  that speaks HTTP can queue behind it.

<!-- Real desktop screenshots: drop files with these names into docs/screenshots/ -->
<p align="center">
  <img src="docs/screenshots/01-taskmgr-overview.png" width="100%" alt="AgentOS task-manager panel overview: processor core matrix, utilization chart, queue depth cards">
</p>
<p align="center">
  <img src="docs/screenshots/02-taskmgr-sessions.png" width="49%" alt="Sessions tab: filtered live sessions with per-session tok/s ledger">
  <img src="docs/screenshots/03-mix-selector.png" width="49%" alt="AgentOS hybrid channel group in the model selector: auto scheduling and session binding">
</p>

## Features

| Module | What it does |
|---|---|
| **Scheduler core** | Global concurrency semaphore + high/normal/batch three-queue DRR fair scheduling + starve aging + adaptive deadlines + watchdog (504) |
| **Transparent retry** | Gate1 semantic retry decisions + Gate2 terminal frames; 429 absorb/park/passthrough tri-state coordination (Retry-After header first); 11-code error contract (HTTP + `X-AgentOS-Error` echo) |
| **Adaptive capacity** | AIMD on three channels (error/latency/success) + 429 attribution (headers first, heuristics fallback) + circuit breaker (tri-state, dual window, half-open single probe) + token-bucket RPM limiting |
| **Budget gates** | Daily/per-task token limits (weighted accounting) + shadow alerts vs. enforce hard-block (503 `BUDGET_BLOCKED`) + admin hot-tuning + ledger that survives restarts |
| **Hybrid channel** (v0.20.0) | One-click import of your dsh-configured model providers as schedulable upstreams: in-process delegation via `ctx.llm.stream`, **keys never leave dsh credentials** |
| **Task manager** | Live panel: core matrix, utilization/tok/s charts, queue depths, session ledger, gateway on/off, seven per-module switches |
| **Tool surface** | `mem_*` memory-pool tools (8) + `console_*` async console tools (4) + steer re-injection + AGENTS discipline section + C7 sentinel patrol |
| **Pool routing** | sess:/pfx: bound keys + salt, power-of-two-choices with bounded load + θ, CACHE_MIGRATE migrations, big.LITTLE upgrades, work stealing, pool persistence |
| **Zero-dep discipline** | Gateway side: no npm runtime deps (shellcheck-enforced); missing `webServer` yields `undefined`, never a host crash |

## Measured numbers

- **843 unit tests / 60 files** green (`node --test`), plus assertion suites: selfcheck 15
  + smoke 29 + shellcheck 21 + mix-shell-check 23;
- agentos-sim testbed scenario E2-a (semaphore) **PASS**: 16/16 success, mock in-flight
  peak == semaphore limit, P95 added latency under interactive idle **193 ms** (bar: 2000 ms);
- Full scheduling semantics exercised against a real GLM account (concurrency cap ≈ 5)
  at 10-way concurrency: queuing / 429 absorption / AIMD downscale / pool migration;
- **Honesty note**: the latest two fix batches (v0.20.1/v0.20.2) pass the full suite and
  a four-way review, but the mounted desktop copy still runs 0.20.0 — on-device
  re-validation pending. See [Known limits](#known-limits-honest-disclosure).

## Install

- **Host requirement**: dsh **0.2.1-rc.x** (hybrid channel pins `@deepseek-ai/dsh-llm
  0.2.1-rc.5`; the gateway side was verified on 0.2.0-rc.2).
- **Plugin mount**: add the package to your profile dependencies (`file:`/npm), then add
  `"dsh-plugin-agentos"` to `dsh.profile.bundles` — the bundled `cordis.patch.yml` applies
  the mount config. Personal overrides go into a profile-level patch entry
  `- id: dsh-plugin-agentos` + `config:` (⚠️ **whole-object replace**, not a deep merge —
  restate every key you need). Never insert the same id twice (double mount = boot crash).
- **Standalone**: `DS_KEY=x node dist/gateway/index.js --config agentos.config.json`
  (or the `agentos-gateway` bin after a global install).

```bash
# from source (before npm release)
git clone https://github.com/Pasumao/dsh-plugin-agentos.git
# after release
npm i -g dsh-plugin-agentos && agentos-gateway --config agentos.config.json
```

### Install instructions for your agent

dsh users let their coding agent do the installing — copy this to yours:

```markdown
Read AGENTS.md at https://github.com/Pasumao/dsh-plugin-agentos and follow its
"Install & mount" section to mount dsh-plugin-agentos into my dsh profile:
1. Verify my dsh version is >= 0.2.1-rc.x;
2. Install the plugin as a link:/file: dependency of the profile and add
   "dsh-plugin-agentos" to dsh.profile.bundles (never a second insert of the same id);
3. Run npm install && npm run build && npm run shellcheck in the plugin dir;
4. Restart dsh and verify the "AgentOS" chip appears left of the chat input;
5. Configure my model provider as a schedulable upstream (credentials via
   credentials references, never plaintext).
```

## Configuration

The bundled `cordis.patch.yml` applies a neutral default (placeholder upstreams on
`example.invalid`; upstreams whose credential reference cannot resolve are refused at
startup with a loud 503, never a host crash). Key surfaces — "preset" = shipped
patch value:

| Key | Preset/default | Meaning |
|---|---|---|
| `port` | 8391 | Gateway port |
| `usageInjection` (top-level) | builtin off, preset auto | inject `stream_options.include_usage` on streaming calls (upstream must support it, else token ledgers stay 0) |
| `upstreams.<alias>.baseUrl` | — | upstream origin |
| `upstreams.<alias>.apiKeyEnv` | — | credential reference (ctx.credentials ref or env var name) — **recommended**; plaintext `apiKey` inline exists for local tests only (it lands in the config file) |
| `upstreams.<alias>.rewrite` | — | path rewrite (e.g. `/v1` → GLM endpoint) |
| `gateway.policy` | guardian | `guardian` = AIMD adaptive; `filler` = keep-the-resource-pinned pump (WFQ in-queue) |
| `gateway.concurrency` | 4 | slot count — **the critical resource is your upstream account's real concurrency cap**; hot-tunable via admin key `gateway.concurrency` |
| `gateway.admissionTimeoutMs` / `queueHardCapMs` / `watchdogMs` / `drainMs` | preset 30000 / 600000 / 60000 / 5000 | admission window / queue hard cap / watchdog / drain window |
| `retry.gate1MaxAttempts` / `maxTotalAttempts` / `absorb429Max` | preset 3 / 6 / 3 | retry ceilings |
| `budget.dayLimitTokens` / `taskLimitTokens` / `weights` | unlimited | limits + accounting weights; hot-tune via `POST /scheduler/admin/config` |
| `budgetEnforce` | false | true = hard-block on overrun (503 `BUDGET_BLOCKED`); false = shadow alerts only |
| `logDir` | unset = in-memory | persistence dir (scheduler.ndjson / budget-day.json / agentos-mix.json / agentos-upstreams.json / agentos-modules.json / gateway-token.txt) |

**One account, one alias**: concurrency is a per-upstream semaphore — two aliases for the
same account double the limit and blow past it. Priority batching works inside a single
alias via the three sub-queues.

## Network transparency

| Behavior | Outbound target | Credentials carried |
|---|---|---|
| Scheduling forward (core) | **only the upstream baseUrls you configure** | that upstream's credential (credentials ref / env var, resolved per request) |
| Capacity probing (default off) | same upstreams (explicit opt-in; default is a `GET /models` RTT probe, no chat calls) | same |
| Hybrid channel execution | **none** — in-process delegation through dsh's own provider chain | keys never leave dsh credentials |
| Instance probe / panel data / audit logs | 127.0.0.1 loopback + local log dir | none |

That table is the complete list of outbound targets: **no telemetry, no version checks,
no hardcoded third-party endpoints** (grep the source to verify). Credential handling:
[`SECURITY.md`](SECURITY.md).

## Known limits (honest disclosure)

- Hybrid channel verified on dsh 0.2.1-rc.x only; gateway side verified on 0.2.0-rc.2.
- v0.20.1/v0.20.2 fixes pass the full suite + four-way review, but the mounted desktop
  copy still runs 0.20.0 — on-device re-validation pending.
- Session-salt identity relies on the `x-agentos-session` header; direct pi-ai provider
  calls don't carry it yet (per-account fairness unaffected; per-session fairness degrades
  to best-effort).
- Client disconnects mark clientGone but do not abort the upstream call (§6 atomicity);
  the watchdog's coordinator races it to 504.
- Two AgentOS instances on one profile default to the same port and treat each other as
  foreign; the later one refuses takeover and degrades to 503 — change `port` to co-exist.
- pnpm does not refresh `file:` copies automatically: delete the profile's
  `node_modules` copy and `pnpm install` again after a rebuild.
- Host-difference field notes (cordis 4 proxy ctx, `dsh.client` exports coupling,
  Desktop webServer provider): [`docs/host-differences.md`](docs/host-differences.md)
  (Chinese).

## Related plugins

All by GitHub user [Pasumao](https://github.com/Pasumao), all independent of this
gateway, all safe to mount together:

- [dsh-notify](https://www.npmjs.com/package/dsh-notify) · [GitHub](https://github.com/Pasumao/dsh-plugin-notify) — native Windows toast when the agent stops running.
- [dsh-plugin-dev-kb](https://www.npmjs.com/package/dsh-plugin-dev-kb) · [GitHub](https://github.com/Pasumao/dsh-plugin-dev-kb) — full Markdown mirror of the dsh docs site + repo references + search index.
- [dsh-plugin-image-tools](https://www.npmjs.com/package/dsh-plugin-image-tools) · [GitHub](https://github.com/Pasumao/dsh-plugin-image-tools) — image choice cards / inline images / blind model image intake.
- [dsh-plugin-table-zoom](https://www.npmjs.com/package/dsh-plugin-table-zoom) · [GitHub](https://github.com/Pasumao/dsh-plugin-table-zoom) — floating window for long/wide markdown tables.
- [dsh-plugin-windows-guard](https://www.npmjs.com/package/dsh-plugin-windows-guard) · [GitHub](https://github.com/Pasumao/dsh-plugin-windows-guard) — Windows encoding/path/process guard skills and defenses.
- [dsh-plugin-context-trim](https://www.npmjs.com/package/dsh-plugin-context-trim) · [GitHub](https://github.com/Pasumao/dsh-plugin-context-trim) — per-session gating of plugin-contributed skills, tools, and prompt sections.
- [dsh-plugin-future-session](https://www.npmjs.com/package/dsh-plugin-future-session) · [GitHub](https://github.com/Pasumao/dsh-plugin-future-session) — tool calls forked to a future session that inherits the full context, returning only distilled conclusions.

## AI-assisted declaration

Code and docs were written with AI assistance (DeepSeek Harness coding agent) under
human review and on-device verification; `docs/banner.svg` is an AI-generated asset.
