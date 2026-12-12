import { CHANNEL_RE, CONVERSATION_ID_RE, type Channel } from '../agents/context.js';
import {
  AUDIO_REPLIES,
  HANDOFF_DEDUPE_MS,
  HANDOFF_TOOL,
  recentLinkInMessages,
  safeHandoffUrl,
} from '../agents/handoff.js';
import { approvalFor } from '../approvals/policy.js';
import { CUSTOMER_PATH_ROLES, type LlmRole } from '../config/roles.js';
import type { Logger } from '../observability/logger.js';
import type { TurnResult } from '../orchestrator.js';
import { backoffDelayMs } from './backoff.js';
import { ledgerKey, pruneLedger, type LedgerEntries, type LedgerEntry, type LedgerStore } from './ledger.js';
import {
  buildCustomerText,
  isVoiceOnly,
  parseConversation,
  parsePending,
  pendingInbound,
  PlatformToolError,
  unwrapToolResult,
  type ConversationMessage,
  type PendingItem,
} from './platform.js';

/**
 * Long-running worker core: polls the platform's messaging work queue, runs one orchestrator turn per
 * pending conversation, delivers the reply and marks the work item handled. Every dependency is
 * injected (session factory, ledger, clock, sleep, randomness) so it is testable without timers or
 * network. The CLI wiring lives in src/cli/worker.ts.
 */

export interface TurnInput {
  conversationId: string;
  channel: Channel;
  leadId: string | null;
  threadId: string | null;
  text: string;
  /** Only present (true) when a web handoff link was already sent in this thread in the last 24 h. */
  handoffLinkRecent?: boolean;
}

/** What the worker needs from a connected orchestrator (see session.ts for the real adapter). */
export interface WorkerSession {
  /** Deterministic tool call through a role's own connection (code, never a model). */
  call(role: LlmRole, tool: string, args: Record<string, unknown>): Promise<unknown>;
  /** Whether the platform listed `tool` for the role (newer tools may be missing on older platforms). */
  hasTool(role: LlmRole, tool: string): boolean;
  runTurn(input: TurnInput): Promise<TurnResult>;
  /**
   * escalate_to_human with a fixed reason code (never customer text), through `role`'s connection when given
   * (the agent that ran the turn), so the audit log attributes it to that agent.
   */
  escalate(
    reason: string,
    o: { leadId: string | null; conversationId: string; role?: LlmRole },
  ): Promise<boolean>;
  approvalStatus(id: string): Promise<string | null>;
  close(): Promise<void>;
}

export interface WorkerSettings {
  /** OT_AGENTS_ENABLED, read at startup (restart to change). */
  agentsEnabled: boolean;
  pollSeconds: number;
  idlePollSeconds: number;
  maxItemsPerCycle: number;
  /** 0 = never run jobs from the worker. */
  jobsCheckMinutes: number;
}

export interface WorkerDeps {
  settings: WorkerSettings;
  openSession: () => Promise<WorkerSession>;
  ledger: LedgerStore;
  logger: Logger;
  now?: () => Date;
  /** Resolves after `ms` or as soon as `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Runs due supervisory jobs with the current session (src/jobs/runner.ts). */
  runDueJobs?: (session: WorkerSession) => Promise<void>;
}

export interface HealthStatus {
  ok: true;
  agentsEnabled: boolean;
  lastPollAt: string | null;
  /** Pending conversations seen in the last successful poll (a count, never their content). */
  pendingKnown: number | null;
}

export interface CycleResult {
  pending: number;
  processed: number;
  failed: number;
  channelEnabled: boolean;
}

/** After this many failed attempts an item is escalated to a human and marked handled. */
export const MAX_ITEM_FAILURES = 3;
/** Items requested per poll (at least maxItemsPerCycle). */
export const LIST_LIMIT = 20;
/** Minimum spacing of the "agents disabled / channel disabled" log lines. */
export const QUIET_LOG_EVERY_MS = 10 * 60_000;
/** Slowest polling while the kill switch is on. */
export const DISABLED_POLL_SECONDS = 60;
export const MAX_NOTE_CHARS = 500;
export const MAX_REPLY_CHARS = 4096;

