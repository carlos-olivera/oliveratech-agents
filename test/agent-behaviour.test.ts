import type { ModelRequest } from '@openai/agents';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolEvidence } from '../src/agents/context.js';
import { PROMPTS } from '../src/agents/prompts.js';
import { unbackedHandoffLink } from '../src/guardrails/detectors.js';
import { GUARDRAIL, QUOTE_FIRST_MESSAGE } from '../src/guardrails/index.js';
import { normalizeDomain, normalizeToolArgs } from '../src/mcp/normalize.js';
import { HANDOFF_LINK_CORRECTION, REPLIES } from '../src/orchestrator.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

/** Fixes found in live WhatsApp runs: (a) link placeholders, (b) quote before provisioning, (c) tool input. */

const PLACEHOLDER =
  'Para cotizar y confirmar tus datos con seguridad, sigue aquí: _enlace personal que te compartirá el sistema_ ' +
  '(vale 24 horas). Si prefieres, también te atiendo por aquí.';
const NO_LINK_OFFER = 'No pude generar el enlace a la web en este momento. ¿Seguimos por aquí por WhatsApp?';

const linkEv = (url: string): ToolEvidence => ({
  tool: 'create_handoff_link',
  text: JSON.stringify({ ok: true, data: { handoff_id: 'hof_1', url, expires_at: '2026-12-07T12:00:00Z' } }),
});
const URL = 'https://www.oliveratech.com/?h=sim-handoff-1';

/** Everything the model was sent in a request (tool results included), as text. */
const inputText = (req: ModelRequest) => JSON.stringify(req.input);
const lastOrderId = (h: Harness) => [...h.sim.orders.keys()].at(-1)!;
const ADMIN = {
  domain: 'miempresa.com',
  adminEmail: 'admin@miempresa.com',
  adminFirstName: 'Ana',
  adminLastName: 'Pérez',
};
const confirmArgs = (orderId: string, values: Record<string, string> = ADMIN) => ({
  order_id: orderId,
  values,
  read_back_values: values,
});
const quoteArgs = {
  lead_id: 'lead_wa-1',
  product_type: 'workspace',
  sku: 'demo-starter',
  quantity: 3,
  facts: { domain: 'miempresa.com' },
};

describe('(a) handoff link detector', () => {
  it('flags link wording without the URL create_handoff_link returned', () => {
    for (const text of [
      PLACEHOLDER,
      'Sigue aquí: <url>',
      'Continúa en este enlace: [enlace]',
      'Te envío el enlace para seguir en la web.',
      'El sistema te compartirá un link en unos minutos.',
      'Link: {url}',
    ])
      expect(unbackedHandoffLink(text, []), text).not.toHaveLength(0);
  });

  it('passes a reply carrying the exact URL from the tool, and replies that announce no link', () => {
    expect(
      unbackedHandoffLink(`Para cotizar, sigue aquí: ${URL} (el enlace es personal).`, [linkEv(URL)]),
    ).toEqual([]);
    for (const text of [
      NO_LINK_OFFER,
      'Te sigo atendiendo por aquí. ¿Cuántas licencias necesitas?',
      'Puedes usar el enlace que te envié antes.',
      'Te envío el link de pago por la plantilla del QR.',
    ])
      expect(unbackedHandoffLink(text, []), text).toEqual([]);
  });

  it('flags a handoff URL that no tool returned (invented or altered)', () => {
    expect(unbackedHandoffLink(`Sigue aquí: ${URL}`, [])).not.toHaveLength(0);
    expect(
      unbackedHandoffLink('Sigue aquí: https://www.oliveratech.com/?h=otro-token-9', [linkEv(URL)]).map(
        (v) => v.kind,
      ),
    ).toContain('foreign_handoff_url');
  });
});

