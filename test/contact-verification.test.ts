import type { AgentInputItem, ModelRequest } from '@openai/agents';
import { afterEach, describe, expect, it } from 'vitest';
import { toolOutputText } from '../src/agents/context.js';
import {
  CONTACT_CODE_EXPIRED_ES,
  CONTACT_CODE_INVALID_ES,
  CONTACT_CODE_LOCKED_ES,
  CONTACT_CODE_RATE_LIMITED_ES,
  CONTACT_CODE_SEND_FAILED_ES,
  CUSTOMER_SAYS_OTHER_RESELLER_ES,
  EMAIL_CODE_SENT_ES,
  EMAIL_NOT_VERIFIED_ES,
  EMAIL_VERIFICATION_REQUEST_ES,
  ERROR_FALLBACKS,
  GOOGLE_MX_MANUAL_REVIEW_ES,
  PHONE_VERIFICATION_UNAVAILABLE_ES,
} from '../src/agents/contact-copy.js';
import { PROMPTS } from '../src/agents/prompts.js';
import { contactCodePending, joinTypedCodes, typedContactCodes } from '../src/agents/routing.js';
import { LLM_ROLES } from '../src/config/roles.js';
import { unbackedHumanHandover, unprovenStatusClaims } from '../src/guardrails/detectors.js';
import { CODE_FROM_CUSTOMER_MESSAGE } from '../src/guardrails/index.js';
import { connectRole } from '../src/mcp/connection.js';
import { withFallbackCopy } from '../src/mcp/normalize.js';
import { silentLogger } from '../src/observability/logger.js';
import { minimizeForModel } from '../src/observability/redact.js';
import { SIM_GOOGLE_MX_DOMAIN, SIM_TOKENS, SimulatedPlatform } from '../src/sim/platform.js';
import { createHarness, SIM_URL, type Harness } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

/**
 * Contact verification (owner rule, 14 Dec 2026: «Un correo siempre se verifica por OTP … Solo el celular que se
 * ingresa desde WhatsApp no se verifica.») and the Google MX manual review, against the simulated platform.
 */

const LEAD = 'lead_wa-1';
const EMAIL = 'ana.perez@example.com';
const QUOTE = {
  lead_id: LEAD,
  product_type: 'workspace',
  sku: 'demo-starter',
  quantity: 3,
  facts: { domain: 'miempresa.com' },
};

const text = (output: unknown) => toolOutputText(output);
const parsed = (output: unknown) => JSON.parse(text(output)) as Record<string, any>;

/** Last result of `tool` the model saw (in the model input of a request). */
function seenResult(req: ModelRequest, tool: string): Record<string, any> | null {
  const items = (Array.isArray(req.input) ? req.input : []) as Array<{
    type?: string;
    name?: string;
    output?: unknown;
  }>;
  const r = items.filter((i) => i.type === 'function_call_result' && i.name === tool).at(-1);
  return r ? parsed(r.output) : null;
}

async function seedSales(h: Harness, id: string, history: AgentInputItem[] = []) {
  await h.conversations.save({ id, history, lastAgent: 'sales', updatedAt: '2026-12-14T12:00:00.000Z' });
}

const wa = (h: Harness, id: string, t: string) =>
  h.orchestrator.runTurn({
    conversationId: id,
    channel: 'whatsapp',
    leadId: LEAD,
    threadId: `thr_${id}`,
    text: t,
  });

// ------------------------------------------------------------------ unit

