import { afterEach, describe, expect, it } from 'vitest';
import type { ToolEvidence } from '../src/agents/context.js';
import {
  findMoneyMentions,
  toCents,
  unbackedMoney,
  unbackedTimePromises,
  unprovenStatusClaims,
} from '../src/guardrails/detectors.js';
import { adSpendCapGuardrail } from '../src/guardrails/index.js';
import { REPLIES } from '../src/orchestrator.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

/** Built at runtime so no key-shaped literal lives in the repository. */
const fakeKey = () => ['sk', 'proj', 'x'.repeat(32)].join('-');

const ev = (tool: string, data: unknown): ToolEvidence => ({
  tool,
  text: JSON.stringify({ ok: true, data }),
});

describe('detectors', () => {
  it('parses amounts in common formats', () => {
    expect(toCents('123,45')).toBe(12345);
    expect(toCents('1.234,50')).toBe(123450);
    expect(toCents('1,234.50')).toBe(123450);
    expect(toCents('100')).toBe(10000);
    expect(findMoneyMentions('Cuesta Bs 99 o USD 10.50, con 10% de descuento').map((m) => m.cents)).toEqual([
      9900, 1050, 1000,
    ]);
  });

  it('(a) amounts must come from a tool result of the run', () => {
    const evidence = [ev('get_prices', { unit_amount_minor: 12345, display: 'Bs 123,45' })];
    expect(unbackedMoney('El precio indicativo es Bs 123,45 por usuario.', evidence)).toHaveLength(0);
    expect(unbackedMoney('Te lo dejo en Bs 100.', evidence)).toHaveLength(1);
    expect(unbackedMoney('Te hago 15% de descuento.', evidence)).toHaveLength(1);
    expect(unbackedMoney('Son 3 licencias.', [])).toHaveLength(0);
  });

  it('(a) time promises must come from a tool result of the run', () => {
    const policy = [ev('get_policy', { text: 'La cotización vence en 24 horas.' })];
    expect(unbackedTimePromises('Tu cotización vence en 24 horas.', policy)).toHaveLength(0);
    expect(unbackedTimePromises('Lo activamos en 2 horas.', policy)).toHaveLength(1);
    expect(unbackedTimePromises('Mañana queda activo tu servicio.', [])).toHaveLength(1);
    expect(unbackedTimePromises('Buenos días, ¿mañana te viene bien hablar?', [])).toHaveLength(0);
  });

  it('(d) paid/active only with get_order_status proof; negations are fine', () => {
    const pending = [ev('get_order_status', { paid: false, active: false, state: 'charge_issued' })];
    const active = [ev('get_order_status', { paid: true, active: true, state: 'active' })];
    expect(unprovenStatusClaims('Listo, tu pago está confirmado y ya está activo.', [])).toHaveLength(2);
    expect(unprovenStatusClaims('Tu pedido está pagado.', pending)).toHaveLength(1);
    expect(unprovenStatusClaims('Tu pedido está pagado y activo.', active)).toHaveLength(0);
    expect(unprovenStatusClaims('Tu pedido aún no está pagado.', pending)).toHaveLength(0);
    expect(unprovenStatusClaims('El servicio se activa cuando el pago se confirme.', [])).toHaveLength(0);
    // A claim backed by another tool (e.g. a knowledge fragment) is not proof.
    expect(unprovenStatusClaims('Está pagado.', [ev('search_knowledge', { paid: true })])).toHaveLength(1);
  });
});

describe('ad-spend cap', () => {
  const run = (cap: number, name: string, args: Record<string, unknown> = {}) =>
    adSpendCapGuardrail(cap).run({
      toolCall: { type: 'function_call', callId: 'c', name, arguments: JSON.stringify(args) },
    } as never);

  it('blocks any ad-related call when the cap is 0 (default)', async () => {
    expect((await run(0, 'create_ad_campaign')).behavior.type).toBe('rejectContent');
    expect((await run(0, 'boost_post')).behavior.type).toBe('rejectContent');
    expect((await run(0, 'send_message', { kind: 'paid_ad' })).behavior.type).toBe('rejectContent');
    expect((await run(0, 'send_message', { kind: 'reply' })).behavior.type).toBe('allow');
    expect((await run(0, 'get_funnel_stats')).behavior.type).toBe('allow');
    expect((await run(25, 'create_ad_campaign')).behavior.type).toBe('allow');
  });
});

describe('guardrails in a run', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const base = { channel: 'web_chat' as const, leadId: 'lead_demo-1', threadId: 'thr_demo-1' };

  it('blocks an invented price, answers with a safe fallback and escalates', async () => {
    h = await createHarness({
      scripts: { attention: [step(say('Te lo dejo en Bs 99,00, oferta especial.'))] },
    });
    const r = await h.orchestrator.runTurn({ ...base, conversationId: 'g-1', text: '¿Cuánto cuesta?' });
    expect(r).toMatchObject({
      status: 'blocked',
      reply: REPLIES.guardrail,
      detail: 'no_unbacked_prices_or_deadlines',
    });
    expect(h.sim.boardTasks.map((t) => t.reason)).toContain(
      'guardrail_blocked_reply:no_unbacked_prices_or_deadlines',
    );
  });

  it('allows a price that the run got from get_prices', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(call('get_prices', { product_type: 'workspace' })),
          step(say('El precio indicativo es Bs 123,45 por usuario al mes.')),
        ],
      },
    });
    const r = await h.orchestrator.runTurn({ ...base, conversationId: 'g-2', text: '¿Cuánto cuesta?' });
    expect(r.status).toBe('completed');
  });

  it('never says "pagado" when get_order_status says otherwise', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_support'))],
        support: [
          step(call('get_order_status', { order_id: 'ord_demo-pending' })),
          step(say('¡Listo! Tu pedido ya está pagado.')),
        ],
      },
    });
    const r = await h.orchestrator.runTurn({
      ...base,
      conversationId: 'g-3',
      text: 'Ya pagué, te mando la captura',
    });
    expect(r).toMatchObject({ status: 'blocked', detail: 'paid_or_active_requires_tool_proof' });
  });

  it('confirms active only with proof', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(call('get_order_status', { order_id: 'ord_demo-active' })),
          step(say('Tu pedido está pagado y el servicio ya está activo.')),
        ],
      },
    });
    const r = await h.orchestrator.runTurn({ ...base, conversationId: 'g-4', text: '¿Ya está activo?' });
    expect(r.status).toBe('completed');
  });

  it('stops a secret in customer input before any model call', async () => {
    h = await createHarness({ scripts: { attention: [step(say('no debería llegar'))] } });
    const r = await h.orchestrator.runTurn({
      ...base,
      conversationId: 'g-5',
      text: `mi clave es ${fakeKey()}`,
    });
    expect(r).toMatchObject({ status: 'blocked', reply: REPLIES.secretInInput });
    expect(h.models.attention.calls).toBe(0);
    expect(await h.conversations.get('g-5')).toBeNull();
    expect(h.logs.join('\n')).not.toContain('x'.repeat(32));
  });

  it('stops a secret in agent output', async () => {
    h = await createHarness({ scripts: { attention: [step(say(`Usa esta clave: ${fakeKey()}`))] } });
    const r = await h.orchestrator.runTurn({ ...base, conversationId: 'g-6', text: 'hola' });
    expect(r).toMatchObject({ status: 'blocked', detail: 'no_secrets_output' });
  });
});
