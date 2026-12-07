import {
  AD_GROUPS,
  AD_NEGATIVES,
  INTERVIEW_QUESTIONS,
  INTERVIEW_RECORD_FIELDS,
  interviewInvites,
  LANDING_REQUIREMENTS,
  linkedinPosts,
  NO_OWNER,
  outreachMessages,
  type Owner,
  type PostCopy,
} from './content.js';
import { computeCaps } from './ads/guard.js';
import type { DraftInput } from './drafts.js';
import { DECISION_TEXT, type CycleDecision } from './evaluation.js';
import { cpLength, hasErrors, lintRsa, lintText, RSA_LIMITS, type LintIssue, type Audience } from './lint.js';
import { BRAND_NOTICE, CYCLE, DECISIONS, DEFAULT_AD_POLICY, FUNNEL_EVENTS, type AdPolicy } from './policy.js';
import { buildUtmUrl, UTM_TABLE } from './utm.js';

/**
 * Draft generators. Deterministic (no model, no cost): they turn the copy bank into drafts, resolve any
 * `{{price:<sku>}}` placeholder ONLY from the platform's price tool output, and lint everything. Output is
 * a list of DraftInput that the job saves as drafts for a human approver. Nothing is posted, sent or spent
 * here. Caps and thresholds shown in the drafts come from the configured `AdPolicy` (never from this file).
 */

export interface PackOptions {
  /** Resolved ad policy (from the environment); defaults to the illustrative one. */
  policy?: AdPolicy;
  /** Sender of signed pieces (OT_OWNER_NAME / OT_OWNER_BIO). */
  owner?: Owner;
}

/** Display strings per SKU, taken from the platform's get_prices (never from this repo). */
export type PriceMap = Readonly<Record<string, string>>;

const PRICE_PLACEHOLDER = /\{\{price:([a-z0-9_.-]{1,60})\}\}/gi;
const FILL_PLACEHOLDER = /\{\{(?!price:)[^}]{1,120}\}\}/g;

export function renderPrices(
  text: string,
  prices: PriceMap = {},
): { text: string; used: string[]; unresolved: string[] } {
  const used: string[] = [];
  const unresolved: string[] = [];
  const out = text.replace(PRICE_PLACEHOLDER, (m, sku: string) => {
    const p = prices[sku];
    if (!p) {
      unresolved.push(sku);
      return m;
    }
    used.push(p);
    return p;
  });
  return { text: out, used, unresolved };
}

interface Piece {
  /** What would be published or sent (linted as public). */
  publishable: string;
  /** Reviewer-only notes (linted as internal). */
  notes?: string;
  audience?: Audience;
  requireBrandNotice?: boolean;
  prices?: PriceMap;
  extra?: LintIssue[];
}

function lintPiece(p: Piece): { publishable: string; lint: LintIssue[] } {
  const r = renderPrices(p.publishable, p.prices);
  const lint: LintIssue[] = [
    ...lintText(r.text, {
      audience: p.audience ?? 'public',
      requireBrandNotice: p.requireBrandNotice ?? false,
      allowedPrices: r.used,
    }),
    ...(p.notes ? lintText(p.notes, { audience: 'internal' }) : []),
    ...(p.extra ?? []),
  ];
  for (const sku of r.unresolved)
    lint.push({
      code: 'price_unresolved',
      severity: 'error',
      message: `Price {{price:${sku}}} is not available from the platform price tools.`,
    });
  if (FILL_PLACEHOLDER.test(r.text))
    lint.push({
      code: 'placeholder_to_fill',
      severity: 'warning',
      message: 'A human must fill the {{placeholders}} before using this text.',
    });
  FILL_PLACEHOLDER.lastIndex = 0;
  return { publishable: r.text, lint };
}

const es2 = (n: number) => n.toFixed(2).replace('.', ',');

const STATUS_LINE =
  '> **BORRADOR.** No se publica, no se envía y no se gasta nada sin la aprobación de la persona responsable.';

