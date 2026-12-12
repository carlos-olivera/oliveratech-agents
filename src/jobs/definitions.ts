import type { LlmRole } from '../config/roles.js';
import { runChannelUsageAlarms, type CodeJobContext } from './channel-usage.js';
import { runMarketingAdGuardian, runMarketingCycle, runMarketingWeeklyEvaluation } from './marketing.js';

/**
 * Scheduled supervisory jobs. They read metric tools and write a digest; they are never in the
 * customer path. The worker runs them when due; or run `pnpm jobs run-due` from any scheduler (cron…).
 *
 * Two kinds: agent jobs (`prompt`: the role's agent runs with its model and budget) and code jobs
 * (`run`: deterministic tool calls formatted by code, no model).
 */
interface JobBase {
  name: string;
  role: LlmRole;
  every: 'hourly' | 'daily' | 'weekly';
  /**
   * Optional calendar slot in America/La_Paz (UTC−4, no DST). `daily`: due once per day from `hour`.
   * `weekly`: due once per week from `weekday` at `hour` (0 = Sunday … 6 = Saturday). Without it, jobs
   * are due after 23 h (daily) or 7 days minus 1 h (weekly) since the last run.
   */
  at?: { hour: number; weekday?: number };
}
export interface AgentJobDefinition extends JobBase {
  prompt: string;
  run?: never;
}
export interface CodeJobDefinition extends JobBase {
  run: (ctx: CodeJobContext) => Promise<string>;
  prompt?: never;
}
export type JobDefinition = AgentJobDefinition | CodeJobDefinition;

export const isCodeJob = (j: JobDefinition): j is CodeJobDefinition => typeof j.run === 'function';

export const JOBS: readonly JobDefinition[] = [
  {
    name: 'ceo-daily-digest',
    role: 'ceo',
    every: 'daily',
    prompt:
      'Prepara el resumen diario para la persona responsable: usa get_funnel_stats (days=1 y days=7), get_conversation_stats (days=1), ' +
      'list_board_tasks, list_abandoned_quotes y list_unanswered_questions. Señala bloqueos y decisiones pendientes. ' +
      'Los lunes (America/La_Paz) añade una línea de captación con get_acquisition_funnel (days=7) si la herramienta existe; ' +
      'el informe completo lo escribe la tarea marketing-weekly-evaluation.',
  },
  {
    name: 'finance-daily-check',
    role: 'finance_supervisor',
    every: 'daily',
    prompt:
      'Revisión diaria de finanzas: get_ledger_summary (últimas 24 h), get_settlement_info y list_board_tasks. ' +
      'Si algo no cuadra o hay tareas vencidas, escala con un motivo concreto. Informe breve.',
  },
  {
    name: 'qa-daily-review',
    role: 'qa',
    every: 'daily',
    prompt:
      'Revisión diaria de calidad: get_conversation_stats (days=1), list_unanswered_questions, y verifica que ' +
      'get_policy responda para refunds y quote-validity. Informe breve.',
  },
  {
    name: 'marketing-weekly-insights',
    role: 'marketing',
    every: 'weekly',
    prompt:
      'Revisión semanal: get_funnel_stats (days=7), get_conversation_stats (days=7) y list_unanswered_questions. ' +
      'Propón entradas nuevas para la KB y mejoras de copy. No envíes mensajes.',
  },
  {
    // Daily alarms; on Mondays (America/La_Paz) also the weekly channel report. Code only, no model.
    name: 'channel-usage-alarms',
    role: 'ceo',
    every: 'daily',
    run: runChannelUsageAlarms,
  },
  {
    // Marketing cycle of Olivera Tech (niche → strategy → material → ads → execute → evaluate → restart).
    // Writes DRAFTS for a human approver; never posts, sends or spends. See docs/captacion.md.
    name: 'marketing-cycle',
    role: 'marketing',
    every: 'daily',
    at: { hour: 8 },
    run: runMarketingCycle,
  },
  {
    // Spend guardian. Zero ads-API calls unless credentials, cap > 0, released tranche and approved copy.
    name: 'marketing-ad-guardian',
    role: 'ceo',
    every: 'hourly',
    run: runMarketingAdGuardian,
  },
  {
    // Weekly captación section of the CEO digest, attributed by UTM (Mondays 09:00 America/La_Paz).
    name: 'marketing-weekly-evaluation',
    role: 'ceo',
    every: 'weekly',
    at: { weekday: 1, hour: 9 },
    run: runMarketingWeeklyEvaluation,
  },
];

const LA_PAZ_OFFSET_MS = -4 * 3_600_000;
const DAY_MS = 86_400_000;

/** Latest scheduled occurrence of `at` that is <= now, as an absolute time. */
export function lastScheduledAt(now: Date, at: { hour: number; weekday?: number }, weekly: boolean): Date {
  const local = new Date(now.getTime() + LA_PAZ_OFFSET_MS); // UTC fields = La Paz wall clock
  let slot = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), at.hour, 0, 0);
  if (weekly) {
    const back = (local.getUTCDay() - (at.weekday ?? 1) + 7) % 7;
    slot -= back * DAY_MS;
  }
  if (slot > local.getTime()) slot -= weekly ? 7 * DAY_MS : DAY_MS;
  return new Date(slot - LA_PAZ_OFFSET_MS);
}

export function isDue(job: JobDefinition, lastRunAt: string | null, now: Date): boolean {
  if (!lastRunAt) return true;
  const last = new Date(lastRunAt).getTime();
  if (job.at && job.every !== 'hourly')
    return last < lastScheduledAt(now, job.at, job.every === 'weekly').getTime();
  const elapsedH = (now.getTime() - last) / 3_600_000;
  if (job.every === 'hourly') return elapsedH >= 0.9;
  return elapsedH >= (job.every === 'daily' ? 23 : 7 * 24 - 1);
}
