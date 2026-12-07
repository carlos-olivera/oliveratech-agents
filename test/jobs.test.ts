import { afterEach, describe, expect, it } from 'vitest';
import { isDue, JOBS } from '../src/jobs/definitions.js';
import { ROLE_TOOLS, SUPERVISORY_ROLES } from '../src/config/roles.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, offeredTools, say, step } from './support/scripted-model.js';

describe('scheduled supervisory jobs', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('every job uses a supervisory role and a read-mostly toolset', () => {
    for (const j of JOBS) expect(SUPERVISORY_ROLES).toContain(j.role);
    expect(isDue(JOBS[0]!, null, new Date())).toBe(true);
    expect(isDue(JOBS[0]!, new Date().toISOString(), new Date())).toBe(false);
  });

  it('ceo digest reads metric tools with its own identity and has no handoffs', async () => {
    h = await createHarness({
      roles: ['ceo'],
      scripts: {
        ceo: [
          step(call('get_funnel_stats', { days: 1 }), call('list_board_tasks')),
          step(say('- 12 leads, 5 cotizaciones (get_funnel_stats).\n- Sin bloqueos.')),
        ],
      },
    });
    const job = JOBS.find((j) => j.name === 'ceo-daily-digest')!;
    const r = await h.orchestrator.runJob(job.name, job.role, job.prompt!);
    expect(r).toMatchObject({ status: 'completed', agent: 'ceo' });
    expect(h.sim.calls.map((c) => `${c.role}:${c.tool}`)).toEqual([
      'ceo:get_funnel_stats',
      'ceo:list_board_tasks',
    ]);
    expect(offeredTools(h.models.ceo.requests[0]!)).toEqual([...ROLE_TOOLS.ceo].sort());
  });

  it('a marketing message proposed by a job waits for a human', async () => {
    h = await createHarness({
      roles: ['marketing', 'ceo'],
      scripts: {
        marketing: [
          step(
            call('send_message', {
              lead_id: 'lead_demo-1',
              kind: 'reply',
              thread_id: 'thr_demo-1',
              body: 'Novedades',
            }),
          ),
        ],
      },
    });
    const r = await h.orchestrator.runJob('marketing-weekly-insights', 'marketing', 'Revisión semanal');
    expect(r.status).toBe('pending_approval');
    expect(h.sim.outbox).toHaveLength(0);
    // marketing has no escalate_to_human: the pending approval is announced via the ceo identity.
    expect(h.sim.boardTasks[0]).toMatchObject({ role: 'ceo' });
  });
});
