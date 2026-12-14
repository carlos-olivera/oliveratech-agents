import { randomUUID } from 'node:crypto';
import {
  InputGuardrailTripwireTriggered,
  MaxTurnsExceededError,
  OutputGuardrailTripwireTriggered,
  Runner,
  RunState,
  ToolInputGuardrailTripwireTriggered,
  type AgentInputItem,
  type Model,
  type RunToolApprovalItem,
} from '@openai/agents';
import { approvalFor } from './approvals/policy.js';
import type { ApprovalStore, PendingApproval } from './approvals/store.js';
import {
  currentQuote,
  knownOrders,
  latestQuotedOrder,
  leadIdFromHistory,
  newConversationContext,
  newJobContext,
  orderIdsFromHistory,
  quoteFromHistory,
  toolOutputText,
  type Channel,
  type OrchestratorContext,
} from './agents/context.js';
import { buildCustomerGraph, buildSupervisoryAgent, type OtAgent } from './agents/graph.js';
import { HANDOFF_TOOL, handoffLinkInEvidence, safeHandoffUrl } from './agents/handoff.js';
import {
  billingDocRedactedBefore,
  billingDocRequested,
  contactCodePending,
  decideWaRoute,
  joinTypedCodes,
  linkDeliveredInHistory,
  linkFailedInHistory,
  REDACTION_MARKER_RE,
  typedContactCodes,
} from './agents/routing.js';
import { BudgetedModel, findBudgetError, withRunBudget, type UsageStore } from './budget/budget.js';
import type { Config } from './config/env.js';
import { CUSTOMER_PATH_ROLES, isLlmRole, LLM_ROLES, type LlmRole } from './config/roles.js';
import { GUARDRAIL, RUN_INPUT_GUARDRAILS, RUN_OUTPUT_GUARDRAILS } from './guardrails/index.js';
import type { RoleConnection } from './mcp/connection.js';
import type { Logger } from './observability/logger.js';
import { minimizeForModel, redactText } from './observability/redact.js';
import { PlatformToolError, unwrapToolResult } from './worker/platform.js';
import { trimHistory, type ConversationStore } from './stores/conversations.js';

/** Customer-facing texts produced by CODE (not by a model) when a run cannot finish normally. */
export const REPLIES = {
  pendingApproval:
    'Gracias. Una persona del equipo está revisando tu solicitud y te responderemos por este mismo medio.',
  awaitingApproval: 'Seguimos revisando tu solicitud con el equipo; te escribiremos por este mismo medio.',
  guardrail:
    'Prefiero confirmarlo con una persona del equipo antes de responderte. Ya dejé tu consulta registrada para revisión.',
  secretInInput:
    'Por seguridad, no compartas contraseñas, claves ni tokens por este medio. Si enviaste alguno, cámbialo. ¿En qué más te ayudo?',
  handoffToHuman: 'Una persona del equipo continuará la conversación contigo por este mismo medio.',
  /** WhatsApp: the agent announced a web link twice without the real URL; nobody is escalated for this. */
  handoffLinkUnavailable:
    'Disculpa, en este momento no pude generar el enlace a la web. Sigo atendiéndote por aquí por WhatsApp: ¿seguimos?',
  /** WhatsApp: purchase intent, the agent did not send the link twice; CODE created it (real URL only). */
  handoffLinkOffer: (url: string) =>
    `Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${url} (el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.`,
  /** WhatsApp: the customer accepted the web link (routing.ts link_accepted). Written by code, no model. */
  linkAccepted:
    '¡Perfecto! Te espero en la web para terminar tu compra. Si necesitas algo más, escríbeme por aquí.',
  /** WhatsApp: a reply with amounts was blocked twice; CODE sent the quote_summary template instead. */
  quoteSummarySent:
    'Te envié el resumen de tu cotización con el detalle. ¿Aceptas las condiciones para seguir con los datos del administrador?',
  /** WhatsApp: a reply with amounts was blocked twice and there is no quote to send yet. */
  amountsOnlyInQuote:
    'Por aquí te envío los montos en el resumen de la cotización. Para prepararla, ¿me confirmas tu dominio y cuántos usuarios necesitas?' /** Same, when attention answered (it never qualifies the sale): the web link or sales carry the amounts. */,
  amountsOnlyInQuoteAttention:
    'Los montos exactos te llegan en el resumen de la cotización: en el enlace a la web o, si prefieres seguir por aquí, te la preparo por este chat.',
};

