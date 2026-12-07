# oliveratech-agents

> **English summary.** The agentic core of Olivera Tech, a small business (Google Workspace licenses for
> customers in Bolivia, priced in Bs) **operated 100% by AI agents, orchestrated and supervised by Carlos
> Olivera Terrazas**. This repository is the orchestrator, built on the OpenAI Agents SDK for TypeScript.
> It runs every operation as an **MCP client** of
> [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform): one connection and one
> bearer token per agent role, a client-side tool allow-list per role, human approval (SDK tool approval +
> `RunState`) for risky messages, output guardrails against invented prices/deadlines and false
> "paid/active" claims, per-agent budgets with a hard cut, and privacy-preserving logs and traces. Money,
> charging, activation and ledger entries happen **only in platform code**; agents can only _request_.
> WhatsApp handles quick questions; quoting, purchasing, long support and voice notes continue on the web
> through one personal handoff link per conversation per 24 h, and a deterministic daily job turns the
> platform's channel-usage alarms into the supervisor digest.
> A long-running worker consumes the platform's messaging work queue and runs scheduled jobs; it ships
> with a Dockerfile and Railway config ([docs/deployment.md](docs/deployment.md)). Tests run fully offline
> (simulated MCP server + scripted model). MIT licensed.

Núcleo agéntico de **Olivera Tech**: un negocio pequeño (licencias de Google Workspace para clientes en
Bolivia, con precios en Bs) **operado 100% por agentes de IA, orquestados y supervisados por Carlos Olivera
Terrazas**.

