/**
 * Scheduled supervisory jobs (ceo, finance_supervisor, marketing, qa).
 *
 *   pnpm jobs list
 *   pnpm jobs run <job-name>
 *   pnpm jobs run-due          # call this from cron, e.g. every hour (or let `pnpm worker` do it)
 *
 * Digests are written (redacted) to <OT_DATA_DIR>/digests/.
 */
import { parseArgs } from 'node:util';
import { JOBS, type JobDefinition } from '../jobs/definitions.js';
import { marketingRuntimeFrom } from '../marketing/runtime.js';
import { dueJobs, partitionByToken, readLastRuns, runJobs } from '../jobs/runner.js';
import { fail, loadCliConfig, start } from './common.js';

const { positionals } = parseArgs({ allowPositionals: true, options: {} });
const [cmd, name] = positionals;
const config = loadCliConfig();

if (cmd === 'list') {
  const last = await readLastRuns(config.dataDir);
  for (const j of JOBS)
    console.log(`${j.name}  role=${j.role}  every=${j.every}  last=${last[j.name] ?? 'never'}`);
  process.exit(0);
}

let selected: JobDefinition[];
if (cmd === 'run' && name) {
  const j = JOBS.find((x) => x.name === name);
  if (!j) fail(`Unknown job ${name}`);
  selected = [j];
} else if (cmd === 'run-due') {
  selected = await dueJobs(config.dataDir, new Date());
} else {
  fail('Usage: pnpm jobs list | run <job> | run-due');
}

const { runnable, skipped } = partitionByToken(config, selected);
for (const j of skipped) console.error(`skip ${j.name}: OT_MCP_TOKEN_${j.role.toUpperCase()} not set`);
if (runnable.length === 0) process.exit(0);

const orchestrator = await start(config, { roles: [...new Set(runnable.map((j) => j.role))] });
try {
  for (const r of await runJobs(orchestrator, runnable, {
    dataDir: config.dataDir,
    marketing: marketingRuntimeFrom(config),
  }))
    console.log(`${r.job}: ${r.status}`);
} finally {
  await orchestrator.close();
}
