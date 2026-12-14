/**
 * Client-side validation and normalisation of tool arguments, applied by the MCP wrapper BEFORE the call
 * reaches the platform. Models often send `https://www.miempresa.com/`, the domain outside `facts`, or no
 * `product_type`; the platform answers `invalid_input` and the agent gives up. Here the obvious cases are
 * fixed and the rest is refused with a message that tells the model the exact shape to send.
 *
 * Shapes mirrored from the platform tools (`src/mcp/tools.ts` there): strict objects;
 * `product_type` / `sku` match /^[a-z0-9-]{2,40}$/; `facts` is a flat record; the `workspace` product
 * takes exactly `facts = { domain }`.
 */

import { ERROR_FALLBACKS } from '../agents/contact-copy.js';

export const DEFAULT_PRODUCT_TYPE = 'workspace';

/** Same domain shape the platform's workspace product accepts (after its own trim/lowercase/trailing dot). */
const DOMAIN_RE = /^(?=.{4,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SLUG_RE = /^[a-z0-9-]{2,40}$/;

const PRODUCT_ALIASES: Readonly<Record<string, string>> = {
  'google-workspace': 'workspace',
  'g-suite': 'workspace',
  gsuite: 'workspace',
  gws: 'workspace',
};

const ELIGIBILITY_EXAMPLE = '{"product_type":"workspace","facts":{"domain":"miempresa.com"}}';
const PRICES_EXAMPLE = '{"product_type":"workspace"}';

/** Top-level keys accepted by the platform (strict objects): anything else is dropped. */
const PRICES_KEYS = ['product_type', 'sku', 'quantity', 'term_months', 'operation'] as const;

export type NormalizeResult =
  { ok: true; args: Record<string, unknown> } | { ok: false; code: 'invalid_input'; message: string };

/**
 * `https://www.MiEmpresa.com/contacto` → `miempresa.com`; `admin@miempresa.com` → `miempresa.com`.
 * Returns null when what is left is not a domain.
 */
export function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let d = raw.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // scheme
  d = d.replace(/[/?#].*$/, ''); // path, query, fragment
  d = d.replace(/^.*@/, ''); // e-mail or user info
  d = d.replace(/:\d+$/, ''); // port
  d = d.replace(/\.+$/, ''); // trailing dot
  d = d.replace(/^www\./, '');
  return DOMAIN_RE.test(d) ? d : null;
}

function normalizeProductType(raw: unknown): string | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === ''))
    return DEFAULT_PRODUCT_TYPE;
  if (typeof raw !== 'string') return null;
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  const p = PRODUCT_ALIASES[slug] ?? slug;
  return SLUG_RE.test(p) ? p : null;
}

function toInt(v: unknown): unknown {
  return typeof v === 'string' && /^\s*\d{1,6}\s*$/.test(v) ? Number(v) : v;
}

function invalid(message: string): NormalizeResult {
  return { ok: false, code: 'invalid_input', message };
}

function factsOf(args: Record<string, unknown>): Record<string, unknown> | null {
  let f = args.facts;
  if (typeof f === 'string') {
    try {
      f = JSON.parse(f);
    } catch {
      return null;
    }
  }
  if (f === undefined || f === null) return {};
  return typeof f === 'object' && !Array.isArray(f) ? { ...(f as Record<string, unknown>) } : null;
}

/** Domain given anywhere the models tend to put it (inside facts or at the top level, es/en names). */
function pickDomain(facts: Record<string, unknown>, args: Record<string, unknown>): unknown {
  for (const k of ['domain', 'dominio', 'domain_name']) {
    if (facts[k] !== undefined) return facts[k];
    if (args[k] !== undefined) return args[k];
  }
  return undefined;
}

function normalizeEligibility(args: Record<string, unknown>): NormalizeResult {
  const productType = normalizeProductType(args.product_type);
  if (!productType)
    return invalid(`product_type no válido. Usa exactamente este formato: ${ELIGIBILITY_EXAMPLE}`);
  const facts = factsOf(args);
  if (!facts)
    return invalid(`facts debe ser un objeto. Usa exactamente este formato: ${ELIGIBILITY_EXAMPLE}`);
  if (productType !== DEFAULT_PRODUCT_TYPE) return { ok: true, args: { product_type: productType, facts } };

  const rawDomain = pickDomain(facts, args);
  if (rawDomain === undefined || rawDomain === '')
    return invalid(
      `Falta facts.domain (el dominio del cliente). Pídeselo si no lo tienes y llama así: ${ELIGIBILITY_EXAMPLE}`,
    );
  const domain = normalizeDomain(rawDomain);
  if (!domain)
    return invalid(
      `facts.domain no es un dominio válido: envía solo el dominio (sin https://, www., rutas ni correos), ` +
        `p. ej. ${ELIGIBILITY_EXAMPLE}. Si el cliente no lo escribió bien, pídele que lo confirme.`,
    );
  // The workspace product takes exactly { domain }: other facts would be refused by the platform.
  return { ok: true, args: { product_type: productType, facts: { domain } } };
}

function normalizePrices(args: Record<string, unknown>): NormalizeResult {
  const productType = normalizeProductType(args.product_type);
  if (!productType) return invalid(`product_type no válido. Usa este formato: ${PRICES_EXAMPLE}`);
  const out: Record<string, unknown> = { product_type: productType };
  for (const k of PRICES_KEYS) {
    if (k === 'product_type' || args[k] === undefined || args[k] === null || args[k] === '') continue;
    out[k] = k === 'quantity' || k === 'term_months' ? toInt(args[k]) : args[k];
  }
  if (typeof out.sku === 'string') out.sku = out.sku.trim().toLowerCase();
  return { ok: true, args: out };
}