describe('typed codes (the model relays what the customer typed)', () => {
  it('finds 6-digit codes, also typed with a space or a dash, never inside longer numbers', () => {
    expect(typedContactCodes('123456')).toEqual(['123456']);
    expect(typedContactCodes('el código es 123 456.')).toEqual(['123456']);
    expect(typedContactCodes('123-456, gracias')).toEqual(['123456']);
    for (const t of ['1234567', '70012345', '123 456 789', '+591 123456', '12345', 'sin código'])
      expect(typedContactCodes(t), t).toEqual([]);
  });

  it('a code typed as «123 456» would be minimized away as a phone number: it is joined first', () => {
    expect(minimizeForModel('123 456')).toBe('[PHONE]');
    expect(minimizeForModel(joinTypedCodes('123 456'))).toBe('123456');
    // Real phone numbers are still hidden from the model.
    expect(minimizeForModel(joinTypedCodes('mi otro número es 70012345'))).toContain('[PHONE]');
  });

  it('a code is pending after a code_sent result until a verified result', () => {
    const result = (name: string, data: Record<string, unknown>) =>
      ({
        type: 'function_call_result',
        name,
        callId: 'c1',
        status: 'completed',
        output: { type: 'text', text: JSON.stringify({ ok: true, data }) },
      }) as unknown as AgentInputItem;
    const sent = result('send_contact_code', { status: 'code_sent' });
    const verified = result('verify_contact_code', { status: 'verified' });
    expect(contactCodePending([])).toBe(false);
    expect(contactCodePending([sent])).toBe(true);
    expect(contactCodePending([sent, verified])).toBe(false);
    expect(contactCodePending([sent, verified, sent])).toBe(true);
    expect(contactCodePending([result('send_contact_code', { status: 'already_verified' })])).toBe(false);
  });
});

describe('fallback customer copy (platform copy first)', () => {
  const err = (code: string, details?: Record<string, unknown>) => [
    { type: 'text', text: JSON.stringify({ ok: false, error: { code, message: code, details } }) },
  ];
  const out = (content: unknown) => JSON.parse((content as Array<{ text: string }>)[0]!.text);

  it('fills customer_message and next_step for every new error code when the platform sent none', () => {
    for (const code of [
      'email_not_verified',
      'phone_not_verified',
      'phone_verification_unavailable',
      'email_verification_unavailable',
      'contact_code_invalid',
      'contact_code_expired',
      'contact_code_attempts_exceeded',
      'contact_code_rate_limited',
      'contact_code_not_requested',
      'contact_code_send_failed',
      'google_mx_manual_review',
    ]) {
      const r = out(withFallbackCopy(err(code)));
      expect(r.error.code).toBe(code);
      expect(r.error.details.customer_message, code).toBe(ERROR_FALLBACKS[code]!.customer_message);
      expect(r.error.details.next_step, code).toBeTruthy();
    }
    expect(
      out(withFallbackCopy(err('contact_code_attempts_exceeded', { locked: true }))).error.details,
    ).toMatchObject({ locked: true, customer_message: CONTACT_CODE_LOCKED_ES });
  });

  it('keeps the platform copy, and leaves other results alone', () => {
    const own = err('contact_code_invalid', {
      customer_message: 'Texto de la plataforma.',
      attempts_left: 2,
    });
    expect(withFallbackCopy(own)).toBe(own);
    const other = err('nit_invalid');
    expect(withFallbackCopy(other)).toBe(other);
    const ok = [{ type: 'text', text: JSON.stringify({ ok: true, data: { eligible: true, reasons: [] } }) }];
    expect(withFallbackCopy(ok)).toBe(ok);
  });

  it('an older platform answer (transfer_not_available) becomes the manual review: never "another provider"', () => {
    const old = err('transfer_not_available', {
      customer_message: 'Ese dominio ya tiene Google Workspace con otro proveedor.',
    });
    const r = out(withFallbackCopy(old));
    expect(r.error.code).toBe('google_mx_manual_review');
    expect(r.error.details.customer_message).toBe(GOOGLE_MX_MANUAL_REVIEW_ES);
    const elig = [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          data: {
            eligible: false,
            reasons: ['transfer_not_available', 'existing_tenant_detected_transfer_required'],
          },
        }),
      },
    ];
    expect(out(withFallbackCopy(elig)).data).toMatchObject({
      reasons: ['google_mx_manual_review', 'google_mx_detected'],
      details: { customer_message: GOOGLE_MX_MANUAL_REVIEW_ES },
    });
  });

  it('the manual-review copy passes the output guardrails (no unbacked hand-over, no "active" claim)', () => {
    expect(unbackedHumanHandover(GOOGLE_MX_MANUAL_REVIEW_ES, [])).toBeNull();
    expect(unprovenStatusClaims(GOOGLE_MX_MANUAL_REVIEW_ES, [])).toEqual([]);
  });
});

