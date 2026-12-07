import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config/env.js';
import type { LlmRole } from '../config/roles.js';
import type { MarketingRuntime } from '../marketing/runtime.js';
import type { Logger } from '../observability/logger.js';
import { redactText } from '../observability/redact.js';
import type { CodeJobTools, TurnResult } from '../orchestrator.js';
import { readJson, writeJson } from '../stores/json-file.js';
import { isCodeJob, isDue, JOBS, type JobDefinition } from './definitions.js';

/**
 * Supervisory job runner shared by `pnpm jobs` (cron) and the long-running worker. Digests are written
 * (redacted) to <OT_DATA_DIR>/digests/<job>-<day>.md; last runs to <OT_DATA_DIR>/jobs-last-run.json;
 * the small state of code jobs (e.g. which alarms were already escalated) to <OT_DATA_DIR>/jobs-state.json.
 */

export interface JobRunnerLike {
  runJob(job: string, role: LlmRole, prompt: string): Promise<TurnResult>;
  runCodeJob(job: string, role: LlmRole, run: (tools: CodeJobTools) => Promise<string>): Promise<TurnResult>;
}

export const lastRunPath = (dataDir: string) => join(dataDir, 'jobs-last-run.json');
export const jobStatePath = (dataDir: string) => join(dataDir, 'jobs-state.json');

export async function readLastRuns(dataDir: string): Promise<Record<string, string>> {
  return readJson<Record<string, string>>(lastRunPath(dataDir), {});
}

export async function dueJobs(dataDir: string, now: Date, jobs: readonly JobDefinition[] = JOBS) {
  const last = await readLastRuns(dataDir);
  return jobs.filter((j) => isDue(j, last[j.name] ?? null, now));
}

/** Splits jobs into runnable ones and those whose role has no OT_MCP_TOKEN_<ROLE>. */
export function partitionByToken(config: Pick<Config, 'mcpTokens'>, jobs: readonly JobDefinition[]) {
  return {
    runnable: jobs.filter((j) => !!config.mcpTokens[j.role]),
    skipped: jobs.filter((j) => !config.mcpTokens[j.role]),
  };
}

export interface JobRunReport {
  job: string;
  status: TurnResult['status'];
}

/** Runs the given jobs sequentially, writing a digest and the last-run time after each one. */
export async function runJobs(
  orchestrator: JobRunnerLike,
  jobs: readonly JobDefinition[],
  o: { dataDir: string; now?: () => Date; logger?: Logger; marketing?: MarketingRuntime },
): Promise<JobRunReport[]> {
  const now = o.now ?? (() => new Date());
  const reports: JobRunReport[] = [];
  for (const job of jobs) {
    let r: TurnResult;
    if (isCodeJob(job)) {
      const states = await readJson<Record<string, Record<string, string>>>(jobStatePath(o.dataDir), {});
      const state = { ...(states[job.name] ?? {}) };
      r = await orchestrator.runCodeJob(job.name, job.role, (tools) =>
        job.run({
          ...tools,
          now: now(),
          state,
          dataDir: o.dataDir,
          ...(o.marketing ? { marketing: o.marketing } : {}),
        }),
      );
      if (r.status === 'completed')
        await writeJson(jobStatePath(o.dataDir), { ...states, [job.name]: state });
    } else {
      r = await orchestrator.runJob(job.name, job.role, job.prompt);
    }
    const day = now().toISOString().slice(0, 10);
    await mkdir(join(o.dataDir, 'digests'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(o.dataDir, 'digests', `${job.name}-${day}.md`),
      `# ${job.name} (${day})\n\nstatus: ${r.status}\n\n${redactText(r.reply)}\n`,
      { mode: 0o600 },
    );
    const last = await readLastRuns(o.dataDir);
    last[job.name] = now().toISOString();
    await writeJson(lastRunPath(o.dataDir), last);
    o.logger?.info('job digest written', { job: job.name, status: r.status });
    reports.push({ job: job.name, status: r.status });
  }
  return reports;
}
