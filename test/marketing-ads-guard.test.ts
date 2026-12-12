import { describe, expect, it } from 'vitest';
import { AdGuardError, adsMode, GuardedAds, type AdsPlatform } from '../src/marketing/ads/gateway.js';
import {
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
} from '../src/marketing/ads/guard.js';
import { DEFAULT_AD_POLICY } from '../src/marketing/policy.js';
import { TEST_AD_POLICY as P } from './support/ad-policy.js';

// Fictitious policy: permanent cap 100, tranche 1 = 40, 8 % FX buffer, platform budget 50 % of the daily cap.
const cfg = (o: Partial<AdConfig> = {}): AdConfig => ({
  capEnvUsd: 100,
  tranche: 1,
  cacMaxUsd: 15,
  hasCredentials: true,
  policy: P,
  ...o,
});

const camp = (o: Partial<CampaignMetrics> = {}): CampaignMetrics => ({
  id: 'c1',
  name: 'ot_search_bo_c1',
  status: 'ENABLED',
  adStatus: 'APPROVED',
  spendUsd: 0,
  clicks: 0,
  dailyBudgetUsd: 0.5,
  daysLive: 10,
  chatOpened: 0,
  quoteStarted: 0,
  paidOrders: 0,
  paidLicences: 0,
  ...o,
});

const snap = (o: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  billingOk: true,
  accountWarning: false,
  spendTodayUsd: 0,
  spendMonthUsd: 0,
  spendLastHourUsd: 0,
  ledgerMonthUsd: null,
  pageViewsLast24h: 10,
  reserveLicences: 7,
  campaigns: [camp()],
  ...o,
});

describe('caps and tranches', () => {
  it('fails closed: cap 0 or tranche 0 means no budget at all', () => {
    expect(computeCaps(cfg({ capEnvUsd: 0 }), false)).toEqual({
      monthlyUsd: 0,
      dailyUsd: 0,
      platformDailyBudgetUsd: 0,
      tranche: 0,
    });
    expect(computeCaps(cfg({ tranche: 0 }), false).monthlyUsd).toBe(0);
    expect(computeCaps(cfg({ capEnvUsd: Number.NaN }), true).monthlyUsd).toBe(0);
    expect(computeCaps(cfg({ capEnvUsd: -5 }), true).monthlyUsd).toBe(0);
  });

  it('tranche 1 is capped until the gates open tranche 2; the env can never exceed the permanent cap', () => {
    expect(computeCaps(cfg(), false)).toEqual({
      monthlyUsd: 40,
      dailyUsd: 1.32,
      platformDailyBudgetUsd: 0.66,
      tranche: 1,
    });
    expect(computeCaps(cfg(), true)).toEqual({
      monthlyUsd: 100,
      dailyUsd: 3.29,
      platformDailyBudgetUsd: 1.64,
      tranche: 2,
    });
    expect(computeCaps(cfg({ capEnvUsd: 500 }), true).monthlyUsd).toBe(100);
    expect(computeCaps(cfg({ capEnvUsd: 20 }), true).monthlyUsd).toBe(20);
  });

  it('unconfigured policy (permanent cap and tranche 1 default to 0): nothing can be spent', () => {
    expect(computeCaps(cfg({ policy: DEFAULT_AD_POLICY }), true).monthlyUsd).toBe(0);
    expect(computeCaps(cfg({ policy: { ...P, tranche1CapUsd: 0 } }), false).monthlyUsd).toBe(0);
    expect(computeCaps(cfg({ policy: { ...P, tranche1CapUsd: 500 } }), false).monthlyUsd).toBe(100);
  });

  it('activation needs cap, released tranche, credentials, approved copy and an adapter', () => {
    expect(checkActivation(cfg(), { approvedAdCopy: true, adapterAvailable: true })).toEqual({
      active: true,
      reasons: [],
    });
    expect(
      checkActivation(cfg({ capEnvUsd: 0 }), { approvedAdCopy: true, adapterAvailable: true }).reasons,
    ).toEqual(['cap_zero']);
    expect(
      checkActivation(cfg({ tranche: 0 }), { approvedAdCopy: true, adapterAvailable: true }).reasons,
    ).toEqual(['tranche_not_released']);
    expect(
      checkActivation(cfg({ hasCredentials: false }), { approvedAdCopy: true, adapterAvailable: false })
        .reasons,
    ).toEqual(['no_credentials']);
    expect(checkActivation(cfg(), { approvedAdCopy: false, adapterAvailable: true }).reasons).toEqual([
      'copy_not_approved',
    ]);
    expect(checkActivation(cfg(), { approvedAdCopy: true, adapterAvailable: false }).reasons).toEqual([
      'adapter_unavailable',
    ]);
    const today = checkActivation(cfg({ capEnvUsd: 0, tranche: 0, hasCredentials: false }), {
      approvedAdCopy: false,
      adapterAvailable: false,
    });
    expect(today.active).toBe(false);
  });
});

