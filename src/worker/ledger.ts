import { join } from 'node:path';
import { readJson, writeJson } from '../stores/json-file.js';

/**
 * Processed-ledger of the worker, keyed by `work_item_id|last_inbound_at`: one entry per customer
 * message batch. It makes the worker idempotent across crashes: once a turn ran, a restart only retries
 * the remaining steps (deliver, mark handled) and never runs the agent again for the same messages.
 *
 * Stages (in order): running → ran → delivering → delivered → handled. Side branches:
 * awaiting_approval (a human must decide first), poisoned (failed too often, escalated), failed
 * (last attempt threw before the turn ran; retried until MAX_ITEM_FAILURES).
 */
export type LedgerStage =
  'running' | 'failed' | 'ran' | 'delivering' | 'delivered' | 'handled' | 'awaiting_approval' | 'poisoned';

export interface LedgerEntry {
  stage: LedgerStage;
  workItemId: string;
  failures: number;
  updatedAt: string;
  /** Turn status (no customer data). */
  status?: string;
  /** Reply waiting to be delivered (cleared once delivered: the ledger keeps no conversation text). */
  reply?: string;
  agent?: string | null;
  /** Free-text replies allowed by the channel window when the turn ran. */
  freeText?: boolean;
  approvalId?: string;
  escalated?: boolean;
  /** Thread of the work item (platform id, no customer data). */
  threadId?: string;
  /**
   * When a web handoff link was delivered in this batch (by the agent or the voice-note reply). Read to
   * send at most one link per thread every 24 h; cleared if the reply could not be delivered.
   */
  handoffAt?: string;
}

export type LedgerEntries = Record<string, LedgerEntry>;

export interface LedgerStore {
  load(): Promise<LedgerEntries>;
  save(entries: LedgerEntries): Promise<void>;
}

export class MemoryLedgerStore implements LedgerStore {
  entries: LedgerEntries = {};
  async load() {
    return structuredClone(this.entries);
  }
  async save(entries: LedgerEntries) {
    this.entries = structuredClone(entries);
  }
}

/** `<OT_DATA_DIR>/worker/ledger.json`, written atomically (temp file + rename), mode 0600. */
export class FileLedgerStore implements LedgerStore {
  readonly path: string;
  constructor(dataDir: string) {
    this.path = join(dataDir, 'worker', 'ledger.json');
  }
  async load() {
    const doc = await readJson<{ version?: number; entries?: LedgerEntries }>(this.path, {});
    return doc.entries ?? {};
  }
  async save(entries: LedgerEntries) {
    await writeJson(this.path, { version: 1, entries });
  }
}

export const ledgerKey = (workItemId: string, lastInboundAt: string | null) =>
  `${workItemId}|${lastInboundAt ?? ''}`;

export const LEDGER_RETENTION_MS = 7 * 24 * 3_600_000;
export const LEDGER_MAX_ENTRIES = 2_000;

/**
 * Drops entries not touched for LEDGER_RETENTION_MS (a pruned unfinished item is simply picked up again
 * by the queue) and keeps at most LEDGER_MAX_ENTRIES, removing the oldest finished ones first.
 */
export function pruneLedger(entries: LedgerEntries, now: Date): number {
  const cutoff = now.getTime() - LEDGER_RETENTION_MS;
  let removed = 0;
  for (const [k, e] of Object.entries(entries)) {
    if (new Date(e.updatedAt).getTime() < cutoff) {
      delete entries[k];
      removed++;
    }
  }
  const keys = Object.keys(entries);
  if (keys.length > LEDGER_MAX_ENTRIES) {
    const order = keys.sort((a, b) => {
      const fa = entries[a]!.stage === 'handled' ? 0 : 1;
      const fb = entries[b]!.stage === 'handled' ? 0 : 1;
      return fa - fb || entries[a]!.updatedAt.localeCompare(entries[b]!.updatedAt);
    });
    for (const k of order.slice(0, keys.length - LEDGER_MAX_ENTRIES)) {
      delete entries[k];
      removed++;
    }
  }
  return removed;
}
