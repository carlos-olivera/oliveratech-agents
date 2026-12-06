/**
 * Long-running worker (production entry point, e.g. one Railway service):
 *   - polls the platform's messaging work queue and runs one orchestrator turn per pending conversation;
 *   - runs due supervisory jobs every OT_WORKER_JOBS_CHECK_MINUTES;
 *   - serves GET /healthz on PORT.
 *
 *   pnpm worker                 # development (tsx)
 *   node dist/cli/worker.js     # production (pnpm build first; `pnpm start`)
 *
 * OT_AGENTS_ENABLED is read at startup: restart the service to change it. Run exactly ONE replica.
 */
import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrap } from '../bootstrap.js';
import { CUSTOMER_PATH_ROLES, SUPERVISORY_ROLES, type LlmRole } from '../config/roles.js';
import { createLogger } from '../observability/logger.js';
import { startHealthServer } from '../worker/health.js';
import { FileLedgerStore } from '../worker/ledger.js';
import { dueJobsRunner, orchestratorSession } from '../worker/session.js';
import { Worker } from '../worker/worker.js';
import { fail, loadCliConfig } from './common.js';

const config = loadCliConfig();
const logger = createLogger(config.logLevel);

for (const r of CUSTOMER_PATH_ROLES)
  if (!config.mcpTokens[r]) fail(`OT_MCP_TOKEN_${r.toUpperCase()} is required for the worker`);
// Fail fast if the state directory (a mounted volume in production) is not writable by this user.
try {
  await mkdir(join(config.dataDir, 'worker'), { recursive: true, mode: 0o700 });
  await access(join(config.dataDir, 'worker'), constants.W_OK);
} catch {
  fail('OT_DATA_DIR is not writable by the worker user (check the volume mount and its permissions)');
}
const roles: LlmRole[] = [...CUSTOMER_PATH_ROLES, ...SUPERVISORY_ROLES.filter((r) => config.mcpTokens[r])];

// With the kill switch on, the worker never calls a model: it may start without OPENAI_API_KEY.
const noModel = !config.agentsEnabled && !config.openaiApiKey;
const worker = new Worker({
  settings: { agentsEnabled: config.agentsEnabled, ...config.worker },
  openSession: async () =>
    orchestratorSession(
      await bootstrap(config, {
        roles,
        logger,
        ...(noModel
          ? {
              resolveModel: () => {
                throw new Error('agents are disabled (OT_AGENTS_ENABLED=false)');
              },
            }
          : {}),
      }),
    ),
  ledger: new FileLedgerStore(config.dataDir),
  logger,
  runDueJobs: dueJobsRunner(config, logger),
});

const health = await startHealthServer(config.worker.port, () => worker.health()).catch((e: Error) =>
  fail(`Health endpoint could not start on PORT ${config.worker.port}: ${e.message}`),
);
logger.info('health endpoint listening', { port: health.port, path: '/healthz' });

let signals = 0;
const shutdown = (signal: string) => {
  if (++signals > 1) process.exit(1); // second signal: stop now
  logger.info('shutdown requested; finishing the current item', { signal });
  worker.stop();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  await worker.run();
} finally {
  await health.close();
}
process.exit(0);
