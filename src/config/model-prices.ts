/**
 * Public list prices of OpenAI text models, USD per 1M tokens (Standard tier, short context).
 *
 * Source: https://developers.openai.com/api/docs/pricing — checked 2026-12-05.
 * Prices change: re-check the source before relying on these numbers and update `PRICES_CHECKED_AT`.
 * Prompt caching is automatic on supported models (https://developers.openai.com/api/docs/guides/prompt-caching);
 * cached input tokens are billed at `cachedInput`. Cache-write surcharges of some newer models are not
 * modelled here (budgets stay conservative because output tokens dominate the estimate).
 *
 * The budget guard refuses to run a model that has no entry here (fail closed): an unknown price
 * would make the USD cut meaningless.
 */
export const PRICES_CHECKED_AT = '2026-12-05';
export const PRICES_SOURCE = 'https://developers.openai.com/api/docs/pricing';

export interface ModelPrice {
  input: number;
  cachedInput: number;
  output: number;
}

export const MODEL_PRICES_USD_PER_MTOK: Readonly<Record<string, ModelPrice>> = {
  'gpt-5-nano': { input: 0.05, cachedInput: 0.005, output: 0.4 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2.0 },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.02, output: 1.25 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5.4': { input: 2.5, cachedInput: 0.25, output: 15.0 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-6.1-terra': { input: 1.0, cachedInput: 0.05, output: 5.0 },
};

export interface TokenCount {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** Cost in USD of one model call. Throws for a model without a known price. */
export function costUsd(model: string, t: TokenCount, table = MODEL_PRICES_USD_PER_MTOK): number {
  const p = table[model];
  if (!p) throw new Error(`No price for model "${model}" in the price table`);
  const cached = Math.min(t.cachedInputTokens, t.inputTokens);
  return (
    ((t.inputTokens - cached) * p.input + cached * p.cachedInput + t.outputTokens * p.output) / 1_000_000
  );
}
