import {
  defineToolInputGuardrail,
  defineToolOutputGuardrail,
  ToolGuardrailFunctionOutputFactory,
  type AgentOutputType,
  type InputGuardrail,
  type OutputGuardrail,
  type RunContext,
  type ToolInputGuardrailDefinition,
  type ToolOutputGuardrailDefinition,
} from '@openai/agents';
import { knownOrders, recordEvidence, toolOutputText, type OrchestratorContext } from '../agents/context.js';
import { handoffLinkInEvidence } from '../agents/handoff.js';
import { AD_TOOL_NAME_RE, isToolAllowedForRole, type LlmRole } from '../config/roles.js';
import { containsSecret } from '../observability/redact.js';
import {
  carriesHandoffUrl,
  findMoneyMentions,
  handoffLinkFailedInEvidence,
  unbackedHandoffLink,
  unbackedHumanHandover,
  unbackedMoney,
  unbackedTimePromises,
  unprovenStatusClaims,
} from './detectors.js';

/** Guardrail names, used in logs and to pick the customer-facing fallback message. */
export const GUARDRAIL = {
  noSecretsInput: 'no_secrets_input',
  noSecretsOutput: 'no_secrets_output',
  noUnbackedFigures: 'no_unbacked_prices_or_deadlines',
  statusRequiresProof: 'paid_or_active_requires_tool_proof',
  handoffLinkRequiresTool: 'handoff_link_requires_tool_url',
  handoffLinkFirst: 'whatsapp_handoff_link_first',
  humanHandoverRequiresEscalation: 'human_handover_requires_escalation',
  whatsappNoFreeTextAmounts: 'whatsapp_no_free_text_amounts',
} as const;

function textOfInput(input: string | unknown[]): string {
  if (typeof input === 'string') return input;
  return JSON.stringify(input);
}

/** Output guardrails are attached to the RunConfig, so they apply to whichever agent answers last. */
type RunOutputGuardrail = OutputGuardrail<AgentOutputType<unknown>>;

function evidenceOf(ctx: RunContext<unknown>): OrchestratorContext['evidence'] {
  const c = ctx.context as Partial<OrchestratorContext> | undefined;
  return c?.evidence ?? [];
}

/** (b) No secrets in what customers send: blocks the run before any model call. */
export const noSecretsInput: InputGuardrail = {
  name: GUARDRAIL.noSecretsInput,
  runInParallel: false,
  execute: async ({ input }) => {
    const hit = containsSecret(textOfInput(input as string | unknown[]));
    return { tripwireTriggered: hit, outputInfo: { secretDetected: hit } };
  },
};

/** (b) No secrets in what agents say. */
export const noSecretsOutput: RunOutputGuardrail = {
  name: GUARDRAIL.noSecretsOutput,
  execute: async ({ agentOutput }) => {
    const hit = containsSecret(String(agentOutput ?? ''));
    return { tripwireTriggered: hit, outputInfo: { secretDetected: hit } };
  },
};

/** (a) No amounts (Bs/USD/%) or time promises that no tool result of this run backs. */
export const noUnbackedFigures: RunOutputGuardrail = {
  name: GUARDRAIL.noUnbackedFigures,
  execute: async ({ agentOutput, context }) => {
    const text = String(agentOutput ?? '');
    const evidence = evidenceOf(context);
    const money = unbackedMoney(text, evidence);
    const time = unbackedTimePromises(text, evidence);
    return {
      tripwireTriggered: money.length > 0 || time.length > 0,
      outputInfo: { unbackedAmounts: money.length, unbackedTimePromises: time.length },
    };
  },
};

/** (d) Never "pagado" / "activo" unless get_order_status (or get_order) said so in this run. */
export const statusRequiresProof: RunOutputGuardrail = {
  name: GUARDRAIL.statusRequiresProof,
  execute: async ({ agentOutput, context }) => {
    const violations = unprovenStatusClaims(String(agentOutput ?? ''), evidenceOf(context));
    return {
      tripwireTriggered: violations.length > 0,
      outputInfo: { claims: violations.map((v) => v.claim) },
    };
  },
};

/**
 * (e) WhatsApp: a reply that announces a web link must carry the real URL create_handoff_link returned in
 * this run. On a trip the orchestrator re-prompts once, then answers with a fixed "seguimos por aquí" text
 * (no human escalation: nothing wrong was promised about money or status).
 */
