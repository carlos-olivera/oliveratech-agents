import { NEVER_REACTIVATE, type AdPolicy } from '../policy.js';

/**
 * Pure ad guardrails (no I/O). Fail closed: unless the cap is > 0, the tranche is released, the copy is
 * approved and credentials exist, the answer is "do not spend". OT_AD_SPEND_CAP_USD can lower the cap but
 * never raise it above the permanent ceiling (OT_AD_PERMANENT_CAP_USD, a board decision). Every threshold
 * comes from the resolved `AdPolicy` carried in `AdConfig.policy`.
 */

export interface AdConfig {
  /** OT_AD_SPEND_CAP_USD (0 = no spend). */
  capEnvUsd: number;
  /** OT_AD_TRANCHE: 0 = nothing released, 1 = the owner released tranche 1. Tranche 2 is earned by the gates. */
  tranche: 0 | 1;
  /** OT_AD_CAC_MAX_USD: maximum cost per paid licence during the test. */
  cacMaxUsd: number;
  /** Google Ads credentials are present (never their values). */
  hasCredentials: boolean;
  /** Caps and thresholds (OT_AD_PERMANENT_CAP_USD, OT_AD_TRANCHE1_USD, OT_AD_POLICY_JSON). */
  policy: AdPolicy;
}

export interface Caps {
  /** Effective monthly cap after the permanent ceiling and the tranche. */
  monthlyUsd: number;
  dailyUsd: number;
  /** Daily budget to set on the platform (below the daily cap: Google may spend up to 2x on a day). */
  platformDailyBudgetUsd: number;
  tranche: 0 | 1 | 2;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function computeCaps(cfg: AdConfig, tranche2Open: boolean): Caps {
  const env = Number.isFinite(cfg.capEnvUsd) ? Math.max(0, cfg.capEnvUsd) : 0;
  const P = cfg.policy;
  const permanent = Number.isFinite(P.permanentMonthlyCapUsd) ? Math.max(0, P.permanentMonthlyCapUsd) : 0;
  const ceiling = Math.min(env, permanent);
  if (ceiling <= 0 || cfg.tranche < 1)
    return { monthlyUsd: 0, dailyUsd: 0, platformDailyBudgetUsd: 0, tranche: 0 };
  const open = tranche2Open && cfg.tranche >= 1;
  const monthlyUsd = open ? ceiling : Math.min(ceiling, Math.max(0, P.tranche1CapUsd));
  const dailyUsd = monthlyUsd / P.daysPerMonth;
  return {
    monthlyUsd: r2(monthlyUsd),
    dailyUsd: r2(dailyUsd),
    platformDailyBudgetUsd: r2((dailyUsd * P.platformDailyBudgetPctOfDailyCap) / 100),
    tranche: open ? 2 : 1,
  };
}

export type ActivationReason =
  'cap_zero' | 'tranche_not_released' | 'no_credentials' | 'copy_not_approved' | 'adapter_unavailable';

export interface Activation {
  active: boolean;
  reasons: ActivationReason[];
}

export function checkActivation(
  cfg: AdConfig,
  o: { approvedAdCopy: boolean; adapterAvailable: boolean },
): Activation {
  const reasons: ActivationReason[] = [];
  if (!(cfg.capEnvUsd > 0)) reasons.push('cap_zero');
  else if (cfg.tranche < 1) reasons.push('tranche_not_released');
  if (!cfg.hasCredentials) reasons.push('no_credentials');
  if (!o.approvedAdCopy) reasons.push('copy_not_approved');
  if (cfg.hasCredentials && !o.adapterAvailable) reasons.push('adapter_unavailable');
  return { active: reasons.length === 0, reasons };
}

export const ACTIVATION_TEXT: Record<ActivationReason, string> = {
  cap_zero: 'OT_AD_SPEND_CAP_USD es 0',
  tranche_not_released: 'la persona responsable no liberó el tramo 1 (OT_AD_TRANCHE=0)',
  no_credentials: 'faltan las credenciales de Google Ads',
  copy_not_approved: 'la persona responsable no aprobó los textos de anuncio y la estructura de campaña',
  adapter_unavailable: 'no hay adaptador de Google Ads instalado',
};

export interface KeywordMetrics {
  text: string;
  spendUsd: number;
  clicks: number;
  chatOpened: number | null;
}

export interface CampaignMetrics {
  id: string;
  name: string;
  status: 'ENABLED' | 'PAUSED' | 'REMOVED';
  /** Review status of its ads (DISAPPROVED, LIMITED, APPROVED…). */
  adStatus: string;
  spendUsd: number;
  clicks: number;
  dailyBudgetUsd: number;
  daysLive: number | null;
  /** From the platform's UTM attribution (utm_campaign). null = not measurable right now. */
  chatOpened: number | null;
  quoteStarted: number | null;
  paidOrders: number | null;
  paidLicences: number | null;
  keywords?: KeywordMetrics[];
}

export interface AccountSnapshot {
  billingOk: boolean;
  accountWarning: boolean;
  spendTodayUsd: number;
  spendMonthUsd: number;
  spendLastHourUsd: number | null;
  /** Month spend recorded in the finance ledger (opex ads), if known. */
  ledgerMonthUsd: number | null;
  /** page_view events attributed to paid UTM in the last 24 h (null = unknown). */
  pageViewsLast24h: number | null;
  reserveLicences: number | null;
  campaigns: CampaignMetrics[];
}

/** Card surcharges and FX come out of the same cap. */
export const counted = (usd: number, policy: AdPolicy): number => usd * (1 + policy.fxBufferPct / 100);

export type GlobalPauseReason =
  | 'no_cap'
  | 'month_cap_reached'
  | 'daily_hard_stop'
  | 'spend_anomaly'
  | 'ledger_mismatch'
  | 'payment_failed'
  | 'account_warning'
  | 'reserve_low';

export interface GlobalVerdict {
  pauseAll: GlobalPauseReason[];
  /** % of the effective monthly cap used (with the FX/card buffer). */
  pctUsed: number;
  monthCountedUsd: number;
  dayCountedUsd: number;
  /** Alarm thresholds (policy.alertThresholdsPct) crossed in total. */
  thresholdsCrossed: number[];
}

export function evaluateGlobal(s: AccountSnapshot, caps: Caps, policy: AdPolicy): GlobalVerdict {
  const pauseAll: GlobalPauseReason[] = [];
  const monthCountedUsd = counted(s.spendMonthUsd, policy);
  const dayCountedUsd = counted(s.spendTodayUsd, policy);
  if (caps.monthlyUsd <= 0) pauseAll.push('no_cap');
  const pctUsed = caps.monthlyUsd > 0 ? (monthCountedUsd / caps.monthlyUsd) * 100 : 100;
  if (caps.monthlyUsd > 0 && monthCountedUsd >= caps.monthlyUsd) pauseAll.push('month_cap_reached');
  if (caps.monthlyUsd > 0 && dayCountedUsd >= caps.dailyUsd * policy.dailyHardStopMultiple)
    pauseAll.push('daily_hard_stop');
  if (
    caps.monthlyUsd > 0 &&
    s.spendLastHourUsd !== null &&
    counted(s.spendLastHourUsd, policy) > (policy.spendAnomalyHourlyMultiple * caps.dailyUsd) / 24
  )
    pauseAll.push('spend_anomaly');
  if (s.ledgerMonthUsd !== null && Math.abs(s.spendMonthUsd - s.ledgerMonthUsd) > policy.maxLedgerDriftUsd)
    pauseAll.push('ledger_mismatch');
  if (!s.billingOk) pauseAll.push('payment_failed');
  if (s.accountWarning) pauseAll.push('account_warning');
  if (s.reserveLicences !== null && s.reserveLicences <= 1) pauseAll.push('reserve_low');
  return {
    pauseAll,
    pctUsed: Math.round(pctUsed * 10) / 10,
    monthCountedUsd: r2(monthCountedUsd),
    dayCountedUsd: r2(dayCountedUsd),
    thresholdsCrossed: policy.alertThresholdsPct.filter((t) => pctUsed >= t),
  };
}

/** Thresholds crossed that have not been alerted yet this month. */
export function newAlertThresholds(crossed: readonly number[], alreadyAlerted: readonly number[]): number[] {
  return crossed.filter((t) => !alreadyAlerted.includes(t));
}

export type CampaignPauseReason =
  | 'keyword_no_chat'
  | 'campaign_no_quote_started'
  | 'no_chats_after_spend'
  | 'cpc_over'
  | 'cost_per_chat_over'
  | 'cpl_over'
  | 'cac_over_max'
  | 'policy_disapproval'
  | 'tracking_broken';

const BAD_AD_STATUS = new Set(['DISAPPROVED', 'LIMITED', 'ACCOUNT_WARNING', 'UNDER_REVIEW_REJECTED']);

/**
 * Auto-pause rules of the ad policy, applied per campaign. A rule whose inputs are unknown (null) is
 * skipped, never guessed: unknown attribution is handled separately by the stale-data pause in the job.
 */
export function evaluateCampaign(
  c: CampaignMetrics,
  o: { cacMaxUsd: number; pageViewsLast24h: number | null },
  policy: AdPolicy,
): CampaignPauseReason[] {
  const P = policy.autoPause;
  const out: CampaignPauseReason[] = [];
  for (const k of c.keywords ?? [])
    if (k.chatOpened === 0 && k.spendUsd >= P.keywordNoChat.spendUsd && k.clicks >= P.keywordNoChat.clicks) {
      out.push('keyword_no_chat');
      break;
    }
  if (c.quoteStarted === 0 && c.spendUsd >= P.campaignNoQuoteStarted.spendUsd)
    out.push('campaign_no_quote_started');
  if (c.chatOpened === 0 && c.spendUsd >= P.noChatsAfterSpend.spendUsd) out.push('no_chats_after_spend');
  if (c.clicks >= P.cpcOver.clicks && c.spendUsd / c.clicks > P.cpcOver.cpcUsd) out.push('cpc_over');
  if (
    c.chatOpened !== null &&
    c.chatOpened > 0 &&
    c.spendUsd >= P.costPerChatOver.spendUsd &&
    c.spendUsd / c.chatOpened > P.costPerChatOver.usd
  )
    out.push('cost_per_chat_over');
  if (
    c.quoteStarted !== null &&
    c.quoteStarted >= P.cplOver.quoteStarted &&
    c.spendUsd / c.quoteStarted > P.cplOver.usd
  )
    out.push('cpl_over');
  if (
    c.paidOrders !== null &&
    c.paidOrders >= P.cacOverMax.paidOrders &&
    c.paidLicences !== null &&
    c.paidLicences > 0 &&
    c.spendUsd / c.paidLicences > o.cacMaxUsd
  )
    out.push('cac_over_max');
  if (BAD_AD_STATUS.has(c.adStatus.toUpperCase())) out.push('policy_disapproval');
  if (o.pageViewsLast24h === 0 && c.clicks > 0) out.push('tracking_broken');
  return out;
}

/** Reasons that mean "an agent must never turn this campaign back on". */
export const isNeverReactivate = (reason: string): boolean =>
  (NEVER_REACTIVATE as readonly string[]).includes(reason);

export interface Reallocation {
  fromId: string;
  toId: string;
  /** Daily budget moved from `fromId` to `toId` (the total never changes). */
  shiftDailyUsd: number;
  metric: 'cost_per_quote_started' | 'cost_per_chat_opened';
  ratio: number;
}

const hasMinData = (c: CampaignMetrics, M: AdPolicy['evaluationMinData']): boolean => {
  return (
    c.status === 'ENABLED' &&
    c.clicks >= M.minClicks &&
    c.spendUsd >= M.minSpendUsd &&
    (c.daysLive ?? 0) >= M.minDaysLive &&
    (c.chatOpened ?? 0) >= M.minChatOpenedForCplDecision
  );
};

/**
 * Weekly reallocation between campaigns of the channel: at most `maxShiftPctOfWeeklyBudget` % of the worst
 * campaign's weekly budget, only when it is at least `moveWhenRatioWorseVsBest` times worse than the best,
 * one change per campaign per week, never towards a campaign without minimum data. The total never grows.
 */
export function planReallocation(
  campaigns: readonly CampaignMetrics[],
  changedThisWeek: ReadonlySet<string>,
  policy: AdPolicy,
): Reallocation | null {
  const eligible = campaigns.filter((c) => hasMinData(c, policy.evaluationMinData));
  if (eligible.length < 2) return null;
  const useQuotes = eligible.every(
    (c) => (c.quoteStarted ?? 0) >= policy.evaluationMinData.minQuoteStartedForCacDecision,
  );
  const cost = (c: CampaignMetrics) =>
    useQuotes ? c.spendUsd / (c.quoteStarted as number) : c.spendUsd / (c.chatOpened as number);
  const ranked = [...eligible].sort((a, b) => cost(a) - cost(b));
  const best = ranked[0]!;
  const worst = ranked[ranked.length - 1]!;
  if (best.id === worst.id) return null;
  if (changedThisWeek.has(best.id) || changedThisWeek.has(worst.id)) return null;
  const ratio = cost(worst) / cost(best);
  if (ratio < policy.moveWhenRatioWorseVsBest) return null;
  const shiftWeekly = (policy.maxShiftPctOfWeeklyBudget / 100) * worst.dailyBudgetUsd * 7;
  const shiftDailyUsd = r2(shiftWeekly / 7);
  if (shiftDailyUsd <= 0) return null;
  return {
    fromId: worst.id,
    toId: best.id,
    shiftDailyUsd,
    metric: useQuotes ? 'cost_per_quote_started' : 'cost_per_chat_opened',
    ratio: Math.round(ratio * 100) / 100,
  };
}

/** Gates from tranche 1 to tranche 2. `utmWorks` = paid page_views and chats are attributed. */
export function gatesPassed(
  campaigns: readonly CampaignMetrics[],
  o: { utmWorks: boolean },
  policy: AdPolicy,
): { passed: boolean; failing: string[] } {
  const G = policy.gates;
  const clicks = campaigns.reduce((a, c) => a + c.clicks, 0);
  const spend = campaigns.reduce((a, c) => a + c.spendUsd, 0);
  const known = campaigns.every((c) => c.chatOpened !== null);
  const chats = campaigns.reduce((a, c) => a + (c.chatOpened ?? 0), 0);
  const failing: string[] = [];
  if (clicks < G.minClicks) failing.push(`clics ${clicks} < ${G.minClicks}`);
  if (clicks > 0 && spend / clicks > G.maxCpcUsd)
    failing.push(`CPC real > USD ${G.maxCpcUsd.toFixed(2).replace('.', ',')}`);
  if (!known || clicks === 0 || chats / clicks < G.minClickToChatRate)
    failing.push(`clic → chat < ${Math.round(G.minClickToChatRate * 1000) / 10} %`);
  if (campaigns.some((c) => BAD_AD_STATUS.has(c.adStatus.toUpperCase())))
    failing.push('rechazos por política');
  if (!o.utmWorks) failing.push('UTM sin funcionar');
  return { passed: failing.length === 0, failing };
}
