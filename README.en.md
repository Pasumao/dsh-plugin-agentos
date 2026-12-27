<p align="center">
  <img src="docs/banner.svg" alt="dsh-plugin-agentos banner" width="100%">
</p>

# dsh-plugin-agentos

![License](https://img.shields.io/github/license/Pasumao/dsh-plugin-agentos)
![Stars](https://img.shields.io/github/stars/Pasumao/dsh-plugin-agentos?style=social)
![AI Assisted](https://img.shields.io/badge/AI-Assisted-8A2BE2)
![dsh](https://img.shields.io/badge/dsh-0.2.1--0.3.x-0969da?labelColor=161b22)
![tests](https://img.shields.io/badge/tests-933%20passing-2f6f4f?labelColor=161b22)
![Node](https://img.shields.io/badge/node-%E2%89%A521-0969da?labelColor=161b22)

[中文](./README.md) | [**English**](./README.en.md)

> **Take back control of when and who hits your model upstreams.**
> The host-side LLM scheduling gateway for DeepSeek Harness (dsh): concurrency
> semaphores + three-queue fair scheduling + transparent retries,
> plus a Windows-Task-Manager-style live panel and a **hybrid channel** that turns
> your configured dsh providers into schedulable upstreams.

Pure TypeScript: the gateway face has zero npm runtime dependencies (Node built-ins
only); the hybrid channel face depends solely on `@deepseek-ai/dsh-llm` (declared in
peerDependencies with the same range as engines.dsh, sharing the host instance at
runtime, fail-open when absent; devDependencies pin 0.3.0-rc.5 for build and tests).
Design doc [`DESIGN.md`](DESIGN.md) (v2.5,
the single source of semantic truth) · code map [`设计说明.md`](设计说明.md) ·
per-version history [`CHANGELOG.md`](CHANGELOG.md).

## Features

- **Scheduling kernel**: global concurrency semaphore + high/normal/batch three-queue
  DRR fair scheduling (starve-aging) + adaptive deadlines + watchdog; Gate1/Gate2
  transparent retries with three-state 429 coordination (absorb / park /
  pass-through, Retry-After first); AIMD adaptive capacity + circuit breaker +
  token-bucket RPM limiting; a 10-code error contract (HTTP status +
  `X-AgentOS-Error` header / fingerprint echo).
- **Hybrid channel**: one click imports your configured dsh model providers as
  schedulable upstreams — the model picker gains an "AgentOS 混合通道" group:
  `auto` = smart scheduling (least-loaded upstream, session binding TTL 6h),
  picking a specific model binds the session to that upstream; execution delegates
  in-process via `ctx.llm.stream`, reusing dsh's protocol/retry stack — **keys never
  leave dsh credentials** (this plugin never touches plaintext).
- **Task-manager panel**: a processor matrix where each core = one concurrency slot,
  utilization / tok/s rolling charts, queue depths, per-session ledger
  (in-flight / queued / tok/s), gateway on/off and submodule runtime switches.
- **Tool surface**: `console_*` async offloading + steer re-injection +
  AGENTS discipline section.
- **Three-tier short sessions & layered memory (execmem, v0.24.0 P1–P5)**: the
  `agentos_delegate` tool offloads mechanical, boundary-clear, zero-context tasks
  (find files / locate symbols / read a passage / verify a fact) to a **tier-3
  read-only short session**: the child inherits nothing (task ticket only), carries
  a read-only tool envelope (default `read`/`glob`/`grep`), and returns **only a
  memory capsule** (conclusion + evidence addresses + memory id) — the full
  retrieval transcript never enters the main session's context. Execution records
  and memory nodes persist in the `agentos_execmem` storage domain with boot
  reconciliation and idempotent settlement. **P2 tool surface, complete**:
  `memory_search`/`memory_read` (search addresses back + read full nodes,
  cross-root rejected; read has summary/detail/**transcript** depths — transcript
  reads a **bounded semantic-text window** of the source child session through the
  host's `ctx.sessionQuery`, and marks `transcript-missing` automatically when the
  original is gone) + `agentos_wait`/`agentos_cancel`/`agentos_status` (handle
  management for the delegate `wait:false` async mode: repeated waits return the
  same capsule, cancel disposes down the tree, status has single/list modes).
  **P3 L2 native fork**: `level=L2` = a **context-inheriting session** through the
  host's built-in `fork` subagent provider (inherits the main session's full context
  and tool surface — **no future-session plugin required**; AgentOS only reclaims the
  capsule, return-only by construction); `L1→L2→L3` nesting (root unchanged through
  nesting, fixed-depth gate, waiting_child lifecycle, nested memory links with
  restart rebuild). **P4 client projection**: the sidebar panel gains a
  "Tasks & Memory" tab (root selector / nested task tree / memory list / inline
  bounded transcript / cancel + open-session jump), plus presentation metadata on
  all six tools and three routes (tree/transcript/action, taskmgr-style auth).
  **P5 retention**: `execmem.transcriptRetentionDays` (default null = keep
  forever) — expired memories are lazily marked `transcript-expired` and refuse
  transcript verification (summaries kept). The
  master switch defaults to **off** (enable after live-fire acceptance — see Known
  limits). Design:
  [`docs/session-memory-master-design.md`](docs/session-memory-master-design.md) +
  DESIGN.md Part Ten §32.
- **Transparent egress**: only the upstreams you configure (see table below) — no
  telemetry, no version checks, no hardcoded third-party endpoints (grep-able in
  source); credential handling in [`SECURITY.md`](SECURITY.md).

<!-- Real-machine screenshots: drop same-named files into docs/screenshots/
<p align="center">
  <img src="docs/screenshots/01-taskmgr-overview.png" width="100%" alt="Task-manager panel overview">
  <img src="docs/screenshots/02-taskmgr-sessions.png" width="49%" alt="Session ledger">
  <img src="docs/screenshots/03-mix-selector.png" width="49%" alt="Hybrid channel in the model picker">
</p>
-->

## Install

- **Host requirement**: supported range **0.2.1-rc.3 ≤ dsh < 0.3.0, or dsh ≥
  0.3.0-rc.0** (the `engines.dsh` compatibility gate declares two explicit branches:
  the 0.2.x line keeps the originally verified range; the 0.3 line carries no upper
  bound — re-verified against 0.3.0-rc.5 with the full suite plus a read-only audit
  with zero hits, and with no official rc.5 guide written yet an upper bound would be
  false precision; tighten again if 0.4 proves breaking). The hybrid channel face
  depends on `@deepseek-ai/dsh-llm` via peerDependencies (range aligned with engines)
  + devDependencies (pinned 0.3.0-rc.5 for tests), sharing the host instance at
  runtime. The gateway face is verified on 0.2.0-rc.2, but installing on 0.2.0 is
  rejected by the compatibility gate and needs an explicit `allow-version` exemption.
- **Get the source**: `git clone https://github.com/Pasumao/dsh-plugin-agentos.git`; install from npm:
  `npm i dsh-plugin-agentos`. Mount the plugin via a profile `link:`/`file:` dependency, see below.
- **Plugin mount**: add the package to your profile dependencies, then add
  `"dsh-plugin-agentos"` to `dsh.profile.bundles` — the bundled `cordis.patch.yml`
  applies the mount config (neutral defaults + upstream example). Personal config
  goes in a **profile-level** `cordis.patch.yml` override entry:
  `- id: dsh-plugin-agentos` + `config:` (⚠️ whole-replace semantics, must spell out
  all needed keys). Never insert the same id again at profile level (double mount
  crashes the boot).
- **Standalone**: `DS_KEY=x node dist/gateway/index.js --config agentos.config.json`
  (bin `agentos-gateway` when globally installed; sample config = mock form).

### Install instructions for your coding agent

The default dsh workflow is letting an agent install plugins — paste this to your
coding agent:

```markdown
Read AGENTS.md at https://github.com/Pasumao/dsh-plugin-agentos and follow its
「安装与挂载」section to mount dsh-plugin-agentos into my dsh profile:
1. Check my dsh version is within 0.2.1-rc.3 ≤ dsh < 0.3.0 or ≥ 0.3.0-rc.0 (if not, promise gateway-face-only and explain);
2. Install the plugin as a link:/file: dependency into the profile node_modules,
   add "dsh-plugin-agentos" to dsh.profile.bundles (never insert the same id twice);
3. In the plugin dir run npm install && npm run build && npm run shellcheck until green;
4. After restarting dsh verify the「AgentOS」chip next to the chat input and the
   three-panel tabs;
5. Configure my model providers as schedulable upstreams (credentials via apiKeyEnv
   environment variable names, never plaintext; note it is resolved once from
   process.env at startup — dsh credential-store refs never resolve, and rotating
   a key requires a restart).
```

## Quick start (development)

```bash
npm install        # devDeps
npm run build      # tsc → dist/ (required after editing src/)
npm run selfcheck  # 15 offline contract assertions
npm run smoke      # 29 gateway integration assertions (embedded mock upstream)
npm run shellcheck # 21 plugin-shell host-integration assertions
node scripts/mix-shell-check.mjs  # 25 hybrid channel end-to-end assertions
npm run test:node  # full unit suite (81 files / 933 tests; tests/mix/ = 25)

# standalone gateway
DS_KEY=x node dist/gateway/index.js --config agentos.config.json
```

## Configuration essentials

| Key | Default | Notes |
|---|---|---|
| `upstreams.<alias>.apiKeyEnv` | — | **Environment variable name** (resolved once from `process.env` at startup, not via the dsh credential store — a credentials ref stored there never resolves; rotating a key requires a restart), **recommended**; inline `apiKey` is for local testing only (⚠️ persisted) |
| `gateway.concurrency` | 4 | Concurrency slots; **the critical resource = your upstream account's real concurrency cap** (hot-tunable via admin key) |
| `logDir` | unset = in-memory | Root dir for audit / ledger / override files |
| `execmem.enabled` | **false** | Tier-3 short-session master switch (v0.24.0) — set true after live-fire acceptance (G0 probe checklist L1–L10); while off, neither `agentos_delegate` nor the L3 preset is mounted (zero context cost) |

Full key surface: [`cordis.patch.yml`](cordis.patch.yml) header comments +
[`DESIGN.md`](DESIGN.md) §14. **Single-account discipline**: one upstream = one slot
per account (concurrency is a per-upstream semaphore; two aliases on one account add
up); high/normal/batch sub-queues live inside one alias, no second alias needed.

## Egress transparency

| Behavior | Target | Credentials |
|---|---|---|
| Scheduling forward (core) | **Only the upstream baseUrl you configure** | Credentials resolved at startup and sent with each request |
| Hybrid channel execution | **No egress** — in-process delegation through dsh's own provider stack | Keys stay in dsh credentials |
| Singleton probe / panel data / audit | 127.0.0.1 loopback + local log dir | None |

## Verified

- **933 tests / 81 files** green (v0.24.0 execmem batch +140, plus 1 discipline-section case), plus four assertion
  suites: selfcheck 15 + smoke 29 + shellcheck 21 + mix-shell-check 25;
- A real low-concurrency upstream account at 10-way concurrency exercised the full
  scheduling semantics: queuing / 429 absorption / AIMD shrink / pool migration /
  panel views;
- agentos-sim testbed E2-a semaphore scenario PASS: interactive-idle P95 added
  latency **193ms** (budget 2000ms).

## Known limits (honesty clauses)

- The hybrid channel face is verified on real dsh 0.2.1-rc.x and 0.2.2-rc.5
  desktops; 0.3.0-rc.5 is re-verified via build/full-suite plus a read-only audit
  with zero hits (desktop visual check pending) (gateway face verified on
  0.2.0-rc.2 — but installing on 0.2.0 is rejected by the engines compatibility
  gate and needs an explicit `allow-version` exemption).
- pi-ai direct providers don't send `x-agentos-session` yet ⇒ session-domain fairness
  degrades to identity-key granularity there (account-domain fairness unaffected).
- Two AgentOS instances on one profile share port 8391 and recognize each other as
  foreign; the later one refuses takeover and degrades with 503 (change `port` to
  co-exist).
- pnpm does not auto-refresh `file:` dependency copies: after rebuilding, delete the
  profile's `node_modules` copy and `pnpm install` again.
- **execmem (v0.24.0): P1 live-fire accepted, P2 fully delivered**: all desk probes
  passed (G0 report) and the real-host GUI acceptance ran (delegate → capsule,
  future-session not intercepting, memory/execution persisted, memory_search/read
  working end-to-end — see
  [`docs/execmem-gui-acceptance-2026-12-26.md`](docs/execmem-gui-acceptance-2026-12-26.md));
  P2-B added M2 seq-level evidence coordinates (captured at settlement), the
  transcript bounded-window read via `ctx.sessionQuery` (honest degradation when
  absent), lazy evidence-invalidation marking, and the async wait/cancel/status
  handle surface. **P3 delivered**: L2 native fork (host built-in `fork` provider, no
  future-session plugin needed) + L1→L2→L3 nesting (root inheritance, depth gate,
  waiting_child lifecycle, nested memory links with restart rebuild). **P4 data plane +
  panel tab delivered** (three routes / presentation metadata / "Tasks & Memory" tab:
  root selector, task tree, memory list, inline transcript, cancel, open-session
  jump); **P5 delivered** (transcriptRetentionDays lazy `transcript-expired`
  marking). **Still missing**: P4 deferred extras (toolview rows, L3 floating
  window), batched GUI acceptance (P3 nesting / P4 panel / P5 retention await live
  hosts). The master switch defaults to off; enable after mounting
  acceptance.
- More host-difference field notes (cordis 4 ctx proxy / dsh.client exports /
  Desktop webServer): [`docs/host-differences.md`](docs/host-differences.md).

## Docs

| Doc | Content |
|---|---|
| [`DESIGN.md`](DESIGN.md) | Design v2.5 — single source of semantic truth (§5 gateway / §14 config / §27 acceptance / §32 execmem) |
| [`设计说明.md`](设计说明.md) | Design ↔ code map |
| [`AGENTS.md`](AGENTS.md) | Repo manual for coding agents (build / self-check / mount / red lines) |
| [`CHANGELOG.md`](CHANGELOG.md) | Per-version history (what / why / how verified) |
| [`SECURITY.md`](SECURITY.md) | Credential & egress security notes |
| [`docs/session-memory-master-design.md`](docs/session-memory-master-design.md) | execmem master design (full rationale & acceptance path; review verdict merged into DESIGN.md §32) |
| [`docs/execmem-g0-probe-2026-12-26.md`](docs/execmem-g0-probe-2026-12-26.md) | execmem G0 probe report (desk verdicts + live-fire checklist L1–L10) |
| [`docs/host-differences.md`](docs/host-differences.md) | Host-difference field notes |

## Related plugins

This plugin is the host-side scheduling gateway of the DeepSeek Harness (dsh)
ecosystem. It has **no dependency on, and no conflict with**, the following published
plugins — they solve notifications, dev knowledge, images, tables, Windows pitfalls
and session gating, while this plugin owns the LLM request scheduling layer. All
published by GitHub user [Pasumao](https://github.com/Pasumao):

- [dsh-notify](https://www.npmjs.com/package/dsh-notify) · [GitHub](https://github.com/Pasumao/dsh-plugin-notify) — Windows toast when the agent stops running (finished / aborted / error / waiting for choice / session closed).
- [dsh-plugin-dev-kb](https://www.npmjs.com/package/dsh-plugin-dev-kb) · [GitHub](https://github.com/Pasumao/dsh-plugin-dev-kb) — plugin dev knowledge base: full Markdown mirror of the official dsh docs site + repo references + search index.
- [dsh-plugin-image-tools](https://www.npmjs.com/package/dsh-plugin-image-tools) · [GitHub](https://github.com/Pasumao/dsh-plugin-image-tools) — image toolkit: ask_user_choice cards / show_images inline / save_received_images.
- [dsh-plugin-table-zoom](https://www.npmjs.com/package/dsh-plugin-table-zoom) · [GitHub](https://github.com/Pasumao/dsh-plugin-table-zoom) — table zoom popup: draggable, resizable, zoomable floating window for long/wide markdown tables.
- [dsh-plugin-windows-guard](https://www.npmjs.com/package/dsh-plugin-windows-guard) · [GitHub](https://github.com/Pasumao/dsh-plugin-windows-guard) — Windows guard: encoding/path/process skills + mojibake detection, dangerous-command interception, encoding diagnostics.
- [dsh-plugin-context-trim](https://www.npmjs.com/package/dsh-plugin-context-trim) · [GitHub](https://github.com/Pasumao/dsh-plugin-context-trim) — per-session gating of plugin-contributed skills, tools and system-prompt sections.
- [dsh-plugin-future-session](https://www.npmjs.com/package/dsh-plugin-future-session) · [GitHub](https://github.com/Pasumao/dsh-plugin-future-session) — reality/future sessions: fork tool-call chains into a future session, return distilled conclusions, live transcript sync.

---

Code and docs are AI-assisted (DeepSeek Harness coding agent), human-reviewed and
verified on real machines (design decisions and per-version acceptance records in
[`DESIGN.md`](DESIGN.md) and [`CHANGELOG.md`](CHANGELOG.md)); `docs/banner.svg` is
AI-generated artwork.
