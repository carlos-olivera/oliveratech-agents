import type { AgentInputItem, ModelRequest } from '@openai/agents';
import { afterEach, describe, expect, it } from 'vitest';
import { acceptsWebLink, decideWaRoute, declinesWebLink } from '../src/agents/routing.js';
import { EMAIL_CODE_SENT_ES } from '../src/agents/contact-copy.js';
import { PROMPTS } from '../src/agents/prompts.js';
import { TERMS_LINKS_MESSAGE_ES } from '../src/agents/terms-copy.js';
import { GUARDRAIL, QUOTE_TEMPLATE_ORDER_MESSAGE, SEND_AMOUNTS_MESSAGE } from '../src/guardrails/index.js';
import { withConversationIds } from '../src/mcp/connection.js';
import { createLogger } from '../src/observability/logger.js';
import { AMOUNTS_CORRECTION, REPLIES } from '../src/orchestrator.js';
import { MemoryLedgerStore } from '../src/worker/ledger.js';
import { orchestratorSession } from '../src/worker/session.js';
import { Worker } from '../src/worker/worker.js';
import { DISCOUNT_CODE_QUESTION } from '../src/approvals/policy.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, offeredTools, say, step } from './support/scripted-model.js';

/** T3 follow-up: P-WA reached the web link but never a charge; P-WA-LINK sent an acceptance to sales. */

const inputText = (req: ModelRequest) => JSON.stringify(req.input);
const URL = 'https://www.oliveratech.com/?h=sim-handoff-1';
const LEAD = 'lead_wa-1';
const TERMS_REPLY = `Listo, tu correo quedó confirmado. Te envié el resumen de tu cotización.\n\n${TERMS_LINKS_MESSAGE_ES}`;
const lastOrder = (h: Harness) => [...h.sim.orders.values()].at(-1)!;
const QUOTE = {
  lead_id: LEAD,
  product_type: 'workspace',
  sku: 'demo-starter',
  quantity: 10,
  facts: { domain: 'miempresa.com' },
};
const quoteSummary = (h: Harness, thread: string) =>
  call('send_message', {
    lead_id: LEAD,
    thread_id: thread,
    kind: 'transactional',
    template_id: 'quote_summary',
    order_id: lastOrder(h).order_id,
  });

/** A stored WhatsApp conversation where attention already delivered the real web link. */
const linkHistory: AgentInputItem[] = [
  { role: 'user', content: 'Hola, quiero Google Workspace' },
  {
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: `Para cotizar, sigue aquí: ${URL} (el enlace es personal).` }],
  },
];

async function seed(
  h: Harness,
  id: string,
  lastAgent: 'attention' | 'sales',
  history: AgentInputItem[] = [],
) {
  await h.conversations.save({ id, history, lastAgent, updatedAt: '2026-12-06T12:00:00.000Z' });
}

describe('decline vs acceptance of the web link (table, both ways)', () => {
  const ACCEPT = [
    'Perfecto, sigo por el enlace. ¡Gracias!',
    'perfecto, gracias',
    'ya entro',
    'lo hago en la web',
    'Ok, entro al link',
    'Gracias, voy a la web',
    'Dale, sigo por ahí',
    'Genial, lo completo en la página',
    'listo, gracias 👍',
    'sigo en la web, gracias',
  ];
  const DECLINE = [
    'prefiero seguir por aquí por WhatsApp',
    'Prefiero por acá',
    'mejor por aquí',
    'sigamos por WhatsApp',
    'no quiero usar el enlace',
    'no puedo abrir el link',
    'el link no abre',
    'Gracias, pero prefiero por aquí',
    'No, gracias, por aquí nomás',
    'no sé entrar a la web',
    'Sigo por aquí mejor',
  ];
  const NEITHER = ['¿Y cuánto cuesta?', 'Perfecto, ¿y el precio?', 'quiero 3 licencias', 'hola'];
  const base = {
    startAgent: 'attention',
    linkAvailable: true,
    linkDelivered: true,
    linkFailed: false,
  } as const;

  it.each(ACCEPT)('acceptance: %s', (text) => {
    expect(acceptsWebLink(text)).toBe(true);
    expect(declinesWebLink(text)).toBe(false);
    expect(decideWaRoute({ ...base, text })).toBe('link_accepted');
  });

  it.each(DECLINE)('decline: %s', (text) => {
    expect(declinesWebLink(text)).toBe(true);
    expect(acceptsWebLink(text)).toBe(false);
    expect(decideWaRoute({ ...base, text })).toBe('sales_after_decline');
  });

  it.each(NEITHER)('neither (the agent answers): %s', (text) => {
    expect(acceptsWebLink(text)).toBe(false);
    expect(declinesWebLink(text)).toBe(false);
  });

  it('acceptance only counts after a delivered link and while attention owns the turn', () => {
    const text = 'Perfecto, gracias';
    expect(decideWaRoute({ ...base, linkDelivered: false, text })).toBeNull();
    expect(decideWaRoute({ ...base, linkFailed: true, text })).toBeNull();
    expect(decideWaRoute({ ...base, startAgent: 'sales', text })).toBeNull();
  });
});