describe('(a) handoff link guardrail in WhatsApp runs', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const wa = (conversationId: string, threadId: string, text: string) =>
    h.orchestrator.runTurn({ conversationId, channel: 'whatsapp', leadId: 'lead_wa-1', threadId, text });

  it('placeholder twice: one re-prompt, then the fixed "seguimos por aquí" reply; no human escalation', async () => {
    h = await createHarness({ scripts: { attention: [step(say(PLACEHOLDER)), step(say(PLACEHOLDER))] } });
    h.sim.simulateInbound('thr_wa-a1', 'lead_wa-1', 'Quiero cotizar 3 licencias');
    const r = await wa('wa-a1', 'thr_wa-a1', 'Quiero cotizar 3 licencias');

    expect(r).toMatchObject({
      status: 'completed',
      reply: REPLIES.handoffLinkUnavailable,
      detail: GUARDRAIL.handoffLinkRequiresTool,
    });
    expect(h.models.attention.calls).toBe(2);
    expect(inputText(h.models.attention.requests[1]!)).toContain('NOTA DEL SISTEMA');
    // The blocked reply is not part of what the retry sees.
    expect(inputText(h.models.attention.requests[1]!)).not.toContain('te compartirá el sistema');
    expect(h.sim.boardTasks).toEqual([]);
    expect(h.sim.calls.some((c) => c.tool === 'escalate_to_human')).toBe(false);
    const saved = await h.conversations.get('wa-a1');
    expect(JSON.stringify(saved!.history)).toContain(REPLIES.handoffLinkUnavailable);
  });

  it('placeholder, then the re-prompted agent calls create_handoff_link and pastes the real URL', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(say(PLACEHOLDER)),
          step(call('create_handoff_link', { thread_id: 'thr_wa-a2', reason: 'quote' })),
          () => [
            say(`Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${h.sim.handoffs[0]!.url}`),
          ],
        ],
      },
    });
    h.sim.simulateInbound('thr_wa-a2', 'lead_wa-1', 'Quiero comprar');
    const r = await wa('wa-a2', 'thr_wa-a2', 'Quiero comprar');

    expect(r.status).toBe('completed');
    expect(r.reply).toContain(h.sim.handoffs[0]!.url);
    expect(r.handoffLinkSent).toBe(true);
    expect(h.sim.handoffs).toHaveLength(1);
    expect(h.sim.boardTasks).toEqual([]);
    const saved = await h.conversations.get('wa-a2');
    expect(JSON.stringify(saved!.history)).not.toContain(HANDOFF_LINK_CORRECTION);
  });

  it('a real URL from create_handoff_link passes on the first try', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(call('create_handoff_link', { thread_id: 'thr_wa-a3', reason: 'quote' })),
          () => [say(`Sigue aquí: ${h.sim.handoffs[0]!.url} (el enlace es personal).`)],
        ],
      },
    });
    h.sim.simulateInbound('thr_wa-a3', 'lead_wa-1', 'Quiero cotizar');
    const r = await wa('wa-a3', 'thr_wa-a3', 'Quiero cotizar');
    expect(r).toMatchObject({ status: 'completed', handoffLinkSent: true });
    expect(h.models.attention.calls).toBe(2);
  });

  it('tool failure: the agent offers to continue on WhatsApp and then transfers to sales', async () => {
    h = await createHarness({
      scripts: {
        // The thread is unknown to the platform: create_handoff_link fails with not_found.
        attention: [
          step(call('create_handoff_link', { thread_id: 'thr_wa-a4', reason: 'quote' })),
          step(say(NO_LINK_OFFER)),
          step(call('transfer_to_sales')),
        ],
        sales: [step(say('¡Perfecto! ¿Para qué dominio son las licencias?'))],
      },
    });
    const first = await wa('wa-a4', 'thr_wa-a4', 'Quiero cotizar');
    expect(first).toMatchObject({ status: 'completed', reply: NO_LINK_OFFER });
    expect(first.handoffLinkSent).toBeUndefined();
    expect(inputText(h.models.attention.requests[1]!)).toContain('not_found');

    const second = await wa('wa-a4', 'thr_wa-a4', 'Sí, sigamos por aquí');
    expect(second).toMatchObject({ status: 'completed', agent: 'sales' });
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('only applies to WhatsApp', async () => {
    h = await createHarness({ scripts: { attention: [step(say('Link: [enlace]'))] } });
    const r = await h.orchestrator.runTurn({
      conversationId: 'web-a5',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
      text: 'Hola',
    });
    expect(r.status).toBe('completed');
  });
});

