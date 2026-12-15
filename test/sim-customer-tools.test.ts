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
});
