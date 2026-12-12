# Ciclo de captación (marketing autónomo con aprobación humana)

> **English summary.** The `marketing` role runs a 28-day acquisition cycle as scheduled code jobs (no
> model, no extra budget): niche → strategy → material → ads → execute → evaluate → restart. State lives in
> `<OT_DATA_DIR>/marketing/`. It produces **drafts only** (Google Ads search campaign structure and RSA
> copy, LinkedIn posts for the owner, outreach and interview invitations, UTM table) that a human reviews
> with `pnpm marketing`. Nothing is posted, sent or spent by code. Ad guardrails are enforced in code: a
> permanent monthly cap configured by env (the spend cap can lower it, never raise it above the configured
> ceiling), tranche gating, a daily hard stop, auto-pause rules, 50/80/100 % alarms, and **zero ads-API
> calls** unless credentials exist, the cap is > 0, the tranche is released and the ad copy is approved.
> All figures (caps and thresholds) are runtime configuration; the code defaults are illustrative and
> block all spend. This repository ships no Google Ads adapter. Measurement is UTM-only (no pixel, no tag,
> no click IDs). The weekly evaluation joins the CEO digest and reads the platform's read-only
> `get_acquisition_funnel`.

Decisiones de la política del ciclo (las reglas viven en `src/marketing/policy.ts`; cambiar una exige un PR y una
decisión del directorio). Las cifras —topes, compuertas y umbrales— no están en el código: se configuran por
variables de entorno (ver [Variables](#variables)).

1. **Nicho ancla:** empresas pequeñas de tecnología y digitales (agencias, software, tiendas en línea) que hoy
   usan @gmail.
2. **Pauta:** solo Google, con un **tope mensual permanente** (`OT_AD_PERMANENT_CAP_USD`) que se libera por
   tramos: 0 → tramo 1 (calibración, `OT_AD_TRANCHE1_USD`) → tramo 2 (el tope completo). `OT_AD_SPEND_CAP_USD`
   vale 0 hasta que una persona abra la cuenta de Google Ads, cargue el pago y apruebe los textos.
3. **LinkedIn de la persona responsable:** solo orgánico. El ritmo lo define ella
   (`OT_LINKEDIN_POSTS_PER_WEEK`, 0 = sin definir).
4. **Se dice públicamente** que el negocio lo operan agentes de IA y una persona que aprueba.
5. **Entrevistas de validación** en paralelo; no bloquean el arranque.
6. **Medición solo con UTM:** sin píxel, sin etiqueta de Google, sin guardar `gclid`/`fbclid` (Privacidad v1.1).

## Qué corre

Tres tareas de código (rol y horario en `src/jobs/definitions.ts`). Ninguna llama a un modelo, así que los
presupuestos de modelos por rol **no cambian**.

| Tarea                         | Rol         | Cuándo                         | Qué hace                                                                          |
| ----------------------------- | ----------- | ------------------------------ | --------------------------------------------------------------------------------- |
| `marketing-cycle`             | `marketing` | diaria, desde las 08:00 La Paz | Avanza la máquina de fases y deja borradores. No publica, no envía, no gasta.     |
| `marketing-ad-guardian`       | `ceo`       | cada hora                      | Mantiene el gasto dentro del tope. Sin credenciales y tope > 0: cero llamadas.    |
| `marketing-weekly-evaluation` | `ceo`       | lunes 09:00 La Paz             | Sección «Captación» del resumen del CEO, atribuida por UTM, con lectura del ciclo |

Los horarios fijos usan un nuevo campo `at` de la definición de tarea (zona America/La_Paz, UTC−4, sin
horario de verano). Las tareas existentes conservan su regla anterior (23 h / 7 días menos 1 h).

### Fases del ciclo (`src/marketing/cycle.ts`)

Estado en `<OT_DATA_DIR>/marketing/cycle-state.json` (el volumen `/data` de Railway). Un tick es idempotente:
correrlo dos veces el mismo día no cambia nada.

1. **Nicho.** Ciclo 1: el nicho ancla ya está aprobado. Ciclos siguientes: si el ciclo anterior cerró con
   «cambiar mensaje o subsegmento» o «parar y volver a validar», se crea el borrador `niche-proposal-cN` y
   **el ciclo no avanza hasta que la persona responsable lo apruebe**. Con cualquier otra decisión sigue solo.
2. **Estrategia.** Borrador `strategy-cN` (nicho, canales, tramo, KPI y reglas de decisión; incluye lo que dejó el ciclo anterior).
3. **Material.** Genera el paquete de borradores (abajo). Si algún borrador tuviera errores de lint, el ciclo se
   detiene aquí y lo dice en el informe.
4. **Pauta.** Comprueba si hay condiciones para operar anuncios. Si no, **no hay gasto** y el ciclo sigue con lo
   orgánico; cada día vuelve a comprobar y deja constancia cuando se habilita.
5. **Ejecutar.** Cada semana (lunes de La Paz) deja el borrador `weekly-pack-cN-<lunes>` para el directorio:
   pendientes, aprobados, estado de la pauta y qué le toca a la persona responsable. Al día 14 guarda una revisión
   intermedia.
6. **Evaluar.** Al día 28 decide con las reglas de abajo, guarda la evaluación y **reinicia** el ciclo (ciclo N+1,
   fase nicho). Si no hay atribución por UTM reintenta 3 días; después cierra como `no_data` (no inventa resultados).

Reglas de decisión al día 28 (son una guía del plan, no un estándar; gana la primera que coincide). Los umbrales
salen de `cycleDecision` en la política configurada (`OT_AD_POLICY_JSON`):

| Resultado acumulado del ciclo                                    | Decisión                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `quote_created`, `charge_qr_issued` y pagos alcanzan `continue`  | `continue_within_cap`: seguir dentro del tope (subirlo = voto)            |
| 0 `quote_created`                                                | `stop_and_revalidate`: **requiere a la persona responsable** antes de N+1 |
| `quote_started` alcanza `friction` y los pagos quedan por debajo | `fix_friction_or_trust`                                                   |
| `quote_created` y `charge_qr_issued` alcanzan `weakPoint`        | `continue_fix_weak_point`                                                 |
| `quote_created` por debajo de `changeMessageBelow`               | `change_message_or_subsegment`: **requiere a la persona responsable**     |
| otro                                                             | `continue_observing`                                                      |

## Borradores: nada sale sin aprobación humana

Todo lo que saldría hacia afuera queda en `<OT_DATA_DIR>/marketing/drafts/<id>.json` como **borrador**. No existe
herramienta, tarea ni ruta de código que publique, envíe o pague: una persona lee, publica o envía desde su
propia cuenta y aprueba con la CLI.

```bash
pnpm marketing status                      # fase, bloqueos, qué falta para la pauta
pnpm marketing list [--status draft] [--kind linkedin_post]
pnpm marketing show <id>
pnpm marketing approve <id> --by <nombre>  # se niega si el borrador tiene errores de lint
pnpm marketing reject <id> --by <nombre> --reason "…"
pnpm marketing export <carpeta> [--cycle 1]   # escribe el paquete como archivos para revisar
pnpm marketing utm --source linkedin --medium organic --campaign gmail_a_dominio --content gancho1
```

En la imagen de producción no hay `tsx`: usa `node dist/cli/marketing.js …` en lugar de `pnpm marketing …`.

| Tipo de borrador                            | Qué contiene                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ad_campaign`                               | Estructura de la campaña de búsqueda (red, país, puja, presupuestos por tramo, grupos, palabras clave, negativas) |
| `ad_rsa`                                    | Títulos (≤ 30) y descripciones (≤ 90) de un anuncio adaptable por grupo, con URL final con UTM                    |
| `linkedin_post`                             | Publicación para el perfil de la persona responsable y primer comentario con el enlace con UTM                    |
| `outreach_message`                          | Plantillas de mensaje para contactos que nombra **una persona** (con `{{marcadores}}`; no se guardan nombres)     |
| `interview_script` / `interview_invite`     | Guion de 7 preguntas, qué anotar y dos invitaciones                                                               |
| `utm_table`                                 | Convención y enlaces por canal                                                                                    |
| `strategy`, `niche_proposal`, `weekly_pack` | Documentos internos del ciclo                                                                                     |

Los borradores se generan con código determinista (`src/marketing/content.ts` y `generators.ts`): sin modelo y sin costo.
Un borrador existente **nunca se sobrescribe** (puede estar en revisión). Las piezas firmadas (mensajes, invitaciones y la
publicación de trayectoria) usan `OT_OWNER_NAME` y `OT_OWNER_BIO`; si no están definidas, llevan los marcadores
`{{tu_nombre}}` y `{{tu_bio}}` y el lint deja el aviso `placeholder_to_fill` para que una persona los complete.

### Revisión automática (lint) de cada borrador

Un error impide aprobar el borrador; un aviso solo se muestra. Código en `src/marketing/lint.ts`.

- No se nombran proveedores (ElevenLabs), Kaia Pay ni Pay-Bo (en ninguna audiencia).
- Marca de Google: «Google Workspace» completo; prohibido «partner», «socio de Google», «autorizado», «oficial»,
  «certificado por Google»; las piezas que nombran Google Workspace llevan el aviso de marca (los textos de
  anuncio van exentos por el límite de caracteres: el aviso va en la página de destino). «Revendedor
  independiente» produce un **aviso**: solo se usa si la persona responsable aprueba ese texto y la página lo
  repite.
- **Precios:** en textos públicos solo se admiten montos que vengan de la herramienta `get_prices` de la plataforma,
  escritos como marcador `{{price:<sku>}}`. El texto base no lleva precios. Si el precio no está disponible, el borrador falla.
- Contacto público: solo el chat de la web y `hola@oliveratech.com` (sin WhatsApp, teléfono, NIT ni otros correos).
- Todo enlace lleva `utm_source`, `utm_medium` y `utm_campaign`, va a oliveratech.com y no lleva click IDs.
- Sin superlativos ni promesas que no se puedan probar («el mejor precio», «garantizado»…).
- Anuncios (RSA): 3–15 títulos de ≤ 30 caracteres, 2–4 descripciones de ≤ 90, sin `!` ni mayúsculas continuas, sin repetidos.

## Convención de UTM

Medición **solo con UTM**. Valores en minúsculas ASCII `[a-z0-9_]`, de 1 a 40 caracteres (sin acentos ni espacios).

| Parámetro      | Valor                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `utm_source`   | el canal: `google`, `linkedin`, el medio o el evento (`utmSlug("Brújula Digital")` → `brujula_digital`) |
| `utm_medium`   | `cpc`, `organic`, `nota`, `charla`, `outreach` o `interview`                                            |
| `utm_campaign` | el tema, no la fecha: `grupo1_correo`, `grupo2_workspace`, `gmail_a_dominio`, `guia_migracion`…         |
| `utm_content`  | opcional, la variante: `rsa_a`, `gancho2`. No se usa `utm_term`.                                        |

La tabla completa de canales está en `src/marketing/utm.ts` (`UTM_TABLE`) y en el paquete exportado.
**Google Ads:** desactivar el etiquetado automático de la cuenta (si no, Google agrega `gclid` a los enlaces); la
plataforma debe ignorar `gclid`, `gbraid`, `wbraid`, `fbclid` y `msclkid`.

## Contrato con la plataforma: `get_acquisition_funnel` (solo lectura)

La atribución por UTM necesita una herramienta MCP de solo lectura que **hoy la plataforma no ofrece**. El
orquestador la descubre por MCP; sin ella, el informe semanal lo dice («Atribución por UTM: no disponible») y
usa `get_funnel_stats` sin atribución. Permiso: roles `marketing` y `ceo` (espejo en `src/config/roles.ts`).

```jsonc
// entrada
{ "days": 1..90, "group_by": "campaign" | "source" }
// salida (todos los conteos son enteros ≥ 0; sin datos personales)
{
  "days": 7,
  "attribution": "utm_only",
  "rows": [
    { "utm_source": "google", "utm_medium": "cpc", "utm_campaign": "grupo1_correo", "utm_content": "rsa_a",
      "page_view": 80, "cta_chat_opened": 6, "quote_started": 3, "quote_created": 2,
      "charge_qr_issued": 1, "payment_confirmed": 0, "licences_paid": 0 }
  ],
  "unattributed": { "page_view": 30, "cta_chat_opened": 2, "quote_started": 1, "quote_created": 1,
                    "charge_qr_issued": 0, "payment_confirmed": 0, "licences_paid": 0 },
  "tracking": { "paid_page_views_last_24h": 14 }
}
```

Requisitos del lado de la plataforma y de la web (fuera de este repositorio): el chat guarda los cuatro valores UTM
de la URL en la sesión (sin cookies de terceros), cada evento del embudo hereda esa atribución y los valores que no
cumplan la convención se descartan. El orquestador ignora cualquier fila cuyos valores no cumplan `[a-z0-9_]{1,40}`.

## Guardas de pauta en código

Código en `src/marketing/ads/` (`guard.ts` funciones puras, `gateway.ts` la única puerta hacia una cuenta de
anuncios) y `src/marketing/guardian.ts` (el bucle horario). **Falla cerrada.**

- **Tope efectivo** = `min(OT_AD_SPEND_CAP_USD, OT_AD_PERMANENT_CAP_USD)`, y además 0 si `OT_AD_TRANCHE=0`, y como
  máximo `OT_AD_TRANCHE1_USD` mientras el tramo 2 no se haya abierto. El entorno puede bajar el tope, nunca subirlo por
  encima del tope permanente. Tope diario = mensual / 30,4; el presupuesto diario de la plataforma es un porcentaje
  del tope diario (Google puede gastar hasta el doble del presupuesto diario en un día). Los recargos de tarjeta y el
  tipo de cambio se cuentan con un margen contra el mismo tope.
- **Tramos:** una persona pone `OT_AD_TRANCHE=1` al liberar el tramo 1. El **tramo 2** (hasta el tope) se abre solo
  cuando pasan las compuertas: clics mínimos, CPC real máximo, tasa clic → chat mínima, sin rechazos por política y UTM
  funcionando. Es dinero ya aprobado: no hay voto adicional, y el código nunca sube el tope permanente.
- **Alarmas** al 50 % (solo informe), 80 % y 100 % del tope efectivo: una vez por mes cada una; el 80 % y el 100 %
  abren una tarea del tablero con `escalate_to_human` (rol `ceo`). Al 100 % se pausa todo.
- **Pausa global:** tope mensual alcanzado, gasto del día por encima de un múltiplo del tope diario, gasto de la última
  hora anómalo, diferencia con el libro contable por encima del margen configurado, pago fallido, aviso de cuenta,
  reserva de licencias ≤ 1, o demasiadas horas sin atribución.
- **Pausa por campaña** (`evaluateCampaign`): palabra clave con gasto y clics sin chat, gasto sin cotización iniciada,
  gasto sin chats, CPC alto, costo por chat alto, costo por `quote_started` (CPL) alto, CAC por licencia por encima de
  `OT_AD_CAC_MAX_USD`, rechazo de política y seguimiento roto (clics sin `page_view` en 24 h). Cada regla tiene sus
  umbrales en la política. Una regla con datos desconocidos se **omite**, nunca se adivina.
- **Reasignación semanal** entre campañas: como máximo una fracción del presupuesto semanal de la peor, solo si es
  bastante peor que la mejor, una vez por campaña por semana y nunca hacia una campaña sin datos mínimos. El total
  nunca crece.
- **Modos de `GuardedAds`:** `off` (sin credenciales o sin adaptador: **cero llamadas**), `pause_only` (hay credenciales pero
  el tope es 0, el tramo no está liberado o los textos no están aprobados: solo puede leer y **pausar**) y `active`
  (todo cumplido). Una campaña pausada por `policy_disapproval` o `cac_over_max` no se puede reanudar por código.
  La interfaz no tiene ningún método para crear campañas, anuncios, palabras clave ni públicos.
- **Este repositorio no incluye adaptador de Google Ads.** El adaptador (`AdsPlatform`) se conecta en
  `src/marketing/runtime.ts`.

> **Decisión de diseño.** Con credenciales presentes pero el tope en 0, el guardián **lee la cuenta y pausa**
> las campañas activas (nunca gasta). Es la única forma de que «tope 0 = no se gasta» se cumpla con campañas ya
> creadas. Si prefieres «cero llamadas incluso con tope 0», se cambia `adsMode` en `src/marketing/ads/gateway.ts`.

### Variables

Los valores por defecto del código son **ilustrativos** y, para los topes, 0 (no se puede gastar nada).

| Variable                                                                                          | Valor / efecto                                                                                                              |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `OT_AD_SPEND_CAP_USD`                                                                             | Tope mensual operativo. `0` = sin gasto. Un valor mayor que `OT_AD_PERMANENT_CAP_USD` se recorta a ese tope.                |
| `OT_AD_PERMANENT_CAP_USD`                                                                         | Tope mensual permanente aprobado por el directorio. Por defecto 0.                                                          |
| `OT_AD_TRANCHE1_USD`                                                                              | Tope del tramo 1 (calibración). Por defecto 0; no puede superar el tope permanente.                                         |
| `OT_AD_TRANCHE`                                                                                   | `0` o `1` (una persona liberó el tramo 1). Con `1` exige los tres topes anteriores > 0.                                     |
| `OT_AD_CAC_MAX_USD`                                                                               | Costo máximo por licencia en la prueba. Por defecto, el `defaultCacMaxUsd` de la política.                                  |
| `OT_AD_POLICY_JSON`                                                                               | JSON opcional que reemplaza umbrales (compuertas, pausas, margen de cambio, alarmas, reglas de decisión). Validado con zod. |
| `OT_LINKEDIN_POSTS_PER_WEEK`                                                                      | Ritmo de LinkedIn. 0 = sin definir (no se agenda nada).                                                                     |
| `OT_OWNER_NAME`, `OT_OWNER_BIO`                                                                   | Opcionales: firma de los borradores. Sin ellas, los textos llevan `{{tu_nombre}}` / `{{tu_bio}}`.                           |
| `OT_GOOGLE_ADS_CUSTOMER_ID`, `_DEVELOPER_TOKEN`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_REFRESH_TOKEN` | Todas o ninguna. Solo se registra que existen; nunca se leen a `Config` ni a logs.                                          |

Las claves aceptadas por `OT_AD_POLICY_JSON` están en `adPolicyOverrideSchema` (`src/marketing/policy.ts`). Los objetos
anidados se combinan clave por clave con los valores por defecto; una clave desconocida o un valor fuera de rango
impide arrancar (el error nombra la variable, nunca el valor).

## Qué le toca a la persona responsable

1. Revisar los borradores (`pnpm marketing export` o `list`/`show`) y aprobar o rechazar.
2. Abrir la cuenta de Google Ads (modo experto, **sin campaña** al inicio; USD; zona America/La_Paz; 2FA; verificación del anunciante) con una cuenta de Google de Olivera Tech.
3. Cargar el medio de pago (los recargos salen del margen reservado) y **desactivar el etiquetado automático**.
4. Dar acceso por API (proyecto de Google Cloud, token de desarrollador y credenciales OAuth) y guardar los valores en el gestor de secretos del despliegue, nunca en git.
5. Aprobar `ad-campaign-c1` y los `ad-rsa-c1-*` (y decidir si se usa «Revendedor independiente»).
6. Crear la campaña a mano con esa estructura y, cuando quiera empezar, configurar `OT_AD_PERMANENT_CAP_USD`, `OT_AD_TRANCHE1_USD`, `OT_AD_SPEND_CAP_USD` y `OT_AD_TRANCHE=1`.
7. Fijar el ritmo de LinkedIn (`OT_LINKEDIN_POSTS_PER_WEEK`), hacer las entrevistas y publicar o enviar lo aprobado desde su propia cuenta.
