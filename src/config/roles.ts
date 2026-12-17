/**
 * Client-side mirror of the platform's per-role tool allow-list (oliveratech-platform
 * `src/mcp/roles.ts`, v0.1 plus the messaging work queue tools and, from platform v0.3, the WhatsApp → web
 * handoff (`create_handoff_link`), channel-usage metrics (`get_channel_usage`) and, for marketing and ceo,
 * the read-only UTM attribution `get_acquisition_funnel`; for sales, the billing details and pending-balance
 * activation notice tools `get_billing_details`, `set_billing_details` and `accept_activation_notice`; and, from
 * the contact-verification release (14 Dec 2026), `send_contact_code` / `verify_contact_code` for sales; and, from the
 * discount-code release (16 Dec 2026), `apply_discount_code` / `remove_discount_code` for sales, plus
 * `decline_discount_code` from the discount-question gate (17 Dec 2026)).
 * Defense in depth: the platform remains
 * the authority (it only lists and executes the tools of the role bound to each bearer token); this
 * copy makes sure an agent never even
 * sees a tool outside its role if the server were misconfigured or a token were swapped.
 *
 * Keep it in sync with the platform. A test pins the exact lists. A tool listed here but not served by an
 * older platform is simply absent from the connection (see `RoleConnection.toolNames`).
 */
export const LLM_ROLES = [
  'attention',
  'sales',
  'support',
  'marketing',
  'finance_supervisor',
  'ceo',
  'qa',
] as const;
export type LlmRole = (typeof LLM_ROLES)[number];

/**
 * `channel_gateway` exists on the platform but is NOT an LLM agent: it is the deterministic channel
 * bridge (messaging webhook / web chat and voice receiver) that logs verified inbound messages and
 * opt-ins. This orchestrator never builds an agent for it.
 */
export const NON_LLM_ROLES = ['channel_gateway'] as const;

/** Roles that talk to customers (customer path). The rest are supervisory, run by scheduled jobs. */
export const CUSTOMER_PATH_ROLES = ['attention', 'sales', 'support'] as const satisfies readonly LlmRole[];
export const SUPERVISORY_ROLES = [
  'ceo',
  'finance_supervisor',
  'marketing',
  'qa',
] as const satisfies readonly LlmRole[];

const CUSTOMER_FACING_READ = [
  'get_lead',
  'search_knowledge',
  'get_policy',
  'get_prices',
  'get_order_status',
] as const;

export const ROLE_TOOLS: Readonly<Record<LlmRole, readonly string[]>> = {
  attention: [
    ...CUSTOMER_FACING_READ,
    'upsert_lead',
    'record_consent',
    'log_interaction',
    'schedule_follow_up',
    'check_eligibility',
    'open_case',
    'escalate_to_human',
    'send_message',
    'record_conversation_outcome',
    'report_unanswered_question',
    // WhatsApp → web handoff (platform v0.3, WhatsApp threads only). Optional: older platforms do not list it.
    'create_handoff_link',
    // Messaging work queue (conversation:read / conversation:write). Called by the worker's CODE
    // (RoleConnection.call), not something the model has to do.
    'list_pending_conversations',
    'read_conversation',
    'mark_conversation_handled',
  ],
  sales: [
    ...CUSTOMER_FACING_READ,
    'upsert_lead',
    'record_consent',
    'move_lead_stage',
    'log_interaction',
    'schedule_follow_up',
    'check_eligibility',
    'create_quote',
    'get_quote',
    'accept_quote_terms',
    'issue_charge',
    'confirm_provisioning_data',
    // Billing details (NIT/CI + razón social, or no invoice) and the pending-balance activation notice.
    'get_billing_details',
    'set_billing_details',
    'accept_activation_notice',
    // Contact e-mail (required while OT_WA_REQUIRE_CONTACT_EMAIL=true) + confirmed WhatsApp number, before the QR.
    'set_contact_details',
    // Contact verification (platform capability contact:verify): every e-mail is proven by a 6-digit code before
    // create_quote / set_contact_details / an invoice e-mail. Sales verifies AND quotes, so the proof (bound by the
    // platform to this agent identity + the lead) is found by the later calls of the same conversation.
    'send_contact_code',
    'verify_contact_code',
    // One-time discount codes (platform, 16 Dec 2026): asked right before issue_charge (capability discount:apply).
    // decline_discount_code (17 Dec 2026) records the customer's «no»: an agent's issue_charge refuses the first QR
    // of a quote (discount_step_required) until apply / remove / decline settled the question.
    'apply_discount_code',
    'remove_discount_code',
    'decline_discount_code',
    'escalate_to_human',
    'send_message',
    'list_abandoned_quotes',
    'record_conversation_outcome',
    'report_unanswered_question',
    'create_handoff_link',
  ],
  support: [
    ...CUSTOMER_FACING_READ,
    'get_order',
    'log_interaction',
    'schedule_follow_up',
    'confirm_provisioning_data',
    'open_case',
    'update_case',
    'escalate_to_human',
    'send_message',
    'list_unanswered_questions',
    'get_conversation_stats',
    'record_conversation_outcome',
    'report_unanswered_question',
    'create_handoff_link',
  ],
  marketing: [
    'get_lead',
    'search_knowledge',
    'get_policy',
    'get_prices',
    'upsert_lead',
    'record_consent',
    'log_interaction',
    'send_message',
    'get_funnel_stats',
    'list_unanswered_questions',
    'get_conversation_stats',
    'get_acquisition_funnel',
  ],
  finance_supervisor: [
    'get_order',
    'get_order_status',
    'get_quote',
    'get_ledger_summary',
    'get_settlement_info',
    'list_board_tasks',
    'escalate_to_human',
    'get_funnel_stats',
    'list_abandoned_quotes',
    'get_channel_usage',
  ],
  ceo: [
    'get_order',
    'get_order_status',
    'get_quote',
    'get_ledger_summary',
    'list_board_tasks',
    'search_knowledge',
    'get_policy',
    'get_prices',
    'escalate_to_human',
    'get_funnel_stats',
    'list_abandoned_quotes',
    'list_unanswered_questions',
    'get_conversation_stats',
    'get_channel_usage',
    'get_acquisition_funnel',
  ],
  qa: [
    'search_knowledge',
    'get_policy',
    'get_prices',
    'get_quote',
    'get_order_status',
    'list_unanswered_questions',
    'get_conversation_stats',
    'get_channel_usage',
  ],
};

/**
 * Allowed for the role but called only by CODE (the worker, through `RoleConnection.call`): never
 * offered to the model. Raw queue payloads (customer messages, ids) stay out of the prompt, and only the
 * worker decides when a work item is handled (after the reply was delivered).
 */
export const CODE_ONLY_TOOLS: readonly string[] = [
  'list_pending_conversations',
  'read_conversation',
  'mark_conversation_handled',
];

export function isToolAllowedForRole(role: LlmRole, tool: string): boolean {
  return ROLE_TOOLS[role].includes(tool);
}

export function isLlmRole(value: string): value is LlmRole {
  return (LLM_ROLES as readonly string[]).includes(value);
}

/**
 * Tool names that would mean "spend on ads". None exist on the platform today; the pattern exists so
 * that, if one ever appears, the ad-spend cap (default 0) blocks it before it reaches the server.
 */
export const AD_TOOL_NAME_RE =
  /(^|_)(ads?|adwords|campaigns?|boost|sponsor\w*|promot\w*|paid_media|ad_spend)(_|$)/i;
