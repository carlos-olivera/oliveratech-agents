import { z } from 'zod';
import { MODEL_PRICES_USD_PER_MTOK } from './model-prices.js';
import { adPolicyOverrideSchema, resolveAdPolicy, type AdPolicy } from '../marketing/policy.js';
import { LLM_ROLES, type LlmRole } from './roles.js';

/**
 * Configuration from environment variables, validated with zod. Error messages name variables, never
 * values (values may be secrets).
 */

export interface Budget {
  runMaxTokens: number;
  runMaxUsd: number;
  dayMaxTokens: number;
  dayMaxUsd: number;
}

export interface Config {
  platformMcpUrl: string;
  /** One bearer token per agent role. Only roles with a token can be started. */
  mcpTokens: Partial<Record<LlmRole, string>>;
  openaiApiKey: string | null;
  models: Record<LlmRole, string>;
  budgets: Record<LlmRole, Budget>;
  /** USD per month allowed for paid ads. 0 (default) blocks every ad-related tool call. */
  adSpendCapUsd: number;
  /** 0 = nothing released; 1 = the owner released tranche 1 (capped by OT_AD_TRANCHE1_USD). Never above 1 here. */
  adTranche: 0 | 1;
  /** Maximum cost per paid licence during the test (USD). */
  adCacMaxUsd: number;
  /** Caps and thresholds of the ad guardian and the cycle decision (OT_AD_PERMANENT_CAP_USD, …). */
  adPolicy: AdPolicy;
  /** All OT_GOOGLE_ADS_* variables are present. The values are never read into Config. */
  googleAdsConfigured: boolean;
  /** LinkedIn cadence defined by the owner (posts per week); 0 = not defined yet. */
  linkedinPostsPerWeek: number;
  /** Sender name and short bio for signed marketing drafts; null = drafts keep {{placeholders}}. */
  ownerName: string | null;
  ownerBio: string | null;
  tracingEnabled: boolean;
  /** Global kill switch: when false, no agent runs; conversations are handed to a human. */
  agentsEnabled: boolean;
  maxTurns: number;
  dataDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  worker: WorkerConfig;
}

/** Long-running worker (`src/cli/worker.ts`): queue polling, scheduled jobs and health endpoint. */
export interface WorkerConfig {
  pollSeconds: number;
  /** Slower interval used after a cycle that found the queue empty. */
  idlePollSeconds: number;
  maxItemsPerCycle: number;
  /** How often due supervisory jobs are checked. 0 = never (run `jobs run-due` from cron instead). */
  jobsCheckMinutes: number;
  /** Health endpoint port (`PORT`, set by Railway). */
  port: number;
}

export const DEFAULT_WORKER: WorkerConfig = {
  pollSeconds: 10,
  idlePollSeconds: 30,
  maxItemsPerCycle: 10,
  jobsCheckMinutes: 15,
  port: 8080,
};

/** Cheap model for triage, stronger model for sales/support and supervisory digests. */
export const DEFAULT_MODELS: Readonly<Record<LlmRole, string>> = {
  attention: 'gpt-5.4-nano',
  sales: 'gpt-5.4-mini',
  support: 'gpt-5.4-mini',
  marketing: 'gpt-5.4-mini',
  finance_supervisor: 'gpt-5.4-mini',
  ceo: 'gpt-5.4-mini',
  qa: 'gpt-5.4-nano',
};

/**
 * ILLUSTRATIVE defaults so a fresh checkout runs with a hard cut. Size them for your own traffic and set
 * the real values in the environment: OT_BUDGET_<LIMIT> (every role) and OT_BUDGET_<ROLE>_<LIMIT>.
 */
export const DEFAULT_BUDGET: Budget = {
  runMaxTokens: 50_000,
  runMaxUsd: 0.04,
  dayMaxTokens: 1_500_000,
  dayMaxUsd: 0.3,
};

/**
 * Customer-path roles on the stronger model (sales, support) run several tool calls per customer turn, each
 * one resending the long prompt and the tool schemas: with the general per-run default, a sales turn was cut
 * right after create_quote and the conversation went to a human. They get their own (illustrative) defaults;
 * OT_BUDGET_* (global) and OT_BUDGET_<ROLE>_* still override them.
 */
export const ROLE_DEFAULT_BUDGET: Readonly<Partial<Record<LlmRole, Budget>>> = {
  sales: { runMaxTokens: 200_000, runMaxUsd: 0.15, dayMaxTokens: 4_000_000, dayMaxUsd: 1.5 },
  support: { runMaxTokens: 200_000, runMaxUsd: 0.15, dayMaxTokens: 4_000_000, dayMaxUsd: 1.5 },
};

const BUDGET_KEYS = {
  runMaxTokens: 'RUN_MAX_TOKENS',
  runMaxUsd: 'RUN_MAX_USD',
  dayMaxTokens: 'DAY_MAX_TOKENS',
  dayMaxUsd: 'DAY_MAX_USD',
} as const satisfies Record<keyof Budget, string>;

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));

