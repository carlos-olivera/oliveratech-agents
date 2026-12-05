import { AsyncLocalStorage } from 'node:async_hooks';
import type { Model, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents';
import type { Budget } from '../config/env.js';
import { costUsd, MODEL_PRICES_USD_PER_MTOK, type ModelPrice } from '../config/model-prices.js';
import type { LlmRole } from '../config/roles.js';
import { join } from 'node:path';
import { readJson, writeJson } from '../stores/json-file.js';

/**
 * Per-agent budgets with a hard cut. Every model call goes through `BudgetedModel`, which:
 *  1. refuses the call if the agent already reached its per-run or per-day token/USD limit;
 *  2. caps `maxTokens` of the call to what is left;
 *  3. records actual usage and cost (public list prices) and, if a limit is now exceeded, discards
 *     the response and throws `BudgetExceededError`.
 * The orchestrator catches that error, stops the run, escalates to a human and logs it.
 */

export class BudgetExceededError extends Error {
  constructor(
    public readonly role: LlmRole,
    public readonly scope: 'run' | 'day',
    public readonly limit: 'tokens' | 'usd',
  ) {
    super(`Budget exceeded for ${role}: ${scope} ${limit} limit`);
    this.name = 'BudgetExceededError';
  }
}

export interface Spend {
  tokens: number;
  usd: number;
}

/** Daily spend per role, persisted so restarts do not reset the day budget. */
export interface UsageStore {
  getDay(day: string, role: LlmRole): Promise<Spend>;
  addDay(day: string, role: LlmRole, spend: Spend): Promise<Spend>;
}

export class MemoryUsageStore implements UsageStore {
  private readonly m = new Map<string, Spend>();
  async getDay(day: string, role: LlmRole) {
    return { ...(this.m.get(`${day}:${role}`) ?? { tokens: 0, usd: 0 }) };
  }
  async addDay(day: string, role: LlmRole, s: Spend) {
    const cur = await this.getDay(day, role);
    const next = { tokens: cur.tokens + s.tokens, usd: cur.usd + s.usd };
    this.m.set(`${day}:${role}`, next);
    return next;
  }
}

export class FileUsageStore implements UsageStore {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly dir: string) {}
  private path(day: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid day');
    return join(this.dir, `usage-${day}.json`);
  }
  async getDay(day: string, role: LlmRole) {
    const all = await readJson<Record<string, Spend>>(this.path(day), {});
    return all[role] ?? { tokens: 0, usd: 0 };
  }
  addDay(day: string, role: LlmRole, s: Spend): Promise<Spend> {
    const next = this.chain.then(async () => {
      const all = await readJson<Record<string, Spend>>(this.path(day), {});
      const cur = all[role] ?? { tokens: 0, usd: 0 };
      all[role] = { tokens: cur.tokens + s.tokens, usd: cur.usd + s.usd };
      await writeJson(this.path(day), all);
      return all[role];
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** Per-run spend, keyed by role, carried through async calls of one run. */
export interface RunBudgetScope {
  runId: string;
  spend: Map<LlmRole, Spend>;
}

export const budgetScope = new AsyncLocalStorage<RunBudgetScope>();

export function withRunBudget<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  return budgetScope.run({ runId, spend: new Map() }, fn);
}

export function utcDay(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

function cachedTokens(details: unknown): number {
  const list = Array.isArray(details) ? details : details ? [details] : [];
  return list.reduce<number>((n, d) => {
    const v = (d as Record<string, unknown>)?.cached_tokens;
    return n + (typeof v === 'number' ? v : 0);
  }, 0);
}

export interface BudgetedModelOptions {
  role: LlmRole;
  modelName: string;
  budget: Budget;
  usage: UsageStore;
  /** Resolves the real model lazily (OpenAI provider in production, scripted model in tests). */
  resolve: () => Promise<Model> | Model;
  onSpend?: (e: { role: LlmRole; model: string; tokens: number; usd: number }) => void;
  now?: () => Date;
  prices?: Readonly<Record<string, ModelPrice>>;
}

export class BudgetedModel implements Model {
  private inner: Model | null = null;
  private readonly price: ModelPrice;
  constructor(private readonly o: BudgetedModelOptions) {
    const table = o.prices ?? MODEL_PRICES_USD_PER_MTOK;
    const p = table[o.modelName];
    // Fail closed: without a price the USD cut cannot work.
    if (!p) throw new Error(`No price for model "${o.modelName}"`);
    this.price = p;
  }

  private async model(): Promise<Model> {
    this.inner ??= await this.o.resolve();
    return this.inner;
  }

  private scope(): RunBudgetScope {
    const s = budgetScope.getStore();
    if (!s) throw new Error('Model call outside a run budget scope (use withRunBudget)');
    return s;
  }

  private async remaining(scope: RunBudgetScope): Promise<{ tokens: number; usd: number; day: string }> {
    const { budget, role } = this.o;
    const day = utcDay(this.o.now?.() ?? new Date());
    const run = scope.spend.get(role) ?? { tokens: 0, usd: 0 };
    const daily = await this.o.usage.getDay(day, role);
    if (run.tokens >= budget.runMaxTokens) throw new BudgetExceededError(role, 'run', 'tokens');
    if (run.usd >= budget.runMaxUsd) throw new BudgetExceededError(role, 'run', 'usd');
    if (daily.tokens >= budget.dayMaxTokens) throw new BudgetExceededError(role, 'day', 'tokens');
    if (daily.usd >= budget.dayMaxUsd) throw new BudgetExceededError(role, 'day', 'usd');
    return {
      tokens: Math.min(budget.runMaxTokens - run.tokens, budget.dayMaxTokens - daily.tokens),
      usd: Math.min(budget.runMaxUsd - run.usd, budget.dayMaxUsd - daily.usd),
      day,
    };
  }

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const scope = this.scope();
    const left = await this.remaining(scope);
    const maxByUsd = Math.floor((left.usd * 1_000_000) / this.price.output);
    const cap = Math.max(1, Math.min(left.tokens, maxByUsd));
    const current = request.modelSettings.maxTokens;
    const capped: ModelRequest = {
      ...request,
      modelSettings: { ...request.modelSettings, maxTokens: current ? Math.min(current, cap) : cap },
    };

    const response = await (await this.model()).getResponse(capped);

    const u = response.usage;
    const tokens = u.totalTokens || u.inputTokens + u.outputTokens;
    const usd = costUsd(
      this.o.modelName,
      {
        inputTokens: u.inputTokens,
        cachedInputTokens: cachedTokens(u.inputTokensDetails),
        outputTokens: u.outputTokens,
      },
      { [this.o.modelName]: this.price },
    );
    const run = scope.spend.get(this.o.role) ?? { tokens: 0, usd: 0 };
    const runNext = { tokens: run.tokens + tokens, usd: run.usd + usd };
    scope.spend.set(this.o.role, runNext);
    const dayNext = await this.o.usage.addDay(left.day, this.o.role, { tokens, usd });
    this.o.onSpend?.({ role: this.o.role, model: this.o.modelName, tokens, usd });

    const b = this.o.budget;
    // Hard cut: the response that crossed a limit is discarded, so nothing beyond budget acts.
    if (runNext.tokens > b.runMaxTokens) throw new BudgetExceededError(this.o.role, 'run', 'tokens');
    if (runNext.usd > b.runMaxUsd) throw new BudgetExceededError(this.o.role, 'run', 'usd');
    if (dayNext.tokens > b.dayMaxTokens) throw new BudgetExceededError(this.o.role, 'day', 'tokens');
    if (dayNext.usd > b.dayMaxUsd) throw new BudgetExceededError(this.o.role, 'day', 'usd');
    return response;
  }

  // eslint-disable-next-line require-yield
  async *getStreamedResponse(_request: ModelRequest): AsyncIterable<StreamEvent> {
    // Streaming would let tokens out before the post-call budget check; it is not used here.
    throw new Error('Streaming is disabled for budgeted models');
  }
}

/** Finds a BudgetExceededError anywhere in an error's cause chain (the SDK may wrap model errors). */
export function findBudgetError(e: unknown): BudgetExceededError | null {
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof BudgetExceededError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}