const DONE_STAGES = new Set(['ran', 'delivering', 'delivered', 'poisoned']);

export const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

export class Worker {
  private readonly now: () => Date;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly log: Logger;
  private readonly abort = new AbortController();
  private session: WorkerSession | null = null;
  private entries: LedgerEntries | null = null;
  private stopping = false;
  private consecutiveFailures = 0;
  private lastPollAt: string | null = null;
  private pendingKnown: number | null = null;
  private lastQuietLogAt: number | null = null;
  private lastJobsAt: number | null = null;

  constructor(private readonly d: WorkerDeps) {
    this.now = d.now ?? (() => new Date());
    this.sleep = d.sleep ?? defaultSleep;
    this.random = d.random ?? Math.random;
    this.log = d.logger;
  }

  health(): HealthStatus {
    return {
      ok: true,
      agentsEnabled: this.d.settings.agentsEnabled,
      lastPollAt: this.lastPollAt,
      pendingKnown: this.pendingKnown,
    };
  }

  get failures(): number {
    return this.consecutiveFailures;
  }

  /** Graceful stop: the current item finishes, then the loop exits and the session is closed. */
  stop(): void {
    this.stopping = true;
    this.abort.abort();
  }

  /** Main loop. Resolves after stop() once the session is closed. */
  async run(): Promise<void> {
    const s = this.d.settings;
    this.log.info('worker started', {
      agentsEnabled: s.agentsEnabled,
      pollSeconds: s.pollSeconds,
      idlePollSeconds: s.idlePollSeconds,
      maxItemsPerCycle: s.maxItemsPerCycle,
      jobsCheckMinutes: s.jobsCheckMinutes,
    });
    while (!this.stopping) {
      const delayMs = await this.step();
      if (this.stopping) break;
      await this.sleep(delayMs, this.abort.signal);
    }
    await this.dropSession();
    this.log.info('worker stopped');
  }

  /** One cycle plus the delay before the next one (backoff on platform errors). */
  async step(): Promise<number> {
    const s = this.d.settings;
    try {
      const r = await this.runOnce();
      this.consecutiveFailures = 0;
      if (!s.agentsEnabled) return Math.max(s.idlePollSeconds, DISABLED_POLL_SECONDS) * 1000;
      return (r.pending === 0 || !r.channelEnabled ? s.idlePollSeconds : s.pollSeconds) * 1000;
    } catch (e) {
      this.consecutiveFailures++;
      const delay = backoffDelayMs(this.consecutiveFailures, this.random);
      this.log.warn('worker cycle failed; backing off', {
        err: e instanceof PlatformToolError ? e.message : (e as Error).name,
        failures: this.consecutiveFailures,
        delayMs: delay,
      });
      // Reconnect next cycle: a lost MCP connection is rebuilt from scratch.
      await this.dropSession();
      return delay;
    }
  }

