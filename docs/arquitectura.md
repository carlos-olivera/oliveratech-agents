# Arquitectura

> **English summary.** The orchestrator is an MCP client. Each LLM agent role opens its own Streamable
> HTTP connection to the platform with its own bearer token; the platform lists and executes only that
> role's tools (authority), and the client applies the same allow-list again (defense in depth). Agents
> never compute money or state: tools take no amounts, and payment/activation/ledger live in platform
> code. Every model call goes through a budget wrapper; every tool result is recorded as run evidence for
> the output guardrails; risky tool calls pause the run (SDK approvals) until a human decides. Runtime
> state (conversations, pending approvals, usage) lives in `data/` behind small store interfaces.

## Invariantes de diseño

Se cumplen en el código **y** se prueban en `test/`:

1. **MCP es la única interfaz operativa.** No hay UI de backoffice. Los humanos actúan con CLIs
   (aprobaciones aquí; tablero del directorio en la plataforma).
2. **Un agente dueño por función, por rol**: `attention`, `sales`, `support`, `marketing`,
   `finance_supervisor`, `ceo`, `qa`. `channel_gateway` es un puente determinista de la plataforma, no
   un agente: este repo no construye un agente para él.
3. **El dinero vive en código.** Cobro, activación/aprovisionamiento y asientos ocurren solo en la
   plataforma. Ninguna herramienta que llaman los agentes recibe montos ni estados.
4. **Nunca "pagado/activo" sin `get_order_status`** (instrucción + guardrail de salida).
5. **Política de envío** con personas en el circuito (ver [supervision-humana.md](supervision-humana.md)).
6. **Sin pauta pagada en el primer hito**: sin herramientas de anuncios y tope de gasto 0 aplicado por código.

## Piezas

```mermaid
sequenceDiagram
  autonumber
  participant Canal as Puente de canal
  participant O as Orchestrator.runTurn
  participant G as Guardrails / presupuesto
  participant A as Agente (SDK)
  participant M as Modelo (OpenAI)
  participant P as Plataforma MCP
  participant H as Humano
  Canal->>O: mensaje + ids verificados (lead, thread, canal)
  O->>O: minimiza PII (teléfonos, documentos)
  O->>G: guardrail de entrada (secretos)
  O->>A: run(agente, historial, contexto)
  A->>M: llamada (BudgetedModel: tope de tokens/USD)
  M-->>A: tool call / handoff / respuesta
  A->>P: tool call (token del rol, allow-list, tope de anuncios)
  P-->>A: resultado → evidencia del run
  alt la herramienta requiere aprobación
    A-->>O: interrupción → RunState serializado
    O->>P: escalate_to_human("approval_pending:<id>")
    H->>O: pnpm approvals approve|reject
    O->>A: reanuda desde RunState
  end
  A-->>O: respuesta final
  O->>G: guardrails de salida (secretos, montos/plazos, pagado/activo)
  O-->>Canal: respuesta (o texto seguro + escalamiento)
```

