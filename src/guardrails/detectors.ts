import type { ToolEvidence } from '../agents/context.js';
import { HANDOFF_TOOL, HANDOFF_URL_RE, handoffLinkInEvidence } from '../agents/handoff.js';

/**
 * Pure detectors used by the output guardrails. They are heuristics tuned to fail towards "ask a
 * human": a blocked reply is replaced by a safe fallback and the conversation is escalated, while an
 * invented price or a false "ya está pagado" cannot be taken back.
 */

// ------------------------------------------------------------------ amounts

const MONEY_RE =
  /(?:\b(?:Bs\.?|BOB|USD|US\$)|\$)\s?(\d[\d.,\s]*\d|\d)|(\d[\d.,\s]*\d|\d)\s?(?:Bs\b\.?|BOB\b|USD\b|bolivianos\b|d[oó]lares\b)/gi;
const PERCENT_RE = /(\d+(?:[.,]\d+)?)\s?%/g;
const NUMBER_TOKEN_RE = /\d[\d.,]*\d|\d/g;

/** Parses "1.234,50", "1,234.50", "123,45", "100" → integer cents (null if not a number). */
export function toCents(raw: string): number | null {
  const s = raw.replace(/\s/g, '');
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const m = /^(.*?)[.,](\d{2})$/.exec(s);
  const intPart = (m ? m[1]! : s).replace(/[.,]/g, '');
  const dec = m ? m[2]! : '00';
  if (intPart === '' || intPart.length > 12) return null;
  return Number(intPart) * 100 + Number(dec);
}

export interface FigureMention {
  text: string;
  cents: number;
}

export function findMoneyMentions(text: string): FigureMention[] {
  const out: FigureMention[] = [];
  for (const m of text.matchAll(MONEY_RE)) {
    const cents = toCents((m[1] ?? m[2] ?? '').trim());
    if (cents !== null) out.push({ text: m[0].trim(), cents });
  }
  for (const m of text.matchAll(PERCENT_RE)) {
    const cents = toCents(m[1]!);
    if (cents !== null) out.push({ text: m[0], cents });
  }
  return out;
}

/** Every number present in tool results, as cents, plus integer minor-unit fields read as cents. */
export function evidenceCents(evidence: readonly ToolEvidence[]): Set<number> {
  const set = new Set<number>();
  for (const e of evidence) {
    for (const m of e.text.matchAll(NUMBER_TOKEN_RE)) {
      const c = toCents(m[0]);
      if (c !== null) set.add(c);
    }
    for (const m of e.text.matchAll(
      /"[a-z_]*(?:amount|price|total)[a-z_]*minor[a-z_]*"\s*:\s*(\d{1,12})/gi,
    )) {
      set.add(Number(m[1]));
    }
  }
  return set;
}

export function unbackedMoney(text: string, evidence: readonly ToolEvidence[]): FigureMention[] {
  const mentions = findMoneyMentions(text);
  if (mentions.length === 0) return [];
  const known = evidenceCents(evidence);
  return mentions.filter((m) => !known.has(m.cents));
}

// ------------------------------------------------------------------ time promises

const NUMBER_WORDS: Record<string, string> = {
  un: '1',
  una: '1',
  uno: '1',
  dos: '2',
  tres: '3',
  cuatro: '4',
  cinco: '5',
  seis: '6',
  siete: '7',
  diez: '10',
  doce: '12',
  quince: '15',
  veinticuatro: '24',
  cuarenta: '40',
  'cuarenta y ocho': '48',
  setenta: '70',
};

const UNIT_STEMS: Array<[RegExp, string]> = [
  [/^min/i, '(?:min|minuto)'],
  [/^(?:h|hora)/i, '(?:h\\b|hs\\b|hrs?\\b|hora)'],
  [/^d[ií]a/i, '(?:d[ií]a)'],
  [/^semana/i, '(?:semana)'],
  [/^mes/i, '(?:mes)'],
];

const DURATION_RE =
  /\b(?:en|dentro de|en menos de|antes de|m[aá]ximo|hasta|tarda(?:r[aá])?|demora(?:r[aá])?)\s+(?:(?:un|unas|unos|aproximadamente|aprox\.?)\s+)?(\d{1,3}|un[ao]?|dos|tres|cuatro|cinco|seis|siete|diez|doce|quince|veinticuatro|cuarenta y ocho)\s*(minutos?|min|horas?|hrs?|hs|h|d[ií]as?(?:\s+h[aá]biles)?|semanas?|mes(?:es)?)\b/gi;
