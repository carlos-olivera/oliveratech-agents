# Contributing

[English](CONTRIBUTING.md) · [Español](CONTRIBUTING.es.md)

Thanks for your interest. These agents talk to real customers and sit next to a real money path, so the bar
for changes to guardrails, approvals, budgets and role permissions is deliberately high.

## Setup

```bash
pnpm install            # Node.js >= 20.19, pnpm as pinned in package.json (corepack enable)
cp .env.example .env    # never commit .env; it already points at the simulated platform
pnpm sim:server         # optional: simulated MCP platform with fake data on 127.0.0.1:8787
```

## Checks (must pass before a PR is merged)

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

`pnpm lint` runs eslint and `prettier --check`; `pnpm format` applies Prettier.

The test suite is **fully offline**: it uses a simulated platform (`src/sim/`) and a scripted model
(`test/support/`). No network, no OpenAI key, no platform tokens are needed — and tests must stay that way.

## Conventions

- **Money stays in the platform.** No tool call may carry amounts, prices, currencies, payment status or
  order states decided by a model. Agents only _request_ (quote, charge); the platform computes and writes.
- **Role allow-lists are deny by default.** A new tool needs an explicit permission in `src/config/roles.ts`,
  matching the platform's role list, and a test (`test/roles.test.ts` pins the lists).
- **Guardrails, approvals and budgets need tests**, including the failure paths (fail closed, escalate to a
  human).
- **No real data in fixtures, examples or docs**: no real names, phone numbers, e-mails, NIT/CI numbers,
  addresses, prices, tokens or API keys. Use obviously fictitious values (`ana@example.com`, `miempresa.com`,
  `NIT 1234567019`, `sim-token-…-000000`, `+591 70000000`).
- **No secrets anywhere in git.** Real values live in your secret manager or deployment environment.
- **Configuration figures belong in the environment.** Budgets and ad caps are read from env vars; code
  defaults are illustrative.
- Logs: pass identifiers and counts, never message text or personal data; the logger redacts, but do not
  rely on it.
- Spanish copy (prompts, drafts, docs) uses neutral Spanish with _tú_.
- TypeScript strict, ES modules, `import type` for types.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, `chore:`…).
- Simple flow, no CLA and no DCO sign-off required:
  1. Fork, create a branch, make focused commits.
  2. Open a PR describing the change, its risk (guardrails, approvals, budgets, permissions) and how it was
     tested.
  3. A maintainer reviews; CI must be green.

By contributing you agree that your contribution is licensed under the MIT License of this repository.

Questions and ideas: [Discussions](https://github.com/carlos-olivera/oliveratech-agents/discussions).
Security issues: do not open a PR or issue — see [SECURITY.md](SECURITY.md).