describe('global guard', () => {
  const caps = computeCaps(cfg(), false); // 40/month, 1.32/day
  const g = (s: Partial<AccountSnapshot>, c = caps) => evaluateGlobal(snap(s), c, P);
  it('counts the card/FX buffer against the cap and raises 50/80/100 alarms', () => {
    const at = (spend: number) => g({ spendMonthUsd: spend });
    expect(at(19).thresholdsCrossed).toEqual([50]); // 20.52 with the buffer
    expect(at(30).thresholdsCrossed).toEqual([50, 80]); // 32.4
    expect(at(37.1).thresholdsCrossed).toEqual([50, 80, 100]); // 40.07
    expect(at(37.1).pauseAll).toContain('month_cap_reached');
    expect(at(5).pauseAll).toEqual([]);
    expect(newAlertThresholds([50, 80], [50])).toEqual([80]);
  });
  it('pauses everything on daily overspend, anomalies, ledger drift, billing, warnings and low reserve', () => {
    expect(g({ spendTodayUsd: 1.85 }).pauseAll).toContain('daily_hard_stop'); // 1.998 >= 1.32*1.5
    expect(g({ spendTodayUsd: 1.8 }).pauseAll).toEqual([]); // 1.944 < 1.98
    expect(g({ spendLastHourUsd: 0.21 }).pauseAll).toContain('spend_anomaly'); // 0.2268 > 4*1.32/24
    expect(g({ spendMonthUsd: 10, ledgerMonthUsd: 6.9 }).pauseAll).toContain('ledger_mismatch');
    expect(g({ spendMonthUsd: 10, ledgerMonthUsd: 7.5 }).pauseAll).not.toContain('ledger_mismatch');
    expect(g({ billingOk: false }).pauseAll).toContain('payment_failed');
    expect(g({ accountWarning: true }).pauseAll).toContain('account_warning');
    expect(g({ reserveLicences: 1 }).pauseAll).toContain('reserve_low');
    expect(g({ reserveLicences: 2 }).pauseAll).not.toContain('reserve_low');
    expect(g({}, computeCaps(cfg({ capEnvUsd: 0 }), false)).pauseAll).toContain('no_cap');
  });
});

describe('campaign auto-pause rules (configured policy)', () => {
  const o = { cacMaxUsd: 15, pageViewsLast24h: 5 };
  const r = (c: Partial<CampaignMetrics>, pv: number | null = 5) =>
    evaluateCampaign(camp(c), { ...o, pageViewsLast24h: pv }, P);
  it('keyword_no_chat, no_chats_after_spend, no quote after the spend threshold', () => {
    expect(r({ keywords: [{ text: 'a', spendUsd: 6, clicks: 15, chatOpened: 0 }] })).toContain(
      'keyword_no_chat',
    );
    expect(r({ keywords: [{ text: 'a', spendUsd: 5.9, clicks: 15, chatOpened: 0 }] })).not.toContain(
      'keyword_no_chat',
    );
    expect(r({ keywords: [{ text: 'a', spendUsd: 7, clicks: 16, chatOpened: null }] })).not.toContain(
      'keyword_no_chat',
    );
    expect(r({ spendUsd: 12, chatOpened: 0 })).toContain('no_chats_after_spend');
    expect(r({ spendUsd: 11, chatOpened: 0 })).not.toContain('no_chats_after_spend');
    expect(r({ spendUsd: 20, quoteStarted: 0, chatOpened: 4 })).toContain('campaign_no_quote_started');
  });
  it('cpc, cost per chat, cpl and cac thresholds', () => {
    expect(r({ clicks: 40, spendUsd: 41, chatOpened: 5 })).toContain('cpc_over'); // 1.025
    expect(r({ clicks: 40, spendUsd: 39, chatOpened: 5 })).not.toContain('cpc_over');
    expect(r({ clicks: 100, spendUsd: 26, chatOpened: 2 })).toContain('cost_per_chat_over'); // 13
  });
  it('cpl and cac exact boundaries', () => {
    expect(r({ spendUsd: 91, quoteStarted: 6, chatOpened: 20, clicks: 80 })).toContain('cpl_over'); // 15.17
    expect(r({ spendUsd: 89, quoteStarted: 6, chatOpened: 20, clicks: 80 })).not.toContain('cpl_over');
    expect(
      r({ spendUsd: 48, paidOrders: 3, paidLicences: 3, chatOpened: 9, quoteStarted: 9, clicks: 50 }),
    ).toContain('cac_over_max'); // 16 > 15
    expect(
      r({ spendUsd: 42, paidOrders: 3, paidLicences: 3, chatOpened: 9, quoteStarted: 9, clicks: 50 }),
    ).not.toContain('cac_over_max');
    expect(
      r({ spendUsd: 48, paidOrders: 2, paidLicences: 3, chatOpened: 9, quoteStarted: 9, clicks: 50 }),
    ).not.toContain('cac_over_max');
  });
  it('policy disapproval and broken tracking; unknown inputs never guess', () => {
    for (const s of ['DISAPPROVED', 'LIMITED', 'ACCOUNT_WARNING'])
      expect(r({ adStatus: s })).toContain('policy_disapproval');
    expect(r({ clicks: 3 }, 0)).toContain('tracking_broken');
    expect(r({ clicks: 0 }, 0)).not.toContain('tracking_broken');
    expect(r({ clicks: 3 }, null)).not.toContain('tracking_broken');
    expect(
      r({
        spendUsd: 50,
        clicks: 60,
        chatOpened: null,
        quoteStarted: null,
        paidOrders: null,
        paidLicences: null,
      }),
    ).toEqual([]);
  });
});

