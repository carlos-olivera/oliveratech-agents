import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import {
  CONTACT_CODE_ATTEMPTS_ES,
  CONTACT_CODE_EXPIRED_ES,
  CONTACT_CODE_INVALID_ES,
  CONTACT_CODE_NOT_REQUESTED_ES,
  CONTACT_CODE_RATE_LIMITED_ES,
  CONTACT_CODE_SEND_FAILED_ES,
  CONTACT_EMAIL_INVALID_ES,
  EMAIL_CODE_SENT_ES,
  EMAIL_NOT_VERIFIED_ES,
  EMAIL_VERIFICATION_REQUEST_ES,
  EMAIL_VERIFIED_ES,
  ERROR_FALLBACKS,
  GOOGLE_MX_MANUAL_REVIEW_ES,
  PHONE_VERIFICATION_UNAVAILABLE_ES,
} from '../agents/contact-copy.js';
import { DISCOUNT_CODE_QUESTION } from '../approvals/policy.js';
import { LLM_ROLES, ROLE_TOOLS, type LlmRole } from '../config/roles.js';
import { redactText } from '../observability/redact.js';

/**
 * SIMULATED oliveratech-platform MCP server, for local runs and tests. It speaks the same protocol
 * (Streamable HTTP, stateless, JSON responses, bearer token per agent) and the same tool names, with
 * fake in-memory data. It does NOT implement the real business logic: no real pricing, payments,
 * provisioning or ledger. Amounts below are invented sample values.
 */

export const SIM_TOKENS: Readonly<Record<LlmRole, string>> = Object.fromEntries(
  LLM_ROLES.map((r) => [r, `sim-token-${r.replace(/_/g, '-')}-000000000000`]),
) as Record<LlmRole, string>;

export interface SimCall {
  role: LlmRole;
  tool: string;
  args: Record<string, unknown>;
}

export interface SimOptions {
  /** true (default) = platform behaviour: each token only lists its role's tools. false = misconfigured server that lists every tool to everyone (to test the client-side filter). */
  strictRoles?: boolean;
  tokens?: Readonly<Record<LlmRole, string>>;
  /** Clock for queue timestamps (default: a fixed fake clock that advances 1 s per event). */
  now?: () => Date;
  /** Tools this server does not serve at all, to simulate an older platform (e.g. before v0.3). */
  omitTools?: readonly string[];
  /**
   * Leads must exist (demo leads, thread leads, leads created by upsert_lead): log_interaction, upsert_lead
   * with a lead_id, get_lead and create_quote answer not_found for an unknown lead_id, like the platform.
   */
  strictLeads?: boolean;
  /**
   * Contact verification gate (platform, 14 Dec 2026), default true: create_quote answers email_not_verified until an
   * e-mail was verified in the conversation (send_contact_code → verify_contact_code), and set_contact_details /
   * set_billing_details invoice_email take only verified e-mails. false = a platform before that release.
   */
  contactVerification?: boolean;
  /**
   * Discount-question gate (platform, 17 Dec 2026), default true: issue_charge refuses the first QR of a quote with
   * discount_step_required until apply_discount_code, remove_discount_code or decline_discount_code settled the
   * question. false = a platform before that release.
   */
  discountStep?: boolean;
  /** Fake one-time discount codes apply_discount_code accepts (default none: every code is discount_code_invalid). */
  discountCodes?: readonly string[];
  /** Domains whose MX points to Google (check_eligibility / create_quote → google_mx_manual_review). */
  googleMxDomains?: readonly string[];
  /**
   * The simulated inbox: called with each contact code "e-mailed" (the local sim server prints it for the person
   * playing the customer). Never part of a tool result.
   */
  onContactCode?: (emailMasked: string, code: string) => void;
}

/** Fake domain with Google MX records in the simulator (default of SimOptions.googleMxDomains). */
export const SIM_GOOGLE_MX_DOMAIN = 'registros-google.example';
/** Same limits as the platform: wrong codes per code, codes sent per conversation. */
export const SIM_CODE_MAX_ATTEMPTS = 5;
export const SIM_CODES_PER_CONVERSATION = 5;

/**
 * One contact code of the simulator. The code reaches only the simulated inbox (tests: lastContactCode; the local sim
 * server: onContactCode), never a tool result.
 */
interface SimContactCode {
  conversation: string;
  email: string;
  code: string;
  attempts: number;
  expired: boolean;
  superseded: boolean;
}