describe('P-WA-LINK: accepting the link never reaches sales', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('"Perfecto, sigo por el enlace" gets a fixed closing line by code: no model, no sales', async () => {
    h = await createHarness({});
    await seed(h, 'wa-l1', 'attention', linkHistory);
    const r = await h.orchestrator.runTurn({
      conversationId: 'wa-l1',
      channel: 'whatsapp',
      leadId: LEAD,
      threadId: 'thr_wa-l1',
      text: 'Perfecto, sigo por el enlace. ¡Gracias!',
    });
    expect(r).toMatchObject({ status: 'completed', reply: REPLIES.linkAccepted, agent: 'attention' });
    expect(h.models.attention.calls).toBe(0);
    expect(h.models.sales.calls).toBe(0);
    expect(h.sim.calls).toEqual([]);
    const saved = await h.conversations.get('wa-l1');
    expect(saved!.lastAgent).toBe('attention');
    expect(JSON.stringify(saved!.history)).toContain(REPLIES.linkAccepted);
  });

  it('after the link, attention is not offered transfer_to_sales unless the customer declined', async () => {
    h = await createHarness({
      scripts: { attention: [step(say('Los montos van en la cotización de la web.'))] },
    });
    await seed(h, 'wa-l2', 'attention', linkHistory);
    await h.orchestrator.runTurn({
      conversationId: 'wa-l2',
      channel: 'whatsapp',
      leadId: LEAD,
      threadId: 'thr_wa-l2',
      text: 'Y más o menos qué incluye?',
    });
    const offered = offeredTools(h.models.attention.requests[0]!);
    expect(offered).not.toContain('transfer_to_sales');
    expect(offered).toContain('transfer_to_support');
    expect(h.models.sales.calls).toBe(0);
  });
});

describe('P-WA: why sales escalated right after create_quote (per-run budget)', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  // A realistic sales call: long prompt + tool schemas + history ≈ 15k input tokens.
  const usagePerCall = { inputTokens: 15_000, outputTokens: 300 };
  const salesScript = (thread: string) => [
    step(call('check_eligibility', { product_type: 'workspace', facts: { domain: 'miempresa.com' } })),
    step(call('get_prices', { product_type: 'workspace' })),
    step(call('create_quote', QUOTE)),
    () => [quoteSummary(h, thread)],
    step(say('Te envié el resumen de tu cotización. ¿Aceptas las condiciones?')),
  ];

  it('a tight per-run budget (the general default): cut on the call after create_quote → human (runs A/C)', async () => {
    h = await createHarness({
      usagePerCall,
      env: { OT_BUDGET_SALES_RUN_MAX_TOKENS: '50000', OT_BUDGET_SALES_RUN_MAX_USD: '0.04' },
      scripts: { sales: salesScript('thr_wa-b1') },
    });
    await seed(h, 'wa-b1', 'sales');
    h.sim.simulateInbound('thr_wa-b1', LEAD, 'miempresa.com, 10 usuarios');
    const r = await h.orchestrator.runTurn({
      conversationId: 'wa-b1',
      channel: 'whatsapp',
      leadId: LEAD,
      threadId: 'thr_wa-b1',
      handoffLinkRecent: true,
      text: 'miempresa.com, 10 usuarios',
    });
    expect(r).toMatchObject({ status: 'budget_cut', reply: REPLIES.handoffToHuman, agent: 'sales' });
    expect(h.sim.toolOrder('sales')).toEqual([
      'check_eligibility',
      'get_prices',
      'create_quote',
      'escalate_to_human',
    ]);
    expect(h.sim.boardTasks[0]!.reason).toMatch(/^budget_cut:sales:run_/);
  });

  it('new sales defaults: the same turn quotes and sends quote_summary, no escalation', async () => {
    h = await createHarness({
      sim: { contactVerification: false },
      usagePerCall,
      scripts: { sales: salesScript('thr_wa-b2') },
    });
    await seed(h, 'wa-b2', 'sales');
    h.sim.simulateInbound('thr_wa-b2', LEAD, 'miempresa.com, 10 usuarios');
    const r = await h.orchestrator.runTurn({
      conversationId: 'wa-b2',
      channel: 'whatsapp',
      leadId: LEAD,
      threadId: 'thr_wa-b2',
      handoffLinkRecent: true,
      text: 'miempresa.com, 10 usuarios',
    });
    expect(r.status).toBe('completed');
    // The template is not "the reply": the worker still delivers the final text.
    expect(r.messageSent).toBe(false);
    expect(h.sim.boardTasks).toEqual([]);
    expect(h.sim.delivered('thr_wa-b2')).toEqual([
      expect.stringMatching(/^Resumen de tu cotización: 10 usuario\(s\), total Bs /),
    ]);
  });
});