describe('weekly reallocation and gates', () => {
  const good = camp({
    id: 'a',
    name: 'a',
    clicks: 120,
    spendUsd: 20,
    chatOpened: 8,
    quoteStarted: 7,
    dailyBudgetUsd: 1,
  });
  const bad = camp({
    id: 'b',
    name: 'b',
    clicks: 120,
    spendUsd: 50,
    chatOpened: 4,
    quoteStarted: 6,
    dailyBudgetUsd: 1,
  });
  const plan = (cs: CampaignMetrics[], changed: Set<string> = new Set()) => planReallocation(cs, changed, P);
  it('moves at most the configured share of the worst weekly budget, never raises the total', () => {
    const p = plan([good, bad])!;
    expect(p).toMatchObject({ fromId: 'b', toId: 'a', metric: 'cost_per_quote_started' });
    expect(p.shiftDailyUsd).toBeLessThanOrEqual(1 * (P.maxShiftPctOfWeeklyBudget / 100) + 0.005);
    expect(p.ratio).toBeGreaterThanOrEqual(P.moveWhenRatioWorseVsBest);
  });
  it('needs minimum data, the configured gap and one change per campaign per week', () => {
    expect(plan([good, { ...bad, clicks: 10 }])).toBeNull();
    expect(plan([good, { ...bad, spendUsd: 20, quoteStarted: 6 }])).toBeNull();
    expect(plan([good, bad], new Set(['a']))).toBeNull();
    expect(plan([good])).toBeNull();
    expect(plan([good, { ...bad, status: 'PAUSED' }])).toBeNull();
  });
  it('gates to tranche 2: min clicks, max CPC, min click→chat, no rejections, UTM working', () => {
    const gp = (cs: CampaignMetrics[], utmWorks = true) => gatesPassed(cs, { utmWorks }, P);
    const ok = [camp({ clicks: 110, spendUsd: 100, chatOpened: 6 })];
    expect(gp(ok)).toEqual({ passed: true, failing: [] });
    expect(gp([camp({ clicks: 90, spendUsd: 10, chatOpened: 6 })]).passed).toBe(false);
    expect(gp([camp({ clicks: 110, spendUsd: 120, chatOpened: 6 })]).failing).toContain(
      'CPC real > USD 1,00',
    );
    expect(gp([camp({ clicks: 200, spendUsd: 100, chatOpened: 5 })]).failing).toContain('clic → chat < 5 %');
    expect(gp([camp({ clicks: 110, spendUsd: 100, chatOpened: 6, adStatus: 'DISAPPROVED' })]).passed).toBe(
      false,
    );
    expect(gp(ok, false).failing).toContain('UTM sin funcionar');
    expect(gp([camp({ clicks: 110, spendUsd: 100, chatOpened: null })]).passed).toBe(false);
  });
});