/** Re-prompt (written by code) after a reply announced a web link without the URL create_handoff_link returned. */
export const HANDOFF_LINK_CORRECTION =
  'NOTA DEL SISTEMA: tu respuesta anterior NO se envió porque anunciaba un enlace a la web sin la url real. ' +
  'Si ya llamaste create_handoff_link y devolvió una url, pégala EXACTAMENTE. Si no, llama create_handoff_link ' +
  'ahora (thread_id del contexto) y pega la url que devuelva. Nunca escribas un marcador ni prometas que el ' +
  'sistema enviará el enlace. Si la herramienta falla o no está disponible, di en una línea que no pudiste ' +
  'generar el enlace y ofrece seguir por WhatsApp. Responde ahora al cliente.';

/** Re-prompt after a WhatsApp reply with purchase intent that did not carry the web link (waRoute offer_link*). */
export const HANDOFF_LINK_FIRST_CORRECTION =
  'NOTA DEL SISTEMA: tu respuesta anterior NO se envió. En WhatsApp, con intención de compra (o si el cliente ' +
  'prefiere seguir por aquí y aún no recibió el enlace), el enlace a la web va PRIMERO: llama ' +
  'create_handoff_link (thread_id del contexto) y responde en una o dos líneas con la url EXACTA que devuelva, ' +
  'diciendo que si prefiere seguimos por aquí. Como mucho una pregunta corta; no preguntes usuarios, plan, plazo ' +
  'ni precios. Si la herramienta falla, di que no pudiste generar el enlace y ofrece seguir por WhatsApp.';

/** Re-prompt after a reply that said a person would continue without a real escalation. */
export const HUMAN_CLAIM_CORRECTION =
  'NOTA DEL SISTEMA: tu respuesta anterior NO se envió porque decía que una persona del equipo continuará o ' +
  'que algo quedó en revisión, y no llamaste escalate_to_human. No es así: sigue tú el proceso con el ' +
  'siguiente paso (pide en un solo mensaje los datos que falten). Llama escalate_to_human solo si hay un motivo ' +
  'real de las reglas (descuentos, reembolsos, temas legales, el cliente pide una persona). Responde ahora.';

/** Re-prompt after a WhatsApp reply with amounts in free text (the platform would hold it for a human). */
export const AMOUNTS_CORRECTION =
  'NOTA DEL SISTEMA: tu respuesta anterior NO se envió porque tenía montos en texto libre: en WhatsApp la ' +
  'plataforma retiene esos mensajes y el cliente no los recibe. Si ya tienes la cotización (create_quote), ' +
  'envíala con send_message kind=transactional, template_id=quote_summary y su order_id (si no la enviaste ' +
  'ya) y responde SIN montos: di que le enviaste el resumen y sigue con el siguiente paso (condiciones y ' +
  'aceptación). Si aún no hay cotización, no des precios: pide en un solo mensaje lo que falte para cotizar. ' +
  'No escales a una persona por esto. Responde ahora.';

/** Guardrails answered with one re-prompt (tool results kept, blocked reply removed) instead of a human. */
const RETRY_CORRECTIONS: Readonly<Record<string, string>> = {
  [GUARDRAIL.handoffLinkRequiresTool]: HANDOFF_LINK_CORRECTION,
  [GUARDRAIL.handoffLinkFirst]: HANDOFF_LINK_FIRST_CORRECTION,
  [GUARDRAIL.humanHandoverRequiresEscalation]: HUMAN_CLAIM_CORRECTION,
  [GUARDRAIL.whatsappNoFreeTextAmounts]: AMOUNTS_CORRECTION,
};
const CORRECTION_TEXTS = new Set(Object.values(RETRY_CORRECTIONS));

/** History of a blocked run without its blocked final reply(ies), so a retry does not see or keep it. */
function withoutTrailingReply(history: AgentInputItem[]): AgentInputItem[] {
  let end = history.length;
  while (end > 0) {
    const item = history[end - 1] as { type?: string; role?: string };
    if (item.role !== 'assistant' || (item.type !== undefined && item.type !== 'message')) break;
    end--;
  }
  return history.slice(0, end);
}

/** Orders and current quote of a conversation, stored next to its (trimmed) history. */
function orderMemory(ctx: OrchestratorContext) {
  return {
    orderIds: [...knownOrders({ evidence: ctx.evidence, knownOrderIds: ctx.knownOrderIds ?? [] })],
    currentQuote: currentQuote(ctx),
  };
}