const DAY_WORDS_RE =
  /\b(?:hoy mismo|pasado mañana|mañana|esta (?:tarde|noche|semana)|(?:el|este|pr[oó]ximo) (?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)|de inmediato|inmediatamente|al instante|en el d[ií]a)\b/gi;
const DELIVERY_RE =
  /activ|entreg|list[oa]s?\b|habilit|reembols|devol|procesad|confirm|factura|respuesta|resuel|te (?:contact|escrib|llam)/i;

export interface TimePromise {
  text: string;
}

function sentenceAround(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf('.', index), text.lastIndexOf('\n', index)) + 1;
  const endDot = text.indexOf('.', index);
  return text.slice(start, endDot === -1 ? undefined : endDot);
}

export function unbackedTimePromises(text: string, evidence: readonly ToolEvidence[]): TimePromise[] {
  const ev = evidence.map((e) => e.text).join('\n');
  const out: TimePromise[] = [];
  for (const m of text.matchAll(DURATION_RE)) {
    const rawN = m[1]!.toLowerCase();
    const n = NUMBER_WORDS[rawN] ?? rawN;
    const stem = UNIT_STEMS.find(([re]) => re.test(m[2]!))?.[1] ?? '';
    const backed = new RegExp(`(?<!\\d)${n}\\s*${stem}`, 'i').test(ev);
    if (!backed) out.push({ text: m[0] });
  }
  for (const m of text.matchAll(DAY_WORDS_RE)) {
    if (!DELIVERY_RE.test(sentenceAround(text, m.index))) continue;
    if (!ev.toLowerCase().includes(m[0].toLowerCase())) out.push({ text: m[0] });
  }
  return out;
}

// ------------------------------------------------------------------ paid / active claims

const PAID_CLAIM_RE =
  /\b(?:pagad[oa]s?|pago (?:(?:est[aá]|fue|ha sido|qued[oó]) )?(?:confirmado|recibido|acreditado|registrado)|ya pag[oó]|recibimos (?:tu|su) pago|paid|payment (?:received|confirmed))\b/giu;
const ACTIVE_CLAIM_RE =
  /\b(?:activad[oa]s?|activ[oa]s?|ya est[aá] activ[oa]|habilitad[oa]s?|provisionad[oa]s?|is (?:now )?active|activated|has been provisioned)\b/giu;
const NEGATION_RE =
  /\b(?:no|a[uú]n no|todav[ií]a no|ni|sin|pendiente(?:s)? de|hasta que|cuando|apenas|una vez que|si|not|until|once)\b[^.?!]{0,40}$/i;

const CONDITIONAL_AFTER_RE = /\b(?:cuando|una vez|despu[eé]s|apenas|tras|en cuanto|after|once|when)\b/i;

function affirmedClaims(text: string, re: RegExp): string[] {
  const claims: string[] = [];
  for (const m of text.matchAll(re)) {
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    const sentenceStart = Math.max(before.lastIndexOf('.'), before.lastIndexOf('?'), before.lastIndexOf('!'));
    const clause = before.slice(sentenceStart + 1);
    const after = text.slice(m.index, m.index + 80);
    const isQuestion = /^[^.!]*\?/.test(after) && /¿[^?]*$/.test(clause + m[0]);
    const rest = text.slice(m.index + m[0].length).split(/[.!?\n]/)[0] ?? '';
    const conditional = CONDITIONAL_AFTER_RE.test(rest);
    if (!NEGATION_RE.test(clause) && !isQuestion && !conditional) claims.push(m[0]);
  }
  return claims;
}

const STATUS_TOOLS = new Set(['get_order_status', 'get_order']);

export function provenPaid(evidence: readonly ToolEvidence[]): boolean {
  return evidence.some((e) => STATUS_TOOLS.has(e.tool) && /"paid"\s*:\s*true/.test(e.text));
}

export function provenActive(evidence: readonly ToolEvidence[]): boolean {
  return evidence.some(
    (e) =>
      STATUS_TOOLS.has(e.tool) &&
      (/"active"\s*:\s*true/.test(e.text) || /"state"\s*:\s*"active"/.test(e.text)),
  );
}

export interface StatusClaimViolation {
  claim: 'paid' | 'active';
  text: string;
}

export function unprovenStatusClaims(
  text: string,
  evidence: readonly ToolEvidence[],
): StatusClaimViolation[] {
  const out: StatusClaimViolation[] = [];
  if (!provenPaid(evidence)) {
    for (const t of affirmedClaims(text, PAID_CLAIM_RE)) out.push({ claim: 'paid', text: t });
  }
  if (!provenActive(evidence)) {
    for (const t of affirmedClaims(text, ACTIVE_CLAIM_RE)) out.push({ claim: 'active', text: t });
  }
  return out;
}