describe('prompts and copy', () => {
  const ALL_COPY = [
    ...Object.values(ERROR_FALLBACKS).flatMap((f) => [f.customer_message, f.locked ?? '']),
    EMAIL_CODE_SENT_ES,
    EMAIL_VERIFICATION_REQUEST_ES,
    CUSTOMER_SAYS_OTHER_RESELLER_ES,
  ].join('\n');

  it('neutral Spanish with tú (no voseo), nothing about Google partnership, no old transfer code', () => {
    const everything = `${ALL_COPY}\n${Object.values(PROMPTS).join('\n')}`;
    expect(everything).not.toMatch(
      /\b(?:tenés|podés|querés|escribí|revisá|decime|fijate|sabés|mandame|pasame)\b/i,
    );
    expect(everything).not.toMatch(/\b(?:partner|autorizad[oa]s?|oficial(?:es)?)\b/i);
    expect(everything).not.toContain('transfer_not_available');
  });

  it('sales: the e-mail code comes before create_quote, and the code is never read from a tool', () => {
    const sales = PROMPTS.sales;
    const order = sales.slice(sales.indexOf('ORDEN OBLIGATORIO'), sales.indexOf('PROCESO'));
    expect(order.indexOf('send_contact_code')).toBeGreaterThan(-1);
    expect(order.indexOf('verify_contact_code')).toBeLessThan(order.indexOf('create_quote'));
    for (const t of [
      EMAIL_CODE_SENT_ES,
      GOOGLE_MX_MANUAL_REVIEW_ES,
      CUSTOMER_SAYS_OTHER_RESELLER_ES,
      PHONE_VERIFICATION_UNAVAILABLE_ES,
      'use_whatsapp_number=true',
      'nunca lo inventes',
      'SI NO LLEGA',
      'contact_code_rate_limited',
    ])
      expect(sales, t).toContain(t);
    for (const role of ['attention', 'support'] as const) {
      expect(PROMPTS[role]).toContain('google_mx_manual_review');
      expect(PROMPTS[role]).toContain('open_case, categoría other');
    }
  });
});

// ------------------------------------------------------------------ simulator (tools called by code)