describe('(b) quote before provisioning data', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const wa = (conversationId: string, text: string) =>
    h.orchestrator.runTurn({
      conversationId,
      channel: 'whatsapp',
      leadId: 'lead_wa-1',
      threadId: 'thr_wa-b',
      text,
    });

  it('confirm_provisioning_data before create_quote is refused client-side and the agent recovers', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('confirm_provisioning_data', confirmArgs('ord_inventado-1'))),
          step(call('check_eligibility', { product_type: 'workspace', facts: { domain: 'miempresa.com' } })),
          step(call('create_quote', quoteArgs)),
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h)))],
          step(
            say('Listo, anoté el dominio y el administrador. Ahora, ¿a nombre de quién emitimos la factura?'),
          ),
        ],
      },
    });
    const r = await wa('wa-b1', 'Dominio miempresa.com, admin admin@miempresa.com');

    expect(r.status).toBe('completed');
    // The refusal reached the model as a tool result telling it to quote first.
    expect(inputText(h.models.sales.requests[1]!)).toContain(
      JSON.stringify(QUOTE_FIRST_MESSAGE).slice(1, 60),
    );
    const confirms = h.sim.calls.filter((c) => c.tool === 'confirm_provisioning_data');
    expect(confirms.map((c) => c.args.order_id)).toEqual([lastOrderId(h)]);
    expect(h.sim.calls.map((c) => c.tool)).not.toContain('escalate_to_human');
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('an order quoted in an earlier turn is known in the next one', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('create_quote', quoteArgs)),
          step(say('Te envié la cotización. ¿Cuál será el correo del administrador?')),
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h)))],
          step(say('Anotado. ¿A nombre de quién emitimos la factura?')),
        ],
      },
    });
    await wa('wa-b2', 'Quiero 3 licencias para miempresa.com');
    const r = await wa('wa-b2', 'admin@miempresa.com, sí es correcto');
    expect(r.status).toBe('completed');
    expect(h.sim.calls.filter((c) => c.tool === 'confirm_provisioning_data')).toHaveLength(1);
  });

  it('not_found from the platform is recovered by quoting again, never escalated', async () => {
    let gone = '';
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('create_quote', quoteArgs)),
          step(say('Te envié la cotización. ¿Cuál será el correo del administrador?')),
          () => [call('confirm_provisioning_data', confirmArgs(gone))],
          step(call('create_quote', quoteArgs)),
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h)))],
          step(say('Anotado. ¿A nombre de quién emitimos la factura?')),
        ],
      },
    });
    await wa('wa-b3', 'Quiero 3 licencias para miempresa.com');
    gone = lastOrderId(h);
    h.sim.orders.delete(gone); // the platform no longer has that order
    const r = await wa('wa-b3', 'admin@miempresa.com, sí es correcto');

    expect(r.status).toBe('completed');
    expect(inputText(h.models.sales.requests[3]!)).toContain('not_found');
    const confirms = h.sim.calls.filter((c) => c.tool === 'confirm_provisioning_data');
    expect(confirms).toHaveLength(2);
    expect(h.sim.calls.map((c) => c.tool)).not.toContain('escalate_to_human');
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('the sales prompt carries the ordered checklist and the not_found rule', () => {
    const sales = PROMPTS.sales;
    const order = [
      'check_eligibility →',
      'create_quote →',
      'accept_quote_terms',
      'confirm_provisioning_data',
      'set_billing_details',
      'set_contact_details',
      'issue_charge.',
    ].map((t) => sales.indexOf(t, sales.indexOf('ORDEN OBLIGATORIO')));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sales).toContain('nunca\n  escalate_to_human por un not_found');
    expect(sales).toContain(
      'Nunca llames confirm_provisioning_data sin el order_id que devolvió create_quote',
    );
  });
});

