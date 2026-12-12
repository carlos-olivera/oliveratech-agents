import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEFAULT_BUDGET,
  ROLE_DEFAULT_BUDGET,
  DEFAULT_MODELS,
  DEFAULT_WORKER,
  isAllowedMcpUrl,
  loadConfig,
} from '../src/config/env.js';
import { configureTracing } from '../src/bootstrap.js';
import { simEnv } from './support/harness.js';

const fails = (env: Record<string, string>, pattern: RegExp) => {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as ConfigError).message).toMatch(pattern);
    return;
  }
  throw new Error('expected ConfigError');
};

describe('config validation', () => {
  it('accepts a valid environment with safe defaults', () => {
    const c = loadConfig(simEnv());
    expect(c.adSpendCapUsd).toBe(0);
    expect(c.agentsEnabled).toBe(true);
    expect(c.models.attention).toBe(DEFAULT_MODELS.attention);
    expect(c.models.sales).toBe(DEFAULT_MODELS.sales);
    expect(c.budgets.sales.runMaxUsd).toBeGreaterThan(0);
    expect(Object.keys(c.mcpTokens)).toHaveLength(7);
  });

  it('applies per-role overrides', () => {
    const c = loadConfig(
      simEnv({
        OT_MODEL_DEFAULT: 'gpt-5-mini',
        OT_MODEL_ATTENTION: 'gpt-5-nano',
        OT_BUDGET_SALES_RUN_MAX_USD: '0.02',
      }),
    );
    expect(c.models.attention).toBe('gpt-5-nano');
    expect(c.models.ceo).toBe('gpt-5-mini');
    expect(c.budgets.sales.runMaxUsd).toBe(0.02);
    expect(c.budgets.support.runMaxUsd).not.toBe(0.02);
  });

  it('rejects bad values, naming the variable but never echoing the value', () => {
    fails(simEnv({ OT_PLATFORM_MCP_URL: 'http://platform.example.com/mcp' }), /OT_PLATFORM_MCP_URL: .*https/);
    fails(
      simEnv({ OT_PLATFORM_MCP_URL: 'https://platform.example.com/mcp?token=abc' }),
      /OT_PLATFORM_MCP_URL/,
    );
    fails(simEnv({ OT_MCP_TOKEN_SALES: 'short' }), /OT_MCP_TOKEN_SALES/);
    fails(simEnv({ OT_MODEL_SALES: 'gpt-unknown' }), /OT_MODEL_SALES: model has no entry/);
    fails(simEnv({ OT_AD_SPEND_CAP_USD: '-1' }), /OT_AD_SPEND_CAP_USD/);
    fails(simEnv({ OT_BUDGET_QA_RUN_MAX_USD: '5', OT_BUDGET_QA_DAY_MAX_USD: '1' }), /OT_BUDGET_QA_\*/);
    fails(simEnv({ OT_TRACING_ENABLED: 'yes' }), /OT_TRACING_ENABLED/);
    try {
      loadConfig(simEnv({ OT_MCP_TOKEN_SALES: 'short' }));
    } catch (e) {
      expect((e as Error).message).not.toContain('short');
    }
  });

  it('requires a distinct token per agent and at least one token', () => {
    const env = simEnv();
    fails({ ...env, OT_MCP_TOKEN_SUPPORT: env.OT_MCP_TOKEN_SALES! }, /must differ/);
    fails({ OT_PLATFORM_MCP_URL: 'https://platform.example.com/mcp' }, /at least one agent token/);
  });

  it('tracing is on by default but needs an exporter key; can be turned off', () => {
    const c = loadConfig(simEnv({ OT_TRACING_ENABLED: '' }));
    expect(c.tracingEnabled).toBe(true);
    expect(configureTracing({ tracingEnabled: true, openaiApiKey: null })).toBe(false);
    expect(configureTracing({ tracingEnabled: false, openaiApiKey: 'placeholder-not-a-real-key-000' })).toBe(
      false,
    );
  });

  it('budget defaults: illustrative per role; sales/support sized for a sale; ad cap 0', () => {
    expect(DEFAULT_BUDGET).toEqual({
      runMaxTokens: 50_000,
      runMaxUsd: 0.04,
      dayMaxTokens: 1_500_000,
      dayMaxUsd: 0.3,
    });
    const c = loadConfig(simEnv());
    for (const [role, b] of Object.entries(c.budgets)) {
      expect(b).toEqual(ROLE_DEFAULT_BUDGET[role as keyof typeof ROLE_DEFAULT_BUDGET] ?? DEFAULT_BUDGET);
      expect(b.runMaxUsd).toBeLessThanOrEqual(b.dayMaxUsd);
    }
    // A WhatsApp sales turn (≈ 6 calls × 15k tokens) fits in one run.
    expect(c.budgets.sales.runMaxTokens).toBeGreaterThanOrEqual(6 * 15_000);
    expect(c.adSpendCapUsd).toBe(0);
    // Per-run must not exceed per-day.
    fails(simEnv({ OT_BUDGET_SALES_RUN_MAX_USD: '3' }), /OT_BUDGET_SALES_\*/);
    // A global override applies to every role, role defaults included.
    const g = loadConfig(simEnv({ OT_BUDGET_RUN_MAX_TOKENS: '70000' }));
    expect(g.budgets.sales.runMaxTokens).toBe(70_000);
    expect(g.budgets.attention.runMaxTokens).toBe(70_000);
    expect(g.budgets.sales.dayMaxUsd).toBe(ROLE_DEFAULT_BUDGET.sales!.dayMaxUsd);
  });

  it('MCP URL matrix: https anywhere, http only for loopback or <service>.railway.internal', () => {
    const ok = [
      'https://platform.example.com/mcp',
      'http://localhost:8787/mcp',
      'http://127.0.0.1:8787/mcp',
      'http://[::1]:8787/mcp',
      'http://platform.railway.internal:8080/mcp',
      'http://my-platform.railway.internal/mcp',
    ];
    const bad = [
      'http://example.com/mcp',
      'http://evilrailway.internal/mcp',
      'http://railway.internal/mcp',
      'http://x.railway.internal.evil.com/mcp',
      'http://platform.railway.internal@evil.com/mcp',
      'ftp://platform.railway.internal/mcp',
    ];
    for (const u of ok) expect(isAllowedMcpUrl(u), u).toBe(true);
    for (const u of bad) expect(isAllowedMcpUrl(u), u).toBe(false);
    for (const u of ok) expect(loadConfig(simEnv({ OT_PLATFORM_MCP_URL: u })).platformMcpUrl).toBe(u);
    for (const u of ['http://example.com/mcp', 'http://evilrailway.internal/mcp']) {
      fails(simEnv({ OT_PLATFORM_MCP_URL: u }), /OT_PLATFORM_MCP_URL: must be https/);
    }
    for (const u of [
      'http://user:pw@platform.railway.internal:8080/mcp',
      'http://platform.railway.internal:8080/mcp?token=abc',
      'https://user:pw@platform.example.com/mcp',
    ]) {
      try {
        loadConfig(simEnv({ OT_PLATFORM_MCP_URL: u }));
        throw new Error('expected ConfigError');
      } catch (e) {
        expect((e as Error).message).toMatch(/credentials or a query string/);
        expect((e as Error).message).not.toContain('pw');
        expect((e as Error).message).not.toContain('abc');
      }
    }
  });

  it('worker variables: defaults, overrides and bounds', () => {
    expect(loadConfig(simEnv()).worker).toEqual(DEFAULT_WORKER);
    expect(DEFAULT_WORKER).toEqual({
      pollSeconds: 10,
      idlePollSeconds: 30,
      maxItemsPerCycle: 10,
      jobsCheckMinutes: 15,
      port: 8080,
    });
    const c = loadConfig(
      simEnv({
        OT_WORKER_POLL_SECONDS: '5',
        OT_WORKER_IDLE_POLL_SECONDS: '60',
        OT_WORKER_MAX_ITEMS_PER_CYCLE: '3',
        OT_WORKER_JOBS_CHECK_MINUTES: '0',
        PORT: '3000',
      }),
    );
    expect(c.worker).toEqual({
      pollSeconds: 5,
      idlePollSeconds: 60,
      maxItemsPerCycle: 3,
      jobsCheckMinutes: 0,
      port: 3000,
    });
    fails(simEnv({ OT_WORKER_POLL_SECONDS: '1' }), /OT_WORKER_POLL_SECONDS/);
    fails(simEnv({ OT_WORKER_POLL_SECONDS: '301' }), /OT_WORKER_POLL_SECONDS/);
    fails(simEnv({ OT_WORKER_POLL_SECONDS: 'ten' }), /OT_WORKER_POLL_SECONDS/);
    fails(simEnv({ OT_WORKER_IDLE_POLL_SECONDS: '1' }), /OT_WORKER_IDLE_POLL_SECONDS/);
    fails(simEnv({ OT_WORKER_MAX_ITEMS_PER_CYCLE: '0' }), /OT_WORKER_MAX_ITEMS_PER_CYCLE/);
    fails(simEnv({ OT_WORKER_JOBS_CHECK_MINUTES: '-1' }), /OT_WORKER_JOBS_CHECK_MINUTES/);
    fails(simEnv({ PORT: '70000' }), /PORT/);
  });
});