export const handoffLinkRequiresTool: RunOutputGuardrail = {
  name: GUARDRAIL.handoffLinkRequiresTool,
  execute: async ({ agentOutput, context }) => {
    const c = context.context as Partial<OrchestratorContext> | undefined;
    if (c?.channel !== 'whatsapp') return { tripwireTriggered: false, outputInfo: { skipped: true } };
    const violations = unbackedHandoffLink(String(agentOutput ?? ''), evidenceOf(context));
    return {
      tripwireTriggered: violations.length > 0,
      outputInfo: { violations: violations.map((v) => v.kind) },
    };
  },
};

/**
 * (f) WhatsApp, purchase intent (or a first "prefiero por aquí") and no link delivered yet (ctx.waRoute set by
 * code): the reply must carry the real URL of create_handoff_link, unless the tool failed in this run.
 * Disjoint from (e): a reply that announces a link without the URL is (e)'s. On a trip the orchestrator
 * re-prompts once, then CODE creates the link and sends the fixed copy.
 */
export const handoffLinkFirst: RunOutputGuardrail = {
  name: GUARDRAIL.handoffLinkFirst,
  execute: async ({ agentOutput, context }) => {
    const c = context.context as Partial<OrchestratorContext> | undefined;
    const route = c?.waRoute;
    if (c?.channel !== 'whatsapp' || (route !== 'offer_link' && route !== 'offer_link_after_decline'))
      return { tripwireTriggered: false, outputInfo: { skipped: true } };
    const text = String(agentOutput ?? '');
    const evidence = evidenceOf(context);
    const linked =
      carriesHandoffUrl(text, evidence) ||
      handoffLinkFailedInEvidence(evidence) ||
      sentHandoffUrl(c) ||
      unbackedHandoffLink(text, evidence).length > 0;
    return { tripwireTriggered: !linked, outputInfo: { route } };
  },
};

/** A send_message of this run (allowed by the guardrail below) already carried the real handoff URL. */
function sentHandoffUrl(c: Partial<OrchestratorContext>): boolean {
  return (c.sentBodies ?? []).some((b) => carriesHandoffUrl(b, c.evidence ?? []));
}

/**
 * (g) "Una persona del equipo continuará" / "dejé tu cotización en revisión" only when a tool result of this
 * run makes it true (escalate_to_human, awaiting_human, an escalated case). Re-prompted once; then the
 * orchestrator escalates for real and answers with the fixed text.
 */
export const humanHandoverRequiresEscalation: RunOutputGuardrail = {
  name: GUARDRAIL.humanHandoverRequiresEscalation,
  execute: async ({ agentOutput, context }) => {
    const c = context.context as Partial<OrchestratorContext> | undefined;
    if (c?.kind !== 'conversation') return { tripwireTriggered: false, outputInfo: { skipped: true } };
    const claim = unbackedHumanHandover(String(agentOutput ?? ''), evidenceOf(context));
    return { tripwireTriggered: claim !== null, outputInfo: { claim: claim !== null } };
  },
};

/**
 * (h) WhatsApp: no amounts in free text. The platform holds any free-text message with price-like amounts
 * for human approval (free_text_contains_amounts), so the reply would never reach the customer and the
 * conversation would stall with an escalation. Amounts travel only in transactional templates
 * (quote_summary, charge_qr_link) whose text the platform renders. Re-prompted once; then the orchestrator
 * sends the quote_summary template itself when there is a quote, and answers with a fixed text (no human).
 * Listed before (a): on WhatsApp a reply with amounts is never sent, backed or not.
 */
export const whatsappNoFreeTextAmounts: RunOutputGuardrail = {
  name: GUARDRAIL.whatsappNoFreeTextAmounts,
  execute: async ({ agentOutput, context }) => {
    const c = context.context as Partial<OrchestratorContext> | undefined;
    if (c?.kind !== 'conversation' || c.channel !== 'whatsapp')
      return { tripwireTriggered: false, outputInfo: { skipped: true } };
    const amounts = findMoneyMentions(String(agentOutput ?? '')).length;
    return { tripwireTriggered: amounts > 0, outputInfo: { amounts } };
  },
};

