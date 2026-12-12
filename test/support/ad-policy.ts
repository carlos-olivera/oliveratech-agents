import { resolveAdPolicy, type AdPolicy } from '../../src/marketing/policy.js';

/**
 * Explicit ad policy for tests (fictitious figures, unrelated to any real deployment). Tests compute
 * their boundaries from these values, never from production configuration.
 */
export const TEST_AD_POLICY: AdPolicy = resolveAdPolicy({
  permanentMonthlyCapUsd: 100,
  tranche1CapUsd: 40,
  override: {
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
  },
});
