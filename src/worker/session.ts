import { newConversationContext } from '../agents/context.js';
import type { Config } from '../config/env.js';
import { dueJobs, partitionByToken, runJobs } from '../jobs/runner.js';
import { marketingRuntimeFrom, type MarketingConfig } from '../marketing/runtime.js';
import type { Logger } from '../observability/logger.js';
import type { Orchestrator } from '../orchestrator.js';
import type { WorkerSession } from './worker.js';

/** Adapts a bootstrapped Orchestrator to the worker's session interface. */
export function orchestratorSession(o: Orchestrator): WorkerSession & { orchestrator: Orchestrator } {
  return {
    orchestrator: o,
    call: (role, tool, args) => o.callTool(role, tool, args),
    hasTool: (role, tool) => o.hasTool(role, tool),
    runTurn: (input) => o.runTurn(input),
    escalate: (reason, { leadId, conversationId, role }) =>
      o.escalate(
        reason,
        role ?? null,
        newConversationContext({ conversationId, channel: 'whatsapp', leadId }),
      ),
    approvalStatus: (id) => o.approvalStatus(id),
    close: () => o.close(),
  };
}

/**
 * Due supervisory jobs from inside the worker: same selection, digests and jobs-last-run.json as
 * `pnpm jobs run-due`. Jobs whose role has no token are skipped with a log line.
 */
export function dueJobsRunner(
  config: Pick<Config, 'dataDir' | 'mcpTokens'> & MarketingConfig,
  logger: Logger,
  now: () => Date = () => new Date(),
) {
  return async (session: WorkerSession): Promise<void> => {
    const orchestrator = (session as Partial<ReturnType<typeof orchestratorSession>>).orchestrator;
    if (!orchestrator) return;
    const { runnable, skipped } = partitionByToken(config, await dueJobs(config.dataDir, now()));
    for (const j of skipped) logger.info('job skipped: role has no token', { job: j.name, role: j.role });
    if (runnable.length === 0) return;
    await runJobs(orchestrator, runnable, {
      dataDir: config.dataDir,
      now,
      logger,
      marketing: marketingRuntimeFrom(config),
    });
  };
}
