import { FUNNEL_EVENTS, type CycleDecisionRules, type FunnelEvent } from './policy.js';

/**
 * Attribution and cycle evaluation. Input is the platform's read-only `get_acquisition_funnel` tool
 * (contract in docs/captacion.md): funnel events counted per utm_source / utm_medium / utm_campaign. No
 * pixel, no click IDs: attribution is whatever the web chat captured from the URL. Everything here is
 * pure; the jobs do the I/O.
 */

export type Counts = Record<FunnelEvent, number> & { licences_paid: number };

export interface AcqRow extends Counts {
  source: string;
  medium: string;
  campaign: string;
  content: string | null;
}

export interface AcquisitionReport {
  days: number;
  rows: AcqRow[];
  /** Events with no UTM (direct, organic search, shared links without tags). */
  unattributed: Counts;
  /** page_view events with a paid UTM in the last 24 h; null when the platform did not say. */
  paidPageViewsLast24h: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nn = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const slug = (v: unknown): string | null => (typeof v === 'string' && /^[a-z0-9_]{1,40}$/.test(v) ? v : null);

export const emptyCounts = (): Counts => ({
  page_view: 0,
  cta_chat_opened: 0,
  quote_started: 0,
  quote_created: 0,
  charge_qr_issued: 0,
  payment_confirmed: 0,
  licences_paid: 0,
});

function readCounts(o: Record<string, unknown>): Counts {
  const c = emptyCounts();
  for (const e of FUNNEL_EVENTS) c[e] = nn(o[e]);
  c.licences_paid = nn(o.licences_paid);
  return c;
}

/** Parses the tool result; returns null when it does not look like the contract (fail towards "no data"). */
export function parseAcquisition(data: Record<string, unknown>): AcquisitionReport | null {
  if (!Array.isArray(data.rows)) return null;
  const rows: AcqRow[] = [];
  for (const r of data.rows) {
    if (!isObj(r)) continue;
    const source = slug(r.utm_source);
    const medium = slug(r.utm_medium);
    const campaign = slug(r.utm_campaign);
    if (!source || !medium || !campaign) continue;
    rows.push({ source, medium, campaign, content: slug(r.utm_content), ...readCounts(r) });
  }
  const tracking = isObj(data.tracking) ? data.tracking : {};
  return {
    days: typeof data.days === 'number' ? data.days : 0,
    rows,
    unattributed: isObj(data.unattributed) ? readCounts(data.unattributed) : emptyCounts(),
    paidPageViewsLast24h:
      typeof tracking.paid_page_views_last_24h === 'number' ? nn(tracking.paid_page_views_last_24h) : null,
  };
}

export function sumCounts(list: readonly Counts[]): Counts {
  const t = emptyCounts();
  for (const c of list) {
    for (const e of FUNNEL_EVENTS) t[e] += c[e];
    t.licences_paid += c.licences_paid;
  }
  return t;
}

export const totalsOf = (r: AcquisitionReport): Counts => sumCounts([...r.rows, r.unattributed]);

export interface Grouped {
  key: string;
  counts: Counts;
}

export function groupBy(rows: readonly AcqRow[], pick: (r: AcqRow) => string): Grouped[] {
  const m = new Map<string, Counts[]>();
  for (const r of rows) m.set(pick(r), [...(m.get(pick(r)) ?? []), r]);
  return [...m.entries()]
    .map(([key, list]) => ({ key, counts: sumCounts(list) }))
    .sort(
      (a, b) =>
        b.counts.payment_confirmed - a.counts.payment_confirmed ||
        b.counts.quote_created - a.counts.quote_created ||
        b.counts.page_view - a.counts.page_view,
    );
}

export const isPaid = (r: AcqRow): boolean => r.medium === 'cpc';

export type CycleDecision =
  | 'continue_within_cap'
  | 'fix_friction_or_trust'
  | 'continue_fix_weak_point'
  | 'change_message_or_subsegment'
  | 'stop_and_revalidate'
  | 'continue_observing'
  | 'no_data';

export const DECISION_TEXT: Record<CycleDecision, string> = {
  continue_within_cap:
    'Seguir dentro del tope mensual aprobado (solo Google). Subir el tope exige un nuevo voto del directorio.',
  fix_friction_or_trust:
    'Corregir la fricción o la confianza (web, factura, QR, onboarding) antes de seguir.',
  continue_fix_weak_point: 'Seguir y corregir el punto débil del embudo (mensaje, confianza o precio).',
  change_message_or_subsegment:
    'Plantear un cambio de mensaje o de subsegmento (no de tope). Requiere aprobación de la persona responsable antes de empezar el ciclo siguiente.',
  stop_and_revalidate:
    'Parar y volver a validar: no hubo ninguna cotización válida. Requiere aprobación de la persona responsable antes de empezar el ciclo siguiente.',
  continue_observing: 'Aún no hay señal suficiente; seguir con el mismo plan y medir.',
  no_data: 'No se pudo leer la atribución por UTM; no hay base para decidir.',
};

/** Decisions that stop the loop at the niche phase until the owner approves a proposal. */
export const NEEDS_OWNER_BEFORE_NEXT_CYCLE: readonly CycleDecision[] = [
  'change_message_or_subsegment',
  'stop_and_revalidate',
];

/**
 * Decision rules at the end of the cycle (a guide, not a standard; thresholds from the configured policy,
 * `AdPolicy.cycleDecision`). Order matters: the first match wins. Totals are cycle-to-date, attributed or
 * not (an unattributed quote still came from the cycle's work).
 */
export function decideCycle(t: Counts, r: CycleDecisionRules): { decision: CycleDecision; reason: string } {
  if (
    t.quote_created >= r.continue.quoteCreated &&
    t.charge_qr_issued >= r.continue.chargeQrIssued &&
    t.payment_confirmed >= r.continue.paymentConfirmed
  )
    return {
      decision: 'continue_within_cap',
      reason: `${t.quote_created} cotizaciones, ${t.charge_qr_issued} QR y ${t.payment_confirmed} pagos.`,
    };
  if (t.quote_created === 0)
    return { decision: 'stop_and_revalidate', reason: 'Ninguna cotización válida (quote_created = 0).' };
  if (t.quote_started >= r.friction.quoteStarted && t.payment_confirmed < r.friction.paymentsBelow)
    return {
      decision: 'fix_friction_or_trust',
      reason: `${t.quote_started} cotizaciones iniciadas pero ${t.payment_confirmed} pagos.`,
    };
  if (t.quote_created >= r.weakPoint.quoteCreated && t.charge_qr_issued >= r.weakPoint.chargeQrIssued)
    return {
      decision: 'continue_fix_weak_point',
      reason: `${t.quote_created} cotizaciones y ${t.charge_qr_issued} QR emitidos.`,
    };
  if (t.quote_created < r.changeMessageBelow)
    return {
      decision: 'change_message_or_subsegment',
      reason: `Solo ${t.quote_created} cotizaciones creadas.`,
    };
  return { decision: 'continue_observing', reason: `${t.quote_created} cotizaciones; sin QR todavía.` };
}

const n = (v: number) => v.toLocaleString('es-BO', { maximumFractionDigits: 1 });
const rate = (a: number, b: number) => (b > 0 ? `${n((a / b) * 100)} %` : '—');

export function funnelTable(groups: readonly Grouped[], firstColumn: string): string {
  const head = `| ${firstColumn} | visitas | chat abierto | cotización iniciada | cotización creada | QR emitido | pagos | licencias |`;
  const sep = '|---|---:|---:|---:|---:|---:|---:|---:|';
  const body = groups.map(
    (g) =>
      `| ${g.key} | ${n(g.counts.page_view)} | ${n(g.counts.cta_chat_opened)} | ${n(g.counts.quote_started)} | ${n(g.counts.quote_created)} | ${n(g.counts.charge_qr_issued)} | ${n(g.counts.payment_confirmed)} | ${n(g.counts.licences_paid)} |`,
  );
  return [head, sep, ...(body.length > 0 ? body : ['| (sin datos) | 0 | 0 | 0 | 0 | 0 | 0 | 0 |'])].join(
    '\n',
  );
}

export function conversionLine(t: Counts): string {
  return (
    `visita→chat ${rate(t.cta_chat_opened, t.page_view)} · chat→cotización ${rate(t.quote_created, t.cta_chat_opened)} · ` +
    `cotización→QR ${rate(t.charge_qr_issued, t.quote_created)} · QR→pago ${rate(t.payment_confirmed, t.charge_qr_issued)}`
  );
}
