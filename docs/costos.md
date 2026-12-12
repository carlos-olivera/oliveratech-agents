# Costos

> **English summary.** How costs are kept small: one backend (with Postgres + pgvector) on a Railway Hobby
> plan, static site on Cloudflare Pages free, PostHog free tier (EU, cookieless), Resend for transactional
> email, ElevenLabs for web voice, OpenAI models with a cheap model for triage. Monthly opex has a cap set
> by the owner (amount not published). Savings: no elastic IP / NAT gateway, a single backend, caching
> (knowledge base, prices, prompt caching), per-agent budgets with a hard cut, no paid ads in the first
> milestone. Public list prices below were checked on 2026-12-05 at the linked sources; re-check before
> relying on them. Example: one sales conversation ≈ USD 0.014 with the default models (assumed token counts).
> Default model budget: USD 0.05 per run and USD 0.25 per day per agent, so 7 agents × USD 0.25 = at most
> ≈ USD 52.5 per month of model spend if every agent hit its daily cap every day.

Precios **públicos de lista**, consultados el **5 de diciembre de 2026** en las fuentes enlazadas. Cambian:
verifica el precio vigente antes de decidir. No se publican aquí montos internos (presupuesto, saldos ni costos de proveedores).

## Servicios y por qué

| Servicio                                                                                   | Para qué                                                                              | Por qué este                                                                                                               | Precio público (5 dic 2026)                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Railway](https://railway.com/pricing) plan Hobby                                          | **Un solo backend** (la plataforma MCP + webhooks) y Postgres con pgvector (KB y CRM) | Un servicio y una base, sin infraestructura que administrar; uso medido por segundo                                        | USD 5/mes con USD 5 de uso incluido; luego vCPU USD 0,00000772/s (≈ USD 20 por vCPU-mes), memoria USD 0,00000386 por GB/s (≈ USD 10 por GB-mes), volumen USD 0,00000006 por GB/s (≈ USD 0,16 por GB-mes), egreso USD 0,05/GB. Postgres con pgvector vía plantilla (p. ej. [railway.com/deploy/pgvector](https://railway.com/deploy/pgvector)) |
| [Cloudflare Pages](https://developers.cloudflare.com/pages/platform/limits/) plan gratuito | Sitio estático                                                                        | Sin servidor: la web no consume el backend                                                                                 | Gratis: 500 builds/mes; sitios, solicitudes y ancho de banda ilimitados ([producto](https://www.cloudflare.com/en-gb/developer-platform/products/pages/))                                                                                                                                                                                     |
| [PostHog](https://posthog.com/pricing) plan gratuito, región UE, modo sin cookies          | Analítica web del embudo                                                              | Privacidad por diseño: región UE y [`cookieless_mode`](https://posthog.com/docs/libraries/js/config) sin banner de cookies | 1.000.000 de eventos/mes gratis; luego por evento según la página de precios                                                                                                                                                                                                                                                                  |
| [Resend](https://resend.com/pricing)                                                       | Correo transaccional (avisos de cotización y pago)                                    | API simple; el plan gratuito alcanza al volumen inicial                                                                    | Gratis: 3.000 correos/mes, 100/día; Pro USD 20/mes (50.000 correos)                                                                                                                                                                                                                                                                           |
| [ElevenLabs](https://elevenlabs.io/pricing)                                                | Voz web (agente conversacional)                                                       | Voz natural en español; usa el mismo MCP como cliente                                                                      | Ver precio vigente en https://elevenlabs.io/pricing y https://elevenlabs.io/pricing/api (planes por uso y agentes conversacionales por minuto)                                                                                                                                                                                                |
| [OpenAI API](https://developers.openai.com/api/docs/pricing)                               | Modelos de los agentes                                                                | Agents SDK nativo; caché de prompts automática                                                                             | Ver tabla de modelos abajo                                                                                                                                                                                                                                                                                                                    |

### Modelos (USD por 1 millón de tokens, nivel Standard, contexto corto)

Fuente: https://developers.openai.com/api/docs/pricing (5 dic 2026). Mismo contenido en
[`src/config/model-prices.ts`](../src/config/model-prices.ts), que usa el control de presupuesto.

| Modelo          | Entrada | Entrada en caché | Salida | Uso por defecto                                                                    |
| --------------- | ------: | ---------------: | -----: | ---------------------------------------------------------------------------------- |
| `gpt-5.4-nano`  |    0,20 |             0,02 |   1,25 | `attention` (triaje), `qa`                                                         |
| `gpt-5.4-mini`  |    0,75 |            0,075 |   4,50 | `sales`, `support`, `ceo`, `finance_supervisor`, `marketing`                       |
| `gpt-5-nano`    |    0,05 |            0,005 |   0,40 | alternativa barata                                                                 |
| `gpt-5-mini`    |    0,25 |            0,025 |   2,00 | alternativa                                                                        |
| `gpt-5.4`       |    2,50 |             0,25 |  15,00 | no usado por defecto                                                               |
| `gpt-6-luna`    |    0,10 |             0,01 |   0,50 | alternativa (algunos modelos nuevos cobran además escritura de caché; no modelado) |
| `gpt-6.1-terra` |    1,00 |             0,05 |   5,00 | alternativa                                                                        |

La [caché de prompts](https://developers.openai.com/api/docs/guides/prompt-caching) se aplica
automáticamente en los modelos compatibles (prefijos de 1.024 tokens o más).

## Fórmula por conversación

Costo de una llamada al modelo:

```
costo = (entrada − entrada_en_caché) × p_entrada + entrada_en_caché × p_caché + salida × p_salida
```

Una conversación = suma de las llamadas de todos los agentes que intervienen.

**Ejemplo (tokens supuestos, no medidos):** una conversación de compra.

| Agente                       | Llamadas | Entrada por llamada (de ella en caché) | Salida por llamada |                                                            Costo |
| ---------------------------- | -------: | -------------------------------------- | -----------------: | ---------------------------------------------------------------: |
| `attention` (`gpt-5.4-nano`) |        2 | 3.000 (2.000)                          |                150 |  2 × (1.000×0,20 + 2.000×0,02 + 150×1,25) / 10⁶ ≈ **USD 0,0009** |
| `sales` (`gpt-5.4-mini`)     |        4 | 6.000 (4.000)                          |                300 | 4 × (2.000×0,75 + 4.000×0,075 + 300×4,50) / 10⁶ ≈ **USD 0,0126** |
| **Total**                    |          |                                        |                    |                                                  **≈ USD 0,014** |

Sin caché, el mismo ejemplo costaría ≈ USD 0,025: las instrucciones largas y estables (prompts al inicio,
contexto variable al final) se pagan casi una sola vez.

## Decisiones de ahorro

- **Tope mensual de gasto operativo** fijado por el dueño. El monto no se publica; cualquier servicio
  nuevo o gasto fuera de ese tope es decisión humana.
- **Sin IP elástica ni NAT gateway** ni redes administradas: un solo backend con salida estándar.
- **Un solo backend**: la plataforma es a la vez CRM, servidor MCP y camino del dinero; el sitio es
  estático y los canales son clientes del mismo MCP.
- **Caché**: la base de conocimiento y los precios se sirven desde la plataforma (sin recalcular en cada
  turno); la caché de prompts del proveedor abarata las instrucciones repetidas; el historial por
  conversación se recorta a los últimos 40 ítems.
- **Presupuesto por agente con corte duro**: tokens y USD por ejecución y por día (`OT_BUDGET_*`). Cada
  llamada limita `maxTokens` a lo que queda; si una respuesta cruza el límite se descarta, se detiene la
  ejecución, se escala a una persona y se registra. Un modelo sin precio en la tabla no arranca.
- **Modelo barato para el triaje** (`attention`) y modelo más capaz solo donde hace falta (ventas, soporte).
- **Sin streaming** en los agentes: permite verificar el presupuesto antes de que salga cualquier texto.
- **Sin pauta pagada en el primer hito**: no hay herramientas de anuncios y `OT_AD_SPEND_CAP_USD=0`
  bloquea por código cualquier intento.
- **Tareas de supervisión diarias o semanales**, no continuas.
- **Ciclo de captación (`marketing-cycle`, `marketing-ad-guardian`, `marketing-weekly-evaluation`)**: son tareas de
  código, sin modelo: no consumen presupuesto de modelos y los topes por rol no cambian. La pauta (USD 50 al mes como
  máximo, solo Google) es un gasto aparte y sigue en 0 hasta que Carlos la libere ([captacion.md](captacion.md)).
  Con el presupuesto diario de la plataforma al 60 % del tope diario, el gasto medio esperado del tramo 1 queda cerca de
  USD 18 al mes (el tope duro sigue siendo USD 30, y luego 50).

## Valores por defecto de presupuesto

| Límite                        | Por defecto |   `sales` | `support` | Variable                                                      |
| ----------------------------- | ----------: | --------: | --------: | ------------------------------------------------------------- |
| Tokens por ejecución y agente |      60.000 |   250.000 |   250.000 | `OT_BUDGET_RUN_MAX_TOKENS` / `OT_BUDGET_<ROL>_RUN_MAX_TOKENS` |
| USD por ejecución y agente    |        0,05 |      0,20 |      0,20 | `OT_BUDGET_RUN_MAX_USD` / `OT_BUDGET_<ROL>_RUN_MAX_USD`       |
| Tokens por día y agente       |   2.000.000 | 6.000.000 | 3.000.000 | `OT_BUDGET_DAY_MAX_TOKENS` / `OT_BUDGET_<ROL>_DAY_MAX_TOKENS` |
| USD por día y agente          |        0,25 |      2,00 |      1,00 | `OT_BUDGET_DAY_MAX_USD` / `OT_BUDGET_<ROL>_DAY_MAX_USD`       |

`sales` y `support` tienen topes propios porque en un turno hacen varias llamadas y cada una reenvía el prompt
largo y los esquemas de herramientas (≈ 10.000 a 15.000 tokens de entrada por llamada; los tokens en caché
cuentan para el tope de tokens). Con 60.000 tokens / USD 0,05 por ejecución, ventas se cortaba en la 4.ª o 5.ª
llamada (justo después de `create_quote`) y la conversación pasaba a una persona. Las variables globales
`OT_BUDGET_*` siguen aplicando a todos los roles (también a estos) y las de rol a cada uno.

Con estos valores, el gasto en modelos tiene un **techo**: 5 agentes × USD 0,25 + USD 2,00 (`sales`) + USD 1,00
(`support`) = USD 4,25 por día, es decir **como máximo ≈ USD 127,5 al mes** (30 días) si todos los agentes
llegaran a su tope todos los días.
El uso normal debería quedar muy por debajo (ver el ejemplo por conversación). Al llegar al tope, el agente
se corta y la conversación pasa a una persona. El tope de pauta pagada sigue en 0 (`OT_AD_SPEND_CAP_USD`).

Ajústalos a tu volumen y a tu tope mensual. El consumo diario por rol queda en `data/usage/`.

## Worker en Railway

El worker (`node dist/cli/worker.js`) es un proceso Node liviano: pasa casi todo el tiempo esperando la
siguiente consulta a la cola. Para estimar su costo usa los precios por segundo de Railway de la tabla de
arriba con **tus mediciones**. Como **supuesto de orden de magnitud, a medir**: un worker en reposo usa del
orden de 0,1 vCPU y 150–250 MB de RAM, más un volumen de 1 GB para `/data`. Multiplica cada recurso por su
precio por segundo y por los segundos del mes, y compara con el uso incluido del plan; luego verifica el
consumo real en el panel de métricas del servicio. Ver [deployment.md](deployment.md).
