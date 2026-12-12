import { join } from 'node:path';
import { readJson, writeJson } from '../stores/json-file.js';
import { ACTIVATION_TEXT, checkActivation, type ActivationReason, type AdConfig } from './ads/guard.js';
import type { DraftStore } from './drafts.js';
import { type Draft } from './drafts.js';
import {
  decideCycle,
  DECISION_TEXT,
  NEEDS_OWNER_BEFORE_NEXT_CYCLE,
  totalsOf,
  type AcquisitionReport,
  type Counts,
  type CycleDecision,
} from './evaluation.js';
import type { Owner } from './content.js';
import {
  generateMaterialPack,
  generateStrategyDraft,
  packHasErrors,
  type PackOptions,
  type PriceMap,
} from './generators.js';
import { lintText } from './lint.js';
import { CYCLE, DECISIONS } from './policy.js';

/**
 * Marketing cycle state machine: niche → strategy → material → ads → execute → evaluate → (restart).
 * State lives in <OT_DATA_DIR>/marketing/cycle-state.json (the Railway volume). `advanceCycle` is called
 * once a day by the `marketing-cycle` job and is idempotent: running it twice the same day changes
 * nothing. It never posts, sends or spends; it writes drafts and state.
 */

export const PHASES = ['niche', 'strategy', 'material', 'ads', 'execute', 'evaluate'] as const;
export type Phase = (typeof PHASES)[number];

export interface Evaluation {
  cycle: number;
  kind: 'mid' | 'final';
  at: string;
  days: number;
  decision: CycleDecision;
  reason: string;
  totals: Counts | null;
}

export interface AdsStatus {
  active: boolean;
  reasons: ActivationReason[];
  checkedAt: string;
}

export interface CycleState {
  version: 1;
  cycle: number;
  startedAt: string;
  phase: Phase;
  phaseEnteredAt: string;
  nicheId: string;
  history: Array<{ at: string; from: Phase | null; to: Phase; note: string }>;
  weeklyPackWeek: string | null;
  midReview: Evaluation | null;
  evaluateAttempts: number;
  evaluations: Evaluation[];
  previous: { decision: CycleDecision; reason: string } | null;
  adsStatus: AdsStatus | null;
  blockers: string[];
}

const HISTORY_MAX = 200;
const EVALUATIONS_MAX = 24;

export const cycleStatePath = (dataDir: string) => join(dataDir, 'marketing', 'cycle-state.json');

export function initialState(now: Date): CycleState {
  const at = now.toISOString();
  return {
    version: 1,
    cycle: 1,
    startedAt: at,
    phase: 'niche',
    phaseEnteredAt: at,
    nicheId: DECISIONS.anchorNiche.id,
    history: [
      { at, from: null, to: 'niche', note: 'Ciclo 1 iniciado (decisiones aprobadas por el directorio).' },
    ],
    weeklyPackWeek: null,
    midReview: null,
    evaluateAttempts: 0,
    evaluations: [],
    previous: null,
    adsStatus: null,
    blockers: [],
  };
}

export async function loadCycleState(dataDir: string, now: Date): Promise<CycleState> {
  const s = await readJson<CycleState | null>(cycleStatePath(dataDir), null);
  return s && s.version === 1 ? s : initialState(now);
}

export async function saveCycleState(dataDir: string, s: CycleState): Promise<void> {
  await writeJson(cycleStatePath(dataDir), {
    ...s,
    history: s.history.slice(-HISTORY_MAX),
    evaluations: s.evaluations.slice(-EVALUATIONS_MAX),
  });
}

export function cycleDay(s: CycleState, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - new Date(s.startedAt).getTime()) / 86_400_000));
}

/** Monday of the current week in America/La_Paz (UTC−4, no DST), as YYYY-MM-DD. */
export function laPazWeekKey(now: Date): string {
  const local = new Date(now.getTime() - 4 * 3_600_000);
  const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - dow));
  return monday.toISOString().slice(0, 10);
}

export interface CycleDeps {
  now: Date;
  dataDir: string;
  drafts: DraftStore;
  adConfig: AdConfig;
  /** An ads adapter is installed (none ships yet). */
  adapterAvailable: boolean;
  /** Price display strings from the platform's get_prices; only called if a template has {{price:…}}. */
  loadPrices: () => Promise<PriceMap>;
  /** Attribution by UTM from the platform; null when the tool is missing or fails. */
  loadAcquisition: (days: number) => Promise<AcquisitionReport | null>;
  linkedinPostsPerWeek?: number;
  /** Sender of signed drafts (OT_OWNER_NAME / OT_OWNER_BIO). */
  owner?: Owner;
}

