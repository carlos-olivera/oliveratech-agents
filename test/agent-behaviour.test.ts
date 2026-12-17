import type { ModelRequest } from '@openai/agents';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolEvidence } from '../src/agents/context.js';
import { PROMPTS } from '../src/agents/prompts.js';
import { decideWaRoute, declinesWebLink, hasPurchaseIntent } from '../src/agents/routing.js';
import {
  templatePlaceholder,
  unbackedHandoffLink,
  unbackedHumanHandover,
} from '../src/guardrails/detectors.js';
import {
  GUARDRAIL,
  LINK_BEFORE_QUALIFYING_MESSAGE,
  QUOTE_FIRST_MESSAGE,
  SEND_HUMAN_CLAIM_MESSAGE,
  SEND_LINK_FIRST_MESSAGE,
} from '../src/guardrails/index.js';
import { normalizeDomain, normalizeToolArgs } from '../src/mcp/normalize.js';
import { minimizeForModel } from '../src/observability/redact.js';
import {
  HANDOFF_LINK_CORRECTION,
  HANDOFF_LINK_FIRST_CORRECTION,
  HUMAN_CLAIM_CORRECTION,
  REPLIES,
} from '../src/orchestrator.js';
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

/**
 * WhatsApp turn of a conversation that sales already owns: the web link went out, the customer declined it
 * and the decline turn started with sales (lastAgent=sales), so later turns start with sales too.
 */