| Módulo                  | Responsabilidad                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/mcp/connection.ts` | `MCPServerStreamableHttp` por rol con `Authorization: Bearer <token del rol>`, `createMCPToolStaticFilter` con la allow-list, guardrails de herramientas y política de aprobación (`needsApproval`) en cada herramienta. |
| `src/config/roles.ts`   | Copia de `ROLE_TOOLS` de la plataforma (fijada por test).                                                                                                                                                                |
| `src/agents/graph.ts`   | Agentes y handoffs explícitos. El contexto del canal se agrega a las instrucciones **desde código**.                                                                                                                     |
| `src/approvals/`        | Política de aprobación (pura, testeada) y almacén de pendientes (`FileApprovalStore`, `MemoryApprovalStore`).                                                                                                            |
| `src/guardrails/`       | Detectores puros + guardrails del SDK (entrada, salida, herramientas).                                                                                                                                                   |
| `src/budget/`           | `BudgetedModel`: envuelve cada modelo, corta duro y registra consumo diario.                                                                                                                                             |
| `src/observability/`    | Logger JSON con redacción de secretos y datos personales.                                                                                                                                                                |
| `src/worker/`           | Worker de larga duración: cola de mensajería, entrega, idempotencia, backoff, salud.                                                                                                                                     |
| `src/orchestrator.ts`   | Turnos de conversación, reanudación de aprobaciones, tareas programadas, escalamientos deterministas.                                                                                                                    |
| `src/sim/`              | Plataforma **simulada** (mismo SDK MCP que la real, datos falsos).                                                                                                                                                       |

## Conexión MCP: un token por agente

- Cada rol tiene su variable `OT_MCP_TOKEN_<ROL>`. La configuración **rechaza tokens repetidos**: si
  dos agentes comparten identidad, la plataforma no puede distinguir permisos ni auditar.
- La plataforma solo registra las herramientas del rol del token (deny by default) y vuelve a autorizar
  cada llamada. Es la autoridad.
- El cliente aplica, además: (1) el filtro estático del SDK con la allow-list del rol; (2) un guardrail
  de entrada de herramienta que re-verifica el nombre en cada llamada; (3) una verificación al conectar
  de que ninguna herramienta escapó al filtro. Ojo: en el SDK una allow-list **vacía** significa "permitir
  todo"; el código lo rechaza explícitamente.
- Las llamadas deterministas desde código (escalamientos por corte de presupuesto, guardrail o
  aprobación pendiente) usan la misma conexión y nunca llevan texto del cliente: solo códigos de motivo.
- Las conexiones **no envían `X-Correlation-Id`**. En la plataforma ese encabezado es el id de una conversación
  web (se vincula al lead y habilita endpoints públicos de estado y reanudación), así que no se manda desde aquí;
  sin él, la verificación de contacto queda ligada a la identidad del agente + el lead (ver
  [agentes.md](agentes.md#verificación-de-contacto)).

## Evidencia y guardrails

Cada resultado de herramienta se guarda como **evidencia del run** (guardrail de salida de herramienta).
Los guardrails de salida aceptan un monto, un plazo o un "pagado/activo" **solo si aparece en la
evidencia** (y, para pagado/activo, solo si viene de `get_order_status` o `get_order`). Si un guardrail
salta, el cliente recibe un texto seguro escrito por código y el caso se escala (salvo el del enlace a la web
en WhatsApp, que reintenta una vez y luego ofrece seguir por WhatsApp, sin escalar).

Antes de llegar a la plataforma, el wrapper MCP (`src/mcp/normalize.ts`) normaliza los argumentos de
`check_eligibility`, `get_prices` y `create_quote` (dominio, `product_type`) y rechaza con `invalid_input` lo
que no se puede corregir; un guardrail de entrada de herramienta rechaza `confirm_provisioning_data` sin un
pedido conocido (ver [agentes.md](agentes.md#validación-de-argumentos-y-orden-de-la-venta)). Otro rechaza un
`verify_contact_code` cuyo código no escribió el cliente en ese turno, y el wrapper completa el texto para el
cliente de los errores de verificación de contacto y de `google_mx_manual_review` cuando la plataforma no lo
envía (ver [agentes.md](agentes.md#verificación-de-contacto)).

## Estado en tiempo de ejecución

`OT_DATA_DIR` (por defecto `./data`, fuera de git, archivos `0600`):

- `conversations/` historial por conversación (recortado a los últimos 40 ítems) y agente del próximo turno.
- `approvals/` ejecuciones pausadas (`RunState` serializado) con vista previa redactada para la persona.
- `usage/` consumo diario por rol (tokens y USD) para el presupuesto diario.
- `digests/` informes de las tareas programadas (redactados).
- `jobs-last-run.json` última ejecución de cada tarea programada.
- `worker/ledger.json` registro de idempotencia del worker (etapa por ítem de la cola; sin texto de la
  conversación una vez entregada la respuesta).

Son adaptadores de archivo detrás de interfaces (`ConversationStore`, `ApprovalStore`, `UsageStore`,
`LedgerStore`): por eso debe correr **una sola instancia**; para varias, reemplázalos por una base de datos.

## Worker (cola de mensajería)

`src/worker/` convierte el orquestador en un servicio de larga duración (ver
[deployment.md](deployment.md)):

1. Cada ciclo llama `list_pending_conversations` con la identidad de `attention` (código, no modelo).
   Si el canal está deshabilitado en la plataforma, espera.
2. Por cada ítem (el más antiguo primero, de a uno): `read_conversation`, arma el texto del cliente (los
   mensajes entrantes posteriores a la última respuesta; los no textuales solo por tipo, p. ej.
   `[imagen]`; máximo 4.000 caracteres) y llama `runTurn` con `conversationId = wa_<thread_id>`.
   Si lo pendiente son **solo notas de voz**, no llama al modelo: responde un texto fijo con un enlace a la
   web (`create_handoff_link`, como mucho uno por hilo cada 24 horas) o sin enlace si ya se envió uno o la
   plataforma no ofrece la herramienta. Ver [agentes.md](agentes.md#de-whatsapp-a-la-web).
3. Entrega la respuesta con `send_message` (`kind=reply` en el hilo entrante, con la identidad del agente
   que respondió) salvo que el agente ya haya enviado un mensaje en ese turno. Aplica la misma política de
   aprobación que a los agentes; si la respuesta requeriría revisión o la ventana del canal está cerrada,
   no la envía y escala.
4. Marca el ítem con `mark_conversation_handled` (`orchestrator:<estado>`). Si el turno quedó esperando
   una aprobación humana, el ítem queda abierto (sin re-ejecutar ni re-escalar) hasta que se decida.

Idempotencia: `worker/ledger.json`, por `work_item_id + last_inbound_at`. Si el proceso se cae después del
turno, al reiniciar solo reintenta lo que falta (entregar, marcar); nunca vuelve a correr el agente para
los mismos mensajes, y si se cayó a mitad del envío no reenvía (como máximo una vez) y avisa a una persona.
Errores de plataforma: backoff exponencial con jitter (5 s → 5 min) y reconexión. Un ítem que falla 3
veces se escala y se marca, para que no bloquee la cola.

## Trazas y logs

- Trazas del SDK **activas por defecto** con `traceIncludeSensitiveData: false` en cada run (no se
  exportan prompts, argumentos ni resultados). `OT_TRACING_ENABLED=false` las apaga; sin
  `OPENAI_API_KEY` también quedan apagadas.
- Logs JSON a stderr; todo mensaje y campo pasa por la redacción (secretos, correos, teléfonos,
  documentos de identidad; claves sensibles como `authorization` o `token` se reemplazan).
