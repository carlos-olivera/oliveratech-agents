import type { CodeJobTools } from '../orchestrator.js';
import type { MarketingRuntime } from '../marketing/runtime.js';
import { PlatformToolError } from '../worker/platform.js';

/**
 * `channel-usage-alarms`: deterministic digest of the platform's channel-usage alarms (get_channel_usage,
 * platform v0.3). No model: the tool result is formatted by code, so the job costs no model budget. It
 * never writes to customers: its only outputs are the digest and, for critical alarms, a board task
 * (escalate_to_human) when the role has that tool. On Mondays (America/La_Paz) it adds the weekly report.
 */

export const CHANNEL_USAGE_TOOL = 'get_channel_usage';
export const BUSINESS_TIME_ZONE = 'America/La_Paz';

const LEVEL_EMOJI = { info: '🟢', warn: '🟡', critical: '🔴' } as const;
type Level = keyof typeof LEVEL_EMOJI;
const LEVEL_ORDER: Record<Level, number> = { critical: 0, warn: 1, info: 2 };

export interface Alarm {
  code: string;
  level: Level;
  message: string;
}

export interface CodeJobContext extends CodeJobTools {
  now: Date;
  /** Small per-job state persisted by the runner between runs (no customer data). */
  state: Record<string, string>;
  /** Data directory (OT_DATA_DIR) for jobs that keep their own files (the marketing cycle). */
  dataDir?: string;
  /** Marketing runtime: ad configuration and adapter. Absent = safe defaults (cap 0, no adapter). */
  marketing?: MarketingRuntime;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const fmt = (v: unknown): string => {
  const n = num(v);
  return n === null ? 'no disponible' : n.toLocaleString('es-BO', { maximumFractionDigits: 1 });
};
/** Rates arrive as a fraction (0–1); larger values are taken as already in percent. */
const pct = (v: unknown): string => {
  const n = num(v);
  if (n === null) return 'no disponible';
  return `${(n <= 1 ? n * 100 : n).toLocaleString('es-BO', { maximumFractionDigits: 1 })} %`;
};
const oneLine = (v: unknown, max = 200) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Calendar parts of `now` in the business time zone (Bolivia, UTC−4, no DST). */
export function laPazParts(now: Date): { date: string; month: string; weekday: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: BUSINESS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    month: `${get('year')}-${get('month')}`,
    weekday: get('weekday'),
  };
}

export const isMondayInLaPaz = (now: Date): boolean => laPazParts(now).weekday === 'Mon';

/** Valid alarms only, most severe first. Unknown levels count as warn (fail towards attention). */
export function parseAlarms(data: Record<string, unknown>): Alarm[] {
  const out: Alarm[] = [];
  for (const a of Array.isArray(data.alarms) ? data.alarms : []) {
    if (!isObj(a) || typeof a.code !== 'string' || !/^[a-z0-9_]{1,60}$/.test(a.code)) continue;
    const level: Level = a.level === 'info' || a.level === 'critical' ? a.level : 'warn';
    out.push({ code: a.code, level, message: oneLine(a.message_es) });
  }
  return out.sort((x, y) => LEVEL_ORDER[x.level] - LEVEL_ORDER[y.level]);
}

function channelsLine(v: unknown): string {
  if (!isObj(v)) return 'no disponible';
  const items = Object.entries(v)
    .filter(([k, n]) => /^[a-z][a-z_]{0,29}$/.test(k) && num(n) !== null)
    .map(([k, n]) => `${k} ${fmt(n)}`);
  return items.length > 0 ? items.join(' · ') : 'no disponible';
}

function creditsLine(v: unknown): string {
  if (!isObj(v)) return 'no disponible';
  const status = oneLine(v.status, 40) || 'no disponible';
  return num(v.remaining_pct) === null ? status : `${status} (${fmt(v.remaining_pct)} % restante)`;
}

/** Digest section (Spanish). `weekly` adds the Monday report. Never includes costs. */
export function formatChannelUsage(data: Record<string, unknown>, o: { month: string; weekly: boolean }) {
  const month = typeof data.month === 'string' && /^\d{4}-\d{2}$/.test(data.month) ? data.month : o.month;
  const alarms = parseAlarms(data);
  const lines = [`## Alarmas de canales (${month})`, ''];
  if (alarms.length === 0) lines.push(`- ${LEVEL_EMOJI.info} Sin alarmas.`);
  for (const a of alarms)
    lines.push(`- ${LEVEL_EMOJI[a.level]} ${a.code}${a.message ? `: ${a.message}` : ''}`);

  if (o.weekly) {
    const voice = isObj(data.voice) ? data.voice : {};
    const week = isObj(data.last_7_days) ? data.last_7_days : {};
    const handoff = isObj(week.handoff) ? week.handoff : isObj(data.handoff) ? data.handoff : {};
    lines.push(
      '',
      '## Informe semanal (últimos 7 días)',
      '',
      `- Minutos de voz: ${fmt(week.voice_minutes)} en la semana; ${fmt(voice.minutes_used)} en el mes.`,
      `- Créditos de voz: ${creditsLine(data.elevenlabs_credits)}.`,
      `- Conversaciones por canal: ${channelsLine(week.conversations_by_channel)}.`,
      `- Enlaces a la web: ${fmt(handoff.links_sent)} enviados, ${fmt(handoff.links_opened)} abiertos; ` +
        `desvío ${pct(handoff.deflection_rate)}.`,
    );
  }
  return lines.join('\n');
}

export function unavailableSection(month: string, why: string): string {
  return `## Alarmas de canales (${month})\n\n- Métrica no disponible (${why}).`;
}

/**
 * Job body. Critical alarms open ONE board task per alarm code per month (state `escalated:<code>`),
 * only through the job role's own escalate_to_human.
 */
export async function runChannelUsageAlarms(ctx: CodeJobContext): Promise<string> {
  const { month } = laPazParts(ctx.now);
  if (!ctx.has(CHANNEL_USAGE_TOOL))
    return unavailableSection(month, 'la plataforma no ofrece get_channel_usage');
  let data: Record<string, unknown>;
  try {
    data = await ctx.call(CHANNEL_USAGE_TOOL, { month });
  } catch (e) {
    if (e instanceof PlatformToolError) return unavailableSection(month, `get_channel_usage: ${e.code}`);
    throw e;
  }
  const out = formatChannelUsage(data, { month, weekly: isMondayInLaPaz(ctx.now) });

  if (ctx.has('escalate_to_human')) {
    for (const a of parseAlarms(data).filter((x) => x.level === 'critical')) {
      const key = `escalated:${a.code}`;
      if (ctx.state[key] === month) continue;
      try {
        await ctx.call('escalate_to_human', { reason: `channel_usage_critical:${a.code}` });
        ctx.state[key] = month;
      } catch (e) {
        if (!(e instanceof PlatformToolError)) throw e;
      }
    }
  }
  return out;
}
