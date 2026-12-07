import { z } from 'zod';

/**
 * Policy of the acquisition cycle. The rules (what needs a human, what is measured, which public contact
 * exists, which channels the agents may touch) are CODE: changing them is a PR and a board decision. The
 * figures (caps and thresholds) are runtime configuration read in `config/env.ts`: OT_AD_SPEND_CAP_USD,
 * OT_AD_PERMANENT_CAP_USD, OT_AD_TRANCHE1_USD, OT_AD_TRANCHE, OT_AD_CAC_MAX_USD, OT_AD_POLICY_JSON and the
 * Google Ads credentials.
 */

export const DECISIONS = {
  anchorNiche: {
    id: 'pymes_digitales_gmail',
    label:
      'Empresas pequeñas de tecnología y digitales (agencias, software, tiendas en línea) que hoy usan @gmail',
  },
  product: 'Google Workspace Business Starter, alta nueva, pago anual adelantado',
  /** Orders above this many licences need a human approver (the platform enforces it; drafts must not promise more). */
  maxLicencesWithoutApproval: 2,
  publicStatement: 'El negocio lo operan agentes de IA y una persona que aprueba.',
  /** Public contact: the web chat and this mailbox. Nothing else may appear in a public draft. */
  publicEmail: 'hola@oliveratech.com',
  siteHost: 'www.oliveratech.com',
  measurement: 'utm_only',
} as const;

export const BRAND_NOTICE =
  'Google Workspace es una marca de Google LLC. Olivera Tech no está afiliado ni patrocinado por Google.';

export const CYCLE = {
  days: 28,
  midReviewDays: 14,
  /** After day 28, how many daily attempts to read metrics before closing the cycle as `no_data`. */
  evaluateRetries: 3,
} as const;

/** Funnel events in order. Measurement is UTM-only: no pixel, no Google tag, no click IDs. */
export const FUNNEL_EVENTS = [
  'page_view',
  'cta_chat_opened',
  'quote_started',
  'quote_created',
  'charge_qr_issued',
  'payment_confirmed',
] as const;
export type FunnelEvent = (typeof FUNNEL_EVENTS)[number];

/**
 * Thresholds of the ad guardian and of the cycle decision. The NUMBERS are configuration, not code: the
 * permanent cap and tranche 1 come from OT_AD_PERMANENT_CAP_USD and OT_AD_TRANCHE1_USD (default 0, so
 * nothing can be spent), and every other threshold can be overridden with OT_AD_POLICY_JSON (validated by
 * `adPolicyOverrideSchema`). The defaults below are ILLUSTRATIVE; set your own in the environment.
 */
export interface AdPolicy {
  currency: 'USD';
  /** Permanent approved ceiling. OT_AD_SPEND_CAP_USD can lower the cap, never raise it above this. */
  permanentMonthlyCapUsd: number;
  /** Tranche 1 ceiling while calibrating; tranche 2 (the full cap) opens only after the gates pass. */
  tranche1CapUsd: number;
  daysPerMonth: number;
  /** Platform daily budget as % of the daily cap (Google may spend up to 2x the daily budget on a day). */
  platformDailyBudgetPctOfDailyCap: number;
  /** Hard stop for a single day, as a multiple of the daily cap. */
  dailyHardStopMultiple: number;
  /** Card surcharges and FX: counted against the same cap. */
  fxBufferPct: number;
  /** Alarms at these % of the monthly cap. */
  alertThresholdsPct: readonly number[];
  /** Weekly budget moves are limited to this share of a campaign's weekly budget. */
  maxShiftPctOfWeeklyBudget: number;
  moveWhenRatioWorseVsBest: number;
  maxChangesPerCampaignPerWeek: number;
  campaignsMax: number;
  stalePageViewHours: number;
  /** Spend that the platform reports may differ from the ledger by at most this many USD. */
  maxLedgerDriftUsd: number;
  spendAnomalyHourlyMultiple: number;
  /** Gates from tranche 1 to tranche 2. */
  gates: { minClicks: number; maxCpcUsd: number; minClickToChatRate: number };
  evaluationMinData: {
    minClicks: number;
    minSpendUsd: number;
    minChatOpenedForCplDecision: number;
    minQuoteStartedForCacDecision: number;
    minDaysLive: number;
  };
  autoPause: {
    keywordNoChat: { spendUsd: number; clicks: number };
    campaignNoQuoteStarted: { spendUsd: number };
    noChatsAfterSpend: { spendUsd: number };
    cpcOver: { clicks: number; cpcUsd: number };
    costPerChatOver: { spendUsd: number; usd: number };
    cplOver: { quoteStarted: number; usd: number };
    cacOverMax: { paidOrders: number };
  };
  /** Default maximum CAC per licence (OT_AD_CAC_MAX_USD overrides it). */
  defaultCacMaxUsd: number;
  /** End-of-cycle decision rules (a guide, not a standard). Counts are cycle-to-date funnel events. */
  cycleDecision: CycleDecisionRules;
}