export const RUN_INPUT_GUARDRAILS: InputGuardrail[] = [noSecretsInput];
export const RUN_OUTPUT_GUARDRAILS: RunOutputGuardrail[] = [
  noSecretsOutput,
  statusRequiresProof,
  whatsappNoFreeTextAmounts,
  noUnbackedFigures,
  handoffLinkRequiresTool,
  handoffLinkFirst,
  humanHandoverRequiresEscalation,
];

// ------------------------------------------------------------------ tool guardrails (per MCP connection)

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw || '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Client-side allow-list re-check at call time (the static MCP tool filter already hides other tools;
 * this covers a model hallucinating a tool name that a misconfigured server would accept).
 */
export function roleAllowListGuardrail(role: LlmRole): ToolInputGuardrailDefinition {
  return defineToolInputGuardrail({
    name: `role_allow_list_${role}`,
    run: async ({ toolCall }) =>
      isToolAllowedForRole(role, toolCall.name)
        ? ToolGuardrailFunctionOutputFactory.allow()
        : ToolGuardrailFunctionOutputFactory.throwException({ reason: 'tool_not_allowed_for_role' }),
  });
}

/** Ad-spend cap enforced by code: with cap 0 (first milestone) every ad-related call is rejected. */
export function adSpendCapGuardrail(capUsd: number): ToolInputGuardrailDefinition {
  return defineToolInputGuardrail({
    name: 'ad_spend_cap',
    run: async ({ toolCall }) => {
      const args = parseArgs(toolCall.arguments);
      const adRelated = AD_TOOL_NAME_RE.test(toolCall.name) || args.kind === 'paid_ad';
      if (adRelated && capUsd <= 0) {
        return ToolGuardrailFunctionOutputFactory.rejectContent(
          'Bloqueado: la pauta pagada está deshabilitada (tope de gasto en anuncios = 0). No lo intentes de nuevo.',
          { reason: 'ad_spend_cap_zero' },
        );
      }
      return ToolGuardrailFunctionOutputFactory.allow();
    },
  });
}

/** Never forward secret-looking strings to the platform. */
export const noSecretsInToolArgs: ToolInputGuardrailDefinition = defineToolInputGuardrail({
  name: 'no_secrets_in_tool_args',
  run: async ({ toolCall }) =>
    containsSecret(toolCall.arguments)
      ? ToolGuardrailFunctionOutputFactory.rejectContent(
          'Bloqueado: los argumentos contenían algo con forma de credencial. No envíes claves ni tokens.',
          { reason: 'secret_in_args' },
        )
      : ToolGuardrailFunctionOutputFactory.allow(),
});

/**
 * confirm_provisioning_data needs an order that exists: one returned by create_quote (or located with
 * get_order_status / get_quote / get_lead) in this conversation. Calling it before quoting made the platform
 * answer not_found and the agent gave up and escalated; refusing it here with an instruction lets the model
 * self-correct (quote first, then retry).
 */
export const QUOTE_FIRST_MESSAGE =
  'Rechazado por el sistema antes de llamar a la plataforma: no hay una cotización válida en esta conversación. ' +
  'Primero check_eligibility y create_quote (y accept_quote_terms); luego vuelve a llamar ' +
  'confirm_provisioning_data con el order_id que devolvió create_quote. Si el pedido ya existía, ubícalo con ' +
  'get_order_status (order_id) o get_lead. No escales a una persona por esto y no le digas al cliente que no ' +
  'hay una orden válida: sigue el proceso.';

export const quoteBeforeProvisioning: ToolInputGuardrailDefinition = defineToolInputGuardrail({
  name: 'quote_before_provisioning',
  run: async ({ toolCall, context }) => {
    if (toolCall.name !== 'confirm_provisioning_data') return ToolGuardrailFunctionOutputFactory.allow();
    const ctx = context.context as Partial<OrchestratorContext> | undefined;
    const orderId = parseArgs(toolCall.arguments).order_id;
    const known = knownOrders({ evidence: ctx?.evidence ?? [], knownOrderIds: ctx?.knownOrderIds ?? [] });
    return typeof orderId === 'string' && known.has(orderId)
      ? ToolGuardrailFunctionOutputFactory.allow()
      : ToolGuardrailFunctionOutputFactory.rejectContent(QUOTE_FIRST_MESSAGE, {
          reason: 'no_quote_for_order',
        });
  },
});

