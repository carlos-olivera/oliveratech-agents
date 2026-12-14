<p align="center">
  <img src="docs/assets/readme-banner.png" alt="oliveratech-agents — Seven AI agents, one MCP contract, a human board" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-agents/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/carlos-olivera/oliveratech-agents/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-agents/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/carlos-olivera/oliveratech-agents?style=flat"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-agents/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22"><img alt="Good first issues" src="https://img.shields.io/github/issues/carlos-olivera/oliveratech-agents/good%20first%20issue"></a>
  <a href="https://x.com/carlos_olivera"><img alt="X: @carlos_olivera" src="https://img.shields.io/badge/X-@carlos__olivera-000000?logo=x&logoColor=white"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.es.md">Español</a>
</p>

# oliveratech-agents

**The open-source agent layer of Olivera Tech: seven AI agents, one MCP contract, a human board.** Built
on the [OpenAI Agents SDK for TypeScript](https://github.com/openai/openai-agents-js), this orchestrator runs
a small business (Google Workspace licences for customers in Bolivia) as an **MCP client** of its sister
platform. Each agent has its own bearer token and a closed tool list; money, charging and activation happen
only in platform code; people approve whatever commits the business.

> **Pairs with [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform) — the MCP server, CRM and money path these agents operate.**

## Why it's different

|                                                     🧮 Deterministic money path                                                     |                                                                       🔐 Closed tool list per role                                                                        |                                                                 🧑‍⚖️ Human approvals                                                                 |                                                                ✂️ Budgets with a hard cut                                                                 |                                                       🕶️ Privacy-preserving logs                                                        |                                                                 🧪 Offline tests                                                                 |
| :---------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------: | :----------------------------------------------------------------------------------------------------------------------------------------------: |
| Prices, charges, activation and the ledger live in the **platform**. Agents can only _request_; no tool takes an amount or a state. | One identity and one token per agent. The platform serves only that role's tools, and the client filters again (defense in depth), so an agent never sees a foreign tool. | Risky messages pause the run (SDK tool approval + persisted `RunState`) until a person approves or rejects with `pnpm approvals`; then it resumes. | Per-run and per-day token/USD limits per role. Crossing one stops the run, hands the conversation to a human and logs it. Unknown model price = no start. | Logs and traces carry ids and counts, never message text or personal data; mandatory redaction and SDK tracing with sensitive data off. | A simulated platform and a scripted model run the whole suite without network or API keys: handoffs, guardrails, approvals, budgets, the worker. |

## Architecture

```mermaid
flowchart LR
  subgraph Channels[Channels]
    WA[WhatsApp bridge]
    WEB[Web chat and voice]
  end
  subgraph Platform["oliveratech-platform (MCP server)"]
    GW[channel_gateway<br/>deterministic bridge, not an LLM]
    MCP[POST /mcp<br/>one token per agent, deny by default]
    CORE[(CRM + KB)]
    MONEY[Money path in code:<br/>quote, QR charge, signed webhook,<br/>activation, append-only ledger]
    TASKS[Board tasks<br/>escalations, drafts]
  end
  subgraph Agents["oliveratech-agents (this repo)"]
    W[Worker<br/>queue polling + scheduled jobs]
    A[attention<br/>triage]
    S[sales]
    SP[support]
    SUP[ceo · finance_supervisor<br/>marketing · qa<br/>scheduled jobs]
    G[Guardrails · budgets ·<br/>approvals RunState]
  end
  BOARD[Human board<br/>approvals CLI + board tasks]

  WA & WEB --> GW --> MCP
  W --> A
  A -->|handoff| S
  A -->|handoff| SP
  S <-->|handoff| SP
  A & S & SP & SUP -->|MCP, own bearer token| MCP
  MCP --> CORE & MONEY & TASKS
  G -. approve / reject .- BOARD
  TASKS -. review .- BOARD
```

- **Customer path** — `attention` triages every conversation and hands off to `sales` or `support`
  (`sales` ↔ `support` too). WhatsApp handles quick questions; quoting, buying and long support move to the
  web through one personal handoff link per conversation per 24 h. Before any quote, `sales` verifies the
  customer's e-mail with a one-time code the platform sends (the agent never sees it; only the WhatsApp number of
  the conversation needs no code), and a domain with Google mail records goes to a manual review instead of a
  sale ([docs/agentes.md](docs/agentes.md#verificación-de-contacto)).
- **Supervision** — `ceo`, `finance_supervisor`, `marketing` and `qa` run as scheduled jobs (daily digest,
  finance check, QA review, weekly insights). Channel-usage alarms and the acquisition cycle are plain code,
  no model.
- **Human board** — approves or rejects paused runs with the approvals CLI and works the board tasks the
  platform keeps. Agents never approve, pay, refund or activate anything.

More in [docs/arquitectura.md](docs/arquitectura.md) and [docs/agentes.md](docs/agentes.md).

## Quick start

Requirements: Node.js ≥ 20.19 and pnpm (`corepack enable`).

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # fully offline: no network, no OpenAI key
```

Talk to the agents against the simulated platform (fake data, same protocol and tool names):

```bash
cp .env.example .env    # already points at the simulator and its test tokens
pnpm sim:server         # http://127.0.0.1:8787/mcp
# in another terminal (agents call OpenAI models: set OPENAI_API_KEY in .env)
echo "Hola, quiero 3 licencias" | pnpm chat --conversation demo-1 --lead lead_demo-1 --thread thr_demo-1
# before quoting, sales sends an e-mail code: the sim server prints it ("[simulated inbox] …")
pnpm approvals list     # pending human approvals
pnpm jobs run ceo-daily-digest
pnpm marketing status   # acquisition cycle: phase, blockers, drafts waiting for a human
```

`pnpm sim:server --leaky` simulates a misconfigured server that lists every tool to every token, so you
can watch the client-side filter keep each agent to its own tools.

## Configuration

Everything comes from environment variables, validated at startup with zod (`src/config/env.ts`); errors
name variables, never values. [`.env.example`](.env.example) lists them with comments:

- **Platform** — `OT_PLATFORM_MCP_URL` and one `OT_MCP_TOKEN_<ROLE>` per agent (tokens must differ).
- **Models** — `OPENAI_API_KEY`, `OT_MODEL_<ROLE>`; every model must have a public list price in
  `src/config/model-prices.ts`.
- **Budgets** — `OT_BUDGET_*` and `OT_BUDGET_<ROLE>_*` (tokens and USD, per run and per day). The code
  defaults are **illustrative**: size them for your own traffic.
- **Paid ads** — blocked by default. `OT_AD_SPEND_CAP_USD` can only lower the permanent monthly ceiling
  (`OT_AD_PERMANENT_CAP_USD`); spend opens in tranches (`OT_AD_TRANCHE1_USD`, `OT_AD_TRANCHE`) and a code
  guardian applies auto-pause rules and 50/80/100 % alarms (thresholds via `OT_AD_POLICY_JSON`).
- **Signed drafts** — optional `OT_OWNER_NAME` / `OT_OWNER_BIO`; when unset, drafts keep
  `{{placeholders}}` for a human to fill in.
- **Operations** — `OT_AGENTS_ENABLED` (kill switch), `OT_DATA_DIR`, `OT_WORKER_*`, `OT_LOG_LEVEL`.

## Deployment

A long-running worker (`pnpm build && pnpm start`) consumes the platform's messaging work queue, runs one
turn per pending conversation, delivers the reply, runs due supervisory jobs and exposes `GET /healthz`.
It ships with a Dockerfile and Railway config; start with `OT_AGENTS_ENABLED=false`. Step-by-step guide:
[docs/deployment.md](docs/deployment.md).

## Documentation

The docs are currently in **Spanish**, each with a short English summary at the top. Translations are
welcome (see the good first issues).

| Document                                                 | Contents                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------ |
| [docs/arquitectura.md](docs/arquitectura.md)             | Design invariants, MCP connection per agent, worker, traces  |
| [docs/agentes.md](docs/agentes.md)                       | Each agent, its tools and handoffs; WhatsApp → web           |
| [docs/supervision-humana.md](docs/supervision-humana.md) | Send policy, approval flow, kill switch                      |
| [docs/captacion.md](docs/captacion.md)                   | Acquisition cycle: drafts with human approval, ad guardrails |
| [docs/costos.md](docs/costos.md)                         | Services, public list prices, cost formula, budget mechanism |
| [docs/deployment.md](docs/deployment.md)                 | Docker, Railway, first start checklist, backups              |
| [docs/lecciones.md](docs/lecciones.md)                   | Lessons for anyone building something similar                |
| [CHANGELOG.md](CHANGELOG.md)                             | Changelog                                                    |
| [SECURITY.md](SECURITY.md)                               | How to report vulnerabilities                                |

## Contribute

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

- 🌱 **Good first issues:** [browse the list](https://github.com/carlos-olivera/oliveratech-agents/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
- 💬 **Discussions:** [join the conversation](https://github.com/carlos-olivera/oliveratech-agents/discussions)
- 🔗 **Sister repo:** [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform)

<p align="center">
  <a href="https://github.com/carlos-olivera/oliveratech-agents/graphs/contributors"><img src="https://contrib.rocks/image?repo=carlos-olivera/oliveratech-agents" alt="Contributors"></a>
</p>

## License

MIT © 2026 Olivera Tech. See [LICENSE](LICENSE).
