import { afterEach, describe, expect, it } from 'vitest';
import { unwrapToolResult } from '../src/worker/platform.js';
import { createHarness, type Harness } from './support/harness.js';

describe('simulated customer tools', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  async function call(tool: string, args: Record<string, unknown>) {
    return unwrapToolResult(tool, await h.orchestrator.callTool('attention', tool, args));
  }

  it('schedules a follow-up in UTC for a known lead and validates the input', async () => {
    h = await createHarness({ sim: { strictLeads: true } });
    const tool = 'schedule_follow_up';
    const input = { lead_id: 'lead_demo-1', due_at: '2026-01-10T09:30:00-04:00', reason: 'Demo' };
    expect(await call(tool, input)).toEqual({
      follow_up_id: expect.any(String),
      due_at: '2026-01-10T13:30:00.000Z',
    });
    await expect(call(tool, { ...input, lead_id: 'lead_missing' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(call(tool, { ...input, due_at: 'tomorrow' })).rejects.toThrow();
    await expect(call(tool, { ...input, extra: true })).rejects.toThrow();
    await expect(call(tool, { lead_id: input.lead_id, due_at: input.due_at })).rejects.toThrow();
  });

  it('records unanswered questions without keeping contact data in either history', async () => {
    h = await createHarness({});
    const tool = 'report_unanswered_question';
    const meta = { intent: 'renewal', locale: 'es-BO', channel: 'whatsapp' };
    const question = '¿Renuevo por correo en demo@example.org o al +591 71234567?';
    const result = await call(tool, { question, ...meta });
    const stored = '¿Renuevo por correo en [EMAIL] o al [PHONE]?';
    expect(result).toEqual({
      question_id: expect.any(String),
      occurrences: 1,
      stored_text: stored,
      redacted: true,
    });
    expect(h.sim.unansweredQuestions).toEqual([
      { question_id: result.question_id, question: stored, ...meta },
    ]);
    expect(JSON.stringify([h.sim.calls, h.sim.unansweredQuestions])).not.toMatch(/demo@example|71234567/);
    await expect(call(tool, { question: '¿Puedo renovar?' })).resolves.toMatchObject({
      redacted: false,
      stored_text: '¿Puedo renovar?',
    });
    expect(h.sim.unansweredQuestions).toHaveLength(2);
  });

  it('rejects unknown or missing question fields before recording anything', async () => {
    h = await createHarness({});
    const tool = 'report_unanswered_question';
    const input = { question: '¿Cuánto cuesta?' };
    for (const args of [
      {},
      { ...input, email: 'demo@example.org' },
      { question: 'X'.repeat(301) },
      { ...input, locale: 'es_BO' },
      { ...input, intent: 'unknown' },
      { ...input, channel: 'unknown' },
    ]) {
      await expect(call(tool, args)).rejects.toThrow();
    }
    expect(h.sim.unansweredQuestions).toEqual([]);
    expect(h.sim.toolOrder()).not.toContain(tool);
  });
});
