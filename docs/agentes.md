# Agentes

> **English summary.** Seven LLM agents, one per role, each with its own platform token and tool
> allow-list. Customer path: `attention` (cheap model, triage) hands off to `sales` or `support`;
> `sales` and `support` hand off to each other; any agent escalates to a human with `escalate_to_human`.
> Supervisory agents (`ceo`, `finance_supervisor`, `marketing`, `qa`) run alone in scheduled jobs and
> mostly read metrics. No agent can mark payments, activate services, change prices, refund or write
> the ledger: those tools do not exist. Prompts are in Spanish (`src/agents/prompts.ts`). `attention` also
> holds the messaging work-queue tools, which only the worker's code calls (never offered to the model).

Las instrucciones completas están en [`src/agents/prompts.ts`](../src/agents/prompts.ts). Las de
`attention`, `sales` y `support` adaptan las plantillas públicas de
[oliveratech-platform/docs/agents](https://github.com/carlos-olivera/oliveratech-platform/tree/main/docs/agents);
las de `ceo`, `finance_supervisor`, `marketing` y `qa` son plantillas nuevas de este repo.

## Handoffs

```mermaid
flowchart LR
  IN((mensaje<br/>del cliente)) --> A[attention]
  A -->|transfer_to_sales| S[sales]
  A -->|transfer_to_support| SP[support]
  S -->|transfer_to_support| SP
  SP -->|transfer_to_sales| S
  A & S & SP -->|escalate_to_human| H[(tarea del directorio)]
  subgraph Tareas programadas
    CEO[ceo]
    FIN[finance_supervisor]
    MKT[marketing]
    QA[qa]
  end
  CEO & FIN -->|escalate_to_human| H
```

- El **siguiente turno** de una conversación empieza en el último agente que respondió (si `sales` tomó la
  conversación, el próximo mensaje va directo a `sales`).
- Los agentes de supervisión no reciben handoffs ni están en el camino del cliente.
- Además del handoff a humano por herramienta, el **código** escala solo: aprobación pendiente, corte de
  presupuesto, guardrail bloqueado, kill switch, error. Ver [supervision-humana.md](supervision-humana.md).

## Por agente

Modelo por defecto configurable con `OT_MODEL_<ROL>` (debe estar en la tabla de precios).

### attention — atención y triaje (camino del cliente)

- **Hace:** recibe cada mensaje, identifica o registra el lead, consentimientos, responde dudas generales
  con la base de conocimiento, muestra precios indicativos, deriva a ventas o soporte, abre casos.
- **Herramientas:** `get_lead`, `search_knowledge`, `get_policy`, `get_prices`, `get_order_status`,
  `upsert_lead`, `record_consent`, `log_interaction`, `schedule_follow_up`, `check_eligibility`,
  `open_case`, `escalate_to_human`, `send_message`, `record_conversation_outcome`,
  `report_unanswered_question` y las de la cola de mensajería `list_pending_conversations`,
  `read_conversation`, `mark_conversation_handled` (18 en total).
- **Cola de mensajería (solo código):** esas tres herramientas (permisos `conversation:read` /
  `conversation:write` en la plataforma) las llama el **worker** con la identidad de `attention`, nunca el
  modelo: no se le ofrecen (`CODE_ONLY_TOOLS`) y no requieren aprobación humana. El worker lee la cola,
  arma el texto del cliente, corre el turno, entrega la respuesta y marca el ítem como atendido. Ver
  [deployment.md](deployment.md).
- **Nunca:** cotiza, cobra ni confirma pagos (no tiene esas herramientas).
- **Handoffs:** → `sales`, → `support`. **Modelo:** barato (`gpt-5.4-nano`).

### sales — ventas (camino del cliente)

- **Hace:** elegibilidad, cotización (`create_quote`), presentación y aceptación de condiciones, envío
  de la cotización y del QR por plantilla, confirmación doble de datos de entrega.
- **Herramientas:** las de lectura de atención + `move_lead_stage`, `create_quote`, `get_quote`,
  `accept_quote_terms`, `issue_charge`, `confirm_provisioning_data`, `list_abandoned_quotes`.
- **Nunca:** calcula, redondea ni convierte montos; concede descuentos o excepciones; construye enlaces de
  QR; da algo por pagado sin `get_order_status`.
- **Handoffs:** → `support`. **Modelo:** `gpt-5.4-mini`.

### support — soporte (camino del cliente)

- **Hace:** estado de pedidos, datos de entrega pendientes, casos (técnicos, cobro, reembolso, legal,
  reclamos) y seguimiento.
- **Herramientas:** lectura + `get_order`, `log_interaction`, `schedule_follow_up`,
  `confirm_provisioning_data`, `open_case`, `update_case`, `escalate_to_human`, `send_message`,
  `list_unanswered_questions`, `get_conversation_stats`, `record_conversation_outcome`,
  `report_unanswered_question`.
- **Nunca:** reembolsa, promete montos o plazos, cierra casos de dinero o legales (la plataforma lo impide).
- **Handoffs:** → `sales`. **Modelo:** `gpt-5.4-mini`.

### ceo — resumen diario (supervisión)

- **Hace:** tarea `ceo-daily-digest`: embudo, conversaciones, tareas abiertas, cotizaciones
  abandonadas, preguntas sin respuesta → resumen y decisiones pendientes para Carlos.
- **Herramientas:** `get_order`, `get_order_status`, `get_quote`, `get_ledger_summary`,
  `list_board_tasks`, `search_knowledge`, `get_policy`, `get_prices`, `escalate_to_human`,
  `get_funnel_stats`, `list_abandoned_quotes`, `list_unanswered_questions`, `get_conversation_stats`.
- **Nunca:** decide precios, gastos, descuentos, reembolsos ni compromisos; los propone.

### finance_supervisor — control financiero (supervisión)

- **Hace:** tarea `finance-daily-check`: resumen del libro, liquidaciones, tareas vencidas; escala
  inconsistencias.
- **Herramientas:** `get_order`, `get_order_status`, `get_quote`, `get_ledger_summary`,
  `get_settlement_info`, `list_board_tasks`, `escalate_to_human`, `get_funnel_stats`,
  `list_abandoned_quotes`.
- **Nunca:** registra, corrige o aprueba movimientos, pagos, reembolsos o precios (solo lectura).

### marketing — hallazgos y propuestas (supervisión)

- **Hace:** tarea `marketing-weekly-insights`: dudas frecuentes, huecos de la base de conocimiento,
  propuestas de copy. Cualquier mensaje que proponga queda **siempre** para aprobación humana.
- **Herramientas:** `get_lead`, `search_knowledge`, `get_policy`, `get_prices`, `upsert_lead`,
  `record_consent`, `log_interaction`, `send_message`, `get_funnel_stats`,
  `list_unanswered_questions`, `get_conversation_stats`.
- **Nunca:** pauta pagada (no hay herramientas de anuncios y el tope es 0), publicar copy sin aprobación,
  escribir a quien no dio consentimiento de marketing.

### qa — calidad (supervisión)

- **Hace:** tarea `qa-daily-review`: tasa de resolución, escalamientos, huecos de la KB, verificación de
  que las políticas clave respondan.
- **Herramientas:** `search_knowledge`, `get_policy`, `get_prices`, `get_quote`, `get_order_status`,
  `list_unanswered_questions`, `get_conversation_stats` (solo lectura).
- **Nunca:** cambia precios, políticas ni estados; no atiende clientes.

## channel_gateway (no es un agente)

Rol de la plataforma para el **puente determinista de canales** (receptor de chat y voz web y de
mensajería). Registra mensajes entrantes verificados y opt-ins; solo sus mensajes cuentan como
verificados para abrir ventanas de respuesta o como evidencia de consentimiento. Este orquestador no lo
implementa ni lo imita: recibe de él los ids (`lead_id`, `thread_id`, canal) y los pasa a los agentes
desde código.

## Lo que ningún agente puede hacer

No existen como herramientas para ningún rol: marcar pagado, cambiar el estado de un pedido, activar o
aprovisionar, escribir o editar el libro, cambiar precios, reembolsar, fondear cuentas, configurar
webhooks, aprobar borradores, gestionar agentes o borrar datos personales. Son rutas de código de la
plataforma o acciones humanas fuera de banda.