  /** One poll of the queue. Throws on platform/MCP errors (the caller backs off and reconnects). */
  async runOnce(): Promise<CycleResult> {
    const session = await this.ensureSession();
    const entries = await this.ledger();
    const s = this.d.settings;

    const list = parsePending(
      await session.call('attention', 'list_pending_conversations', {
        limit: Math.max(LIST_LIMIT, s.maxItemsPerCycle),
      }),
    );
    this.lastPollAt = this.now().toISOString();
    this.pendingKnown = list.items.length;
    if (list.invalid > 0) this.log.warn('queue items with malformed ids ignored', { count: list.invalid });

    const result: CycleResult = {
      pending: list.items.length,
      processed: 0,
      failed: 0,
      channelEnabled: list.channelEnabled,
    };
    if (!list.channelEnabled) {
      this.quietLog('messaging channel disabled on the platform; idling', {});
      return result;
    }
    if (!s.agentsEnabled) {
      // Kill switch: no model, no runTurn, nothing marked. Humans work the queue on the platform.
      this.quietLog('agents disabled (OT_AGENTS_ENABLED=false); conversations left for humans', {
        pending: list.items.length,
      });
      return result;
    }

    // One turn per conversation per cycle: a second work item of the same thread waits for the next poll
    // (by then the first turn has answered its messages), so two agents never act on one turn.
    const seenThreads = new Set<string>();
    for (const item of list.items.slice(0, s.maxItemsPerCycle)) {
      if (this.stopping) break;
      if (seenThreads.has(item.thread_id)) {
        this.log.info('work item deferred: thread already processed this cycle', {
          workItemId: item.work_item_id,
        });
        continue;
      }
      seenThreads.add(item.thread_id);
      const ok = await this.processItem(session, item, entries);
      if (ok) result.processed++;
      else result.failed++;
    }
    if (pruneLedger(entries, this.now()) > 0) await this.persist();

    if (!this.stopping) await this.maybeRunJobs(session);
    // Every item failed: most likely the platform, not the items. Back off and reconnect.
    if (result.failed > 0 && result.processed === 0) throw new Error('all queue items failed');
    return result;
  }

  // ------------------------------------------------------------------ per item

  /** Returns false when the attempt failed (counted towards MAX_ITEM_FAILURES). */
  private async processItem(session: WorkerSession, item: PendingItem, entries: LedgerEntries) {
    const key = ledgerKey(item.work_item_id, item.last_inbound_at);
    const conversationId = `wa_${item.thread_id}`;
    let e = entries[key];
    const touch = async (patch: Partial<LedgerEntry>) => {
      e = { ...(e as LedgerEntry), ...patch, updatedAt: this.now().toISOString() };
      entries[key] = e;
      await this.persist();
    };
    if (!e)
      e = {
        stage: 'failed',
        workItemId: item.work_item_id,
        threadId: item.thread_id,
        failures: 0,
        updatedAt: '',
      };

    try {
      if (e.stage === 'handled') return true; // platform not caught up yet: nothing to do
      if (e.stage === 'awaiting_approval') return await this.checkApproval(session, item, e, touch);
      if (e.stage === 'running') {
        // The process died mid-turn: count it, so a turn that crashes the worker cannot loop forever.
        this.log.warn('previous attempt interrupted mid-turn', { workItemId: item.work_item_id });
        await touch({ stage: 'failed', failures: e.failures + 1 });
      }
      if (e.stage === 'failed' && e.failures >= MAX_ITEM_FAILURES) await this.poison(session, item, e, touch);
      if (DONE_STAGES.has(e.stage)) return await this.finish(session, item, e, touch);

      if (!CONVERSATION_ID_RE.test(conversationId)) {
        await touch({ failures: MAX_ITEM_FAILURES });
        await this.poison(session, item, e, touch, 'worker_invalid_ids');
        return await this.finish(session, item, e, touch);
      }

      await touch({ stage: 'running' });
      const conv = parseConversation(
        await session.call('attention', 'read_conversation', { thread_id: item.thread_id }),
      );
      const text = buildCustomerText(conv.messages);
      if (!text) {
        await touch({ stage: 'delivered', status: 'no_new_inbound' });
        return await this.finish(session, item, e, touch);
      }

      const channel = item.channel && CHANNEL_RE.test(item.channel) ? item.channel : 'whatsapp';
      const leadId = item.lead_id ?? conv.lead_id;
      const linkRecent = this.recentHandoff(item.thread_id, conv.messages, entries);

      if (channel === 'whatsapp' && isVoiceOnly(pendingInbound(conv.messages))) {
        // Voice notes only: answered by code with a fixed text (no model, no transcription).
        const v = await this.answerVoiceNotes(session, item, leadId, conv.freeTextAllowed, linkRecent);
        this.log.info('voice notes answered by code', { workItemId: item.work_item_id, status: v.status });
        await touch({
          stage: 'ran',
          status: v.status,
          agent: 'attention',
          freeText: conv.freeTextAllowed,
          failures: e.failures,
          reply: v.reply,
          ...(v.linked ? { handoffAt: this.now().toISOString() } : {}),
        });
        return await this.finish(session, item, e, touch);
      }

      const r = await session.runTurn({
        conversationId,
        channel,
        leadId,
        threadId: item.thread_id,
        text,
        ...(linkRecent ? { handoffLinkRecent: true } : {}),
      });
      this.log.info('turn finished', {
        workItemId: item.work_item_id,
        conversationId,
        status: r.status,
        agent: r.agent,
      });

      if (r.status === 'pending_approval' || r.status === 'awaiting_approval') {
        // A human must decide first: deliver the code-written holding reply once, keep the item open.
        await touch({
          stage: 'awaiting_approval',
          status: r.status,
          ...(r.approvalId ? { approvalId: r.approvalId } : {}),
        });
        await this.deliver(session, item, conversationId, leadId, conv.freeTextAllowed, r);
        return true;
      }
      await touch({
        stage: 'ran',
        status: r.status,
        agent: r.agent,
        freeText: conv.freeTextAllowed,
        failures: e.failures,
        ...(r.messageSent ? {} : { reply: r.reply }),
        ...(r.handoffLinkSent ? { handoffAt: this.now().toISOString() } : {}),
      });
      return await this.finish(session, item, e, touch);
    } catch (err) {
      const failures = e.failures + 1;
      const stage = e.stage === 'running' ? 'failed' : e.stage;
      await touch({ stage, failures });
      this.log.warn('queue item attempt failed', {
        workItemId: item.work_item_id,
        failures,
        err: err instanceof PlatformToolError ? err.message : (err as Error).name,
      });
      if (stage === 'failed' && failures >= MAX_ITEM_FAILURES) {
        // One poison conversation must not block the queue: hand it to a human now.
        try {
          await this.poison(session, item, e, touch);
          await this.finish(session, item, e, touch);
        } catch {
          /* retried next cycle from the ledger (stage poisoned) */
        }
      }
      return false;
    }
  }

