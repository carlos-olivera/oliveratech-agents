import { BRAND_NOTICE, DECISIONS } from './policy.js';
import { checkUtmLink } from './utm.js';

/**
 * Deterministic lint for every draft the marketing cycle produces. A draft with an `error` cannot be
 * approved. It encodes the copy rules: no third-party vendors (ElevenLabs) / Kaia Pay, Google brand rules, no prices
 * that did not come from the platform price tools, contact = web chat + hola@oliveratech.com only, UTM on
 * every link, and Google Ads asset length limits.
 */

export type LintSeverity = 'error' | 'warning';
export interface LintIssue {
  code: string;
  severity: LintSeverity;
  message: string;
}

/** `public`: text a customer or the market sees. `internal`: scripts and reports for the human approver. */
export type Audience = 'public' | 'internal';

export interface LintOptions {
  audience: Audience;
  /** Public drafts that name "Google Workspace" must carry the brand notice, except short ad assets. */
  requireBrandNotice?: boolean;
  /** Price strings that came from the platform price tools (the only allowed money amounts). */
  allowedPrices?: readonly string[];
}

const err = (code: string, message: string): LintIssue => ({ code, severity: 'error', message });
const warn = (code: string, message: string): LintIssue => ({ code, severity: 'warning', message });

const FORBIDDEN_EVERYWHERE: Array<[RegExp, string, string]> = [
  [
    /eleven\s?labs/i,
    'forbidden_elevenlabs',
    'Do not name third-party vendors (ElevenLabs) in marketing copy.',
  ],
  [
    /kaia/i,
    'forbidden_kaia',
    'Never mention Kaia or Kaia Pay: public payment is "pago con QR en bolivianos".',
  ],
  [/pay-?bo\b/i, 'forbidden_paybo', 'Do not mention Pay-Bo: it is not active in production.'],
];

const GOOGLE_CLAIMS: Array<[RegExp, string]> = [
  [/\bpartners?\b/i, 'partner'],
  [/socios?\s+de\s+google/i, 'socio de Google'],
  [/autorizad[oa]s?/i, 'autorizado'],
  [/\boficial(es)?\b/i, 'oficial'],
  [/certificad[oa]s?\s+(por|de)\s+google/i, 'certificado por Google'],
];

const SUPERLATIVES =
  /(más\s+barat|mejor\s+precio|precio\s+más\s+bajo|el\s+mejor|la\s+mejor|n[úu]mero\s+1|#\s?1\b|garantizad|100\s?%\s+seguro|sin\s+riesgo)/i;

/** A money amount: currency next to a number, in either order. Percentages and plain counts do not match. */
const MONEY_RE =
  /(?:\b(?:Bs\.?|BOB|USD|US\$|EUR)\s?\d[\d.,]*|\$\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:Bs\b|BOB\b|USD\b|US\$|dólares|bolivianos))/gi;

const URL_RE = /https?:\/\/[^\s)>\]"'`]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<![\d.])\+?(?:\d[\s-]?){8,}(?![\d.])/g;
/** 8+ digits, optionally separated. ISO dates (2026-12-06) are not phone numbers. */
const hasPhone = (text: string): boolean =>
  (text.match(PHONE_RE) ?? []).some((m) => !/^\d{4}-\d{2}-\d{2}$/.test(m.trim()));

