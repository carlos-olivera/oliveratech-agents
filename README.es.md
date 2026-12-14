<p align="center">
  <img src="docs/assets/readme-banner.png" alt="oliveratech-agents — Siete agentes de IA, un contrato MCP, un directorio humano" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licencia: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-agents/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/carlos-olivera/oliveratech-agents/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-agents/stargazers"><img alt="Estrellas en GitHub" src="https://img.shields.io/github/stars/carlos-olivera/oliveratech-agents?style=flat"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-agents/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22"><img alt="Good first issues" src="https://img.shields.io/github/issues/carlos-olivera/oliveratech-agents/good%20first%20issue"></a>
  <a href="https://x.com/carlos_olivera"><img alt="X: @carlos_olivera" src="https://img.shields.io/badge/X-@carlos__olivera-000000?logo=x&logoColor=white"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>Español</strong>
</p>

# oliveratech-agents

**La capa de agentes de código abierto de Olivera Tech: siete agentes de IA, un contrato MCP, un directorio
humano.** Construido con el [OpenAI Agents SDK para TypeScript](https://github.com/openai/openai-agents-js),
este orquestador opera un negocio pequeño (licencias de Google Workspace para clientes en Bolivia) como
**cliente MCP** de su plataforma hermana. Cada agente tiene su propio token y una lista cerrada de
herramientas; el dinero, el cobro y la activación ocurren solo en el código de la plataforma; las personas
aprueban todo lo que compromete al negocio.

> **Se complementa con [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform): el servidor MCP, el CRM y el camino del dinero que operan estos agentes.**

## Qué lo hace distinto

|                                                        🧮 Camino del dinero determinista                                                         |                                                                          🔐 Lista cerrada de herramientas por rol                                                                           |                                                                       🧑‍⚖️ Aprobaciones humanas                                                                       |                                                                              ✂️ Presupuestos con corte duro                                                                              |                                                          🕶️ Logs que cuidan la privacidad                                                           |                                                                  🧪 Tests sin red                                                                  |
| :----------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------: |
| Precios, cobros, activación y libro contable viven en la **plataforma**. Los agentes solo _piden_; ninguna herramienta recibe montos ni estados. | Una identidad y un token por agente. La plataforma sirve solo las herramientas de ese rol y el cliente vuelve a filtrar (defensa en profundidad): un agente nunca ve una herramienta ajena. | Los mensajes riesgosos pausan la ejecución (aprobación de herramientas del SDK + `RunState` guardado) hasta que una persona aprueba o rechaza con `pnpm approvals`. | Límites de tokens y USD por ejecución y por día para cada rol. Al cruzar uno se corta la ejecución, la conversación pasa a una persona y queda registro. Modelo sin precio = no arranca. | Logs y trazas llevan ids y conteos, nunca el texto de los mensajes ni datos personales; redacción obligatoria y trazas del SDK sin datos sensibles. | Una plataforma simulada y un modelo con guion corren toda la suite sin red ni claves: handoffs, guardrails, aprobaciones, presupuestos, el worker. |

## Arquitectura

```mermaid
flowchart LR
  subgraph Canales[Canales]
    WA[Puente de WhatsApp]
    WEB[Chat y voz web]
  end
  subgraph Plataforma["oliveratech-platform (servidor MCP)"]
    GW[channel_gateway<br/>puente determinista, no LLM]
    MCP[POST /mcp<br/>un token por agente, deny by default]
    CORE[(CRM + KB)]
    MONEY[Camino del dinero en código:<br/>cotización, cobro QR, webhook firmado,<br/>activación, libro append-only]
    TASKS[Tareas del directorio<br/>escalamientos, borradores]
  end
  subgraph Agentes["oliveratech-agents (este repo)"]
    W[Worker<br/>cola + tareas programadas]
    A[attention<br/>triaje]
    S[sales]
    SP[support]
    SUP[ceo · finance_supervisor<br/>marketing · qa<br/>tareas programadas]
    G[Guardrails · presupuestos ·<br/>aprobaciones RunState]
  end
  BOARD[Directorio humano<br/>CLI de aprobaciones + tareas]

  WA & WEB --> GW --> MCP
  W --> A
  A -->|handoff| S
  A -->|handoff| SP
  S <-->|handoff| SP
  A & S & SP & SUP -->|MCP, token propio| MCP
  MCP --> CORE & MONEY & TASKS
  G -. aprobar / rechazar .- BOARD
  TASKS -. revisa .- BOARD
```

- **Camino del cliente**: `attention` hace el triaje de cada conversación y deriva a `sales` o `support`
  (también `sales` ↔ `support`). WhatsApp resuelve lo rápido; cotizar, comprar y los soportes largos pasan a
  la web con un enlace personal por conversación cada 24 h. Antes de cotizar, `sales` verifica el correo del
  cliente con un código de un solo uso que envía la plataforma (el agente nunca lo ve; solo el número de WhatsApp
  de la conversación no necesita código), y un dominio con registros de correo de Google pasa a revisión manual en
  vez de venderse ([docs/agentes.md](docs/agentes.md#verificación-de-contacto)).
- **Supervisión**: `ceo`, `finance_supervisor`, `marketing` y `qa` corren como tareas programadas (resumen
  diario, control financiero, revisión de calidad, hallazgos semanales). Las alarmas de uso de canales y el
  ciclo de captación son código, sin modelo.
- **Directorio humano**: aprueba o rechaza las ejecuciones en pausa con el CLI de aprobaciones y atiende las
  tareas que guarda la plataforma. Los agentes nunca aprueban, cobran, reembolsan ni activan nada.

Más en [docs/arquitectura.md](docs/arquitectura.md) y [docs/agentes.md](docs/agentes.md).

## Inicio rápido

Requisitos: Node.js ≥ 20.19 y pnpm (`corepack enable`).

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # todo sin red: sin conexión y sin clave de OpenAI
```

Habla con los agentes contra la plataforma simulada (datos falsos, mismo protocolo y nombres de herramientas):

```bash
cp .env.example .env    # ya apunta al simulador y sus tokens de prueba
pnpm sim:server         # http://127.0.0.1:8787/mcp
# en otra terminal (los agentes usan modelos de OpenAI: pon OPENAI_API_KEY en .env)
echo "Hola, quiero 3 licencias" | pnpm chat --conversation demo-1 --lead lead_demo-1 --thread thr_demo-1
# antes de cotizar, ventas envía un código al correo: el servidor simulado lo imprime ("[simulated inbox] …")
pnpm approvals list     # aprobaciones humanas pendientes
pnpm jobs run ceo-daily-digest
pnpm marketing status   # ciclo de captación: fase, bloqueos, borradores que esperan a una persona
```

`pnpm sim:server --leaky` simula un servidor mal configurado que lista todas las herramientas a todos los
tokens: sirve para ver que el filtro del cliente igual deja a cada agente solo con las suyas.

## Configuración

Todo sale de variables de entorno, validadas al arrancar con zod (`src/config/env.ts`); los errores nombran
la variable, nunca el valor. [`.env.example`](.env.example) las lista con comentarios:

- **Plataforma**: `OT_PLATFORM_MCP_URL` y un `OT_MCP_TOKEN_<ROL>` por agente (deben ser distintos).
- **Modelos**: `OPENAI_API_KEY`, `OT_MODEL_<ROL>`; cada modelo necesita su precio público de lista en
  `src/config/model-prices.ts`.
- **Presupuestos**: `OT_BUDGET_*` y `OT_BUDGET_<ROL>_*` (tokens y USD, por ejecución y por día). Los valores
  por defecto del código son **ilustrativos**: ajústalos a tu propio tráfico.
- **Pauta pagada**: bloqueada por defecto. `OT_AD_SPEND_CAP_USD` solo puede bajar el tope mensual permanente
  (`OT_AD_PERMANENT_CAP_USD`); el gasto se abre por tramos (`OT_AD_TRANCHE1_USD`, `OT_AD_TRANCHE`) y un
  guardián en código aplica reglas de pausa automática y alarmas al 50/80/100 % (umbrales con
  `OT_AD_POLICY_JSON`).
- **Borradores firmados**: `OT_OWNER_NAME` / `OT_OWNER_BIO` opcionales; sin ellas, los borradores dejan
  `{{marcadores}}` para que una persona los complete.
- **Operación**: `OT_AGENTS_ENABLED` (interruptor general), `OT_DATA_DIR`, `OT_WORKER_*`, `OT_LOG_LEVEL`.

## Despliegue

Un worker de larga duración (`pnpm build && pnpm start`) consume la cola de mensajería de la plataforma,
corre un turno por conversación pendiente, entrega la respuesta, corre las tareas de supervisión vencidas y
expone `GET /healthz`. Incluye Dockerfile y configuración de Railway; empieza con `OT_AGENTS_ENABLED=false`.
Guía paso a paso: [docs/deployment.md](docs/deployment.md).

## Documentación

Por ahora la documentación está en **español**, cada documento con un resumen breve en inglés al inicio.
Las traducciones son bienvenidas (mira los good first issues).

| Documento                                                | Contenido                                                      |
| -------------------------------------------------------- | -------------------------------------------------------------- |
| [docs/arquitectura.md](docs/arquitectura.md)             | Invariantes de diseño, conexión MCP por agente, worker, trazas |
| [docs/agentes.md](docs/agentes.md)                       | Cada agente, sus herramientas y handoffs; de WhatsApp a la web |
| [docs/supervision-humana.md](docs/supervision-humana.md) | Política de envío, flujo de aprobación, interruptor general    |
| [docs/captacion.md](docs/captacion.md)                   | Ciclo de captación: borradores con aprobación humana, guardas  |
| [docs/costos.md](docs/costos.md)                         | Servicios, precios públicos de lista, fórmula, presupuestos    |
| [docs/deployment.md](docs/deployment.md)                 | Docker, Railway, checklist de arranque, respaldos              |
| [docs/lecciones.md](docs/lecciones.md)                   | Lecciones para quien construya algo parecido                   |
| [CHANGELOG.md](CHANGELOG.md)                             | Registro de cambios                                            |
| [SECURITY.md](SECURITY.md)                               | Cómo reportar vulnerabilidades                                 |

## Contribuir

Issues y pull requests son bienvenidos: mira [CONTRIBUTING.es.md](CONTRIBUTING.es.md).

- 🌱 **Good first issues:** [ver la lista](https://github.com/carlos-olivera/oliveratech-agents/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
- 💬 **Discussions:** [súmate a la conversación](https://github.com/carlos-olivera/oliveratech-agents/discussions)
- 🔗 **Repo hermano:** [oliveratech-platform](https://github.com/carlos-olivera/oliveratech-platform)

<p align="center">
  <a href="https://github.com/carlos-olivera/oliveratech-agents/graphs/contributors"><img src="https://contrib.rocks/image?repo=carlos-olivera/oliveratech-agents" alt="Contribuidores"></a>
</p>

## Licencia

MIT © 2026 Olivera Tech. Ver [LICENSE](LICENSE).
