import type { AgentInputItem } from '@openai/agents';
import type { LlmRole } from '../config/roles.js';
import type { WaRoute } from './routing.js';

/**
 * Channel identifier as defined by the platform (e.g. `web_chat`, `web_voice`). The orchestrator only
 * checks its shape; the platform validates the value.
 */
export type Channel = string;
export const CHANNEL_RE = /^[a-z][a-z_]{1,29}$/;

/** Conversation ids double as file names under OT_DATA_DIR (see stores/json-file.ts safeFileName). */
export const CONVERSATION_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}$/;

/** One tool result observed during the run: the only evidence the output guardrails accept. */
export interface ToolEvidence {
  tool: string;
  /** JSON (or text) as returned by the platform, truncated. */
  text: string;
}

/**
 * Run context shared by every agent of a run (serialized inside the RunState when a run pauses for
 * approval). Channel identifiers come from the deterministic channel bridge, never from customer text.
 */
export interface OrchestratorContext {
  conversationId: string;
  kind: 'conversation' | 'job';
  channel: Channel | null;
  leadId: string | null;
  threadId: string | null;
  /** Job name for scheduled supervisory runs. */
  job: string | null;
  /**
   * Set by the worker (code): a web handoff link was already sent in this conversation in the last 24 h.
   * Optional so RunStates serialized by earlier versions still load.
   */
  handoffLinkRecent?: boolean;
  /**
   * Orders already known in this conversation before the run started (code reads them from successful
   * create_quote / get_order_status / … results in the stored history). Optional for older RunStates.
   */
  knownOrderIds?: string[];
  /**
   * WhatsApp routing decided by code for this turn (agents/routing.ts): send the web link now, or the
   * customer declined it and the turn started with sales. Optional for older RunStates.
   */
  waRoute?: WaRoute | null;
  /**
   * WhatsApp, link delivered and the turn started with attention: the attention → sales handoff is disabled
   * (only a decline, decided by code, moves the purchase to sales). Optional for older RunStates.
   */
  salesHandoffBlocked?: boolean;
  /**
   * Invoice document asked by sales and answered with a redaction marker instead of the number:
   * 'redacted' the first time (explain once), 'redacted_again' after that (never ask again).
   */
  billingDoc?: 'redacted' | 'redacted_again' | null;
  /**
   * 6-digit codes the customer typed in this turn while a contact code was pending (routing.ts typedContactCodes):
   * the only codes verify_contact_code may submit. Optional for older RunStates.
   */
  typedCodes?: string[];
  /** Current quote of the conversation (stored with the conversation, see stores/conversations.ts). */
  currentQuote?: { orderId: string; quoteId: string } | null;
  /** Bodies of send_message calls of this run that passed the outgoing-message guardrail. */
  sentBodies?: string[];
  evidence: ToolEvidence[];
}

export const MAX_EVIDENCE_ITEMS = 60;
export const MAX_EVIDENCE_CHARS = 8_000;

/** Plain text of a tool output: MCP results arrive as content parts (`[{ type, text }]`). */
export function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  const parts = Array.isArray(output) ? output : [output];
  if (parts.every((p) => p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string')) {
    return parts.map((p) => (p as { text: string }).text).join('\n');
  }
  return JSON.stringify(output ?? null);
}

export function recordEvidence(ctx: OrchestratorContext, tool: string, output: unknown): void {
  const text = toolOutputText(output);
  ctx.evidence.push({ tool, text: text.slice(0, MAX_EVIDENCE_CHARS) });
  // A conversation without a lead yet: the lead upsert_lead created is THE lead of this conversation from now on
  // (code injects it into later calls, see mcp/connection.ts).
  if (ctx.kind === 'conversation' && !ctx.leadId) ctx.leadId = leadIdIn(tool, text);
  if (ctx.evidence.length > MAX_EVIDENCE_ITEMS)
    ctx.evidence.splice(0, ctx.evidence.length - MAX_EVIDENCE_ITEMS);
}

export function newConversationContext(input: {
  conversationId: string;
  channel: Channel;
  leadId?: string | null;
  threadId?: string | null;
  handoffLinkRecent?: boolean;
}): OrchestratorContext {
  return {
    conversationId: input.conversationId,
    kind: 'conversation',
    channel: input.channel,
    leadId: input.leadId ?? null,
    threadId: input.threadId ?? null,
    job: null,
    handoffLinkRecent: input.handoffLinkRecent === true,
    sentBodies: [],
    evidence: [],
  };
}

export function newJobContext(job: string, role: LlmRole, runId: string): OrchestratorContext {
  return {
    conversationId: `job-${job}-${role}-${runId}`,
    kind: 'job',
    channel: null,
    leadId: null,
    threadId: null,
    job,
    evidence: [],
  };
}