/** create_quote: same product_type / domain fixes; the platform still validates the rest. */
function normalizeQuote(args: Record<string, unknown>): NormalizeResult {
  const productType = normalizeProductType(args.product_type);
  if (!productType) return invalid('product_type no válido: usa "workspace".');
  const facts = factsOf(args);
  if (!facts) return invalid('facts debe ser un objeto, p. ej. {"domain":"miempresa.com"}.');
  const out: Record<string, unknown> = { ...args, product_type: productType };
  if (productType === DEFAULT_PRODUCT_TYPE) {
    const rawDomain = pickDomain(facts, args);
    if (rawDomain !== undefined) {
      const domain = normalizeDomain(rawDomain);
      if (!domain)
        return invalid(
          'facts.domain no es un dominio válido: envía solo el dominio, p. ej. "miempresa.com".',
        );
      for (const k of ['domain', 'dominio', 'domain_name']) {
        delete facts[k];
        delete out[k];
      }
      facts.domain = domain;
    }
  }
  out.facts = facts;
  for (const k of ['quantity', 'term_months']) if (out[k] !== undefined) out[k] = toInt(out[k]);
  if (typeof out.sku === 'string') out.sku = out.sku.trim().toLowerCase();
  return { ok: true, args: out };
}

const NORMALIZERS: Readonly<Record<string, (a: Record<string, unknown>) => NormalizeResult>> = {
  check_eligibility: normalizeEligibility,
  get_prices: normalizePrices,
  create_quote: normalizeQuote,
};

export function normalizeToolArgs(tool: string, args: Record<string, unknown> | null): NormalizeResult {
  const fn = NORMALIZERS[tool];
  return fn ? fn({ ...(args ?? {}) }) : { ok: true, args: args ?? {} };
}

/** MCP content for a refused call, in the platform's error envelope so agents read it like any other error. */
export function toolErrorContent(code: string, message: string): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message } }) }];
}

// ------------------------------------------------------------------ results: fallback customer copy

const GOOGLE_MX_CODE = 'google_mx_manual_review';
/**
 * What platforms before 14 Dec 2026 answered for the same DNS finding (MX at Google). Its copy claimed "another
 * provider", which the DNS cannot show: rewritten to the manual-review code and copy, so the agent never repeats it
 * whatever the deploy order of the two repos.
 */
const LEGACY_GOOGLE_MX_REASONS: Readonly<Record<string, string>> = {
  transfer_not_available: GOOGLE_MX_CODE,
  existing_tenant_detected_transfer_required: 'google_mx_detected',
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown) => typeof v === 'string' && v.trim() !== '';

function errorWithCopy(v: Obj & { error: Obj }): Obj {
  const legacy = typeof v.error.code === 'string' && v.error.code in LEGACY_GOOGLE_MX_REASONS;
  const code = legacy ? GOOGLE_MX_CODE : v.error.code;
  const fb = typeof code === 'string' ? ERROR_FALLBACKS[code] : undefined;
  if (!fb) return v;
  const details: Obj = isObj(v.error.details) ? { ...v.error.details } : {};
  if (!legacy && hasText(details.customer_message)) return v;
  details.customer_message = details.locked === true && fb.locked ? fb.locked : fb.customer_message;
  if (legacy || !hasText(details.next_step)) details.next_step = fb.next_step;
  return { ...v, error: { ...v.error, code, details } };
}

/** check_eligibility-like data: { eligible, reasons, details? } with the Google MX reason. */
function eligibilityWithCopy(data: Obj): Obj {
  if (!Array.isArray(data.reasons)) return data;
  const reasons = data.reasons.map((r) =>
    typeof r === 'string' ? (LEGACY_GOOGLE_MX_REASONS[r] ?? r) : r,
  ) as unknown[];
  const legacy = reasons.some((r, k) => r !== (data.reasons as unknown[])[k]);
  if (!reasons.includes(GOOGLE_MX_CODE)) return data;
  const details: Obj = isObj(data.details) ? { ...data.details } : {};
  if (!legacy && hasText(details.customer_message)) return data;
  const fb = ERROR_FALLBACKS[GOOGLE_MX_CODE]!;
  return { ...data, reasons, details: { ...details, ...fb } };
}

function resultWithCopy(v: unknown): unknown {
  if (!isObj(v)) return v;
  if (v.ok === false && isObj(v.error)) return errorWithCopy(v as Obj & { error: Obj });
  if (v.ok === true && isObj(v.data)) {
    const data = eligibilityWithCopy(v.data);
    return data === v.data ? v : { ...v, data };
  }
  return v;
}

/**
 * MCP content of a tool result with the customer copy the agent needs: when an error of contact verification or the
 * Google MX review (or an eligibility result with that reason) arrives without `details.customer_message`, the
 * client fills in the fallback copy and next_step (agents/contact-copy.ts). The platform's own copy always wins;
 * nothing else is touched.
 */
export function withFallbackCopy<T>(content: T): T {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = content.map((part: unknown) => {
    if (!isObj(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
    let parsed: unknown;
    try {
      parsed = JSON.parse(part.text);
    } catch {
      return part;
    }
    const fixed = resultWithCopy(parsed);
    if (fixed === parsed) return part;
    changed = true;
    return { ...part, text: JSON.stringify(fixed) };
  });
  return changed ? (out as T) : content;
}
