import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdsPlatform } from '../src/marketing/ads/gateway.js';
import type { AccountSnapshot, AdConfig, CampaignMetrics } from '../src/marketing/ads/guard.js';
import { emptyCounts, type AcquisitionReport } from '../src/marketing/evaluation.js';
import { loadAdsState, runGuardian, type GuardianDeps } from '../src/marketing/guardian.js';
import { TEST_AD_POLICY } from './support/ad-policy.js';

const NOW = new Date('2026-12-07T12:00:00Z'); // Monday
// Fictitious policy: permanent cap 100, tranche 1 = 40 (see test/support/ad-policy.ts).
const cfg = (o: Partial<AdConfig> = {}): AdConfig => ({
  capEnvUsd: 100,
  tranche: 1,
  cacMaxUsd: 15,
  hasCredentials: true,
  policy: TEST_AD_POLICY,
  ...o,
});
const camp = (o: Partial<CampaignMetrics> = {}): CampaignMetrics => ({
  id: 'c1',
  name: 'ot_search_bo_c1',
  status: 'ENABLED',
  adStatus: 'APPROVED',
  spendUsd: 5,
  clicks: 20,
  dailyBudgetUsd: 0.5,
  daysLive: 6,
  chatOpened: 0,
  quoteStarted: 0,
  paidOrders: 0,
  paidLicences: 0,
  ...o,
});
const snap = (o: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  billingOk: true,
  accountWarning: false,
  spendTodayUsd: 0.3,
  spendMonthUsd: 5,
  spendLastHourUsd: 0,
  ledgerMonthUsd: null,
  pageViewsLast24h: 10,
  reserveLicences: 7,
  campaigns: [camp()],
  ...o,
});
const rep = (c: Partial<ReturnType<typeof emptyCounts>>, pv: number | null = 12): AcquisitionReport => ({
  days: 31,
  rows: [
    { source: 'google', medium: 'cpc', campaign: 'grupo1_correo', content: 'rsa_a', ...emptyCounts(), ...c },
  ],
  unattributed: emptyCounts(),
  paidPageViewsLast24h: pv,
});

class Fake implements AdsPlatform {
  calls: string[] = [];
  constructor(public s: AccountSnapshot) {}
  async snapshot() {
    this.calls.push('snapshot');
    return this.s;
  }
  async pauseCampaign(id: string, r: string) {
    this.calls.push(`pause:${id}:${r}`);
    this.s = {
      ...this.s,
      campaigns: this.s.campaigns.map((c) => (c.id === id ? { ...c, status: 'PAUSED' } : c)),
    };
  }
  async resumeCampaign(id: string) {
    this.calls.push(`resume:${id}`);
  }
  async setDailyBudgetUsd(id: string, usd: number) {
    this.calls.push(`budget:${id}:${usd}`);
  }
}