export type TurnStatus =
  'completed' | 'pending_approval' | 'awaiting_approval' | 'blocked' | 'budget_cut' | 'disabled' | 'error';

export interface TurnResult {
  status: TurnStatus;
  reply: string;
  agent: string | null;
  approvalId?: string;
  /** Guardrail or budget detail for operators (no customer data). */
  detail?: string;
  /** True when an agent already called send_message during this turn (channel bridges must not resend). */
  messageSent?: boolean;
  /** True when an agent obtained a web handoff link during this turn (create_handoff_link). */
  handoffLinkSent?: boolean;
}

/** Deterministic tool access for code-only jobs (no model involved). */
export interface CodeJobTools {
  /** The role's connection lists this tool (older platforms may not). */
  has(tool: string): boolean;
  /** Calls a tool and returns the unwrapped data; throws PlatformToolError on `{ ok: false }`. */
  call(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface OrchestratorDeps {
  config: Pick<Config, 'agentsEnabled' | 'maxTurns' | 'tracingEnabled'>;
  connections: Partial<Record<LlmRole, RoleConnection>>;
  models: Record<LlmRole, Model>;
  conversations: ConversationStore;
  approvals: ApprovalStore;
  logger: Logger;
  now?: () => Date;
}

/** Builds one budgeted model per role around a model resolver (OpenAI provider or a test double). */
export function buildBudgetedModels(
  config: Pick<Config, 'models' | 'budgets'>,
  usage: UsageStore,
  resolve: (role: LlmRole, modelName: string) => Promise<Model> | Model,
  logger: Logger,
  now?: () => Date,
): Record<LlmRole, Model> {
  const out = {} as Record<LlmRole, Model>;
  for (const role of LLM_ROLES) {
    const modelName = config.models[role];
    out[role] = new BudgetedModel({
      role,
      modelName,
      budget: config.budgets[role],
      usage,
      resolve: () => resolve(role, modelName),
      onSpend: (e) => logger.debug('model spend', e),
      ...(now ? { now } : {}),
    });
  }
  return out;
}

/** The parts of an SDK RunResult the orchestrator uses. */
interface RunOutcome {
  interruptions: RunToolApprovalItem[];
  state: { toString(): string };
  lastAgent?: { name: string } | undefined;
  finalOutput?: unknown;
  history: AgentInputItem[];
}

const ESCALATION_ORDER: readonly LlmRole[] = ['attention', 'sales', 'support', 'ceo', 'finance_supervisor'];

export class Orchestrator {
  private readonly now: () => Date;
  constructor(private readonly d: OrchestratorDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /** Runner per run (public for tests: tracing must never include sensitive data). */
  runnerFor(ctx: OrchestratorContext): Runner {
    return new Runner({
      inputGuardrails: RUN_INPUT_GUARDRAILS,
      outputGuardrails: RUN_OUTPUT_GUARDRAILS,
      tracingDisabled: !this.d.config.tracingEnabled,
      // Tool input guardrails first: a call they refuse with an instruction (e.g. free-text amounts on
      // WhatsApp) goes back to the model instead of pausing the run for a human.
      toolExecution: { preApprovalInputGuardrails: true },
      // Never export prompts, tool arguments or outputs to traces.
      traceIncludeSensitiveData: false,
      workflowName: `oliveratech-agents:${ctx.kind}`,
      groupId: ctx.conversationId,
      traceMetadata: { kind: ctx.kind, ...(ctx.job ? { job: ctx.job } : {}) },
    });
  }

  private graphDeps() {
    return { connections: this.d.connections, models: this.d.models, now: this.now };
  }

  private customerGraph() {
    return buildCustomerGraph(this.graphDeps());
  }

  private startAgentFor(kind: PendingApproval['kind'], name: string): OtAgent {
    if (kind === 'conversation') {
      const g = this.customerGraph();
      const a = g.agents[name as keyof typeof g.agents];
      if (!a) throw new Error(`Unknown customer agent ${name}`);
      return a;
    }
    if (!isLlmRole(name)) throw new Error(`Unknown supervisory agent ${name}`);
    return buildSupervisoryAgent(name, this.graphDeps());
  }

  /**
   * Deterministic escalation by CODE (budget cut, guardrail block, kill switch, pending approval):
   * calls escalate_to_human with a fixed reason code, never with customer text.
   */
  async escalate(reason: string, prefer: string | null, ctx: OrchestratorContext | null): Promise<boolean> {
    const order = [...(prefer && isLlmRole(prefer) ? [prefer] : []), ...ESCALATION_ORDER];
    const conn = order
      .map((r) => this.d.connections[r])
      .find((c): c is RoleConnection => !!c && c.toolNames.includes('escalate_to_human'));
    if (!conn) {
      this.d.logger.error('escalation impossible: no connection with escalate_to_human', { reason });
      return false;
    }
    try {
      const out = await conn.call('escalate_to_human', {
        reason: reason.slice(0, 480),
        ...(ctx?.leadId ? { lead_id: ctx.leadId } : {}),
      });
      // The platform reports failures as `{ ok: false, error }` inside the tool result.
      if (/"ok"\s*:\s*false/.test(toolOutputText(out))) throw new Error('platform rejected the escalation');
      this.d.logger.warn('escalated to human', {
        reason,
        via: conn.role,
        conversationId: ctx?.conversationId,
      });
      return true;
    } catch (e) {
      this.d.logger.error('escalation failed', { reason, err: e });
      return false;
    }
  }

  /** WhatsApp web link created by CODE (attention's connection, reason=purchase); null if it failed. */
  private async codeHandoffLink(ctx: OrchestratorContext): Promise<string | null> {
    if (!ctx.threadId || !this.hasTool('attention', HANDOFF_TOOL)) return null;
    try {
      const data = unwrapToolResult(
        HANDOFF_TOOL,
        await this.callTool('attention', HANDOFF_TOOL, { thread_id: ctx.threadId, reason: 'purchase' }),
      );
      return safeHandoffUrl(data.url);
    } catch (e) {
      this.d.logger.warn('code handoff link failed', {
        conversationId: ctx.conversationId,
        err: e instanceof PlatformToolError ? e.message : (e as Error).name,
      });
      return null;
    }
  }

  /**
   * WhatsApp quote sent by CODE with the quote_summary template (the platform renders the amounts), through
   * the customer-path role that ran the turn. True only when the platform reports it delivered.
   */
  private async codeQuoteSummary(ctx: OrchestratorContext, agent: string | null): Promise<boolean> {
    const orderId = latestQuotedOrder(ctx);
    if (!orderId || !ctx.leadId || !ctx.threadId) return false;
    const role: LlmRole = (CUSTOMER_PATH_ROLES as readonly string[]).includes(agent ?? '')
      ? (agent as LlmRole)
      : 'sales';
    if (!this.hasTool(role, 'send_message')) return false;
    try {
      const data = unwrapToolResult(
        'send_message',
        await this.callTool(role, 'send_message', {
          lead_id: ctx.leadId,
          thread_id: ctx.threadId,
          kind: 'transactional',
          template_id: 'quote_summary',
          order_id: orderId,
        }),
      );
      return data.delivered !== false;
    } catch (e) {
      this.d.logger.warn('code quote summary failed', {
        conversationId: ctx.conversationId,
        err: e instanceof PlatformToolError ? e.message : (e as Error).name,
      });
      return false;
    }
  }

  /** Deterministic tool call by CODE through a role's own connection (never chosen by a model). */
  async callTool(role: LlmRole, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const conn = this.d.connections[role];
    if (!conn) throw new Error(`No platform connection for role ${role}`);
    return conn.call(tool, args);
  }

  /** Whether the platform listed `tool` for this role (tools of newer platform versions may be absent). */
  hasTool(role: LlmRole, tool: string): boolean {
    return !!this.d.connections[role]?.toolNames.includes(tool);
  }

  /** Status of a pending approval (null if unknown), e.g. to know when a paused conversation was decided. */
  async approvalStatus(id: string): Promise<PendingApproval['status'] | null> {
    return (await this.d.approvals.get(id))?.status ?? null;
  }

  // ------------------------------------------------------------------ customer path

  async runTurn(input: {
    conversationId: string;
    channel: Channel;
    leadId?: string | null;
    threadId?: string | null;
    /** Set by the worker: a web handoff link was already sent in this conversation in the last 24 h. */
    handoffLinkRecent?: boolean;
    text: string;
  }): Promise<TurnResult> {
    const ctx = newConversationContext(input);
    const log = this.d.logger;
    log.info('turn received', {
      conversationId: ctx.conversationId,
      channel: ctx.channel,
      chars: input.text.length,
    });

    if (!this.d.config.agentsEnabled) {
      await this.escalate('kill_switch_active: conversation needs a human', null, ctx);
      return { status: 'disabled', reply: REPLIES.handoffToHuman, agent: null };
    }
    const pending = (await this.d.approvals.list('pending')).find(
      (p) => p.conversationId === ctx.conversationId,
    );
    if (pending) {
      return {
        status: 'awaiting_approval',
        reply: REPLIES.awaitingApproval,
        agent: null,
        approvalId: pending.id,
      };
    }

    const graph = this.customerGraph();
    const record = await this.d.conversations.get(ctx.conversationId);
    const past = record?.history ?? [];
    ctx.knownOrderIds = [...new Set([...(record?.orderIds ?? []), ...orderIdsFromHistory(past)])];
    ctx.currentQuote = quoteFromHistory(past) ?? record?.currentQuote ?? null;
    // The channel normally gives the lead; otherwise the one this conversation already created is reused.
    ctx.leadId ??= leadIdFromHistory(past);
    let startName = record?.lastAgent && record.lastAgent in graph.agents ? record.lastAgent : 'attention';
    if (ctx.channel === 'whatsapp') {
      // Deterministic routing (agents/routing.ts): link first on purchase intent, sales after a decline.
      const linkDelivered = ctx.handoffLinkRecent === true || linkDeliveredInHistory(past);
      const linkFailed = linkFailedInHistory(past);
      ctx.waRoute = decideWaRoute({
        startAgent: startName,
        linkAvailable: this.hasTool('attention', HANDOFF_TOOL) && !!ctx.threadId,
        linkDelivered,
        linkFailed,
        text: input.text,
      });
      if (ctx.waRoute === 'sales_after_decline') startName = 'sales';
      // One agent per turn: once the link was delivered, only a decline (decided above) moves the sale to
      // sales; attention cannot hand the turn over on its own.
      ctx.salesHandoffBlocked = startName === 'attention' && linkDelivered && !linkFailed;
      if (ctx.waRoute) log.info('whatsapp route', { conversationId: ctx.conversationId, route: ctx.waRoute });
      if (ctx.waRoute === 'link_accepted') {
        // The customer goes to the web: a fixed closing line by CODE (no model, never sales).
        await this.d.conversations.save({
          id: ctx.conversationId,
          history: trimHistory([
            ...past,
            { role: 'user', content: minimizeForModel(input.text) },
            {
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: REPLIES.linkAccepted }],
            },
          ]),
          lastAgent: startName,
          updatedAt: this.now().toISOString(),
          ...orderMemory(ctx),
        });
        return {
          status: 'completed',
          reply: REPLIES.linkAccepted,
          agent: 'attention',
          detail: 'link_accepted',
        };
      }
    }
    const start = graph.agents[startName as keyof typeof graph.agents];
    // Sales asked for the invoice document: the NIT/CI in this answer is needed, so it is not minimized away.
    const billingAnswer = startName === 'sales' && billingDocRequested(past);
    // A contact code is pending: the 6 digits the customer typed are the code (kept whole for the model, and the
    // only code verify_contact_code may submit; see guardrails codeTypedByCustomer).
    const codePending = contactCodePending(past);
    if (codePending) ctx.typedCodes = typedContactCodes(input.text);
    const content = minimizeForModel(codePending ? joinTypedCodes(input.text) : input.text, {
      keepDocumentNumbers: billingAnswer,
    });
    if (billingAnswer && REDACTION_MARKER_RE.test(content)) {
      // The channel itself delivered it redacted: explain once, then never ask again (sales prompt).
      ctx.billingDoc = billingDocRedactedBefore(past) ? 'redacted_again' : 'redacted';
    }
    const userItem: AgentInputItem = { role: 'user', content };
    const history = [...past, userItem];

    const outcome = await this.execute(start, history, ctx, 'conversation');
    if (outcome.save) {
      await this.d.conversations.save({
        id: ctx.conversationId,
        history: trimHistory(outcome.save.history),
        lastAgent: outcome.save.lastAgent,
        updatedAt: this.now().toISOString(),
        ...orderMemory(ctx),
      });
    } else if (outcome.result.status !== 'pending_approval' && outcome.result.status !== 'blocked') {
      // Run aborted (budget, error): keep the customer message and the code-written reply.
      await this.d.conversations.save({
        id: ctx.conversationId,
        history: trimHistory([
          ...history,
          {
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: outcome.result.reply }],
          },
        ]),
        lastAgent: record?.lastAgent ?? null,
        updatedAt: this.now().toISOString(),
        ...orderMemory(ctx),
      });
    }
    return outcome.result;
  }

  /** Runs (or resumes) and maps every outcome — including errors — to a TurnResult. */
  private async execute(
    start: OtAgent,
    input: AgentInputItem[] | RunState<OrchestratorContext, OtAgent>,
    ctx: OrchestratorContext,
    kind: PendingApproval['kind'],
    /** 1 when this run is the single re-prompt after a handoff-link guardrail trip. */
    attempt = 0,
  ): Promise<{ result: TurnResult; save: { history: AgentInputItem[]; lastAgent: string | null } | null }> {
    const log = this.d.logger;
    const runId = randomUUID();
    const effectiveCtx = input instanceof RunState ? (input._context.context as OrchestratorContext) : ctx;
    try {
      const result = await withRunBudget(runId, () =>
        this.runnerFor(effectiveCtx).run(start, input, {
          context: input instanceof RunState ? undefined : ctx,
          maxTurns: this.d.config.maxTurns,
        }),
      );
      return await this.handleResult(result, start, effectiveCtx, kind);
    } catch (e) {
      const lastAgent =
        (e as { state?: RunState<OrchestratorContext, OtAgent> }).state?.currentAgent?.name ?? start.name;
      const budget = findBudgetError(e);
      if (budget) {
        log.warn('budget cut', { role: budget.role, scope: budget.scope, limit: budget.limit, runId });
        await this.escalate(
          `budget_cut:${budget.role}:${budget.scope}_${budget.limit}`,
          budget.role,
          effectiveCtx,
        );
        return {
          result: {
            status: 'budget_cut',
            reply: REPLIES.handoffToHuman,
            agent: budget.role,
            detail: budget.message,
          },
          save: null,
        };
      }
      if (e instanceof InputGuardrailTripwireTriggered) {
        log.warn('input guardrail tripped', { guardrail: e.result.guardrail.name, runId });
        return {
          result: {
            status: 'blocked',
            reply: REPLIES.secretInInput,
            agent: null,
            detail: e.result.guardrail.name,
          },
          save: null,
        };
      }
      if (e instanceof OutputGuardrailTripwireTriggered) {
        const name = e.result.guardrail.name;
        log.warn('output guardrail tripped', { guardrail: name, info: e.result.output.outputInfo, runId });
        const correction = RETRY_CORRECTIONS[name];
        const state = (e as { state?: RunState<OrchestratorContext, OtAgent> }).state;
        if (correction && attempt === 0 && state) {
          // Not a money/status risk: re-prompt once with the run so far (tool results kept, no repeated
          // side effects, blocked reply removed).
          const retryInput: AgentInputItem[] = [
            ...withoutTrailingReply(state.history),
            { role: 'system', content: correction },
          ];
          const retried = await this.execute(state.currentAgent ?? start, retryInput, effectiveCtx, kind, 1);
          if (retried.save) {
            retried.save.history = retried.save.history.filter(
              (i) => !('role' in i && i.role === 'system' && CORRECTION_TEXTS.has(i.content as string)),
            );
          }
          return retried;
        }
        if (name === GUARDRAIL.whatsappNoFreeTextAmounts) {
          // Amounts again after the re-prompt: CODE sends the quote template (if there is a quote) and a fixed
          // text. The run's tool results are kept (the quote stays known); never a human for this.
          const sent = await this.codeQuoteSummary(effectiveCtx, lastAgent);
          const reply = sent
            ? REPLIES.quoteSummarySent
            : lastAgent === 'attention'
              ? REPLIES.amountsOnlyInQuoteAttention
              : REPLIES.amountsOnlyInQuote;
          return {
            result: { status: 'completed', reply, agent: lastAgent, detail: name },
            save: state
              ? {
                  history: [
                    ...withoutTrailingReply(state.history).filter(
                      (i) =>
                        !('role' in i && i.role === 'system' && CORRECTION_TEXTS.has(i.content as string)),
                    ),
                    {
                      role: 'assistant',
                      status: 'completed',
                      content: [{ type: 'output_text', text: reply }],
                    },
                  ],
                  lastAgent,
                }
              : null,
          };
        }
        if (name === GUARDRAIL.handoffLinkFirst) {
          // Still no link after the re-prompt: CODE creates it and sends the fixed copy (never a human).
          const url = await this.codeHandoffLink(effectiveCtx);
          return {
            result: {
              status: 'completed',
              reply: url ? REPLIES.handoffLinkOffer(url) : REPLIES.handoffLinkUnavailable,
              agent: 'attention',
              detail: name,
              ...(url ? { handoffLinkSent: true } : {}),
            },
            save: null,
          };
        }
        if (name === GUARDRAIL.handoffLinkRequiresTool) {
          // Fixed "seguimos por WhatsApp" reply. Never a human escalation.
          return {
            result: {
              status: 'completed',
              reply: REPLIES.handoffLinkUnavailable,
              agent: lastAgent,
              detail: name,
            },
            save: null,
          };
        }
        await this.escalate(`guardrail_blocked_reply:${name}`, lastAgent, effectiveCtx);
        return {
          result: { status: 'blocked', reply: REPLIES.guardrail, agent: lastAgent, detail: name },
          save: null,
        };
      }
      if (e instanceof ToolInputGuardrailTripwireTriggered) {
        log.error('tool call outside the role allow-list stopped', { runId, agent: lastAgent });
        await this.escalate('tool_guardrail_stopped_run', lastAgent, effectiveCtx);
        return {
          result: { status: 'blocked', reply: REPLIES.guardrail, agent: lastAgent, detail: 'tool_guardrail' },
          save: null,
        };
      }
      if (e instanceof MaxTurnsExceededError) {
        log.warn('max turns exceeded', { runId });
        await this.escalate('max_turns_exceeded', lastAgent, effectiveCtx);
        return {
          result: { status: 'error', reply: REPLIES.handoffToHuman, agent: lastAgent, detail: 'max_turns' },
          save: null,
        };
      }
      log.error('run failed', { runId, err: e });
      await this.escalate('run_failed', lastAgent, effectiveCtx);
      return {
        result: { status: 'error', reply: REPLIES.handoffToHuman, agent: lastAgent, detail: 'error' },
        save: null,
      };
    }
  }

  private async handleResult(
    result: RunOutcome,
    start: OtAgent,
    ctx: OrchestratorContext,
    kind: PendingApproval['kind'],
  ): Promise<{ result: TurnResult; save: { history: AgentInputItem[]; lastAgent: string | null } | null }> {
    const lastAgent = result.lastAgent?.name ?? start.name;
    if (result.interruptions.length > 0) {
      const id = `apr_${this.now().toISOString().slice(0, 10).replace(/-/g, '')}_${randomUUID().slice(0, 8)}`;
      const pending: PendingApproval = {
        id,
        createdAt: this.now().toISOString(),
        conversationId: ctx.conversationId,
        kind,
        startAgent: start.name,
        calls: result.interruptions.map((i) => this.describeCall(i)),
        state: result.state.toString(),
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
      };
      await this.d.approvals.save(pending);
      this.d.logger.info('run paused for human approval', {
        approvalId: id,
        tools: pending.calls.map((c) => c.tool),
        reasons: pending.calls.flatMap((c) => c.reasons),
      });
      await this.escalate(`approval_pending:${id}`, lastAgent, ctx);
      return {
        result: {
          status: 'pending_approval',
          reply: REPLIES.pendingApproval,
          agent: lastAgent,
          approvalId: id,
        },
        save: null,
      };
    }
    const reply = String(result.finalOutput ?? '');
    this.d.logger.info('turn completed', {
      conversationId: ctx.conversationId,
      agent: lastAgent,
      replyChars: reply.length,
    });
    return {
      result: {
        status: 'completed',
        reply,
        agent: lastAgent,
        // Only a free-text send_message is the reply itself; a template (quote_summary, charge_qr_link) is not,
        // and the final text after it must still be delivered.
        messageSent: ctx.sentBodies
          ? ctx.sentBodies.some((b) => b.trim() !== '')
          : ctx.evidence.some((e) => e.tool === 'send_message'),
        ...(handoffLinkInEvidence(ctx.evidence) ? { handoffLinkSent: true } : {}),
      },
      save: { history: result.history, lastAgent },
    };
  }

  private describeCall(i: RunToolApprovalItem) {
    const raw = i.rawItem as { callId?: string; id?: string };
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(i.arguments ?? '{}') as Record<string, unknown>;
    } catch {
      /* keep empty */
    }
    const role = isLlmRole(i.agent.name) ? i.agent.name : 'attention';
    return {
      callId: raw.callId ?? raw.id ?? 'unknown',
      tool: i.name ?? 'unknown',
      agent: i.agent.name,
      argsPreview: redactText(JSON.stringify(args)).slice(0, 600),
      reasons: approvalFor(role, i.name ?? '', args).reasons,
    };
  }

  // ------------------------------------------------------------------ approvals

  async resolveApproval(
    id: string,
    decision: { approve: boolean; by: string; note?: string; callIds?: string[] },
  ): Promise<TurnResult> {
    const rec = await this.d.approvals.get(id);
    if (!rec) throw new Error(`Approval ${id} not found`);
    if (rec.status !== 'pending') throw new Error(`Approval ${id} is already ${rec.status}`);

    const start = this.startAgentFor(rec.kind, rec.startAgent);
    const state = (await RunState.fromString(start, rec.state)) as RunState<OrchestratorContext, OtAgent>;
    for (const item of state.getInterruptions()) {
      const callId = (item.rawItem as { callId?: string }).callId;
      const selected = !decision.callIds || (callId !== undefined && decision.callIds.includes(callId));
      if (decision.approve && selected) state.approve(item);
      else
        state.reject(item, {
          message:
            'Una persona del equipo rechazó esta acción. No la repitas; informa al cliente con naturalidad o escala si hace falta.',
        });
    }
    rec.status = decision.approve ? 'approved' : 'rejected';
    rec.decidedBy = decision.by;
    rec.decidedAt = this.now().toISOString();
    rec.decisionNote = decision.note ? redactText(decision.note).slice(0, 300) : null;
    rec.state = '';
    await this.d.approvals.save(rec);
    this.d.logger.info('approval decided', { approvalId: id, approved: decision.approve, by: decision.by });

    const ctx = state._context.context;
    const outcome = await this.execute(start, state, ctx, rec.kind);
    if (outcome.save && rec.kind === 'conversation') {
      await this.d.conversations.save({
        id: rec.conversationId,
        history: trimHistory(outcome.save.history),
        lastAgent: outcome.save.lastAgent,
        updatedAt: this.now().toISOString(),
        ...orderMemory(ctx),
      });
    }
    return outcome.result;
  }

  // ------------------------------------------------------------------ supervisory jobs

  async runJob(job: string, role: LlmRole, prompt: string): Promise<TurnResult> {
    const ctx = newJobContext(job, role, randomUUID().slice(0, 8));
    if (!this.d.config.agentsEnabled) return { status: 'disabled', reply: '', agent: role };
    const agent = buildSupervisoryAgent(role, this.graphDeps());
    this.d.logger.info('job started', { job, role });
    const outcome = await this.execute(agent, [{ role: 'user', content: prompt }], ctx, 'job');
    this.d.logger.info('job finished', { job, role, status: outcome.result.status });
    return outcome.result;
  }

  /**
   * Code-only supervisory job: no model and no budget, only deterministic tool calls through the role's
   * own connection. Honours the kill switch like runJob. Returns the digest text as `reply`.
   */
  async runCodeJob(
    job: string,
    role: LlmRole,
    run: (tools: CodeJobTools) => Promise<string>,
  ): Promise<TurnResult> {
    if (!this.d.config.agentsEnabled) return { status: 'disabled', reply: '', agent: role };
    const conn = this.d.connections[role];
    if (!conn) throw new Error(`No platform connection for role ${role}`);
    const tools: CodeJobTools = {
      has: (tool) => conn.toolNames.includes(tool),
      call: async (tool, args) => unwrapToolResult(tool, await conn.call(tool, args)),
    };
    this.d.logger.info('job started', { job, role, mode: 'code' });
    try {
      const reply = await run(tools);
      this.d.logger.info('job finished', { job, role, status: 'completed' });
      return { status: 'completed', reply, agent: role };
    } catch (e) {
      this.d.logger.error('job failed', {
        job,
        role,
        err: e instanceof PlatformToolError ? e.message : (e as Error).name,
      });
      return { status: 'error', reply: '', agent: role, detail: 'error' };
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(Object.values(this.d.connections).map((c) => c?.close()));
  }
}