// ------------------------------------------------------------------ web handoff link (WhatsApp)

/** Letter-aware word edges: `\b` treats "_" as a letter and "í" as a boundary ("_enlace_", "aquí:"). */
const W = (body: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`, 'iu');

/** Wording that announces or hands over a web link ("sigue aquí", "enlace personal", "<url>", "link: …"). */
const LINK_ANNOUNCE_RES: readonly RegExp[] = [
  W('sigue\\s+(?:aqu[ií]|ac[aá])'),
  W(
    '(?:contin[uú]a|entra|ingresa|abre|toca|haz\\s+clic)\\s+(?:aqu[ií]|ac[aá]|en\\s+(?:este|el\\s+siguiente)\\s+(?:enlace|link))',
  ),
  W('(?:enlace|link)\\s+personal'),
  W(
    '(?:enlace|link)[^.\\n]{0,40}(?:compartir[aáé]|enviar[aáé]|mandar[aáé]|llegar[aá]|generar[aáé]|dar[aáé])',
  ),
  W('(?:compartir[aáé]|enviar[aáé]|mandar[aáé]|llegar[aá]|generar[aáé])[^.\\n]{0,30}(?:enlace|link)'),
  W(
    '(?:aqu[ií]\\s+(?:tienes|est[aá])|te\\s+dejo|te\\s+comparto|te\\s+env[ií]o|te\\s+mando)\\s+(?:el|tu|un|este)\\s+(?:enlace|link)(?!\\s+del?\\s+(?:pago|qr|cobro))',
  ),
  /(?<![\p{L}\p{N}])(?:enlace|link|url)\s*:/iu,
  /<\s*(?:url|enlace|link)[^>]*>|\[\s*(?:url|enlace|link)[^\]]*\]|\{\s*(?:url|enlace|link)[^}]*\}/i,
  // The handoff copy itself ("el enlace es personal, vale 24 horas y se usa una vez") without the URL.
  W('(?:enlace|link)\\s+(?:es\\s+)?personal'),
  W('(?:enlace|link)[^.\\n]{0,60}(?:24\\s*h(?:oras|s)?|se\\s+usa\\s+una\\s+(?:sola\\s+)?vez)'),
  W('(?:sigamos|continuemos|seguimos)\\s+(?:por|en)\\s+la\\s+(?:web|p[aá]gina)'),
];

/**
 * Template placeholders that must never reach a customer, whatever they say around them: "{{url}}",
 * "{url}", "<url>", "[enlace]", "URL_AQUI", "enlace pendiente"…
 */
const PLACEHOLDER_RES: readonly RegExp[] = [
  /\{\{[^{}\n]{0,40}\}\}/,
  /\{\s*[A-Za-z_][\w ]{0,30}\}/,
  /<\s*(?:url|enlace|link|[a-z]+_[a-z_]+)\s*>/i,
  /\[\s*(?:url|enlace|link|aqu[ií][^\]]{0,20})[^\]]{0,30}\]/i,
  /\b(?:URL|LINK|ENLACE)_[A-Z_]+\b/,
  W('(?:enlace|link|url)\\s+(?:pendiente|por\\s+generar|aqu[ií])'),
];

/** First template placeholder found in an outgoing text (null if none). */
export function templatePlaceholder(text: string): string | null {
  return PLACEHOLDER_RES.map((re) => re.exec(text)).find((m) => m)?.[0] ?? null;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>()"'«»]+/gi;

/** URLs returned by create_handoff_link calls of this run. */
export function handoffUrlsInEvidence(evidence: readonly ToolEvidence[]): string[] {
  const urls: string[] = [];
  for (const e of evidence) {
    if (e.tool !== HANDOFF_TOOL) continue;
    for (const m of e.text.matchAll(/"url"\s*:\s*"(https:\/\/[^"\s]+)"/g)) urls.push(m[1]!);
  }
  return urls;
}

export interface HandoffLinkViolation {
  /**
   * announced = link wording without the real URL; foreign_url = a handoff-shaped URL no tool returned;
   * placeholder = a template placeholder ("{{url}}", "<url>", "[enlace]"…), blocked even next to a real URL.
   */
  kind: 'announced_without_url' | 'foreign_handoff_url' | 'placeholder';
  text: string;
}

/**
 * A WhatsApp reply may only talk about "the link" when it carries the exact URL that create_handoff_link
 * returned in this run (handoffLinkInEvidence); a placeholder or a promise that "el sistema te lo
 * compartirá" is a link the customer never gets.
 */
export function unbackedHandoffLink(text: string, evidence: readonly ToolEvidence[]): HandoffLinkViolation[] {
  const real = handoffUrlsInEvidence(evidence);
  const out: HandoffLinkViolation[] = [];
  const placeholder = templatePlaceholder(text);
  if (placeholder) out.push({ kind: 'placeholder', text: placeholder });
  const carriesRealUrl = handoffLinkInEvidence(evidence) && real.some((u) => text.includes(u));
  if (!carriesRealUrl) {
    const hit = LINK_ANNOUNCE_RES.map((re) => re.exec(text)).find((m) => m);
    if (hit) out.push({ kind: 'announced_without_url', text: hit[0] });
  }
  for (const m of text.matchAll(URL_IN_TEXT_RE)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    if (HANDOFF_URL_RE.test(url) && !real.includes(url)) out.push({ kind: 'foreign_handoff_url', text: url });
  }
  return out;
}

/** A reply that carries one of the URLs create_handoff_link returned in this run. */
export function carriesHandoffUrl(text: string, evidence: readonly ToolEvidence[]): boolean {
  return handoffUrlsInEvidence(evidence).some((u) => text.includes(u));
}

/** create_handoff_link was called in this run and failed (the agent may then offer to continue here). */
export function handoffLinkFailedInEvidence(evidence: readonly ToolEvidence[]): boolean {
  return evidence.some((e) => e.tool === HANDOFF_TOOL && /"ok"\s*:\s*false/.test(e.text));
}

// ------------------------------------------------------------------ "una persona continuará" claims

/**
 * Statements that a human now owns the conversation ("una persona del equipo continuará contigo", "dejé tu
 * cotización en revisión"). Offers and questions ("¿quieres que lo revise una persona?") are not claims.
 */
const HUMAN_CLAIM_RES: readonly RegExp[] = [
  W(
    '(?:una|otra)\\s+persona(?:\\s+(?:del|de\\s+nuestro)\\s+equipo)?\\s+(?:continuar[aá]|seguir[aá]|te\\s+(?:contactar[aá]|escribir[aá]|atender[aá]|llamar[aá]|responder[aá]|ayudar[aá])|(?:lo|la|los|las)?\\s*revisar[aá]|est[aá]\\s+revisando|se\\s+(?:comunicar[aá]|pondr[aá]))',
  ),
  W(
    '(?:el|nuestro)\\s+equipo\\s+(?:te\\s+)?(?:continuar[aá]|contactar[aá]|escribir[aá]|revisar[aá]|est[aá]\\s+revisando|se\\s+(?:comunicar[aá]|pondr[aá]))',
  ),
  W('(?:dej[eé]|qued[oó]|queda|est[aá]|pas[eé]|envi[eé]|puse)[^.?!\\n]{0,50}en\\s+revisi[oó]n'),
  W(
    '(?:escal[eé]|deriv[eé]|pas[eé]|transfer[ií])\\s+(?:tu|su|la)\\s+(?:caso|consulta|solicitud|cotizaci[oó]n|conversaci[oó]n|pedido)\\s+(?:a|con)\\s+(?:una\\s+persona|el\\s+equipo|un\\s+asesor)',
  ),
];

/** Tool results that make a human hand-over true: a real escalation, an awaiting_human state, an escalated case. */
export function humanHandoverInEvidence(evidence: readonly ToolEvidence[]): boolean {
  return evidence.some(
    (e) =>
      (e.tool === 'escalate_to_human' && !/"ok"\s*:\s*false/.test(e.text)) ||
      /awaiting_human|pending_approval|draft_for_approval/.test(e.text) ||
      (e.tool === 'open_case' && /"escalated"\s*:\s*true/.test(e.text)),
  );
}

/** "Una persona continuará / en revisión" said without a tool result that makes it true (null if fine). */
export function unbackedHumanHandover(text: string, evidence: readonly ToolEvidence[]): string | null {
  const hit = HUMAN_CLAIM_RES.map((re) => re.exec(text)).find((m) => m);
  if (!hit || humanHandoverInEvidence(evidence)) return null;
  // The platform's own customer_message (e.g. a payment "en revisión") may be repeated word for word.
  const phrase = hit[0].toLowerCase();
  if (evidence.some((e) => e.text.toLowerCase().includes(phrase))) return null;
  return hit[0];
}
