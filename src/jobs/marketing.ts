import { PlatformToolError } from '../worker/platform.js';
import {
  adCopyApproved,
  advanceCycle,
  cycleDay,
  loadCycleState,
  saveCycleState,
} from '../marketing/cycle.js';
import { DraftStore } from '../marketing/drafts.js';
import {
  conversionLine,
  decideCycle,
  DECISION_TEXT,
  funnelTable,
  groupBy,
  parseAcquisition,
  sumCounts,
  totalsOf,
  type AcquisitionReport,
} from '../marketing/evaluation.js';
import type { PriceMap } from '../marketing/generators.js';
import { loadAdsState, runGuardian } from '../marketing/guardian.js';
import { ACTIVATION_TEXT, checkActivation, computeCaps } from '../marketing/ads/guard.js';
import { CYCLE } from '../marketing/policy.js';
import { marketingRuntimeFrom } from '../marketing/runtime.js';
import { BUSINESS_TIME_ZONE, laPazParts, type CodeJobContext } from './channel-usage.js';

/**
 * Marketing cycle jobs (code only, no model, no extra budget):
 *  - `marketing-cycle`          daily 08:00 La Paz, role marketing: advances the cycle state machine and
 *                               writes drafts for a human approver. Never posts, sends or spends.
 *  - `marketing-ad-guardian`    hourly, role ceo: keeps paid spend inside the caps (zero ads-API calls
 *                               unless credentials, cap > 0, released tranche and approved copy exist).
 *  - `marketing-weekly-evaluation` Mondays 09:00 La Paz, role ceo: the captación section of the CEO digest,
 *                               attributed by UTM.
 */

export const ACQUISITION_TOOL = 'get_acquisition_funnel';
export const PRICES_TOOL = 'get_prices';

/** Attribution from the platform. null = tool missing, failing or not shaped like the contract. */
export async function loadAcquisition(ctx: CodeJobContext, days: number): Promise<AcquisitionReport | null> {
  if (!ctx.has(ACQUISITION_TOOL)) return null;
  try {
    return parseAcquisition(await ctx.call(ACQUISITION_TOOL, { days, group_by: 'campaign' }));
  } catch (e) {
    if (e instanceof PlatformToolError) return null;
    throw e;
  }
}

/** Display strings per SKU from get_prices. Prices exist in drafts only if they come from here. */
export async function loadPrices(ctx: CodeJobContext): Promise<PriceMap> {
  if (!ctx.has(PRICES_TOOL)) return {};
  try {
    const data = await ctx.call(PRICES_TOOL, { product_type: 'workspace' });
    const out: Record<string, string> = {};
    for (const it of Array.isArray(data.items) ? data.items : []) {
      if (it && typeof it === 'object' && typeof (it as { sku?: unknown }).sku === 'string') {
        const display = (it as { display?: unknown }).display;
        if (typeof display === 'string' && display.length > 0 && display.length <= 60)
          out[(it as { sku: string }).sku] = display;
      }
    }
    return out;
  } catch (e) {
    if (e instanceof PlatformToolError) return {};
    throw e;
  }
}

const needData = (ctx: CodeJobContext): string | null =>
  ctx.dataDir ? null : 'no hay directorio de datos (OT_DATA_DIR)';

export async function runMarketingCycle(ctx: CodeJobContext): Promise<string> {
  const unavailable = needData(ctx);
  if (unavailable) return `## Ciclo de captación\n\n- No disponible: ${unavailable}.`;
  const dataDir = ctx.dataDir!;
  const rt = ctx.marketing ?? marketingRuntimeFrom();
  const state = await loadCycleState(dataDir, ctx.now);
  const log = await advanceCycle(state, {
    now: ctx.now,
    dataDir,
    drafts: new DraftStore(dataDir, () => ctx.now),
    adConfig: rt.adConfig,
    adapterAvailable: rt.adsPlatform !== null,
    loadPrices: () => loadPrices(ctx),
    loadAcquisition: (days) => loadAcquisition(ctx, days),
    linkedinPostsPerWeek: rt.linkedinPostsPerWeek,
    owner: rt.owner,
  });
  await saveCycleState(dataDir, state);
  return [
    `## Ciclo de captación ${state.cycle} · día ${cycleDay(state, ctx.now)} de ${CYCLE.days} · fase «${state.phase}»`,
    '',
    ...(log.length > 0 ? log.map((l) => `- ${l}`) : ['- Sin cambios hoy.']),
    ...(state.blockers.length > 0 ? ['', '### Bloqueos', '', ...state.blockers.map((b) => `- ${b}`)] : []),
  ].join('\n');
}

