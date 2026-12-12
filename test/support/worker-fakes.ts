import type { LlmRole } from '../../src/config/roles.js';
import { createLogger } from '../../src/observability/logger.js';
import type { TurnResult } from '../../src/orchestrator.js';
import { MemoryLedgerStore } from '../../src/worker/ledger.js';
import { Worker, type TurnInput, type WorkerSession, type WorkerSettings } from '../../src/worker/worker.js';

/** Platform-shaped tool result: content parts whose text is the `{ ok, data }` envelope. */
export const ok = (data: unknown) => [{ type: 'text', text: JSON.stringify({ ok: true, data }) }];
export const notOk = (code: string) => [
  { type: 'text', text: JSON.stringify({ ok: false, error: { code, message: 'x' } }) },
];

export interface FakeThread {
  work_item_id: string;
  thread_id: string;
  lead_id: string | null;
  last_inbound_at: string;
  free_text_allowed?: boolean;
  messages: Array<{ direction: 'inbound' | 'outbound'; text: string | null; type?: string; at?: string }>;
}

/** In-memory session: a tiny fake work queue plus a scripted runTurn. No network, no model. */
export class FakeSession implements WorkerSession {
  channelEnabled = true;
  threads: FakeThread[] = [];
  calls: Array<{ role: LlmRole; tool: string; args: Record<string, unknown> }> = [];
  turns: TurnInput[] = [];
  escalations: Array<{ reason: string; leadId: string | null; conversationId: string; role?: LlmRole }> = [];
  approvals = new Map<string, string>();
  closed = 0;
  /** Tools the fake platform does not list (e.g. an older platform without create_handoff_link). */
  missingTools = new Set<string>();
  /** Per-call hook: return a value to override the result, or throw to simulate a failure. */
  onCall: (tool: string, args: Record<string, unknown>) => unknown = () => undefined;
  turnResult: (input: TurnInput) => TurnResult | Promise<TurnResult> = () => ({
    status: 'completed',
    reply: 'Hola, te ayudo.',
    agent: 'attention',
    messageSent: false,
  });

  async call(role: LlmRole, tool: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ role, tool, args });
    const override = this.onCall(tool, args);
    if (override !== undefined) return override;
    switch (tool) {
      case 'list_pending_conversations':
        return ok({
          channel_enabled: this.channelEnabled,
          items: this.channelEnabled
            ? this.threads.map((t) => ({
                work_item_id: t.work_item_id,
                channel: 'whatsapp',
                lead_id: t.lead_id,
                thread_id: t.thread_id,
                pending_count: 1,
                last_message_type: 'text',
                last_inbound_at: t.last_inbound_at,
                window_open: true,
                window_expires_at: null,
              }))
            : [],
        });
      case 'read_conversation': {
        const t = this.threads.find((x) => x.thread_id === args.thread_id);
        if (!t) return notOk('not_found');
        return ok({
          thread_id: t.thread_id,
          lead_id: t.lead_id,
          channel: 'whatsapp',
          initiated_by: 'customer',
          window: {
            open: true,
            last_inbound_at: t.last_inbound_at,
            expires_at: null,
            free_text_allowed: t.free_text_allowed ?? true,
          },
          open_work_item_id: t.work_item_id,
          messages: t.messages.map((m) => ({ at: m.at ?? t.last_inbound_at, type: 'text', ...m })),
        });
      }
      case 'send_message':
        return ok({ messageId: `msg_${this.calls.length}`, band: 'auto', status: 'approved' });
      case 'create_handoff_link': {
        const n = this.tools('create_handoff_link').length;
        return ok({
          handoff_id: `hof_${n}`,
          url: `https://www.example.invalid/?h=fake-token-${n}`,
          expires_at: '2026-12-07T12:00:00Z',
        });
      }
      case 'mark_conversation_handled': {
        const i = this.threads.findIndex((x) => x.work_item_id === args.work_item_id);
        if (i < 0) return notOk('not_found');
        this.threads.splice(i, 1);
        return ok({ work_item_id: args.work_item_id, status: 'handled' });
      }
      default:
        throw new Error(`unexpected tool ${tool}`);
    }
  }

  hasTool(_role: LlmRole, tool: string): boolean {
    return !this.missingTools.has(tool);
  }

  async runTurn(input: TurnInput): Promise<TurnResult> {
    this.turns.push(input);
    return this.turnResult(input);
  }

  async escalate(reason: string, o: { leadId: string | null; conversationId: string; role?: LlmRole }) {
    this.escalations.push({ reason, ...o });
    return true;
  }

  async approvalStatus(id: string) {
    return this.approvals.get(id) ?? null;
  }

  async close() {
    this.closed++;
  }

  tools(name: string) {
    return this.calls.filter((c) => c.tool === name);
  }
}

export function thread(n: number, messages?: FakeThread['messages']): FakeThread {
  return {
    work_item_id: `wi_${n}`,
    thread_id: `thr_${n}`,
    lead_id: `lead_${n}`,
    last_inbound_at: `2026-12-06T10:00:0${n}Z`,
    messages: messages ?? [{ direction: 'inbound', text: `mensaje ${n}` }],
  };
}

export const SETTINGS: WorkerSettings = {
  agentsEnabled: true,
  pollSeconds: 10,
  idlePollSeconds: 30,
  maxItemsPerCycle: 10,
  jobsCheckMinutes: 15,
};

/** Fake clock that only moves when a test (or the fake sleep) advances it. */
export class FakeClock {
  t = Date.UTC(2026, 11, 6, 12, 0, 0);
  now = () => new Date(this.t);
  advance(ms: number) {
    this.t += ms;
  }
}

export function makeWorker(o: {
  session?: FakeSession;
  settings?: Partial<WorkerSettings>;
  ledger?: MemoryLedgerStore;
  clock?: FakeClock;
  runDueJobs?: (s: WorkerSession) => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  openSession?: () => Promise<WorkerSession>;
}) {
  const session = o.session ?? new FakeSession();
  const ledger = o.ledger ?? new MemoryLedgerStore();
  const clock = o.clock ?? new FakeClock();
  const logs: string[] = [];
  const sleeps: number[] = [];
  let opened = 0;
  const worker = new Worker({
    settings: { ...SETTINGS, ...o.settings },
    openSession:
      o.openSession ??
      (async () => {
        opened++;
        return session;
      }),
    ledger,
    logger: createLogger('debug', (l) => logs.push(l)),
    now: clock.now,
    random: () => 1,
    sleep:
      o.sleep ??
      (async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
      }),
    ...(o.runDueJobs ? { runDueJobs: o.runDueJobs } : {}),
  });
  return { worker, session, ledger, clock, logs, sleeps, opened: () => opened };
}
