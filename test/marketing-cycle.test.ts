import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdConfig } from '../src/marketing/ads/guard.js';
import {
  advanceCycle,
  adCopyApproved,
  cycleDay,
  cycleStatePath,
  initialState,
  laPazWeekKey,
  loadCycleState,
  saveCycleState,
  type CycleDeps,
} from '../src/marketing/cycle.js';
import { DraftStore } from '../src/marketing/drafts.js';
import {
  decideCycle,
  emptyCounts,
  parseAcquisition,
  groupBy,
  totalsOf,
  type AcquisitionReport,
} from '../src/marketing/evaluation.js';
import { sampleAcquisition } from '../src/sim/platform.js';
import { TEST_AD_POLICY } from './support/ad-policy.js';

const D0 = new Date('2026-12-07T12:00:00Z'); // Monday 08:00 La Paz
const day = (n: number) => new Date(D0.getTime() + n * 86_400_000);

const adCfg = (o: Partial<AdConfig> = {}): AdConfig => ({
  capEnvUsd: 0,
  tranche: 0,
  cacMaxUsd: 15,
  hasCredentials: false,
  policy: TEST_AD_POLICY,
  ...o,
});

function report(c: Partial<ReturnType<typeof emptyCounts>>): AcquisitionReport {
  return {
    days: 28,
    rows: [
      {
        source: 'linkedin',
        medium: 'organic',
        campaign: 'gmail_a_dominio',
        content: null,
        ...emptyCounts(),
        ...c,
      },
    ],
    unattributed: emptyCounts(),
    paidPageViewsLast24h: 0,
  };
}

describe('acquisition parsing and decisions', () => {
  it('parses the tool contract and rejects anything else', () => {
    const r = parseAcquisition(sampleAcquisition(7))!;
    expect(r.rows).toHaveLength(3);
    expect(r.paidPageViewsLast24h).toBe(14);
    expect(totalsOf(r).page_view).toBe(80 + 40 + 60 + 30);
    expect(parseAcquisition({ nope: true })).toBeNull();
    // Rows with free-form UTM values (not [a-z0-9_]) are ignored, never trusted.
    expect(
      parseAcquisition({
        rows: [{ utm_source: 'Bad Value', utm_medium: 'cpc', utm_campaign: 'x', page_view: 5 }],
      })!.rows,
    ).toEqual([]);
    expect(groupBy(r.rows, (x) => x.source).map((g) => g.key)).toEqual(['linkedin', 'google']);
  });

  it('decision rules at the end of the cycle, from the configured thresholds (first match wins)', () => {
    const t = (o: Partial<ReturnType<typeof emptyCounts>>) =>
      decideCycle({ ...emptyCounts(), ...o }, TEST_AD_POLICY.cycleDecision).decision;
    expect(t({ quote_created: 12, charge_qr_issued: 4, payment_confirmed: 3 })).toBe('continue_within_cap');
    expect(t({ quote_created: 0 })).toBe('stop_and_revalidate');
    expect(t({ quote_created: 5, quote_started: 13, charge_qr_issued: 1, payment_confirmed: 0 })).toBe(
      'fix_friction_or_trust',
    );
    expect(t({ quote_created: 4, quote_started: 5, charge_qr_issued: 1 })).toBe('continue_fix_weak_point');
    expect(t({ quote_created: 3 })).toBe('change_message_or_subsegment');
    expect(t({ quote_created: 7 })).toBe('continue_observing');
  });
});

