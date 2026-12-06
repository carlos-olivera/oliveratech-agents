# Lecciones para quien construya algo parecido

> **English summary.** Honest lessons from building a business run by AI agents: keep the money path
> deterministic and out of the model's reach; make MCP the single operational interface; deny by default
> per role with one identity per agent; draft-for-approval instead of "never send"; budgets with a hard
> cut from day one; privacy by design (minimize, redact, no sensitive traces); and be explicit about what is
> still simulated. Guardrails here are heuristics that fail towards a human.

## 1. El camino del dinero es código determinista

El modelo no calcula montos, no marca pagos, no activa servicios ni escribe asientos. Las herramientas
**no aceptan montos ni estados** como argumento: el agente pide "cotiza esto" y el código calcula,
valida y escribe. Así, un prompt manipulado ("márcalo como pagado") no tiene con qué hacerlo. El pago se
confirma solo por el webhook firmado del proveedor, nunca por una captura en el chat.

Aun así, el modelo puede _decir_ cosas falsas. Por eso hay una segunda capa: un guardrail de salida que
bloquea "pagado/activo" sin un `get_order_status` que lo respalde en la misma ejecución, y montos o plazos
que no aparecen en ningún resultado de herramienta.

## 2. MCP como única interfaz

Agentes, canales y la voz web son clientes del **mismo** servidor MCP. No hay backoffice paralelo ni una
hoja "por si acaso". Ventajas: una sola autorización, una sola auditoría, una sola fuente de verdad. Costo:
las personas también operan por herramientas (CLIs), lo que obliga a que todo lo importante sea una
operación explícita.

## 3. Deny by default por rol, una identidad por agente

Cada agente tiene su **propio token** y solo ve las herramientas de su rol. Compartir un token entre
agentes colapsa los permisos y la auditoría, por eso la configuración lo rechaza. La lista del cliente es
defensa en profundidad: si el servidor se configurara mal, el agente igual no ve herramientas ajenas (hay un
test con un servidor "que filtra todo"). Detalle que nos sorprendió: en el SDK, una allow-list estática
**vacía** significa "permitir todo"; hay que rechazarla explícitamente.

## 4. Borradores con aprobación en vez de "nunca enviar"

"Los agentes no envían sin aprobación" convierte a la persona en el mostrador. "Envían todo" es
peligroso. El punto medio: automático en conversaciones que inició el cliente y en plantillas
transaccionales cuyo texto genera el código; **borrador para aprobación** en salientes sin opt-in,
marketing, excepciones y reclamos con dinero. Con la aprobación del SDK (`needsApproval` + `RunState`) la
ejecución se pausa, se guarda y se reanuda horas después en otro proceso, sin perder contexto.

## 5. Presupuestos desde el primer día

Un bucle de herramientas o una conversación hostil pueden gastar mucho en minutos. Cada agente tiene
límite de tokens y USD por ejecución y por día, con **corte duro** (se descarta la respuesta que cruza el
límite) y escalamiento a una persona. La tabla de precios es explícita, con fecha y fuente; un modelo sin
precio no arranca. El triaje usa un modelo barato.

## 6. Privacidad por diseño

- Minimizar: teléfonos y documentos de identidad no llegan al modelo; el correo sí, porque a veces es un
  dato de entrega que hay que confirmar.
- Redactar: todo log pasa por un redactor de secretos y datos personales.
- Trazas sin datos sensibles (`traceIncludeSensitiveData: false`).
- Los ids del canal (lead, hilo) los pone el código, no el texto del cliente.
- El estado local (conversaciones, aprobaciones) tiene permisos `0600` y queda fuera de git.

## 7. Los guardrails son heurísticas

Los detectores de montos, plazos y "pagado/activo" son expresiones regulares en español e inglés. Fallan
hacia el lado seguro (bloquear y pasar a una persona), pero pueden tener falsos positivos (un "mañana" en
una frase de entrega) y falsos negativos (una afirmación muy indirecta). Por eso no son la única defensa:
las herramientas no aceptan montos y la plataforma vuelve a revisar cada mensaje con su propia política.

## 8. Qué sigue simulado (v0.1)

- Las pruebas usan un **servidor MCP simulado** con datos falsos y un **modelo con guion**: verifican el
  cableado (roles, handoffs, aprobaciones, guardrails, presupuestos), no la calidad de las respuestas de un
  modelo real.
- El puente de canales real vive en la plataforma; aquí solo hay un CLI que procesa un turno.
- Los almacenes son archivos locales para un solo proceso; para varias instancias hace falta una base de
  datos.
- La calidad de los prompts se evalúa todavía a mano; falta un set de evaluación con conversaciones reales
  anonimizadas.
