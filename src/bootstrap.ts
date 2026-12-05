import { join } from 'node:path';
import { OpenAIProvider, setDefaultOpenAIKey, setTracingDisabled, type Model } from '@openai/agents';
import { FileApprovalStore, type ApprovalStore } from './approvals/store.js';
import { FileUsageStore, type UsageStore } from './budget/budget.js';
import type { Config } from './config/env.js';
import type { LlmRole } from './config/roles.js';
import { connectRole, type FetchLike, type RoleConnection } from './mcp/connection.js';
import { createLogger, type Logger } from './observability/logger.js';
import { buildBudgetedModels, Orchestrator } from './orchestrator.js';
import { FileConversationStore, type ConversationStore } from './stores/conversations.js';

export interface BootstrapOptions {
  /** Roles to connect (each needs its own OT_MCP_TOKEN_<ROLE>). */
  roles: readonly LlmRole[];
  logger?: Logger;
  fetch?: FetchLike;
  /** Model resolver override (tests, offline demos). Defaults to the OpenAI provider. */
  resolveModel?: (role: LlmRole, modelName: string) => Promise<Model> | Model;
  stores?: { conversations?: ConversationStore; approvals?: ApprovalStore; usage?: UsageStore };
  now?: () => Date;
}

/**
 * Tracing: on by default with sensitive data excluded (traceIncludeSensitiveData=false on every run);
 * OT_TRACING_ENABLED=false turns it off. Without an OpenAI key there is nowhere to export, so it is off.
 */
export function configureTracing(config: Pick<Config, 'tracingEnabled' | 'openaiApiKey'>): boolean {
  const enabled = config.tracingEnabled && !!config.openaiApiKey;
  setTracingDisabled(!enabled);
  return enabled;
}

export async function bootstrap(config: Config, o: BootstrapOptions): Promise<Orchestrator> {
  const logger = o.logger ?? createLogger(config.logLevel);
  const tracing = configureTracing(config);

  let resolveModel = o.resolveModel;
  if (!resolveModel) {
    if (!config.openaiApiKey) throw new Error('OPENAI_API_KEY is required to run agents with OpenAI models');
    setDefaultOpenAIKey(config.openaiApiKey);
    const provider = new OpenAIProvider({ apiKey: config.openaiApiKey });
    resolveModel = (_role, name) => provider.getModel(name);
  }

  const connections: Partial<Record<LlmRole, RoleConnection>> = {};
  try {
    for (const role of o.roles) {
      const token = config.mcpTokens[role];
      if (!token) throw new Error(`OT_MCP_TOKEN_${role.toUpperCase()} is required for role ${role}`);
      connections[role] = await connectRole({
        role,
        url: config.platformMcpUrl,
        token,
        adSpendCapUsd: config.adSpendCapUsd,
        logger,
        ...(o.fetch ? { fetch: o.fetch } : {}),
      });
      logger.info('platform connected', { role, tools: connections[role]?.toolNames.length });
    }
  } catch (e) {
    await Promise.allSettled(Object.values(connections).map((c) => c?.close()));
    throw e;
  }

  const usage = o.stores?.usage ?? new FileUsageStore(join(config.dataDir, 'usage'));
  const models = buildBudgetedModels(config, usage, resolveModel, logger, o.now);
  logger.info('orchestrator ready', { roles: o.roles, tracing, agentsEnabled: config.agentsEnabled });
  return new Orchestrator({
    config,
    connections,
    models,
    conversations:
      o.stores?.conversations ?? new FileConversationStore(join(config.dataDir, 'conversations')),
    approvals: o.stores?.approvals ?? new FileApprovalStore(join(config.dataDir, 'approvals')),
    logger,
    ...(o.now ? { now: o.now } : {}),
  });
}
