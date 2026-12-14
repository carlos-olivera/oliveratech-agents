# Agentes

> **English summary.** Seven LLM agents, one per role, each with its own platform token and tool
> allow-list. Customer path: `attention` (cheap model, triage) hands off to `sales` or `support`;
> `sales` and `support` hand off to each other; any agent escalates to a human with `escalate_to_human`.
> Supervisory agents (`ceo`, `finance_supervisor`, `marketing`, `qa`) run alone in scheduled jobs and
> mostly read metrics. No agent can mark payments, activate services, change prices, refund or write
> the ledger: those tools do not exist. Prompts are in Spanish (`src/agents/prompts.ts`). `attention` also
> holds the messaging work-queue tools, which only the worker's code calls (never offered to the model).
> Contact verification (14 Dec 2026): `sales` verifies the customer's e-mail with a one-time code
> (`send_contact_code` → the customer types the 6 digits → `verify_contact_code`) before `create_quote`; the
> WhatsApp number of the conversation needs no code. A domain with Google MX records gets a manual review
> (`google_mx_manual_review`), never a "transfer" message.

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
  `report_unanswered_question`, `create_handoff_link` y las de la cola de mensajería
  `list_pending_conversations`, `read_conversation`, `mark_conversation_handled` (19 en total).
- **Cola de mensajería (solo código):** esas tres herramientas (permisos `conversation:read` /
  `conversation:write` en la plataforma) las llama el **worker** con la identidad de `attention`, nunca el
  modelo: no se le ofrecen (`CODE_ONLY_TOOLS`) y no requieren aprobación humana. El worker lee la cola,
  arma el texto del cliente, corre el turno, entrega la respuesta y marca el ítem como atendido. Ver
  [deployment.md](deployment.md).
