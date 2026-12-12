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
import { AD_TOOL_NAME_RE, isToolAllowedForRole, type LlmRole } from '../config/roles.js';
import { containsSecret } from '../observability/redact.js';
import {
  unbackedHandoffLink,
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

export const RUN_INPUT_GUARDRAILS: InputGuardrail[] = [noSecretsInput];
export const RUN_OUTPUT_GUARDRAILS: RunOutputGuardrail[] = [
  noSecretsOutput,
  statusRequiresProof,
  noUnbackedFigures,
  handoffLinkRequiresTool,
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
    return ToolGuardrailFunctionOutputFactory.allow();
  },
});