describe('(b) workspace administrator data (domain, e-mail, first and last name)', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const wa = (conversationId: string, text: string) =>
    h.orchestrator.runTurn({
      conversationId,
      channel: 'whatsapp',
      leadId: 'lead_wa-1',
      threadId: 'thr_wa-c',
      text,
    });
  const MISSING_NAMES =
    'Para crear la cuenta de administrador de tu Google Workspace necesito el nombre del administrador y el apellido del administrador.';
  const MISSING_ALL =
    'Para crear la cuenta de administrador de tu Google Workspace necesito el correo del administrador, el nombre del administrador y el apellido del administrador.';
  const { adminFirstName: _f, adminLastName: _l, ...withoutNames } = ADMIN;

  it('the simulator refuses confirm_provisioning_data without first/last name, like the platform', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('create_quote', quoteArgs)),
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h), withoutNames))],
          step(say(MISSING_NAMES)),
        ],
      },
    });
    const r = await wa('wa-c1', 'Admin admin@miempresa.com, sí es correcto');

    expect(r.status).toBe('completed');
    const sent = inputText(h.models.sales.requests[2]!);
    expect(sent).toContain('workspace_admin_data_missing');
    expect(sent).toContain(JSON.stringify(JSON.stringify(MISSING_NAMES)).slice(1, -1));
    expect(h.sim.orders.get(lastOrderId(h))!.admin).toBeUndefined();
    expect(r.reply).toContain(MISSING_NAMES);
  });

  it('confirm with all four keys is stored; read-back mismatch and foreign e-mail are refused', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('create_quote', quoteArgs)),
          () => [
            call('confirm_provisioning_data', {
              ...confirmArgs(lastOrderId(h)),
              read_back_values: { ...ADMIN, adminLastName: 'Peres' },
            }),
          ],
          () => [
            call(
              'confirm_provisioning_data',
              confirmArgs(lastOrderId(h), { ...ADMIN, adminEmail: 'ana@gmail.com' }),
            ),
          ],
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h)))],
          step(say('Anotado. ¿A nombre de quién emitimos la factura?')),
        ],
      },
    });
    const r = await wa('wa-c2', 'Ana Pérez, admin@miempresa.com, sí es correcto');

    expect(r.status).toBe('completed');
    expect(inputText(h.models.sales.requests[2]!)).toContain('readback_mismatch');
    expect(inputText(h.models.sales.requests[3]!)).toContain('admin_email_must_belong_to_domain');
    expect(h.sim.orders.get(lastOrderId(h))!.admin).toEqual({
      email: 'admin@miempresa.com',
      firstName: 'Ana',
      lastName: 'Pérez',
    });
  });

  it('issue_charge refused with workspace_admin_data_missing: ask verbatim, confirm, retry the same quote, never escalate', async () => {
    const quoteId = () => h.sim.orders.get(lastOrderId(h))!.quote_id;
    h = await createHarness({
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('create_quote', quoteArgs)),
          () => [call('issue_charge', { quote_id: quoteId() })],
          step(say(MISSING_ALL)),
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h)))],
          () => [call('issue_charge', { quote_id: quoteId() })],
          step(say('Listo, te envío el QR. Cuando pagues, escríbeme "ya pagué" y te confirmo.')),
        ],
      },
    });
    const first = await wa('wa-c3', 'Quiero pagar las 3 licencias de miempresa.com');
    expect(first.reply).toContain(MISSING_ALL);
    expect(inputText(h.models.sales.requests[2]!)).toContain('workspace_admin_data_missing');

    const r = await wa('wa-c3', 'Ana Pérez, admin@miempresa.com, sí es correcto');
    expect(r.status).toBe('completed');
    const charges = h.sim.calls.filter((c) => c.tool === 'issue_charge');
    expect(charges.map((c) => c.args.quote_id)).toEqual([quoteId(), quoteId()]);
    expect(inputText(h.models.sales.requests.at(-1)!)).toContain('charge_issued');
    expect(h.sim.calls.map((c) => c.tool)).not.toContain('escalate_to_human');
    expect(h.sim.boardTasks).toEqual([]);
  });
});