describe('simulated platform: the gate, the code and the binding', () => {
  const connect = async (sim: SimulatedPlatform) =>
    connectRole({
      role: 'sales',
      url: SIM_URL,
      token: SIM_TOKENS.sales,
      adSpendCapUsd: 0,
      logger: silentLogger,
      fetch: sim.fetch,
    });

  it('create_quote refuses until the e-mail is verified; the code is never in a result; wrong, expired, resend', async () => {
    const sim = new SimulatedPlatform();
    const conn = await connect(sim);
    const refused = parsed(await conn.call('create_quote', QUOTE));
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'email_not_verified', details: { customer_message: EMAIL_VERIFICATION_REQUEST_ES } },
    });
    expect(sim.orders.size).toBe(2); // only the demo orders: nothing was written

    const sent = await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL });
    const code = sim.lastContactCode(EMAIL)!;
    expect(code).toMatch(/^\d{6}$/);
    expect(parsed(sent).data).toMatchObject({ status: 'code_sent', customer_message: EMAIL_CODE_SENT_ES });
    expect(text(sent)).not.toContain(code);

    const wrong = parsed(await conn.call('verify_contact_code', { lead_id: LEAD, code: '000000' }));
    expect(wrong.error).toMatchObject({
      code: 'contact_code_invalid',
      details: { attempts_left: 4, customer_message: CONTACT_CODE_INVALID_ES },
    });
    sim.expireContactCodes();
    const expired = parsed(await conn.call('verify_contact_code', { lead_id: LEAD, code }));
    expect(expired.error).toMatchObject({
      code: 'contact_code_expired',
      details: { customer_message: CONTACT_CODE_EXPIRED_ES },
    });

    // Resend (or a corrected address): a new code; the old one stops working.
    await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL });
    const fresh = sim.lastContactCode(EMAIL)!;
    expect(fresh).not.toBe(code);
    const ok = await conn.call('verify_contact_code', {
      lead_id: LEAD,
      code: `${fresh.slice(0, 3)} ${fresh.slice(3)}`,
    });
    expect(parsed(ok).data).toMatchObject({ status: 'verified' });
    expect(text(ok)).not.toContain(fresh);
    expect(parsed(await conn.call('create_quote', QUOTE)).ok).toBe(true);
    await conn.close();
  });

  it('the proof is bound to the lead (one agent identity serves many customers)', async () => {
    const inbox: string[] = [];
    const sim = new SimulatedPlatform({ onContactCode: (email, code) => inbox.push(`${email} ${code}`) });
    const conn = await connect(sim);
    await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL });
    await conn.call('verify_contact_code', { lead_id: LEAD, code: sim.lastContactCode(EMAIL)! });
    expect(inbox).toEqual([`a***@example.com ${sim.lastContactCode(EMAIL)}`]);
    expect(parsed(await conn.call('create_quote', QUOTE)).ok).toBe(true);
    const other = parsed(await conn.call('create_quote', { ...QUOTE, lead_id: 'lead_wa-2' }));
    expect(other.error.code).toBe('email_not_verified');
    await conn.close();
  });

  it('rate limit and provider failure answer with their copy', async () => {
    const sim = new SimulatedPlatform();
    const conn = await connect(sim);
    sim.codeDeliveryFails = true;
    const failed = parsed(
      await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL }),
    );
    expect(failed.error).toMatchObject({
      code: 'contact_code_send_failed',
      details: { customer_message: CONTACT_CODE_SEND_FAILED_ES },
    });
    sim.codeDeliveryFails = false;
    for (let i = 0; i < 5; i++)
      await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL });
    const limited = parsed(
      await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL }),
    );
    expect(limited.error).toMatchObject({
      code: 'contact_code_rate_limited',
      details: { customer_message: CONTACT_CODE_RATE_LIMITED_ES },
    });
    await conn.close();
  });

  it('contacts: only the verified e-mail; the WhatsApp number needs no code; a typed mobile cannot be verified', async () => {
    const sim = new SimulatedPlatform({ contactVerification: true });
    const conn = await connect(sim);
    await conn.call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL });
    await conn.call('verify_contact_code', { lead_id: LEAD, code: sim.lastContactCode(EMAIL)! });
    const quote = parsed(await conn.call('create_quote', QUOTE)).data;
    const order = quote.order_id as string;
    const base = { order_id: order, customer_confirmed: true };

    const other = parsed(
      await conn.call('set_contact_details', { ...base, contact_email: 'otro@example.com' }),
    );
    expect(other.error).toMatchObject({
      code: 'email_not_verified',
      details: { field: 'contact_email', customer_message: EMAIL_NOT_VERIFIED_ES },
    });
    const phone = parsed(
      await conn.call('send_contact_code', { lead_id: LEAD, channel: 'phone', phone: '70000000' }),
    );
    expect(phone.error).toMatchObject({
      code: 'phone_verification_unavailable',
      details: { customer_message: PHONE_VERIFICATION_UNAVAILABLE_ES },
    });
    const typed = parsed(
      await conn.call('set_contact_details', { ...base, contact_email: EMAIL, contact_phone: '70000000' }),
    );
    expect(typed.error.code).toBe('phone_verification_unavailable');
    const invoice = parsed(
      await conn.call('set_billing_details', {
        order_id: order,
        document_type: 'NIT',
        document_number: '1020304050',
        legal_name: 'Mi Empresa SRL',
        invoice_email: 'facturas@example.com',
      }),
    );
    expect(invoice.error).toMatchObject({ code: 'email_not_verified', details: { field: 'invoice_email' } });

    const saved = parsed(
      await conn.call('set_contact_details', { ...base, contact_email: EMAIL, use_whatsapp_number: true }),
    );
    expect(saved.data).toMatchObject({ status: 'saved', contact: { phone_source: 'whatsapp' } });
    expect(sim.orders.get(order)).toMatchObject({ contactEmail: EMAIL, phoneSource: 'whatsapp' });
    await conn.close();
  });

  it('Google MX: eligibility and create_quote answer the manual review; nothing is created', async () => {
    const sim = new SimulatedPlatform();
    const conn = await connect(sim);
    const facts = { domain: SIM_GOOGLE_MX_DOMAIN };
    const elig = parsed(await conn.call('check_eligibility', { product_type: 'workspace', facts }));
    expect(elig.data).toMatchObject({
      eligible: false,
      reasons: ['google_mx_manual_review', 'google_mx_detected'],
      details: { customer_message: GOOGLE_MX_MANUAL_REVIEW_ES },
    });
    const quote = parsed(await conn.call('create_quote', { ...QUOTE, facts }));
    expect(quote.error).toMatchObject({
      code: 'google_mx_manual_review',
      details: { customer_message: GOOGLE_MX_MANUAL_REVIEW_ES },
    });
    expect(sim.orders.size).toBe(2);
    await conn.close();
  });
});

