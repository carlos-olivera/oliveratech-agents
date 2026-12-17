import { afterEach, describe, expect, it } from 'vitest';
import { connectRole } from '../src/mcp/connection.js';
import { AD_TOOL_NAME_RE, CODE_ONLY_TOOLS, LLM_ROLES, ROLE_TOOLS } from '../src/config/roles.js';
import { approvalFor } from '../src/approvals/policy.js';
import { roleAllowListGuardrail } from '../src/guardrails/index.js';
import { silentLogger } from '../src/observability/logger.js';
import { SIM_TOKENS, SimulatedPlatform } from '../src/sim/platform.js';
import { createHarness, SIM_URL, type Harness } from './support/harness.js';
import { call, offeredTools, say, step } from './support/scripted-model.js';

/**
 * Platform ROLE_TOOLS v0.1 + messaging work queue + v0.3 (create_handoff_link, get_channel_usage) + sales
 * billing tools (get_billing_details, set_billing_details, accept_activation_notice) + set_contact_details + contact
 * verification (send_contact_code, verify_contact_code) + discount codes (apply_discount_code, remove_discount_code,
 * decline_discount_code), pinned:
 * if the platform changes, this mirror must be updated on purpose.
 */
const EXPECTED_COUNTS = {
  attention: 19,
  sales: 31,
  support: 18,
  marketing: 12,
  finance_supervisor: 10,
  ceo: 15,
  qa: 8,
};

const FORBIDDEN = [
  /mark.*paid/,
  /set_.*(paid|price|state|status)/,
  /(^|_)activate/,
  /ledger_(write|append|edit)/,
  /refund/,
  /approve/,
];