/** Tools whose successful result proves that an order exists for this conversation. */
export const ORDER_SOURCE_TOOLS: readonly string[] = [
  'create_quote',
  'get_quote',
  'get_order_status',
  'get_order',
  'get_lead',
];
const ORDER_ID_RE = /\bord_[A-Za-z0-9-]+/g;
const FAILED_RESULT_RE = /"ok"\s*:\s*false/;
const LEAD_ID_RE = /"lead_id"\s*:\s*"([A-Za-z0-9_][A-Za-z0-9_.:-]{0,119})"/;

/** Tools whose successful result names the conversation's lead. */
const LEAD_SOURCE_TOOLS: readonly string[] = ['upsert_lead', 'create_quote'];

function leadIdIn(tool: string, text: string): string | null {
  if (!LEAD_SOURCE_TOOLS.includes(tool) || FAILED_RESULT_RE.test(text)) return null;
  return LEAD_ID_RE.exec(text)?.[1] ?? null;
}

/** Lead of a stored conversation (last successful upsert_lead / create_quote), when the channel gave none. */
export function leadIdFromHistory(history: readonly AgentInputItem[]): string | null {
  for (let k = history.length - 1; k >= 0; k--) {
    const r = history[k] as { type?: string; name?: string; output?: unknown };
    if (r.type !== 'function_call_result' || typeof r.name !== 'string') continue;
    const id = leadIdIn(r.name, toolOutputText(r.output));
    if (id) return id;
  }
  return null;
}

function orderIdsIn(tool: string, text: string): string[] {
  if (!ORDER_SOURCE_TOOLS.includes(tool) || FAILED_RESULT_RE.test(text)) return [];
  return [...text.matchAll(ORDER_ID_RE)].map((m) => m[0]);
}

/** Order ids found in successful order-source tool results of a stored conversation history. */
export function orderIdsFromHistory(history: readonly AgentInputItem[]): string[] {
  const ids = new Set<string>();
  for (const item of history) {
    const r = item as { type?: string; name?: string; output?: unknown };
    if (r.type !== 'function_call_result' || typeof r.name !== 'string') continue;
    for (const id of orderIdsIn(r.name, toolOutputText(r.output))) ids.add(id);
  }
  return [...ids];
}

const QUOTE_ID_RE = /"quote_id"\s*:\s*"([A-Za-z0-9_][A-Za-z0-9_.:-]{0,119})"/;

/** order_id + quote_id of a successful create_quote result (null otherwise). */
function quoteIn(tool: string, text: string): { orderId: string; quoteId: string } | null {
  if (tool !== 'create_quote') return null;
  const orderId = orderIdsIn(tool, text)[0];
  const quoteId = QUOTE_ID_RE.exec(text)?.[1];
  return orderId && quoteId ? { orderId, quoteId } : null;
}

/** Most recent successful create_quote of a stored history. */
export function quoteFromHistory(
  history: readonly AgentInputItem[],
): { orderId: string; quoteId: string } | null {
  for (let k = history.length - 1; k >= 0; k--) {
    const r = history[k] as { type?: string; name?: string; output?: unknown };
    if (r.type !== 'function_call_result' || typeof r.name !== 'string') continue;
    const q = quoteIn(r.name, toolOutputText(r.output));
    if (q) return q;
  }
  return null;
}

/** Current quote: the most recent successful create_quote of this run, else the conversation's. */
export function currentQuote(
  ctx: Pick<OrchestratorContext, 'evidence' | 'currentQuote'>,
): { orderId: string; quoteId: string } | null {
  for (let k = ctx.evidence.length - 1; k >= 0; k--) {
    const q = quoteIn(ctx.evidence[k]!.tool, ctx.evidence[k]!.text);
    if (q) return q;
  }
  return ctx.currentQuote ?? null;
}

/** Order of the current quote, else the last order known from history. */
export function latestQuotedOrder(
  ctx: Pick<OrchestratorContext, 'evidence' | 'knownOrderIds' | 'currentQuote'>,
): string | null {
  return currentQuote(ctx)?.orderId ?? ctx.knownOrderIds?.at(-1) ?? null;
}

/** Orders known to this run: from earlier turns plus order-source results recorded in this run. */
export function knownOrders(ctx: Pick<OrchestratorContext, 'evidence' | 'knownOrderIds'>): Set<string> {
  const ids = new Set(ctx.knownOrderIds ?? []);
  for (const e of ctx.evidence) for (const id of orderIdsIn(e.tool, e.text)) ids.add(id);
  return ids;
}
