# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/);
versioning: [SemVer](https://semver.org/).

## [Unreleased]

### Changed

- WhatsApp `sales` prompt aligned with the web agent purchase flow, as separate mandatory steps: conditions →
  quote summary → admin email (own message, verbatim text, must end in `@{dominio}`, read-back, then
  `confirm_provisioning_data` with `domain` + `adminEmail`; real error reasons from `details.problems`) →
  invoice (own message, verbatim question, `set_billing_details` only after the customer answers;
  `invoice_requested=false` for no invoice; `accept_activation_notice` after an explicit yes for
  `pending_balance`) → charge. Provisioning data now comes BEFORE the charge.
- QR failures follow `error.details` (`customer_message` word for word, `next_step`, `retryable`): retry with the
  same `quote_id` only after the customer agrees, escalate only if the customer chooses a person after the
  second failure; fallback text when there are no details. AI-assistant disclosure only in the first message
  or when resuming.
- Allow-list: `get_billing_details`, `set_billing_details` and `accept_activation_notice` for `sales` (25),
  with minimal simulated-platform handlers. They need no human approval.

## [0.4.0] - 2026-12-06

Stacked on 0.3.0 (WhatsApp handoff). Works against the current platform; `get_acquisition_funnel`
(UTM attribution) is optional and the evaluation says so when it is missing.

### Added

- Acquisition cycle 1 (`src/marketing/`, docs in `docs/captacion.md`): a 28-day state machine
  (niche → strategy → material → ads → execute/review → evaluate → restart) persisted in
  `<OT_DATA_DIR>/marketing/`, run by three code-only jobs (no model, role budgets unchanged):
  `marketing-cycle` (daily 08:00 La Paz), `marketing-ad-guardian` (hourly) and
  `marketing-weekly-evaluation` (Monday 09:00 La Paz, joins the CEO digest).
- Draft generation (never posted, sent or paid by code): Google Ads search campaign structure and RSA copy,
  LinkedIn posts, outreach and interview invitations, interview script and a UTM table. Lint gate (Google
  brand rules, no ElevenLabs grant / Kaia Pay / Pay-Bo, prices only from `get_prices`, hola@ + web chat as
  the only contact, UTM on every link), human-only approval through `pnpm marketing`.
- UTM link builder and convention (`pnpm marketing utm`, `src/marketing/utm.ts`), UTM-only attribution.
- Ad guardrails in code: permanent USD 50/month cap, tranche gating (30 → 50), daily budget at 60 % of the
  daily cap with a 1.25× hard stop, 10 % FX/card buffer, auto-pause rules (CPC, cost per chat, CPL, CAC, no
  chats, policy disapproval, broken tracking, ledger drift, payment failure), 50/80/100 % alarms, weekly
  reallocation ≤ 20 %. `GuardedAds` exposes only snapshot/pause/resume/setDailyBudget. No Google Ads adapter
  is included: zero ads-API calls today.
- Optional read-only platform tool contract `get_acquisition_funnel` for `marketing` and `ceo` (sim included).
- Jobs: `every: 'hourly'` and a fixed `at` slot (La Paz time) in job definitions.
- Env: `OT_AD_TRANCHE`, `OT_AD_CAC_MAX_USD`, `OT_LINKEDIN_POSTS_PER_WEEK`, `OT_GOOGLE_ADS_*` (presence only).

### Changed

- Allow-lists: `get_acquisition_funnel` for `marketing` (12) and `ceo` (15).

## [0.3.0] - 2026-12-06

Requires oliveratech-platform with `create_handoff_link` and `get_channel_usage` for the new features;
against an older platform both degrade gracefully (tools are discovered over MCP).

### Added

- WhatsApp → web handoff: in WhatsApp threads, `attention` (and `sales` / `support` when it saves many
  messages) sends ONE personal web link (`create_handoff_link`) in the same reply when the conversation
  moves to quoting, purchasing, confirming data or long support. Customers who stay on WhatsApp keep being
  served there as before.
- Deterministic voice-note reply in the worker: a batch of only audio messages is answered by code (no
  model, no transcription) with a fixed text and the web link (`reason=voice_note`), at most one link per
  thread every 24 h (outbound messages + worker ledger); otherwise a fixed text without a link.
- Run context tells customer agents whether the handoff is available and whether a link was already sent
  in the last 24 h (`enlace_web`, `enlace_web_ya_enviado_24h`).
- Job `channel-usage-alarms` (role `ceo`, daily): code-only job (new job kind, no model, no budget) that
  formats `get_channel_usage` alarms (🟢/🟡/🔴) into the digest, adds a weekly report on Mondays
  (America/La_Paz), opens one board task per critical alarm per month via `escalate_to_human`, and writes
  "métrica no disponible" when the tool is missing. Small job state in `<OT_DATA_DIR>/jobs-state.json`.
- Simulated platform: `create_handoff_link` (single active link, 5 per thread per 24 h, `rate_limited`),
  `get_channel_usage` with fake figures, and `omitTools` to simulate an older platform.

### Changed

- Allow-lists: `create_handoff_link` for `attention` (19), `sales` (22), `support` (18);
  `get_channel_usage` for `ceo` (14), `finance_supervisor` (10), `qa` (8).
- `WorkerSession` gains `hasTool`; `Orchestrator` gains `hasTool` and `runCodeJob`; `TurnResult` gains
  `handoffLinkSent`; ledger entries record `threadId` and `handoffAt` (no customer data).

## 0.2.1

- Fix: the container could not write to a root-owned volume (`OT_DATA_DIR is not writable…` crash loop on Railway). New `docker/entrypoint.sh` fixes the ownership of `OT_DATA_DIR` and drops privileges to `node` before running the worker.

## [0.2.0] - 2026-12-06

### Added

- Long-running worker (`pnpm worker`, `pnpm start` → `node dist/cli/worker.js`): polls the platform's
  messaging work queue through the `attention` identity, runs one orchestrator turn per pending
  conversation (oldest first, sequential), delivers the reply with `send_message` in the inbound thread
  (unless the agent already sent one; same approval policy; never outside the channel window) and marks
  the work item handled. Pending human approvals leave the item open without re-running or re-escalating.
- Worker robustness: processed-ledger under `<OT_DATA_DIR>/worker/` (atomic JSON) so a crash never makes
  the agent answer the same messages twice; exponential backoff with jitter (5 s → 5 min) and reconnection
  on platform errors; poison items escalated and marked handled after 3 failures; graceful shutdown on
  SIGTERM/SIGINT; kill switch honoured without calling the model or marking anything.
- `GET /healthz` on `PORT` with counters only (no conversation data).
- Scheduled jobs inside the worker every `OT_WORKER_JOBS_CHECK_MINUTES`; job running refactored into
  `src/jobs/runner.ts`, shared with `pnpm jobs`.
- New variables: `OT_WORKER_POLL_SECONDS`, `OT_WORKER_IDLE_POLL_SECONDS`, `OT_WORKER_MAX_ITEMS_PER_CYCLE`,
  `OT_WORKER_JOBS_CHECK_MINUTES`, `PORT`.
- `Dockerfile` (multi-stage, production dependencies only, non-root), `.dockerignore`, `railway.json`
  (healthcheck, restart on failure, one replica) and `docs/deployment.md`.
- Simulated platform: messaging work queue (`list_pending_conversations`, `read_conversation`,
  `mark_conversation_handled`) with fake threads.

### Changed

- Default daily budget per agent: USD 0.25 (was 1.00); per-run stays USD 0.05. Seven agents at their cap
  every day stay under ≈ USD 52.5 per month of model spend.
- `attention` allow-list mirrors the platform's messaging work-queue tools (15 → 18). They are code-only:
  never offered to the model and never subject to human approval.
- `OT_PLATFORM_MCP_URL` also accepts plain `http` for Railway private hostnames (`<service>.railway.internal`).
- Turn logs record character counts instead of (redacted) message text.
- `TurnResult.messageSent` tells channel bridges whether an agent already sent a message in that turn.

## [0.1.0] - 2026-12-05

### Added

- Orchestrator on the OpenAI Agents SDK for TypeScript (`@openai/agents` 0.23.1) acting as MCP client of
  oliveratech-platform: one Streamable HTTP connection and bearer token per agent role, plus a client-side
  static tool allow-list mirroring the platform's `ROLE_TOOLS`.
- Customer-path agents (attention → sales | support, sales ↔ support) and supervisory agents (ceo,
  finance_supervisor, marketing, qa) run by scheduled jobs; Spanish instructions per role.
- Human in the loop: SDK tool approval (`needsApproval` → interruption → approve/reject → resume from
  `RunState`), pending approvals persisted behind an interface (file and memory adapters) and a CLI.
- Guardrails: no invented prices/deadlines, no secrets (input, output, tool args and results), PII
  minimization and redaction, never "paid/active" without `get_order_status` proof; ad-spend cap (default 0).
- Per-agent budgets (tokens and USD, per run and per day) with hard cut, escalation and logging; public
  model price table.
- Structured JSON logger with redaction; SDK tracing on by default without sensitive data.
- Simulated platform (MCP SDK, fake data) for local runs and tests; scripted fake model; offline test suite.
- CLIs: one conversation turn from stdin, scheduled jobs runner, pending-approvals manager, local simulated server.
- Public docs (Spanish with English summaries): architecture, agents, human supervision, costs, lessons.
