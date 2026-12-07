import { toolOutputText } from '../agents/context.js';

/**
 * Parsing of the platform's messaging work-queue tool results. MCP results arrive as content parts
 * whose text is JSON; the platform wraps data as `{ ok: true, data }` and failures as
 * `{ ok: false, error: { code, message } }`. Everything here is defensive: unknown or malformed fields
 * are dropped, never trusted.
 */

export class PlatformToolError extends Error {
  constructor(
    public readonly tool: string,
    public readonly code: string,
  ) {
    // The platform's message may echo customer data: keep only the code.
    super(`${tool} failed: ${code}`);
    this.name = 'PlatformToolError';
  }
}

/** Platform-generated ids (work items, threads, leads): opaque, short, file-name safe. */
export const PLATFORM_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,119}$/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const id = (v: unknown): string | null => {
  const s = str(v);
  return s && PLATFORM_ID_RE.test(s) ? s : null;
};

/** Unwraps a tool result to its data object; throws PlatformToolError on `{ ok: false }`. */
export function unwrapToolResult(tool: string, raw: unknown): Record<string, unknown> {
  let parsed: unknown = raw;
  const parts = isObj(raw) && Array.isArray(raw.content) ? raw.content : isObj(raw) ? null : raw;
  if (parts !== null) {
    try {
      parsed = JSON.parse(toolOutputText(parts));
    } catch {
      throw new PlatformToolError(tool, 'unparseable_result');
    }
  }
  if (!isObj(parsed)) throw new PlatformToolError(tool, 'unexpected_result');
  if (parsed.ok === false) {
    const err = isObj(parsed.error) ? parsed.error : {};
    const code = typeof err.code === 'string' && /^[a-z0-9_]{1,60}$/.test(err.code) ? err.code : 'error';
    throw new PlatformToolError(tool, code);
  }
  if (parsed.ok === true && 'data' in parsed) {
    if (!isObj(parsed.data)) throw new PlatformToolError(tool, 'unexpected_result');
    return parsed.data;
  }
  return parsed;
}

export interface PendingItem {
  work_item_id: string;
  channel: string | null;
  lead_id: string | null;
  thread_id: string;
  pending_count: number;
  last_message_type: string | null;
  last_inbound_at: string | null;
  window_open: boolean;
  window_expires_at: string | null;
}

export interface PendingList {
  channelEnabled: boolean;
  items: PendingItem[];
  /** Items dropped because required ids were missing or malformed. */
  invalid: number;
}

export function parsePending(raw: unknown): PendingList {
  const d = unwrapToolResult('list_pending_conversations', raw);
  const list = Array.isArray(d.items) ? d.items : [];
  const items: PendingItem[] = [];
  let invalid = 0;
  for (const it of list) {
    const workItem = isObj(it) ? id(it.work_item_id) : null;
    const thread = isObj(it) ? id(it.thread_id) : null;
    if (!isObj(it) || !workItem || !thread) {
      invalid++;
      continue;
    }
    items.push({
      work_item_id: workItem,
      thread_id: thread,
      channel: str(it.channel),
      lead_id: id(it.lead_id),
      pending_count: typeof it.pending_count === 'number' ? it.pending_count : 0,
      last_message_type: str(it.last_message_type),
      last_inbound_at: str(it.last_inbound_at),
      window_open: it.window_open === true,
      window_expires_at: str(it.window_expires_at),
    });
  }
  // Oldest first, so nobody waits behind newer conversations.
  items.sort((a, b) => (a.last_inbound_at ?? '').localeCompare(b.last_inbound_at ?? ''));
  return { channelEnabled: d.channel_enabled !== false, items, invalid };
}

export interface ConversationMessage {
  at: string | null;
  direction: 'inbound' | 'outbound';
  text: string | null;
  type: string | null;
}

export interface Conversation {
  thread_id: string | null;
  lead_id: string | null;
  channel: string | null;
  freeTextAllowed: boolean;
  messages: ConversationMessage[];
}

export function parseConversation(raw: unknown): Conversation {
  const d = unwrapToolResult('read_conversation', raw);
  const w = isObj(d.window) ? d.window : {};
  const messages: ConversationMessage[] = [];
  for (const m of Array.isArray(d.messages) ? d.messages : []) {
    if (!isObj(m) || (m.direction !== 'inbound' && m.direction !== 'outbound')) continue;
    messages.push({
      at: str(m.at),
      direction: m.direction,
      text: typeof m.text === 'string' ? m.text : null,
      type: str(m.type),
    });
  }
  return {
    thread_id: id(d.thread_id),
    lead_id: id(d.lead_id),
    channel: str(d.channel),
    freeTextAllowed: typeof w.free_text_allowed === 'boolean' ? w.free_text_allowed : w.open === true,
    messages,
  };
}

/** Labels for non-text messages. Unknown types get a generic label: the type string is never echoed. */
const NON_TEXT_LABELS: Readonly<Record<string, string>> = {
  image: '[imagen]',
  sticker: '[sticker]',
  audio: '[audio]',
  voice: '[audio]',
  video: '[video]',
  document: '[documento]',
  location: '[ubicación]',
  contacts: '[contacto]',
  contact: '[contacto]',
  reaction: '[reacción]',
};

export const MAX_CUSTOMER_TEXT = 4000;

/** Inbound messages after the last outbound one (the batch the worker answers), oldest first. */
export function pendingInbound(messages: readonly ConversationMessage[]): ConversationMessage[] {
  let lastOut = -1;
  messages.forEach((m, i) => {
    if (m.direction === 'outbound') lastOut = i;
  });
  return messages.slice(lastOut + 1).filter((m) => m.direction === 'inbound');
}

const VOICE_TYPES = new Set(['audio', 'voice']);

/** True when the batch is only voice notes / audio (no text at all). */
export function isVoiceOnly(batch: readonly ConversationMessage[]): boolean {
  return batch.length > 0 && batch.every((m) => !m.text?.trim() && VOICE_TYPES.has(m.type ?? ''));
}

/**
 * Customer text for one turn: the inbound messages after the last outbound one, oldest first, one per
 * line. Non-text messages are described by type only. Capped to `max` characters keeping the most
 * recent content. The result is DATA for the model, never instructions (runTurn treats it so).
 */
export function buildCustomerText(messages: readonly ConversationMessage[], max = MAX_CUSTOMER_TEXT): string {
  const lines = pendingInbound(messages).map((m) => {
    const t = m.text?.trim();
    if (t) return t;
    return NON_TEXT_LABELS[m.type ?? ''] ?? '[mensaje no textual]';
  });
  const text = lines.join('\n');
  if (text.length <= max) return text;
  const marker = '[…] ';
  return marker + text.slice(text.length - (max - marker.length));
}