describe('WhatsApp: amounts only in transactional templates', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const T = 'thr_wa-m';
  const turn = (id: string, text: string, channel = 'whatsapp') =>
    h.orchestrator.runTurn({ conversationId: id, channel, leadId: LEAD, threadId: T, text });

  it('a final reply with prices is re-prompted once (no hold, no human) and the agent sends quote_summary', async () => {
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: {
        sales: [
          step(call('get_prices', { product_type: 'workspace' })),
          step(call('create_quote', QUOTE)),
          step(say('Tu cotización: 10 usuarios, total Bs 1.234,50. ¿Aceptas?')),
          () => [quoteSummary(h, T)],
          step(say('Te envié el resumen de tu cotización. ¿Aceptas las condiciones?')),
        ],
      },
    });
    await seed(h, 'wa-m1', 'sales');
    h.sim.simulateInbound(T, LEAD, 'miempresa.com, 10 usuarios');
    const r = await turn('wa-m1', 'miempresa.com, 10 usuarios');

    expect(r).toMatchObject({ status: 'completed', agent: 'sales', messageSent: false });
    expect(r.reply).not.toMatch(/Bs|\d+,\d{2}/);
    expect(inputText(h.models.sales.requests[3]!)).toContain(AMOUNTS_CORRECTION.slice(0, 60));
    expect(h.sim.held).toEqual([]);
    expect(h.sim.boardTasks).toEqual([]);
    expect(h.sim.toolOrder('sales')).toEqual(['get_prices', 'create_quote', 'send_message']);
    // The correction note is not stored in the conversation.
    expect(JSON.stringify((await h.conversations.get('wa-m1'))!.history)).not.toContain('NOTA DEL SISTEMA');
  });

  it('amounts twice: CODE sends quote_summary and a fixed text; the quote stays known for the next turn', async () => {
    const PRICEY = 'Son Bs 1.234,50 en total.';
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: { sales: [step(call('create_quote', QUOTE)), step(say(PRICEY)), step(say(PRICEY))] },
    });
    await seed(h, 'wa-m2', 'sales');
    h.sim.simulateInbound(T, LEAD, '10 usuarios');
    const r = await turn('wa-m2', '10 usuarios');

    expect(r).toMatchObject({
      status: 'completed',
      reply: REPLIES.quoteSummarySent,
      detail: GUARDRAIL.whatsappNoFreeTextAmounts,
    });
    expect(h.sim.outbox).toMatchObject([{ kind: 'transactional', band: 'auto', role: 'sales' }]);
    expect(h.sim.delivered(T)[0]).toMatch(/^Resumen de tu cotización/);
    expect(h.sim.boardTasks).toEqual([]);
    const saved = (await h.conversations.get('wa-m2'))!;
    expect(JSON.stringify(saved.history)).toContain(lastOrder(h).order_id);
    expect(JSON.stringify(saved.history)).not.toContain(PRICEY);
  });

  it('amounts twice with no quote yet: a fixed text asking for what the quote needs', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(call('get_prices', { product_type: 'workspace' })),
          step(say('Bs 123,45')),
          step(say('Bs 123,45')),
        ],
      },
    });
    await seed(h, 'wa-m3', 'sales');
    const r = await turn('wa-m3', '¿Cuánto cuesta?');
    expect(r).toMatchObject({ status: 'completed', reply: REPLIES.amountsOnlyInQuote });
    expect(h.sim.outbox).toEqual([]);
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('attention with amounts twice: a fixed text pointing to the quote, never a sales question', async () => {
    h = await createHarness({
      scripts: { attention: [step(say('Desde Bs 123,45.')), step(say('Desde Bs 123,45.'))] },
    });
    await seed(h, 'wa-m7', 'attention', linkHistory);
    const r = await turn('wa-m7', 'Y más o menos desde cuánto');
    expect(r).toMatchObject({
      status: 'completed',
      reply: REPLIES.amountsOnlyInQuoteAttention,
      agent: 'attention',
    });
    expect(h.models.sales.calls).toBe(0);
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('send_message with free-text amounts is refused with an instruction (no approval pause, no hold)', async () => {
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: {
        sales: [
          step(call('create_quote', QUOTE)),
          step(
            call('send_message', { lead_id: LEAD, thread_id: T, kind: 'reply', body: 'Total: Bs 1.234,50' }),
          ),
          () => [quoteSummary(h, T)],
          step(say('Te envié el resumen. ¿Aceptas las condiciones?')),
        ],
      },
    });
    await seed(h, 'wa-m4', 'sales');
    h.sim.simulateInbound(T, LEAD, '10 usuarios');
    const r = await turn('wa-m4', '10 usuarios');

    expect(r.status).toBe('completed');
    expect(inputText(h.models.sales.requests[2]!)).toContain(
      JSON.stringify(SEND_AMOUNTS_MESSAGE).slice(1, 60),
    );
    expect(await h.approvals.list('pending')).toEqual([]);
    expect(h.sim.outbox.map((m) => m.kind)).toEqual(['transactional']);
    expect(h.sim.held).toEqual([]);
  });

  it('web chat keeps the human approval for free-text amounts (unchanged)', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(
            call('send_message', { lead_id: LEAD, thread_id: T, kind: 'reply', body: 'Total: Bs 1.234,50' }),
          ),
        ],
      },
    });
    await seed(h, 'web-m5', 'sales');
    const r = await turn('web-m5', 'precio', 'web_chat');
    expect(r.status).toBe('pending_approval');
  });

  it('quote_summary needs an order this conversation quoted', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(
            call('send_message', {
              lead_id: LEAD,
              thread_id: T,
              kind: 'transactional',
              template_id: 'quote_summary',
              order_id: 'ord_inventado-9',
            }),
          ),
          step(say('¿Cuál es tu dominio y cuántos usuarios necesitas?')),
        ],
      },
    });
    await seed(h, 'wa-m6', 'sales');
    await turn('wa-m6', 'mándame la cotización');
    expect(inputText(h.models.sales.requests[1]!)).toContain(
      JSON.stringify(QUOTE_TEMPLATE_ORDER_MESSAGE).slice(1, 50),
    );
    expect(h.sim.calls.filter((c) => c.tool === 'send_message')).toEqual([]);
  });

  it('the simulator holds WhatsApp free-text amounts like the platform and renders templates itself', async () => {
    h = await createHarness({});
    h.sim.simulateInbound(T, LEAD, 'hola');
    const conn = (await import('../src/worker/platform.js')).unwrapToolResult;
    const held = conn(
      'send_message',
      await h.orchestrator.callTool('sales', 'send_message', {
        lead_id: LEAD,
        thread_id: T,
        kind: 'reply',
        body: 'Son Bs 123,45',
      }),
    );
    expect(held).toMatchObject({ delivered: false, reason: 'free_text_contains_amounts' });
    expect(held.next_step).toContain('quote_summary');
    expect(h.sim.delivered(T)).toEqual([]);
    const r = await h.orchestrator.callTool('sales', 'send_message', {
      lead_id: LEAD,
      thread_id: T,
      kind: 'transactional',
      template_id: 'charge_qr_link',
      order_id: 'ord_demo-pending',
    });
    expect(conn('send_message', r)).toMatchObject({ delivered: true });
    expect(h.sim.delivered(T)).toEqual([expect.stringContaining('Tu QR de pago')]);
  });

  it('the sales prompt requires the templates and forbids amounts in WhatsApp text', () => {
    expect(PROMPTS.sales).toContain('template_id=quote_summary');
    expect(PROMPTS.sales).toContain('template_id=charge_qr_link');
    expect(PROMPTS.sales).toContain('En WhatsApp NUNCA escribas montos');
    expect(PROMPTS.sales).toContain('delivered=true');
    expect(PROMPTS.sales).toContain('Una cotización creada NO es motivo para escalar');
  });
});