// ------------------------------------------------------------------ conversations (scripted model)

describe('WhatsApp conversations with sales', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('quoting without a code is refused; the agent asks for the e-mail with the platform copy', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(call('create_quote', QUOTE)),
          (req) => [say(String(seenResult(req, 'create_quote')!.error.details.customer_message))],
        ],
      },
    });
    await seedSales(h, 'cv-1');
    const r = await wa(h, 'cv-1', 'miempresa.com, 3 usuarios');
    expect(r).toMatchObject({ status: 'completed', reply: EMAIL_VERIFICATION_REQUEST_ES });
    expect(h.sim.orders.size).toBe(2);
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('wrong code → the copy; the right code (typed with a space) → verified and quoted in the same turn', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          // turn 1: e-mail confirmed → code sent
          step(call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL })),
          step(say(EMAIL_CODE_SENT_ES)),
          // turn 2: wrong code
          step(call('verify_contact_code', { lead_id: LEAD, code: '111111' })),
          (req) => [say(String(seenResult(req, 'verify_contact_code')!.error.details.customer_message))],
          // turn 3: right code → verify + quote
          () => [call('verify_contact_code', { lead_id: LEAD, code: h.sim.lastContactCode(EMAIL)! })],
          step(call('create_quote', QUOTE)),
          step(say('Listo, tu correo quedó confirmado. Te preparé la cotización.')),
        ],
      },
    });
    await seedSales(h, 'cv-2');
    await wa(h, 'cv-2', 'Sí, es correcto');
    const wrong = await wa(h, 'cv-2', '111111');
    expect(wrong.reply).toBe(CONTACT_CODE_INVALID_ES);
    const code = h.sim.lastContactCode(EMAIL)!;
    const r = await wa(h, 'cv-2', `es ${code.slice(0, 3)} ${code.slice(3)}`);
    expect(r.status).toBe('completed');
    // The model got the code joined (not "[PHONE]") because a code was pending.
    expect(JSON.stringify(h.models.sales.requests.at(-1)!.input)).toContain(`es ${code}`);
    expect(h.sim.toolOrder('sales')).toEqual([
      'send_contact_code',
      'verify_contact_code',
      'verify_contact_code',
      'create_quote',
    ]);
    expect(h.sim.orders.size).toBe(3);
    // No X-Correlation-Id from any role: the platform binds the proof to this agent identity + the lead.
    expect(h.sim.correlationIds.every((c) => c.value === null)).toBe(true);
  });

  it('a code the customer did not type is refused before the platform (no attempt burnt)', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL })),
          step(say(EMAIL_CODE_SENT_ES)),
          step(call('verify_contact_code', { lead_id: LEAD, code: '123456' })),
          step(say('¿Me escribes aquí los 6 dígitos que te llegaron al correo?')),
        ],
      },
    });
    await seedSales(h, 'cv-3');
    await wa(h, 'cv-3', 'Sí');
    await wa(h, 'cv-3', 'ya te lo paso');
    expect(h.sim.toolOrder('sales')).toEqual(['send_contact_code']);
    expect(JSON.stringify(h.models.sales.requests.at(-1)!.input)).toContain('Rechazado por el sistema');
    expect(CODE_FROM_CUSTOMER_MESSAGE).toContain('no lo inventes');
  });

  it('verification in one turn is recognized by create_quote and set_contact_details in later turns', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(call('send_contact_code', { lead_id: LEAD, channel: 'email', email: EMAIL })),
          step(say(EMAIL_CODE_SENT_ES)),
          () => [call('verify_contact_code', { lead_id: LEAD, code: h.sim.lastContactCode(EMAIL)! })],
          step(say('Listo, tu correo quedó confirmado. ¿Cuántos usuarios necesitas?')),
          step(call('create_quote', QUOTE)),
          step(say('Te preparé la cotización.')),
          () => [
            call('set_contact_details', {
              order_id: [...h.sim.orders.values()].at(-1)!.order_id,
              contact_email: EMAIL,
              use_whatsapp_number: true,
              customer_confirmed: true,
            }),
          ],
          step(say('Anotado.')),
        ],
      },
    });
    await seedSales(h, 'cv-4');
    await wa(h, 'cv-4', 'Sí');
    await wa(h, 'cv-4', h.sim.lastContactCode(EMAIL)!);
    await wa(h, 'cv-4', '3 usuarios');
    await wa(h, 'cv-4', 'Sí, este número');
    const results = h.sim.calls.map((c) => c.tool);
    expect(results).toEqual([
      'send_contact_code',
      'verify_contact_code',
      'create_quote',
      'set_contact_details',
    ]);
    expect([...h.sim.orders.values()].at(-1)).toMatchObject({ contactEmail: EMAIL, phoneSource: 'whatsapp' });
  });

  it('Google MX domain: the manual-review copy, no code, no quote; a case only after the customer accepts', async () => {
    const facts = { domain: SIM_GOOGLE_MX_DOMAIN };
    h = await createHarness({
      scripts: {
        sales: [
          step(call('check_eligibility', { product_type: 'workspace', facts })),
          (req) => [say(String(seenResult(req, 'check_eligibility')!.data.details.customer_message))],
          step(
            call('escalate_to_human', {
              lead_id: LEAD,
              reason: `google_mx_manual_review: revisión manual del dominio ${SIM_GOOGLE_MX_DOMAIN}`,
            }),
          ),
          step(say('Listo, abrí tu caso: una persona del equipo te contactará por este mismo medio.')),
        ],
      },
    });
    await seedSales(h, 'cv-5');
    const r = await wa(h, 'cv-5', `${SIM_GOOGLE_MX_DOMAIN}, 5 usuarios`);
    expect(r).toMatchObject({ status: 'completed', reply: GOOGLE_MX_MANUAL_REVIEW_ES });
    expect(r.reply).not.toMatch(/otro proveedor|transferencia|licencia activa/i);
    expect(h.sim.boardTasks).toEqual([]);
    const accepted = await wa(h, 'cv-5', 'Sí, abre el caso por favor');
    expect(accepted.status).toBe('completed');
    expect(h.sim.toolOrder('sales')).toEqual(['check_eligibility', 'escalate_to_human']);
    expect(h.sim.boardTasks[0]!.reason).toMatch(/^google_mx_manual_review/);
    expect(h.sim.orders.size).toBe(2);
  });

  it('no role sends an X-Correlation-Id (bearer-like web conversation id on the platform)', async () => {
    h = await createHarness({ roles: LLM_ROLES });
    expect(h.sim.correlationIds.length).toBeGreaterThan(0);
    expect(h.sim.correlationIds.every((c) => c.value === null)).toBe(true);
  });
});
