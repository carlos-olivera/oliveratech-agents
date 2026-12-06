import { afterEach, describe, expect, it } from 'vitest';
import { connectRole } from '../src/mcp/connection.js';
import { AD_TOOL_NAME_RE, LLM_ROLES, ROLE_TOOLS } from '../src/config/roles.js';
import { roleAllowListGuardrail } from '../src/guardrails/index.js';
import { silentLogger } from '../src/observability/logger.js';
import { SIM_TOKENS, SimulatedPlatform } from '../src/sim/platform.js';
import { createHarness, SIM_URL, type Harness } from './support/harness.js';
import { call, offeredTools, say, step } from './support/scripted-model.js';

/** Platform ROLE_TOOLS v0.1, pinned: if the platform changes, this mirror must be updated on purpose. */
const EXPECTED_COUNTS = {
  attention: 15,
  sales: 21,
  support: 17,
  marketing: 11,
  finance_supervisor: 9,
  ceo: 13,
  qa: 7,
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
      [...ROLE_TOOLS.attention, 'transfer_to_sales', 'transfer_to_support'].sort(),
    );
    const salesOffer = offeredTools(h.models.sales.requests[0]!);
    expect(salesOffer).toEqual([...ROLE_TOOLS.sales, 'transfer_to_support'].sort());
    expect(h.sim.calls.find((c) => c.tool === 'get_prices')?.role).toBe('sales');
  });
});
