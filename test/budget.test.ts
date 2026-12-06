import { afterEach, describe, expect, it } from 'vitest';
import { costUsd, MODEL_PRICES_USD_PER_MTOK } from '../src/config/model-prices.js';
import {
  BudgetedModel,
  BudgetExceededError,
  MemoryUsageStore,
  utcDay,
  withRunBudget,
} from '../src/budget/budget.js';
import { DEFAULT_BUDGET } from '../src/config/env.js';
import { REPLIES } from '../src/orchestrator.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, ScriptedModel, say, step } from './support/scripted-model.js';

describe('cost model', () => {
  it('prices input, cached input and output separately', () => {
    const p = MODEL_PRICES_USD_PER_MTOK['gpt-5.4-mini']!;
    const usd = costUsd('gpt-5.4-mini', {
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      outputTokens: 100_000,
    });
    expect(usd).toBeCloseTo(0.6 * p.input + 0.4 * p.cachedInput + 0.1 * p.output, 10);
    expect(() =>
      costUsd('unknown-model', { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }),
    ).toThrow();
  });
});

describe('budgeted model', () => {
  it('refuses calls outside a run budget scope and caps maxTokens to what is left', async () => {
    const inner = new ScriptedModel([step(say('ok'))]);
    const m = new BudgetedModel({
      role: 'attention',
      modelName: 'gpt-5.4-nano',
      budget: { ...DEFAULT_BUDGET, runMaxTokens: 500 },
      usage: new MemoryUsageStore(),
      resolve: () => inner,
    });
    const req = {
      input: 'x',
      modelSettings: {},
      tools: [],
      outputType: 'text',
      handoffs: [],
      tracing: false,
    } as never;
    await expect(m.getResponse(req)).rejects.toThrow(/budget scope/);
    await withRunBudget('r1', () => m.getResponse(req));
    expect(inner.requests[0]!.modelSettings.maxTokens).toBe(500);
  });

  it('fails closed for a model without a price', () => {
    expect(
      () =>
        new BudgetedModel({
          role: 'qa',
          modelName: 'mystery',
          budget: DEFAULT_BUDGET,
          usage: new MemoryUsageStore(),
          resolve: () => new ScriptedModel([]),
        }),
    ).toThrow(/No price/);
  });
});

describe('hard cut in a run', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const turn = (id: string) => ({
    conversationId: id,
    channel: 'web_chat' as const,
    leadId: 'lead_demo-1',
    threadId: 'thr_demo-1',
    text: 'Quiero comprar',
  });

  it('per-run token limit: stops the run, escalates to a human and logs', async () => {
    h = await createHarness({
      env: { OT_BUDGET_SALES_RUN_MAX_TOKENS: '150' },
      usagePerCall: { inputTokens: 100, outputTokens: 20 },
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [step(call('get_prices', { product_type: 'workspace' })), step(say('nunca llega'))],
      },
    });
    const r = await h.orchestrator.runTurn(turn('b-1'));
    expect(r).toMatchObject({ status: 'budget_cut', reply: REPLIES.handoffToHuman, agent: 'sales' });
    expect(h.models.sales.calls).toBe(2);
    expect(h.sim.boardTasks.map((t) => t.reason)).toContain('budget_cut:sales:run_tokens');
    expect(h.logs.some((l) => l.includes('"msg":"budget cut"'))).toBe(true);
  });

  it('per-day USD limit persists across runs and blocks before calling the model', async () => {
    const usage = new MemoryUsageStore();
    await usage.addDay(utcDay(), 'attention', { tokens: 10, usd: 0.5 });
    h = await createHarness({
      usage,
      env: { OT_BUDGET_ATTENTION_DAY_MAX_USD: '0.5', OT_BUDGET_ATTENTION_RUN_MAX_USD: '0.1' },
      scripts: { attention: [step(say('hola'))] },
    });
    const r = await h.orchestrator.runTurn(turn('b-2'));
    expect(r.status).toBe('budget_cut');
    expect(r.detail).toMatch(/day usd/);
    expect(h.models.attention.calls).toBe(0);
  });

  it('records spend per role per day', async () => {
    h = await createHarness({ scripts: { attention: [step(say('Hola, ¿en qué te ayudo?'))] } });
    await h.orchestrator.runTurn(turn('b-3'));
    const spent = await h.usage.getDay(utcDay(), 'attention');
    expect(spent.tokens).toBe(120);
    expect(spent.usd).toBeGreaterThan(0);
  });

  it('kill switch: no agent runs, the conversation goes to a human', async () => {
    h = await createHarness({
      env: { OT_AGENTS_ENABLED: 'false' },
      scripts: { attention: [step(say('hola'))] },
    });
    const r = await h.orchestrator.runTurn(turn('b-4'));
    expect(r.status).toBe('disabled');
    expect(h.models.attention.calls).toBe(0);
    expect(h.sim.boardTasks.map((t) => t.reason)).toContain('kill_switch_active: conversation needs a human');
  });

  it('BudgetExceededError carries role and scope', () => {
    const e = new BudgetExceededError('sales', 'run', 'usd');
    expect(e.message).toBe('Budget exceeded for sales: run usd limit');
  });
});