const intIn = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/** A JSON document validated by `schema`. Parse errors never echo the value. */
const jsonOf = <T>(schema: z.ZodType<T>) =>
  z
    .string()
    .max(10_000)
    .transform((raw, ctx) => {
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be valid JSON' });
        return z.NEVER;
      }
    })
    .pipe(schema);
const usd = z.coerce.number().min(0).max(1_000);

/** Bearer tokens are opaque; the platform accepts [A-Za-z0-9._~+/=-]{20,4096}. */
const token = z.string().regex(/^[A-Za-z0-9._~+/=-]{20,4096}$/, 'must be 20+ token characters');

/** Railway private network hostnames (`<service>.railway.internal`): traffic never leaves the project. */
const RAILWAY_INTERNAL_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+railway\.internal$/;

/** https anywhere; plain http only for loopback or Railway's private network. */
export function isAllowedMcpUrl(u: string): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  return ['localhost', '127.0.0.1', '[::1]'].includes(host) || RAILWAY_INTERNAL_RE.test(host);
}

const urlSchema = z
  .string()
  .url()
  .refine(isAllowedMcpUrl, 'must be https (http only for localhost or <service>.railway.internal)')
  .refine(
    (u) => !new URL(u).username && !new URL(u).password && !new URL(u).search,
    'must not carry credentials or a query string',
  );

