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

const cfg = (o: Partial<AdConfig> = {}): AdConfig => ({
  capEnvUsd: 50,
  tranche: 1,
  cacMaxUsd: 21,
  hasCredentials: true,
  ...o,
});

const camp = (o: Partial<CampaignMetrics> = {}): CampaignMetrics => ({
  id: 'c1',
  name: 'ot_search_bo_c1',
  status: 'ENABLED',
  adStatus: 'APPROVED',
  spendUsd: 0,
  clicks: 0,
  dailyBudgetUsd: 0.59,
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

  it('tranche 1 is USD 30 until the gates open tranche 2 (USD 50); the env can never exceed 50', () => {
    expect(computeCaps(cfg(), false)).toEqual({
      monthlyUsd: 30,
      dailyUsd: 0.99,
      platformDailyBudgetUsd: 0.59,
      tranche: 1,
    });
    expect(computeCaps(cfg(), true)).toEqual({
      monthlyUsd: 50,
      dailyUsd: 1.64,
      platformDailyBudgetUsd: 0.99,
      tranche: 2,
    });
    expect(computeCaps(cfg({ capEnvUsd: 500 }), true).monthlyUsd).toBe(50);
    expect(computeCaps(cfg({ capEnvUsd: 20 }), true).monthlyUsd).toBe(20);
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
  const caps = computeCaps(cfg(), false); // USD 30/month, 0.99/day
  it('counts the 10 % card/FX buffer against the cap and raises 50/80/100 alarms', () => {
    const at = (spend: number) => evaluateGlobal(snap({ spendMonthUsd: spend }), caps);
    expect(at(13.7).thresholdsCrossed).toEqual([50]);
    expect(at(21.9).thresholdsCrossed).toEqual([50, 80]);
    expect(at(27.3).thresholdsCrossed).toEqual([50, 80, 100]);
    expect(at(27.3).pauseAll).toContain('month_cap_reached');
    expect(at(5).pauseAll).toEqual([]);
    expect(newAlertThresholds([50, 80], [50])).toEqual([80]);
  });
  it('pauses everything on daily overspend, anomalies, ledger drift, billing, warnings and low reserve', () => {
    expect(evaluateGlobal(snap({ spendTodayUsd: 1.2 }), caps).pauseAll).toContain('daily_hard_stop'); // 1.32 >= 0.99*1.25
    expect(evaluateGlobal(snap({ spendTodayUsd: 1.0 }), caps).pauseAll).toEqual([]); // 1.1 < 1.2375
    expect(evaluateGlobal(snap({ spendLastHourUsd: 0.2 }), caps).pauseAll).toContain('spend_anomaly'); // 0.22 > 3*0.99/24
    expect(evaluateGlobal(snap({ spendMonthUsd: 10, ledgerMonthUsd: 4 }), caps).pauseAll).toContain(
      'ledger_mismatch',
    );
    expect(evaluateGlobal(snap({ spendMonthUsd: 10, ledgerMonthUsd: 6 }), caps).pauseAll).not.toContain(
      'ledger_mismatch',
    );
    expect(evaluateGlobal(snap({ billingOk: false }), caps).pauseAll).toContain('payment_failed');
    expect(evaluateGlobal(snap({ accountWarning: true }), caps).pauseAll).toContain('account_warning');
    expect(evaluateGlobal(snap({ reserveLicences: 1 }), caps).pauseAll).toContain('reserve_low');
    expect(evaluateGlobal(snap({ reserveLicences: 2 }), caps).pauseAll).not.toContain('reserve_low');
    expect(evaluateGlobal(snap(), computeCaps(cfg({ capEnvUsd: 0 }), false)).pauseAll).toContain('no_cap');
  });
});

describe('campaign auto-pause rules (ad-policy v2)', () => {
  const o = { cacMaxUsd: 21, pageViewsLast24h: 5 };
  const r = (c: Partial<CampaignMetrics>, pv: number | null = 5) =>
    evaluateCampaign(camp(c), { ...o, pageViewsLast24h: pv });
  it('keyword_no_chat, no_chats_after_spend, no quote after USD 25', () => {
    expect(r({ keywords: [{ text: 'a', spendUsd: 8, clicks: 10, chatOpened: 0 }] })).toContain(
      'keyword_no_chat',
    );
    expect(r({ keywords: [{ text: 'a', spendUsd: 7.9, clicks: 10, chatOpened: 0 }] })).not.toContain(
      'keyword_no_chat',
    );
    expect(r({ keywords: [{ text: 'a', spendUsd: 9, clicks: 12, chatOpened: null }] })).not.toContain(
      'keyword_no_chat',
    );
    expect(r({ spendUsd: 15, chatOpened: 0 })).toContain('no_chats_after_spend');
    expect(r({ spendUsd: 14, chatOpened: 0 })).not.toContain('no_chats_after_spend');
    expect(r({ spendUsd: 25, quoteStarted: 0, chatOpened: 4 })).toContain('campaign_no_quote_started');
  });
  it('cpc, cost per chat, cpl and cac thresholds', () => {
    expect(r({ clicks: 30, spendUsd: 46, chatOpened: 5 })).toContain('cpc_over'); // 1.53
    expect(r({ clicks: 30, spendUsd: 44, chatOpened: 5 })).not.toContain('cpc_over');
    expect(r({ clicks: 100, spendUsd: 31, chatOpened: 2 })).toContain('cost_per_chat_over'); // 15.5
  });
  it('cpl and cac exact boundaries', () => {
    expect(r({ spendUsd: 101, quoteStarted: 5, chatOpened: 20, clicks: 80 })).toContain('cpl_over'); // 20.2
    expect(r({ spendUsd: 99, quoteStarted: 5, chatOpened: 20, clicks: 80 })).not.toContain('cpl_over');
    expect(
      r({ spendUsd: 50, paidOrders: 2, paidLicences: 2, chatOpened: 9, quoteStarted: 9, clicks: 50 }),
    ).toContain('cac_over_max'); // 25 > 21
    expect(
      r({ spendUsd: 40, paidOrders: 2, paidLicences: 2, chatOpened: 9, quoteStarted: 9, clicks: 50 }),
    ).not.toContain('cac_over_max');
    expect(
      r({ spendUsd: 50, paidOrders: 1, paidLicences: 2, chatOpened: 9, quoteStarted: 9, clicks: 50 }),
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
    clicks: 80,
    spendUsd: 20,
    chatOpened: 8,
    quoteStarted: 6,
    dailyBudgetUsd: 0.5,
  });
  const bad = camp({
    id: 'b',
    name: 'b',
    clicks: 80,
    spendUsd: 40,
    chatOpened: 3,
    quoteStarted: 5,
    dailyBudgetUsd: 0.5,
  });
  it('moves at most 20 % of the worst weekly budget, never raises the total', () => {
    const p = planReallocation([good, bad], new Set())!;
    expect(p).toMatchObject({ fromId: 'b', toId: 'a', metric: 'cost_per_quote_started' });
    expect(p.shiftDailyUsd).toBeLessThanOrEqual(0.5 * 0.2 + 0.005);
    expect(p.ratio).toBeGreaterThanOrEqual(1.5);
  });
  it('needs minimum data, a 1.5x gap and one change per campaign per week', () => {
    expect(planReallocation([good, { ...bad, clicks: 10 }], new Set())).toBeNull();
    expect(planReallocation([good, { ...bad, spendUsd: 20, quoteStarted: 5 }], new Set())).toBeNull();
    expect(planReallocation([good, bad], new Set(['a']))).toBeNull();
    expect(planReallocation([good], new Set())).toBeNull();
    expect(planReallocation([good, { ...bad, status: 'PAUSED' }], new Set())).toBeNull();
  });
  it('gates to tranche 2: 60 clicks, CPC <= 1.50, click→chat >= 3 %, no rejections, UTM working', () => {
    const ok = [camp({ clicks: 70, spendUsd: 60, chatOpened: 3 })];
    expect(gatesPassed(ok, { utmWorks: true })).toEqual({ passed: true, failing: [] });
    expect(gatesPassed([camp({ clicks: 50, spendUsd: 10, chatOpened: 3 })], { utmWorks: true }).passed).toBe(
      false,
    );
    expect(
      gatesPassed([camp({ clicks: 70, spendUsd: 120, chatOpened: 3 })], { utmWorks: true }).failing,
    ).toContain('CPC real > USD 1,50');
    expect(
      gatesPassed([camp({ clicks: 100, spendUsd: 50, chatOpened: 2 })], { utmWorks: true }).failing,
    ).toContain('clic → chat < 3 %');
    expect(
      gatesPassed([camp({ clicks: 70, spendUsd: 60, chatOpened: 3, adStatus: 'DISAPPROVED' })], {
        utmWorks: true,
      }).passed,
    ).toBe(false);
    expect(gatesPassed(ok, { utmWorks: false }).failing).toContain('UTM sin funcionar');
    expect(
      gatesPassed([camp({ clicks: 70, spendUsd: 60, chatOpened: null })], { utmWorks: true }).passed,
    ).toBe(false);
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
    await expect(g.setDailyBudget('a', 0.6)).rejects.toThrow('budget_over_daily_cap');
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