const usd0 = (n: number) => `USD ${es2(n)}`;

const mdList = (items: readonly string[]) => items.map((i) => `- ${i}`).join('\n');
const quote = (text: string) =>
  text
    .split('\n')
    .map((l) => `> ${l}`.trimEnd())
    .join('\n');

// ---------------------------------------------------------------------------------------------- ads

export function generateAdDrafts(cycle: number, prices: PriceMap = {}, o: PackOptions = {}): DraftInput[] {
  const out: DraftInput[] = [];
  const policy = o.policy ?? DEFAULT_AD_POLICY;
  const base = {
    capEnvUsd: policy.permanentMonthlyCapUsd,
    cacMaxUsd: policy.defaultCacMaxUsd,
    hasCredentials: false,
    policy,
  };
  const t1 = computeCaps({ ...base, tranche: 1 }, false);
  const t2 = computeCaps({ ...base, tranche: 1 }, true);
  const groups = AD_GROUPS.map((g) => ({
    key: g.key,
    intent: g.intent,
    keywords: g.keywords,
    finalUrl: buildUtmUrl(g.utm),
  }));

  const structure = {
    campaign: `ot_search_bo_c${cycle}`,
    network: { search: true, searchPartners: false, displayExpansion: false },
    location: { country: 'BO', targeting: 'presence (personas ubicadas en Bolivia)' },
    language: 'es',
    bidding: { strategy: 'Maximizar clics con CPC máximo', maxCpcUsd: policy.autoPause.cpcOver.cpcUsd },
    budgetUsdPerDay: { tranche1: t1.platformDailyBudgetUsd, tranche2: t2.platformDailyBudgetUsd },
    capsUsdPerMonth: { tranche1: t1.monthlyUsd, tranche2: t2.monthlyUsd },
    adGroups: groups,
    negativeKeywords: [...AD_NEGATIVES],
    autoTagging: false,
    noCompetitorBidding: true,
  };

  const body = [
    STATUS_LINE,
    '',
    `# Campaña de búsqueda de Google · ciclo ${cycle}`,
    '',
    'Estructura para que la persona responsable la **cree a mano** en Google Ads cuando abra la cuenta. El agente no crea campañas, anuncios, palabras clave ni públicos: solo opera (pausa, ajusta el presupuesto dentro del tope) lo que una persona aprobó y creó.',
    '',
    '## Configuración',
    '',
    `- **Nombre:** \`${structure.campaign}\` · **Red:** solo búsqueda de Google (sin socios de búsqueda ni Display).`,
    '- **País:** Bolivia, presencia (personas ubicadas en Bolivia, no «interés»). **Idioma:** español.',
    `- **Puja:** maximizar clics con CPC máximo de ${usd0(structure.bidding.maxCpcUsd)} (coincide con el umbral de pausa por CPC).`,
    t2.monthlyUsd > 0
      ? `- **Presupuesto diario de la plataforma:** ${usd0(t1.platformDailyBudgetUsd)} en el tramo 1 (tope mensual ${usd0(t1.monthlyUsd)}) y ${usd0(t2.platformDailyBudgetUsd)} en el tramo 2 (tope mensual ${usd0(t2.monthlyUsd)}). Es el ${policy.platformDailyBudgetPctOfDailyCap} % del tope diario, porque Google puede gastar hasta el doble del presupuesto diario en un día; el guardián cubre el resto.`
      : '- **Presupuesto diario de la plataforma:** sin definir. `OT_AD_PERMANENT_CAP_USD` u `OT_AD_TRANCHE1_USD` están en 0: no se puede gastar nada.',
    '- **Etiquetado automático (gclid): DESACTIVADO.** Los enlaces llevan UTM manual; no hay etiqueta ni píxel (Privacidad v1.1).',
    '- **No pujar por nombres de competidores.**',
    '',
    '## Grupos de anuncios',
    '',
    ...AD_GROUPS.flatMap((g) => [
      `### ${g.key}`,
      '',
      g.intent,
      '',
      `URL final: ${buildUtmUrl(g.utm)}`,
      '',
      'Palabras clave:',
      mdList(g.keywords.map((k) => (k.match === 'exact' ? `[${k.text}]` : `"${k.text}"`))),
      '',
    ]),
    '## Palabras clave negativas (desde el día 1)',
    '',
    mdList(AD_NEGATIVES),
    '',
    '## Requisitos de la página de destino',
    '',
    mdList(LANDING_REQUIREMENTS),
    '',
    '## Quién activa qué',
    '',
    '- Tramo 0: cuenta abierta, sin campaña. Tramo 1: la persona responsable crea esta campaña y pone `OT_AD_TRANCHE=1` y `OT_AD_SPEND_CAP_USD` (nunca por encima de `OT_AD_PERMANENT_CAP_USD`); el código limita el gasto a `OT_AD_TRANCHE1_USD` hasta pasar las compuertas.',
    `- Compuertas al tramo 2 (automáticas, dentro del tope ya aprobado): ≥ ${policy.gates.minClicks} clics, CPC real ≤ ${usd0(policy.gates.maxCpcUsd)}, clic → chat ≥ ${Math.round(policy.gates.minClickToChatRate * 1000) / 10} %, sin rechazos por política y UTM funcionando.`,
  ].join('\n');
  const c = lintPiece({ publishable: body, audience: 'internal' });
  out.push({
    id: `ad-campaign-c${cycle}`,
    kind: 'ad_campaign',
    cycle,
    title: `Campaña de búsqueda (estructura) · ciclo ${cycle}`,
    body: c.publishable,
    data: structure,
    lint: c.lint,
  });

  for (const g of AD_GROUPS) {
    const rsa = lintRsa(g.headlines, g.descriptions);
    const pub = [...g.headlines, ...g.descriptions].join('\n');
    const lp = lintPiece({ publishable: pub, audience: 'public', prices });
    const text = [
      STATUS_LINE,
      '',
      `# Anuncio de búsqueda adaptable (RSA) · ${g.key} · ciclo ${cycle}`,
      '',
      `URL final: ${buildUtmUrl(g.utm)}`,
      '',
      `## Títulos (máx. ${RSA_LIMITS.headlineMax} caracteres)`,
      '',
      ...g.headlines.map((h) => `- ${h} (${cpLength(h)})`),
      '',
      `## Descripciones (máx. ${RSA_LIMITS.descriptionMax} caracteres)`,
      '',
      ...g.descriptions.map((d) => `- ${d} (${cpLength(d)})`),
      '',
      '## Notas para la persona responsable',
      '',
      '- Las descripciones que dicen «Revendedor independiente» solo se usan si apruebas esa frase y la página de destino lo dice también.',
      `- El aviso de marca va en la página de destino: «${BRAND_NOTICE}»`,
      '- «Google Workspace» aparece solo en descripciones, completo y como descripción del producto; nada de «oficial», «autorizado», «partner» ni «socio de Google».',
      '- Sin precios en los textos. Si luego quieres uno, se usa un marcador de precio por SKU y su valor sale de la herramienta de precios de la plataforma.',
    ].join('\n');
    out.push({
      id: `ad-rsa-c${cycle}-${g.key}`,
      kind: 'ad_rsa',
      cycle,
      title: `Anuncio RSA ${g.key} · ciclo ${cycle}`,
      body: text,
      data: {
        adGroup: g.key,
        headlines: g.headlines,
        descriptions: g.descriptions,
        finalUrl: buildUtmUrl(g.utm),
      },
      lint: [...rsa, ...lp.lint],
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ linkedin

function postDraft(cycle: number, p: PostCopy, prices: PriceMap): DraftInput {
  const tags = p.hashtags.join(' ');
  const pub = [p.body, '', tags, '', '[Primer comentario]', p.firstComment].join('\n');
  const lp = lintPiece({ publishable: pub, notes: p.notes.join('\n'), prices, requireBrandNotice: true });
  const text = [
    STATUS_LINE,
    '',
    `# Publicación de LinkedIn · gancho ${p.hook} · ${p.angle}`,
    '',
    '**Publica la persona responsable desde su perfil.** Ritmo y horas: pendientes de definir (no se agenda nada).',
    '',
    '## Texto',
    '',
    quote(p.body),
    '',
    `Hashtags: ${tags}`,
    '',
    '## Primer comentario (enlace con UTM)',
    '',
    quote(p.firstComment),
    '',
    '## Notas',
    '',
    mdList(p.notes),
  ].join('\n');
  return {
    id: `linkedin-c${cycle}-${p.id}`,
    kind: 'linkedin_post',
    cycle,
    title: `LinkedIn · gancho ${p.hook} · ${p.angle}`,
    body: text,
    data: { hook: p.hook, utm: p.utm, aiStatement: p.aiStatement === true },
    lint: lp.lint,
  };
}

export const generateLinkedinDrafts = (
  cycle: number,
  prices: PriceMap = {},
  o: PackOptions = {},
): DraftInput[] => linkedinPosts(o.owner ?? NO_OWNER).map((p) => postDraft(cycle, p, prices));

// ------------------------------------------------------------------------------- outreach/interviews

export function generateOutreachDrafts(
  cycle: number,
  prices: PriceMap = {},
  o: PackOptions = {},
): DraftInput[] {
  return outreachMessages(o.owner ?? NO_OWNER).map((m) => {
    const lp = lintPiece({
      publishable: m.body,
      notes: m.notes.join('\n'),
      prices,
      requireBrandNotice: true,
    });
    return {
      id: `outreach-c${cycle}-${m.id}`,
      kind: 'outreach_message' as const,
      cycle,
      title: m.title,
      body: [
        STATUS_LINE,
        '',
        `# ${m.title}`,
        '',
        'La persona responsable lo envía **solo** a contactos que nombra. El agente no contacta a nadie y no guarda nombres.',
        '',
        quote(m.body),
        '',
        mdList(m.notes),
      ].join('\n'),
      lint: lp.lint,
    };
  });
}

export function generateInterviewDrafts(
  cycle: number,
  prices: PriceMap = {},
  o: PackOptions = {},
): DraftInput[] {
  const script = [
    STATUS_LINE,
    '',
    `# Guion de entrevista de validación · ciclo ${cycle}`,
    '',
    '**Objetivo:** conversaciones cortas con dueños del nicho ancla (agencias, software, tiendas en línea). Corren **en paralelo** y **no bloquean** el arranque. Las hace la persona responsable; el agente no contacta a nadie.',
    '',
    '## Apertura (1 minuto)',
    '',
    quote(
      'Gracias por el tiempo. No te voy a vender nada: quiero entender cómo manejan el correo y las herramientas de su equipo. Tomo notas sin tu nombre. ¿Está bien?',
    ),
    '',
    '## Las 7 preguntas',
    '',
    ...INTERVIEW_QUESTIONS.map((q, i) => `${i + 1}. ${q}`),
    '',
    '## Cierre (1 minuto)',
    '',
    quote(
      'Gracias. Si te sirve, te cuento qué aprendí de estas conversaciones. ¿Conoces a alguien más a quien le sirva hablar conmigo?',
    ),
    '',
    '## Qué anotar (sin nombres)',
    '',
    mdList(INTERVIEW_RECORD_FIELDS),
    '',
    '## Datos que el plan necesita de las entrevistas',
    '',
    '- Precio directo de Google en Bolivia (comparar con el precio de lista público de Google).',
    '- Restricciones reales de tarjeta para pagar en dólares y tipo de cambio efectivo.',
    '- Qué señales de confianza piden: foto y bio, NIT, teléfono, referencias.',
    '',
    '> Las notas se guardan fuera del repositorio, sin nombres ni datos de contacto.',
  ].join('\n');
  const out: DraftInput[] = [
    {
      id: `interview-script-c${cycle}`,
      kind: 'interview_script',
      cycle,
      title: 'Guion de entrevistas de validación (7 preguntas)',
      body: script,
      data: { questions: [...INTERVIEW_QUESTIONS], recordFields: [...INTERVIEW_RECORD_FIELDS] },
      lint: lintPiece({ publishable: script, audience: 'internal', prices }).lint,
    },
  ];
  for (const m of interviewInvites(o.owner ?? NO_OWNER)) {
    const lp = lintPiece({
      publishable: m.body,
      notes: m.notes.join('\n'),
      prices,
      requireBrandNotice: true,
    });
    out.push({
      id: `interview-invite-c${cycle}-${m.id}`,
      kind: 'interview_invite',
      cycle,
      title: m.title,
      body: [
        STATUS_LINE,
        '',
        `# ${m.title}`,
        '',
        'La persona responsable lo envía **solo** a contactos que elige.',
        '',
        quote(m.body),
        '',
        mdList(m.notes),
      ].join('\n'),
      lint: lp.lint,
    });
  }
  return out;
}

// ----------------------------------------------------------------------------------------- utm table

export function generateUtmTableDraft(cycle: number): DraftInput {
  const rows = UTM_TABLE.map((r) => {
    const url = /^<.+>$/.test(r.source)
      ? '(se arma al usar: ver convención)'
      : buildUtmUrl({
          source: r.source,
          medium: r.medium,
          campaign: r.campaign,
          ...(r.content ? { content: r.content } : {}),
        });
    return `| ${r.channel} | \`${r.source}\` | \`${r.medium}\` | \`${r.campaign}\` | ${r.content ? `\`${r.content}\`` : '—'} | ${url} | ${r.note} |`;
  });
  const body = [
    STATUS_LINE,
    '',
    `# Tabla de UTM · ciclo ${cycle}`,
    '',
    'Medición **solo con UTM**: sin píxel de Meta, sin etiqueta de Google, sin guardar `gclid`/`fbclid`.',
    '',
    '## Convención',
    '',
    '- Valores en minúsculas ASCII `[a-z0-9_]`, de 1 a 40 caracteres, `_` entre palabras (sin acentos ni espacios).',
    '- `utm_source` = el canal (`google`, `linkedin`, el medio o el evento). `utm_medium` ∈ `cpc`, `organic`, `nota`, `charla`, `outreach`, `interview`. `utm_campaign` = el tema, no la fecha.',
    '- `utm_content` (opcional) = la variante (`gancho2`, `rsa_a`). Sin `utm_term`.',
    '- Todo enlace que se publica o se envía lleva source, medium y campaign. Los enlaces van al sitio www.oliveratech.com.',
    '',
    '| Canal | utm_source | utm_medium | utm_campaign | utm_content | Enlace | Nota |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    `Eventos del embudo (en este orden): ${FUNNEL_EVENTS.map((e) => `\`${e}\``).join(' → ')}.`,
  ].join('\n');
  return {
    id: `utm-table-c${cycle}`,
    kind: 'utm_table',
    cycle,
    title: 'Tabla y convención de UTM',
    body,
    data: { rows: UTM_TABLE.map((r) => ({ ...r })) },
    lint: lintPiece({ publishable: body, audience: 'internal' }).lint,
  };
}

// --------------------------------------------------------------------------------------- strategy

export function generateStrategyDraft(
  cycle: number,
  previous: { decision: CycleDecision; reason: string } | null,
  o: PackOptions = {},
): DraftInput {
  const policy = o.policy ?? DEFAULT_AD_POLICY;
  const R = policy.cycleDecision;
  const caps1 = computeCaps(
    {
      capEnvUsd: policy.permanentMonthlyCapUsd,
      tranche: 1,
      cacMaxUsd: policy.defaultCacMaxUsd,
      hasCredentials: false,
      policy,
    },
    false,
  );
  const body = [
    STATUS_LINE,
    '',
    `# Estrategia del ciclo ${cycle}`,
    '',
    `**Nicho ancla:** ${DECISIONS.anchorNiche.label}.`,
    `**Producto:** ${DECISIONS.product}. Pedidos de más de ${DECISIONS.maxLicencesWithoutApproval} licencias: los aprueba una persona del equipo.`,
    `**Mensaje central:** «Correo con tu dominio y herramientas de equipo, pago en bolivianos por QR, factura del SIN y puesta en marcha rápida.» Sin precios en las piezas.`,
    `**Duración:** ${CYCLE.days} días, con revisión a los ${CYCLE.midReviewDays}.`,
    '',
    previous
      ? `## Lo que dejó el ciclo anterior\n\n- Decisión: **${previous.decision}**. ${previous.reason}\n- ${DECISION_TEXT[previous.decision]}`
      : '## Punto de partida\n\n- Primer ciclo: orgánico y de validación; la pauta entra solo cuando la persona responsable abra la cuenta, cargue el pago, apruebe los textos y libere el tramo 1.',
    '',
    '## Canales',
    '',
    policy.permanentMonthlyCapUsd > 0
      ? `- **Pauta (solo Google):** tope permanente ${usd0(policy.permanentMonthlyCapUsd)} al mes; tramo 1 hasta ${usd0(caps1.monthlyUsd)}; el tramo 2 se abre solo si pasan las compuertas. Sin gasto hasta que la persona responsable libere el tramo 1.`
      : '- **Pauta (solo Google):** sin tope configurado (`OT_AD_PERMANENT_CAP_USD`): no se gasta nada.',
    '- **LinkedIn de la persona responsable:** solo orgánico; ritmo pendiente de definir.',
    '- **Mensajes y entrevistas:** solo a contactos que nombra la persona responsable; el agente no envía.',
    `- **Declaración pública:** «${DECISIONS.publicStatement}» (habilitada por el directorio).`,
    '',
    '## Medición',
    '',
    '- Solo UTM; sin píxel ni etiqueta. Informe semanal los lunes 09:00 (America/La_Paz) en el resumen del CEO.',
    '',
    `## Reglas de decisión al día ${CYCLE.days}`,
    '',
    `- ≥ ${R.continue.quoteCreated} cotizaciones, ≥ ${R.continue.chargeQrIssued} QR y ≥ ${R.continue.paymentConfirmed} pagos → seguir dentro del tope (subirlo exige nuevo voto).`,
    `- ≥ ${R.friction.quoteStarted} cotizaciones iniciadas y < ${R.friction.paymentsBelow} pagos → corregir fricción o confianza.`,
    `- ≥ ${R.weakPoint.quoteCreated} cotizaciones y ≥ ${R.weakPoint.chargeQrIssued} QR → seguir y corregir el punto débil.`,
    `- < ${R.changeMessageBelow} cotizaciones → cambiar mensaje o subsegmento (requiere a la persona responsable).`,
    '- 0 cotizaciones → parar y volver a validar (requiere a la persona responsable).',
  ].join('\n');
  return {
    id: `strategy-c${cycle}`,
    kind: 'strategy',
    cycle,
    title: `Estrategia del ciclo ${cycle}`,
    body,
    lint: lintPiece({ publishable: body, audience: 'internal' }).lint,
  };
}

/** The whole material pack of a cycle (phase 3). Prices only from `prices` (platform price tools). */
export function generateMaterialPack(
  cycle: number,
  prices: PriceMap = {},
  o: PackOptions = {},
): DraftInput[] {
  return [
    ...generateAdDrafts(cycle, prices, o),
    ...generateLinkedinDrafts(cycle, prices, o),
    ...generateOutreachDrafts(cycle, prices, o),
    ...generateInterviewDrafts(cycle, prices, o),
    generateUtmTableDraft(cycle),
  ];
}

export const packHasErrors = (pack: readonly DraftInput[]): string[] =>
  pack.filter((d) => hasErrors(d.lint)).map((d) => d.id);
