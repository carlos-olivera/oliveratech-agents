import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatChannelUsage,
  isMondayInLaPaz,
  laPazParts,
  runChannelUsageAlarms,
  type CodeJobContext,
} from '../src/jobs/channel-usage.js';
import { JOBS } from '../src/jobs/definitions.js';
import { runJobs } from '../src/jobs/runner.js';
import { sampleChannelUsage } from '../src/sim/platform.js';
import { PlatformToolError } from '../src/worker/platform.js';
import { createHarness, type Harness } from './support/harness.js';

const SUNDAY = new Date('2026-12-06T15:00:00Z');
const MONDAY = new Date('2026-12-07T15:00:00Z');

const withAlarms = () => ({
  ...sampleChannelUsage(),
  alarms: [
    { code: 'whatsapp_free_tier_80', level: 'warn', message_es: 'WhatsApp: 80 % del tramo gratuito.' },
    { code: 'voice_cap_50', level: 'info', message_es: 'Voz: 50 % del tope mensual.' },
    { code: 'voice_cap_100', level: 'critical', message_es: 'Voz: tope mensual alcanzado.' },
  ],
});

function fakeCtx(o: {
  tools?: string[];
  data?: Record<string, unknown>;
  fail?: string;
  now?: Date;
  state?: Record<string, string>;
}) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const tools = new Set(o.tools ?? ['get_channel_usage', 'escalate_to_human']);
  const ctx: CodeJobContext = {
    now: o.now ?? SUNDAY,
    state: o.state ?? {},
    has: (t) => tools.has(t),
    call: async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'get_channel_usage' && o.fail) throw new PlatformToolError(tool, o.fail);
      return tool === 'get_channel_usage' ? (o.data ?? sampleChannelUsage()) : { task_id: 'task_1' };
    },
  };
  return { ctx, calls };
}

describe('channel-usage-alarms: formatting and calendar', () => {
  it('is a daily code job of the ceo role', () => {
    const j = JOBS.find((x) => x.name === 'channel-usage-alarms')!;
    expect(j).toMatchObject({ role: 'ceo', every: 'daily' });
    expect(typeof j.run).toBe('function');
    expect(j.prompt).toBeUndefined();
  });

  it('detects Monday in America/La_Paz (UTC−4), not in UTC', () => {
    expect(isMondayInLaPaz(MONDAY)).toBe(true);
    expect(isMondayInLaPaz(SUNDAY)).toBe(false);
    // Monday 03:00 UTC is still Sunday 23:00 in La Paz; Tuesday 03:00 UTC is still Monday there.
    expect(isMondayInLaPaz(new Date('2026-12-07T03:00:00Z'))).toBe(false);
    expect(isMondayInLaPaz(new Date('2026-12-08T03:00:00Z'))).toBe(true);
    expect(laPazParts(new Date('2027-01-01T02:00:00Z'))).toMatchObject({
      date: '2026-12-31',
      month: '2026-12',
    });
  });

  it('lists alarms most severe first with their level emoji', () => {
    const out = formatChannelUsage(withAlarms(), { month: '2026-12', weekly: false });
    expect(out.split('\n')).toEqual([
      '## Alarmas de canales (2026-12)',
      '',
      '- 🔴 voice_cap_100: Voz: tope mensual alcanzado.',
      '- 🟡 whatsapp_free_tier_80: WhatsApp: 80 % del tramo gratuito.',
      '- 🟢 voice_cap_50: Voz: 50 % del tope mensual.',
    ]);
    expect(out).not.toContain('Informe semanal');
  });

  it('no alarms → a green line; malformed alarms are dropped; unknown levels count as warn', () => {
    expect(formatChannelUsage(sampleChannelUsage(), { month: '2026-12', weekly: false })).toContain(
      '- 🟢 Sin alarmas.',
    );
    const out = formatChannelUsage(
      {
        alarms: [
          { code: 'Bad Code!', level: 'critical' },
          'x',
          { code: 'voice_daily_spike', level: 'loud', message_es: 'Pico\ndiario' },
        ],
      },
      { month: '2026-12', weekly: false },
    );
    expect(out).toContain('- 🟡 voice_daily_spike: Pico diario');
    expect(out).not.toContain('Bad Code');
  });

  it('Monday report: voice minutes, credits, conversations by channel, handoffs and deflection', () => {
    const out = formatChannelUsage(sampleChannelUsage(), { month: '2026-12', weekly: true });
    expect(out).toContain('## Informe semanal (últimos 7 días)');
    expect(out).toContain('- Minutos de voz: 12 en la semana; 42 en el mes.');
    expect(out).toContain('- Créditos de voz: ok (72 % restante).');
    expect(out).toContain('- Conversaciones por canal: whatsapp 18 · web_chat 7 · web_voice 3.');
    expect(out).toContain('- Enlaces a la web: 4 enviados, 3 abiertos; desvío 75 %.');
    const empty = formatChannelUsage({}, { month: '2026-12', weekly: true });
    expect(empty).toContain('- Créditos de voz: no disponible.');
    expect(empty).toContain('desvío no disponible');
  });
});

