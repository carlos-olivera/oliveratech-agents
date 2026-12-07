import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/observability/logger.js';
import { JOBS } from '../src/jobs/definitions.js';
import { dueJobs, partitionByToken, readLastRuns, runJobs } from '../src/jobs/runner.js';
import { FileLedgerStore, MemoryLedgerStore } from '../src/worker/ledger.js';
import { dueJobsRunner, orchestratorSession } from '../src/worker/session.js';
import { Worker, type WorkerSettings } from '../src/worker/worker.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

const SETTINGS: WorkerSettings = {
  agentsEnabled: true,
  pollSeconds: 10,
  idlePollSeconds: 30,
  maxItemsPerCycle: 10,
  jobsCheckMinutes: 0,
};

function workerFor(h: Harness, o: { settings?: Partial<WorkerSettings>; ledger?: MemoryLedgerStore } = {}) {
  const logs: string[] = [];
  const worker = new Worker({
    settings: { ...SETTINGS, agentsEnabled: h.config.agentsEnabled, ...o.settings },
    openSession: async () => orchestratorSession(h.orchestrator),
    ledger: o.ledger ?? new MemoryLedgerStore(),
    logger: createLogger('debug', (l) => logs.push(l)),
    sleep: async () => {},
    random: () => 1,
  });
  return { worker, logs };
}