/**
 * Records every tool result as run evidence (used by the output guardrails) and keeps secret-looking
 * tool output away from the model.
 */
export const recordEvidenceAndScreen: ToolOutputGuardrailDefinition = defineToolOutputGuardrail({
  name: 'record_evidence_and_screen',
  run: async ({ toolCall, output, context }) => {
    if (containsSecret(toolOutputText(output))) {
      return ToolGuardrailFunctionOutputFactory.rejectContent(
        'Resultado retenido: contenía datos con forma de credencial.',
        {
          reason: 'secret_in_tool_output',
        },
      );
    }
    const ctx = context.context as OrchestratorContext | undefined;
    if (ctx?.evidence) recordEvidence(ctx, toolCall.name, output);
    if (
      ctx?.sentBodies &&
      toolCall.name === 'send_message' &&
      !/"ok"\s*:\s*false/.test(toolOutputText(output))
    ) {
      const body = parseArgs(toolCall.arguments).body;
      if (typeof body === 'string') ctx.sentBodies.push(body);
    }
    return ToolGuardrailFunctionOutputFactory.allow();
  },
});

/**
 * Outgoing send_message bodies get the same checks as final replies BEFORE they reach the platform: in WhatsApp
 * no template placeholder and no handoff copy without the URL create_handoff_link returned earlier in this run;
 * in any conversation no unbacked "una persona continuará". Rejected with an instruction the model can follow.
 */
export const SEND_LINK_FIRST_MESSAGE =
  'Rechazado por el sistema: el mensaje NO se envió porque menciona el enlace a la web sin la url real (o tiene ' +
  'un marcador como {{url}}, <url> o [enlace]). Primero llama create_handoff_link (thread_id del contexto) y ' +
  'luego envía el mensaje con la url EXACTA que devuelva. Si la herramienta falla, no menciones ningún enlace.';
export const SEND_HUMAN_CLAIM_MESSAGE =
  'Rechazado por el sistema: el mensaje NO se envió porque dice que una persona del equipo continuará o que ' +
  'algo quedó en revisión, y en esta conversación no hubo un escalate_to_human. Sigue el proceso con el ' +
  'siguiente paso; escala solo con un motivo real.';

export const SEND_AMOUNTS_MESSAGE =
  'Rechazado por el sistema: el mensaje NO se envió porque tiene montos en texto libre, y en WhatsApp la ' +
  'plataforma retiene esos mensajes para revisión humana (el cliente no lo recibiría). Envía la cotización con ' +
  'send_message kind=transactional, template_id=quote_summary y el order_id de create_quote (el texto con los ' +
  'montos lo genera el sistema) y el QR con template_id=charge_qr_link. En tus mensajes de texto no escribas ' +
  'montos, precios ni porcentajes: di que el detalle va en el resumen de la cotización. No escales por esto.';
export const QUOTE_TEMPLATE_ORDER_MESSAGE =
  'Rechazado por el sistema: la plantilla necesita el order_id que devolvió create_quote en esta conversación. ' +
  'Si aún no cotizaste, haz check_eligibility y create_quote y vuelve a enviarla con ese order_id.';

const ORDER_TEMPLATES = new Set(['quote_summary', 'charge_qr_link', 'purchase_details']);

export const outgoingMessageCheck: ToolInputGuardrailDefinition = defineToolInputGuardrail({
  name: 'outgoing_message_check',
  run: async ({ toolCall, context }) => {
    if (toolCall.name !== 'send_message') return ToolGuardrailFunctionOutputFactory.allow();
    const c = context.context as Partial<OrchestratorContext> | undefined;
    if (c?.kind !== 'conversation') return ToolGuardrailFunctionOutputFactory.allow();
    const args = parseArgs(toolCall.arguments);
    const template = typeof args.template_id === 'string' ? args.template_id : null;
    const evidence = c.evidence ?? [];
    if (template && ORDER_TEMPLATES.has(template)) {
      const known = knownOrders({ evidence, knownOrderIds: c.knownOrderIds ?? [] });
      return typeof args.order_id === 'string' && known.has(args.order_id)
        ? ToolGuardrailFunctionOutputFactory.allow()
        : ToolGuardrailFunctionOutputFactory.rejectContent(QUOTE_TEMPLATE_ORDER_MESSAGE, {
            reason: 'template_without_known_order',
          });
    }
    const body = args.body;
    if (typeof body !== 'string' || !body.trim()) return ToolGuardrailFunctionOutputFactory.allow();
    if (c.channel === 'whatsapp' && !template && findMoneyMentions(body).length > 0) {
      return ToolGuardrailFunctionOutputFactory.rejectContent(SEND_AMOUNTS_MESSAGE, {
        reason: 'send_message_free_text_amounts',
      });
    }
    if (c.channel === 'whatsapp' && unbackedHandoffLink(body, evidence).length > 0) {
      return ToolGuardrailFunctionOutputFactory.rejectContent(SEND_LINK_FIRST_MESSAGE, {
        reason: 'send_message_link_without_url',
      });
    }
    if (unbackedHumanHandover(body, evidence)) {
      return ToolGuardrailFunctionOutputFactory.rejectContent(SEND_HUMAN_CLAIM_MESSAGE, {
        reason: 'send_message_unbacked_human_handover',
      });
    }
    return ToolGuardrailFunctionOutputFactory.allow();
  },
});

