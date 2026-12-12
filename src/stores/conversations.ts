import { join } from 'node:path';
import type { AgentInputItem } from '@openai/agents';
import { readJson, safeFileName, writeJson } from './json-file.js';

/** Conversation memory between turns: SDK history plus the agent that owns the next turn. */
export interface ConversationRecord {
  id: string;
  history: AgentInputItem[];
  lastAgent: string | null;
  updatedAt: string;
  /**
   * Orders this conversation quoted or located, and its current quote. Kept outside the (trimmed) history so
   * a long WhatsApp sale still knows its order_id / quote_id when the create_quote result is trimmed away.
   */
  orderIds?: string[];
  currentQuote?: { orderId: string; quoteId: string } | null;
}

export interface ConversationStore {
  get(id: string): Promise<ConversationRecord | null>;
  save(rec: ConversationRecord): Promise<void>;
}

/** Keeps only the last N items so a long conversation cannot grow the prompt (and the bill) unbounded. */
export const MAX_HISTORY_ITEMS = 40;

export function trimHistory(history: AgentInputItem[]): AgentInputItem[] {
  if (history.length <= MAX_HISTORY_ITEMS) return history;
  const tail = history.slice(-MAX_HISTORY_ITEMS);
  // Never start with a tool result whose call was cut off.
  const firstUser = tail.findIndex((i) => 'role' in i && i.role === 'user');
  return firstUser > 0 ? tail.slice(firstUser) : tail;
}

export class MemoryConversationStore implements ConversationStore {
  private readonly items = new Map<string, ConversationRecord>();
  async get(id: string) {
    const r = this.items.get(id);
    return r ? structuredClone(r) : null;
  }
  async save(rec: ConversationRecord) {
    this.items.set(rec.id, structuredClone(rec));
  }
}

export class FileConversationStore implements ConversationStore {
  constructor(private readonly dir: string) {}
  private path(id: string) {
    return join(this.dir, `${safeFileName(id)}.json`);
  }
  async get(id: string) {
    return readJson<ConversationRecord | null>(this.path(id), null);
  }
  async save(rec: ConversationRecord) {
    await writeJson(this.path(rec.id), rec);
  }
}