describe('sales gets the conversation lead_id / thread_id (not_found after the handoff)', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('code writes the context ids into the call, replacing a mistyped lead_id', () => {
    const ctx = { kind: 'conversation' as const, leadId: LEAD, threadId: 'thr_1' };
    const props = { lead_id: {}, thread_id: {}, body: {} };
    expect(
      JSON.parse(withConversationIds('send_message', '{"lead_id":"lead_wa-l","body":"hola"}', ctx, props)),
    ).toEqual({ lead_id: LEAD, thread_id: 'thr_1', body: 'hola' });
    // thread_id is only added where it is always the conversation's thread.
    expect(JSON.parse(withConversationIds('log_interaction', '{"summary":"x"}', ctx, props))).toEqual({
      lead_id: LEAD,
      summary: 'x',
    });
    // No schema property, job runs and unknown ids: untouched.
    expect(withConversationIds('get_prices', '{"product_type":"workspace"}', ctx, {})).toBe(
      '{"product_type":"workspace"}',
    );
    expect(withConversationIds('send_message', '{"lead_id":"x"}', { kind: 'job' }, props)).toBe(
      '{"lead_id":"x"}',
    );
  });

  it('mistyped lead ids from sales reach the platform as the conversation lead (strict platform: no not_found)', async () => {
    h = await createHarness({
      sim: { contactVerification: false, strictLeads: true },
      scripts: {
        sales: [
          step(call('log_interaction', { lead_id: 'lead_wa-l', summary: 'dominio' })),
          step(call('upsert_lead', { lead_id: 'lead_wa-I', channel: 'whatsapp' })),
          step(call('create_quote', { ...QUOTE, lead_id: 'lead-wa-1' })),
          step(say('Listo.')),
        ],
      },
    });
    await seed(h, 'wa-i1', 'sales');
    h.sim.simulateInbound('thr_wa-i1', LEAD, 'miempresa.com');
    await h.orchestrator.runTurn({
      conversationId: 'wa-i1',
      channel: 'whatsapp',
      leadId: LEAD,
      threadId: 'thr_wa-i1',
      text: 'miempresa.com',
    });
    const calls = h.sim.calls.filter((c) => c.role === 'sales');
    expect(calls.map((c) => c.args.lead_id)).toEqual([LEAD, LEAD, LEAD]);
    expect(JSON.stringify(h.models.sales.requests.map(inputText))).not.toContain('not_found');
    expect(lastOrder(h).lead_id).toBe(LEAD);
  });

  it('no lead from the channel: the lead upsert_lead created (this run or stored) is used afterwards', async () => {
    h = await createHarness({
      sim: { strictLeads: true },
      scripts: {
        sales: [
          step(call('upsert_lead', { channel: 'whatsapp' })),
          step(call('log_interaction', { lead_id: 'inventado', summary: 'x' })),
          step(say('¿Cuántos usuarios?')),
          step(call('create_quote', { ...QUOTE, lead_id: 'otro' })),
          step(say('Listo.')),
        ],
      },
    });
    await seed(h, 'wa-i2', 'sales');
    const turn = (text: string) =>
      h.orchestrator.runTurn({ conversationId: 'wa-i2', channel: 'whatsapp', threadId: 'thr_wa-i2', text });
    await turn('miempresa.com');
    await turn('10');
    const created = h.sim.calls[0]!;
    expect(created.tool).toBe('upsert_lead');
    const lead = [...h.sim.leads].at(-1)!;
    expect(h.sim.calls.slice(1).map((c) => c.args.lead_id)).toEqual([lead, lead]);
  });
});