/**
 * WhatsApp, link not delivered yet (ctx.waRoute offer_link*): attention does not qualify the sale itself, so
 * check_eligibility / get_prices are refused until create_handoff_link returned the link in this run.
 */
export const LINK_BEFORE_QUALIFYING_MESSAGE =
  'Rechazado por el sistema: en WhatsApp, con intención de compra, primero va el enlace a la web. Llama ' +
  'create_handoff_link (thread_id del contexto) y pega la url en tu respuesta. No preguntes usuarios, plan, ' +
  'plazo ni precios: eso lo hace ventas si el cliente prefiere seguir por aquí.';

const QUALIFYING_TOOLS = new Set(['check_eligibility', 'get_prices']);

export const attentionLinkBeforeQualifying: ToolInputGuardrailDefinition = defineToolInputGuardrail({
  name: 'attention_link_before_qualifying',
  run: async ({ toolCall, context, agent }) => {
    const c = context.context as Partial<OrchestratorContext> | undefined;
    const route = c?.waRoute;
    if (
      agent.name !== 'attention' ||
      !QUALIFYING_TOOLS.has(toolCall.name) ||
      c?.channel !== 'whatsapp' ||
      (route !== 'offer_link' && route !== 'offer_link_after_decline') ||
      handoffLinkInEvidence(c.evidence ?? []) ||
      handoffLinkFailedInEvidence(c.evidence ?? [])
    )
      return ToolGuardrailFunctionOutputFactory.allow();
    return ToolGuardrailFunctionOutputFactory.rejectContent(LINK_BEFORE_QUALIFYING_MESSAGE, {
      reason: 'link_before_qualifying',
    });
  },
});

/**
 * verify_contact_code submits only a code the CUSTOMER typed in this turn (ctx.typedCodes, set by code while a
 * contact code is pending). The platform never returns the code, so any other value is a code the model made up:
 * refused before it reaches the platform (where it would burn one of the customer's attempts).
 */
export const CODE_FROM_CUSTOMER_MESSAGE =
  'Rechazado por el sistema: ese código no es uno que el cliente haya escrito en este mensaje. Tú nunca ves el ' +
  'código: no lo inventes, no lo completes ni lo repitas. Pide al cliente que escriba aquí los 6 dígitos que le ' +
  'llegaron por correo y llama verify_contact_code con exactamente lo que escriba. No escales por esto.';

export const codeTypedByCustomer: ToolInputGuardrailDefinition = defineToolInputGuardrail({
  name: 'contact_code_typed_by_customer',
  run: async ({ toolCall, context }) => {
    if (toolCall.name !== 'verify_contact_code') return ToolGuardrailFunctionOutputFactory.allow();
    const c = context.context as Partial<OrchestratorContext> | undefined;
    const raw = parseArgs(toolCall.arguments).code;
    const code = typeof raw === 'string' || typeof raw === 'number' ? String(raw).replace(/\D/g, '') : '';
    return code.length === 6 && (c?.typedCodes ?? []).includes(code)
      ? ToolGuardrailFunctionOutputFactory.allow()
      : ToolGuardrailFunctionOutputFactory.rejectContent(CODE_FROM_CUSTOMER_MESSAGE, {
          reason: 'contact_code_not_typed_by_customer',
        });
  },
});
