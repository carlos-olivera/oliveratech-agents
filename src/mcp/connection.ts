import {
  createMCPToolStaticFilter,
  getAllMcpTools,
  MCPServerStreamableHttp,
  type FunctionTool,
  type MCPServer,
  type Tool,
} from '@openai/agents';
import { approvalFor } from '../approvals/policy.js';
import {
  adSpendCapGuardrail,
  attentionLinkBeforeQualifying,
  codeTypedByCustomer,
  noSecretsInToolArgs,
  outgoingMessageCheck,
  quoteBeforeProvisioning,
  recordEvidenceAndScreen,
  roleAllowListGuardrail,
} from '../guardrails/index.js';
import type { OrchestratorContext } from '../agents/context.js';
import { CODE_ONLY_TOOLS, ROLE_TOOLS, type LlmRole } from '../config/roles.js';
import type { Logger } from '../observability/logger.js';
import { normalizeToolArgs, toolErrorContent, withFallbackCopy } from './normalize.js';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RoleConnectionOptions {
  role: LlmRole;
  url: string;
  /** This agent's own bearer token (OT_MCP_TOKEN_<ROLE>). */
  token: string;
  adSpendCapUsd: number;
  logger: Logger;
  /** Custom fetch (tests route requests to the in-process simulated platform). */
  fetch?: FetchLike;
  timeoutMs?: number;
}

export interface RoleConnection {
  role: LlmRole;
  server: MCPServer;
  /**
   * MCP tools converted to SDK function tools, filtered to the role and wired to the approval policy.
   * Excludes CODE_ONLY_TOOLS: those are reachable through `call` only.
   */
  tools: Tool<unknown>[];
  /** Every allowed tool the platform listed for this role (model tools + code-only tools). */
  toolNames: string[];
  /** Direct deterministic call (used by code, e.g. budget-cut escalations; never by an LLM). */
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Streamable HTTP server whose calls go through normalizeToolArgs first (mcp/normalize.ts): fixable
 * arguments are fixed, the rest is answered locally with an `invalid_input` error the model can act on,
 * without a platform round trip. Results get the fallback customer copy (withFallbackCopy) when the platform sent
 * none. Every path (model tools and code calls) uses callTool.
 */
class NormalizingMcpServer extends MCPServerStreamableHttp {
  override async callTool(...[tool, args, ...rest]: Parameters<MCPServerStreamableHttp['callTool']>) {
    const n = normalizeToolArgs(tool, args);
    if (!n.ok)
      return toolErrorContent(n.code, n.message) as Awaited<ReturnType<MCPServerStreamableHttp['callTool']>>;
    return withFallbackCopy(await super.callTool(tool, n.args, ...rest));
  }
}

/** Tools whose thread_id is always the conversation's thread (others keep theirs only if the model sent one). */
const THREAD_TOOLS = new Set(['send_message', 'create_handoff_link']);

/**
 * Channel ids are facts of the conversation, set by the channel bridge (run context), not something a model
 * should copy: a mistyped lead_id made the platform answer not_found to sales (log_interaction, upsert_lead,
 * create_quote). In a conversation run, CODE writes the context's lead_id / thread_id into every call whose
 * schema takes them, replacing whatever the model typed.
 */
export function withConversationIds(
  tool: string,
  input: string,
  ctx: Partial<OrchestratorContext> | undefined,
  properties: Readonly<Record<string, unknown>>,
): string {
  if (ctx?.kind !== 'conversation' || (!ctx.leadId && !ctx.threadId)) return input;
  let args: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(input || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return input;
    args = v as Record<string, unknown>;
  } catch {
    return input;
  }
  const out = { ...args };
  if (ctx.leadId && 'lead_id' in properties) out.lead_id = ctx.leadId;
  if (ctx.threadId && 'thread_id' in properties && (THREAD_TOOLS.has(tool) || 'thread_id' in args))
    out.thread_id = ctx.threadId;
  return JSON.stringify(out);
}

/**
 * One MCP connection per agent role, with its own bearer token, so the platform identifies the role
 * and serves only its tools. On top, a client-side static allow-list mirrors the platform's ROLE_TOOLS.
 */
export async function connectRole(o: RoleConnectionOptions): Promise<RoleConnection> {
  const allowed = [...ROLE_TOOLS[o.role]];
  // An empty allow-list means "allow everything" in the SDK static filter: refuse it explicitly.
  if (allowed.length === 0) throw new Error(`Role ${o.role} has an empty tool allow-list`);

  const server = new NormalizingMcpServer({
    url: o.url,
    name: `platform_${o.role}`,
    cacheToolsList: true,
    // Deliberately NO X-Correlation-Id. The platform binds contact verifications to that header when present (else to
    // "agent:<agentId>:lead:<leadId>"), but it also treats it as a web conversation id: for attention it links the
    // id to the lead (upsert_lead / log_interaction), and public endpoints answer payment status and mint a web resume
    // token for a linked id. Without it the binding is this agent identity + the lead, stable across turns, runs and
    // restarts; sales verifies the e-mail AND quotes / sets contacts, so the proof is always found
    // (docs/agentes.md, "Verificación de contacto").
    requestInit: { headers: { authorization: `Bearer ${o.token}` } },
    ...(o.fetch ? { fetch: o.fetch } : {}),
    toolFilter: createMCPToolStaticFilter({ allowed }),
    toolInputGuardrails: [
      roleAllowListGuardrail(o.role),
      adSpendCapGuardrail(o.adSpendCapUsd),
      noSecretsInToolArgs,
      quoteBeforeProvisioning,
      outgoingMessageCheck,
      attentionLinkBeforeQualifying,
      codeTypedByCustomer,
    ],
    toolOutputGuardrails: [recordEvidenceAndScreen],
    timeout: o.timeoutMs ?? 20_000,
  });
  await server.connect();

  const listed = await server.listTools();
  const hidden = listed.filter((t) => !allowed.includes(t.name)).map((t) => t.name);
  if (hidden.length > 0) {
    // The platform should never list these for this token: worth an alert, not a crash.
    o.logger.warn('platform listed tools outside the role allow-list; hidden client-side', {
      role: o.role,
      hidden,
    });
  }

  const all = (await getAllMcpTools({
    mcpServers: [server],
    convertSchemasToStrict: false,
  })) as FunctionTool[];
  const tools = all.filter((t) => !CODE_ONLY_TOOLS.includes(t.name));
  for (const t of all) {
    if (!allowed.includes(t.name)) throw new Error(`Tool ${t.name} escaped the allow-list for ${o.role}`);
    // Dynamic human-in-the-loop policy per call (see approvals/policy.ts).
    t.needsApproval = async (_ctx, input) =>
      approvalFor(o.role, t.name, (input ?? {}) as unknown as Record<string, unknown>).required;
    const properties = ((t.parameters as { properties?: Record<string, unknown> }).properties ??
      {}) as Record<string, unknown>;
    const invoke = t.invoke;
    t.invoke = (runContext, input, details) =>
      invoke(
        runContext,
        withConversationIds(
          t.name,
          input,
          runContext?.context as Partial<OrchestratorContext> | undefined,
          properties,
        ),
        details,
      );
  }

  return {
    role: o.role,
    server,
    tools,
    toolNames: all.map((t) => t.name).sort(),
    call: async (tool, args) => {
      if (!allowed.includes(tool)) throw new Error(`Tool ${tool} not allowed for ${o.role}`);
      return server.callTool(tool, args);
    },
    close: () => server.close(),
  };
}