export async function runMarketingAdGuardian(ctx: CodeJobContext): Promise<string> {
  const unavailable = needData(ctx);
  if (unavailable) return `## Guardián de pauta\n\n- No disponible: ${unavailable}.`;
  const dataDir = ctx.dataDir!;
  const rt = ctx.marketing ?? marketingRuntimeFrom();
  const drafts = new DraftStore(dataDir, () => ctx.now);
  const cycle = (await loadCycleState(dataDir, ctx.now)).cycle;
  return runGuardian({
    now: ctx.now,
    month: laPazParts(ctx.now).month,
    dataDir,
    adConfig: rt.adConfig,
    platform: rt.adsPlatform,
    approvedAdCopy: await adCopyApproved(drafts, cycle),
    loadAcquisition: (days) => loadAcquisition(ctx, days),
    escalate: async (code) => {
      if (!ctx.has('escalate_to_human')) return false;
      try {
        await ctx.call('escalate_to_human', { reason: `ad_guardian:${code}`.slice(0, 120) });
        return true;
      } catch (e) {
        if (e instanceof PlatformToolError) return false;
        throw e;
      }
    },
  });
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const fmt = (n: number | null, d = 1) =>
  n === null ? 'no disponible' : n.toLocaleString('es-BO', { maximumFractionDigits: d });
const usd = (n: number | null) => (n === null ? 'no disponible' : `USD ${fmt(n, 2)}`);

export async function runMarketingWeeklyEvaluation(ctx: CodeJobContext): Promise<string> {
  const unavailable = needData(ctx);
  if (unavailable) return `## Captación\n\n- No disponible: ${unavailable}.`;
  const dataDir = ctx.dataDir!;
  const rt = ctx.marketing ?? marketingRuntimeFrom();
  const { date, month } = laPazParts(ctx.now);
  const cycle = await loadCycleState(dataDir, ctx.now);
  const day = cycleDay(cycle, ctx.now);
  const drafts = new DraftStore(dataDir, () => ctx.now);
  const ads = await loadAdsState(dataDir, month);
  const week = await loadAcquisition(ctx, 7);
  const toDate = await loadAcquisition(ctx, Math.min(90, day + 1));

  const lines = [
    `## Captación · semana al ${date} (${BUSINESS_TIME_ZONE})`,
    '',
    `Ciclo ${cycle.cycle} · día ${day} de ${CYCLE.days} · fase «${cycle.phase}». Medición solo con UTM (sin píxel ni etiqueta).`,
    '',
  ];

  if (!week || !toDate) {
    lines.push(
      '### Atribución por UTM',
      '',
      `- No disponible: la plataforma no ofrece o no respondió \`${ACQUISITION_TOOL}\`. Sin esa herramienta no se puede atribuir el embudo por fuente ni decidir el ciclo.`,
    );
    if (ctx.has('get_funnel_stats')) {
      try {
        const f = await ctx.call('get_funnel_stats', { days: 7 });
        const items = Object.entries(f)
          .filter(([k, v]) => /^[a-z_]{1,40}$/.test(k) && num(v) !== null)
          .map(([k, v]) => `${k} ${fmt(num(v), 1)}`);
        if (items.length > 0)
          lines.push(`- Embudo total de la plataforma (7 días, sin atribución): ${items.join(' · ')}.`);
      } catch (e) {
        if (!(e instanceof PlatformToolError)) throw e;
      }
    }
  } else {
    const w7 = week.rows.map((r) => r);
    lines.push(
      '### Últimos 7 días por fuente',
      '',
      funnelTable(
        groupBy(w7, (r) => `${r.source} / ${r.medium}`),
        'fuente / medio',
      ),
      '',
      '### Últimos 7 días por campaña',
      '',
      funnelTable(
        groupBy(w7, (r) => r.campaign),
        'utm_campaign',
      ),
      '',
      `Sin UTM (directo u otros): ${fmt(week.unattributed.page_view, 0)} visitas, ${fmt(week.unattributed.cta_chat_opened, 0)} chats, ${fmt(week.unattributed.quote_created, 0)} cotizaciones, ${fmt(week.unattributed.payment_confirmed, 0)} pagos.`,
      '',
      '### Acumulado del ciclo',
      '',
    );
    const t = totalsOf(toDate);
    lines.push(
      funnelTable([{ key: 'ciclo', counts: sumCounts([...toDate.rows, toDate.unattributed]) }], 'periodo'),
      '',
      conversionLine(t),
      '',
    );
    const d = decideCycle(t, rt.adConfig.policy.cycleDecision);
    const final = day >= CYCLE.days;
    lines.push(
      `### Lectura ${final ? 'de cierre' : 'orientativa (el ciclo no terminó)'}`,
      '',
      `- ${d.decision}: ${d.reason}`,
      `- ${DECISION_TEXT[d.decision]}`,
    );
    if (cycle.midReview)
      lines.push(`- Revisión del día ${CYCLE.midReviewDays}: ${cycle.midReview.decision}.`);
  }

  // ---- ads
  const act = checkActivation(rt.adConfig, {
    approvedAdCopy: await adCopyApproved(drafts, cycle.cycle),
    adapterAvailable: rt.adsPlatform !== null,
  });
  const caps = computeCaps(rt.adConfig, ads.tranche2OpenAt !== null);
  lines.push('', '### Pauta (solo Google)', '');
  if (!act.active)
    lines.push(
      `- Sin gasto. Falta: ${act.reasons.map((r) => ACTIVATION_TEXT[r]).join('; ')}.`,
      `- Tope efectivo hoy: ${usd(caps.monthlyUsd)} al mes (tope permanente aprobado: ${usd(rt.adConfig.policy.permanentMonthlyCapUsd)}).`,
    );
  if (ads.lastSnapshot)
    lines.push(
      `- Última lectura: gasto del mes ${usd(ads.lastSnapshot.spendMonthUsd)} (${fmt(ads.lastSnapshot.pctUsed)} % del tope), ${fmt(ads.lastSnapshot.clicks, 0)} clics, ${ads.lastSnapshot.enabledCampaigns} campañas activas.`,
    );
  const paused = Object.entries(ads.pausedCampaigns);
  if (paused.length > 0)
    lines.push(`- Campañas en pausa por regla: ${paused.map(([id, r]) => `${id} (${r})`).join(', ')}.`);

  // ---- human approver
  const pending = (await drafts.list({ status: 'draft' })).filter((x) => x.kind !== 'weekly_pack');
  lines.push('', '### Pendiente de la persona responsable', '');
  lines.push(
    `- Borradores por revisar: ${pending.length}${pending.length > 0 ? ` (\`pnpm marketing list\`)` : ''}.`,
  );
  for (const b of cycle.blockers) lines.push(`- ${b}`);
  return lines.join('\n');
}
