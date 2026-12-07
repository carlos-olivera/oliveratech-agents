import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { isDue, JOBS, lastScheduledAt } from '../src/jobs/definitions.js';
import { dueJobs, runJobs } from '../src/jobs/runner.js';
import { ACQUISITION_TOOL, loadAcquisition, loadPrices } from '../src/jobs/marketing.js';
import { DraftStore } from '../src/marketing/drafts.js';
import { marketingRuntimeFrom } from '../src/marketing/runtime.js';
import { createHarness, simEnv, type Harness } from './support/harness.js';
import { ROLE_TOOLS } from '../src/config/roles.js';
import { emptyCounts } from '../src/marketing/evaluation.js';
import { DEFAULT_AD_POLICY } from '../src/marketing/policy.js';

const MON_0900 = new Date('2026-12-07T13:00:00Z'); // Monday 09:00 America/La_Paz
const get = (name: string) => JOBS.find((j) => j.name === name)!;

describe('schedule of the marketing jobs', () => {
  it('registers the three jobs with the right roles and no model prompt (no extra budget)', () => {
    expect(get('marketing-cycle')).toMatchObject({ role: 'marketing', every: 'daily', at: { hour: 8 } });
    expect(get('marketing-ad-guardian')).toMatchObject({ role: 'ceo', every: 'hourly' });
    expect(get('marketing-weekly-evaluation')).toMatchObject({
      role: 'ceo',
      every: 'weekly',
      at: { weekday: 1, hour: 9 },
    });
    for (const n of ['marketing-cycle', 'marketing-ad-guardian', 'marketing-weekly-evaluation']) {
      expect(typeof get(n).run).toBe('function');
      expect(get(n).prompt).toBeUndefined();
    }
  });

  it('daily at 08:00 La Paz: due once per day, from 08:00', () => {
    const j = get('marketing-cycle');
    const at = (iso: string) => new Date(iso);
    expect(isDue(j, null, at('2026-12-07T12:00:00Z'))).toBe(true);
    expect(isDue(j, '2026-12-07T12:00:00Z', at('2026-12-07T20:00:00Z'))).toBe(false); // same day
    expect(isDue(j, '2026-12-07T12:30:00Z', at('2026-12-08T11:59:00Z'))).toBe(false); // 07:59 next day
    expect(isDue(j, '2026-12-07T12:30:00Z', at('2026-12-08T12:00:00Z'))).toBe(true);
  });

  it('weekly on Monday 09:00 La Paz, not drifting', () => {
    const j = get('marketing-weekly-evaluation');
    expect(lastScheduledAt(new Date('2026-12-09T15:00:00Z'), j.at!, true).toISOString()).toBe(
      '2026-12-07T13:00:00.000Z',
    );
    expect(lastScheduledAt(new Date('2026-12-07T12:59:00Z'), j.at!, true).toISOString()).toBe(
      '2026-11-30T13:00:00.000Z',
    );
    expect(isDue(j, '2026-12-07T13:05:00Z', new Date('2026-12-13T23:00:00Z'))).toBe(false);
    expect(isDue(j, '2026-12-07T13:05:00Z', new Date('2026-12-14T12:59:00Z'))).toBe(false);
    expect(isDue(j, '2026-12-07T13:05:00Z', new Date('2026-12-14T13:00:00Z'))).toBe(true);
  });

  it('hourly guardian is due after ~1 h', () => {
    const j = get('marketing-ad-guardian');
    expect(isDue(j, '2026-12-07T12:00:00Z', new Date('2026-12-07T12:30:00Z'))).toBe(false);
    expect(isDue(j, '2026-12-07T12:00:00Z', new Date('2026-12-07T13:00:00Z'))).toBe(true);
  });

  it('existing daily and weekly jobs keep their old rule', () => {
    const j = get('ceo-daily-digest');
    expect(isDue(j, '2026-12-07T12:00:00Z', new Date('2026-12-08T10:00:00Z'))).toBe(false);
    expect(isDue(j, '2026-12-07T12:00:00Z', new Date('2026-12-08T11:00:00Z'))).toBe(true);
  });
});

