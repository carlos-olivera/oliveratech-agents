/**
 * Detection and redaction of secrets and personal data. Used by the logger (everything), by the input
 * minimizer (what reaches the model) and by the guardrails (what the model may say).
 *
 * The secret patterns are intentionally broad: a false positive costs a re-phrase, a false negative
 * leaks a credential.
 */

const SECRET_PATTERNS: readonly RegExp[] = [
  // Provider API keys with well-known prefixes (OpenAI, Stripe-like, analytics, email, GitHub, Slack…).
  /\b(?:sk|rk|pk)[-_](?:live|test|proj|svcacct|admin)?[-_]?[A-Za-z0-9_-]{16,}/g,
  /\b(?:phc|phx|re|xox[abposr]|ghp|gho|ghs|ghu|github_pat|glpat|npm|hf)_[A-Za-z0-9_]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  // JWT-shaped tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // Authorization headers and "key = value" assignments.
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:api[_-]?key|secret|password|passwd|token|access[_-]?key|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"']{8,}/gi,
  // PEM private keys.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // URLs with embedded credentials.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s]+/gi,
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g;
/**
 * Phone numbers: optional +country code, then 7–12 digits or 3–4 digit groups. Shaped so that ISO
 * dates (2026-12-05), amounts (1.234,50) and ids (ord_x-123) are not matched.
 */
const PHONE_RE =
  /(?<![\w.,+-])(?:\+\d{1,3}[\s.-]?)?(?:\d{7,12}|\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{2,4})?)(?!\w|[.,-]\d)/g;
/**
 * Identity document / tax numbers written with a label (CI, NIT, DNI, pasaporte…), e.g. "CI 1234567 LP".
 * Labelled on purpose: bare digit runs are also caught by PHONE_RE.
 */
/** Phone numbers with an explicit +country code (kept out of the model even while a NIT is expected). */
const INTL_PHONE_RE = /(?<![\w+])\+\d{1,3}[\s.-]?\d(?:[\s.-]?\d){6,13}(?!\w)/g;
const ID_DOC_RE =
  /\b(?:C\.?\s?I\.?|NIT|DNI|RUC|CUIT|RUT|CURP|pasaporte|passport|c[eé]dula(?: de identidad)?)\s*(?:n(?:ro|°|º)?\.?\s*)?[:#]?\s*[A-Z0-9][A-Z0-9.-]{4,19}(?:\s?-?\s?(?:LP|CB|SC|OR|PT|CH|TJ|BE|PD|[0-9][A-Z]))?\b/gi;

export const REDACTED = {
  secret: '[REDACTED_SECRET]',
  email: '[EMAIL]',
  phone: '[PHONE]',
  idDoc: '[ID_DOC]',
} as const;

function reset(re: RegExp): RegExp {
  re.lastIndex = 0;
  return re;
}

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => reset(re).test(text));
}

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((t, re) => t.replace(reset(re), REDACTED.secret), text);
}

export function redactPii(text: string, opts: { emails?: boolean } = {}): string {
  let t = text.replace(reset(ID_DOC_RE), REDACTED.idDoc);
  if (opts.emails !== false) t = t.replace(reset(EMAIL_RE), REDACTED.email);
  return t.replace(reset(PHONE_RE), REDACTED.phone);
}

/** Full redaction for logs and stored summaries: secrets first, then personal data. */
export function redactText(text: string): string {
  return redactPii(redactSecrets(text));
}

/**
 * Data minimization for what reaches the model: phone numbers and identity documents are not needed to
 * sell or support (the channel bridge already identifies the lead), except the NIT/CI of the invoice right
 * after sales asked for it (`keepDocumentNumbers`, decided by the orchestrator from the conversation). Emails are kept because the
 * customer may need to state and confirm an administrator email for provisioning. Secrets are not
 * touched here: the input guardrail must see them to stop the run before any model call.
 */
export function minimizeForModel(text: string, opts: { keepDocumentNumbers?: boolean } = {}): string {
  if (!opts.keepDocumentNumbers) return redactPii(text, { emails: false });
  // Sales just asked for the invoice NIT/CI: that number (labelled or bare, which PHONE_RE would also take) is
  // the data the sale needs. Only international-format phone numbers are still removed. Logs keep redacting
  // everything (redactText).
  return text.replace(reset(INTL_PHONE_RE), REDACTED.phone);
}

const SENSITIVE_KEY_RE = /authorization|token|secret|password|api[_-]?key|cookie|handle|phone|email/i;

/** Deep redaction for structured log fields. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redactText(value.message) };
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}
