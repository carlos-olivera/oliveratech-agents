import type { LlmRole } from '../config/roles.js';
import { findMoneyMentions } from '../guardrails/detectors.js';

/**
 * Human-in-the-loop policy evaluated by the orchestrator BEFORE a tool call reaches the platform
 * (SDK `needsApproval` → run interruption → human approves/rejects → run resumes from RunState).
 *
 * It mirrors the platform send policy: automatic inside an inbound (customer-initiated) thread and for
 * transactional template messages; human approval for outbound without opt-in, marketing, new
 * conditions/exceptions and complaints involving money. The platform still applies its own bands
 * (auto / draft_for_approval / never) and remains the authority.
 */

const MONEY_COMPLAINT_RE =
  /\b(?:reembols\w*|devoluci[oó]n|devolver|refund\w*|contracargo|chargeback|reclam\w*|queja\w*|cobr\w* (?:de m[aá]s|doble|indebid\w*)|compensaci[oó]n|abogad\w*|legal|demanda\w*|denuncia\w*)\b/iu;
const COMMITMENT_RE =
  /\b(?:descuento\w*|rebaja\w*|bonificaci[oó]n|reembols\w*|devoluci[oó]n|compensaci[oó]n|excepci[oó]n\w*|gratis|sin costo|nos comprometemos|compromet\w*|promet\w*|garantiz\w*|plazo especial|condici[oó]n especial)\b/iu;

/** Fixed question of the sales step 9b (discount code), delivered in the normal reply. */
export const DISCOUNT_CODE_QUESTION = '¿Tienes un código de descuento?';
/**
 * That exact question as its own sentence (case-insensitive, ¿ / ? optional, «codigo» without accent) asks, it does
 * not commit to a discount: it is removed before COMMITMENT_RE on a send_message body only. Anything appended to it
 * («… de descuento del 20%») or any other «descuento» is still flagged.
 */
const DISCOUNT_CODE_QUESTION_RE =
  /(?<=^|[.!?:\n]\s*)¿?\s*tienes\s+un\s+c[oó]digo\s+de\s+descuento\s*(?:\?|(?=$|[.!\n]))/giu;

export interface ApprovalDecision {
  required: boolean;
  reasons: string[];
}

const NO: ApprovalDecision = { required: false, reasons: [] };

export function sendMessageApproval(role: LlmRole, args: Record<string, unknown>): ApprovalDecision {
  const reasons: string[] = [];
  const kind = typeof args.kind === 'string' ? args.kind : 'reply';
  const body = typeof args.body === 'string' ? args.body : '';
  const template = typeof args.template_id === 'string' ? args.template_id : null;

  if (role === 'marketing') reasons.push('marketing_role_always_draft');
  if (kind === 'marketing') reasons.push('marketing_message');
  if (kind === 'first_contact') reasons.push('outbound_without_opt_in');
  if (kind === 'paid_ad') reasons.push('paid_ad');
  if (kind === 'transactional' && !template) reasons.push('transactional_without_template');
  if (kind === 'reply' && typeof args.thread_id !== 'string') reasons.push('reply_outside_inbound_thread');
  if (args.declares_new_condition === true) reasons.push('new_condition_or_exception');
  if (!template && MONEY_COMPLAINT_RE.test(body)) reasons.push('complaint_involving_money_or_legal');
  if (!template && findMoneyMentions(body).length > 0) reasons.push('free_text_amounts');
  if (!template && COMMITMENT_RE.test(body.replace(DISCOUNT_CODE_QUESTION_RE, ' ')))
    reasons.push('commitment_or_exception_in_text');
  return { required: reasons.length > 0, reasons };
}

/** Escalations are free, unless their text commits the business to something (discount, refund…). */
export function escalationApproval(args: Record<string, unknown>): ApprovalDecision {
  const reason = typeof args.reason === 'string' ? args.reason : '';
  return COMMITMENT_RE.test(reason) ? { required: true, reasons: ['escalation_commits_something'] } : NO;
}

export function approvalFor(role: LlmRole, tool: string, args: Record<string, unknown>): ApprovalDecision {
  switch (tool) {
    case 'send_message':
      return sendMessageApproval(role, args);
    case 'escalate_to_human':
      return escalationApproval(args);
    case 'update_case':
      // Closing a case is fine; re-labelling it as escalated/resolved with a note promising something is not.
      return typeof args.note === 'string' && COMMITMENT_RE.test(args.note)
        ? { required: true, reasons: ['case_note_commits_something'] }
        : NO;
    default:
      return NO;
  }
}
