import { afterEach, describe, expect, it } from 'vitest';
import type { ToolEvidence } from '../src/agents/context.js';
import { recentLinkInMessages } from '../src/agents/handoff.js';
import { PROMPTS } from '../src/agents/prompts.js';
import { TERMS_LINKS_MESSAGE_ES } from '../src/agents/terms-copy.js';
import { approvalFor, sendMessageApproval } from '../src/approvals/policy.js';
import {
  findMoneyMentions,
  templatePlaceholder,
  unbackedHandoffLink,
  unbackedHumanHandover,
  unbackedMoney,
  unbackedTimePromises,
  unprovenStatusClaims,
} from '../src/guardrails/detectors.js';
import { containsSecret } from '../src/observability/redact.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

/** Owner request (17 Dec 2026): the terms step sends two fixed links and asks for acceptance, no policy summary. */

const LEAD = 'lead_wa-1';
const T = 'thr_wa-terms';
/** As the sales reply carries it after a delivered quote_summary (step 5 + step 6 in the same message). */
const WITH_LEAD_IN = `Te envié el resumen de tu cotización.\n\n${TERMS_LINKS_MESSAGE_ES}`;
/** A sales run that just quoted: what the output guardrails see as evidence at the terms step. */
const QUOTED: ToolEvidence[] = [
  {
    tool: 'create_quote',
    text: JSON.stringify({
      ok: true,
      data: {
        order_id: 'ord_1',
        quote: {
          quote_id: 'quo_1',
          amount_minor: 123450,
          display: 'Bs 1.234,50',
          policies_to_disclose: [
            { doc_id: 'policy.workspace.terms', version: 2, content_hash: 'a'.repeat(64) },
          ],
        },
      },
    }),
  },
];

describe('terms step: fixed links message', () => {
  it('is the exact owner text (tú, two links, one question)', () => {
    expect(TERMS_LINKS_MESSAGE_ES).toBe(
      'Antes de pagar, lee nuestras condiciones del servicio: https://oliveratech.com/terminos/\n' +
        'También aplican las condiciones de Google Workspace: https://workspace.google.com/terms/premier_terms/?hl=es\n' +
        '\n' +
        '¿Aceptas nuestras condiciones del servicio para continuar?',
    );
  });

  it('sales step 6 quotes it verbatim and keeps accept_quote_terms; no policy summary', () => {
    const sales = PROMPTS.sales;
    const step6 = sales.slice(sales.indexOf('6. Condiciones:'), sales.indexOf('7. DATOS DEL ADMINISTRADOR'));
    expect(step6).toContain(`«${TERMS_LINKS_MESSAGE_ES}»`);
    expect(step6).toContain('sin resumir ni explicar las');
    expect(step6).toContain('get_policy / search_knowledge');
    expect(step6).toContain('accept_quote_terms repitiendo EXACTAMENTE policies_to_disclose');
    expect(step6).toContain('Con un sí\n   explícito');
    expect(sales).not.toContain('en lenguaje claro');
    expect(sales).not.toContain('presenta cada política');
    expect(sales.indexOf('5. Resumen de la cotización')).toBeLessThan(sales.indexOf('6. Condiciones:'));
  });

  for (const [name, text] of [
    ['alone', TERMS_LINKS_MESSAGE_ES],
    ['after the quote_summary notice', WITH_LEAD_IN],
  ] as const) {
    it(`passes every outbound detector (${name})`, () => {
      for (const evidence of [[], QUOTED]) {
        expect(unbackedHandoffLink(text, evidence)).toEqual([]);
        expect(templatePlaceholder(text)).toBeNull();
        expect(findMoneyMentions(text)).toEqual([]);
        expect(unbackedMoney(text, evidence)).toEqual([]);
        expect(unbackedTimePromises(text, evidence)).toEqual([]);
        expect(unprovenStatusClaims(text, evidence)).toEqual([]);
        expect(unbackedHumanHandover(text, evidence)).toBeNull();
      }
      expect(containsSecret(text)).toBe(false);
    });

    it(`needs no human approval as a reply, from the worker or from sales (${name})`, () => {
      const args = { lead_id: LEAD, thread_id: T, kind: 'reply', body: text };
      for (const role of ['sales', 'attention'] as const) {
        expect(sendMessageApproval(role, args)).toEqual({ required: false, reasons: [] });
        expect(approvalFor(role, 'send_message', args).required).toBe(false);
      }
    });
  }

  it('its links are not web handoff links (no 24 h dedupe, no foreign_handoff_url)', () => {
    const msg = {
      at: '2026-12-17T12:00:00.000Z',
      direction: 'outbound' as const,
      text: TERMS_LINKS_MESSAGE_ES,
    };
    expect(recentLinkInMessages([msg], new Date('2026-12-17T12:05:00.000Z'))).toBe(false);
  });

  it('the checks around it still bite: link wording without a URL, amounts, placeholders', () => {
    expect(unbackedHandoffLink(`${TERMS_LINKS_MESSAGE_ES}\nTe comparto el enlace personal.`, [])).not.toEqual(
      [],
    );
    expect(unbackedHandoffLink(`${TERMS_LINKS_MESSAGE_ES} {{url}}`, [])).not.toEqual([]);
    expect(
      sendMessageApproval('sales', {
        thread_id: T,
        kind: 'reply',
        body: `${TERMS_LINKS_MESSAGE_ES} Total Bs 100.`,
      }).reasons,
    ).toContain('free_text_amounts');
    expect(
      sendMessageApproval('sales', {
        thread_id: T,
        kind: 'reply',
        body: `${TERMS_LINKS_MESSAGE_ES} No hay reembolsos.`,
      }).reasons,
    ).toEqual(['complaint_involving_money_or_legal', 'commitment_or_exception_in_text']);
  });
});

describe('terms step on WhatsApp against the simulated platform', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  const seedSales = (id: string) =>
    h.conversations.save({ id, history: [], lastAgent: 'sales', updatedAt: '2026-12-17T12:00:00.000Z' });
  const turn = (id: string) =>
    h.orchestrator.runTurn({
      conversationId: id,
      channel: 'whatsapp',
      leadId: LEAD,
      threadId: T,
      text: 'ok',
    });

  it('as the final reply: no output guardrail trips, the reply is the message itself', async () => {
    h = await createHarness({ scripts: { sales: [step(say(WITH_LEAD_IN))] } });
    await seedSales('wa-terms-1');
    const r = await turn('wa-terms-1');
    expect(r).toMatchObject({ status: 'completed', reply: WITH_LEAD_IN, agent: 'sales' });
    expect(h.models.sales.calls).toBe(1);
    expect(h.sim.boardTasks).toEqual([]);
  });

  it('via send_message kind=reply: not rejected, not held, delivered verbatim', async () => {
    h = await createHarness({
      scripts: {
        sales: [
          step(
            call('send_message', {
              lead_id: LEAD,
              thread_id: T,
              kind: 'reply',
              body: TERMS_LINKS_MESSAGE_ES,
            }),
          ),
          step(say('')),
        ],
      },
    });
    await seedSales('wa-terms-2');
    h.sim.simulateInbound(T, LEAD, 'ok');
    const r = await turn('wa-terms-2');
    expect(r).toMatchObject({ status: 'completed', messageSent: true });
    expect(JSON.stringify(h.models.sales.requests.map((q) => q.input))).not.toContain('Rechazado');
    expect(h.sim.delivered(T)).toEqual([TERMS_LINKS_MESSAGE_ES]);
    expect(h.sim.held).toEqual([]);
    expect(h.sim.boardTasks).toEqual([]);
  });
});
