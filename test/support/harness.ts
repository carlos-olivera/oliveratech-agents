import { setTracingDisabled } from '@openai/agents';
import { MemoryApprovalStore, type ApprovalStore } from '../../src/approvals/store.js';
import { MemoryUsageStore } from '../../src/budget/budget.js';
import { bootstrap } from '../../src/bootstrap.js';
import { loadConfig, type Config } from '../../src/config/env.js';
import { LLM_ROLES, type LlmRole } from '../../src/config/roles.js';
import { createLogger } from '../../src/observability/logger.js';
import type { Orchestrator } from '../../src/orchestrator.js';
import { SIM_TOKENS, SimulatedPlatform, type SimOptions } from '../../src/sim/platform.js';
import { MemoryConversationStore } from '../../src/stores/conversations.js';
import { ScriptedModel, type Step } from './scripted-model.js';

/** URL is never contacted: requests are routed in-process to the simulated platform via `fetch`. */
export const SIM_URL = 'http://127.0.0.1:8787/mcp';

export function simEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { OT_PLATFORM_MCP_URL: SIM_URL, OT_TRACING_ENABLED: 'false' };
  for (const r of LLM_ROLES) env[`OT_MCP_TOKEN_${r.toUpperCase()}`] = SIM_TOKENS[r];
  return { ...env, ...extra };
}

export interface Harness {
  orchestrator: Orchestrator;
  sim: SimulatedPlatform;
  models: Record<LlmRole, ScriptedModel>;
  approvals: ApprovalStore;
  conversations: MemoryConversationStore;
  usage: MemoryUsageStore;
  logs: string[];
  config: Config;
}

export async function createHarness(o: {
  scripts?: Partial<Record<LlmRole, Step[]>>;
  roles?: readonly LlmRole[];
  env?: Record<string, string>;
  sim?: SimOptions;
  usagePerCall?: { inputTokens: number; outputTokens: number };
  approvals?: ApprovalStore;
  usage?: MemoryUsageStore;
}): Promise<Harness> {
  setTracingDisabled(true);
  const config = loadConfig(simEnv(o.env));
  const sim = new SimulatedPlatform(o.sim);
  const models = Object.fromEntries(
    LLM_ROLES.map((r) => [r, new ScriptedModel([...(o.scripts?.[r] ?? [])], o.usagePerCall)]),
  ) as Record<LlmRole, ScriptedModel>;
  const logs: string[] = [];
  const approvals = o.approvals ?? new MemoryApprovalStore();
  const conversations = new MemoryConversationStore();
  const usage = o.usage ?? new MemoryUsageStore();
  const orchestrator = await bootstrap(config, {
    roles: o.roles ?? ['attention', 'sales', 'support'],
    logger: createLogger('debug', (l) => logs.push(l)),
    fetch: sim.fetch,
    resolveModel: (role) => models[role],
    stores: { approvals, conversations, usage },
  });
  return { orchestrator, sim, models, approvals, conversations, usage, logs, config };
}
