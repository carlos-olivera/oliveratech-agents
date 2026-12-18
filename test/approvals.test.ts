import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalFor, DISCOUNT_CODE_QUESTION, sendMessageApproval } from '../src/approvals/policy.js';
import { FileApprovalStore } from '../src/approvals/store.js';
import { REPLIES } from '../src/orchestrator.js';
import { createHarness, type Harness, simEnv } from './support/harness.js';
import { call, say, step } from './support/scripted-model.js';

describe('approval policy', () => {
  it('auto inside an inbound thread and for transactional templates', () => {
    expect(
      sendMessageApproval('attention', {
        kind: 'reply',
        thread_id: 'thr_1-a',
        body: 'Hola, ¿en qué te ayudo?',
      }).required,
    ).toBe(false);
    expect(
      sendMessageApproval('sales', {
        kind: 'transactional',
        template_id: 'quote_summary',
        order_id: 'ord_1-a',
      }).required,
    ).toBe(false);
  });

  it('human approval for outbound without opt-in, marketing, exceptions and money complaints', () => {
    expect(sendMessageApproval('sales', { kind: 'first_contact', body: 'Hola' }).reasons).toContain(
      'outbound_without_opt_in',
    );
    expect(sendMessageApproval('marketing', { kind: 'marketing', body: 'Novedades' }).reasons).toEqual(
      expect.arrayContaining(['marketing_role_always_draft', 'marketing_message']),
    );
    expect(
      sendMessageApproval('support', {
        kind: 'reply',
        thread_id: 'thr_1-a',
        body: 'Vamos a revisar tu reembolso',
      }).reasons,
    ).toContain('complaint_involving_money_or_legal');
    expect(
      sendMessageApproval('sales', {
        kind: 'reply',
        thread_id: 'thr_1-a',
        body: 'Ok',
        declares_new_condition: true,
      }).required,
    ).toBe(true);
    expect(sendMessageApproval('sales', { kind: 'reply', body: 'Hola' }).reasons).toContain(
      'reply_outside_inbound_thread',
    );
  });

  it('the fixed discount-code question (sales step 9b) is not a commitment; other «descuento» still is', () => {
    const reply = (body: string) =>
      sendMessageApproval('sales', { kind: 'reply', thread_id: 'thr_1-a', body });
    for (const body of [
      DISCOUNT_CODE_QUESTION,
      '¿Tienes un código de descuento?',
      '  tienes un codigo de descuento  ',
      'TIENES UN CÓDIGO DE DESCUENTO?',
      '¿Tienes un código de descuento',
      'Perfecto, ya registré tus datos de contacto. ¿Tienes un código de descuento?',
      '¿Tienes un código de descuento? Si no, seguimos con el cobro.',
      'Listo, apliqué tu código. Te envié el resumen con el nuevo total, IVA incluido.',
    ])
      expect(reply(body), body).toEqual({ required: false, reasons: [] });
    for (const body of [
      '¿Tienes un código de descuento? Si no, te doy un descuento igual.',
      'Te hago un descuento',
      'descuento',
      '¿Tienes un código de descuento del 20%?',
      'Usa este código de descuento del 20%.',
      '¿No tienes un código de descuento?',
    ])
      expect(reply(body).reasons, body).toContain('commitment_or_exception_in_text');
    // Only send_message bodies get the allowance.
    expect(approvalFor('sales', 'escalate_to_human', { reason: DISCOUNT_CODE_QUESTION }).required).toBe(true);
    expect(approvalFor('sales', 'update_case', { note: DISCOUNT_CODE_QUESTION }).required).toBe(true);
  });

  it('escalations that commit something need approval; plain escalations do not', () => {
    expect(
      approvalFor('support', 'escalate_to_human', { reason: 'Cliente pide hablar con una persona' }).required,
    ).toBe(false);
    expect(
      approvalFor('support', 'escalate_to_human', { reason: 'Prometí un descuento al cliente' }).required,
    ).toBe(true);
    expect(approvalFor('sales', 'get_prices', {}).required).toBe(false);
  });
});