- **Continuar en la web (WhatsApp):** ver [abajo](#de-whatsapp-a-la-web).
- **Nunca:** cotiza, cobra ni confirma pagos (no tiene esas herramientas).
- **Handoffs:** → `sales`, → `support`. **Modelo:** barato (`gpt-5.4-nano`).

### sales — ventas (camino del cliente)

- **Hace:** elegibilidad, cotización (`create_quote`), presentación y aceptación de condiciones, envío
  de la cotización por plantilla y luego, como pasos obligatorios y separados (mismo orden que el agente
  web): (1) datos del administrador en un mensaje propio y una sola pregunta: correo `@{dominio}`, nombre y
  apellido, leídos de vuelta y registrados con `confirm_provisioning_data` (`domain`, `adminEmail`,
  `adminFirstName`, `adminLastName`); ante `workspace_admin_data_missing` pide exactamente lo que dice
  `error.details.customer_message` y reintenta, nunca escala; (2) factura (NIT o CI y razón social, o sin factura) con
  `set_billing_details`, solo después de que el cliente responde, y `accept_activation_notice` si la
  cotización es `pending_balance`; (3) cobro con `issue_charge` y QR por plantilla. Si el QR falla, sigue
  `error.details` (`customer_message`, `next_step`, `retryable`): reintenta con la misma cotización solo si el
  cliente acepta y escala solo si el cliente elige hablar con una persona.
- **Orden obligatorio:** `check_eligibility` → correo verificado (`send_contact_code` → el cliente escribe el
  código → `verify_contact_code`) → `create_quote` → `accept_quote_terms` → `quote_summary` →
  `confirm_provisioning_data` → `set_billing_details` → `set_contact_details` (el mismo correo verificado) →
  `issue_charge`. Ver [verificación de contacto](#verificación-de-contacto). Un `not_found`
  de `confirm_provisioning_data` o `issue_charge` se recupera (revisa con `get_quote` / `get_order_status` o
  vuelve a cotizar y reintenta), nunca se escala. Ver
  [validación de argumentos](#validación-de-argumentos-y-orden-de-la-venta).
- **Herramientas:** las de lectura de atención + `move_lead_stage`, `create_quote`, `get_quote`,
  `accept_quote_terms`, `issue_charge`, `confirm_provisioning_data`, `get_billing_details`,
  `set_billing_details`, `accept_activation_notice`, `set_contact_details`, `send_contact_code`,
  `verify_contact_code`, `list_abandoned_quotes`, `create_handoff_link`. Quien
  prefiere seguir por WhatsApp puede cotizar y comprar por ahí igual que antes.
- **Nunca:** calcula, redondea ni convierte montos; concede descuentos o excepciones; construye enlaces de
  QR; da algo por pagado sin `get_order_status`.
- **Handoffs:** → `support`. **Modelo:** `gpt-5.4-mini`.

### support — soporte (camino del cliente)

- **Hace:** estado de pedidos, datos de entrega pendientes, casos (técnicos, cobro, reembolso, legal,
  reclamos) y seguimiento.
- **Herramientas:** lectura + `get_order`, `log_interaction`, `schedule_follow_up`,
  `confirm_provisioning_data`, `open_case`, `update_case`, `escalate_to_human`, `send_message`,
  `list_unanswered_questions`, `get_conversation_stats`, `record_conversation_outcome`,
  `report_unanswered_question`, `create_handoff_link` (soportes largos en WhatsApp).
- **Nunca:** reembolsa, promete montos o plazos, cierra casos de dinero o legales (la plataforma lo impide).
- **Handoffs:** → `sales`. **Modelo:** `gpt-5.4-mini`.

### ceo — resumen diario (supervisión)

- **Hace:** tarea `ceo-daily-digest`: embudo, conversaciones, tareas abiertas, cotizaciones
  abandonadas, preguntas sin respuesta → resumen y decisiones pendientes para la persona responsable. Con su identidad
  corre también `channel-usage-alarms` (ver [abajo](#alarmas-de-uso-de-canales)), que es código, no modelo.
- **Herramientas:** `get_order`, `get_order_status`, `get_quote`, `get_ledger_summary`,
  `list_board_tasks`, `search_knowledge`, `get_policy`, `get_prices`, `escalate_to_human`,
  `get_funnel_stats`, `list_abandoned_quotes`, `list_unanswered_questions`, `get_conversation_stats`,
  `get_channel_usage`.
- **Nunca:** decide precios, gastos, descuentos, reembolsos ni compromisos; los propone.

### finance_supervisor — control financiero (supervisión)

- **Hace:** tarea `finance-daily-check`: resumen del libro, liquidaciones, tareas vencidas; escala
  inconsistencias.
- **Herramientas:** `get_order`, `get_order_status`, `get_quote`, `get_ledger_summary`,
  `get_settlement_info`, `list_board_tasks`, `escalate_to_human`, `get_funnel_stats`,
  `list_abandoned_quotes`, `get_channel_usage`, `get_acquisition_funnel`.
- **Nunca:** registra, corrige o aprueba movimientos, pagos, reembolsos o precios (solo lectura).

### marketing — hallazgos y propuestas (supervisión)

- **Hace:** tarea `marketing-weekly-insights`: dudas frecuentes, huecos de la base de conocimiento,
  propuestas de copy. Cualquier mensaje que proponga queda **siempre** para aprobación humana.
- **Herramientas:** `get_lead`, `search_knowledge`, `get_policy`, `get_prices`, `upsert_lead`,
  `record_consent`, `log_interaction`, `send_message`, `get_funnel_stats`,
  `list_unanswered_questions`, `get_conversation_stats`, `get_acquisition_funnel`.
- **Ciclo de captación:** tarea `marketing-cycle` (código, diaria): nicho → estrategia → material → pauta →
  ejecutar → evaluar → reiniciar, siempre con **borradores** para aprobación humana. `get_acquisition_funnel` (solo lectura,
  opcional) da la atribución por UTM. Ver [captacion.md](captacion.md).
- **Nunca:** pauta pagada (no hay herramientas de anuncios y el tope es 0), publicar copy sin aprobación,
  escribir a quien no dio consentimiento de marketing.

### qa — calidad (supervisión)

- **Hace:** tarea `qa-daily-review`: tasa de resolución, escalamientos, huecos de la KB, verificación de
  que las políticas clave respondan.
- **Herramientas:** `search_knowledge`, `get_policy`, `get_prices`, `get_quote`, `get_order_status`,
  `list_unanswered_questions`, `get_conversation_stats`, `get_channel_usage` (solo lectura).
- **Nunca:** cambia precios, políticas ni estados; no atiende clientes.

## De WhatsApp a la web

Regla aprobada: **WhatsApp resuelve en 1 a 3 mensajes** lo rápido (estado de un pedido, horarios, una
pregunta de la base de conocimiento). Cuando la conversación pasa a **cotizar, comprar, confirmar datos**
(dominio, correo de administrador, NIT) o a un **soporte largo**, el agente pide a la plataforma un enlace
(`create_handoff_link`, solo para hilos de WhatsApp) y lo manda **en la misma respuesta**, para seguir en
la web con chat y panel de voz. El enlace es personal, de un solo uso y vale 24 horas.

- **Un enlace por conversación cada 24 horas.** El worker (código) sabe si ya se envió uno —por los
  mensajes salientes del hilo y por su ledger— y se lo indica al agente en el contexto
  (`enlace_web_ya_enviado_24h`). Solo se genera otro si el cliente lo pide.
- **El enlace va primero (lo decide el código):** con intención de compra y sin enlace entregado, el
  orquestador marca el turno `ruta_whatsapp=offer_link`; atención no puede calificar la venta
  (`check_eligibility` / `get_prices` rechazados) y la respuesta debe llevar la URL real (si no, un reintento
  y luego el código crea el enlace y manda el texto fijo).
- **Nadie se queda sin atención:** si el cliente prefiere WhatsApp antes de recibir el enlace, se le envía una
  vez («si prefieres seguimos por aquí»); si lo rechaza después de recibirlo (o no se pudo generar), el
  turno empieza directamente con ventas, que hace todo el proceso de compra por WhatsApp. Solo una
  preferencia explícita por WhatsApp o un rechazo del enlace cuenta como rechazo («prefiero por aquí», «no
  puedo abrir el link», «sigamos por WhatsApp»).
- **Aceptar el enlace nunca pasa a ventas:** «sigo por el enlace», «perfecto, gracias», «ya entro», «lo hago en
  la web» (sin una pregunta nueva) → `ruta_whatsapp=link_accepted`: el código responde una despedida fija, sin
  modelo. Con el enlace ya entregado y sin rechazo, atención no tiene la transferencia a ventas en ese turno
  (un solo agente por turno). El worker además procesa como mucho un elemento de la cola por hilo y ciclo, y
  sus escalamientos por código salen con la identidad del agente que atendió el turno.
- **Notas de voz:** no se escuchan ni se transcriben. Si lo pendiente de un hilo son **solo audios**, el
  worker responde por código, sin modelo, con un texto fijo y el enlace al asistente de voz de la web
  (`reason=voice_note`). Si ya se envió un enlace en las últimas 24 horas, responde un texto fijo sin
  enlace. Un audio que llega junto con texto lo ve el agente como `[audio]`.
- **Plataformas anteriores:** las herramientas se descubren por MCP. Si la plataforma no ofrece
  `create_handoff_link`, el contexto dice `enlace_web: no disponible`, el agente atiende todo por WhatsApp
  y los audios reciben un texto fijo sin enlace. Nada falla.
- El texto con el enlace nunca lleva teléfonos ni datos personales; la URL se copia tal como la devuelve la
  plataforma (el worker además valida que sea `https` antes de enviarla).
- **El enlace solo existe si la herramienta lo devolvió.** El agente debe llamar `create_handoff_link` y pegar
  la URL exacta; nunca un marcador («<url>», «[enlace]», «enlace personal que te compartirá el sistema») ni la
  promesa de que llegará después. Un **guardrail de salida** (`handoff_link_requires_tool_url`, solo WhatsApp)
  bloquea la respuesta que anuncia un enlace («sigue aquí», «enlace personal», «link: …», marcadores) sin la
  URL que `create_handoff_link` devolvió en ese turno, o que trae una URL de enlace que ninguna herramienta
  devolvió. Al saltar, el orquestador **reintenta una vez** (mismo run, con los resultados de herramientas ya
  obtenidos y una nota del sistema); si vuelve a saltar, responde por código «Disculpa, en este momento no pude
  generar el enlace a la web. Sigo atendiéndote por aquí por WhatsApp: ¿seguimos?». No escala a una persona.
- **Si la herramienta falla** (p. ej. `rate_limited`) o no está disponible, el agente no menciona ningún
  enlace: dice que no pudo generarlo, ofrece seguir por WhatsApp y, si el cliente quiere comprar, atención
  transfiere a ventas.

## Validación de argumentos y orden de la venta

Errores vistos en pruebas reales por WhatsApp y cómo los evita el código (además del prompt):

- **Argumentos de `check_eligibility` / `get_prices` / `create_quote`** (`src/mcp/normalize.ts`, en el wrapper
  MCP, antes de llamar a la plataforma): el dominio se limpia (espacios, mayúsculas, `https://`, rutas, puerto,
  punto final, `www.`, la parte de un correo antes de `@`) y se mueve a `facts.domain` si vino fuera;
  `product_type` vacío pasa a `workspace` (el valor de la plataforma) y los alias (`Google Workspace`, `gsuite`)
  también; en `get_prices` se quitan los campos que la plataforma no acepta y las cantidades en texto pasan a
  número. Si falta el dominio o no es un dominio, la llamada no sale y el modelo recibe un error
  `invalid_input` con el formato exacto: `{"product_type":"workspace","facts":{"domain":"miempresa.com"}}`.
- **`confirm_provisioning_data` antes de cotizar:** un guardrail de entrada de herramienta
  (`quote_before_provisioning`) la rechaza si el `order_id` no salió de un `create_quote`, `get_quote`,
  `get_order_status`, `get_order` o `get_lead` exitoso de la conversación (este turno o el historial guardado).
  El modelo recibe como resultado la instrucción de cotizar primero (o ubicar el pedido) y reintentar; nada
  llega a la plataforma y no se escala.
- **`not_found`:** el prompt de ventas obliga a recuperarse (revisar con `get_quote` / `get_order_status` o
  volver a cotizar y reintentar) y prohíbe `escalate_to_human` por un `not_found`.
- **`lead_id` / `thread_id` los pone el código:** en una conversación, el wrapper MCP escribe el `lead_id` y el
  `thread_id` del contexto en cada llamada cuyo esquema los tenga (reemplaza lo que haya tipeado el modelo; un
  id mal copiado hacía que la plataforma respondiera `not_found` a ventas). Sin lead del canal se usa el que
  creó `upsert_lead` en la conversación. La cotización en curso (`order_id`, `quote_id`) y los pedidos conocidos
  se guardan con la conversación, fuera del historial recortado, y ventas los ve en el contexto
  (`cotizacion_en_curso`).
- **Montos en WhatsApp solo por plantilla:** la plataforma retiene todo texto libre con montos
  (`free_text_contains_amounts`). La cotización sale con `send_message` `kind=transactional`,
  `template_id=quote_summary` + `order_id`, y el QR con `template_id=charge_qr_link`; `delivered=true` solo si
  salió (si no, `next_step`). Un `send_message` de texto libre con montos se rechaza con la instrucción (sin
  pausa de aprobación) y una respuesta final con montos se re-pregunta una vez (`whatsapp_no_free_text_amounts`);
  si se repite, el código envía `quote_summary` y un texto fijo. Nunca se escala por esto.
- **Orden por WhatsApp:** dominio + usuarios + correo en una pregunta → `check_eligibility`, `get_prices` y una
  sola lectura de vuelta → `send_contact_code` → con el código: `verify_contact_code`, `create_quote` y
  `quote_summary` en el mismo turno con las condiciones → `accept_quote_terms` y datos del administrador →
  `confirm_provisioning_data` y, en el mismo mensaje, factura + confirmación del contacto (correo verificado y
  número de WhatsApp) → un solo «¿es correcto?» → `set_billing_details`, `set_contact_details`, `issue_charge` y
  `charge_qr_link`: el QR en unas 10 respuestas del cliente (objetivo ≤ 14).

## Verificación de contacto

Regla del dueño (14 dic 2026): «Un correo siempre se verifica por OTP. Un celular que se ingresa desde la web se
verifica por OTP. Solo el celular que se ingresa desde WhatsApp no se verifica.» La plataforma la aplica en código
(`create_quote` responde `email_not_verified` hasta que haya un correo verificado en la conversación;
`set_contact_details` y un `invoice_email` solo aceptan correos verificados; `issue_charge` exige contactos con
sello de verificación). Del lado de este repo:

- **Quién:** `sales` tiene `send_contact_code` y `verify_contact_code` (capacidad `contact:verify` de la
  plataforma) y es quien verifica, cotiza y registra contactos. `attention` no pide correos.
- **Flujo:** pide el correo (uno que el cliente ya use, nunca del dominio que compra), lo lee de vuelta, llama
  `send_contact_code` (`channel=email`) y dice el `customer_message`; el cliente escribe los 6 dígitos;
  `verify_contact_code` con exactamente lo que escribió; luego `create_quote`. Si no llega: corregir el correo o
  reenviar (`send_contact_code` otra vez; el código anterior deja de servir), respetando
  `contact_code_rate_limited`.
- **El modelo nunca ve el código en un resultado:** la plataforma no lo devuelve. Mientras hay un código
  pendiente (último `send_contact_code` con `code_sent` sin un `verify_contact_code` `verified` después), el
  orquestador junta «123 456» → «123456» (el minimizador lo tomaría por un teléfono) y guarda los códigos de 6
  dígitos que escribió el cliente en ese turno (`ctx.typedCodes`). El guardrail de entrada
  `contact_code_typed_by_customer` rechaza un `verify_contact_code` con cualquier otro código, antes de llegar a la
  plataforma (no gasta un intento del cliente).
- **WhatsApp:** el número de la conversación se registra con `use_whatsapp_number=true`, sin código. Otro número
  necesita código; hoy la plataforma responde `phone_verification_unavailable` (sin plantilla
  `WHATSAPP_CONTACT_CODE_TEMPLATE`) y además el minimizador lo oculta al modelo (`[PHONE]`): ventas dice el texto de
  la plataforma y sigue solo con el correo verificado.
- **Errores y textos:** se dice `error.details.customer_message` de la plataforma; si no viene, el wrapper MCP
  (`withFallbackCopy` en `src/mcp/normalize.ts`) completa el texto y el `next_step` de
  `src/agents/contact-copy.ts` (español neutro, tú) para `email_not_verified`, `phone_not_verified`,
  `phone_verification_unavailable`, `email_verification_unavailable`, `contact_code_invalid`,
  `contact_code_expired`, `contact_code_attempts_exceeded` (con `locked`), `contact_code_rate_limited`,
  `contact_code_not_requested`, `contact_code_send_failed` y `google_mx_manual_review`. Nunca se escala por estos
  errores (salvo `email_verification_unavailable` si el cliente acepta a una persona).
- **Vínculo con la conversación:** la plataforma liga cada verificación al lead y a una clave de conversación:
  el `X-Correlation-Id` si el cliente MCP lo envía, si no `agent:<agentId>:lead:<leadId>`. Este orquestador **no**
  envía `X-Correlation-Id` (ver `src/mcp/connection.ts`): en la plataforma ese id es un identificador de
  conversación web que, para `attention`, se vincula al lead y habilita endpoints públicos (estado de pago,
  reanudación web). Sin él, la clave es la identidad de `sales` + el lead: estable entre turnos, corridas y
  reinicios, así que lo que ventas verificó en un turno lo reconocen `create_quote`, `set_contact_details` e
  `issue_charge` en los siguientes. Consecuencia: la prueba vale para el lead (24 h en la plataforma), no solo
  para un hilo; para WhatsApp el lead es el mismo número.

## Dominio con registros de Google

Si el MX del dominio apunta a Google, `check_eligibility` responde `eligible=false` con
`google_mx_manual_review` y `create_quote` lo rechaza con ese código (antes `transfer_not_available`). El DNS no
muestra si hay una licencia activa ni con quién, así que el agente dice el `customer_message` («Tu dominio tiene
registros de Google en el DNS; puede ser una cuenta anterior. Una persona del equipo lo revisa contigo antes de
activarlo. ¿Quieres que abra un caso para que te contacten?»), no cotiza, no envía código y abre un caso
(`open_case`, o `escalate_to_human` en ventas) solo si el cliente acepta. Una respuesta de una plataforma anterior
con `transfer_not_available` se reescribe en el cliente a `google_mx_manual_review` con el texto nuevo. Las
renovaciones de nuestros clientes no cambian. Solo si es el cliente quien dice que tiene Google Workspace con otro
proveedor y quiere pasarlo, se usa el texto de transferencias («Por ahora no hacemos transferencias desde el
chat…»).

## Alarmas de uso de canales

Tarea `channel-usage-alarms` (rol `ceo`, diaria). Es **determinista**: llama `get_channel_usage` y arma
la sección del informe por código, sin modelo (no consume presupuesto de modelos).

- Alarmas con su nivel: 🟢 info, 🟡 aviso, 🔴 crítica (las más graves primero).
- Los **lunes** (hora de Bolivia, `America/La_Paz`) agrega el informe semanal: minutos de voz, estado de
  los créditos de voz, conversaciones por canal y enlaces a la web enviados, abiertos y tasa de desvío.
- Solo escribe en los informes (`<OT_DATA_DIR>/digests/`); **nunca** envía mensajes a clientes.
- Cada alarma crítica abre **una** tarea del directorio por mes con `escalate_to_human` (motivo
  `channel_usage_critical:<código>`), y solo si el rol tiene esa herramienta.
- Si la plataforma no ofrece la herramienta o responde con error, el informe dice "métrica no disponible".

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
