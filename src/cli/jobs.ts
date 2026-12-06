/**
 * Scheduled supervisory jobs (ceo, finance_supervisor, marketing, qa).
 *
 *   pnpm jobs list
 *   pnpm jobs run <job-name>
 *   pnpm jobs run-due          # call this from cron, e.g. every hour
 *
 * Digests are written (redacted) to <OT_DATA_DIR>/digests/.
 */
import { parseArgs } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDue, JOBS, type JobDefinition } from '../jobs/definitions.js';
import { redactText } from '../observability/redact.js';
import { readJson, writeJson } from '../stores/json-file.js';
import { fail, loadCliConfig, start } from './common.js';

const { positionals } = parseArgs({ allowPositionals: true, options: {} });
const [cmd, name] = positionals;
const config = loadCliConfig();
const lastRunPath = join(config.dataDir, 'jobs-last-run.json');

if (cmd === 'list') {
  const last = await readJson<Record<string, string>>(lastRunPath, {});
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
  const last = await readJson<Record<string, string>>(lastRunPath, {});
  selected = JOBS.filter((j) => isDue(j, last[j.name] ?? null, new Date()));
} else {
  fail('Usage: pnpm jobs list | run <job> | run-due');
}

const roles = [...new Set(selected.map((j) => j.role))].filter((r) => config.mcpTokens[r]);
const skipped = selected.filter((j) => !config.mcpTokens[j.role]);
for (const j of skipped) console.error(`skip ${j.name}: OT_MCP_TOKEN_${j.role.toUpperCase()} not set`);
if (roles.length === 0) process.exit(0);

const orchestrator = await start(config, { roles });
try {
  for (const job of selected.filter((j) => roles.includes(j.role))) {
    const r = await orchestrator.runJob(job.name, job.role, job.prompt);
    const day = new Date().toISOString().slice(0, 10);
    await mkdir(join(config.dataDir, 'digests'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(config.dataDir, 'digests', `${job.name}-${day}.md`),
      `# ${job.name} (${day})\n\nstatus: ${r.status}\n\n${redactText(r.reply)}\n`,
      { mode: 0o600 },
    );
    const last = await readJson<Record<string, string>>(lastRunPath, {});
    last[job.name] = new Date().toISOString();
    await writeJson(lastRunPath, last);
    console.log(`${job.name}: ${r.status}`);
  }
} finally {
  await orchestrator.close();
}
