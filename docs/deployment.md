# Despliegue (worker en Railway)

> **English summary.** The orchestrator runs as one long-lived worker (`node dist/cli/worker.js`, built
> with the included multi-stage `Dockerfile`, non-root, no dev dependencies). It polls the platform's
> messaging work queue through the `attention` identity, runs one turn per pending conversation, delivers
> the reply in the inbound thread, marks the work item handled, runs due supervisory jobs, and serves
> `GET /healthz` on `PORT`. Deploy it on Railway from this repository with `railway.json` (Dockerfile
> builder, healthcheck `/healthz`, restart on failure, **exactly one replica**), a volume mounted at
> `/data` (`OT_DATA_DIR=/data`), and variables with one platform token per agent. Start with
> `OT_AGENTS_ENABLED=false`, check health and logs, then enable. The kill switch is read at startup:
> change it and restart. No secrets belong in this repository; every value below is a placeholder.

## Qué corre

Un solo proceso, `node dist/cli/worker.js` (`pnpm start`; en desarrollo `pnpm worker`):

- **Cola de mensajería:** cada `OT_WORKER_POLL_SECONDS` (o `OT_WORKER_IDLE_POLL_SECONDS` si la cola
  estaba vacía) consulta `list_pending_conversations` con la identidad de `attention`. Por cada ítem, del
  más antiguo al más nuevo: lee la conversación, corre un turno del orquestador, entrega la respuesta con
  `send_message` (`kind=reply` en el hilo entrante) y marca el ítem con `mark_conversation_handled`.
  Detalle en [arquitectura.md](arquitectura.md#worker-cola-de-mensajería).
- **Tareas de supervisión:** cada `OT_WORKER_JOBS_CHECK_MINUTES` corre las tareas vencidas con la misma
  lógica que `pnpm jobs run-due` (informes en `/data/digests/`, última ejecución en
  `/data/jobs-last-run.json`). Las de roles sin token se saltan con una línea de log.
- **Salud:** `GET /healthz` en `PORT` → `200 {"ok":true,"agentsEnabled":…,"lastPollAt":…,"pendingKnown":…}`.
  Sin datos de conversaciones ni personales. Arranca antes de la primera consulta, así que pasa el
  healthcheck aunque la plataforma no responda todavía.
- **Apagado ordenado:** con `SIGTERM`/`SIGINT` termina el ítem en curso, cierra las conexiones y sale con 0.

## Imagen

`Dockerfile` multi-etapa: compila con todas las dependencias y la imagen final solo lleva las de
producción y `dist/` (sin `tsx` ni herramientas de desarrollo), arranca un instante como root solo para dejar `/data` en manos del usuario `node` (los volúmenes de Railway se montan como root) y luego baja privilegios con `setpriv`: el worker corre como `node` (no root),
con `OT_DATA_DIR=/data` y `EXPOSE 8080`. `.dockerignore` deja fuera `.env*`, `data/`, `.git` y
`node_modules`.

```bash
docker build -t oliveratech-agents .
docker run --rm -p 8080:8080 -v "$PWD/data:/data" --env-file .env oliveratech-agents
```

## Railway paso a paso

1. **Servicio:** en tu proyecto de Railway, crea un servicio desde este repositorio (o tu fork).
   `railway.json` ya fija: builder `DOCKERFILE`, `healthcheckPath` `/healthz`, reinicio `ON_FAILURE` con
   hasta 5 reintentos y `numReplicas: 1`.
2. **Volumen:** adjunta un volumen al servicio montado en `/data`. Ahí viven conversaciones, aprobaciones
   pendientes, consumo diario, informes y el registro de idempotencia del worker. Si el worker no puede
   escribir en el volumen, sale al arrancar con `OT_DATA_DIR is not writable…`. La imagen ya lo resuelve: su
   entrypoint (`docker/entrypoint.sh`) hace `chown` de `OT_DATA_DIR` y baja a `node`. No pongas `RAILWAY_RUN_UID` ni
   un `USER` fijo en el `Dockerfile`, o el entrypoint no podrá corregir los permisos.
3. **Variables** (solo marcadores; los valores reales van en Railway, nunca en git):

   | Variable                                                                                 | Valor                                                                                                                        |
   | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
   | `OT_DATA_DIR`                                                                            | `/data`                                                                                                                      |
   | `OPENAI_API_KEY`                                                                         | referencia a una variable compartida del proyecto, p. ej. `${{shared.OPENAI_API_KEY}}`                                       |
   | `OT_PLATFORM_MCP_URL`                                                                    | `https://<tu-plataforma>/mcp` o, por la red privada de Railway, `http://<servicio-plataforma>.railway.internal:<puerto>/mcp` |
   | `OT_MCP_TOKEN_ATTENTION`, `_SALES`, `_SUPPORT`                                           | obligatorios: un token **distinto** por agente, creado en la plataforma con `pnpm board create-agent <nombre> <rol>`         |
   | `OT_MCP_TOKEN_CEO`, `_FINANCE_SUPERVISOR`, `_MARKETING`, `_QA`                           | opcionales (sin token, sus tareas se saltan)                                                                                 |
   | `OT_AGENTS_ENABLED`                                                                      | `false` en el primer despliegue                                                                                              |
   | `OT_BUDGET_*`                                                                            | opcional; por defecto USD 0,05 por ejecución y USD 0,25 por día y agente ([costos.md](costos.md))                            |
   | `OT_AD_SPEND_CAP_USD`                                                                    | `0` (la pauta se libera según [captacion.md](captacion.md))                                                                  |
   | `OT_WORKER_POLL_SECONDS`, `OT_WORKER_IDLE_POLL_SECONDS`, `OT_WORKER_MAX_ITEMS_PER_CYCLE` | opcionales (10, 30, 10)                                                                                                      |
   | `OT_WORKER_JOBS_CHECK_MINUTES`                                                           | opcional (15; `0` = no correr tareas desde el worker)                                                                        |
   | `PORT`                                                                                   | lo define Railway; por defecto 8080                                                                                          |

   La URL solo acepta `https`, o `http` para `localhost` y nombres `<servicio>.railway.internal`; nunca
   credenciales ni parámetros en la URL.

4. **Réplicas:** **exactamente una**. El estado vive en archivos del volumen y la cola se procesa de a un
   ítem: dos réplicas podrían responder dos veces al mismo cliente. No actives el escalado horizontal.

## Primer arranque (checklist)

1. Despliega con `OT_AGENTS_ENABLED=false` (puede arrancar incluso sin `OPENAI_API_KEY`: con el kill
   switch apagado nunca llama al modelo).
2. Verifica `GET /healthz` (200, `agentsEnabled:false`) y los logs: `platform connected` por cada rol con
   su número de herramientas (`attention` debe tener 18) y, cada 10 minutos, cuántas conversaciones
   esperan.
3. Si aparecen `worker cycle failed; backing off`, revisa URL y tokens: el worker reintenta con backoff
   exponencial (5 s → 5 min) y se reconecta solo.
4. Con todo en orden, pon `OT_AGENTS_ENABLED=true` y reinicia el servicio. Sigue los primeros turnos en
   los logs (`turn finished`, `reply delivered`) y en el tablero de la plataforma.

## Kill switch

`OT_AGENTS_ENABLED` se lee **al arrancar**: cámbialo en Railway y reinicia (o redespliega) el servicio.
Apagado, el worker no llama al modelo, no corre turnos, no entrega ni marca nada: las conversaciones quedan
abiertas en la plataforma para que las atienda una persona, y el worker sigue consultando la cola a un
ritmo lento (al menos cada 60 s) solo para informar cuántas esperan.

## Aprobaciones humanas en el servicio

Las aprobaciones pendientes se guardan en el volumen (`/data/approvals/`). Para decidirlas, abre una shell
en el servicio (p. ej. `railway ssh`) y usa el CLI compilado:

```bash
node dist/cli/approvals.js list
node dist/cli/approvals.js approve <id> --by <persona>
```

Mientras una aprobación está pendiente, el worker deja abierto el ítem de la cola, no re-ejecuta el turno
ni vuelve a escalar; cuando se decide, marca el ítem como atendido. Limitación actual: la respuesta de la
ejecución reanudada la imprime el CLI y no se entrega automáticamente por el canal de mensajería;
compártela por la plataforma.

## Tareas programadas: alternativa con cron

Si prefieres no correr las tareas dentro del worker, pon `OT_WORKER_JOBS_CHECK_MINUTES=0` y programa
`node dist/cli/jobs.js run-due` (p. ej. cada hora) con un servicio cron que use la misma imagen, el mismo
volumen y las mismas variables. No corras ambas cosas a la vez.

## Respaldo de `/data`

El volumen contiene conversaciones (datos personales), aprobaciones pendientes y consumo diario. Respáldalo
periódicamente con las herramientas de volúmenes de Railway, guarda los respaldos cifrados y con acceso
restringido, y bórralos según tu política de retención. Perder el volumen no pierde dinero ni pedidos (eso
vive en la plataforma), pero sí el historial de conversaciones, las aprobaciones pendientes y el registro
de idempotencia.

## Costo estimado del servicio

No se publican montos internos. Estímalo con los precios públicos por segundo de Railway listados en
[costos.md](costos.md#worker-en-railway) y tus propias mediciones. Supuesto de **orden de magnitud, a
medir**: un worker Node en reposo usa alrededor de 0,1 vCPU y 150–250 MB de RAM, más un volumen de 1 GB.
El gasto en modelos tiene su propio techo por presupuesto (USD 0,25 por día y agente por defecto).