async function salesTurn(h: Harness, o: { conversationId: string; threadId: string; text: string }) {
  if (!(await h.conversations.get(o.conversationId)))
    await h.conversations.save({
      id: o.conversationId,
      history: [],
      lastAgent: 'sales',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });
  return h.orchestrator.runTurn({
    conversationId: o.conversationId,
    channel: 'whatsapp',
    leadId: 'lead_wa-1',
    threadId: o.threadId,
    handoffLinkRecent: true,
    text: o.text,
  });
}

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
  // A web link already went out and the customer declined it: sales owns the conversation (lastAgent).
  const wa = (conversationId: string, text: string) =>
    salesTurn(h, { conversationId, threadId: 'thr_wa-b', text });

  it('confirm_provisioning_data before create_quote is refused client-side and the agent recovers', async () => {
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: {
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
      sim: { contactVerification: false },
      scripts: {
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
      sim: { contactVerification: false },
      scripts: {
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
      'template_id=quote_summary',
      'accept_quote_terms',
      'confirm_provisioning_data',
      'set_billing_details',
      'set_contact_details',
      'issue_charge →',
      'template_id=charge_qr_link',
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
  // A web link already went out and the customer declined it: sales owns the conversation (lastAgent).
  const wa = (conversationId: string, text: string) =>
    salesTurn(h, { conversationId, threadId: 'thr_wa-c', text });
  const MISSING_NAMES =
    'Para crear la cuenta de administrador de tu Google Workspace necesito el nombre del administrador y el apellido del administrador.';
  const MISSING_ALL =
    'Para crear la cuenta de administrador de tu Google Workspace necesito el correo del administrador, el nombre del administrador y el apellido del administrador.';
  const { adminFirstName: _f, adminLastName: _l, ...withoutNames } = ADMIN;

  it('the simulator refuses confirm_provisioning_data without first/last name, like the platform', async () => {
    h = await createHarness({
      sim: { contactVerification: false },
      scripts: {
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
      sim: { contactVerification: false },
      scripts: {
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
              confirmArgs(lastOrderId(h), { ...ADMIN, adminEmail: 'ana@example.com' }),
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
      // The discount question (step 9b) is covered in wa-sales-flow; here the platform before that gate.
      sim: { contactVerification: false, discountStep: false },
      scripts: {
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

// ------------------------------------------------------------------ T3 follow-up (P-WA 0/3)

const instructions = (req: ModelRequest) => String(req.systemInstructions ?? '');
/** JSON-escaped fragment, to look for a text inside a serialized model request. */
const inJson = (text: string) => JSON.stringify(text).slice(1, 40);
const T3_PLACEHOLDER =
  'Para cotizar y confirmar tus datos con seguridad, sigue aquí: {{url}} (el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.';
const T3_NO_URL = 'Perfecto, sigamos por la web (el enlace es personal y vale 24 horas).';
const QUALIFY = '¡Claro! ¿Para cuántos usuarios y qué plan te interesa, anual o mensual?';
const DECLINE = 'Gracias, prefiero seguir por aquí por WhatsApp';
const linkCopy = (url: string) =>
  `Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${url} (el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, seguimos por aquí.`;

describe('(d) T3: detectors and routing decisions', () => {
  it('placeholders and the URL-less handoff copy are flagged; offers and real URLs are not', () => {
    for (const text of [T3_PLACEHOLDER, T3_NO_URL, 'Sigue aquí: <url>', 'Tu enlace: enlace pendiente'])
      expect(unbackedHandoffLink(text, []), text).not.toHaveLength(0);
    expect(templatePlaceholder(T3_PLACEHOLDER)).toBe('{{url}}');
    // A placeholder is blocked even next to the real URL.
    expect(unbackedHandoffLink(`${linkCopy(URL)} {{url}}`, [linkEv(URL)]).map((v) => v.kind)).toEqual([
      'placeholder',
    ]);
    expect(unbackedHandoffLink(linkCopy(URL), [linkEv(URL)])).toEqual([]);
  });

  it('purchase intent and declines are recognised', () => {
    expect(hasPurchaseIntent('Hola, quiero Google Workspace')).toBe(true);
    expect(hasPurchaseIntent('¿Cuánto cuesta una licencia?')).toBe(true);
    expect(hasPurchaseIntent('¿Cuál es el estado de mi pedido?')).toBe(false);
    for (const t of [DECLINE, 'Sigamos por aquí', 'no quiero abrir el link', 'mejor por WhatsApp'])
      expect(declinesWebLink(t), t).toBe(true);
    expect(declinesWebLink('Listo, ya entré a la página')).toBe(false);
  });

  it('routes: link first, one link after a pre-emptive decline, sales after a decline', () => {
    const base = { startAgent: 'attention', linkAvailable: true, linkDelivered: false, linkFailed: false };
    expect(decideWaRoute({ ...base, text: 'Hola, quiero Google Workspace' })).toBe('offer_link');
    expect(decideWaRoute({ ...base, text: DECLINE })).toBe('offer_link_after_decline');
    expect(decideWaRoute({ ...base, linkDelivered: true, text: DECLINE })).toBe('sales_after_decline');
    expect(decideWaRoute({ ...base, linkFailed: true, text: 'Sí, sigamos por aquí' })).toBe(
      'sales_after_decline',
    );
    expect(decideWaRoute({ ...base, linkDelivered: true, text: 'quiero 3 licencias' })).toBeNull();
    expect(decideWaRoute({ ...base, startAgent: 'sales', text: DECLINE })).toBeNull();
    expect(decideWaRoute({ ...base, linkAvailable: false, text: 'quiero comprar' })).toBeNull();
  });

  it('human hand-over claims need a real escalation (offers are fine)', () => {
    const stall =
      'Ya dejé tu cotización en revisión y una persona del equipo continuará contigo por este medio.';
    expect(unbackedHumanHandover(stall, [])).not.toBeNull();
    expect(
      unbackedHumanHandover(stall, [
        { tool: 'escalate_to_human', text: '{"ok":true,"data":{"task_id":"t"}}' },
      ]),
    ).toBeNull();
    expect(
      unbackedHumanHandover(
        'Volvió a fallar, disculpa. Puedo pasar tu caso a una persona del equipo para que lo revise, o puedes intentarlo más tarde con la misma cotización. ¿Qué prefieres?',
        [],
      ),
    ).toBeNull();
  });
});

describe('(d) T3: WhatsApp link first, decline → sales', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const wa = (id: string, thread: string, text: string, extra: { handoffLinkRecent?: boolean } = {}) =>
    h.orchestrator.runTurn({
      conversationId: id,
      channel: 'whatsapp',
      leadId: 'lead_wa-1',
      threadId: thread,
      text,
      ...extra,
    });
  const sendArgs = (thread: string, body: string) => ({
    lead_id: 'lead_wa-1',
    thread_id: thread,
    kind: 'reply',
    body,
  });

  it('send_message with {{url}} before create_handoff_link is blocked; the link goes out only after the tool', async () => {
    const T = 'thr_wa-d1';
    h = await createHarness({
      scripts: {
        attention: [
          step(call('send_message', sendArgs(T, T3_PLACEHOLDER))),
          step(call('create_handoff_link', { thread_id: T, reason: 'quote' })),
          () => [call('send_message', sendArgs(T, linkCopy(h.sim.handoffs[0]!.url)))],
          step(say('¿Te ayudo con algo más mientras tanto?')),
        ],
      },
    });
    h.sim.simulateInbound(T, 'lead_wa-1', 'Hola, quiero Google Workspace');
    const r = await wa('wa-d1', T, 'Hola, quiero Google Workspace');

    expect(r).toMatchObject({ status: 'completed', messageSent: true, handoffLinkSent: true });
    expect(inputText(h.models.attention.requests[1]!)).toContain(inJson(SEND_LINK_FIRST_MESSAGE));
    // What the customer received: only the real link, never the placeholder.
    expect(h.sim.delivered(T)).toEqual([linkCopy(h.sim.handoffs[0]!.url)]);
    const order = h.sim.toolOrder('attention');
    expect(order.indexOf('create_handoff_link')).toBeLessThan(order.indexOf('send_message'));
    expect(h.sim.calls.filter((c) => c.tool === 'send_message')).toHaveLength(1);
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('a send_message announcing the web without any URL is blocked too', async () => {
    const T = 'thr_wa-d2';
    h = await createHarness({
      scripts: {
        attention: [
          step(call('send_message', sendArgs(T, T3_NO_URL))),
          step(call('create_handoff_link', { thread_id: T, reason: 'quote' })),
          () => [say(linkCopy(h.sim.handoffs[0]!.url))],
        ],
      },
    });
    h.sim.simulateInbound(T, 'lead_wa-1', 'Quiero cotizar');
    const r = await wa('wa-d2', T, 'Quiero cotizar');
    expect(r.status).toBe('completed');
    expect(r.reply).toBe(linkCopy(h.sim.handoffs[0]!.url));
    expect(h.sim.delivered(T)).toEqual([]);
    expect(h.sim.calls.map((c) => c.tool)).not.toContain('send_message');
  });

  it('purchase intent: attention may not qualify; the first reply carries the real link', async () => {
    const T = 'thr_wa-d3';
    h = await createHarness({
      scripts: {
        attention: [
          step(call('check_eligibility', { product_type: 'workspace', facts: { domain: 'miempresa.com' } })),
          step(say(QUALIFY)),
          step(call('create_handoff_link', { thread_id: T, reason: 'purchase' })),
          () => [say(linkCopy(h.sim.handoffs[0]!.url))],
        ],
      },
    });
    h.sim.simulateInbound(T, 'lead_wa-1', 'Hola, quiero Google Workspace');
    const r = await wa('wa-d3', T, 'Hola, quiero Google Workspace');

    expect(instructions(h.models.attention.requests[0]!)).toContain('ruta_whatsapp: offer_link');
    expect(inputText(h.models.attention.requests[1]!)).toContain(inJson(LINK_BEFORE_QUALIFYING_MESSAGE));
    expect(inputText(h.models.attention.requests[2]!)).toContain(inJson(HANDOFF_LINK_FIRST_CORRECTION));
    expect(r).toMatchObject({ status: 'completed', handoffLinkSent: true, agent: 'attention' });
    expect(r.reply).toContain(h.sim.handoffs[0]!.url);
    expect(h.sim.calls.map((c) => c.tool)).not.toContain('check_eligibility');
    const saved = JSON.stringify((await h.conversations.get('wa-d3'))!.history);
    expect(saved).not.toContain(inJson(HANDOFF_LINK_FIRST_CORRECTION));
  });

  it('purchase intent, the model keeps qualifying: code creates the link and sends the fixed copy', async () => {
    const T = 'thr_wa-d4';
    h = await createHarness({ scripts: { attention: [step(say(QUALIFY)), step(say(QUALIFY))] } });
    h.sim.simulateInbound(T, 'lead_wa-1', 'Hola, quiero Google Workspace');
    const r = await wa('wa-d4', T, 'Hola, quiero Google Workspace');

    expect(h.sim.handoffs).toHaveLength(1);
    expect(r).toMatchObject({
      status: 'completed',
      reply: REPLIES.handoffLinkOffer(h.sim.handoffs[0]!.url),
      handoffLinkSent: true,
      detail: GUARDRAIL.handoffLinkFirst,
    });
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('decline after the link → the next turn starts with sales (attention is not called)', async () => {
    const T = 'thr_wa-d5';
    h = await createHarness({
      scripts: {
        attention: [
          step(call('create_handoff_link', { thread_id: T, reason: 'purchase' })),
          () => [say(linkCopy(h.sim.handoffs[0]!.url))],
        ],
        sales: [step(say('¡Perfecto! ¿Para qué dominio y cuántos usuarios necesitas?'))],
      },
    });
    h.sim.simulateInbound(T, 'lead_wa-1', 'Hola, quiero Google Workspace');
    await wa('wa-d5', T, 'Hola, quiero Google Workspace');
    const r = await wa('wa-d5', T, DECLINE);

    expect(r).toMatchObject({ status: 'completed', agent: 'sales' });
    expect(h.models.attention.calls).toBe(2);
    expect(instructions(h.models.sales.requests[0]!)).toContain('ruta_whatsapp: sales_after_decline');
    expect(h.sim.handoffs).toHaveLength(1);
    expect((await h.conversations.get('wa-d5'))!.lastAgent).toBe('sales');
  });

  it('pre-emptive decline → one link ("si prefieres seguimos por aquí"), the second decline → sales', async () => {
    const T = 'thr_wa-d6';
    h = await createHarness({
      scripts: {
        attention: [
          step(say('¡Claro! Te atiendo por aquí. ¿Cuántos usuarios necesitas?')),
          step(call('create_handoff_link', { thread_id: T, reason: 'purchase' })),
          () => [say(linkCopy(h.sim.handoffs[0]!.url))],
        ],
        sales: [step(say('Perfecto, seguimos por aquí. ¿Para qué dominio y cuántos usuarios?'))],
      },
    });
    const first = 'Quiero Google Workspace, pero prefiero seguir por aquí por WhatsApp';
    h.sim.simulateInbound(T, 'lead_wa-1', first);
    const r1 = await wa('wa-d6', T, first);
    expect(instructions(h.models.attention.requests[0]!)).toContain(
      'ruta_whatsapp: offer_link_after_decline',
    );
    expect(r1).toMatchObject({ status: 'completed', handoffLinkSent: true });
    expect(r1.reply).toContain('Si prefieres, seguimos por aquí');

    const r2 = await wa('wa-d6', T, 'Sí, prefiero por aquí');
    expect(r2).toMatchObject({ status: 'completed', agent: 'sales' });
    expect(h.sim.handoffs).toHaveLength(1);
    expect(h.models.attention.calls).toBe(3);
  });
});

describe('(e) T3: sales does not stall (NIT, "en revisión")', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());
  const T = 'thr_wa-e';
  const wa = (id: string, text: string) => salesTurn(h, { conversationId: id, threadId: T, text });
  const BILLING_ASK =
    '¿Con factura o sin factura? Si es con factura, pásame el NIT o CI y la razón social. Y tu correo personal para la confirmación, por favor.';
  const EXPLAIN =
    'Por seguridad no puedo leer números de documento por este chat. Puedes seguir sin factura, o escribir tu NIT tú mismo en la web (si quieres, te paso el enlace).';

  it('the NIT is redacted for the model unless sales just asked for it', () => {
    expect(minimizeForModel('NIT 1234567019')).toBe('[ID_DOC]');
    expect(minimizeForModel('mi celular 71234567')).toContain('[PHONE]');
    expect(
      minimizeForModel('Con factura, NIT 1234567019, Mi Empresa SRL', { keepDocumentNumbers: true }),
    ).toBe('Con factura, NIT 1234567019, Mi Empresa SRL');
    expect(minimizeForModel('1234567019 y +591 71234567', { keepDocumentNumbers: true })).toBe(
      '1234567019 y [PHONE]',
    );
  });

  it('after the billing question the NIT reaches sales readable and is registered', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(call('create_quote', quoteArgs)),
          step(say(BILLING_ASK)),
          () => [
            call('set_billing_details', {
              order_id: lastOrderId(h),
              document_type: 'NIT',
              document_number: '1234567019',
              legal_name: 'Mi Empresa SRL',
            }),
          ],
          step(
            say('Anoto: NIT 1234567019, razón social Mi Empresa SRL y correo ana@example.com. ¿Es correcto?'),
          ),
        ],
      },
    });
    await wa('wa-e1', 'Quiero 3 licencias para miempresa.com');
    const r = await wa('wa-e1', 'Con factura, NIT 1234567019, Mi Empresa SRL, ana@example.com');

    expect(r.status).toBe('completed');
    expect(inputText(h.models.sales.requests[2]!)).toContain('NIT 1234567019');
    expect(h.sim.orders.get(lastOrderId(h))!.billing).toEqual({
      invoice: true,
      documentNumber: '1234567019',
      legalName: 'Mi Empresa SRL',
    });
  });

  it('NIT arriving as a redaction marker: one explanation, then the sin factura path to the QR', async () => {
    const quoteId = () => h.sim.orders.get(lastOrderId(h))!.quote_id;
    h = await createHarness({
      // The discount question (step 9b) is covered in wa-sales-flow; here the platform before that gate.
      sim: { contactVerification: false, discountStep: false },
      scripts: {
        sales: [
          step(call('create_quote', quoteArgs)),
          step(say(BILLING_ASK)),
          step(say(EXPLAIN)),
          step(say('Entendido. ¿Seguimos sin factura?')),
          () => [call('set_billing_details', { order_id: lastOrderId(h), invoice_requested: false })],
          () => [
            call('set_contact_details', {
              order_id: lastOrderId(h),
              contact_email: 'ana@example.com',
              use_whatsapp_number: true,
              customer_confirmed: true,
            }),
          ],
          () => [call('confirm_provisioning_data', confirmArgs(lastOrderId(h)))],
          () => [call('issue_charge', { quote_id: quoteId() })],
          step(say('Listo, te envío el QR. Cuando pagues, escríbeme "ya pagué" y te confirmo.')),
        ],
      },
    });
    await wa('wa-e2', 'Quiero 3 licencias para miempresa.com');
    await wa('wa-e2', 'Con factura, [ID_DOC], ana@example.com');
    expect(instructions(h.models.sales.requests[2]!)).toContain('documento_factura: el NIT/CI llegó oculto');

    await wa('wa-e2', 'Es [PHONE]');
    expect(instructions(h.models.sales.requests[3]!)).toContain('NO lo pidas otra vez');

    const r = await wa('wa-e2', 'Sin factura entonces. Correo ana@example.com, sí es correcto');
    expect(r.status).toBe('completed');
    const o = h.sim.orders.get(lastOrderId(h))!;
    expect(o.billing).toEqual({ invoice: false });
    expect(o.contactEmail).toBe('ana@example.com');
    expect(inputText(h.models.sales.requests.at(-1)!)).toContain('charge_issued');
    expect(h.sim.boardTasks).toEqual([]);
    // The explanation went out once.
    const replies = JSON.stringify((await h.conversations.get('wa-e2'))!.history);
    expect(replies.split(inJson(EXPLAIN)).length - 1).toBe(1);
  });

  it('"en revisión / una persona continuará" without escalate_to_human: re-prompted, sale continues', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(call('create_quote', quoteArgs)),
          step(call('record_conversation_outcome', { intent: 'purchase', outcome: 'quoted' })),
          step(say('Ya dejé tu cotización en revisión y una persona del equipo continuará contigo.')),
          step(say('Te envié la cotización. ¿Me pasas el correo, nombre y apellido del administrador?')),
        ],
      },
    });
    const r = await wa('wa-e3', 'Quiero 3 licencias para miempresa.com');

    expect(r).toMatchObject({ status: 'completed', agent: 'sales' });
    expect(r.reply).not.toMatch(/revisi[oó]n|una persona/);
    expect(inputText(h.models.sales.requests[3]!)).toContain(inJson(HUMAN_CLAIM_CORRECTION));
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('the same claim twice becomes a real escalation (never an unbacked promise)', async () => {
    const STALL = 'Una persona del equipo continuará contigo.';
    h = await createHarness({
      scripts: { sales: [step(say(STALL)), step(say(STALL))] },
    });
    const r = await wa('wa-e4', 'Quiero 3 licencias para miempresa.com');
    expect(r).toMatchObject({ status: 'blocked', detail: GUARDRAIL.humanHandoverRequiresEscalation });
    expect(h.sim.boardTasks.map((t) => t.reason)).toEqual([
      `guardrail_blocked_reply:${GUARDRAIL.humanHandoverRequiresEscalation}`,
    ]);
  });

  it('with a real escalate_to_human the hand-over text passes; via send_message without it, it is refused', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(
            call('send_message', {
              lead_id: 'lead_wa-1',
              thread_id: T,
              kind: 'reply',
              body: 'Dejé tu caso en revisión.',
            }),
          ),
          step(call('escalate_to_human', { reason: 'cliente_pide_persona', lead_id: 'lead_wa-1' })),
          step(say('Una persona del equipo continuará contigo por este medio.')),
        ],
      },
    });
    h.sim.simulateInbound(T, 'lead_wa-1', 'Quiero hablar con una persona');
    const r = await wa('wa-e5', 'Quiero hablar con una persona');
    expect(inputText(h.models.sales.requests[1]!)).toContain(inJson(SEND_HUMAN_CLAIM_MESSAGE));
    expect(h.sim.delivered(T)).toEqual([]);
    expect(r).toMatchObject({ status: 'completed', agent: 'sales' });
    expect(h.sim.boardTasks).toHaveLength(1);
  });

  it('prompts: link first for attention, sales pacing, factura question, redacted NIT once', () => {
    expect(PROMPTS.attention).toContain('ENLACE PRIMERO');
    expect(PROMPTS.attention).toContain('transfer_to_sales de inmediato');
    expect(PROMPTS.sales).toContain('RITMO EN WHATSAPP');
    expect(PROMPTS.sales).toContain('«¿Con factura o sin factura?');
    expect(PROMPTS.sales).toContain('Explícalo UNA sola vez');
    expect(PROMPTS.sales).toContain('«en revisión»');
  });
});