const packOptions = (d: CycleDeps): PackOptions => ({
  policy: d.adConfig.policy,
  ...(d.owner ? { owner: d.owner } : {}),
});

const AD_KINDS = ['ad_campaign', 'ad_rsa'] as const;

/** Ad copy is approved when the campaign structure and every RSA of the cycle are approved. */
export async function adCopyApproved(drafts: DraftStore, cycle: number): Promise<boolean> {
  const all = (await drafts.list({ cycle })).filter((d) => (AD_KINDS as readonly string[]).includes(d.kind));
  const live = all.filter((d) => d.status !== 'superseded');
  return (
    live.some((d) => d.kind === 'ad_campaign') &&
    live.some((d) => d.kind === 'ad_rsa') &&
    live.every((d) => d.status === 'approved')
  );
}

const go = (s: CycleState, to: Phase, now: Date, note: string): void => {
  s.history.push({ at: now.toISOString(), from: s.phase, to, note });
  s.phase = to;
  s.phaseEnteredAt = now.toISOString();
};

async function refreshAds(s: CycleState, d: CycleDeps): Promise<void> {
  const a = checkActivation(d.adConfig, {
    approvedAdCopy: await adCopyApproved(d.drafts, s.cycle),
    adapterAvailable: d.adapterAvailable,
  });
  const before = s.adsStatus;
  s.adsStatus = { active: a.active, reasons: a.reasons, checkedAt: d.now.toISOString() };
  if (before && before.active !== a.active)
    s.history.push({
      at: d.now.toISOString(),
      from: s.phase,
      to: s.phase,
      note: a.active
        ? 'Pauta habilitada: se cumplen todas las condiciones.'
        : `Pauta deshabilitada: ${a.reasons.join(', ')}.`,
    });
}

