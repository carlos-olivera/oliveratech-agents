# Supervisión humana

> **English summary.** Messages are sent automatically only inside a customer-initiated thread and as
> transactional templates. Outbound without opt-in, marketing, new conditions/exceptions, money
> complaints and escalations that commit something pause the run (SDK `needsApproval` → interruption),
> the paused `RunState` is persisted, the board is notified, and a human approves or rejects with
> `pnpm approvals`; the run then resumes. The platform still bands every message itself (it is the
> authority). Kill switch: `OT_AGENTS_ENABLED=false`. Budgets cut runs hard and hand the conversation to a
> human. Output guardrail blocks also escalate.

Una persona responsable orquesta y supervisa a los agentes. No es el mostrador: los agentes atienden el
día a día y las personas deciden lo que compromete al negocio.

## Política de envío

| Banda                               | Cuándo                                                                                                                                                                                                                                                                                   | Quién decide |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **Automático**                      | Respuesta dentro de una conversación iniciada por el cliente (`kind=reply` con `thread_id`); mensajes transaccionales con plantilla (`quote_summary`, `charge_qr_link`, `quote_reminder`, `payment_confirmed`, `purchase_details`) cuyo texto genera la plataforma                       | Código       |
| **Borrador para aprobación humana** | Saliente sin opt-in (`first_contact` o fuera de hilo entrante); marketing (siempre, y todo lo que proponga el agente de marketing); condición nueva o excepción (`declares_new_condition`, descuentos, compromisos); reclamo que involucra dinero o temas legales; montos en texto libre | Persona      |
| **Nunca**                           | Decir pagado/activo sin que el código lo haya escrito; enviar secretos; pauta pagada                                                                                                                                                                                                     | Nadie        |

La política se aplica **dos veces**:

1. **En el orquestador, antes de llamar a la herramienta** (`src/approvals/policy.ts`): la llamada no
   sale hasta que una persona la aprueba.
2. **En la plataforma**, que clasifica cada `send_message` en `auto`, `draft_for_approval` o `never` y es
   la autoridad. Un mensaje aprobado aquí todavía puede quedar como borrador allá (por ejemplo, si el
   cliente no tiene consentimiento): es intencional.

También requieren aprobación:

- `escalate_to_human` cuando el motivo **compromete algo** (descuento, reembolso, compensación,
  excepción, plazo especial, "nos comprometemos"…). Un escalamiento simple no espera.
- `update_case` con una nota que compromete algo.

## Flujo de aprobación

```mermaid
stateDiagram-v2
  [*] --> Ejecutando
  Ejecutando --> Pausada: herramienta con needsApproval=true
  Pausada --> Pausada: el cliente escribe → respuesta de espera (sin modelo)
  Pausada --> Reanudada: pnpm approvals approve
  Pausada --> Reanudada: pnpm approvals reject (el agente recibe el rechazo)
  Reanudada --> Ejecutando
  Ejecutando --> [*]: respuesta final
```

1. El agente pide una herramienta que requiere aprobación → el SDK devuelve una **interrupción**.
2. El orquestador guarda el `RunState` serializado en `data/approvals/<id>.json` (permisos `0600`) con una
   vista previa **redactada** de los argumentos y los motivos; responde al cliente con un texto de espera
   escrito por código; y crea una tarea en el tablero de la plataforma (`approval_pending:<id>`).
3. Una persona revisa:

   ```bash
   pnpm approvals list
   pnpm approvals show apr_20261205_ab12cd34
   pnpm approvals approve apr_20261205_ab12cd34 --by <nombre>
   pnpm approvals reject  apr_20261205_ab12cd34 --by <nombre> --note "no escribir sin opt-in"
   ```

   Para leer la lista desde un script, usa `pnpm --silent approvals list --json`. Recibirás un arreglo
   con los mismos campos que ves en la lista, sin el estado de la ejecución ni los argumentos de las
   herramientas. Si no hay pendientes, recibirás `[]`. Añade `--all` para incluir las decisiones anteriores.

4. El orquestador reconstruye el grafo de agentes, carga el estado con `RunState.fromString`, aplica
   `approve` o `reject` y **reanuda** la ejecución. Si la reanudación pide otra aprobación, se crea un
   nuevo pendiente.

El almacén está detrás de la interfaz `ApprovalStore` (archivo y memoria incluidos); en producción con
varias instancias conviene una base de datos. Con el worker desplegado, el CLI se corre dentro del mismo
servicio (los archivos viven en su volumen): ver [deployment.md](deployment.md). Mientras la aprobación
está pendiente, el worker deja abierto el ítem de la cola; cuando se decide, lo marca como atendido.

## Siempre necesita una persona

- Descuentos, precios fuera de lista, excepciones, compromisos y reembolsos.
- Pedidos que la plataforma deja en espera (topes de cantidad, revisiones de pago).
- Temas legales, facturación y titularidad de cuentas.
- Primer contacto sin opt-in, campañas y todo copy de marketing.
- Cualquier gasto (incluida la pauta pagada, deshabilitada en este hito).

## Kill switch y cortes

- **Kill switch:** `OT_AGENTS_ENABLED=false` → ningún agente corre; cada mensaje recibe un texto de
  traspaso y se escala a una persona. Las tareas programadas no se ejecutan. El **worker** lo lee al
  arrancar (reinicia el servicio para cambiarlo) y, apagado, no llama al modelo, no corre turnos ni marca
  nada: solo registra cada 10 minutos cuántas conversaciones esperan, y las personas las atienden en la
  plataforma.
- **Presupuesto por agente** (tokens y USD, por ejecución y por día): al superarlo, el modelo envuelto
  descarta la respuesta, la ejecución se detiene, se escala (`budget_cut:<rol>:<alcance>`) y se registra
  en el log. Ver [costos.md](costos.md).
- **Guardrails de salida** (montos o plazos sin respaldo, pagado/activo sin prueba, secretos): la
  respuesta no sale; el cliente recibe un texto seguro y se escala (`guardrail_blocked_reply:<nombre>`).
  Excepción: el guardrail del **enlace a la web en WhatsApp** (`handoff_link_requires_tool_url`) no escala;
  reintenta una vez y, si vuelve a saltar, responde un texto fijo para seguir por WhatsApp (ver
  [agentes.md](agentes.md#de-whatsapp-a-la-web)).
- **Máximo de turnos** (`OT_MAX_TURNS`): corta bucles y escala.
- **Tope de pauta pagada** (`OT_AD_SPEND_CAP_USD`, por defecto 0): cualquier llamada relacionada con
  anuncios se rechaza por código. Con la pauta liberada, un guardián en código (tramos, tope diario, pausas
  automáticas y alarmas al 50/80/100 %) la mantiene dentro del tope mensual permanente configurado
  (`OT_AD_PERMANENT_CAP_USD`); ver [captacion.md](captacion.md).
- **Aprobación humana de los borradores de captación** (anuncios, LinkedIn, mensajes, entrevistas):
  `pnpm marketing approve <id> --by <persona>`. El código nunca publica, envía ni gasta.

## Qué ve la persona y qué no

La vista previa de una aprobación muestra herramienta, agente, motivos y argumentos **redactados**
(sin teléfonos, correos, documentos ni secretos). El `RunState` completo contiene la conversación y queda
solo en disco local; no se imprime ni se registra en logs.