describe('the current quote survives history trimming', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('order_id / quote_id are stored with the conversation and shown to sales after the create_quote result is trimmed', async () => {
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: {
        sales: [
          step(call('create_quote', QUOTE)),
          step(say('Te envié el resumen.')),
          ...Array.from({ length: 12 }, () =>
            step(call('log_interaction', { lead_id: LEAD, summary: 'x' })),
          ).flatMap((s) => [s, step(say('Anotado.'))]),
          () => [call('issue_charge', { quote_id: lastOrder(h).quote_id })],
          step(say('Listo.')),
        ],
      },
    });
    await seed(h, 'wa-q1', 'sales');
    const turn = (text: string) =>
      h.orchestrator.runTurn({
        conversationId: 'wa-q1',
        channel: 'whatsapp',
        leadId: LEAD,
        threadId: 'thr_q',
        text,
      });
    await turn('10 usuarios');
    for (let i = 0; i < 12; i++) await turn(`dato ${i}`);
    const rec = (await h.conversations.get('wa-q1'))!;
    expect(JSON.stringify(rec.history)).not.toContain('"name":"create_quote"');
    expect(rec.currentQuote).toEqual({ orderId: lastOrder(h).order_id, quoteId: lastOrder(h).quote_id });
    expect(rec.orderIds).toContain(lastOrder(h).order_id);
    await turn('sí');
    const instructions = String(h.models.sales.requests.at(-1)!.systemInstructions);
    expect(instructions).toContain(
      `cotizacion_en_curso: order_id ${lastOrder(h).order_id}, quote_id ${lastOrder(h).quote_id}`,
    );
  });
});

