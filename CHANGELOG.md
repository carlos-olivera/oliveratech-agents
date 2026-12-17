# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/);
versioning: [SemVer](https://semver.org/).

## [Unreleased]

Preparation for a public repository. Production behaviour is unchanged when the deployment sets the new
variables below (budgets and ad policy now come from the environment). Also the companion change of the
platform's contact verification and Google MX manual review (14 Dec 2026): deploy it with that platform release.

### Added

- Contact verification (platform rule of 14 Dec 2026: an e-mail is always verified by a one-time code; only the
  WhatsApp number of a WhatsApp conversation is not). `sales` gets `send_contact_code` and `verify_contact_code`
  and asks for the customer's e-mail, sends the code and verifies what the customer typed BEFORE `create_quote`;
  `set_contact_details` uses that same verified e-mail with `use_whatsapp_number=true`; a different typed mobile
  continues with the e-mail only (`phone_verification_unavailable`). If the code does not arrive the agent offers to
  correct the e-mail or resend it, within the platform's limits.
- Tool input guardrail `contact_code_typed_by_customer`: `verify_contact_code` only submits a 6-digit code the
  customer typed in that turn (the platform never returns the code). While a code is pending, «123 456» is joined
  before data minimization so the model sees it.
- Fallback customer copy (`src/agents/contact-copy.ts`, neutral Spanish with tú) filled in by the MCP wrapper when
  an error of `email_not_verified`, `phone_not_verified`, `phone_verification_unavailable`,
  `email_verification_unavailable`, `contact_code_*` or `google_mx_manual_review` arrives without
  `details.customer_message`; the platform's copy always wins.
- Simulator: `send_contact_code` / `verify_contact_code` with the conversation-bound gate (`create_quote` answers
  `email_not_verified` until verified; `set_contact_details` / `invoice_email` only verified e-mails), codes readable
  by tests only (`lastContactCode`), expiry, wrong-code attempts, resend limit, delivery failure, Google MX domains
  (`SIM_GOOGLE_MX_DOMAIN`) and `simulatePayment`. `contactVerification: false` simulates an older platform.
- Ad policy from the environment: `OT_AD_PERMANENT_CAP_USD` and `OT_AD_TRANCHE1_USD` (default 0: nothing can
  be spent) and an optional zod-validated `OT_AD_POLICY_JSON` override for the guardian thresholds and the
  end-of-cycle decision rules. `OT_AD_SPEND_CAP_USD` still only lowers the permanent cap.
- `OT_OWNER_NAME` / `OT_OWNER_BIO` (optional) sign outreach and the authority post; unset, the drafts keep
  `{{tu_nombre}}` / `{{tu_bio}}` placeholders (a lint warning, never an error).
- English README, `README.es.md`, `CONTRIBUTING.md` / `CONTRIBUTING.es.md`.
- One-time discount codes (platform, 16 Dec 2026): `sales` gets `apply_discount_code` / `remove_discount_code` (no
  human approval per call). New sales step 9b, after the contact and right before `issue_charge`: the agent asks
  «¿Tienes un código de descuento?» in its normal reply; with a code it calls `apply_discount_code` with exactly what
  the customer typed, and on `applied=true` resends the `quote_summary` template (no amounts in free text) and goes on
  to the QR; `discount_code_*` errors are relayed with the platform's `customer_message`. Never suggests or invents a
  code and never escalates for this.
- Discount question gate (platform, 17 Dec 2026; deploy with that platform release): `sales` gets
  `decline_discount_code` (no human approval per call). A local WhatsApp end-to-end run showed the agent calling
  `issue_charge` right after `set_contact_details` in the same turn, skipping step 9b. Now the platform refuses the
  first QR of a quote with `discount_step_required` (nothing charged) until `apply_discount_code`,
  `remove_discount_code` or `decline_discount_code` settled the question. The error reaches the model as a normal
  tool error (no escalation, no code fallback). The agent says `details.customer_message` («¿Tienes un código de
  descuento?») word for word, waits for the answer and follows `details.next_step`.
- Simulator: the same gate (`discountStep: false` simulates an older platform), `apply_discount_code` /
  `remove_discount_code` / `decline_discount_code` settling it (fake one-time codes from `discountCodes`, none by
  default), and `discount_step` + `next_step` in the `set_contact_details` / `accept_activation_notice` results.

### Changed

- Sales step 6 (terms, owner request of 17 Dec 2026): instead of summarizing each policy of `policies_to_disclose`,
  the agent writes the fixed message `TERMS_LINKS_MESSAGE_ES` (`src/agents/terms-copy.ts`) word for word, in the same
  reply as the quote-summary notice: the links to Olivera Tech's service conditions and to the Google Workspace
  terms, and «¿Aceptas nuestras condiciones del servicio para continuar?». Only after an explicit yes it calls
  `accept_quote_terms` echoing `policies_to_disclose` exactly, as before; questions about the terms are still
  answered with `get_policy` / `search_knowledge`. No filter change was needed: the message passes the output
  guardrails, the `send_message` input check and the approval policy (worker reply and agent `send_message`), and its
  links are not handoff links (tests in `test/terms-links.test.ts`; the WhatsApp end-to-end flow now uses it).
- Sales step 9b (discount question gate, 17 Dec 2026): the agent asks «¿Tienes un código de descuento?» as its
  own message after recording the contact and waits; it never calls `issue_charge` in the turn in which it recorded
  the contact. A «no» (or continuing without a code) is `decline_discount_code`, then `issue_charge`. A failed code
  with no other code to try is also `decline_discount_code`; after `discount_code_rate_limited` / `_no_saving` the
  agent goes straight to the QR. The order line and the «RITMO EN WHATSAPP» pacing no longer chain
  `set_contact_details` and `issue_charge` after the same yes. The WhatsApp end-to-end test now has the question and
  the decline before the QR (11 customer turns). A new case covers `issue_charge` refused with
  `discount_step_required`. No filter change was needed: the existing approval allowance for the fixed question
  covers the reply.
- Approval policy: before `COMMITMENT_RE` runs on a `send_message` body, the exact fixed question
  `DISCOUNT_CODE_QUESTION` («¿Tienes un código de descuento?», as its own sentence; case, `¿` / `?` and the accent on
  «código» optional) is removed, so step 9b reaches the customer instead of being held as
  `commitment_or_exception_in_text`. Any other «descuento» (and anything appended to the question) is still flagged;
  money-complaint and amount detection, escalations and `update_case` notes are unchanged.
- `transfer_not_available` → `google_mx_manual_review`: a domain with Google MX records gets the manual-review copy
  («Tu dominio tiene registros de Google en el DNS; puede ser una cuenta anterior…»), no quote and a case only if
  the customer accepts; agents never claim an active licence, another provider or a transfer. A
  `transfer_not_available` answer from an older platform is rewritten client-side to the new code and copy. The
  transfer wording stays only for a customer who says they are with another reseller.
- The orchestrator still sends no `X-Correlation-Id` (now documented and pinned by a test): the platform binds a
  verification to `agent:<agentId>:lead:<leadId>`, and sales does verify + quote, so the proof holds across turns.
- Code defaults for model budgets (`DEFAULT_BUDGET`, `ROLE_DEFAULT_BUDGET`) and for the ad policy are
  illustrative; real limits are set with `OT_BUDGET_*` and the ad variables above.
- `DECISIONS.maxLicencesWithoutApproval`, `NEEDS_OWNER_BEFORE_NEXT_CYCLE`; prompts, digests and drafts name a
  role («la persona responsable», the board) instead of a person.
- The vendor lint rule message: "Do not name third-party vendors (ElevenLabs) in marketing copy."
- `LICENSE` and `package.json` author: Olivera Tech.

## [0.4.1] - 2026-12-11

Fixes for WhatsApp agent behaviour seen in live sandbox runs. The approved policy is unchanged: on WhatsApp
attention offers the web link first and transfers to sales only if the customer declines or prefers to stay.

### Fixed

- Web link placeholders: the prompt now requires calling `create_handoff_link` and pasting the exact URL (never
  «<url>», «enlace personal que te compartirá el sistema» or a promise that the link comes later); on tool
  failure the agent says the link could not be generated and offers to continue on WhatsApp. New WhatsApp-only
  output guardrail `handoff_link_requires_tool_url` blocks a reply that announces a link without the URL
  `create_handoff_link` returned in the run (or that carries a handoff URL no tool returned). On a trip the
  orchestrator re-prompts once from the run state (tool results kept) and otherwise answers with a fixed
  "seguimos por WhatsApp" text; it never escalates to a human for this.
- `confirm_provisioning_data` before a quote: new tool input guardrail `quote_before_provisioning` refuses it
  unless the `order_id` came from a successful `create_quote` / `get_quote` / `get_order_status` / `get_order` /
  `get_lead` in the conversation (this run or the stored history); the model gets a "quote first, then retry"
  tool result. The sales prompt has an explicit ordered checklist and a `not_found` recovery rule (re-check or
  re-quote and retry; never `escalate_to_human` for `not_found`).
- `invalid_input` on `check_eligibility` / `get_prices`: the MCP wrapper (`src/mcp/normalize.ts`) normalises
  arguments before the platform call (domain: trim, lowercase, strip scheme / path / port / trailing dot /
  `www.` / e-mail local part, moved into `facts.domain`; `product_type` defaults to `workspace`, aliases mapped;
  `get_prices` keeps only platform keys; numeric strings coerced; same domain fixes for `create_quote`) and
  answers locally with a clear `invalid_input` when the domain is missing or invalid. Prompts show the exact
  argument shapes.
- Simulated platform: `check_eligibility` validates its input like the platform's workspace product;
  `confirm_provisioning_data` and `issue_charge` answer `not_found` for unknown orders / quotes.
- Workspace administrator name (platform `OT_RC_ADMIN_SETUP_ENABLED=true`): the sales prompt (web and WhatsApp)
  asks for the admin e-mail on the customer's domain AND first and last name in one question, reads them back
  and sends `confirm_provisioning_data` with `values` / `read_back_values` = `domain`, `adminEmail`,
  `adminFirstName`, `adminLastName`. On `workspace_admin_data_missing` (from `confirm_provisioning_data` or
  `issue_charge`) the agent asks exactly for what `error.details.customer_message` says, word for word,
  confirms and retries (same `quote_id` for the charge); never escalates for it. Support's prompt gets the same
  keys and rule. The simulator now requires the four keys (`workspace_admin_data_missing` with
  `details.customer_message`), checks the read-back and the e-mail domain, refuses `issue_charge` until the
  admin data is confirmed, and returns `error.details` like the platform.

- T3 follow-up (production-like run, P-WA 0/3):
  - Placeholders sent through `send_message`: the output guardrail only saw the final reply. New tool input
    guardrail `outgoing_message_check` applies the same checks to every `send_message` body before it reaches
    the platform: in WhatsApp no template placeholder (`{{url}}`, `{url}`, `<url>`, `[enlace]`, `URL_…`,
    «enlace pendiente») and no handoff copy without the URL a successful `create_handoff_link` returned earlier
    in the same run; the model is told to call `create_handoff_link` first. The detector now also catches the
    handoff copy itself without a URL («el enlace es personal…», «vale 24 horas», «sigamos por la web») and
    flags placeholders even next to a real URL.
  - Link first, decided by code: at the start of each WhatsApp turn the orchestrator sets `ruta_whatsapp`
    (`src/agents/routing.ts`) from the conversation history and the worker's 24 h flag. Purchase intent with no
    link delivered → `offer_link`: attention's `check_eligibility` / `get_prices` are refused until the link
    exists, and new output guardrail `whatsapp_handoff_link_first` requires the real URL in that reply
    (re-prompt once; then code creates the link and sends the fixed copy). A first «prefiero por aquí» before
    any link → `offer_link_after_decline` (the link once). A decline after the link was delivered (or could not
    be generated) → `sales_after_decline`: the turn starts directly with sales, attention is not called.
  - Sales stalls: new output guardrail `human_handover_requires_escalation` blocks «una persona del equipo
    continuará», «dejé tu cotización en revisión» and similar unless `escalate_to_human`, `awaiting_human` or an
    escalated case backs it in the run (re-prompt once; a second trip becomes a real code escalation); the same
    check applies to `send_message` bodies. The sales prompt gets a WhatsApp pacing section (several data
    points per message, QR in about 12 customer turns), «¿Con factura o sin factura?» first, and a one-time
    explanation when the NIT arrives as a redaction marker (sin factura or the web link; never asked again).
  - NIT redacted by this orchestrator: `minimizeForModel` replaced labelled documents and bare digit runs with
    `[ID_DOC]` / `[PHONE]` in every inbound message. When sales' last message asked for the invoice data, the
    customer's answer now keeps document numbers (only `+country` phone numbers are removed); logs still
    redact everything. If the channel itself delivers a marker, the context tells sales (`documento_factura`)
    whether it already explained it.
  - Simulator: `accept_quote_terms`, `record_conversation_outcome` (`outcomes`), billing / contact stored on the
    order, `set_billing_details` refuses a redaction marker as document number, helpers `delivered(threadId)`
    (what the customer received) and `toolOrder()`.

- T3 follow-up 2 (production-like run: P-WA link 3/3 but 0/3 charges; P-WA-LINK acceptance sent to sales):
  - Escalation right after `create_quote` (runs A/C): it was the per-run **budget cut**, not the prompt or a
    guardrail. A sales call resends the long prompt and the tool schemas (≈ 10–15k input tokens, cached tokens
    included), so the general per-run default was crossed right after `create_quote`; the orchestrator
    escalated (`budget_cut:sales:run_*`, through the sales connection) and answered «Una persona del equipo
    continuará…». New per-role defaults for sales and support (`ROLE_DEFAULT_BUDGET`, configurable). Global
    `OT_BUDGET_*` still override every role; per-role variables still win.
  - Free-text amounts on WhatsApp (run B, «attention» escalation with no reply): sales answered with
    `get_prices` amounts in its final text; the worker's delivery policy held it (`free_text_amounts`) and
    escalated through the attention connection. Now: output guardrail `whatsapp_no_free_text_amounts`
    (re-prompt once; then code sends `quote_summary` itself, or a fixed text without amounts; never a human);
    `outgoing_message_check` refuses a free-text `send_message` with amounts on WhatsApp with an instruction,
    run before the approval check (`toolExecution.preApprovalInputGuardrails`), so it no longer pauses for a
    human; order templates (`quote_summary`, `charge_qr_link`, `purchase_details`) need an `order_id` this
    conversation quoted. Web chat keeps the human approval for free-text amounts.
  - A template is not the reply: `TurnResult.messageSent` is true only for a free-text `send_message`, so the
    final text after `quote_summary` / `charge_qr_link` is still delivered by the worker.
  - Sales prompt: quote → `quote_summary` template → conditions (`accept_quote_terms`) → admin data → invoice +
    contact e-mail → `issue_charge` → `charge_qr_link`; «a created quote is not a reason to escalate»;
    `delivered` / `next_step` of `send_message`; first question asks domain + users together, quote, summary
    and conditions in the same turn (QR in about 8 customer turns in the simulator, target ≤ 12).
  - `not_found` from sales (`log_interaction`, `upsert_lead`, `create_quote`): ids were typed by the model. The
    MCP wrapper now writes the context `lead_id` (and `thread_id` for `send_message` / `create_handoff_link`, or
    when the model sent one) into every conversation call whose schema has them. Without a lead from the
    channel, the lead `upsert_lead` created (this run or stored) is used. The conversation record stores the
    known orders and the current quote (`order_id`, `quote_id`) outside the trimmed history, shown to sales as
    `cotizacion_en_curso`.
  - One agent per turn: acceptance of the link («sigo por el enlace», «perfecto, gracias», «ya entro», «lo hago
    en la web», no question) → route `link_accepted`, a fixed closing line by code (no model, never sales).
    With the link delivered and no decline, attention's handoff to sales is disabled for the turn. Only an
    explicit preference for WhatsApp or a rejection of the link is a decline (table tested both ways). The
    worker runs at most one work item per thread per cycle and its code escalations go through the role that
    answered the turn.
  - Simulator: WhatsApp free text with amounts is held (`delivered=false`, `reason=free_text_contains_amounts`,
    `next_step`), templates rendered from the order (`quote_summary`, `charge_qr_link` only after a charge),
    `held` list, opt-in `strictLeads` (`not_found` for unknown leads), `log_interaction` schema. New
    `test/wa-sales-flow.test.ts`, including link → decline → QR end to end through the worker.

### Changed

- WhatsApp `sales` prompt aligned with the web agent purchase flow, as separate mandatory steps: conditions →
  quote summary → admin email (own message, verbatim text, must end in `@{dominio}`, read-back, then
  `confirm_provisioning_data` with `domain` + `adminEmail`; real error reasons from `details.problems`) →
  invoice (own message, verbatim question, `set_billing_details` only after the customer answers;
  `invoice_requested=false` for no invoice; `accept_activation_notice` after an explicit yes for
  `pending_balance`) → charge. Provisioning data now comes BEFORE the charge.
- QR failures follow `error.details` (`customer_message` word for word, `next_step`, `retryable`): retry with the
  same `quote_id` only after the customer agrees, escalate only if the customer chooses a person after the
  second failure; fallback text when there are no details. AI-assistant disclosure only in the first message
  or when resuming.
- Allow-list: `get_billing_details`, `set_billing_details` and `accept_activation_notice` for `sales` (25),
  with minimal simulated-platform handlers. They need no human approval.

## [0.4.0] - 2026-12-06

Stacked on 0.3.0 (WhatsApp handoff). Works against the current platform; `get_acquisition_funnel`
(UTM attribution) is optional and the evaluation says so when it is missing.

### Added

- Acquisition cycle 1 (`src/marketing/`, docs in `docs/captacion.md`): a 28-day state machine
  (niche → strategy → material → ads → execute/review → evaluate → restart) persisted in
  `<OT_DATA_DIR>/marketing/`, run by three code-only jobs (no model, role budgets unchanged):
  `marketing-cycle` (daily 08:00 La Paz), `marketing-ad-guardian` (hourly) and
  `marketing-weekly-evaluation` (Monday 09:00 La Paz, joins the CEO digest).
- Draft generation (never posted, sent or paid by code): Google Ads search campaign structure and RSA copy,
  LinkedIn posts, outreach and interview invitations, interview script and a UTM table. Lint gate (Google
  brand rules, no third-party vendor names / Kaia Pay / Pay-Bo, prices only from `get_prices`, hola@ + web chat as
  the only contact, UTM on every link), human-only approval through `pnpm marketing`.
- UTM link builder and convention (`pnpm marketing utm`, `src/marketing/utm.ts`), UTM-only attribution.
- Ad guardrails in code: a permanent monthly cap that the environment can lower but never raise, tranche
  gating, a platform daily budget below the daily cap with a daily hard stop, an FX/card buffer, auto-pause
  rules (CPC, cost per chat, CPL, CAC, no chats, policy disapproval, broken tracking, ledger drift, payment
  failure), 50/80/100 % alarms and a bounded weekly reallocation. `GuardedAds` exposes only snapshot/pause/resume/setDailyBudget. No Google Ads adapter
  is included: zero ads-API calls today.
- Optional read-only platform tool contract `get_acquisition_funnel` for `marketing` and `ceo` (sim included).
- Jobs: `every: 'hourly'` and a fixed `at` slot (La Paz time) in job definitions.
- Env: `OT_AD_TRANCHE`, `OT_AD_CAC_MAX_USD`, `OT_LINKEDIN_POSTS_PER_WEEK`, `OT_GOOGLE_ADS_*` (presence only).

### Changed

- Allow-lists: `get_acquisition_funnel` for `marketing` (12) and `ceo` (15).

## [0.3.0] - 2026-12-06

Requires oliveratech-platform with `create_handoff_link` and `get_channel_usage` for the new features;
against an older platform both degrade gracefully (tools are discovered over MCP).

### Added

- WhatsApp → web handoff: in WhatsApp threads, `attention` (and `sales` / `support` when it saves many
  messages) sends ONE personal web link (`create_handoff_link`) in the same reply when the conversation
  moves to quoting, purchasing, confirming data or long support. Customers who stay on WhatsApp keep being
  served there as before.
- Deterministic voice-note reply in the worker: a batch of only audio messages is answered by code (no
  model, no transcription) with a fixed text and the web link (`reason=voice_note`), at most one link per
  thread every 24 h (outbound messages + worker ledger); otherwise a fixed text without a link.
- Run context tells customer agents whether the handoff is available and whether a link was already sent
  in the last 24 h (`enlace_web`, `enlace_web_ya_enviado_24h`).
- Job `channel-usage-alarms` (role `ceo`, daily): code-only job (new job kind, no model, no budget) that
  formats `get_channel_usage` alarms (🟢/🟡/🔴) into the digest, adds a weekly report on Mondays
  (America/La_Paz), opens one board task per critical alarm per month via `escalate_to_human`, and writes
  "métrica no disponible" when the tool is missing. Small job state in `<OT_DATA_DIR>/jobs-state.json`.
- Simulated platform: `create_handoff_link` (single active link, 5 per thread per 24 h, `rate_limited`),
  `get_channel_usage` with fake figures, and `omitTools` to simulate an older platform.

### Changed

- Allow-lists: `create_handoff_link` for `attention` (19), `sales` (22), `support` (18);
  `get_channel_usage` for `ceo` (14), `finance_supervisor` (10), `qa` (8).
- `WorkerSession` gains `hasTool`; `Orchestrator` gains `hasTool` and `runCodeJob`; `TurnResult` gains
  `handoffLinkSent`; ledger entries record `threadId` and `handoffAt` (no customer data).

## 0.2.1

- Fix: the container could not write to a root-owned volume (`OT_DATA_DIR is not writable…` crash loop on Railway). New `docker/entrypoint.sh` fixes the ownership of `OT_DATA_DIR` and drops privileges to `node` before running the worker.

## [0.2.0] - 2026-12-06

### Added

- Long-running worker (`pnpm worker`, `pnpm start` → `node dist/cli/worker.js`): polls the platform's
  messaging work queue through the `attention` identity, runs one orchestrator turn per pending
  conversation (oldest first, sequential), delivers the reply with `send_message` in the inbound thread
  (unless the agent already sent one; same approval policy; never outside the channel window) and marks
  the work item handled. Pending human approvals leave the item open without re-running or re-escalating.
- Worker robustness: processed-ledger under `<OT_DATA_DIR>/worker/` (atomic JSON) so a crash never makes
  the agent answer the same messages twice; exponential backoff with jitter (5 s → 5 min) and reconnection
  on platform errors; poison items escalated and marked handled after 3 failures; graceful shutdown on
  SIGTERM/SIGINT; kill switch honoured without calling the model or marking anything.
- `GET /healthz` on `PORT` with counters only (no conversation data).
- Scheduled jobs inside the worker every `OT_WORKER_JOBS_CHECK_MINUTES`; job running refactored into
  `src/jobs/runner.ts`, shared with `pnpm jobs`.
- New variables: `OT_WORKER_POLL_SECONDS`, `OT_WORKER_IDLE_POLL_SECONDS`, `OT_WORKER_MAX_ITEMS_PER_CYCLE`,
  `OT_WORKER_JOBS_CHECK_MINUTES`, `PORT`.
- `Dockerfile` (multi-stage, production dependencies only, non-root), `.dockerignore`, `railway.json`
  (healthcheck, restart on failure, one replica) and `docs/deployment.md`.
- Simulated platform: messaging work queue (`list_pending_conversations`, `read_conversation`,
  `mark_conversation_handled`) with fake threads.

### Changed

- Lower default daily model budget per agent (configurable with `OT_BUDGET_*`).
- `attention` allow-list mirrors the platform's messaging work-queue tools (15 → 18). They are code-only:
  never offered to the model and never subject to human approval.
- `OT_PLATFORM_MCP_URL` also accepts plain `http` for Railway private hostnames (`<service>.railway.internal`).
- Turn logs record character counts instead of (redacted) message text.
- `TurnResult.messageSent` tells channel bridges whether an agent already sent a message in that turn.

## [0.1.0] - 2026-12-05

### Added

- Orchestrator on the OpenAI Agents SDK for TypeScript (`@openai/agents` 0.23.1) acting as MCP client of
  oliveratech-platform: one Streamable HTTP connection and bearer token per agent role, plus a client-side
  static tool allow-list mirroring the platform's `ROLE_TOOLS`.
- Customer-path agents (attention → sales | support, sales ↔ support) and supervisory agents (ceo,
  finance_supervisor, marketing, qa) run by scheduled jobs; Spanish instructions per role.
- Human in the loop: SDK tool approval (`needsApproval` → interruption → approve/reject → resume from
  `RunState`), pending approvals persisted behind an interface (file and memory adapters) and a CLI.
- Guardrails: no invented prices/deadlines, no secrets (input, output, tool args and results), PII
  minimization and redaction, never "paid/active" without `get_order_status` proof; ad-spend cap (default 0).
- Per-agent budgets (tokens and USD, per run and per day) with hard cut, escalation and logging; public
  model price table.
- Structured JSON logger with redaction; SDK tracing on by default without sensitive data.
- Simulated platform (MCP SDK, fake data) for local runs and tests; scripted fake model; offline test suite.
- CLIs: one conversation turn from stdin, scheduled jobs runner, pending-approvals manager, local simulated server.
- Public docs (Spanish with English summaries): architecture, agents, human supervision, costs, lessons.