class FakePlatform implements AdsPlatform {
  readonly calls: string[] = [];
  constructor(private readonly s: AccountSnapshot = snap()) {}
  async snapshot() {
    this.calls.push('snapshot');
    return this.s;
  }
  async pauseCampaign(id: string, reason: string) {
    this.calls.push(`pause:${id}:${reason}`);
  }
  async resumeCampaign(id: string) {
    this.calls.push(`resume:${id}`);
  }
  async setDailyBudgetUsd(id: string, usd: number) {
    this.calls.push(`budget:${id}:${usd}`);
  }
}

describe('GuardedAds: the only door to an ads account', () => {
  const caps = computeCaps(cfg(), false);

  it('mode off: without credentials or adapter there is not a single call', async () => {
    const p = new FakePlatform();
    const noCreds = new GuardedAds(p, cfg({ hasCredentials: false }), caps, { approvedAdCopy: true });
    expect(noCreds.mode).toBe('off');
    await expect(noCreds.snapshot()).rejects.toThrow(AdGuardError);
    await expect(noCreds.pause('c1', 'x')).rejects.toThrow(AdGuardError);
    const noAdapter = new GuardedAds(null, cfg(), caps, { approvedAdCopy: true });
    expect(noAdapter.mode).toBe('off');
    await expect(noAdapter.snapshot()).rejects.toThrow(AdGuardError);
    expect(p.calls).toEqual([]);
  });

  it('pause_only: with credentials but cap 0, tranche 0 or unapproved copy it can only read and pause', async () => {
    for (const [c, copy] of [
      [cfg({ capEnvUsd: 0 }), true],
      [cfg({ tranche: 0 }), true],
      [cfg(), false],
    ] as const) {
      const p = new FakePlatform();
      const g = new GuardedAds(p, c, computeCaps(c, false), { approvedAdCopy: copy });
      expect(g.mode).toBe('pause_only');
      await g.snapshot();
      await g.pause('c1', 'not_authorized');
      await expect(g.resume('c1')).rejects.toThrow('resume_not_active');
      await expect(g.setDailyBudget('c1', 0.1)).rejects.toThrow('budget_not_active');
      expect(p.calls).toEqual(['snapshot', 'pause:c1:not_authorized']);
    }
  });

  it('active: budgets never exceed the platform daily budget, in total either', async () => {
    const p = new FakePlatform(
      snap({ campaigns: [camp({ id: 'a', dailyBudgetUsd: 0.3 }), camp({ id: 'b', dailyBudgetUsd: 0.29 })] }),
    );
    const g = new GuardedAds(p, cfg(), caps, { approvedAdCopy: true });
    expect(g.mode).toBe('active');
    await expect(g.setDailyBudget('a', 0.2)).rejects.toThrow('budget_needs_snapshot');
    await g.snapshot();
    await expect(g.setDailyBudget('a', 0.7)).rejects.toThrow('budget_over_daily_cap'); // > 0.66
    await expect(g.setDailyBudget('a', 0.4)).rejects.toThrow('budget_total_over_cap');
    await expect(g.setDailyBudget('a', -1)).rejects.toThrow('budget_invalid');
    await g.setDailyBudget('a', 0.3);
    expect(p.calls).toEqual(['snapshot', 'budget:a:0.3']);
  });

  it('a campaign paused for policy_disapproval or cac_over_max can never be resumed by the agent', async () => {
    const p = new FakePlatform();
    const g = new GuardedAds(
      p,
      cfg(),
      caps,
      { approvedAdCopy: true },
      { c1: 'policy_disapproval', c2: 'cac_over_max', c3: 'cpc_over' },
    );
    await expect(g.resume('c1')).rejects.toThrow('resume_forbidden_reason');
    await expect(g.resume('c2')).rejects.toThrow('resume_forbidden_reason');
    await g.resume('c3');
    expect(p.calls).toEqual(['resume:c3']);
  });

  it('the interface has no way to create campaigns, ads, keywords or audiences', () => {
    const methods = Object.getOwnPropertyNames(GuardedAds.prototype).filter((m) => m !== 'constructor');
    expect(methods.sort()).toEqual(['need', 'pause', 'resume', 'setDailyBudget', 'snapshot'].sort());
    expect(adsMode(cfg(), { adapterAvailable: true, approvedAdCopy: true })).toBe('active');
  });
});
