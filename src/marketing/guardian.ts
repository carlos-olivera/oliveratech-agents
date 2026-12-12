import { join } from 'node:path';
import { readJson, writeJson } from '../stores/json-file.js';
import { AdGuardError, GuardedAds, type AdsPlatform } from './ads/gateway.js';
import {
  ACTIVATION_TEXT,
  checkActivation,
  computeCaps,
  evaluateCampaign,
  evaluateGlobal,
  gatesPassed,
  newAlertThresholds,
  planReallocation,
  type AccountSnapshot,
  type AdConfig,
  type CampaignMetrics,
} from './ads/guard.js';
import { isPaid, type AcquisitionReport } from './evaluation.js';
import { laPazWeekKey } from './cycle.js';

/**
 * Ad guardian: the hourly loop that keeps paid spend inside the caps. Everything it can do to an ad
 * account goes through `GuardedAds`; without credentials and an adapter it makes ZERO calls. It can pause,
 * adjust daily budgets inside the cap and, never beyond that, resume campaigns that it paused for a
 * non-policy reason. It cannot create campaigns, ads, keywords or audiences (the interface has no such
 * method) and cannot raise the cap.
 */

export interface AdsState {
  month: string;
  alertedPcts: number[];
  /** campaign id → reason it was paused by the guardian. */
  pausedCampaigns: Record<string, string>;
  tranche2OpenAt: string | null;
  lastRunAt: string | null;
  lastSnapshot: {
    at: string;
    mode: string;
    spendMonthUsd: number;
    spendTodayUsd: number;
    pctUsed: number;
    capUsd: number;
    enabledCampaigns: number;
    clicks: number;
  } | null;
  reallocationWeek: string | null;
  attributionFailingSince: string | null;
  /** Alarm codes already escalated this month. */
  escalated: string[];
}

export const adsStatePath = (dataDir: string) => join(dataDir, 'marketing', 'ads-state.json');

const emptyAdsState = (month: string): AdsState => ({
  month,
  alertedPcts: [],
  pausedCampaigns: {},
  tranche2OpenAt: null,
  lastRunAt: null,
  lastSnapshot: null,
  reallocationWeek: null,
  attributionFailingSince: null,
  escalated: [],
});

export async function loadAdsState(dataDir: string, month: string): Promise<AdsState> {
  const s = await readJson<AdsState | null>(adsStatePath(dataDir), null);
  if (!s) return emptyAdsState(month);
  // New month: counters restart, campaigns paused by policy stay recorded.
  return s.month === month ? s : { ...s, month, alertedPcts: [], escalated: [], reallocationWeek: null };
}

export interface GuardianDeps {
  now: Date;
  month: string;
  dataDir: string;
  adConfig: AdConfig;
  platform: AdsPlatform | null;
  approvedAdCopy: boolean;
  /** Paid attribution by UTM; null when unavailable. */
  loadAcquisition: (days: number) => Promise<AcquisitionReport | null>;
  /** Opens a board task for a human (once per code and month). Returns false if it could not. */
  escalate: (code: string) => Promise<boolean>;
}