export interface CycleDecisionRules {
  /** continue_within_cap when quote_created, charge_qr_issued and payment_confirmed reach these. */
  continue: { quoteCreated: number; chargeQrIssued: number; paymentConfirmed: number };
  /** fix_friction_or_trust when quote_started reaches this but payments stay below `paymentsBelow`. */
  friction: { quoteStarted: number; paymentsBelow: number };
  /** continue_fix_weak_point when quote_created and charge_qr_issued reach these. */
  weakPoint: { quoteCreated: number; chargeQrIssued: number };
  /** change_message_or_subsegment when quote_created stays below this. */
  changeMessageBelow: number;
}

/** ILLUSTRATIVE defaults. Both caps are 0: without configuration nothing can be spent. */
export const DEFAULT_AD_POLICY: AdPolicy = {
  currency: 'USD',
  permanentMonthlyCapUsd: 0,
  tranche1CapUsd: 0,
  daysPerMonth: 30.4,
  platformDailyBudgetPctOfDailyCap: 50,
  dailyHardStopMultiple: 1.5,
  fxBufferPct: 8,
  alertThresholdsPct: [50, 80, 100],
  maxShiftPctOfWeeklyBudget: 15,
  moveWhenRatioWorseVsBest: 2,
  maxChangesPerCampaignPerWeek: 1,
  campaignsMax: 3,
  stalePageViewHours: 48,
  maxLedgerDriftUsd: 3,
  spendAnomalyHourlyMultiple: 4,
  gates: { minClicks: 100, maxCpcUsd: 1, minClickToChatRate: 0.05 },
  evaluationMinData: {
    minClicks: 100,
    minSpendUsd: 10,
    minChatOpenedForCplDecision: 4,
    minQuoteStartedForCacDecision: 6,
    minDaysLive: 7,
  },
  autoPause: {
    keywordNoChat: { spendUsd: 6, clicks: 15 },
    campaignNoQuoteStarted: { spendUsd: 20 },
    noChatsAfterSpend: { spendUsd: 12 },
    cpcOver: { clicks: 40, cpcUsd: 1 },
    costPerChatOver: { spendUsd: 25, usd: 10 },
    cplOver: { quoteStarted: 6, usd: 15 },
    cacOverMax: { paidOrders: 3 },
  },
  defaultCacMaxUsd: 15,
  cycleDecision: {
    continue: { quoteCreated: 12, chargeQrIssued: 4, paymentConfirmed: 3 },
    friction: { quoteStarted: 12, paymentsBelow: 3 },
    weakPoint: { quoteCreated: 4, chargeQrIssued: 1 },
    changeMessageBelow: 6,
  },
};

const n0 = z.number().finite().min(0).max(100_000);
const pos = z.number().finite().positive().max(100_000);
const count = z.number().int().min(0).max(1_000_000);
const posCount = z.number().int().min(1).max(1_000_000);

