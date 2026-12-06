import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_MODELS, loadConfig } from '../src/config/env.js';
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
});
