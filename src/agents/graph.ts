import { Agent, handoff, type Model, type RunContext } from '@openai/agents';
import type { LlmRole } from '../config/roles.js';
import type { RoleConnection } from '../mcp/connection.js';
import type { OrchestratorContext } from './context.js';
import { HANDOFF_TOOL } from './handoff.js';
import { HANDOFF_DESCRIPTIONS, PROMPTS } from './prompts.js';

export type OtAgent = Agent<OrchestratorContext>;

export interface GraphDeps {
  connections: Partial<Record<LlmRole, RoleConnection>>;
  /** One (budgeted) model per role. */
  models: Record<LlmRole, Model>;
  now?: () => Date;
}

/**
 * Channel identifiers are appended by code from the run context (set by the channel bridge), so the
 * model never has to trust ids typed by the customer.
 */
function contextBlock(ctx: OrchestratorContext, now: Date, handoffTool: boolean): string {
  const lines = [`- fecha_hora_utc: ${now.toISOString()}`];
  if (ctx.kind === 'conversation') {
    lines.push(`- conversation_id: ${ctx.conversationId}`);
    lines.push(`- channel: ${ctx.channel ?? 'desconocido'}`);
    lines.push(`- lead_id: ${ctx.leadId ?? '(aún no registrado: usa upsert_lead)'}`);
    lines.push(`- thread_id: ${ctx.threadId ?? '(sin hilo entrante verificado)'}`);
    if (ctx.channel === 'whatsapp') {
      // Whether the web handoff is possible is decided by code (tool listed + verified thread), not by the model.
      const available = handoffTool && !!ctx.threadId;
      lines.push(`- enlace_web: ${available ? 'disponible' : 'no disponible (atiende todo por aquí)'}`);
      if (available) lines.push(`- enlace_web_ya_enviado_24h: ${ctx.handoffLinkRecent ? 'sí' : 'no'}`);
    }
  } else {
    lines.push(`- tarea_programada: ${ctx.job ?? 'desconocida'}`);
  }
  return `\n\nCONTEXTO (lo fija el sistema, no el cliente):\n${lines.join('\n')}`;
}

function makeAgent(role: LlmRole, deps: GraphDeps): OtAgent {
  const conn = deps.connections[role];
  if (!conn)
    throw new Error(`No platform connection for role ${role} (missing OT_MCP_TOKEN_${role.toUpperCase()}?)`);
  return new Agent<OrchestratorContext>({
    name: role,
    handoffDescription: HANDOFF_DESCRIPTIONS[role] ?? '',
    instructions: (rc: RunContext<OrchestratorContext>) =>
      PROMPTS[role] +
      contextBlock(rc.context, deps.now?.() ?? new Date(), conn.toolNames.includes(HANDOFF_TOOL)),
    model: deps.models[role],
    modelSettings: { parallelToolCalls: false },
    tools: conn.tools,
  });
}

export interface CustomerGraph {
  entry: OtAgent;
  agents: Record<'attention' | 'sales' | 'support', OtAgent>;
}

/**
 * Customer path. Handoffs (explicit, documented in docs/agentes.md):
 *   attention → sales | support
 *   sales     → support            (post-sale problem or complaint)
 *   support   → sales              (customer wants to buy more)
 * Any agent → human: the escalate_to_human MCP tool (a board task on the platform).
 * Approval interruptions and budget cuts also route to humans (docs/supervision-humana.md).
 */
export function buildCustomerGraph(deps: GraphDeps): CustomerGraph {
  const attention = makeAgent('attention', deps);
  const sales = makeAgent('sales', deps);
  const support = makeAgent('support', deps);
  attention.handoffs = [handoff(sales), handoff(support)];
  sales.handoffs = [handoff(support)];
  support.handoffs = [handoff(sales)];
  return { entry: attention, agents: { attention, sales, support } };
}

/** Supervisory agents run alone (no handoffs) from scheduled jobs. */
export function buildSupervisoryAgent(role: LlmRole, deps: GraphDeps): OtAgent {
  return makeAgent(role, deps);
}
