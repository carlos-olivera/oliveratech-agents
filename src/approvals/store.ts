import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, safeFileName, writeJson } from '../stores/json-file.js';

export interface PendingToolCall {
  callId: string;
  tool: string;
  agent: string;
  /** Redacted, truncated arguments for the human reviewer. */
  argsPreview: string;
  reasons: string[];
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

/**
 * A paused run. `state` is the serialized SDK RunState (conversation history included): it is
 * stored owner-only under the data dir and never logged.
 */
export interface PendingApproval {
  id: string;
  createdAt: string;
  conversationId: string;
  kind: 'conversation' | 'job';
  /** Name of the agent the run started from (needed to rebuild the graph for RunState.fromString). */
  startAgent: string;
  calls: PendingToolCall[];
  state: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface ApprovalStore {
  save(p: PendingApproval): Promise<void>;
  get(id: string): Promise<PendingApproval | null>;
  list(status?: ApprovalStatus): Promise<PendingApproval[]>;
}

export class MemoryApprovalStore implements ApprovalStore {
  private readonly items = new Map<string, PendingApproval>();
  async save(p: PendingApproval): Promise<void> {
    this.items.set(p.id, structuredClone(p));
  }
  async get(id: string): Promise<PendingApproval | null> {
    const p = this.items.get(id);
    return p ? structuredClone(p) : null;
  }
  async list(status?: ApprovalStatus): Promise<PendingApproval[]> {
    return [...this.items.values()]
      .filter((p) => !status || p.status === status)
      .map((p) => structuredClone(p))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

/** One JSON file per pending approval under `<dataDir>/approvals/`. */
export class FileApprovalStore implements ApprovalStore {
  constructor(private readonly dir: string) {}
  private path(id: string) {
    return join(this.dir, `${safeFileName(id)}.json`);
  }
  async save(p: PendingApproval): Promise<void> {
    await writeJson(this.path(p.id), p);
  }
  async get(id: string): Promise<PendingApproval | null> {
    return readJson<PendingApproval | null>(this.path(id), null);
  }
  async list(status?: ApprovalStatus): Promise<PendingApproval[]> {
    let files: string[];
    try {
      files = (await readdir(this.dir)).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const all = await Promise.all(
      files.map((f) => readJson<PendingApproval | null>(join(this.dir, f), null)),
    );
    return all
      .filter((p): p is PendingApproval => p !== null && (!status || p.status === status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}
