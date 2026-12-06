import { z } from 'zod';
import { MODEL_PRICES_USD_PER_MTOK } from './model-prices.js';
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
  tracingEnabled: boolean;
  /** Global kill switch: when false, no agent runs; conversations are handed to a human. */
  agentsEnabled: boolean;
  maxTurns: number;
  dataDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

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

/** Conservative defaults; override per role with OT_BUDGET_<ROLE>_<LIMIT>. */
export const DEFAULT_BUDGET: Budget = {
  runMaxTokens: 60_000,
  runMaxUsd: 0.05,
  dayMaxTokens: 2_000_000,
  dayMaxUsd: 1.0,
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
const usd = z.coerce.number().min(0).max(1_000);

/** Bearer tokens are opaque; the platform accepts [A-Za-z0-9._~+/=-]{20,4096}. */
const token = z.string().regex(/^[A-Za-z0-9._~+/=-]{20,4096}$/, 'must be 20+ token characters');

const urlSchema = z
  .string()
  .url()
  .refine((u) => {
    const url = new URL(u);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || (local && url.protocol === 'http:');
  }, 'must be https (http only for localhost)')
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

  const globalBudget = {} as Budget;
  for (const [k, suffix] of Object.entries(BUDGET_KEYS) as [keyof Budget, string][]) {
    const schema = k.endsWith('Usd') ? usd : intIn(1, 100_000_000);
    globalBudget[k] = take(`OT_BUDGET_${suffix}`, schema, DEFAULT_BUDGET[k]) ?? DEFAULT_BUDGET[k];
  }
  const budgets = {} as Record<LlmRole, Budget>;
  for (const role of LLM_ROLES) {
    const b = { ...globalBudget };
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
  const tracingEnabled = take('OT_TRACING_ENABLED', bool(true)) ?? true;
  const agentsEnabled = take('OT_AGENTS_ENABLED', bool(true)) ?? true;
  const maxTurns = take('OT_MAX_TURNS', intIn(1, 50), 12) ?? 12;
  const dataDir = take('OT_DATA_DIR', z.string().min(1).max(500), './data') ?? './data';
  const logLevel = take('OT_LOG_LEVEL', z.enum(['debug', 'info', 'warn', 'error']), 'info') ?? 'info';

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
    tracingEnabled,
    agentsEnabled,
    maxTurns,
    dataDir,
    logLevel,
  };
}
