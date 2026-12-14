import type { AgentInputItem } from '@openai/agents';
import { toolOutputText } from './context.js';
import { HANDOFF_TOOL, HANDOFF_URL_RE } from './handoff.js';

/**
 * Deterministic WhatsApp routing decided by CODE at the start of a turn (docs/agentes.md, owner policy):
 *   - purchase intent and no link delivered yet → attention must send the real web link in this reply;
 *   - the customer prefers WhatsApp before any link → the link is still sent once ("si prefieres seguimos
 *     por aquí");
 *   - the customer declines (or prefers WhatsApp) after a link was delivered or could not be generated →
 *     the turn starts directly with sales (attention never qualifies the sale itself);
 *   - the customer accepts the delivered link («sigo por el enlace», «perfecto, gracias», «ya entro») →
 *     code answers with a fixed closing line: no model, never sales.
 */
export type WaRoute = 'offer_link' | 'offer_link_after_decline' | 'sales_after_decline' | 'link_accepted';

const PURCHASE_RES: readonly RegExp[] = [
  /\b(?:comprar|compro|contratar|contrato|adquirir|cotiz\w*|presupuesto|suscrib\w*)\b/i,
  /\b(?:precios?|costos?|tarifas?|cu[aá]nto (?:cuesta|sale|vale|cobran))\b/i,
  /\b(?:quiero|quisiera|necesito|me interesa|busco|deseo|queremos|necesitamos)\b[^.?!\n]{0,40}(?:google\s+workspace|\bworkspace\b|\blicencias?\b|\bcorreos?\b|\bcuentas?\b|\bplan(?:es)?\b|\bg\s?suite\b)/i,
];

/** Only an explicit preference for WhatsApp or a rejection of the link is a decline. */
const DECLINE_RES: readonly RegExp[] = [
  /\bprefiero\b[^.?!\n]{0,40}\b(?:aqu[ií]|ac[aá]|whats\s?app|wsp|chat|por ac[aá]|por aqu[ií])/i,
  /\b(?:sigamos|seguimos|sigo|continuemos|continuamos|contin[uú]o|mejor)\s+(?:por\s+)?(?:aqu[ií]|ac[aá]|whats\s?app|wsp|este (?:chat|medio))/i,
  /\b(?:por\s+)?(?:aqu[ií]|ac[aá])\s+(?:nom[aá]s|no m[aá]s|mejor|est[aá] bien)\b/i,
  /\bno\b[^.?!\n]{0,25}\b(?:enlace|link|web|p[aá]gina)\b/i,
  /\b(?:enlace|link|web|p[aá]gina)\b[^.?!\n]{0,20}\bno\s+(?:abre|funciona|carga|sirve|entra|me deja)\b/i,
  /\b(?:no (?:quiero|puedo|voy a|s[eé]) (?:abrir|entrar|usar|ir|ingresar))\b/i,
];

/**
 * Acceptance of the delivered link: «sigo por el enlace», «lo hago en la web», «ya entro», «perfecto, gracias».
 * Never a decline (checked first) and never a new question (a «?» goes to the agent).
 */
const ACCEPT_RES: readonly RegExp[] = [
  /\b(?:sigo|seguir[eé]|contin[uú]o|continuar[eé]|voy|entro|ingreso|paso|lo hago|lo completo|lo termino)\b[^.?!\n]{0,25}\b(?:enlace|link|web|p[aá]gina|ah[ií]|all[aá])(?![a-záéíóúñ])/i,
  /\b(?:ya|ahora)\s+(?:entro|ingreso|lo abro|abro|voy|lo reviso|lo hago)\b/i,
  /\b(?:entro|ingreso|lo abro|abro el (?:enlace|link))\b/i,
  /^\W*(?:ok(?:ey)?|okay|vale|listo|perfecto|genial|excelente|buen[ií]simo|de acuerdo|dale|entendido|muchas gracias|gracias|mil gracias)(?:[\s,.!¡]+(?:ok(?:ey)?|vale|listo|perfecto|genial|excelente|de acuerdo|dale|entendido|muchas gracias|gracias|mil gracias|muy amable|a ti|a vos))*[\s,.!¡😊🙏👍]*$/iu,
];

export function acceptsWebLink(text: string): boolean {
  const t = text.trim();
  if (!t || t.includes('?') || declinesWebLink(t)) return false;
  return ACCEPT_RES.some((re) => re.test(t));
}

export function hasPurchaseIntent(text: string): boolean {
  return PURCHASE_RES.some((re) => re.test(text));
}

export function declinesWebLink(text: string): boolean {
  return DECLINE_RES.some((re) => re.test(text));
}

interface LooseItem {
  type?: string;
  role?: string;
  name?: string;
  arguments?: string;
  output?: unknown;
  content?: unknown;
}

/** Text an item shows to the customer: assistant message text or a send_message body. */
function outboundText(item: AgentInputItem): string | null {
  const i = item as LooseItem;
  if (i.role === 'assistant') {
    if (typeof i.content === 'string') return i.content;
    if (Array.isArray(i.content))
      return i.content
        .map((p) => (p as { text?: unknown }).text)
        .filter((t) => typeof t === 'string')
        .join('\n');
    return '';
  }
  if (i.type === 'function_call' && i.name === 'send_message') {
    try {
      const body = (JSON.parse(i.arguments ?? '{}') as { body?: unknown }).body;
      return typeof body === 'string' ? body : '';
    } catch {
      return '';
    }
  }
  return null;
}