  /** Remaining steps after the turn ran (or the item was poisoned): deliver, then mark handled. */
  private async finish(
    session: WorkerSession,
    item: PendingItem,
    e: LedgerEntry,
    touch: (p: Partial<LedgerEntry>) => Promise<void>,
  ): Promise<boolean> {
    const conversationId = `wa_${item.thread_id}`;
    let entry = e;
    const update = async (p: Partial<LedgerEntry>) => {
      entry = { ...entry, ...p };
      await touch(p);
    };
    if (entry.stage === 'ran') {
      await update({ stage: 'delivering' });
      let sent = true;
      if (entry.reply !== undefined) {
        sent = await this.deliver(session, item, conversationId, item.lead_id, entry.freeText === true, {
          status: (entry.status ?? 'completed') as TurnResult['status'],
          reply: entry.reply,
          agent: entry.agent ?? null,
        });
      }
      // A link the customer never received does not count towards the 24 h rule.
      await update({ stage: 'delivered', reply: undefined, ...(sent ? {} : { handoffAt: undefined }) });
    } else if (entry.stage === 'delivering') {
      // Crashed while sending: the message may or may not have left. At most once: never resend.
      this.log.warn('reply delivery outcome unknown after restart; not resending', {
        workItemId: item.work_item_id,
      });
      await session.escalate('reply_delivery_unknown', { leadId: item.lead_id, conversationId });
      await update({ stage: 'delivered', reply: undefined });
    }
    const note = `orchestrator:${entry.stage === 'poisoned' ? 'failed_escalated' : (entry.status ?? 'handled')}`;
    await this.mark(session, item, note);
    await update({ stage: 'handled' });
    return true;
  }