describe('cycle state machine', () => {
  let dir: string;
  let drafts: DraftStore;
  let acq: AcquisitionReport | null;
  let priceCalls: number;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-cycle-'));
    drafts = new DraftStore(dir);
    acq = report({ quote_created: 12, charge_qr_issued: 4, payment_confirmed: 3 });
    priceCalls = 0;
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  const deps = (now: Date, over: Partial<CycleDeps> = {}): CycleDeps => ({
    now,
    dataDir: dir,
    drafts,
    adConfig: adCfg(),
    adapterAvailable: false,
    loadPrices: async () => {
      priceCalls++;
      return {};
    },
    loadAcquisition: async () => acq,
    ...over,
  });

  it('first tick walks niche → strategy → material → ads → execute and writes drafts only', async () => {
    const s = initialState(D0);
    const log = await advanceCycle(s, deps(D0));
    expect(s.phase).toBe('execute');
    expect(s.history.map((h) => h.to)).toEqual(['niche', 'strategy', 'material', 'ads', 'execute']);
    expect(log.join('\n')).toContain('Pauta: sin gasto');
    const all = await drafts.list();
    expect(all.length).toBeGreaterThan(14);
    expect(all.every((d) => d.status === 'draft')).toBe(true); // nothing is approved by code
    expect(all.map((d) => d.kind)).toEqual(
      expect.arrayContaining([
        'strategy',
        'ad_campaign',
        'ad_rsa',
        'linkedin_post',
        'interview_script',
        'utm_table',
        'weekly_pack',
      ]),
    );
    expect(s.adsStatus).toMatchObject({ active: false });
    expect(s.adsStatus!.reasons).toEqual(
      expect.arrayContaining(['cap_zero', 'no_credentials', 'copy_not_approved']),
    );
    expect(priceCalls).toBe(0); // no template needs a price, so the price tool is never called
  });

  it('is idempotent within the same day and persists state in the data dir', async () => {
    const s = initialState(D0);
    await advanceCycle(s, deps(D0));
    await saveCycleState(dir, s);
    const count = (await drafts.list()).length;
    const again = await loadCycleState(dir, D0);
    const log = await advanceCycle(again, deps(D0));
    expect((await drafts.list()).length).toBe(count);
    expect(log).toEqual([]);
    expect(JSON.parse(await readFile(cycleStatePath(dir), 'utf8')).phase).toBe('execute');
  });

  it('one weekly pack per La Paz week, on the first tick of the week', async () => {
    const s = initialState(D0);
    await advanceCycle(s, deps(D0));
    await advanceCycle(s, deps(day(1)));
    expect((await drafts.list({ kind: 'weekly_pack' })).map((d) => d.id)).toEqual([
      'weekly-pack-c1-2026-12-07',
    ]);
    await advanceCycle(s, deps(day(7)));
    expect((await drafts.list({ kind: 'weekly_pack' })).map((d) => d.id)).toEqual([
      'weekly-pack-c1-2026-12-07',
      'weekly-pack-c1-2026-12-14',
    ]);
    expect(laPazWeekKey(new Date('2026-12-07T03:00:00Z'))).toBe('2026-11-30'); // still Sunday night in La Paz
    expect(laPazWeekKey(new Date('2026-12-07T04:00:00Z'))).toBe('2026-12-07');
  });

  it('day 14 mid review, day 28 final evaluation, then restart with the loop going again', async () => {
    const s = initialState(D0);
    await advanceCycle(s, deps(D0));
    expect(cycleDay(s, day(13))).toBe(13);
    await advanceCycle(s, deps(day(13)));
    expect(s.midReview).toBeNull();
    await advanceCycle(s, deps(day(14)));
    expect(s.midReview).toMatchObject({ kind: 'mid', decision: 'continue_within_cap' });
    await advanceCycle(s, deps(day(27)));
    expect(s.cycle).toBe(1);
    const log = await advanceCycle(s, deps(day(28)));
    expect(log.join('\n')).toContain('Evaluación final del ciclo 1: continue_within_cap');
    expect(s.cycle).toBe(2);
    expect(s.phase).toBe('execute'); // 'continue' decision: no gate, new cycle walks through the phases
    expect(s.previous?.decision).toBe('continue_within_cap');
    expect(s.evaluations.map((e) => e.kind)).toEqual(['mid', 'final']);
    expect((await drafts.list({ cycle: 2, kind: 'strategy' }))[0]!.body).toContain('continue_within_cap');
    expect((await drafts.list({ cycle: 2, kind: 'linkedin_post' })).length).toBeGreaterThan(0);
    expect(s.startedAt).toBe(day(28).toISOString());
  });

  it('a bad cycle stops at the niche phase until the owner approves the proposal', async () => {
    acq = report({ quote_created: 0 });
    const s = initialState(D0);
    await advanceCycle(s, deps(D0));
    await advanceCycle(s, deps(day(28)));
    expect(s.cycle).toBe(2);
    expect(s.phase).toBe('niche');
    expect(s.blockers.join(' ')).toContain('niche-proposal-c2');
    expect(s.previous?.decision).toBe('stop_and_revalidate');
    await advanceCycle(s, deps(day(29)));
    expect(s.phase).toBe('niche'); // still waiting; nothing was generated for cycle 2
    expect((await drafts.list({ cycle: 2, kind: 'linkedin_post' })).length).toBe(0);
    await drafts.approve('niche-proposal-c2', 'owner');
    await advanceCycle(s, deps(day(30)));
    expect(s.phase).toBe('execute');
    expect(s.cycle).toBe(2);
  });

  it('no attribution at day 28: retries, then closes the cycle as no_data (never invents a result)', async () => {
    acq = null;
    const s = initialState(D0);
    await advanceCycle(s, deps(D0));
    for (const n of [28, 29, 30]) {
      const log = await advanceCycle(s, deps(day(n)));
      expect(s.phase).toBe('evaluate');
      expect(log.join(' ')).toContain('aplazada');
    }
    await advanceCycle(s, deps(day(31)));
    expect(s.evaluations.at(-1)).toMatchObject({ kind: 'final', decision: 'no_data', totals: null });
    expect(s.cycle).toBe(2);
  });

  it('ads become active only when every condition holds, and approving copy is a human act', async () => {
    const full = adCfg({ capEnvUsd: 100, tranche: 1, hasCredentials: true });
    const s = initialState(D0);
    await advanceCycle(s, deps(D0, { adConfig: full, adapterAvailable: true }));
    expect(s.adsStatus).toMatchObject({ active: false, reasons: ['copy_not_approved'] });
    expect(await adCopyApproved(drafts, 1)).toBe(false);
    for (const d of await drafts.list({ cycle: 1 }))
      if (d.kind === 'ad_campaign' || d.kind === 'ad_rsa') await drafts.approve(d.id, 'owner');
    expect(await adCopyApproved(drafts, 1)).toBe(true);
    await advanceCycle(s, deps(day(1), { adConfig: full, adapterAvailable: true }));
    expect(s.adsStatus).toMatchObject({ active: true, reasons: [] });
    expect(s.history.at(-1)!.note).toContain('Pauta habilitada');
  });
});