/** Tool failure with a platform error code (`{ ok: false, error: { code } }`). */
export class SimToolError extends Error {
  constructor(
    public readonly code: string,
    message = code,
    /** Structured error details, as the platform sends them (customer_message, next_step, retryable). */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** A simulated web handoff link (create_handoff_link). */
export interface SimHandoff {
  handoff_id: string;
  thread_id: string;
  reason: string;
  url: string;
  created_at: string;
  expires_at: string;
  status: 'active' | 'revoked' | 'used';
}

/** Invented sample of get_channel_usage (fake figures, shape of the platform v0.3 contract). */
export function sampleChannelUsage(month = '2026-12'): Record<string, unknown> {
  return {
    month,
    voice: { minutes_used: 42, minutes_cap: 300, used_pct: 14 },
    handoff: { links_sent: 10, links_opened: 6, deflection_rate: 0.6 },
    whatsapp: { service_sent: 120, free_service_monthly: 1000, warn_at: 800, marketing_sent_unapproved: 0 },
    elevenlabs_credits: { status: 'ok', remaining_pct: 72 },
    alarms: [],
    last_7_days: {
      voice_minutes: 12,
      conversations_by_channel: { whatsapp: 18, web_chat: 7, web_voice: 3 },
      handoff: { links_sent: 4, links_opened: 3, deflection_rate: 0.75 },
    },
  };
}

/**
 * Invented sample of get_acquisition_funnel (fake figures, the contract documented in docs/captacion.md):
 * funnel events per utm_source / utm_medium / utm_campaign. Measurement is UTM-only.
 */
export function sampleAcquisition(days = 7): Record<string, unknown> {
  const row = (source: string, medium: string, campaign: string, c: number[], content?: string) => ({
    utm_source: source,
    utm_medium: medium,
    utm_campaign: campaign,
    ...(content ? { utm_content: content } : {}),
    page_view: c[0],
    cta_chat_opened: c[1],
    quote_started: c[2],
    quote_created: c[3],
    charge_qr_issued: c[4],
    payment_confirmed: c[5],
    licences_paid: c[6],
  });
  return {
    days,
    attribution: 'utm_only',
    rows: [
      row('google', 'cpc', 'grupo1_correo', [80, 6, 3, 2, 1, 0, 0], 'rsa_a'),
      row('google', 'cpc', 'grupo2_workspace', [40, 4, 2, 1, 0, 0, 0], 'rsa_a'),
      row('linkedin', 'organic', 'gmail_a_dominio', [60, 5, 2, 2, 1, 1, 3], 'gancho1'),
    ],
    unattributed: {
      page_view: 30,
      cta_chat_opened: 2,
      quote_started: 1,
      quote_created: 1,
      charge_qr_issued: 0,
      payment_confirmed: 0,
      licences_paid: 0,
    },
    tracking: { paid_page_views_last_24h: 14 },
  };
}

/** One message of a simulated messaging thread (fake data). */
export interface SimMessage {
  at: string;
  direction: 'inbound' | 'outbound';
  text: string | null;
  type: string;
  verified?: boolean;
}

export interface SimThread {
  thread_id: string;
  lead_id: string;
  channel: string;
  messages: SimMessage[];
  /** Open work item for this thread (null once handled, until a new inbound message arrives). */
  work_item_id: string | null;
}

interface SimOrder {
  order_id: string;
  lead_id: string;
  state: string;
  paid: boolean;
  active: boolean;
  quote_id: string;
  /** Set by confirm_provisioning_data: the Workspace administrator to create. */
  admin?: { email: string; firstName: string; lastName: string };
  /** Set by accept_quote_terms. */
  termsAccepted?: boolean;
  /** Set by set_billing_details: invoice document or "sin factura". */
  billing?: { invoice: boolean; documentNumber?: string; legalName?: string };
  /** Set by set_contact_details (always an e-mail verified in the conversation while the gate is on). */
  contactEmail?: string;
  /** Set by set_contact_details: the WhatsApp number of the conversation (no code) or none. */
  phoneSource?: 'whatsapp' | null;
  /** Licences quoted (create_quote quantity). */
  quantity?: number;
  /** Discount question of the quote: unset = pending; applied / declined = settled (issue_charge may run). */
  discountStep?: 'applied' | 'declined';
}

/** Like the platform's discountStepNextStep: the discount question first while it is pending, else the QR. */
function discountNextStep(o: SimOrder): string {
  if (o.discountStep) return `Call issue_charge with quote_id ${o.quote_id}.`;
  return (
    `Before the QR, in a NEW message ask the customer word for word: "${DISCOUNT_CODE_QUESTION}" and WAIT for the ` +
    `answer (never call issue_charge in the same turn). If the customer gives a code: apply_discount_code (quote_id ` +
    `${o.quote_id}, code exactly as given), then issue_charge. If the customer says no or wants to continue without ` +
    `a code: decline_discount_code (quote_id ${o.quote_id}), then issue_charge with the same quote_id.`
  );
}

/** Same copy as the platform's DISCOUNT_INVALID_ES (unknown, malformed and disabled codes). */
const SIM_DISCOUNT_INVALID_ES =
  'Ese código no es válido. Revisa que esté bien escrito; si no tienes otro, seguimos con el total de tu cotización.';
const normalizeCode = (c: string) => c.replace(/[\s-]/g, '').toUpperCase();

/** Transactional templates the platform renders itself (the text, amounts included, is written by code). */
const TEMPLATES = ['quote_summary', 'charge_qr_link', 'purchase_details'] as const;
/** Price-like amounts in a free-text body: held by the WhatsApp send policy (free_text_contains_amounts). */
const AMOUNT_RE =
  /(?:\b(?:Bs\.?|BOB|USD|US\$)|\$)\s?\d|\d[\d.,]*\s?(?:Bs\b|BOB\b|USD\b|bolivianos\b|d[oó]lares\b)|\d+(?:[.,]\d+)?\s?%/i;

/** Administrator fields the platform requires (OT_RC_ADMIN_SETUP_ENABLED=true), with their customer-facing label. */
const ADMIN_FIELDS = [
  ['adminEmail', 'el correo del administrador'],
  ['adminFirstName', 'el nombre del administrador'],
  ['adminLastName', 'el apellido del administrador'],
] as const;

/** Same shape as the platform's workspace_admin_data_missing: details.customer_message lists what is missing. */
function adminDataMissing(missing: readonly string[]): SimToolError {
  const labels = ADMIN_FIELDS.filter(([k]) => missing.includes(k)).map(([, label]) => label);
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} y ${labels.at(-1)}` : labels[0];
  return new SimToolError('workspace_admin_data_missing', 'Workspace admin data missing', {
    customer_message: `Para crear la cuenta de administrador de tu Google Workspace necesito ${list}.`,
    missing,
    next_step: 'ask_customer_and_retry',
    retryable: true,
  });
}

const SAMPLE_UNIT_MINOR = 12345; // "Bs 123,45": invented sample value
const display = (minor: number) =>
  `Bs ${Math.floor(minor / 100).toLocaleString('es-BO')},${String(minor % 100).padStart(2, '0')}`;

const ALL_TOOLS = [...new Set(Object.values(ROLE_TOOLS).flat())].sort();

const loose = z.object({}).passthrough();
const SHAPES: Record<string, z.ZodRawShape> = {
  get_lead: { lead_id: z.string() },
  schedule_follow_up: {
    lead_id: z
      .string()
      .max(80)
      .regex(/^lead_[A-Za-z0-9-]+$/),
    due_at: z.iso.datetime({ offset: true }).max(40),
    reason: z.string().min(1).max(300),
  },
  report_unanswered_question: {
    question: z.string().min(1).max(300),
    intent: z
      .enum([
        'pricing',
        'purchase',
        'renewal',
        'transfer',
        'activation',
        'billing_payment',
        'support_howto',
        'terms_policy',
        'complaint',
        'other',
      ])
      .optional(),
    locale: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
      .optional(),
    channel: z.enum(['whatsapp', 'web_chat', 'web_voice', 'email', 'phone', 'other']).optional(),
  },
  upsert_lead: { lead_id: z.string().optional(), channel: z.string(), display_name: z.string().optional() },
  log_interaction: {
    lead_id: z.string(),
    thread_id: z.string().optional(),
    channel: z.string().optional(),
    summary: z.string().optional(),
  },
  search_knowledge: { query: z.string(), locale: z.string().optional() },
  get_policy: { policy_key: z.string(), as_of: z.string().optional() },
  get_prices: { product_type: z.string(), sku: z.string().optional(), quantity: z.number().int().optional() },
  check_eligibility: { product_type: z.string(), facts: z.record(z.string(), z.unknown()) },
  confirm_provisioning_data: {
    order_id: z.string(),
    values: z.record(z.string(), z.string()),
    read_back_values: z.record(z.string(), z.string()),
    thread_id: z.string().optional(),
  },
  create_quote: {
    lead_id: z.string(),
    product_type: z.string(),
    sku: z.string(),
    quantity: z.number().int(),
    facts: z.record(z.string(), z.unknown()).optional(),
  },
  get_quote: { quote_id: z.string() },
  issue_charge: { quote_id: z.string() },
  apply_discount_code: { quote_id: z.string(), code: z.string() },
  remove_discount_code: { quote_id: z.string() },
  decline_discount_code: { quote_id: z.string() },
  get_order_status: { order_id: z.string(), poll_provider: z.boolean().optional() },
  get_order: { order_id: z.string() },
  get_billing_details: { order_id: z.string() },
  set_billing_details: {
    order_id: z.string(),
    invoice_requested: z.boolean().optional(),
    document_type: z.enum(['NIT', 'CI', 'CEX', 'PAS', 'OD']).optional(),
    document_number: z.string().optional(),
    complement: z.string().optional(),
    legal_name: z.string().optional(),
    invoice_email: z.string().optional(),
  },
  accept_activation_notice: { order_id: z.string(), quote_id: z.string(), accepted: z.boolean() },
  set_contact_details: {
    order_id: z.string(),
    contact_email: z.string().optional(),
    contact_phone: z.string().optional(),
    use_whatsapp_number: z.boolean().optional(),
    customer_confirmed: z.literal(true),
  },
  send_contact_code: {
    lead_id: z.string(),
    channel: z.enum(['email', 'phone']),
    email: z.string().optional(),
    phone: z.string().optional(),
  },
  verify_contact_code: {
    lead_id: z.string(),
    code: z.string(),
    channel: z.enum(['email', 'phone']).optional(),
  },
  open_case: {
    lead_id: z.string(),
    order_id: z.string().optional(),
    category: z.string(),
    summary: z.string(),
  },
  update_case: { case_id: z.string(), case_status: z.string().optional(), note: z.string().optional() },
  escalate_to_human: {
    reason: z.string(),
    lead_id: z.string().optional(),
    order_id: z.string().optional(),
    case_id: z.string().optional(),
  },
  send_message: {
    lead_id: z.string(),
    thread_id: z.string().optional(),
    kind: z.enum(['reply', 'transactional', 'marketing', 'first_contact']),
    template_id: z.string().optional(),
    order_id: z.string().optional(),
    body: z.string().optional(),
    declares_new_condition: z.boolean().optional(),
  },
  get_funnel_stats: { days: z.number().int().optional() },
  get_conversation_stats: { days: z.number().int().optional() },
  list_unanswered_questions: { limit: z.number().int().optional() },
  list_abandoned_quotes: { days: z.number().int().optional() },
  get_ledger_summary: { from: z.string().optional(), to: z.string().optional() },
  list_pending_conversations: { limit: z.number().int().optional() },
  read_conversation: { thread_id: z.string() },
  mark_conversation_handled: { work_item_id: z.string(), note: z.string().max(500).optional() },
  create_handoff_link: {
    thread_id: z.string(),
    reason: z.enum(['quote', 'purchase', 'long_support', 'voice_note', 'other']),
  },
  get_channel_usage: { month: z.string().optional() },
  get_acquisition_funnel: {
    days: z.number().int().min(1).max(90).optional(),
    group_by: z.enum(['campaign', 'source']).optional(),
  },
};

const HANDOFF_TTL_MS = 24 * 3_600_000;
const HANDOFF_MAX_PER_DAY = 5;

const WINDOW_MS = 24 * 3_600_000;

const SIM_EMAIL_RE = /^[^\s@]{1,64}@[a-z0-9.-]+\.[a-z]{2,24}$/i;
const maskEmail = (e: string) => `${e[0]}***@${e.split('@')[1]}`;

/** A platform error with the platform's customer copy (agents/contact-copy.ts mirrors it). */
function copyError(
  code: string,
  extra: Record<string, unknown> = {},
  customerMessage?: string,
): SimToolError {
  const fb = ERROR_FALLBACKS[code]!;
  return new SimToolError(code, code, {
    ...extra,
    customer_message: customerMessage ?? fb.customer_message,
    next_step: fb.next_step,
  });
}

export class SimulatedPlatform {
  readonly calls: SimCall[] = [];
  readonly outbox: Array<{ message_id: string; band: string; kind: string; role: LlmRole }> = [];
  readonly unansweredQuestions: Array<{
    question_id: string;
    question: string;
    intent?: string;
    locale?: string;
    channel?: string;
  }> = [];
  readonly boardTasks: Array<{ task_id: string; reason: string; role: LlmRole }> = [];
  readonly orders = new Map<string, SimOrder>([
    [
      'ord_demo-pending',
      {
        order_id: 'ord_demo-pending',
        lead_id: 'lead_demo-1',
        state: 'charge_issued',
        paid: false,
        active: false,
        quote_id: 'quo_demo-1',
      },
    ],
    [
      'ord_demo-active',
      {
        order_id: 'ord_demo-active',
        lead_id: 'lead_demo-2',
        state: 'active',
        paid: true,
        active: true,
        quote_id: 'quo_demo-2',
      },
    ],
  ]);
  /** Messaging work queue (simulated WhatsApp-like channel). */
  readonly threads = new Map<string, SimThread>();
  readonly handled: Array<{ work_item_id: string; note: string }> = [];
  readonly handoffs: SimHandoff[] = [];
  /** record_conversation_outcome calls (intent / outcome), to assert how a conversation was closed. */
  readonly outcomes: Array<Record<string, unknown>> = [];
  /** Messages held by the send policy (never delivered), with the reason. */
  readonly held: Array<{ thread_id: string; reason: string; role: LlmRole }> = [];
  /** Leads that exist (strictLeads). */
  readonly leads = new Set<string>(['lead_demo-1', 'lead_demo-2']);
  /** get_channel_usage result (tests replace it to simulate alarms). */
  channelUsage: Record<string, unknown> = sampleChannelUsage();
  /** get_acquisition_funnel result (tests replace it). */
  acquisition: Record<string, unknown> | ((days: number) => Record<string, unknown>) = (d) =>
    sampleAcquisition(d);
  channelEnabled = true;
  /** Contact codes sent (test helpers read them; no tool result ever carries one). */
  private readonly contactCodes: SimContactCode[] = [];
  /** Verified e-mails per conversation key (lowercase). */
  private readonly verifiedEmails = new Map<string, Set<string>>();
  /** Discount code applied per order (normalized), so one code serves one order only. */
  private readonly usedDiscountCodes = new Map<string, string>();
  /** send_contact_code fails like a provider outage while true (tests). */
  codeDeliveryFails = false;
  /** X-Correlation-Id headers received, per role (tests assert what the client sends). */
  readonly correlationIds: Array<{ role: LlmRole; value: string | null }> = [];
  private readonly roleByToken: Map<string, LlmRole>;
  private seq = 0;
  private tick = 0;

  constructor(private readonly opts: SimOptions = {}) {
    const tokens = opts.tokens ?? SIM_TOKENS;
    this.roleByToken = new Map(Object.entries(tokens).map(([r, t]) => [t, r as LlmRole]));
  }

  private id(prefix: string) {
    return `${prefix}_sim-${++this.seq}`;
  }

  private nowIso(): string {
    if (this.opts.now) return this.opts.now().toISOString();
    return new Date(Date.UTC(2026, 11, 6, 12, 0, 0) + ++this.tick * 1000).toISOString();
  }

  /**
   * Test helper: what the customer actually received on a thread (the WhatsApp ledger): bodies of auto-sent
   * send_message calls, in order.
   */
  delivered(threadId: string): string[] {
    return (this.threads.get(threadId)?.messages ?? [])
      .filter((m) => m.direction === 'outbound' && m.text !== null)
      .map((m) => m.text!);
  }

  /**
   * Test helper — the e-mail the customer would receive: the newest code sent to `email` (or to anyone). Tool results
   * never contain it; a test plays the customer reading their inbox.
   */
  lastContactCode(email?: string): string | null {
    const e = email?.toLowerCase();
    return this.contactCodes.filter((c) => !e || c.email === e).at(-1)?.code ?? null;
  }

  /** Test/demo helper: what the signed payment webhook does (only the platform confirms a payment). */
  simulatePayment(orderId: string): void {
    const o = this.orders.get(orderId);
    if (!o || o.state !== 'charge_issued') throw new Error('No QR issued for this order');
    o.paid = true;
    o.state = 'paid';
  }

  /** Test helper: the pending codes expire (the platform's AUTH_OTP_TTL_MINUTES elapsed). */
  expireContactCodes(): void {
    for (const c of this.contactCodes) c.expired = true;
  }

  /** Test helper: e-mails verified for a lead in any conversation of the simulator. */
  verifiedEmailsOf(leadId: string): string[] {
    return [...this.verifiedEmails.entries()]
      .filter(([k]) => k.endsWith(`:lead:${leadId}`))
      .flatMap(([, v]) => [...v]);
  }

  /**
   * Conversation key of a call, like the platform: the client's X-Correlation-Id when it sent one, else the agent
   * identity (here the role) + the lead.
   */
  private conversationKey(role: LlmRole, leadId: string, cid: string | null): string {
    return cid ? `cid:${cid}` : `agent:${role}:lead:${leadId}`;
  }

  private emailVerified(conv: string, email: string): boolean {
    return this.verifiedEmails.get(conv)?.has(email.trim().toLowerCase()) ?? false;
  }

  private gateOn(): boolean {
    return this.opts.contactVerification !== false;
  }

  private googleMx(domain: unknown): boolean {
    const list = this.opts.googleMxDomains ?? [SIM_GOOGLE_MX_DOMAIN];
    return typeof domain === 'string' && list.includes(domain.toLowerCase());
  }

  private sendContactCode(conv: string, a: Record<string, unknown>): Record<string, unknown> {
    if (a.channel === 'phone') {
      // The WhatsApp phone-code template is not configured (WHATSAPP_CONTACT_CODE_TEMPLATE unset), as in production
      // today: a typed mobile cannot be verified; the purchase continues with the verified e-mail.
      throw copyError('phone_verification_unavailable', {}, PHONE_VERIFICATION_UNAVAILABLE_ES);
    }
    const email = typeof a.email === 'string' ? a.email.trim().toLowerCase() : '';
    if (!SIM_EMAIL_RE.test(email))
      throw new SimToolError('datos_contacto_invalidos', 'Contact value is not valid', {
        problems: ['invalid:contact_email'],
        customer_message: CONTACT_EMAIL_INVALID_ES,
        next_step:
          'Say customer_message word for word, then call send_contact_code with the corrected value.',
      });
    if (this.emailVerified(conv, email))
      return { status: 'already_verified', channel: 'email', email_masked: maskEmail(email) };
    const mine = this.contactCodes.filter((c) => c.conversation === conv);
    if (mine.length >= SIM_CODES_PER_CONVERSATION)
      throw copyError('contact_code_rate_limited', {}, CONTACT_CODE_RATE_LIMITED_ES);
    if (this.codeDeliveryFails) throw copyError('contact_code_send_failed', {}, CONTACT_CODE_SEND_FAILED_ES);
    for (const c of mine) c.superseded = true;
    // Deterministic fake code (never returned by a tool): 6 digits.
    const code = String(100000 + (((this.contactCodes.length + 1) * 734_591) % 900000));
    this.contactCodes.push({
      conversation: conv,
      email,
      code,
      attempts: 0,
      expired: false,
      superseded: false,
    });
    this.opts.onContactCode?.(maskEmail(email), code);
    return {
      status: 'code_sent',
      channel: 'email',
      email_masked: maskEmail(email),
      expires_in_minutes: 10,
      customer_message: EMAIL_CODE_SENT_ES,
      next_step: 'Say customer_message word for word and WAIT for the customer to type the 6 digits.',
    };
  }

  private verifyContactCode(conv: string, a: Record<string, unknown>): Record<string, unknown> {
    const pending = this.contactCodes.filter((c) => c.conversation === conv && !c.superseded).at(-1);
    if (!pending) throw copyError('contact_code_not_requested', {}, CONTACT_CODE_NOT_REQUESTED_ES);
    if (pending.expired) throw copyError('contact_code_expired', {}, CONTACT_CODE_EXPIRED_ES);
    if (pending.attempts >= SIM_CODE_MAX_ATTEMPTS)
      throw copyError('contact_code_attempts_exceeded', { locked: false }, CONTACT_CODE_ATTEMPTS_ES);
    pending.attempts++;
    const typed = typeof a.code === 'string' ? a.code.replace(/[\s-]/g, '') : '';
    if (typed !== pending.code) {
      if (pending.attempts >= SIM_CODE_MAX_ATTEMPTS)
        throw copyError('contact_code_attempts_exceeded', { locked: false }, CONTACT_CODE_ATTEMPTS_ES);
      throw copyError(
        'contact_code_invalid',
        { attempts_left: SIM_CODE_MAX_ATTEMPTS - pending.attempts },
        CONTACT_CODE_INVALID_ES,
      );
    }
    pending.superseded = true;
    const set = this.verifiedEmails.get(conv) ?? new Set<string>();
    set.add(pending.email);
    this.verifiedEmails.set(conv, set);
    return { status: 'verified', channel: 'email', customer_message: EMAIL_VERIFIED_ES };
  }

  /** Test helper: tool names called on the platform, in order (optionally for one role). */
  toolOrder(role?: LlmRole): string[] {
    return this.calls.filter((c) => !role || c.role === role).map((c) => c.tool);
  }

  /** Test/demo helper: what the channel bridge does when a verified customer message arrives. */
  simulateInbound(
    threadId: string,
    leadId: string,
    text: string | null,
    o: { type?: string; channel?: string } = {},
  ): SimThread {
    this.leads.add(leadId);
    let t = this.threads.get(threadId);
    if (!t) {
      t = {
        thread_id: threadId,
        lead_id: leadId,
        channel: o.channel ?? 'whatsapp',
        messages: [],
        work_item_id: null,
      };
      this.threads.set(threadId, t);
    }
    t.messages.push({
      at: this.nowIso(),
      direction: 'inbound',
      text,
      type: o.type ?? 'text',
      verified: true,
    });
    t.work_item_id ??= this.id('wi');
    return t;
  }

  private lastInbound(t: SimThread): SimMessage | undefined {
    return t.messages.filter((m) => m.direction === 'inbound').at(-1);
  }

  private windowOf(t: SimThread) {
    const last = this.lastInbound(t);
    const expires = last ? new Date(new Date(last.at).getTime() + WINDOW_MS).toISOString() : null;
    const open = !!expires && new Date(this.nowIso()).getTime() < new Date(expires).getTime();
    return { open, last_inbound_at: last?.at ?? null, expires_at: expires };
  }

  private pendingItems(limit: number) {
    return [...this.threads.values()]
      .filter((t) => t.work_item_id)
      .map((t) => {
        const w = this.windowOf(t);
        const lastOut = t.messages.map((m) => m.direction).lastIndexOf('outbound');
        const pending = t.messages.slice(lastOut + 1).filter((m) => m.direction === 'inbound');
        return {
          work_item_id: t.work_item_id!,
          channel: t.channel,
          lead_id: t.lead_id,
          thread_id: t.thread_id,
          pending_count: pending.length,
          last_message_type: pending.at(-1)?.type ?? 'text',
          last_inbound_at: w.last_inbound_at,
          window_open: w.open,
          window_expires_at: w.expires_at,
        };
      })
      .sort((a, b) => String(a.last_inbound_at).localeCompare(String(b.last_inbound_at)))
      .slice(0, limit);
  }

  private handle(
    role: LlmRole,
    tool: string,
    a: Record<string, unknown>,
    cid: string | null = null,
  ): unknown {
    const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
    const conv = () => this.conversationKey(role, str('lead_id'), cid);
    if (
      this.opts.strictLeads &&
      ['get_lead', 'upsert_lead', 'log_interaction', 'create_quote', 'schedule_follow_up'].includes(tool) &&
      str('lead_id') &&
      !this.leads.has(str('lead_id'))
    )
      throw new SimToolError('not_found', 'Lead not found');
    switch (tool) {
      case 'get_lead':
        return {
          lead_id: str('lead_id'),
          stage: 'contacted',
          locale: 'es',
          consents: { marketing: false, transactional: true },
          orders: [],
        };
      case 'schedule_follow_up':
        return { follow_up_id: this.id('fu'), due_at: new Date(str('due_at')).toISOString() };
      case 'upsert_lead': {
        const lead = str('lead_id') || this.id('lead');
        this.leads.add(lead);
        return { lead_id: lead, created: !a.lead_id, stage: 'new' };
      }
      case 'search_knowledge':
        return {
          confirmed: true,
          confidence: 0.9,
          fragments: [
            {
              doc_id: 'faq-compra',
              version: 1,
              text: 'La compra se hace con cotización, aceptación de condiciones y pago por QR (dato simulado).',
            },
          ],
          use_tools_for: [],
        };
      case 'get_policy':
        return {
          confirmed: true,
          policy_key: str('policy_key'),
          version: 1,
          text: 'Política simulada: la cotización vence en 24 horas.',
        };
      case 'get_prices':
        return {
          product_type: str('product_type'),
          indicative: true,
          items: [
            {
              sku: 'demo-starter',
              unit_amount_minor: SAMPLE_UNIT_MINOR,
              currency: 'BOB',
              display: display(SAMPLE_UNIT_MINOR),
              per: 'usuario/mes',
            },
          ],
          note: 'Precios simulados. Solo la cotización es vinculante.',
        };
      case 'check_eligibility': {
        // Same strict input as the platform's workspace product: product_type slug, facts = { domain }.
        const facts = (a.facts ?? {}) as Record<string, unknown>;
        const keys = Object.keys(facts);
        const domainOk =
          typeof facts.domain === 'string' &&
          /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(facts.domain);
        if (str('product_type') !== 'workspace' || keys.length !== 1 || !domainOk)
          throw new SimToolError('invalid_input', 'Invalid product facts');
        if (this.googleMx(facts.domain))
          return {
            eligible: false,
            reasons: ['google_mx_manual_review', 'google_mx_detected'],
            details: {
              customer_message: GOOGLE_MX_MANUAL_REVIEW_ES,
              next_step: ERROR_FALLBACKS.google_mx_manual_review!.next_step,
            },
          };
        return { eligible: true, reasons: [] };
      }
      case 'create_quote': {
        // Like the platform: eligibility (Google MX) first, then the contact gate, before anything is written.
        const facts = (a.facts ?? {}) as Record<string, unknown>;
        if (this.googleMx(facts.domain))
          throw copyError(
            'google_mx_manual_review',
            { reasons: ['google_mx_manual_review', 'google_mx_detected'] },
            GOOGLE_MX_MANUAL_REVIEW_ES,
          );
        if (this.gateOn() && !this.verifiedEmails.get(conv())?.size)
          throw copyError('email_not_verified', { required: 'contact_email' }, EMAIL_VERIFICATION_REQUEST_ES);
        const qty = typeof a.quantity === 'number' ? a.quantity : 1;
        const amount = SAMPLE_UNIT_MINOR * qty;
        const order = this.id('ord');
        const quote = this.id('quo');
        this.orders.set(order, {
          order_id: order,
          lead_id: str('lead_id'),
          state: 'quoted',
          paid: false,
          active: false,
          quote_id: quote,
          quantity: qty,
        });
        return {
          order_id: order,
          order_state: 'quoted',
          quote: {
            quote_id: quote,
            amount_minor: amount,
            currency: 'BOB',
            display: display(amount),
            valid_until: '2026-12-31T23:59:00Z',
            policies_to_disclose: [],
          },
        };
      }
      case 'get_quote':
        return {
          quote_id: str('quote_id'),
          amount_minor: SAMPLE_UNIT_MINOR,
          currency: 'BOB',
          display: display(SAMPLE_UNIT_MINOR),
          expired: false,
        };
      case 'confirm_provisioning_data': {
        const o = this.orders.get(str('order_id'));
        if (!o) throw new SimToolError('not_found', 'Order not found');
        const values = (a.values ?? {}) as Record<string, string>;
        const readBack = (a.read_back_values ?? {}) as Record<string, string>;
        const missing = ADMIN_FIELDS.map(([k]) => k).filter((k) => !values[k]?.trim());
        if (missing.length) throw adminDataMissing(missing);
        const problems: string[] = [];
        if (!values.adminEmail!.toLowerCase().endsWith(`@${values.domain ?? ''}`.toLowerCase()))
          problems.push('admin_email_must_belong_to_domain');
        if (Object.entries(values).some(([k, v]) => readBack[k] !== v)) problems.push('readback_mismatch');
        if (problems.length)
          throw new SimToolError('invalid_input', 'Invalid provisioning data', { problems });
        o.admin = {
          email: values.adminEmail!,
          firstName: values.adminFirstName!,
          lastName: values.adminLastName!,
        };
        return { ok: true, order_id: o.order_id, confirmed: true };
      }
      case 'issue_charge': {
        const o = [...this.orders.values()].find((x) => x.quote_id === str('quote_id'));
        if (!o) throw new SimToolError('not_found', 'Quote not found');
        if (!o.admin) throw adminDataMissing(ADMIN_FIELDS.map(([k]) => k));
        // Like the platform: the last pre-QR check, only for the first QR of the quote; nothing is charged.
        if (this.opts.discountStep !== false && o.state !== 'charge_issued' && !o.discountStep)
          throw new SimToolError(
            'discount_step_required',
            'The discount-code question was not settled for this quote; QR not issued (nothing was charged)',
            {
              charged: false,
              discount_step: 'pending',
              customer_message: DISCOUNT_CODE_QUESTION,
              next_step:
                'Say customer_message word for word as its own message and WAIT for the answer (do not call ' +
                'issue_charge in this turn). If the customer says no or wants to continue without a code: ' +
                `decline_discount_code (quote_id ${o.quote_id}), then issue_charge with the same quote_id. If the ` +
                `customer gives a code: apply_discount_code (quote_id ${o.quote_id}, code exactly as given), then ` +
                'issue_charge with the same quote_id. Never suggest a code. Do not open a case or escalate because ' +
                'of this.',
            },
          );
        o.state = 'charge_issued';
        return {
          status: 'charge_issued',
          charge: {
            status: 'qr_issued',
            display: display(SAMPLE_UNIT_MINOR),
            qr_page_url: 'https://qr.example.invalid/sim',
          },
        };
      }
      case 'get_order_status':
      case 'get_order': {
        const o = this.orders.get(str('order_id'));
        if (!o) throw new Error('Order not found');
        return {
          order_id: o.order_id,
          state: o.state,
          paid: o.paid,
          active: o.active,
          quote: { quote_id: o.quote_id, display: display(SAMPLE_UNIT_MINOR) },
        };
      }
      case 'get_billing_details':
        return { order_id: str('order_id'), billing: null };
      case 'accept_quote_terms': {
        const o =
          this.orders.get(str('order_id')) ??
          [...this.orders.values()].find((x) => x.quote_id === str('quote_id'));
        if (!o) throw new SimToolError('not_found', 'Quote not found');
        o.termsAccepted = true;
        return { ok: true, order_id: o.order_id, quote_id: o.quote_id, accepted: true };
      }
      case 'set_billing_details': {
        const sinFactura = a.invoice_requested === false;
        if (this.gateOn() && str('invoice_email') && !this.emailVerified(conv(), str('invoice_email')))
          throw copyError('email_not_verified', { field: 'invoice_email' }, EMAIL_NOT_VERIFIED_ES);
        // Like the platform: a redaction marker is never a document number.
        if (!sinFactura && /\[[A-Z_]+\]/.test(str('document_number')))
          throw new SimToolError('nit_invalid', 'Document number is a redaction marker');
        if (!sinFactura && (!str('document_number') || !str('legal_name')))
          throw new SimToolError('datos_facturacion_incompletos');
        const o = this.orders.get(str('order_id'));
        if (o)
          o.billing = sinFactura
            ? { invoice: false }
            : { invoice: true, documentNumber: str('document_number'), legalName: str('legal_name') };
        return { ok: true, order_id: str('order_id'), sin_factura: sinFactura };
      }
      case 'accept_activation_notice': {
        const o = this.orders.get(str('order_id'));
        return {
          ok: true,
          order_id: str('order_id'),
          accepted: a.accepted === true,
          ...(o ? { discount_step: o.discountStep ?? 'pending', next_step: discountNextStep(o) } : {}),
        };
      }
      case 'apply_discount_code':
      case 'remove_discount_code':
      case 'decline_discount_code':
        return this.discountCode(tool, str('quote_id'), str('code'));
      case 'set_contact_details': {
        if (!str('contact_email')) throw new SimToolError('datos_contacto_faltantes');
        const o = this.orders.get(str('order_id'));
        // The e-mail must be verified in the conversation of the order's lead; a typed mobile cannot be verified
        // here (phone_verification_unavailable); the WhatsApp number of the conversation needs no code.
        const key = this.conversationKey(role, o?.lead_id ?? '', cid);
        if (this.gateOn() && !this.emailVerified(key, str('contact_email')))
          throw copyError('email_not_verified', { field: 'contact_email' }, EMAIL_NOT_VERIFIED_ES);
        if (str('contact_phone'))
          throw copyError('phone_verification_unavailable', {}, PHONE_VERIFICATION_UNAVAILABLE_ES);
        const phoneSource = a.use_whatsapp_number === true ? 'whatsapp' : null;
        if (o) {
          o.contactEmail = str('contact_email');
          o.phoneSource = phoneSource;
        }
        return {
          status: 'saved',
          contact: { email_masked: maskEmail(str('contact_email')), phone_source: phoneSource },
          ...(o ? { discount_step: o.discountStep ?? 'pending', next_step: discountNextStep(o) } : {}),
        };
      }
      case 'send_contact_code':
        return this.sendContactCode(conv(), a);
      case 'verify_contact_code':
        return this.verifyContactCode(conv(), a);
      case 'record_conversation_outcome':
        this.outcomes.push({ ...a });
        return { ok: true, recorded: true };
      case 'open_case':
        return {
          case_id: this.id('case'),
          status: 'open',
          escalated: ['billing', 'refund_request', 'legal'].includes(str('category')),
        };
      case 'update_case':
        return { case_id: str('case_id'), status: str('case_status') || 'open' };
      case 'escalate_to_human': {
        const t = { task_id: this.id('task'), reason: str('reason'), role };
        this.boardTasks.push(t);
        return { task_id: t.task_id, status: 'open' };
      }
      case 'send_message':
        return this.sendMessage(role, a);
      case 'get_funnel_stats':
        return { days: a.days ?? 7, leads: 12, quotes: 5, paid: 2, active: 2, simulated: true };
      case 'get_conversation_stats':
        return { days: a.days ?? 7, total: 20, resolved: 15, escalated: 3, simulated: true };
      case 'report_unanswered_question': {
        const question_id = this.id('uq');
        const question = redactText(str('question'));
        this.unansweredQuestions.push({
          question_id,
          question,
          ...(a.intent ? { intent: str('intent') } : {}),
          ...(a.locale ? { locale: str('locale') } : {}),
          ...(a.channel ? { channel: str('channel') } : {}),
        });
        return { question_id, occurrences: 1, stored_text: question, redacted: question !== a.question };
      }
      case 'list_unanswered_questions':
        return {
          count: 1,
          items: [{ question: '¿Puedo migrar mi correo actual? (simulado)', occurrences: 3 }],
        };
      case 'list_abandoned_quotes':
        return { count: 0, items: [] };
      case 'list_board_tasks':
        return this.boardTasks.map((t) => ({ task_id: t.task_id, kind: 'escalation', reason: t.reason }));
      case 'get_ledger_summary':
        return { totals: [], simulated: true };
      case 'get_settlement_info':
        return { latest: null, simulated: true };
      case 'list_pending_conversations': {
        if (!this.channelEnabled) return { channel_enabled: false, items: [] };
        const limit = typeof a.limit === 'number' ? Math.min(Math.max(a.limit, 1), 100) : 20;
        return { channel_enabled: true, items: this.pendingItems(limit) };
      }
      case 'read_conversation': {
        const t = this.threads.get(str('thread_id'));
        if (!t) throw new Error('Thread not found');
        const w = this.windowOf(t);
        return {
          thread_id: t.thread_id,
          lead_id: t.lead_id,
          channel: t.channel,
          initiated_by: 'customer',
          window: { ...w, free_text_allowed: w.open },
          open_work_item_id: t.work_item_id,
          messages: t.messages.map((m) => ({
            ...m,
            ...(m.direction === 'outbound' ? { delivery_status: 'sent' } : {}),
          })),
        };
      }
      case 'create_handoff_link': {
        const t = this.threads.get(str('thread_id'));
        if (!t) throw new SimToolError('not_found', 'Thread not found');
        if (t.channel !== 'whatsapp') throw new SimToolError('not_whatsapp_thread');
        const now = new Date(this.nowIso());
        const lastDay = this.handoffs.filter(
          (h) =>
            h.thread_id === t.thread_id && now.getTime() - new Date(h.created_at).getTime() < HANDOFF_TTL_MS,
        );
        if (lastDay.length >= HANDOFF_MAX_PER_DAY) throw new SimToolError('rate_limited');
        // A new link revokes the previous unused one.
        for (const h of lastDay) if (h.status === 'active') h.status = 'revoked';
        const n = ++this.seq;
        const h: SimHandoff = {
          handoff_id: `hof_sim-${n}`,
          thread_id: t.thread_id,
          reason: str('reason'),
          url: `https://www.oliveratech.com/?h=sim-handoff-${n}`,
          created_at: now.toISOString(),
          expires_at: new Date(now.getTime() + HANDOFF_TTL_MS).toISOString(),
          status: 'active',
        };
        this.handoffs.push(h);
        return { handoff_id: h.handoff_id, url: h.url, expires_at: h.expires_at };
      }
      case 'get_channel_usage':
        return { ...this.channelUsage, ...(a.month ? { month: a.month } : {}) };
      case 'get_acquisition_funnel': {
        const days = typeof a.days === 'number' ? a.days : 7;
        return typeof this.acquisition === 'function' ? this.acquisition(days) : this.acquisition;
      }
      case 'mark_conversation_handled': {
        const t = [...this.threads.values()].find((x) => x.work_item_id === str('work_item_id'));
        if (!t) throw new Error('Work item not found or already handled');
        t.work_item_id = null;
        this.handled.push({ work_item_id: str('work_item_id'), note: str('note') });
        return { work_item_id: str('work_item_id'), status: 'handled' };
      }
      default:
        return { ok: true, simulated: true };
    }
  }

  /**
   * Discount codes (fake, no amounts change): apply accepts only SimOptions.discountCodes, each once; apply, remove
   * and decline settle the discount question of the quote, like the platform. Codes apply before the QR only.
   */
  private discountCode(tool: string, quoteId: string, code: string): Record<string, unknown> {
    const o = [...this.orders.values()].find((x) => x.quote_id === quoteId);
    if (!o) throw new SimToolError('not_found', 'Quote not found');
    const base = { quote_id: o.quote_id, order_id: o.order_id };
    const issued = o.state !== 'quoted';
    if (tool === 'decline_discount_code') {
      if (o.discountStep === 'applied' || issued)
        return {
          declined: false,
          ...base,
          discount_step: o.discountStep ?? 'declined',
          next_step: discountNextStep(o),
        };
      o.discountStep = 'declined';
      return {
        declined: true,
        ...base,
        discount_step: 'declined',
        next_step: `Call issue_charge with the same quote_id (${o.quote_id}) now. Do not ask about a code again.`,
      };
    }
    if (issued) throw new SimToolError('discount_code_charge_already_issued');
    if (tool === 'remove_discount_code') {
      const removed = o.discountStep === 'applied';
      if (removed) this.usedDiscountCodes.delete(o.order_id);
      o.discountStep = 'declined';
      return { removed, ...base, discount_step: 'declined', next_step: discountNextStep(o) };
    }
    const wanted = normalizeCode(code);
    const known = (this.opts.discountCodes ?? []).some((c) => normalizeCode(c) === wanted);
    const usedElsewhere = [...this.usedDiscountCodes].some(([ord, c]) => ord !== o.order_id && c === wanted);
    if (!wanted || !known || usedElsewhere)
      throw new SimToolError('discount_code_invalid', 'Discount code not valid', {
        customer_message: SIM_DISCOUNT_INVALID_ES,
        next_step:
          'Say customer_message word for word. If the customer types the code again, call apply_discount_code ' +
          'again; if they have no other code or want to continue without one, call decline_discount_code (same ' +
          'quote_id) and then issue_charge. Never suggest, guess or invent a code. Never open a case or escalate.',
      });
    this.usedDiscountCodes.set(o.order_id, wanted);
    o.discountStep = 'applied';
    return {
      applied: true,
      ...base,
      discount_step: 'applied',
      next_step: 'Send the updated quote_summary, then call issue_charge with the same quote_id.',
    };
  }

  /**
   * Like the platform's send policy: auto inside an inbound thread and for known transactional templates
   * (content rendered here, from the order); on WhatsApp a free-text body with price-like amounts is held
   * (free_text_contains_amounts) and never delivered. `delivered` is true only when the message went out.
   */
  private sendMessage(role: LlmRole, a: Record<string, unknown>): Record<string, unknown> {
    const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
    const kind = str('kind');
    const thread = this.threads.get(str('thread_id'));
    const template = str('template_id');
    let text = str('body');
    if (kind === 'transactional') {
      if (!(TEMPLATES as readonly string[]).includes(template))
        throw new SimToolError('invalid_input', 'Unknown or missing template_id', {
          next_step: `use one of: ${TEMPLATES.join(', ')}`,
        });
      const o = this.orders.get(str('order_id'));
      if (!o) throw new SimToolError('not_found', 'Order not found', { next_step: 'create_quote_first' });
      if (template === 'charge_qr_link' && o.state !== 'charge_issued')
        throw new SimToolError('invalid_state', 'No charge issued for this order', {
          next_step: 'issue_charge_first',
        });
      const total = display(SAMPLE_UNIT_MINOR * (o.quantity ?? 1));
      text =
        template === 'quote_summary'
          ? `Resumen de tu cotización: ${o.quantity ?? 1} usuario(s), total ${total}. Válida hasta 31/12/2026.`
          : template === 'charge_qr_link'
            ? `Tu QR de pago (${total}): https://qr.example.invalid/sim`
            : `Detalle de tu pedido ${o.order_id}.`;
    }
    const auto = (kind === 'reply' && !!a.thread_id) || kind === 'transactional';
    let band = auto && a.declares_new_condition !== true ? 'auto' : 'draft_for_approval';
    let reason: string | null = null;
    if (band === 'auto' && kind === 'reply' && thread?.channel === 'whatsapp' && AMOUNT_RE.test(text)) {
      band = 'draft_for_approval';
      reason = 'free_text_contains_amounts';
    }
    const m = { message_id: this.id('msg'), band, kind, role };
    this.outbox.push(m);
    if (reason && thread) this.held.push({ thread_id: thread.thread_id, reason, role });
    if (thread && band === 'auto')
      thread.messages.push({ at: this.nowIso(), direction: 'outbound', text, type: 'text' });
    return {
      messageId: m.message_id,
      band,
      status: band === 'auto' ? 'approved' : 'pending_approval',
      delivered: band === 'auto',
      ...(reason
        ? {
            reason,
            next_step:
              'Do not resend amounts as free text: send the quote with kind=transactional, template_id=quote_summary and order_id.',
          }
        : {}),
    };
  }

  private buildServer(role: LlmRole, cid: string | null): McpServer {
    const server = new McpServer({ name: 'oliveratech-platform-sim', version: '0.1.0' });
    const omit = new Set(this.opts.omitTools ?? []);
    const names = (this.opts.strictRoles === false ? ALL_TOOLS : ROLE_TOOLS[role]).filter(
      (n) => !omit.has(n),
    );
    for (const name of names) {
      const shape = SHAPES[name];
      const strict = name === 'schedule_follow_up' || name === 'report_unanswered_question';
      const inputSchema = shape ? (strict ? z.strictObject(shape) : z.object(shape).passthrough()) : loose;
      server.registerTool(name, { description: `[simulado] ${name}`, inputSchema }, async (args: unknown) => {
        const a = (args ?? {}) as Record<string, unknown>;
        // The public call history must be as safe as the stored question.
        const recorded =
          name === 'report_unanswered_question' ? { ...a, question: redactText(String(a.question)) } : a;
        this.calls.push({ role, tool: name, args: recorded });
        let result:
          | { ok: true; data: unknown }
          | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };
        try {
          result = { ok: true, data: this.handle(role, name, a, cid) };
        } catch (e) {
          const code = e instanceof SimToolError ? e.code : 'not_found';
          const details = e instanceof SimToolError ? e.details : undefined;
          result = {
            ok: false,
            error: { code, message: (e as Error).message, ...(details ? { details } : {}) },
          };
        }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
          isError: !result.ok,
        };
      });
    }
    return server;
  }

  /** Web-standard request handler (POST /mcp). Used in-process by tests and by the local HTTP server. */
  async handleRequest(req: Request): Promise<Response> {
    const m = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '');
    const role = m ? this.roleByToken.get(m[1]!) : undefined;
    if (!role) return new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 });
    if (req.method !== 'POST')
      return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405 });
    // Validated like the platform (WEB_CID_RE); anything else is ignored.
    const header = req.headers.get('x-correlation-id');
    const cid = header && /^[A-Za-z0-9_-]{8,64}$/.test(header) ? header : null;
    this.correlationIds.push({ role, value: header });
    const server = this.buildServer(role, cid);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      void server.close();
    }
  }

  /** fetch-compatible function routing MCP client requests to this in-process server (no network). */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    this.handleRequest(new Request(input, init));
}