describe('P-WA end to end through the worker (link → decline → sales → verified e-mail → QR → paid in ≤ 12 customer turns)', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const T = 'thr_wa-e2e';
  const EMAIL = 'ana.perez@example.com';

  it('one agent per turn, e-mail code before the quote, quote and QR by template, paid; no held message and no escalation', async () => {
    const order = () => lastOrder(h);
    h = await createHarness({
      sim: { strictLeads: true },
      scripts: {
        attention: [
          step(call('create_handoff_link', { thread_id: T, reason: 'purchase' })),
          () => [
            say(
              `Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${h.sim.handoffs[0]!.url} (el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.`,
            ),
          ],
        ],
        sales: [
          // decline → domain, users and e-mail in one question
          step(
            say(
              'Perfecto, seguimos por aquí. ¿Cuál es tu dominio, cuántos usuarios necesitas y cuál es tu correo? A ese correo te mando un código de 6 dígitos para confirmar que es tuyo.',
            ),
          ),
          // domain + users + e-mail → eligibility, prices, one read-back
          step(call('log_interaction', { lead_id: 'lead_wa-I', summary: 'dominio, usuarios y correo' })),
          step(call('check_eligibility', { product_type: 'workspace', facts: { domain: 'miempresa.com' } })),
          step(call('get_prices', { product_type: 'workspace' })),
          step(say(`Anoto: dominio miempresa.com, 10 usuarios y tu correo ${EMAIL}. ¿Es correcto?`)),
          // yes → the code goes to the e-mail (never to the model)
          step(call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL })),
          step(say(EMAIL_CODE_SENT_ES)),
          // the customer types the code → verify, quote, summary and conditions in the same turn
          () => [call('verify_contact_code', { lead_id: LEAD, code: h.sim.lastContactCode(EMAIL)! })],
          step(call('create_quote', QUOTE)),
          () => [quoteSummary(h, T)],
          // the terms step: the fixed links message, no policy summary (owner request, 17 Dec 2026)
          step(say(TERMS_REPLY)),
          // acceptance → admin data question
          () => [call('accept_quote_terms', { order_id: order().order_id, quote_id: order().quote_id })],
          step(
            say('Ahora necesito los datos del administrador: su correo @miempresa.com, nombre y apellido.'),
          ),
          step(
            say(
              'Anoto: dominio miempresa.com, administrador Ana Pérez, correo admin@miempresa.com. ¿Es correcto?',
            ),
          ),
          () => [
            call('confirm_provisioning_data', {
              order_id: order().order_id,
              values: {
                domain: 'miempresa.com',
                adminEmail: 'admin@miempresa.com',
                adminFirstName: 'Ana',
                adminLastName: 'Pérez',
              },
              read_back_values: {
                domain: 'miempresa.com',
                adminEmail: 'admin@miempresa.com',
                adminFirstName: 'Ana',
                adminLastName: 'Pérez',
              },
            }),
          ],
          step(
            say(
              `¿Con factura o sin factura? Te enviaremos la confirmación del pago y de tu licencia a ${EMAIL}. ¿Usamos este número de WhatsApp como celular de contacto?`,
            ),
          ),
          () => [call('set_billing_details', { order_id: order().order_id, invoice_requested: false })],
          // the verified e-mail and the WhatsApp number of the conversation (no code)
          () => [
            call('set_contact_details', {
              order_id: order().order_id,
              contact_email: EMAIL,
              use_whatsapp_number: true,
              customer_confirmed: true,
            }),
          ],
          // step 9b: the discount question as its own message; never issue_charge in the contact turn
          step(say(DISCOUNT_CODE_QUESTION)),
          // «no» → decline_discount_code, then the QR
          () => [call('decline_discount_code', { quote_id: order().quote_id })],
          () => [call('issue_charge', { quote_id: order().quote_id })],
          () => [
            call('send_message', {
              lead_id: LEAD,
              thread_id: T,
              kind: 'transactional',
              template_id: 'charge_qr_link',
              order_id: order().order_id,
            }),
          ],
          step(say('Cuando pagues, escríbeme "ya pagué" y te confirmo.')),
          // «ya pagué» → only get_order_status says it is paid
          () => [call('get_order_status', { order_id: order().order_id })],
          step(
            say(
              '¡Gracias! Tu pago está confirmado. Te avisaremos por correo cuando tu licencia quede lista.',
            ),
          ),
        ],
      },
    });
    const worker = new Worker({
      settings: {
        agentsEnabled: true,
        pollSeconds: 1,
        idlePollSeconds: 1,
        maxItemsPerCycle: 10,
        jobsCheckMinutes: 0,
      },
      openSession: async () => orchestratorSession(h.orchestrator),
      ledger: new MemoryLedgerStore(),
      logger: createLogger('error', () => {}),
      sleep: async () => {},
      random: () => 1,
    });
    const customer: Array<string | (() => string)> = [
      'Hola, quiero Google Workspace para mi empresa',
      'prefiero seguir por aquí por WhatsApp',
      `miempresa.com, 10 usuarios, ${EMAIL}`,
      'Sí',
      // The customer reads the code in their inbox and types it with a space.
      () => `${h.sim.lastContactCode(EMAIL)!.slice(0, 3)} ${h.sim.lastContactCode(EMAIL)!.slice(3)}`,
      'Sí, acepto',
      'admin@miempresa.com, Ana Pérez',
      'Sí, es correcto',
      'Sin factura. Sí, este número',
      'No, no tengo',
      () => {
        h.sim.simulatePayment(order().order_id);
        return 'ya pagué';
      },
    ];
    const actors: string[][] = [];
    const turnTools: string[][] = [];
    for (const msg of customer) {
      const text = typeof msg === 'string' ? msg : msg();
      const before = h.sim.calls.length;
      const modelCalls = { attention: h.models.attention.calls, sales: h.models.sales.calls };
      h.sim.simulateInbound(T, LEAD, text);
      expect(await worker.runOnce()).toMatchObject({ processed: 1, failed: 0 });
      actors.push((['attention', 'sales'] as const).filter((r) => h.models[r].calls > modelCalls[r]));
      // Every customer turn got an answer, and no code fallback replaced it.
      expect(h.sim.threads.get(T)!.messages.at(-1)!.direction).toBe('outbound');
      expect(h.sim.calls.slice(before).map((c) => c.tool)).not.toContain('escalate_to_human');
      turnTools.push(h.sim.calls.slice(before).map((c) => c.tool));
    }
    expect(customer.length).toBeLessThanOrEqual(12);
    // Exactly one agent per turn: attention only for the link, sales afterwards.
    expect(actors).toEqual([['attention'], ...customer.slice(1).map(() => ['sales'])]);

    const delivered = h.sim.delivered(T);
    expect(delivered[0]).toContain(h.sim.handoffs[0]!.url);
    expect(delivered).toContain(EMAIL_CODE_SENT_ES);
    expect(delivered).toContainEqual(expect.stringMatching(/^Resumen de tu cotización: 10 usuario\(s\)/));
    // The terms step reached the customer word for word (links included), not held by any filter.
    expect(delivered).toContain(TERMS_REPLY);
    // Step 9b: the question went out on its own after the contact turn, which issued no QR; the «no» was recorded.
    const contactTurn = turnTools.findIndex((t) => t.includes('set_contact_details'));
    expect(turnTools[contactTurn]).not.toContain('issue_charge');
    expect(turnTools[contactTurn + 1]).toEqual(
      expect.arrayContaining(['decline_discount_code', 'issue_charge']),
    );
    expect(delivered).toContain(DISCOUNT_CODE_QUESTION);
    expect(delivered.indexOf(DISCOUNT_CODE_QUESTION)).toBeLessThan(
      delivered.findIndex((m) => m.includes('Tu QR de pago')),
    );
    expect(delivered).toContainEqual(expect.stringContaining('Tu QR de pago'));
    expect(delivered.at(-1)).toMatch(/Tu pago está confirmado/);
    // Free text never carried amounts; nothing held; nobody escalated; no not_found.
    expect(h.sim.held).toEqual([]);
    expect(h.sim.boardTasks).toEqual([]);
    expect(h.sim.toolOrder()).not.toContain('escalate_to_human');
    expect(JSON.stringify(h.models.sales.requests.map(inputText))).not.toContain('not_found');
    const salesTools = h.sim
      .toolOrder('sales')
      .filter((t) => t !== 'send_message' && t !== 'log_interaction');
    expect(salesTools).toEqual([
      'check_eligibility',
      'get_prices',
      'send_contact_code',
      'verify_contact_code',
      'create_quote',
      'accept_quote_terms',
      'confirm_provisioning_data',
      'set_billing_details',
      'set_contact_details',
      'decline_discount_code',
      'issue_charge',
      'get_order_status',
    ]);
    // The model saw the code only as the customer typed it (joined), never in a tool result.
    const code = h.sim.lastContactCode(EMAIL)!;
    const results = h.models.sales.requests
      .flatMap((r) => (Array.isArray(r.input) ? r.input : []))
      .filter((i) => (i as { type?: string }).type === 'function_call_result');
    expect(JSON.stringify(results)).not.toContain(code);
    expect(order()).toMatchObject({
      termsAccepted: true,
      state: 'paid',
      paid: true,
      billing: { invoice: false },
      contactEmail: EMAIL,
      phoneSource: 'whatsapp',
      discountStep: 'declined',
    });
  });
});

