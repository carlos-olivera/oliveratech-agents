import type { LlmRole } from '../config/roles.js';

/**
 * Scheduled supervisory jobs. They read metric tools and write a digest; they are never in the
 * customer path. Run them from any scheduler (cron, a platform cron service…) with `pnpm jobs run-due`.
 */
export interface JobDefinition {
  name: string;
  role: LlmRole;
  every: 'daily' | 'weekly';
  prompt: string;
}

export const JOBS: readonly JobDefinition[] = [
  {
    name: 'ceo-daily-digest',
    role: 'ceo',
    every: 'daily',
    prompt:
      'Prepara el resumen diario para Carlos: usa get_funnel_stats (days=1 y days=7), get_conversation_stats (days=1), ' +
      'list_board_tasks, list_abandoned_quotes y list_unanswered_questions. Señala bloqueos y decisiones pendientes.',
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
];

export function isDue(job: JobDefinition, lastRunAt: string | null, now: Date): boolean {
  if (!lastRunAt) return true;
  const elapsedH = (now.getTime() - new Date(lastRunAt).getTime()) / 3_600_000;
  return elapsedH >= (job.every === 'daily' ? 23 : 7 * 24 - 1);
}
