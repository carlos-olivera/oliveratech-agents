# Contribuir / Contributing

> **English summary.** Node ≥ 20.19 + pnpm. Run `pnpm install && pnpm lint && pnpm typecheck && pnpm test`
> (fully offline). Keep the design invariants in `docs/arquitectura.md`; changes that touch money,
> approvals, roles or guardrails need tests. Never commit secrets or real customer data.

1. Node ≥ 20.19 y pnpm (`corepack enable`).
2. `pnpm install && pnpm lint && pnpm typecheck && pnpm test` — todo corre **sin red**: servidor MCP
   simulado en proceso y un modelo con guion (sin clave de OpenAI).
3. Respeta los invariantes de [docs/arquitectura.md](docs/arquitectura.md). Si un cambio toca dinero,
   aprobaciones, roles, presupuestos o guardrails, agrega tests.
4. Si cambia la lista de herramientas por rol en la plataforma, actualiza `src/config/roles.ts` **y** el
   test que la fija (`test/roles.test.ts`).
5. Precios de modelos: actualiza `src/config/model-prices.ts` con fecha y fuente.
6. Nunca subas secretos, `.env`, contenido de `data/` ni datos reales de clientes. En tests, arma los
   valores con forma de clave en tiempo de ejecución (ver `test/guardrails.test.ts`).
7. Commits pequeños y descriptivos; actualiza `CHANGELOG.md`.