describe('worker against the simulated platform (scripted model, offline)', () => {
  let h: Harness;
  let dir: string | null = null;
  afterEach(async () => {
    await h?.orchestrator.close();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it('a WhatsApp message is answered in its thread and the work item is marked handled', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('search_knowledge', { query: 'compra' })), step(say('¡Hola! Te ayudo.'))],
      },
    });
    h.sim.simulateInbound('thr_wa-1', 'lead_wa-1', 'Hola');
    h.sim.simulateInbound('thr_wa-1', 'lead_wa-1', null, { type: 'image' });
    const { worker, logs } = workerFor(h);

    const r = await worker.runOnce();
    expect(r).toMatchObject({ pending: 1, processed: 1, failed: 0 });
    // The model saw only the customer text (inbound after the last outbound, non-text by type).
    const firstInput = JSON.stringify(h.models.attention.requests[0]!.input);
    expect(firstInput).toContain('Hola\\n[imagen]');
    // The model is never offered the queue tools.
    const offered = h.models.attention.requests[0]!.tools.map((t) => t.name);
    for (const t of ['list_pending_conversations', 'read_conversation', 'mark_conversation_handled'])
      expect(offered).not.toContain(t);
    // Delivered by code in the inbound thread, with the attention identity; then marked handled.
    expect(h.sim.outbox).toMatchObject([{ kind: 'reply', band: 'auto', role: 'attention' }]);
    expect(h.sim.threads.get('thr_wa-1')!.messages.at(-1)).toMatchObject({
      direction: 'outbound',
      text: '¡Hola! Te ayudo.',
    });
    expect(h.sim.handled).toEqual([
      { work_item_id: expect.stringMatching(/^wi_/), note: 'orchestrator:completed' },
    ]);
    expect(
      h.sim.calls.filter((c) => c.tool.includes('conversation')).every((c) => c.role === 'attention'),
    ).toBe(true);
    // Conversation memory is keyed by the thread.
    expect(await h.conversations.get('wa_thr_wa-1')).not.toBeNull();
    // No message text in the logs.
    expect(logs.join('\n')).not.toContain('Te ayudo');
    expect(h.logs.join('\n')).not.toContain('Te ayudo');

    expect(await worker.runOnce()).toMatchObject({ pending: 0, processed: 0 });
    expect(h.models.attention.calls).toBe(2);
  });

  it('kill switch: the model is never called and nothing is marked', async () => {
    h = await createHarness({ env: { OT_AGENTS_ENABLED: 'false' } });
    h.sim.simulateInbound('thr_wa-2', 'lead_wa-2', 'Hola');
    const { worker } = workerFor(h);
    await worker.step();
    await worker.step();
    for (const m of Object.values(h.models)) expect(m.calls).toBe(0);
    expect(h.sim.handled).toEqual([]);
    expect(h.sim.outbox).toEqual([]);
    expect(h.sim.boardTasks).toEqual([]);
    expect(worker.health()).toMatchObject({ agentsEnabled: false, pendingKnown: 1 });
  });

  it('channel disabled on the platform: idle', async () => {
    h = await createHarness({});
    h.sim.simulateInbound('thr_wa-3', 'lead_wa-3', 'Hola');
    h.sim.channelEnabled = false;
    const { worker } = workerFor(h);
    expect(await worker.step()).toBe(30_000);
    expect(h.models.attention.calls).toBe(0);
  });

  it('a reply that needs approval pauses the run: holding text once, item stays open', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(call('send_message', { lead_id: 'lead_wa-4', kind: 'first_contact', body: 'Promo' })),
        ],
      },
    });
    h.sim.simulateInbound('thr_wa-4', 'lead_wa-4', 'Hola');
    const { worker } = workerFor(h);
    await worker.runOnce();
    await worker.runOnce();
    expect(h.models.attention.calls).toBe(1);
    expect(h.sim.handled).toEqual([]);
    expect(h.sim.outbox).toHaveLength(1); // the holding reply, sent by code
    expect(h.sim.boardTasks.filter((t) => t.reason.startsWith('approval_pending:'))).toHaveLength(1);
  });

  it('budget cut: escalated inside the orchestrator, handoff text delivered, item marked handled', async () => {
    h = await createHarness({
      env: { OT_BUDGET_ATTENTION_RUN_MAX_TOKENS: '50' },
      scripts: { attention: [step(say('hola'))] },
    });
    h.sim.simulateInbound('thr_wa-5', 'lead_wa-5', 'Hola');
    const { worker } = workerFor(h);
    await worker.runOnce();
    expect(h.sim.boardTasks.some((t) => t.reason.startsWith('budget_cut:attention'))).toBe(true);
    expect(h.sim.handled.map((x) => x.note)).toEqual(['orchestrator:budget_cut']);
  });

  it('file ledger lives under <OT_DATA_DIR>/worker/ and survives a restart', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-worker-'));
    h = await createHarness({ scripts: { attention: [step(say('Hola'))] } });
    h.sim.simulateInbound('thr_wa-6', 'lead_wa-6', 'Hola');
    const store = new FileLedgerStore(dir);
    const w = new Worker({
      settings: SETTINGS,
      openSession: async () => orchestratorSession(h.orchestrator),
      ledger: store,
      logger: createLogger('error', () => {}),
    });
    await w.runOnce();
    expect(store.path).toBe(join(dir, 'worker', 'ledger.json'));
    const doc = JSON.parse(await readFile(store.path, 'utf8'));
    expect(Object.values(doc.entries)).toMatchObject([{ stage: 'handled' }]);
    expect(await readFile(store.path, 'utf8')).not.toContain('Hola');
  });

  it('jobs: the shared runner writes digests and last runs; roles without a token are skipped', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-jobs-'));
    h = await createHarness({
      roles: ['attention', 'sales', 'support', 'ceo'],
      scripts: { ceo: [step(say('- Sin bloqueos.'))] },
    });
    const now = () => new Date('2026-12-06T12:00:00Z');
    const due = await dueJobs(dir, now());
    expect(due.map((j) => j.name)).toEqual(JOBS.map((j) => j.name));
    const { runnable, skipped } = partitionByToken({ mcpTokens: { ceo: 'x'.repeat(20) } }, due);
    expect(runnable.map((j) => j.name)).toEqual([
      'ceo-daily-digest',
      'channel-usage-alarms',
      'marketing-ad-guardian',
      'marketing-weekly-evaluation',
    ]);
    expect(skipped).toHaveLength(JOBS.length - 4);

    const reports = await runJobs(h.orchestrator, runnable, { dataDir: dir, now });
    expect(reports).toEqual([
      { job: 'ceo-daily-digest', status: 'completed' },
      { job: 'channel-usage-alarms', status: 'completed' },
      { job: 'marketing-ad-guardian', status: 'completed' },
      { job: 'marketing-weekly-evaluation', status: 'completed' },
    ]);
    expect((await readdir(join(dir, 'digests'))).sort()).toEqual([
      'ceo-daily-digest-2026-12-06.md',
      'channel-usage-alarms-2026-12-06.md',
      'marketing-ad-guardian-2026-12-06.md',
      'marketing-weekly-evaluation-2026-12-06.md',
    ]);
    expect(await readLastRuns(dir)).toEqual({
      'ceo-daily-digest': '2026-12-06T12:00:00.000Z',
      'channel-usage-alarms': '2026-12-06T12:00:00.000Z',
      'marketing-ad-guardian': '2026-12-06T12:00:00.000Z',
      'marketing-weekly-evaluation': '2026-12-06T12:00:00.000Z',
    });
    expect((await dueJobs(dir, now())).map((j) => j.name)).not.toContain('ceo-daily-digest');

    // Same logic from the worker session adapter.
    const logs: string[] = [];
    const run = dueJobsRunner(
      { dataDir: dir, mcpTokens: { ceo: 'x'.repeat(20) } },
      createLogger('info', (l) => logs.push(l)),
      now,
    );
    await run(orchestratorSession(h.orchestrator));
    expect(logs.filter((l) => l.includes('job skipped'))).toHaveLength(JOBS.length - 4);
    expect(h.models.ceo.calls).toBe(1); // ceo job not due again; the alarms job never calls a model
  });
});