const usd = (n: number) =>
  `USD ${n.toLocaleString('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Joins platform campaigns with UTM attribution. One campaign → all paid rows; several → by utm_campaign = name. */
export function attributeCampaigns(
  snapshot: AccountSnapshot,
  report: AcquisitionReport | null,
): CampaignMetrics[] {
  const paid = report ? report.rows.filter((r) => isPaid(r) && r.source === 'google') : [];
  const enabled = snapshot.campaigns.filter((c) => c.status !== 'REMOVED');
  return snapshot.campaigns.map((c) => {
    if (!report) return { ...c, chatOpened: null, quoteStarted: null, paidOrders: null, paidLicences: null };
    const rows = enabled.length === 1 ? paid : paid.filter((r) => r.campaign === c.name);
    const sum = (f: (r: (typeof paid)[number]) => number) => rows.reduce((a, r) => a + f(r), 0);
    return {
      ...c,
      chatOpened: sum((r) => r.cta_chat_opened),
      quoteStarted: sum((r) => r.quote_started),
      paidOrders: sum((r) => r.payment_confirmed),
      paidLicences: sum((r) => r.licences_paid),
    };
  });
}

export async function runGuardian(d: GuardianDeps): Promise<string> {
  const st = await loadAdsState(d.dataDir, d.month);
  const caps = computeCaps(d.adConfig, st.tranche2OpenAt !== null);
  const ads = new GuardedAds(
    d.platform,
    d.adConfig,
    caps,
    { approvedAdCopy: d.approvedAdCopy },
    st.pausedCampaigns,
  );
  const lines: string[] = [`## Guardián de pauta (${d.month})`, ''];
  const act = checkActivation(d.adConfig, {
    approvedAdCopy: d.approvedAdCopy,
    adapterAvailable: d.platform !== null,
  });
  st.lastRunAt = d.now.toISOString();

  const notify = async (code: string, text: string) => {
    lines.push(`- 🔴 ${text}`);
    if (st.escalated.includes(code)) return;
    if (await d.escalate(code)) st.escalated.push(code);
  };

  if (ads.mode === 'off') {
    lines.push(
      `- Pauta inactiva, **sin ninguna llamada a Google Ads**. Falta: ${act.reasons.map((r) => ACTIVATION_TEXT[r]).join('; ')}.`,
      `- Gasto del mes: ${usd(0)} · tope efectivo: ${usd(caps.monthlyUsd)}.`,
    );
    await writeJson(adsStatePath(d.dataDir), st);
    return lines.join('\n');
  }

  let snap: AccountSnapshot;
  try {
    snap = await ads.snapshot();
  } catch (e) {
    lines.push(
      `- 🟡 No se pudo leer la cuenta de pauta (${e instanceof AdGuardError ? e.code : 'error'}). Sin cambios.`,
    );
    await writeJson(adsStatePath(d.dataDir), st);
    return lines.join('\n');
  }

  const enabled = snap.campaigns.filter((c) => c.status === 'ENABLED');
  const pauseAll = async (reason: string) => {
    for (const c of enabled) {
      if (st.pausedCampaigns[c.id]) continue;
      await ads.pause(c.id, reason);
      st.pausedCampaigns[c.id] = reason;
      lines.push(`- ⏸️ Campaña «${c.name}» pausada: ${reason}.`);
    }
  };

  if (ads.mode === 'pause_only') {
    lines.push(
      `- Modo solo pausa (no se autoriza gasto): ${act.reasons.map((r) => ACTIVATION_TEXT[r]).join('; ')}.`,
    );
    if (enabled.length > 0) {
      await pauseAll(`not_authorized:${act.reasons.join('+')}`);
      await notify('pause_not_authorized', 'Había campañas activas sin autorización: todas pausadas.');
    }
    st.lastSnapshot = summarize(d, snap, ads.mode, 0, caps.monthlyUsd);
    await writeJson(adsStatePath(d.dataDir), st);
    return lines.join('\n');
  }

  // ---- active ------------------------------------------------------------------------------------
  const report = await d.loadAcquisition(31);
  if (report) st.attributionFailingSince = null;
  else st.attributionFailingSince ??= d.now.toISOString();
  const staleH = st.attributionFailingSince
    ? (d.now.getTime() - new Date(st.attributionFailingSince).getTime()) / 3_600_000
    : 0;
  const metrics = attributeCampaigns(snap, report);
  const pageViews = report?.paidPageViewsLast24h ?? snap.pageViewsLast24h;
  const policy = d.adConfig.policy;
  const g = evaluateGlobal({ ...snap, campaigns: metrics }, caps, policy);
  lines.push(
    `- Gasto del mes: ${usd(g.monthCountedUsd)} con recargos (${g.pctUsed} % del tope efectivo de ${usd(caps.monthlyUsd)}; tramo ${caps.tranche}).`,
    `- Gasto de hoy: ${usd(g.dayCountedUsd)} (tope diario ${usd(caps.dailyUsd)}).`,
  );

  for (const t of newAlertThresholds(g.thresholdsCrossed, st.alertedPcts)) {
    st.alertedPcts.push(t);
    if (t >= 80) await notify(`cap_${t}`, `Pauta al ${t} % del tope mensual.`);
    else lines.push(`- 🟢 Pauta al ${t} % del tope mensual.`);
  }

  const stale = staleH >= policy.stalePageViewHours;
  const pauseReasons: string[] = [...g.pauseAll, ...(stale ? ['stale_attribution'] : [])];
  if (pauseReasons.length > 0) {
    const reason = pauseReasons.join('+');
    await pauseAll(reason);
    await notify(`pause_all_${pauseReasons[0]}`, `Pauta pausada por completo: ${reason}.`);
  } else {
    for (const c of metrics.filter((m) => m.status === 'ENABLED')) {
      const reasons = evaluateCampaign(
        c,
        { cacMaxUsd: d.adConfig.cacMaxUsd, pageViewsLast24h: pageViews },
        policy,
      );
      if (reasons.length === 0) continue;
      await ads.pause(c.id, reasons[0]!);
      st.pausedCampaigns[c.id] = reasons[0]!;
      lines.push(`- ⏸️ Campaña «${c.name}» pausada: ${reasons.join(', ')}.`);
      await notify(`pause_${reasons[0]}`, `Campaña pausada por regla: ${reasons[0]}.`);
    }

    // Tranche 2 opens by itself, inside the approved cap, once the gates pass.
    if (st.tranche2OpenAt === null && caps.tranche === 1) {
      const gates = gatesPassed(metrics, { utmWorks: (pageViews ?? 0) > 0 }, policy);
      if (gates.passed) {
        st.tranche2OpenAt = d.now.toISOString();
        const caps2 = computeCaps(d.adConfig, true);
        lines.push(
          `- 🟢 Compuertas del tramo 1 superadas: el tramo 2 abre hasta ${usd(caps2.monthlyUsd)} al mes (tope ya aprobado).`,
        );
        const ads2 = new GuardedAds(
          d.platform,
          d.adConfig,
          caps2,
          { approvedAdCopy: d.approvedAdCopy },
          st.pausedCampaigns,
        );
        await ads2.snapshot();
        const live = metrics.filter((m) => m.status === 'ENABLED');
        for (const c of live)
          await ads2.setDailyBudget(
            c.id,
            Math.round((caps2.platformDailyBudgetUsd / live.length) * 100) / 100,
          );
      } else lines.push(`- Compuertas del tramo 2 pendientes: ${gates.failing.join('; ')}.`);
    }

    // Weekly reallocation (Mondays; once per week; never raises the total).
    const week = laPazWeekKey(d.now);
    if (st.reallocationWeek !== week) {
      st.reallocationWeek = week;
      const plan = planReallocation(metrics, new Set(), policy);
      if (plan) {
        const from = metrics.find((c) => c.id === plan.fromId)!;
        const to = metrics.find((c) => c.id === plan.toId)!;
        try {
          await ads.setDailyBudget(plan.fromId, Math.max(0, from.dailyBudgetUsd - plan.shiftDailyUsd));
          await ads.setDailyBudget(plan.toId, to.dailyBudgetUsd + plan.shiftDailyUsd);
          lines.push(
            `- 🔀 Presupuesto: ${usd(plan.shiftDailyUsd)}/día de «${from.name}» a «${to.name}» (${plan.metric}, ${plan.ratio}× peor).`,
          );
        } catch (e) {
          lines.push(
            `- 🟡 Reasignación bloqueada por el guardián (${e instanceof AdGuardError ? e.code : 'error'}).`,
          );
        }
      }
    }
  }

  st.lastSnapshot = summarize(d, snap, ads.mode, g.pctUsed, caps.monthlyUsd);
  await writeJson(adsStatePath(d.dataDir), st);
  return lines.join('\n');
}

function summarize(d: GuardianDeps, s: AccountSnapshot, mode: string, pctUsed: number, capUsd: number) {
  return {
    at: d.now.toISOString(),
    mode,
    spendMonthUsd: s.spendMonthUsd,
    spendTodayUsd: s.spendTodayUsd,
    pctUsed,
    capUsd,
    enabledCampaigns: s.campaigns.filter((c) => c.status === 'ENABLED').length,
    clicks: s.campaigns.reduce((a, c) => a + c.clicks, 0),
  };
}