describe('per-role tool visibility', () => {
  it('mirror matches the pinned platform allow-list and contains no forbidden tool', () => {
    for (const role of LLM_ROLES) {
      expect(ROLE_TOOLS[role].length, role).toBe(EXPECTED_COUNTS[role]);
      for (const t of ROLE_TOOLS[role]) {
        expect(
          FORBIDDEN.some((re) => re.test(t)),
          `${role}:${t}`,
        ).toBe(false);
        expect(AD_TOOL_NAME_RE.test(t), `${role}:${t}`).toBe(false);
      }
    }
    expect(ROLE_TOOLS.attention).not.toContain('create_quote');
    expect(ROLE_TOOLS.attention).not.toContain('issue_charge');
    expect(ROLE_TOOLS.finance_supervisor).not.toContain('send_message');
    expect(ROLE_TOOLS.qa).not.toContain('send_message');
    // Billing details and the activation notice: sales only.
    for (const t of ['get_billing_details', 'set_billing_details', 'accept_activation_notice'])
      for (const role of LLM_ROLES)
        expect(ROLE_TOOLS[role].includes(t), `${role}:${t}`).toBe(role === 'sales');
    // Contact verification: the agent that quotes and records contacts (sales) also verifies the e-mail, so the
    // platform's proof (agent identity + lead) is found by its own create_quote / set_contact_details.
    for (const t of ['send_contact_code', 'verify_contact_code', 'set_contact_details', 'create_quote'])
      for (const role of LLM_ROLES)
        expect(ROLE_TOOLS[role].includes(t), `${role}:${t}`).toBe(role === 'sales');
    for (const t of ['send_contact_code', 'verify_contact_code'])
      expect(approvalFor('sales', t, { lead_id: 'lead_x-1', code: '123456' }).required).toBe(false);
    // Discount codes: sales only (the role that issues the QR), no human approval per call.
    for (const t of ['apply_discount_code', 'remove_discount_code', 'decline_discount_code']) {
      for (const role of LLM_ROLES)
        expect(ROLE_TOOLS[role].includes(t), `${role}:${t}`).toBe(role === 'sales');
      expect(approvalFor('sales', t, { quote_id: 'quo_x-1', code: 'DEMO123' }).required).toBe(false);
    }
    // v0.3: handoff links only on the customer path; channel usage only for supervisors (read-only).
    for (const role of LLM_ROLES)
      expect(ROLE_TOOLS[role].includes('get_acquisition_funnel'), role).toBe(
        ['marketing', 'ceo'].includes(role),
      );
    for (const role of LLM_ROLES) {
      expect(ROLE_TOOLS[role].includes('create_handoff_link'), role).toBe(
        ['attention', 'sales', 'support'].includes(role),
      );
      expect(ROLE_TOOLS[role].includes('get_channel_usage'), role).toBe(
        ['ceo', 'finance_supervisor', 'qa'].includes(role),
      );
    }
  });

  it('attention has the messaging work-queue tools; they never need human approval and are code-only', () => {
    const queue = ['list_pending_conversations', 'read_conversation', 'mark_conversation_handled'];
    for (const t of queue) {
      expect(ROLE_TOOLS.attention).toContain(t);
      expect(CODE_ONLY_TOOLS).toContain(t);
      expect(
        approvalFor('attention', t, { work_item_id: 'wi_1', note: 'descuento prometido' }).required,
      ).toBe(false);
      for (const role of LLM_ROLES.filter((r) => r !== 'attention'))
        expect(ROLE_TOOLS[role]).not.toContain(t);
    }
  });

  it('code-only tools are callable by code but never offered to the model', async () => {
    const sim = new SimulatedPlatform();
    const conn = await connectRole({
      role: 'attention',
      url: SIM_URL,
      token: SIM_TOKENS.attention,
      adSpendCapUsd: 0,
      logger: silentLogger,
      fetch: sim.fetch,
    });
    expect(conn.tools.map((t) => t.name).sort()).toEqual(
      ROLE_TOOLS.attention.filter((t) => !CODE_ONLY_TOOLS.includes(t)).sort(),
    );
    const out = await conn.call('list_pending_conversations', { limit: 5 });
    expect(JSON.stringify(out)).toContain('channel_enabled');
    await conn.close();
  });

  for (const strictRoles of [true, false]) {
    it(`each agent sees exactly its role's tools (server ${strictRoles ? 'strict' : 'leaky: lists everything'})`, async () => {
      const sim = new SimulatedPlatform({ strictRoles });
      for (const role of LLM_ROLES) {
        const conn = await connectRole({
          role,
          url: SIM_URL,
          token: SIM_TOKENS[role],
          adSpendCapUsd: 0,
          logger: silentLogger,
          fetch: sim.fetch,
        });
        expect(conn.toolNames).toEqual([...ROLE_TOOLS[role]].sort());
        await conn.close();
      }
    });
  }

  it("a token for one role cannot be used to get another role's tools", async () => {
    const sim = new SimulatedPlatform();
    const conn = await connectRole({
      role: 'qa',
      url: SIM_URL,
      token: SIM_TOKENS.qa,
      adSpendCapUsd: 0,
      logger: silentLogger,
      fetch: sim.fetch,
    });
    expect(conn.toolNames).not.toContain('send_message');
    await expect(conn.call('send_message', { lead_id: 'lead_x-1', kind: 'reply' })).rejects.toThrow(
      /not allowed/,
    );
    await conn.close();
  });

  it('rejects a wrong token (platform authenticates every agent)', async () => {
    const sim = new SimulatedPlatform();
    await expect(
      connectRole({
        role: 'sales',
        url: SIM_URL,
        token: 'wrong-token-0000000000000000',
        adSpendCapUsd: 0,
        logger: silentLogger,
        fetch: sim.fetch,
      }),
    ).rejects.toThrow();
  });

  it('the call-time allow-list guardrail stops a tool outside the role', async () => {
    const g = roleAllowListGuardrail('attention');
    const out = await g.run({
      toolCall: { type: 'function_call', callId: 'c1', name: 'issue_charge', arguments: '{}' },
    } as never);
    expect(out.behavior.type).toBe('throwException');
    const ok = await g.run({
      toolCall: { type: 'function_call', callId: 'c2', name: 'get_prices', arguments: '{}' },
    } as never);
    expect(ok.behavior.type).toBe('allow');
  });
});

describe('what the model is offered', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('attention is offered its tools plus handoffs; sales gets quoting tools; calls are attributed to the right identity', async () => {
    h = await createHarness({
      sim: { strictRoles: false },
      scripts: {
        attention: [step(call('transfer_to_sales'))],
        sales: [
          step(call('get_prices', { product_type: 'workspace' })),
          step(say('Te ayudo con la compra.')),
        ],
      },
    });
    const r = await h.orchestrator.runTurn({
      conversationId: 'vis-1',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
      text: 'Quiero comprar',
    });
    expect(r.status).toBe('completed');
    const attentionOffer = offeredTools(h.models.attention.requests[0]!);
    expect(attentionOffer).toEqual(
      [
        ...ROLE_TOOLS.attention.filter((t) => !CODE_ONLY_TOOLS.includes(t)),
        'transfer_to_sales',
        'transfer_to_support',
      ].sort(),
    );
    const salesOffer = offeredTools(h.models.sales.requests[0]!);
    expect(salesOffer).toEqual([...ROLE_TOOLS.sales, 'transfer_to_support'].sort());
    expect(h.sim.calls.find((c) => c.tool === 'get_prices')?.role).toBe('sales');
  });
});