describe('marketing jobs through the orchestrator (simulated platform, no model)', () => {
  let h: Harness;
  let dir: string;
  afterEach(async () => {
    await h?.orchestrator.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('cycle job: drafts and state land in the data dir, nothing is sent, no platform write happens', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-mkjobs-'));
    h = await createHarness({ roles: ['marketing', 'ceo'], scripts: {} });
    const reports = await runJobs(h.orchestrator, [get('marketing-cycle')], {
      dataDir: dir,
      now: () => MON_0900,
      marketing: marketingRuntimeFrom(),
    });
    expect(reports).toEqual([{ job: 'marketing-cycle', status: 'completed' }]);
    const digest = await readFile(join(dir, 'digests', 'marketing-cycle-2026-12-07.md'), 'utf8');
    expect(digest).toContain('Ciclo de captación 1');
    expect(digest).toContain('Pauta: sin gasto');
    expect((await new DraftStore(dir).list()).length).toBeGreaterThan(14);
    expect(JSON.parse(await readFile(join(dir, 'marketing', 'cycle-state.json'), 'utf8')).phase).toBe(
      'execute',
    );
    expect(h.sim.outbox).toHaveLength(0);
    expect(h.sim.boardTasks).toHaveLength(0);
    expect(h.sim.calls).toEqual([]); // day 1: no metrics needed, no template needs a price
    expect(h.models.marketing.calls).toBe(0);
    // second run the same day changes nothing
    const n = (await new DraftStore(dir).list()).length;
    await runJobs(h.orchestrator, [get('marketing-cycle')], { dataDir: dir, now: () => MON_0900 });
    expect((await new DraftStore(dir).list()).length).toBe(n);
  });

  it('guardian job with the default (cap 0, no credentials) never touches the platform', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-mkjobs-'));
    h = await createHarness({ roles: ['ceo'], scripts: {} });
    await runJobs(h.orchestrator, [get('marketing-ad-guardian')], { dataDir: dir, now: () => MON_0900 });
    const digest = await readFile(join(dir, 'digests', 'marketing-ad-guardian-2026-12-07.md'), 'utf8');
    expect(digest).toContain('sin ninguna llamada a Google Ads');
    expect(h.sim.calls).toEqual([]);
    expect(h.models.ceo.calls).toBe(0);
  });

  it('weekly evaluation: funnel by source and campaign attributed by UTM, cycle totals, ads and pending items', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-mkjobs-'));
    h = await createHarness({ roles: ['marketing', 'ceo'], scripts: {} });
    await runJobs(h.orchestrator, [get('marketing-cycle'), get('marketing-weekly-evaluation')], {
      dataDir: dir,
      now: () => MON_0900,
    });
    const md = await readFile(join(dir, 'digests', 'marketing-weekly-evaluation-2026-12-07.md'), 'utf8');
    expect(md).toContain('Captación · semana al 2026-12-07');
    expect(md).toContain('| google / cpc |');
    expect(md).toContain('| linkedin / organic |');
    expect(md).toContain('| grupo1_correo |');
    expect(md).toContain('visita→chat');
    expect(md).toContain('Pauta (solo Google)');
    expect(md).toContain('OT_AD_SPEND_CAP_USD es 0');
    expect(md).toContain('Borradores por revisar:');
    expect(md).toContain('Lectura orientativa');
    expect(
      h.sim.calls
        .filter((c) => c.tool === ACQUISITION_TOOL)
        .every((c) => c.role === 'ceo' || c.role === 'marketing'),
    ).toBe(true);
    expect(md).not.toMatch(/kaia|eleven\s?labs/i);
  });

  it('weekly evaluation says so when the platform does not serve get_acquisition_funnel (older platform)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-mkjobs-'));
    h = await createHarness({ roles: ['ceo'], scripts: {}, sim: { omitTools: [ACQUISITION_TOOL] } });
    await runJobs(h.orchestrator, [get('marketing-weekly-evaluation')], {
      dataDir: dir,
      now: () => MON_0900,
    });
    const md = await readFile(join(dir, 'digests', 'marketing-weekly-evaluation-2026-12-07.md'), 'utf8');
    expect(md).toContain('Atribución por UTM');
    expect(md).toContain('No disponible');
    expect(md).toContain('Embudo total de la plataforma');
  });

  it('the new tool is read-only and only for marketing and ceo; helpers fail towards "no data"', async () => {
    h = await createHarness({ roles: ['marketing', 'ceo'], scripts: {} });
    expect(ROLE_TOOLS.marketing).toContain(ACQUISITION_TOOL);
    expect(ROLE_TOOLS.ceo).toContain(ACQUISITION_TOOL);
    expect(ROLE_TOOLS.sales).not.toContain(ACQUISITION_TOOL);
    expect(ROLE_TOOLS.attention).not.toContain(ACQUISITION_TOOL);
    const ctx = { now: MON_0900, state: {}, has: () => false, call: async () => ({}) };
    expect(await loadAcquisition(ctx, 7)).toBeNull();
    expect(await loadPrices(ctx)).toEqual({});
    const bad = { ...ctx, has: () => true, call: async () => ({ rows: 'nope' }) };
    expect(await loadAcquisition(bad, 7)).toBeNull();
    const prices = {
      ...ctx,
      has: () => true,
      call: async () => ({
        items: [
          { sku: 'ws-starter', display: 'Bs 1.188' },
          { sku: 3 },
          { sku: 'x', display: 'y'.repeat(100) },
        ],
      }),
    };
    expect(await loadPrices(prices)).toEqual({ 'ws-starter': 'Bs 1.188' });
    expect(emptyCounts().page_view).toBe(0);
  });

  it('due selection includes the new jobs on first start and respects the schedule afterwards', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-mkjobs-'));
    const due = (await dueJobs(dir, MON_0900)).map((j) => j.name);
    expect(due).toEqual(
      expect.arrayContaining(['marketing-cycle', 'marketing-ad-guardian', 'marketing-weekly-evaluation']),
    );
    expect((await readdir(dir)).length).toBe(0);
  });
});