const PRICE_PLACEHOLDER_RE = /\{\{price:/;

async function materialize(s: CycleState, d: CycleDeps, log: string[]): Promise<boolean> {
  let prices: PriceMap = {};
  const probe = generateMaterialPack(s.cycle, {}, packOptions(d));
  if (probe.some((p) => PRICE_PLACEHOLDER_RE.test(p.body))) prices = await d.loadPrices();
  const pack =
    prices && Object.keys(prices).length > 0 ? generateMaterialPack(s.cycle, prices, packOptions(d)) : probe;
  const bad = packHasErrors(pack);
  let created = 0;
  for (const p of pack) if ((await d.drafts.create(p)).created) created++;
  log.push(`Material: ${created} borradores nuevos de ${pack.length}.`);
  if (bad.length > 0) {
    s.blockers = [`Borradores con errores de lint (no se pueden aprobar): ${bad.join(', ')}`];
    return false;
  }
  return true;
}

function nicheProposalBody(s: CycleState): string {
  const p = s.previous!;
  return [
    '> **BORRADOR.** Requiere la aprobación de la persona responsable antes de empezar el ciclo siguiente.',
    '',
    `# Propuesta antes del ciclo ${s.cycle}`,
    '',
    `El ciclo ${s.cycle - 1} cerró con la decisión **${p.decision}**: ${p.reason}`,
    '',
    DECISION_TEXT[p.decision],
    '',
    '## Qué necesito de la persona responsable',
    '',
    '- Elegir una opción: (a) cambiar el mensaje central, (b) enfocar un subsegmento del nicho ancla (agencias, software o tiendas en línea) o (c) pausar y repetir las entrevistas.',
    '- Aprobar este borrador con `pnpm marketing approve <id>` cuando haya decidido. Mientras tanto el ciclo no avanza y no se gasta nada.',
    '- El tope de pauta no cambia: subirlo exige un nuevo voto del directorio.',
  ].join('\n');
}

/** Advances the machine as far as it can today. Returns the digest lines. */
export async function advanceCycle(s: CycleState, d: CycleDeps): Promise<string[]> {
  const log: string[] = [];
  s.blockers = [];
  for (let step = 0; step < 8; step++) {
    switch (s.phase) {
      case 'niche': {
        if (s.cycle > 1 && s.previous && NEEDS_OWNER_BEFORE_NEXT_CYCLE.includes(s.previous.decision)) {
          const id = `niche-proposal-c${s.cycle}`;
          const { draft } = await d.drafts.create({
            id,
            kind: 'niche_proposal',
            cycle: s.cycle,
            title: `Propuesta antes del ciclo ${s.cycle}`,
            body: nicheProposalBody(s),
            lint: lintText(nicheProposalBody(s), { audience: 'internal' }),
          });
          if (draft.status !== 'approved') {
            s.blockers.push(
              `Esperando a la persona responsable: aprobar el borrador ${id} para empezar el ciclo ${s.cycle}.`,
            );
            log.push(`Ciclo ${s.cycle}: detenido en «nicho» hasta que la persona responsable apruebe ${id}.`);
            return log;
          }
          go(
            s,
            'strategy',
            d.now,
            `Propuesta ${id} aprobada por ${draft.decidedBy ?? 'la persona responsable'}.`,
          );
        } else {
          go(s, 'strategy', d.now, `Nicho ancla confirmado: ${DECISIONS.anchorNiche.label}.`);
        }
        break;
      }
      case 'strategy': {
        const { created } = await d.drafts.create(generateStrategyDraft(s.cycle, s.previous, packOptions(d)));
        if (created) log.push(`Estrategia del ciclo ${s.cycle}: borrador creado.`);
        go(s, 'material', d.now, 'Estrategia redactada.');
        break;
      }
      case 'material': {
        if (!(await materialize(s, d, log))) return log;
        go(s, 'ads', d.now, 'Paquete de material en borrador.');
        break;
      }
      case 'ads': {
        await refreshAds(s, d);
        const a = s.adsStatus!;
        log.push(
          a.active
            ? 'Pauta: habilitada (cuenta, tope, tramo y textos aprobados).'
            : `Pauta: sin gasto. Falta: ${a.reasons.map((r) => ACTIVATION_TEXT[r]).join('; ')}.`,
        );
        go(
          s,
          'execute',
          d.now,
          a.active ? 'Pauta activa.' : 'Pauta pendiente; el ciclo sigue con lo orgánico.',
        );
        break;
      }
      case 'execute': {
        await refreshAds(s, d);
        if (!s.adsStatus!.active)
          s.blockers.push(
            `Pauta sin gasto: ${s.adsStatus!.reasons.map((r) => ACTIVATION_TEXT[r]).join('; ')}.`,
          );
        await weeklyPack(s, d, log);
        const day = cycleDay(s, d.now);
        if (day >= CYCLE.midReviewDays && !s.midReview) {
          const rep = await d.loadAcquisition(Math.min(90, day + 1));
          if (rep) {
            const t = totalsOf(rep);
            const r = decideCycle(t, d.adConfig.policy.cycleDecision);
            s.midReview = {
              cycle: s.cycle,
              kind: 'mid',
              at: d.now.toISOString(),
              days: day,
              ...r,
              totals: t,
            };
            s.evaluations.push(s.midReview);
            log.push(`Revisión a los ${CYCLE.midReviewDays} días: ${r.decision}. ${r.reason}`);
          } else
            s.blockers.push(`Revisión del día ${CYCLE.midReviewDays} pendiente: no hay atribución por UTM.`);
        }
        if (day >= CYCLE.days) go(s, 'evaluate', d.now, `Día ${day}: toca la evaluación final.`);
        else return log;
        break;
      }
      case 'evaluate': {
        const day = cycleDay(s, d.now);
        const rep = await d.loadAcquisition(Math.min(90, day + 1));
        let ev: Evaluation;
        if (!rep) {
          s.evaluateAttempts += 1;
          if (s.evaluateAttempts <= CYCLE.evaluateRetries) {
            s.blockers.push(
              `Evaluación final: sin atribución por UTM (intento ${s.evaluateAttempts} de ${CYCLE.evaluateRetries}).`,
            );
            log.push('Evaluación final aplazada: no se pudo leer la atribución por UTM.');
            return log;
          }
          ev = {
            cycle: s.cycle,
            kind: 'final',
            at: d.now.toISOString(),
            days: day,
            decision: 'no_data',
            reason: DECISION_TEXT.no_data,
            totals: null,
          };
        } else {
          const t = totalsOf(rep);
          ev = {
            cycle: s.cycle,
            kind: 'final',
            at: d.now.toISOString(),
            days: day,
            ...decideCycle(t, d.adConfig.policy.cycleDecision),
            totals: t,
          };
        }
        s.evaluations.push(ev);
        log.push(`Evaluación final del ciclo ${s.cycle}: ${ev.decision}. ${ev.reason}`);
        s.previous = { decision: ev.decision, reason: ev.reason };
        const next = s.cycle + 1;
        s.history.push({
          at: d.now.toISOString(),
          from: 'evaluate',
          to: 'niche',
          note: `Ciclo ${s.cycle} cerrado (${ev.decision}); empieza el ciclo ${next}.`,
        });
        s.cycle = next;
        s.startedAt = d.now.toISOString();
        s.phase = 'niche';
        s.phaseEnteredAt = d.now.toISOString();
        s.weeklyPackWeek = null;
        s.midReview = null;
        s.evaluateAttempts = 0;
        break;
      }
    }
  }
  return log;
}

async function weeklyPack(s: CycleState, d: CycleDeps, log: string[]): Promise<void> {
  const week = laPazWeekKey(d.now);
  if (s.weeklyPackWeek === week) return;
  const all = await d.drafts.list({ cycle: s.cycle });
  const pending = all.filter((x) => x.status === 'draft' && x.kind !== 'weekly_pack');
  const approved = all.filter((x) => x.status === 'approved' && x.kind !== 'weekly_pack');
  const body = weeklyPackBody(s, d, week, pending, approved);
  const { created } = await d.drafts.create({
    id: `weekly-pack-c${s.cycle}-${week}`,
    kind: 'weekly_pack',
    cycle: s.cycle,
    title: `Paquete semanal ${week} · ciclo ${s.cycle}`,
    body,
    lint: lintText(body, { audience: 'internal' }),
  });
  s.weeklyPackWeek = week;
  if (created)
    log.push(`Paquete semanal ${week}: borrador creado (${pending.length} pendientes de revisión).`);
}

function weeklyPackBody(
  s: CycleState,
  d: CycleDeps,
  week: string,
  pending: Draft[],
  approved: Draft[],
): string {
  const ads = s.adsStatus;
  const cadence = d.linkedinPostsPerWeek ?? 0;
  const lines = [
    '> **BORRADOR.** Resumen para el directorio. Nada de esto se publica, se envía ni se paga sin la persona responsable.',
    '',
    `# Paquete semanal · semana del ${week} · ciclo ${s.cycle} (día ${cycleDay(s, d.now)} de ${CYCLE.days})`,
    '',
    `Fase actual: **${s.phase}**.`,
    '',
    '## Borradores pendientes de revisión',
    '',
    ...(pending.length > 0
      ? pending.map(
          (x) =>
            `- \`${x.id}\` · ${x.title}${x.lint.some((i) => i.severity === 'warning') ? ' (con avisos)' : ''}`,
        )
      : ['- Ninguno.']),
    '',
    '## Aprobados',
    '',
    ...(approved.length > 0 ? approved.map((x) => `- \`${x.id}\` · ${x.title}`) : ['- Ninguno todavía.']),
    '',
    '## Pauta',
    '',
    ads?.active
      ? '- Habilitada.'
      : `- Sin gasto. Falta: ${(ads?.reasons ?? []).map((r) => ACTIVATION_TEXT[r]).join('; ') || 'revisar'}.`,
    '',
    '## LinkedIn',
    '',
    cadence > 0
      ? `- Ritmo fijado por la persona responsable: ${cadence} publicaciones por semana. Los borradores aprobados se usan en orden; si se acaban, se pide un banco nuevo.`
      : '- Ritmo pendiente de definir (OT_LINKEDIN_POSTS_PER_WEEK). No se agenda nada.',
    '',
    '## Lo que debe hacer la persona responsable',
    '',
    '- Revisar y aprobar o rechazar los borradores pendientes (`pnpm marketing list`).',
    '- Hacer las entrevistas de validación en paralelo (guion e invitaciones listos).',
    '- Abrir la cuenta de Google Ads, cargar el pago, dar acceso por API y liberar el tramo 1 cuando quiera empezar la pauta.',
  ];
  return lines.join('\n');
}