export function lintText(text: string, o: LintOptions): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const [re, code, msg] of FORBIDDEN_EVERYWHERE) if (re.test(text)) issues.push(err(code, msg));

  if (o.audience === 'public') {
    for (const [re, label] of GOOGLE_CLAIMS)
      if (re.test(text)) issues.push(err('google_claim', `Forbidden claim about Google: "${label}".`));
    if (SUPERLATIVES.test(text))
      issues.push(
        err('unsubstantiated_claim', 'No superlatives, price-lowest or guarantee claims without proof.'),
      );
    // "Google Workspace" must be written in full, never "Workspace" alone.
    if (/(?<!Google\s)Workspace/.test(text))
      issues.push(err('brand_name', 'Write "Google Workspace" in full; never "Workspace" alone.'));
    if (/whats\s?app/i.test(text))
      issues.push(err('contact_whatsapp', 'WhatsApp is not a public channel this month.'));
    if (/\bNIT\b/.test(text)) issues.push(err('contact_nit', 'No NIT in public pieces.'));
    if (hasPhone(text)) issues.push(err('contact_phone', 'No phone numbers in public pieces.'));
    for (const m of text.match(EMAIL_RE) ?? [])
      if (m.toLowerCase() !== DECISIONS.publicEmail)
        issues.push(err('contact_email', `Only ${DECISIONS.publicEmail} may appear as a public email.`));
    if (/revendedor/i.test(text))
      issues.push(
        warn(
          'phrase_needs_approval',
          '"Revendedor independiente" is used only if the owner approves this exact text (and the landing page says it).',
        ),
      );
    if (o.requireBrandNotice && /Google Workspace/.test(text) && !text.includes(BRAND_NOTICE))
      issues.push(
        err('brand_notice_missing', 'Pieces that name Google Workspace must carry the brand notice.'),
      );
  }

  // Internal documents legitimately talk about caps and budgets; public pieces may only carry prices
  // that were resolved from the platform price tools.
  if (o.audience === 'public') {
    const allowed = new Set((o.allowedPrices ?? []).map((p) => p.trim()));
    for (const m of text.match(MONEY_RE) ?? [])
      if (!allowed.has(m.trim()))
        issues.push(err('price_literal', `Price "${m.trim()}" did not come from the platform price tools.`));
  }

  for (const raw of text.match(URL_RE) ?? []) {
    const url = raw.replace(/[.,;:]+$/, '');
    const c = checkUtmLink(url);
    if (!c.ok) issues.push(err('link', `${url}: ${c.issues.join('; ')}`));
  }
  return issues;
}

/** Google Ads responsive search ad limits (characters counted by code point). */
export const RSA_LIMITS = {
  headlineMax: 30,
  descriptionMax: 90,
  headlines: { min: 3, max: 15 },
  descriptions: { min: 2, max: 4 },
} as const;

export const cpLength = (s: string): number => [...s].length;

export function lintRsa(headlines: readonly string[], descriptions: readonly string[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const H = RSA_LIMITS.headlines;
  const D = RSA_LIMITS.descriptions;
  if (headlines.length < H.min || headlines.length > H.max)
    issues.push(err('rsa_headline_count', `RSA needs ${H.min}-${H.max} headlines.`));
  if (descriptions.length < D.min || descriptions.length > D.max)
    issues.push(err('rsa_description_count', `RSA needs ${D.min}-${D.max} descriptions.`));
  for (const h of headlines) {
    if (cpLength(h) > RSA_LIMITS.headlineMax)
      issues.push(err('rsa_headline_length', `Headline over 30: "${h}" (${cpLength(h)}).`));
    if (/[!]/.test(h))
      issues.push(err('rsa_headline_punctuation', `No exclamation marks in headlines: "${h}".`));
    if (h === h.toUpperCase() && /[A-ZÁÉÍÓÚÑ]{4,}/.test(h))
      issues.push(err('rsa_caps', `No all-caps headlines: "${h}".`));
  }
  for (const d of descriptions)
    if (cpLength(d) > RSA_LIMITS.descriptionMax)
      issues.push(err('rsa_description_length', `Description over 90: "${d}" (${cpLength(d)}).`));
  if (new Set(headlines.map((h) => h.toLowerCase())).size !== headlines.length)
    issues.push(err('rsa_duplicate', 'Duplicate headlines.'));
  return issues;
}

export const hasErrors = (issues: readonly LintIssue[]): boolean =>
  issues.some((i) => i.severity === 'error');
