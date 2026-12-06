# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/);
versioning: [SemVer](https://semver.org/).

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
