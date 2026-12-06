# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/);
versioning: [SemVer](https://semver.org/).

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