describe('discount question gate (platform, 17 Dec 2026): issue_charge right after the contact', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const T = 'thr_wa-disc';
  const ADMIN = {
    domain: 'miempresa.com',
    adminEmail: 'admin@miempresa.com',
    adminFirstName: 'Ana',
    adminLastName: 'Pérez',
  };

  it('discount_step_required reaches sales as a tool error: it asks the question word for word, waits, declines, then the QR', async () => {
    const order = () => lastOrder(h);
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: {
        sales: [
          step(call('create_quote', QUOTE)),
          () => [
            call('confirm_provisioning_data', {
              order_id: order().order_id,
              values: ADMIN,
              read_back_values: ADMIN,
            }),
          ],
          () => [call('set_billing_details', { order_id: order().order_id, invoice_requested: false })],
          () => [
            call('set_contact_details', {
              order_id: order().order_id,
              contact_email: 'ana@example.com',
              use_whatsapp_number: true,
              customer_confirmed: true,
            }),
          ],
          // the 17 Dec 2026 run: the QR asked for in the same turn as the contact
          () => [call('issue_charge', { quote_id: order().quote_id })],
          step(say(DISCOUNT_CODE_QUESTION)),
          () => [call('decline_discount_code', { quote_id: order().quote_id })],
          () => [call('issue_charge', { quote_id: order().quote_id })],
          () => [
            call('send_message', {
              lead_id: LEAD,
              thread_id: T,
              kind: 'transactional',
              template_id: 'charge_qr_link',
              order_id: order().order_id,
            }),
          ],
          step(say('Cuando pagues, escríbeme "ya pagué" y te confirmo.')),
        ],
      },
    });
    await seed(h, 'wa-disc', 'sales');
    const turn = (text: string) => {
      h.sim.simulateInbound(T, LEAD, text);
      return h.orchestrator.runTurn({
        conversationId: 'wa-disc',
        channel: 'whatsapp',
        leadId: LEAD,
        threadId: T,
        text,
      });
    };

    const first = await turn('Sin factura. Sí, este número, admin@miempresa.com Ana Pérez');
    expect(first.status).toBe('completed');
    expect(first.reply).toBe(DISCOUNT_CODE_QUESTION);
    const refused = inputText(h.models.sales.requests[5]!);
    expect(refused).toContain('discount_step_required');
    expect(refused).toContain('decline_discount_code');
    expect(order().state).toBe('quoted'); // nothing charged

    const second = await turn('No, gracias');
    expect(second.status).toBe('completed');
    expect(h.sim.toolOrder('sales').filter((t) => t !== 'send_message')).toEqual([
      'create_quote',
      'confirm_provisioning_data',
      'set_billing_details',
      'set_contact_details',
      'issue_charge',
      'decline_discount_code',
      'issue_charge',
    ]);
    expect(order()).toMatchObject({ state: 'charge_issued', discountStep: 'declined' });
    expect(h.sim.delivered(T)).toContainEqual(expect.stringContaining('Tu QR de pago'));
    expect(h.sim.boardTasks).toEqual([]);
    expect(h.sim.held).toEqual([]);
  });

  it('the simulator settles the question with apply / remove / decline like the platform', async () => {
    h = await createHarness({ sim: { contactVerification: false, discountCodes: ['SIM-DEMO-01'] } });
    const { unwrapToolResult } = await import('../src/worker/platform.js');
    const run = async (tool: string, args: Record<string, unknown>) =>
      unwrapToolResult(tool, await h.orchestrator.callTool('sales', tool, args));
    await run('create_quote', QUOTE);
    const quote_id = lastOrder(h).quote_id;
    await expect(run('apply_discount_code', { quote_id, code: 'OTRO' })).rejects.toThrow(
      /discount_code_invalid/,
    );
    expect(lastOrder(h).discountStep).toBeUndefined();
    expect(await run('apply_discount_code', { quote_id, code: 'sim demo 01' })).toMatchObject({
      applied: true,
      discount_step: 'applied',
    });
    // A «no» never drops an applied code (that is remove_discount_code).
    expect(await run('decline_discount_code', { quote_id })).toMatchObject({
      declined: false,
      discount_step: 'applied',
    });
    expect(await run('remove_discount_code', { quote_id })).toMatchObject({
      removed: true,
      discount_step: 'declined',
    });
    expect(await run('decline_discount_code', { quote_id })).toMatchObject({
      declined: true,
      discount_step: 'declined',
    });
  });
});