  private async poison(
    session: WorkerSession,
    item: PendingItem,
    e: LedgerEntry,
    touch: (p: Partial<LedgerEntry>) => Promise<void>,
    reason = 'worker_item_failed_repeatedly',
  ): Promise<void> {
    this.log.error('queue item failed too often; escalating to a human', {
      workItemId: item.work_item_id,
      failures: e.failures,
    });
    if (!e.escalated) {
      await session.escalate(reason, { leadId: item.lead_id, conversationId: `wa_${item.thread_id}` });
    }
    await touch({ stage: 'poisoned', escalated: true, reply: undefined });
    Object.assign(e, { stage: 'poisoned', escalated: true });
  }

  private async checkApproval(
    session: WorkerSession,
    item: PendingItem,
    e: LedgerEntry,
    touch: (p: Partial<LedgerEntry>) => Promise<void>,
  ): Promise<boolean> {
    const status = e.approvalId ? await session.approvalStatus(e.approvalId) : null;
    if (status === 'pending') return true; // still waiting: no re-run, no log, no re-escalation
    await this.mark(session, item, `orchestrator:approval_${status ?? 'unknown'}`);
    await touch({ stage: 'handled' });
    return true;
  }

  /**
   * Delivers a turn's reply to the customer with send_message (kind=reply in the inbound thread),
   * unless an agent already sent one during the turn. The same approval policy as agent calls applies;
   * when it would need a human, or the channel window is closed, the reply is not sent and a human is
   * alerted instead. Delivery errors never throw: the item is still marked handled after escalating.
   * Returns false when the reply did not reach the customer.
   */
  private async deliver(
    session: WorkerSession,
    item: PendingItem,
    conversationId: string,
    leadId: string | null,
    freeTextAllowed: boolean,
    r: Pick<TurnResult, 'status' | 'reply' | 'agent' | 'messageSent'>,
  ): Promise<boolean> {
    if (r.messageSent) return true;
    const body = r.reply.trim().slice(0, MAX_REPLY_CHARS);
    if (!body) return false;
    const role: LlmRole = (CUSTOMER_PATH_ROLES as readonly string[]).includes(r.agent ?? '')
      ? (r.agent as LlmRole)
      : 'attention';
    const esc = (reason: string) => session.escalate(reason, { leadId, conversationId, role });
    if (!leadId) {
      await esc('reply_not_sent:no_lead');
      return false;
    }
    if (!freeTextAllowed) {
      await esc('reply_not_sent:window_closed');
      return false;
    }
    const args = { lead_id: leadId, thread_id: item.thread_id, kind: 'reply', body };
    const policy = approvalFor(role, 'send_message', args);
    if (policy.required) {
      await esc(`reply_not_sent:needs_review:${policy.reasons.join(',')}`);
      return false;
    }
    try {
      unwrapToolResult('send_message', await session.call(role, 'send_message', args));
      this.log.info('reply delivered', { workItemId: item.work_item_id, via: role });
      return true;
    } catch (e) {
      this.log.warn('reply delivery failed', {
        workItemId: item.work_item_id,
        err: e instanceof PlatformToolError ? e.message : (e as Error).name,
      });
      await esc(e instanceof PlatformToolError ? 'reply_rejected_by_platform' : 'reply_delivery_unknown');
      return false;
    }
  }

  // ------------------------------------------------------------------ web handoff

  /**
   * One handoff link per thread every 24 h, decided by code: an outbound message with a link in the
   * conversation, or a ledger entry of this thread that delivered one (covers platforms that do not echo
   * outbound text).
   */
  private recentHandoff(threadId: string, messages: readonly ConversationMessage[], entries: LedgerEntries) {
    const now = this.now();
    if (recentLinkInMessages(messages, now)) return true;
    const cutoff = now.getTime() - HANDOFF_DEDUPE_MS;
    return Object.values(entries).some(
      (x) => x.threadId === threadId && !!x.handoffAt && new Date(x.handoffAt).getTime() >= cutoff,
    );
  }