/**
 * OT_AD_POLICY_JSON: a partial override of the thresholds above (nested objects are merged key by key).
 * The caps are NOT here: they have their own variables. Unknown keys are rejected.
 */
export const adPolicyOverrideSchema = z
  .object({
    platformDailyBudgetPctOfDailyCap: z.number().finite().gt(0).max(100),
    dailyHardStopMultiple: z.number().finite().min(1).max(10),
    fxBufferPct: z.number().finite().min(0).max(100),
    alertThresholdsPct: z.array(z.number().finite().gt(0).max(100)).min(1).max(10),
    maxShiftPctOfWeeklyBudget: z.number().finite().min(0).max(100),
    moveWhenRatioWorseVsBest: z.number().finite().min(1).max(100),
    maxChangesPerCampaignPerWeek: count,
    campaignsMax: posCount,
    stalePageViewHours: posCount,
    maxLedgerDriftUsd: n0,
    spendAnomalyHourlyMultiple: pos,
    gates: z
      .object({ minClicks: count, maxCpcUsd: pos, minClickToChatRate: z.number().finite().min(0).max(1) })
      .strict()
      .partial(),
    evaluationMinData: z
      .object({
        minClicks: count,
        minSpendUsd: n0,
        minChatOpenedForCplDecision: posCount,
        minQuoteStartedForCacDecision: posCount,
        minDaysLive: count,
      })
      .strict()
      .partial(),
    autoPause: z
      .object({
        keywordNoChat: z.object({ spendUsd: n0, clicks: count }).strict().partial(),
        campaignNoQuoteStarted: z.object({ spendUsd: n0 }).strict().partial(),
        noChatsAfterSpend: z.object({ spendUsd: n0 }).strict().partial(),
        cpcOver: z.object({ clicks: posCount, cpcUsd: pos }).strict().partial(),
        costPerChatOver: z.object({ spendUsd: n0, usd: pos }).strict().partial(),
        cplOver: z.object({ quoteStarted: posCount, usd: pos }).strict().partial(),
        cacOverMax: z.object({ paidOrders: posCount }).strict().partial(),
      })
      .strict()
      .partial(),
    defaultCacMaxUsd: z.number().finite().min(1).max(50),
    cycleDecision: z
      .object({
        continue: z
          .object({ quoteCreated: count, chargeQrIssued: count, paymentConfirmed: count })
          .strict()
          .partial(),
        friction: z.object({ quoteStarted: count, paymentsBelow: count }).strict().partial(),
        weakPoint: z.object({ quoteCreated: count, chargeQrIssued: count }).strict().partial(),
        changeMessageBelow: count,
      })
      .strict()
      .partial(),
  })
  .strict()
  .partial();

export type AdPolicyOverride = z.infer<typeof adPolicyOverrideSchema>;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function merge<T>(base: T, over: unknown): T {
  if (!isPlain(base) || !isPlain(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) if (v !== undefined) out[k] = merge(out[k], v);
  return out as T;
}

/** Builds the effective policy: illustrative defaults, then the caps, then the JSON override. */
export function resolveAdPolicy(
  o: { permanentMonthlyCapUsd?: number; tranche1CapUsd?: number; override?: AdPolicyOverride } = {},
): AdPolicy {
  const p = merge(DEFAULT_AD_POLICY, o.override ?? {});
  return {
    ...p,
    permanentMonthlyCapUsd: o.permanentMonthlyCapUsd ?? DEFAULT_AD_POLICY.permanentMonthlyCapUsd,
    tranche1CapUsd: o.tranche1CapUsd ?? DEFAULT_AD_POLICY.tranche1CapUsd,
  };
}

/** Reasons a campaign paused by policy must NOT be reactivated by an agent. */
export const NEVER_REACTIVATE = ['policy_disapproval', 'cac_over_max'] as const;
