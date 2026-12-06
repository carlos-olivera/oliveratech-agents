import type { ToolEvidence } from '../agents/context.js';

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