describe('approval interruption → persisted → approve/reject → resume', () => {
  let h: Harness | undefined;
  let h2: Harness | undefined;
  let dir: string | undefined;
  afterEach(async () => {
    await h?.orchestrator.close();
    await h2?.orchestrator.close();
    if (dir) await rm(dir, { recursive: true, force: true });
    h = h2 = dir = undefined;
  });

  const outbound = {
    lead_id: 'lead_demo-1',
    kind: 'first_contact',
    body: 'Hola, te escribimos de Olivera Tech.',
  };

  it('pauses before the tool reaches the platform, persists to a file, and a new process approves and resumes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-approvals-'));
    const store = new FileApprovalStore(dir);
    h = await createHarness({
      approvals: store,
      scripts: { attention: [step(call('send_message', outbound))] },
    });
    const r = await h.orchestrator.runTurn({
      conversationId: 'a-1',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      text: 'Escríbele a mi socio',
    });
    expect(r).toMatchObject({ status: 'pending_approval', reply: REPLIES.pendingApproval });
    expect(h.sim.outbox).toHaveLength(0);
    expect(h.sim.boardTasks.map((t) => t.reason)).toContain(`approval_pending:${r.approvalId}`);

    const saved = await store.get(r.approvalId!);
    expect(saved).toMatchObject({ status: 'pending', startAgent: 'attention' });
    expect(saved!.calls[0]).toMatchObject({ tool: 'send_message', reasons: ['outbound_without_opt_in'] });
    expect((await stat(join(dir, `${r.approvalId}.json`))).mode & 0o777).toBe(0o600);

    // While pending, new messages in that conversation get a holding reply (no model call).
    const hold = await h.orchestrator.runTurn({
      conversationId: 'a-1',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      text: '¿Y?',
    });
    expect(hold.status).toBe('awaiting_approval');

    // "Later, in another process": a fresh orchestrator rebuilds the graph and resumes from RunState.
    h2 = await createHarness({
      approvals: store,
      scripts: { attention: [step(say('Listo, el mensaje quedó registrado.'))] },
    });
    const done = await h2.orchestrator.resolveApproval(r.approvalId!, { approve: true, by: 'owner' });
    expect(done).toMatchObject({ status: 'completed', agent: 'attention' });
    expect(h2.sim.outbox).toHaveLength(1);
    expect(h2.sim.calls.find((c) => c.tool === 'send_message')?.args).toMatchObject({
      kind: 'first_contact',
    });
    expect(await store.get(r.approvalId!)).toMatchObject({
      status: 'approved',
      decidedBy: 'owner',
      state: '',
    });
    expect((await h2.conversations.get('a-1'))?.lastAgent).toBe('attention');
    await expect(
      h2.orchestrator.resolveApproval(r.approvalId!, { approve: true, by: 'owner' }),
    ).rejects.toThrow(/already/);
  });

  it('a rejection reaches the model as the tool result and nothing is sent', async () => {
    h = await createHarness({
      scripts: {
        attention: [step(call('send_message', outbound)), step(say('Entendido, no enviaré ese mensaje.'))],
      },
    });
    const r = await h.orchestrator.runTurn({
      conversationId: 'a-2',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      text: 'Escríbele',
    });
    const done = await h.orchestrator.resolveApproval(r.approvalId!, {
      approve: false,
      by: 'owner',
      note: 'no',
    });
    expect(done.status).toBe('completed');
    expect(h.sim.outbox).toHaveLength(0);
    const lastInput = JSON.stringify(h.models.attention.requests.at(-1)!.input);
    expect(lastInput).toContain('rechazó esta acción');
  });

  it('a reply inside the inbound thread is sent without approval', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(
            call('send_message', {
              lead_id: 'lead_demo-1',
              thread_id: 'thr_demo-1',
              kind: 'reply',
              body: 'Hola, ¿en qué te ayudo?',
            }),
          ),
          step(say('Te escribí por el chat.')),
        ],
      },
    });
    const r = await h.orchestrator.runTurn({
      conversationId: 'a-3',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
      text: 'Hola',
    });
    expect(r.status).toBe('completed');
    expect(h.sim.outbox).toEqual([expect.objectContaining({ band: 'auto' })]);
  });
});

describe('approvals list --json', () => {
  it('lists only public summary fields and respects the pending filter and --all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ot-list-'));
    const store = new FileApprovalStore(join(dir, 'approvals'));
    const cli = fileURLToPath(new URL('../src/cli/approvals.ts', import.meta.url));
    const list = (...args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ['--import', import.meta.resolve('tsx'), cli, 'list', '--json', ...args],
          {
            cwd: dir,
            encoding: 'utf8',
            env: simEnv({ OT_DATA_DIR: dir }),
          },
        ),
      );
    try {
      expect(list()).toEqual([]);
      const call = { agent: 'sales', tool: 'send_message', reasons: ['marketing_message'], callId: 'c1' };
      const summary = {
        id: 'apr_1',
        status: 'pending' as const,
        createdAt: '2026-01-01T00:00:00Z',
        kind: 'conversation' as const,
        conversationId: 'demo-1',
        calls: [call],
      };
      const record = {
        ...summary,
        startAgent: 'sales',
        calls: [{ ...call, argsPreview: 'private preview' }],
        state: 'private history',
        decidedAt: null,
        decidedBy: null,
        decisionNote: null,
      };
      await store.save(record);
      const rejected = { ...summary, id: 'apr_2', createdAt: '2026-01-02T00:00:00Z', status: 'rejected' };
      await store.save({
        ...record,
        id: rejected.id,
        createdAt: rejected.createdAt,
        status: 'rejected',
        decisionNote: 'private note',
      });
      expect(list()).toEqual([summary]);
      expect(list('--all')).toEqual([summary, rejected]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