describe('(c) check_eligibility / get_prices input', () => {
  it('normalises domains', () => {
    expect(normalizeDomain('  https://www.MiEmpresa.com/contacto?x=1 ')).toBe('miempresa.com');
    expect(normalizeDomain('MiEmpresa.com.bo.')).toBe('miempresa.com.bo');
    expect(normalizeDomain('http://miempresa.com:8080')).toBe('miempresa.com');
    expect(normalizeDomain('admin@miempresa.com')).toBe('miempresa.com');
    expect(normalizeDomain('mi empresa')).toBeNull();
    expect(normalizeDomain('')).toBeNull();
    expect(normalizeDomain(42)).toBeNull();
  });

  it('check_eligibility: default product_type, domain moved into facts, extra facts dropped', () => {
    expect(normalizeToolArgs('check_eligibility', { domain: 'https://www.MiEmpresa.com/' })).toEqual({
      ok: true,
      args: { product_type: 'workspace', facts: { domain: 'miempresa.com' } },
    });
    expect(
      normalizeToolArgs('check_eligibility', {
        product_type: 'Google Workspace',
        facts: { dominio: 'miempresa.com', users: 3 },
      }),
    ).toEqual({ ok: true, args: { product_type: 'workspace', facts: { domain: 'miempresa.com' } } });
  });

  it('check_eligibility: missing or invalid domain is a clear invalid_input error', () => {
    const missing = normalizeToolArgs('check_eligibility', { product_type: 'workspace' });
    expect(missing).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(!missing.ok && missing.message).toContain('Falta facts.domain');
    expect(!missing.ok && missing.message).toContain(
      '{"product_type":"workspace","facts":{"domain":"miempresa.com"}}',
    );
    expect(normalizeToolArgs('check_eligibility', { facts: { domain: 'no es dominio' } })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
  });

  it('get_prices: default product_type, platform keys only, numeric strings coerced', () => {
    expect(normalizeToolArgs('get_prices', {})).toEqual({ ok: true, args: { product_type: 'workspace' } });
    expect(
      normalizeToolArgs('get_prices', {
        product_type: 'workspace',
        domain: 'x.com',
        quantity: '3',
        sku: ' Demo-Starter ',
      }),
    ).toEqual({ ok: true, args: { product_type: 'workspace', quantity: 3, sku: 'demo-starter' } });
    expect(normalizeToolArgs('get_prices', { product_type: '¿?' })).toMatchObject({ ok: false });
  });

  it('other tools pass through untouched', () => {
    expect(normalizeToolArgs('get_order_status', { order_id: 'ord_x' })).toEqual({
      ok: true,
      args: { order_id: 'ord_x' },
    });
  });

  describe('in a run', () => {
    let h: Harness;
    afterEach(async () => h?.orchestrator.close());

    it('the platform receives the normalised shape; a missing domain never reaches it', async () => {
      h = await createHarness({
        scripts: {
          attention: [
            step(call('check_eligibility', { product_type: 'workspace' })),
            step(call('check_eligibility', { domain: 'https://www.MiEmpresa.com./' })),
            step(call('get_prices', { product_type: 'Workspace', domain: 'miempresa.com' })),
            step(
              say('Ese dominio puede contratar Google Workspace con nosotros. ¿Cuántas licencias necesitas?'),
            ),
          ],
        },
      });
      const r = await h.orchestrator.runTurn({
        conversationId: 'c-1',
        channel: 'whatsapp',
        leadId: 'lead_wa-1',
        threadId: 'thr_wa-c1',
        text: 'Mi dominio es https://www.MiEmpresa.com',
      });
      expect(r.status).toBe('completed');
      expect(inputText(h.models.attention.requests[1]!)).toContain('invalid_input');
      expect(inputText(h.models.attention.requests[1]!)).toContain('Falta facts.domain');
      expect(h.sim.calls.filter((c) => c.tool !== 'escalate_to_human')).toEqual([
        {
          role: 'attention',
          tool: 'check_eligibility',
          args: { product_type: 'workspace', facts: { domain: 'miempresa.com' } },
        },
        { role: 'attention', tool: 'get_prices', args: { product_type: 'workspace' } },
      ]);
    });
  });

  it('prompts give the exact argument shape', () => {
    for (const role of ['attention', 'sales'] as const) {
      expect(PROMPTS[role]).toContain('{"product_type":"workspace","facts":{"domain":"miempresa.com"}}');
      expect(PROMPTS[role]).toContain('get_prices: {"product_type":"workspace"}');
    }
  });
});