describe('ad guardian', () => {
  let dir: string;
  let escalated: string[];
  let acqCalls: number;
  let acq: AcquisitionReport | null;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-guardian-'));
    escalated = [];
    acqCalls = 0;
    acq = rep({ page_view: 50, cta_chat_opened: 3, quote_started: 1 });
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  const deps = (p: AdsPlatform | null, over: Partial<GuardianDeps> = {}): GuardianDeps => ({
    now: NOW,
    month: '2026-12',
    dataDir: dir,
    adConfig: cfg(),
    platform: p,
    approvedAdCopy: true,
    loadAcquisition: async () => {
      acqCalls++;
      return acq;
    },
    escalate: async (code) => {
      escalated.push(code);
      return true;
    },
    ...over,
  });

  it('today: no credentials, cap 0 → no ads call, no platform call, says what is missing', async () => {
    const p = new Fake(snap());
    const out = await runGuardian(
      deps(p, { adConfig: cfg({ capEnvUsd: 0, tranche: 0, hasCredentials: false }), approvedAdCopy: false }),
    );
    expect(p.calls).toEqual([]);
    expect(acqCalls).toBe(0);
    expect(escalated).toEqual([]);
    expect(out).toContain('sin ninguna llamada a Google Ads');
    expect(out).toContain('OT_AD_SPEND_CAP_USD es 0');
  });

  it('credentials but no adapter → still zero calls', async () => {
    const out = await runGuardian(deps(null));
    expect(out).toContain('no hay adaptador de Google Ads instalado');
    expect(acqCalls).toBe(0);
  });

  it('cap lowered to 0 while campaigns run: reads and PAUSES only, and tells a human', async () => {
    const p = new Fake(snap());
    const out = await runGuardian(deps(p, { adConfig: cfg({ capEnvUsd: 0 }) }));
    expect(p.calls).toEqual(['snapshot', expect.stringMatching(/^pause:c1:not_authorized:cap_zero/)]);
    expect(out).toContain('Modo solo pausa');
    expect(escalated).toEqual(['pause_not_authorized']);
    expect((await loadAdsState(dir, '2026-12')).pausedCampaigns.c1).toMatch(/not_authorized/);
    expect(acqCalls).toBe(0);
  });

  it('active and healthy: reads, makes no change, writes state', async () => {
    const p = new Fake(snap());
    const out = await runGuardian(deps(p));
    expect(p.calls).toEqual(['snapshot']);
    expect(out).toContain('tramo 1');
    const st = await loadAdsState(dir, '2026-12');
    expect(st.lastSnapshot).toMatchObject({ mode: 'active', capUsd: 40, enabledCampaigns: 1 });
  });

  it('alarms at 50 % (digest only), 80 % and 100 % (human), each once per month', async () => {
    const p = new Fake(snap({ spendMonthUsd: 19 })); // 20.52 with the FX buffer = 51 % of 40
    expect(await runGuardian(deps(p))).toContain('🟢 Pauta al 50 %');
    expect(escalated).toEqual([]);
    p.s = snap({ spendMonthUsd: 30 });
    await runGuardian(deps(p));
    expect(escalated).toEqual(['cap_80']);
    await runGuardian(deps(p));
    expect(escalated).toEqual(['cap_80']);
    p.s = snap({ spendMonthUsd: 37.1 });
    const out = await runGuardian(deps(p));
    expect(out).toContain('pausada: month_cap_reached');
    expect(p.calls.some((c) => c.startsWith('pause:c1:month_cap_reached'))).toBe(true);
    expect(escalated).toEqual(expect.arrayContaining(['cap_80', 'cap_100', 'pause_all_month_cap_reached']));
    // next month the counters restart
    const next = await loadAdsState(dir, '2027-01');
    expect(next.alertedPcts).toEqual([]);
    expect(next.pausedCampaigns.c1).toBe('month_cap_reached'); // but the pause stays recorded
  });

  it('pauses a campaign by rule and never resumes it', async () => {
    acq = rep({ page_view: 50, cta_chat_opened: 0 });
    const p = new Fake(snap({ campaigns: [camp({ spendUsd: 16, clicks: 40 })] }));
    const out = await runGuardian(deps(p));
    expect(out).toContain('no_chats_after_spend');
    expect(p.calls).toContain('pause:c1:no_chats_after_spend');
    expect(p.calls.some((c) => c.startsWith('resume'))).toBe(false);
  });

  it('stale attribution: pauses after the configured hours without data', async () => {
    acq = null;
    const p = new Fake(snap());
    await runGuardian(deps(p));
    expect(p.calls).toEqual(['snapshot']);
    const later = new Date(NOW.getTime() + (TEST_AD_POLICY.stalePageViewHours + 1) * 3_600_000);
    const out = await runGuardian(deps(p, { now: later }));
    expect(out).toContain('stale_attribution');
    expect(p.calls).toContain('pause:c1:stale_attribution');
  });

  it('tranche 2 opens by itself when the gates pass, inside the approved cap', async () => {
    acq = rep({ page_view: 400, cta_chat_opened: 8, quote_started: 3 });
    const p = new Fake(
      snap({ spendMonthUsd: 6, campaigns: [camp({ spendUsd: 60, clicks: 120, adStatus: 'APPROVED' })] }),
    );
    // 60 for 120 clicks = 0.5 CPC; 8/120 = 6.7 % click→chat; page views > 0.
    const out = await runGuardian(deps(p));
    expect(out).toContain('el tramo 2 abre hasta USD 100,00');
    expect((await loadAdsState(dir, '2026-12')).tranche2OpenAt).toBe(NOW.toISOString());
    expect(p.calls).toContain('budget:c1:1.64');
  });
});
