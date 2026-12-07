import type { LlmRole } from '../config/roles.js';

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
