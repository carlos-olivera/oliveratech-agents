import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, safeFileName, writeJson } from '../stores/json-file.js';
import { hasErrors, type LintIssue } from './lint.js';

/**
 * Draft store: every outgoing piece of the marketing cycle (ads, posts, messages, scripts) is saved here
 * and NOTHING else. There is no tool, job or code path that posts, sends or spends: a human reads the
 * draft, publishes or sends it from their own account, and approves it with `pnpm marketing approve`.
 * Files: <OT_DATA_DIR>/marketing/drafts/<id>.json (0600, atomic writes). No customer data: contact
 * names are never stored (templates use {{placeholders}} that a human fills in).
 */

export const DRAFT_KINDS = [
  'ad_campaign',
  'ad_rsa',
  'linkedin_post',
  'outreach_message',
  'interview_script',
  'interview_invite',
  'strategy',
  'niche_proposal',
  'utm_table',
  'weekly_pack',
] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

export const DRAFT_STATUSES = ['draft', 'approved', 'rejected', 'superseded'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

export interface Draft {
  id: string;
  kind: DraftKind;
  cycle: number;
  title: string;
  /** Markdown shown to the reviewer (the exact text to publish or send is inside). */
  body: string;
  /** Structured data (e.g. the campaign structure). Never secrets. */
  data?: Record<string, unknown>;
  status: DraftStatus;
  lint: LintIssue[];
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  rejectReason?: string;
}

export type DraftInput = Pick<Draft, 'id' | 'kind' | 'cycle' | 'title' | 'body' | 'data' | 'lint'>;

export class DraftError extends Error {}

export class DraftStore {
  constructor(
    private readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private dir = () => join(this.dataDir, 'marketing', 'drafts');
  private file = (id: string) => join(this.dir(), `${safeFileName(id)}.json`);

  async get(id: string): Promise<Draft | null> {
    return readJson<Draft | null>(this.file(id), null);
  }

  async list(filter: { status?: DraftStatus; kind?: DraftKind; cycle?: number } = {}): Promise<Draft[]> {
    let names: string[];
    try {
      names = await readdir(this.dir());
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const out: Draft[] = [];
    for (const n of names.filter((x) => x.endsWith('.json')).sort()) {
      const d = await this.get(n.slice(0, -5));
      if (!d) continue;
      if (filter.status && d.status !== filter.status) continue;
      if (filter.kind && d.kind !== filter.kind) continue;
      if (filter.cycle !== undefined && d.cycle !== filter.cycle) continue;
      out.push(d);
    }
    return out;
  }

  /**
   * Creates the draft if the id is new. An existing draft is never overwritten (a human may already be
   * reviewing it): returns `created: false` and the stored version.
   */
  async create(input: DraftInput): Promise<{ draft: Draft; created: boolean }> {
    const existing = await this.get(input.id);
    if (existing) return { draft: existing, created: false };
    const at = this.now().toISOString();
    const draft: Draft = { ...input, status: 'draft', createdAt: at, updatedAt: at };
    await writeJson(this.file(draft.id), draft);
    return { draft, created: true };
  }

  async approve(id: string, by: string): Promise<Draft> {
    const d = await this.get(id);
    if (!d) throw new DraftError(`Unknown draft ${id}`);
    if (d.status !== 'draft') throw new DraftError(`Draft ${id} is ${d.status}, not draft`);
    if (hasErrors(d.lint)) throw new DraftError(`Draft ${id} has lint errors and cannot be approved`);
    if (!/^[\p{L}\p{N} ._@-]{1,60}$/u.test(by)) throw new DraftError('Invalid approver name');
    const at = this.now().toISOString();
    const next: Draft = { ...d, status: 'approved', decidedAt: at, decidedBy: by, updatedAt: at };
    await writeJson(this.file(id), next);
    return next;
  }

  async reject(id: string, by: string, reason: string): Promise<Draft> {
    const d = await this.get(id);
    if (!d) throw new DraftError(`Unknown draft ${id}`);
    if (d.status !== 'draft' && d.status !== 'approved') throw new DraftError(`Draft ${id} is ${d.status}`);
    const at = this.now().toISOString();
    const next: Draft = {
      ...d,
      status: 'rejected',
      decidedAt: at,
      decidedBy: by.slice(0, 60),
      rejectReason: reason.slice(0, 500),
      updatedAt: at,
    };
    await writeJson(this.file(id), next);
    return next;
  }

  /** Marks a draft as replaced by a newer one (kept for the audit trail). */
  async supersede(id: string): Promise<void> {
    const d = await this.get(id);
    if (!d || d.status === 'superseded') return;
    await writeJson(this.file(id), { ...d, status: 'superseded', updatedAt: this.now().toISOString() });
  }

  async approvedOfKind(kind: DraftKind, cycle?: number): Promise<Draft[]> {
    return this.list({ kind, status: 'approved', ...(cycle === undefined ? {} : { cycle }) });
  }
}