describe('configuration of the ad guardrails', () => {
  it('defaults are safe: cap 0, no permanent cap, tranche 0, no credentials, no LinkedIn cadence', () => {
    const c = loadConfig(simEnv());
    expect(c).toMatchObject({
      adSpendCapUsd: 0,
      adTranche: 0,
      adCacMaxUsd: DEFAULT_AD_POLICY.defaultCacMaxUsd,
      googleAdsConfigured: false,
      linkedinPostsPerWeek: 0,
      ownerName: null,
      ownerBio: null,
    });
    expect(c.adPolicy).toEqual(DEFAULT_AD_POLICY);
    expect(c.adPolicy.permanentMonthlyCapUsd).toBe(0);
    expect(c.adPolicy.tranche1CapUsd).toBe(0);
  });

  it('reads the ad policy from the environment: caps, a validated JSON override, never echoing values', () => {
    const c = loadConfig(
      simEnv({
        OT_AD_PERMANENT_CAP_USD: '100',
        OT_AD_TRANCHE1_USD: '40',
        OT_AD_POLICY_JSON: JSON.stringify({
          fxBufferPct: 12,
          gates: { minClicks: 70 },
          autoPause: { cplOver: { usd: 9 } },
          defaultCacMaxUsd: 18,
          cycleDecision: { changeMessageBelow: 3 },
        }),
      }),
    );
    expect(c.adPolicy).toMatchObject({ permanentMonthlyCapUsd: 100, tranche1CapUsd: 40, fxBufferPct: 12 });
    // Nested objects are merged key by key.
    expect(c.adPolicy.gates).toEqual({ ...DEFAULT_AD_POLICY.gates, minClicks: 70 });
    expect(c.adPolicy.autoPause.cplOver).toEqual({ ...DEFAULT_AD_POLICY.autoPause.cplOver, usd: 9 });
    expect(c.adPolicy.cycleDecision.changeMessageBelow).toBe(3);
    // The CAC default follows the policy unless OT_AD_CAC_MAX_USD is set.
    expect(c.adCacMaxUsd).toBe(18);
    expect(c.adPolicy.cycleDecision.continue).toEqual(DEFAULT_AD_POLICY.cycleDecision.continue);
    // The marketing runtime carries the same policy.
    expect(marketingRuntimeFrom(c).adConfig.policy).toBe(c.adPolicy);

    expect(() => loadConfig(simEnv({ OT_AD_POLICY_JSON: '{not json' }))).toThrow(
      /OT_AD_POLICY_JSON: must be valid JSON/,
    );
    expect(() => loadConfig(simEnv({ OT_AD_POLICY_JSON: '{"permanentMonthlyCapUsd": 500}' }))).toThrow(
      /OT_AD_POLICY_JSON/,
    );
    expect(() => loadConfig(simEnv({ OT_AD_POLICY_JSON: '{"fxBufferPct": -1}' }))).toThrow(
      /OT_AD_POLICY_JSON/,
    );
    let msg = '';
    try {
      loadConfig(simEnv({ OT_AD_POLICY_JSON: '{"gates": {"secretish": 123456789}}' }));
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/OT_AD_POLICY_JSON/);
    expect(msg).not.toContain('123456789');
    expect(() => loadConfig(simEnv({ OT_AD_PERMANENT_CAP_USD: '20', OT_AD_TRANCHE1_USD: '40' }))).toThrow(
      /OT_AD_TRANCHE1_USD: must not exceed OT_AD_PERMANENT_CAP_USD/,
    );
  });

  it('reads the optional sender of signed drafts', () => {
    const c = loadConfig(
      simEnv({ OT_OWNER_NAME: ' Ana Pérez ', OT_OWNER_BIO: 'Trabajo con equipos de tecnología.' }),
    );
    expect(c).toMatchObject({ ownerName: 'Ana Pérez', ownerBio: 'Trabajo con equipos de tecnología.' });
    expect(marketingRuntimeFrom(c).owner).toEqual({
      name: 'Ana Pérez',
      bio: 'Trabajo con equipos de tecnología.',
    });
    expect(marketingRuntimeFrom().owner).toEqual({ name: null, bio: null });
    expect(() => loadConfig(simEnv({ OT_OWNER_NAME: 'x'.repeat(81) }))).toThrow(/OT_OWNER_NAME/);
  });

  it('validates the tranche, the CAC and the all-or-none Google Ads credentials without echoing values', () => {
    const ok = loadConfig(
      simEnv({
        OT_AD_SPEND_CAP_USD: '100',
        OT_AD_PERMANENT_CAP_USD: '100',
        OT_AD_TRANCHE1_USD: '40',
        OT_AD_TRANCHE: '1',
        OT_AD_CAC_MAX_USD: '12',
        OT_LINKEDIN_POSTS_PER_WEEK: '2',
      }),
    );
    expect(ok).toMatchObject({ adSpendCapUsd: 100, adTranche: 1, adCacMaxUsd: 12, linkedinPostsPerWeek: 2 });
    expect(() => loadConfig(simEnv({ OT_AD_TRANCHE: '2' }))).toThrow(/OT_AD_TRANCHE/);
    expect(() => loadConfig(simEnv({ OT_AD_TRANCHE: '1' }))).toThrow(
      /OT_AD_TRANCHE=1 needs OT_AD_SPEND_CAP_USD/,
    );
    // A released tranche also needs the permanent cap and tranche 1 to be configured.
    expect(() => loadConfig(simEnv({ OT_AD_TRANCHE: '1', OT_AD_SPEND_CAP_USD: '100' }))).toThrow(
      /OT_AD_TRANCHE=1 needs OT_AD_PERMANENT_CAP_USD > 0 and OT_AD_TRANCHE1_USD > 0/,
    );
    const secret = 'super-secret-developer-token';
    let msg = '';
    try {
      loadConfig(simEnv({ OT_GOOGLE_ADS_DEVELOPER_TOKEN: secret }));
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/OT_GOOGLE_ADS_\*: set all/);
    expect(msg).not.toContain(secret);
    const all = loadConfig(
      simEnv(
        Object.fromEntries(
          ['CUSTOMER_ID', 'DEVELOPER_TOKEN', 'CLIENT_ID', 'CLIENT_SECRET', 'REFRESH_TOKEN'].map((k) => [
            `OT_GOOGLE_ADS_${k}`,
            'x'.repeat(12),
          ]),
        ),
      ),
    );
    expect(all.googleAdsConfigured).toBe(true);
    expect(JSON.stringify(all)).not.toContain('xxxxxxxxxxxx');
  });
});