const roleEnv = (role: LlmRole) => role.toUpperCase();

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const issues: string[] = [];
  const take = <T>(name: string, schema: z.ZodType<T>, fallback?: T): T | undefined => {
    const raw = env[name];
    if ((raw === undefined || raw === '') && fallback !== undefined) return fallback;
    const r = schema.safeParse(raw === '' ? undefined : raw);
    if (!r.success) {
      issues.push(`${name}: ${r.error.issues.map((i) => i.message).join('; ')}`);
      return undefined;
    }
    return r.data;
  };

  const platformMcpUrl = take('OT_PLATFORM_MCP_URL', urlSchema);
  const openaiApiKey = take('OPENAI_API_KEY', z.string().min(20).optional()) ?? null;

  const mcpTokens: Partial<Record<LlmRole, string>> = {};
  for (const role of LLM_ROLES) {
    const name = `OT_MCP_TOKEN_${roleEnv(role)}`;
    if (env[name]) {
      const t = take(name, token);
      if (t) mcpTokens[role] = t;
    }
  }
  // Each agent has its OWN identity on the platform: a shared token would collapse roles.
  const seen = new Map<string, LlmRole>();
  for (const [role, t] of Object.entries(mcpTokens) as [LlmRole, string][]) {
    const other = seen.get(t);
    if (other) issues.push(`OT_MCP_TOKEN_${roleEnv(role)}: must differ from OT_MCP_TOKEN_${roleEnv(other)}`);
    seen.set(t, role);
  }
  if (Object.keys(mcpTokens).length === 0)
    issues.push('OT_MCP_TOKEN_<ROLE>: at least one agent token is required');

  const defaultModel = env.OT_MODEL_DEFAULT || undefined;
  const models = {} as Record<LlmRole, string>;
  for (const role of LLM_ROLES) {
    const name = `OT_MODEL_${roleEnv(role)}`;
    const m = env[name] || defaultModel || DEFAULT_MODELS[role];
    if (!MODEL_PRICES_USD_PER_MTOK[m]) {
      issues.push(
        `${env[name] ? name : 'OT_MODEL_DEFAULT'}: model has no entry in the price table (src/config/model-prices.ts)`,
      );
    }
    models[role] = m;
  }

  // Global overrides only for the limits actually set (they apply to every role, role defaults included).
  const globalBudget: Partial<Budget> = {};
  for (const [k, suffix] of Object.entries(BUDGET_KEYS) as [keyof Budget, string][]) {
    const schema = k.endsWith('Usd') ? usd : intIn(1, 100_000_000);
    const v = take(`OT_BUDGET_${suffix}`, schema.optional());
    if (v !== undefined) globalBudget[k] = v;
  }
  const budgets = {} as Record<LlmRole, Budget>;
  for (const role of LLM_ROLES) {
    const b: Budget = { ...DEFAULT_BUDGET, ...ROLE_DEFAULT_BUDGET[role], ...globalBudget };
    for (const [k, suffix] of Object.entries(BUDGET_KEYS) as [keyof Budget, string][]) {
      const schema = k.endsWith('Usd') ? usd : intIn(1, 100_000_000);
      b[k] = take(`OT_BUDGET_${roleEnv(role)}_${suffix}`, schema, b[k]) ?? b[k];
    }
    if (b.runMaxTokens > b.dayMaxTokens || b.runMaxUsd > b.dayMaxUsd) {
      issues.push(`OT_BUDGET_${roleEnv(role)}_*: per-run limits must not exceed per-day limits`);
    }
    budgets[role] = b;
  }

  const adSpendCapUsd = take('OT_AD_SPEND_CAP_USD', usd, 0) ?? 0;
  const adTranche = (take('OT_AD_TRANCHE', z.enum(['0', '1']), '0') ?? '0') === '1' ? 1 : 0;
  const adPolicy = resolveAdPolicy({
    permanentMonthlyCapUsd: take('OT_AD_PERMANENT_CAP_USD', usd, 0) ?? 0,
    tranche1CapUsd: take('OT_AD_TRANCHE1_USD', usd, 0) ?? 0,
    override: take('OT_AD_POLICY_JSON', jsonOf(adPolicyOverrideSchema).optional()) ?? {},
  });
  if (adPolicy.tranche1CapUsd > adPolicy.permanentMonthlyCapUsd)
    issues.push('OT_AD_TRANCHE1_USD: must not exceed OT_AD_PERMANENT_CAP_USD');
  const adCacMaxUsd =
    take('OT_AD_CAC_MAX_USD', z.coerce.number().min(1).max(50), adPolicy.defaultCacMaxUsd) ??
    adPolicy.defaultCacMaxUsd;
  const ownerName = take('OT_OWNER_NAME', z.string().trim().min(1).max(80).optional()) ?? null;
  const ownerBio = take('OT_OWNER_BIO', z.string().trim().min(1).max(300).optional()) ?? null;
  const linkedinPostsPerWeek = take('OT_LINKEDIN_POSTS_PER_WEEK', intIn(0, 14), 0) ?? 0;
  // Google Ads credentials: all or none. Only their presence is recorded (values stay in the environment).
  const adsVars = [
    'OT_GOOGLE_ADS_CUSTOMER_ID',
    'OT_GOOGLE_ADS_DEVELOPER_TOKEN',
    'OT_GOOGLE_ADS_CLIENT_ID',
    'OT_GOOGLE_ADS_CLIENT_SECRET',
    'OT_GOOGLE_ADS_REFRESH_TOKEN',
  ];
  const adsSet = adsVars.filter((v) => !!env[v]);
  if (adsSet.length > 0 && adsSet.length < adsVars.length)
    issues.push(`OT_GOOGLE_ADS_*: set all of ${adsVars.join(', ')} or none`);
  if (adTranche === 1 && adSpendCapUsd <= 0)
    issues.push(
      'OT_AD_TRANCHE=1 needs OT_AD_SPEND_CAP_USD > 0 (a released tranche without a cap is a mistake)',
    );
  if (adTranche === 1 && (adPolicy.permanentMonthlyCapUsd <= 0 || adPolicy.tranche1CapUsd <= 0))
    issues.push('OT_AD_TRANCHE=1 needs OT_AD_PERMANENT_CAP_USD > 0 and OT_AD_TRANCHE1_USD > 0');
  const googleAdsConfigured = adsSet.length === adsVars.length;
  const tracingEnabled = take('OT_TRACING_ENABLED', bool(true)) ?? true;
  const agentsEnabled = take('OT_AGENTS_ENABLED', bool(true)) ?? true;
  const maxTurns = take('OT_MAX_TURNS', intIn(1, 50), 12) ?? 12;
  const dataDir = take('OT_DATA_DIR', z.string().min(1).max(500), './data') ?? './data';
  const logLevel = take('OT_LOG_LEVEL', z.enum(['debug', 'info', 'warn', 'error']), 'info') ?? 'info';
  const W = DEFAULT_WORKER;
  const worker: WorkerConfig = {
    pollSeconds: take('OT_WORKER_POLL_SECONDS', intIn(2, 300), W.pollSeconds) ?? W.pollSeconds,
    idlePollSeconds:
      take('OT_WORKER_IDLE_POLL_SECONDS', intIn(2, 900), W.idlePollSeconds) ?? W.idlePollSeconds,
    maxItemsPerCycle:
      take('OT_WORKER_MAX_ITEMS_PER_CYCLE', intIn(1, 50), W.maxItemsPerCycle) ?? W.maxItemsPerCycle,
    jobsCheckMinutes:
      take('OT_WORKER_JOBS_CHECK_MINUTES', intIn(0, 1440), W.jobsCheckMinutes) ?? W.jobsCheckMinutes,
    port: take('PORT', intIn(1, 65_535), W.port) ?? W.port,
  };

  if (issues.length > 0 || !platformMcpUrl) {
    throw new ConfigError(issues.length > 0 ? issues : ['OT_PLATFORM_MCP_URL: required']);
  }
  return {
    platformMcpUrl,
    mcpTokens,
    openaiApiKey,
    models,
    budgets,
    adSpendCapUsd,
    adTranche,
    adCacMaxUsd,
    adPolicy,
    googleAdsConfigured,
    linkedinPostsPerWeek,
    ownerName,
    ownerBio,
    tracingEnabled,
    agentsEnabled,
    maxTurns,
    dataDir,
    logLevel,
    worker,
  };
}