  /**
   * Fixed reply to a batch of voice notes (we do not listen to or transcribe audio): the web link (voice
   * assistant) the first time in 24 h, a plain text otherwise. Without the tool (older platform), or if
   * the platform refuses (rate_limited…), the customer still gets an answer, without a link.
   */
  private async answerVoiceNotes(
    session: WorkerSession,
    item: PendingItem,
    leadId: string | null,
    freeTextAllowed: boolean,
    linkRecent: boolean,
  ): Promise<{ status: string; reply: string; linked: boolean }> {
    if (linkRecent)
      return { status: 'voice_note_link_already_sent', reply: AUDIO_REPLIES.linkAlreadySent, linked: false };
    // Only issue a link that can be delivered (otherwise deliver() alerts a human instead).
    if (leadId && freeTextAllowed && session.hasTool('attention', HANDOFF_TOOL)) {
      try {
        const d = unwrapToolResult(
          HANDOFF_TOOL,
          await session.call('attention', HANDOFF_TOOL, { thread_id: item.thread_id, reason: 'voice_note' }),
        );
        const url = safeHandoffUrl(d.url);
        if (url) return { status: 'voice_note_link', reply: AUDIO_REPLIES.withLink(url), linked: true };
        this.log.warn('handoff link ignored: unexpected url shape', { workItemId: item.work_item_id });
      } catch (err) {
        if (!(err instanceof PlatformToolError)) throw err;
        this.log.warn('handoff link not issued', { workItemId: item.work_item_id, err: err.message });
      }
    }
    return { status: 'voice_note_no_link', reply: AUDIO_REPLIES.noLink, linked: false };
  }

  private async mark(session: WorkerSession, item: PendingItem, note: string): Promise<void> {
    try {
      unwrapToolResult(
        'mark_conversation_handled',
        await session.call('attention', 'mark_conversation_handled', {
          work_item_id: item.work_item_id,
          note: note.slice(0, MAX_NOTE_CHARS),
        }),
      );
    } catch (e) {
      // Already handled elsewhere (e.g. by a human on the platform): nothing left to do.
      if (e instanceof PlatformToolError && /not_found|already|conflict/.test(e.code)) return;
      throw e;
    }
  }

  // ------------------------------------------------------------------ jobs, session, ledger

  private async maybeRunJobs(session: WorkerSession): Promise<void> {
    const minutes = this.d.settings.jobsCheckMinutes;
    if (!this.d.runDueJobs || minutes <= 0 || !this.d.settings.agentsEnabled) return;
    const t = this.now().getTime();
    if (this.lastJobsAt !== null && t - this.lastJobsAt < minutes * 60_000) return;
    this.lastJobsAt = t;
    try {
      await this.d.runDueJobs(session);
    } catch (e) {
      this.log.error('scheduled jobs failed', { err: (e as Error).name });
    }
  }

  private quietLog(msg: string, fields: Record<string, unknown>) {
    const t = this.now().getTime();
    if (this.lastQuietLogAt !== null && t - this.lastQuietLogAt < QUIET_LOG_EVERY_MS) return;
    this.lastQuietLogAt = t;
    this.log.info(msg, fields);
  }

  private async ensureSession(): Promise<WorkerSession> {
    this.session ??= await this.d.openSession();
    return this.session;
  }

  private async dropSession(): Promise<void> {
    const s = this.session;
    this.session = null;
    if (s) await s.close().catch(() => undefined);
  }

  private async ledger(): Promise<LedgerEntries> {
    this.entries ??= await this.d.ledger.load();
    return this.entries;
  }

  private async persist(): Promise<void> {
    if (this.entries) await this.d.ledger.save(this.entries);
  }
}