describe('channel-usage-alarms: job body', () => {
  it('missing tool → "métrica no disponible", no calls', async () => {
    const { ctx, calls } = fakeCtx({ tools: ['escalate_to_human'] });
    expect(await runChannelUsageAlarms(ctx)).toContain('Métrica no disponible');
    expect(calls).toEqual([]);
  });

  it('tool error → "métrica no disponible" with the error code only', async () => {
    const { ctx } = fakeCtx({ fail: 'forbidden' });
    expect(await runChannelUsageAlarms(ctx)).toContain(
      'Métrica no disponible (get_channel_usage: forbidden)',
    );
  });

  it('critical alarms open one board task per code per month, only with escalate_to_human', async () => {
    const state: Record<string, string> = {};
    const first = fakeCtx({ data: withAlarms(), state });
    await runChannelUsageAlarms(first.ctx);
    expect(first.calls).toEqual([
      { tool: 'get_channel_usage', args: { month: '2026-12' } },
      { tool: 'escalate_to_human', args: { reason: 'channel_usage_critical:voice_cap_100' } },
    ]);
    const again = fakeCtx({ data: withAlarms(), state });
    await runChannelUsageAlarms(again.ctx);
    expect(again.calls.map((c) => c.tool)).toEqual(['get_channel_usage']);

    const noTool = fakeCtx({ data: withAlarms(), tools: ['get_channel_usage'] });
    expect(await runChannelUsageAlarms(noTool.ctx)).toContain('🔴 voice_cap_100');
    expect(noTool.calls.map((c) => c.tool)).toEqual(['get_channel_usage']);
  });
});

describe('channel-usage-alarms against the simulated platform', () => {
  let h: Harness;
  let dir: string | null = null;
  afterEach(async () => {
    await h?.orchestrator.close();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });
  const job = JOBS.filter((j) => j.name === 'channel-usage-alarms');

  it('writes the digest (weekly on Monday), escalates critical alarms once, never messages customers or calls a model', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-usage-'));
    h = await createHarness({ roles: ['ceo'] });
    h.sim.channelUsage = withAlarms();
    const reports = await runJobs(h.orchestrator, job, { dataDir: dir, now: () => MONDAY });
    expect(reports).toEqual([{ job: 'channel-usage-alarms', status: 'completed' }]);
    const digest = await readFile(join(dir, 'digests', 'channel-usage-alarms-2026-12-07.md'), 'utf8');
    expect(digest).toContain('🔴 voice_cap_100');
    expect(digest).toContain('## Informe semanal');
    expect(h.sim.boardTasks).toEqual([
      expect.objectContaining({ role: 'ceo', reason: 'channel_usage_critical:voice_cap_100' }),
    ]);
    expect(h.sim.outbox).toEqual([]);
    expect(h.models.ceo.calls).toBe(0);

    await runJobs(h.orchestrator, job, { dataDir: dir, now: () => new Date('2026-12-08T15:00:00Z') });
    expect(h.sim.boardTasks).toHaveLength(1);
    const tuesday = await readFile(join(dir, 'digests', 'channel-usage-alarms-2026-12-08.md'), 'utf8');
    expect(tuesday).not.toContain('Informe semanal');
    expect(JSON.parse(await readFile(join(dir, 'jobs-state.json'), 'utf8'))).toEqual({
      'channel-usage-alarms': { 'escalated:voice_cap_100': '2026-12' },
    });
  });

  it('older platform without get_channel_usage: digest says the metric is not available', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-usage-'));
    h = await createHarness({ roles: ['ceo'], sim: { omitTools: ['get_channel_usage'] } });
    const reports = await runJobs(h.orchestrator, job, { dataDir: dir, now: () => SUNDAY });
    expect(reports).toEqual([{ job: 'channel-usage-alarms', status: 'completed' }]);
    const digest = await readFile(join(dir, 'digests', 'channel-usage-alarms-2026-12-06.md'), 'utf8');
    expect(digest).toContain('Métrica no disponible');
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('kill switch: nothing is called', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-usage-'));
    h = await createHarness({ roles: ['ceo'], env: { OT_AGENTS_ENABLED: 'false' } });
    const reports = await runJobs(h.orchestrator, job, { dataDir: dir, now: () => SUNDAY });
    expect(reports).toEqual([{ job: 'channel-usage-alarms', status: 'disabled' }]);
    expect(h.sim.calls).toEqual([]);
  });
});