Este repositorio es el **orquestador**, construido con el
[OpenAI Agents SDK para TypeScript](https://github.com/openai/openai-agents-js) (`@openai/agents`). Opera
todo conectándose como **cliente MCP** al servidor de
[oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform), que es el dueño del CRM,
la base de conocimiento y el camino del dinero.

## Ideas centrales

1. **MCP es la única interfaz operativa.** No hay backoffice: agentes y canales son clientes del mismo
   servidor MCP.
2. **Un agente dueño por función**, por rol: `attention`, `sales`, `support` (camino del cliente) y
   `ceo`, `finance_supervisor`, `marketing`, `qa` (supervisión, en tareas programadas). El rol
   `channel_gateway` de la plataforma **no es un agente de IA**: es el puente determinista de los canales.
3. **El dinero lo decide el código, nunca un LLM.** Los agentes solo _piden_ (`create_quote`,
   `issue_charge`…); la plataforma valida, calcula y escribe. Ninguna herramienta recibe montos ni estados.
4. **Nunca "pagado" ni "activo" sin prueba** de `get_order_status` (además, un guardrail de salida lo
   bloquea).
5. **Personas en el circuito**: envío automático dentro de una conversación iniciada por el cliente y para
   plantillas transaccionales; **aprobación humana** para salientes sin opt-in, marketing, condiciones
   nuevas o reclamos con dinero.
6. **Sin pauta pagada hasta que Carlos la libere**: el agente de marketing no tiene herramientas de anuncios y un
   tope de gasto (por defecto 0) bloquea por código cualquier intento. El ciclo de captación solo prepara
   **borradores** para aprobación humana y, cuando existan cuenta, pago, textos aprobados y tramo liberado, un
   guardián en código mantiene el gasto dentro de USD 50 al mes ([docs/captacion.md](docs/captacion.md)).
7. **WhatsApp para lo rápido, la web para lo largo**: por WhatsApp se resuelve en pocos mensajes; para
   cotizar, comprar, confirmar datos, soportes largos o notas de voz se envía **un** enlace personal a la
   web (chat y voz), como mucho uno por conversación cada 24 horas. Quien prefiere seguir por WhatsApp
   sigue atendido. Detalle en [docs/agentes.md](docs/agentes.md#de-whatsapp-a-la-web).

## Arquitectura

```mermaid
flowchart LR
  subgraph Canales
    C1[Chat y voz web]
    C2[Mensajería]
  end
  GW[channel_gateway<br/>puente determinista, no LLM]
  subgraph Plataforma["oliveratech-platform (servidor MCP)"]
    MCP[POST /mcp<br/>token por agente, deny by default]
    CRM[(CRM + KB)]
    MONEY[Camino del dinero en código:<br/>cotización, QR, webhook de pago,<br/>activación, libro append-only]
    BOARD[Tareas del directorio<br/>borradores, escalamientos]
  end
  subgraph Orquestador["oliveratech-agents (este repo)"]
    A[attention] -->|handoff| S[sales]
    A -->|handoff| SP[support]
    S <-->|handoff| SP
    SUP[ceo · finance_supervisor<br/>marketing · qa<br/>tareas programadas]
    G[Guardrails · presupuestos ·<br/>aprobaciones RunState]
  end
  H[Humano: Carlos Olivera Terrazas<br/>CLI de aprobaciones + tablero]
  PSP[Proveedor de pagos] -->|webhook firmado| MONEY
  C1 & C2 --> GW --> MCP
  A & S & SP & SUP -->|MCP, un token por rol| MCP
  MCP --> CRM & MONEY & BOARD
  G -. aprobar / rechazar .- H
  BOARD -. revisa .- H
```

Detalle en [docs/arquitectura.md](docs/arquitectura.md). Agentes, herramientas y handoffs en
[docs/agentes.md](docs/agentes.md). Supervisión humana en
[docs/supervision-humana.md](docs/supervision-humana.md). Costos en [docs/costos.md](docs/costos.md).
Lecciones para quien construya algo parecido en [docs/lecciones.md](docs/lecciones.md). Despliegue del
worker (Docker, Railway) en [docs/deployment.md](docs/deployment.md).

## Correrlo localmente

Requisitos: Node ≥ 20.19 y pnpm (`corepack enable`).

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # todo offline: sin red, sin clave de OpenAI
```

### Contra el servidor simulado

El simulador habla el mismo protocolo que la plataforma (Streamable HTTP, token por agente, mismos
nombres de herramientas) con **datos falsos**. No implementa precios, pagos ni activación reales.

```bash
cp .env.example .env              # ya apunta al simulador con sus tokens de prueba
pnpm sim:server                   # http://127.0.0.1:8787/mcp
# en otra terminal (los agentes usan modelos de OpenAI: pon OPENAI_API_KEY en .env)
echo "Hola, quiero 3 licencias" | pnpm chat --conversation demo-1 --lead lead_demo-1 --thread thr_demo-1
pnpm approvals list               # aprobaciones pendientes
pnpm jobs run ceo-daily-digest    # resumen diario del agente CEO
pnpm jobs run channel-usage-alarms  # alarmas de uso de canales (código, sin modelo)
pnpm marketing status               # ciclo de captación: fase, bloqueos, qué falta para la pauta
pnpm marketing list                 # borradores pendientes de aprobación humana
```

`pnpm sim:server --leaky` simula un servidor mal configurado que lista todas las herramientas a todos los
tokens: sirve para ver que el filtro del cliente igual deja a cada agente solo con las suyas.

### Contra una plataforma real

1. Despliega [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform) (ver su
   `docs/deployment.md`) y crea **una identidad por rol** (`pnpm board create-agent <nombre> <rol>`).
2. En `.env`: `OT_PLATFORM_MCP_URL=https://<tu-plataforma>/mcp`, un `OT_MCP_TOKEN_<ROL>` distinto por
   agente y `OPENAI_API_KEY`. Guarda los secretos en tu gestor de secretos, nunca en git.
3. Corre el **worker** (`pnpm worker`; en producción `pnpm build && pnpm start`): consume la cola de
   mensajería de la plataforma, corre un turno por conversación pendiente, entrega la respuesta y marca el
   ítem como atendido. También corre las tareas de supervisión vencidas y expone `GET /healthz`. Empieza
   con `OT_AGENTS_ENABLED=false`. Guía completa en [docs/deployment.md](docs/deployment.md).
4. Alternativa para las tareas: `OT_WORKER_JOBS_CHECK_MINUTES=0` y `pnpm jobs run-due` desde cron.

## Qué es real y qué es simulado

| Pieza                                                                                       | Estado                                                                                 |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Orquestador, handoffs, guardrails, aprobaciones con `RunState`, presupuestos, logs y trazas | Real (este repo)                                                                       |
| Conexión MCP por agente con su token y allow-list                                           | Real; probado contra el simulador                                                      |
| Servidor MCP de la plataforma, CRM, camino del dinero                                       | Real en [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform) |
| `src/sim/` (servidor simulado) y `test/support/` (modelo con guion)                         | Simulados, solo para desarrollo y tests                                                |
| Puente de canales (chat/voz web, mensajería)                                                | En la plataforma; aquí el CLI de un turno                                              |
| Worker de la cola de mensajería, tareas programadas, `/healthz`, Docker y Railway           | Real (este repo); probado contra el simulador                                          |

## Estructura

```
src/
  agents/        prompts en español, grafo de agentes y handoffs, contexto de ejecución
  approvals/     política de aprobación humana y almacén de pendientes (archivo / memoria)
  budget/        presupuestos por agente con corte duro
  config/        variables de entorno (zod), roles y allow-list, tabla de precios de modelos
  guardrails/    detectores y guardrails del SDK (entrada, salida, herramientas)
  mcp/           conexión MCP por rol
  observability/ logger JSON con redacción
  jobs/          tareas de supervisión y su ejecutor (CLI y worker)
  sim/           plataforma simulada (datos falsos)
  worker/        worker de larga duración: cola de mensajería, idempotencia, backoff, salud
  cli/           chat, jobs, approvals, worker, sim-server
  orchestrator.ts, bootstrap.ts
test/            suite offline (vitest)
docs/            documentación pública
```

## Licencia

MIT © 2026 Carlos Olivera Terrazas. Ver [LICENSE](LICENSE).
