/**
 * Fixed policy of acquisition cycle 1 (decisions approved by Carlos on 6 Dec 2026). Everything here is
 * CODE, not configuration: raising a cap or widening a channel is a code change that goes through a PR
 * and a new board vote. The only runtime knobs are the environment variables read in `config/env.ts`
 * (OT_AD_SPEND_CAP_USD, OT_AD_TRANCHE, OT_AD_CAC_MAX_USD and the Google Ads credentials).
 */

export const DECISIONS = {
  approvedOn: '2026-12-06',
  anchorNiche: {
    id: 'pymes_digitales_gmail',
    label:
      'Empresas pequeñas de tecnología y digitales (agencias, software, tiendas en línea) de 3 a 15 personas que hoy usan @gmail',
    teamSize: { min: 3, max: 15 },
  },
  product: 'Google Workspace Business Starter, alta nueva, pago anual adelantado',
  /** Orders above this many licences need Carlos (the platform enforces it; drafts must not promise more). */
  maxLicencesWithoutCarlos: 2,
  publicStatement: 'El negocio lo operan agentes de IA y una persona (Carlos) que aprueba.',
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

export const AD_POLICY = {
  currency: 'USD',
  /** Permanent approved ceiling. The environment can lower the cap, never raise it above this. */
  permanentMonthlyCapUsd: 50,
  /** Tranche 1 ceiling while calibrating; tranche 2 (the full cap) opens only after the gates pass. */
  tranche1CapUsd: 30,
  daysPerMonth: 30.4,
  /** Platform daily budget as % of the daily cap (Google may spend up to 2x the daily budget on a day). */
  platformDailyBudgetPctOfDailyCap: 60,
  /** Hard stop for a single day, as a multiple of the daily cap. */
  dailyHardStopMultiple: 1.25,
  /** Card surcharges and FX: counted against the same cap. */
  fxBufferPct: 10,
  alertThresholdsPct: [50, 80, 100] as const,
  /** Weekly budget moves are limited to this share of a campaign's weekly budget. */
  maxShiftPctOfWeeklyBudget: 20,
  moveWhenRatioWorseVsBest: 1.5,
  maxChangesPerCampaignPerWeek: 1,
  campaignsMax: 2,
  stalePageViewHours: 24,
  /** Spend that the platform reports may differ from the ledger by at most this many USD. */
  maxLedgerDriftUsd: 5,
  spendAnomalyHourlyMultiple: 3,
  /** Gates from tranche 1 to tranche 2. */
  gates: { minClicks: 60, maxCpcUsd: 1.5, minClickToChatRate: 0.03 },
  evaluationMinData: {
    minClicks: 60,
    minSpendUsd: 15,
    minChatOpenedForCplDecision: 3,
    minQuoteStartedForCacDecision: 5,
    minDaysLive: 4,
  },
  autoPause: {
    keywordNoChat: { spendUsd: 8, clicks: 10 },
    campaignNoQuoteStarted: { spendUsd: 25 },
    noChatsAfterSpend: { spendUsd: 15 },
    cpcOver: { clicks: 30, cpcUsd: 1.5 },
    costPerChatOver: { spendUsd: 30, usd: 15 },
    cplOver: { quoteStarted: 5, usd: 20 },
    cacOverMax: { paidOrders: 2 },
  },
  /** Default maximum CAC per licence during the test (Carlos may confirm another number via env). */
  defaultCacMaxUsd: 21,
} as const;

/** Reasons a campaign paused by policy must NOT be reactivated by an agent. */
export const NEVER_REACTIVATE = ['policy_disapproval', 'cac_over_max'] as const;
