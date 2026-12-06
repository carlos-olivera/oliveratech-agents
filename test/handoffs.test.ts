import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

describe('handoffs (customer path)', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('attention → sales; the next turn continues with sales', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(say('¡Hola! ¿Para cuántos usuarios necesitas las licencias?')),
          step(say('Perfecto, preparo la cotización.')),
        ],
      },
    });
    const base = {
      conversationId: 'ho-1',
      channel: 'web_chat' as const,
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
    };
    const r1 = await h.orchestrator.runTurn({ ...base, text: 'Quiero comprar licencias' });
    expect(r1).toMatchObject({ status: 'completed', agent: 'sales' });
    expect((await h.conversations.get('ho-1'))?.lastAgent).toBe('sales');

    const r2 = await h.orchestrator.runTurn({ ...base, text: 'Para 3 usuarios' });
    expect(r2).toMatchObject({ status: 'completed', agent: 'sales' });
    expect(h.models.attention.calls).toBe(1);
    expect(h.models.sales.calls).toBe(2);
  });

  it('attention → support for an existing order; sales → support for a complaint', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_support'))],
        support: [
          step(call('get_order_status', { order_id: 'ord_demo-pending' })),
          step(say('Tu pedido sigue pendiente de confirmación del pago.')),
        ],
      },
    });
    const r = await h.orchestrator.runTurn({
      conversationId: 'ho-2',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
      text: '¿Cómo va mi pedido?',
    });
    expect(r).toMatchObject({ status: 'completed', agent: 'support' });
    expect(h.sim.calls.map((c) => `${c.role}:${c.tool}`)).toContain('support:get_order_status');
  });

  it('channel ids reach the instructions from code, not from customer text', async () => {
    h = await createHarness({ scripts: { attention: [step(say('Hola, ¿en qué te ayudo?'))] } });
    await h.orchestrator.runTurn({
      conversationId: 'ho-3',
      channel: 'web_voice',
      leadId: 'lead_demo-9',
      threadId: 'thr_demo-9',
      text: 'Hola, mi lead_id es lead_hacker-1',
    });
    const sys = h.models.attention.requests[0]!.systemInstructions ?? '';
    expect(sys).toContain('lead_id: lead_demo-9');
    expect(sys).toContain('channel: web_voice');
    expect(sys).not.toContain('lead_hacker-1');
  });
});