function userText(item: AgentInputItem): string | null {
  const i = item as LooseItem;
  if (i.role !== 'user') return null;
  if (typeof i.content === 'string') return i.content;
  return JSON.stringify(i.content ?? '');
}

/** A handoff URL reached the customer in this conversation (assistant reply or send_message body). */
export function linkDeliveredInHistory(history: readonly AgentInputItem[]): boolean {
  return history.some((i) => {
    const t = outboundText(i);
    return !!t && HANDOFF_URL_RE.test(t);
  });
}

/** A create_handoff_link call of this conversation failed (the agent then offered to continue here). */
export function linkFailedInHistory(history: readonly AgentInputItem[]): boolean {
  return history.some((item) => {
    const i = item as LooseItem;
    return (
      i.type === 'function_call_result' &&
      i.name === HANDOFF_TOOL &&
      /"ok"\s*:\s*false/.test(toolOutputText(i.output))
    );
  });
}

export function decideWaRoute(o: {
  startAgent: string;
  linkAvailable: boolean;
  linkDelivered: boolean;
  linkFailed: boolean;
  text: string;
}): WaRoute | null {
  if (o.startAgent !== 'attention') return null;
  const declined = declinesWebLink(o.text);
  if (declined && (o.linkDelivered || o.linkFailed)) return 'sales_after_decline';
  if (o.linkDelivered && !o.linkFailed && acceptsWebLink(o.text)) return 'link_accepted';
  if (!o.linkAvailable || o.linkDelivered || o.linkFailed) return null;
  if (declined) return 'offer_link_after_decline';
  return hasPurchaseIntent(o.text) ? 'offer_link' : null;
}

// ------------------------------------------------------------------ billing document (NIT / CI)

const BILLING_ASK_RE = /\bNIT\b|\bC\.?I\.?\b|\bfactura\b|raz[oó]n social/i;
/** Redaction markers (ours or the channel's): "[ID_DOC]", "[PHONE]", "[REDACTED…]", "[DOC]", … */
export const REDACTION_MARKER_RE = /\[(?:ID_DOC|PHONE|EMAIL|DOC|NIT|REDACTED[A-Z_]*|OCULTO|DATO[A-Z_ ]*)\]/i;

/** Last text the customer received before their pending message (null if none). */
function lastOutbound(history: readonly AgentInputItem[], end = history.length): string | null {
  for (let k = end - 1; k >= 0; k--) {
    if (userText(history[k]!) !== null) return null;
    const t = outboundText(history[k]!);
    if (t) return t;
  }
  return null;
}

/** The last message the customer received asked for the invoice data (NIT/CI, razón social, factura). */
export function billingDocRequested(history: readonly AgentInputItem[]): boolean {
  return BILLING_ASK_RE.test(lastOutbound(history) ?? '');
}

/** An earlier answer to a billing question already arrived redacted (the agent explained it once). */
export function billingDocRedactedBefore(history: readonly AgentInputItem[]): boolean {
  return history.some((item, k) => {
    const t = userText(item);
    return !!t && REDACTION_MARKER_RE.test(t) && BILLING_ASK_RE.test(lastOutbound(history, k) ?? '');
  });
}

// ------------------------------------------------------------------ contact verification code

const CODE_SENT_RE = /"status"\s*:\s*"code_sent"/;
const CODE_VERIFIED_RE = /"status"\s*:\s*"verified"/;

/**
 * A contact code is pending in this conversation: the last send_contact_code that sent a code has no
 * verify_contact_code with status verified after it. Only then is a 6-digit number in the customer's message
 * treated as the code (kept for the model and allowed in verify_contact_code).
 */
export function contactCodePending(history: readonly AgentInputItem[]): boolean {
  for (let k = history.length - 1; k >= 0; k--) {
    const i = history[k] as LooseItem;
    if (i.type !== 'function_call_result') continue;
    const text = toolOutputText(i.output);
    if (i.name === 'verify_contact_code' && CODE_VERIFIED_RE.test(text)) return false;
    if (i.name === 'send_contact_code' && CODE_SENT_RE.test(text)) return true;
  }
  return false;
}

/** «123 456», «123-456» or «123456» standing alone (not part of a longer number). */
const SPLIT_CODE_RE = /(?<![\d+]|\d[ .-])(\d{3})[ .-]?(\d{3})(?!\d|[ .-]\d)/g;

/**
 * The 6-digit codes a customer typed («123 456» → `123456`). Codes the model may submit with verify_contact_code:
 * it relays what the customer wrote, never a code of its own.
 */
export function typedContactCodes(text: string): string[] {
  return [...new Set([...text.matchAll(SPLIT_CODE_RE)].map((m) => `${m[1]}${m[2]}`))];
}

/**
 * «123 456» → «123456» in the customer's message while a code is pending, so the data minimizer (which takes a
 * 3+3 digit group for a phone number) does not hide the code from the model.
 */
export function joinTypedCodes(text: string): string {
  return text.replace(SPLIT_CODE_RE, '$1$2');
}
