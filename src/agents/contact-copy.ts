/**
 * Customer copy (neutral Spanish, tú) for contact verification and the Google MX manual review, mirrored from
 * oliveratech-platform (`src/domain/contact-verification.ts`, `GOOGLE_MX_MANUAL_REVIEW_DETAILS`). The platform's
 * `error.details.customer_message` always wins; these texts are the fallbacks the client fills in when a result
 * arrives without one (mcp/normalize.ts `withFallbackCopy`), the copy the prompts quote, and what the simulator
 * answers. Owner rule (14 Dec 2026): «Un correo siempre se verifica por OTP. Un celular que se ingresa desde la web
 * se verifica por OTP. Solo el celular que se ingresa desde WhatsApp no se verifica.»
 */

/** Before a quote, when no e-mail was verified in this conversation yet (create_quote → email_not_verified). */
export const EMAIL_VERIFICATION_REQUEST_ES =
  'Antes de preparar tu cotización necesito tu correo. Te voy a mandar un código de 6 dígitos para confirmar que es ' +
  'tuyo: ahí te llegan la confirmación del pago, tu factura y el acceso a Mi cuenta. ¿Cuál es tu correo?';
export const EMAIL_CODE_SENT_ES =
  'Te mandé un código de 6 dígitos a tu correo. Escríbelo aquí para confirmar que es tuyo. Si no te llegó, revisa ' +
  'spam o dime si el correo está mal y lo corregimos.';
export const EMAIL_VERIFIED_ES = 'Listo, tu correo quedó confirmado.';
export const CONTACT_CODE_INVALID_ES =
  'Ese código no coincide. Revísalo y escríbelo de nuevo, o dime si quieres que te mande uno nuevo.';
export const CONTACT_CODE_EXPIRED_ES = 'Ese código ya venció. Si quieres, te mando uno nuevo.';
export const CONTACT_CODE_ATTEMPTS_ES =
  'Se ingresaron demasiados códigos incorrectos. Si quieres, te mando un código nuevo; si el correo o el número ' +
  'estaba mal, dime el correcto.';
export const CONTACT_CODE_LOCKED_ES =
  'Por seguridad no puedo verificar ese dato por ahora porque hubo demasiados intentos. Podemos seguir con otro ' +
  'correo, o puedes intentarlo de nuevo más tarde.';
export const CONTACT_CODE_NOT_REQUESTED_ES =
  'Todavía no te mandé un código en esta conversación. ¿Me confirmas tu correo para enviártelo?';
export const CONTACT_CODE_RATE_LIMITED_ES =
  'Ya te mandé varios códigos hace poco. Revisa tu bandeja de entrada y spam; si en unos minutos no llega, te mando ' +
  'otro o lo intentamos con otro correo.';
export const CONTACT_CODE_SEND_FAILED_ES =
  'No pude enviar el código en este momento. ¿Lo intento de nuevo en un momento, o prefieres usar otro correo?';
export const EMAIL_VERIFICATION_UNAVAILABLE_ES =
  'En este momento no puedo enviarte el código de verificación, así que no puedo continuar con la compra desde ' +
  'aquí. Si quieres, una persona del equipo te ayuda.';
/** A typed mobile cannot be verified (on WhatsApp no phone-code template is configured today). */
export const PHONE_VERIFICATION_UNAVAILABLE_ES =
  'Por ahora no puedo confirmar celulares desde aquí, así que seguimos solo con tu correo: ahí te llegan todos los ' +
  'avisos.';
export const EMAIL_NOT_VERIFIED_ES =
  'Antes de anotar ese correo necesito confirmar que es tuyo: te voy a mandar un código de 6 dígitos.';
export const PHONE_NOT_VERIFIED_ES =
  'Antes de anotar ese celular necesito confirmar que es tuyo: te voy a mandar un código de 6 dígitos por WhatsApp.';
export const CONTACT_EMAIL_INVALID_ES =
  'Ese correo no parece completo. ¿Me lo escribes de nuevo, por ejemplo nombre@gmail.com?';

/**
 * A domain whose MX points to Google: no automatic sale, a person reviews it. The DNS does not show an active
 * licence nor who sells it, so the copy never claims either (it replaced the old "transfer" wording).
 */
export const GOOGLE_MX_MANUAL_REVIEW_ES =
  'Tu dominio tiene registros de Google en el DNS; puede ser una cuenta anterior. Una persona del equipo lo revisa ' +
  'contigo antes de activarlo. ¿Quieres que abra un caso para que te contacten?';
/** Only when the CUSTOMER says they have Google Workspace with another reseller and want to move it. */
export const CUSTOMER_SAYS_OTHER_RESELLER_ES =
  'Por ahora no hacemos transferencias desde el chat. Si quieres, una persona del equipo te ayuda a revisarlo.';

const NO_ESCALATION = 'No escales ni abras un caso por esto. Nunca inventes ni repitas un código.';

/** Fallback `details` per error code: used only when the platform's error carries no customer_message. */
export const ERROR_FALLBACKS: Readonly<
  Record<string, { customer_message: string; next_step: string; locked?: string }>
> = {
  email_not_verified: {
    customer_message: EMAIL_NOT_VERIFIED_ES,
    next_step:
      'Di customer_message tal cual. Con el correo del cliente: send_contact_code (channel=email), espera los 6 ' +
      'dígitos, verify_contact_code y repite esta llamada con el mismo correo. ' +
      NO_ESCALATION,
  },
  phone_not_verified: {
    customer_message: PHONE_NOT_VERIFIED_ES,
    next_step:
      'Di customer_message tal cual y verifica ese celular (send_contact_code channel=phone, verify_contact_code); ' +
      'si responde phone_verification_unavailable, vuelve a llamar SIN contact_phone. ' +
      NO_ESCALATION,
  },
  phone_verification_unavailable: {
    customer_message: PHONE_VERIFICATION_UNAVAILABLE_ES,
    next_step:
      'Di customer_message tal cual y sigue solo con el correo verificado: set_contact_details SIN contact_phone. ' +
      'No vuelvas a pedir otro celular. ' +
      NO_ESCALATION,
  },
  email_verification_unavailable: {
    customer_message: EMAIL_VERIFICATION_UNAVAILABLE_ES,
    next_step:
      'Di customer_message tal cual. No cotices ni emitas QR: sin correo verificado la compra no sigue. Escala ' +
      '(escalate_to_human) solo si el cliente acepta a la persona.',
  },
  contact_code_invalid: {
    customer_message: CONTACT_CODE_INVALID_ES,
    next_step:
      'Di customer_message tal cual y espera: vuelve a llamar verify_contact_code con lo que escriba el cliente. ' +
      NO_ESCALATION,
  },
  contact_code_expired: {
    customer_message: CONTACT_CODE_EXPIRED_ES,
    next_step:
      'Di customer_message tal cual. Si el cliente quiere otro código, send_contact_code con el mismo correo. ' +
      NO_ESCALATION,
  },
  contact_code_attempts_exceeded: {
    customer_message: CONTACT_CODE_ATTEMPTS_ES,
    locked: CONTACT_CODE_LOCKED_ES,
    next_step:
      'Di customer_message tal cual. Si details.locked=true, ese correo no se puede verificar hoy: ofrece usar otro. ' +
      'Si no, ofrece un código nuevo (send_contact_code). ' +
      NO_ESCALATION,
  },
  contact_code_not_requested: {
    customer_message: CONTACT_CODE_NOT_REQUESTED_ES,
    next_step:
      'Di customer_message tal cual; con el correo que confirme el cliente, send_contact_code. ' +
      NO_ESCALATION,
  },
  contact_code_rate_limited: {
    customer_message: CONTACT_CODE_RATE_LIMITED_ES,
    next_step:
      'Di customer_message tal cual. No llames send_contact_code de nuevo por unos minutos; otro correo sí se puede ' +
      'verificar. ' +
      NO_ESCALATION,
  },
  contact_code_send_failed: {
    customer_message: CONTACT_CODE_SEND_FAILED_ES,
    next_step:
      'Di customer_message tal cual. Si el cliente quiere, vuelve a llamar send_contact_code en un momento (o con ' +
      'otro correo). ' +
      NO_ESCALATION,
  },
  google_mx_manual_review: {
    customer_message: GOOGLE_MX_MANUAL_REVIEW_ES,
    next_step:
      'Di customer_message tal cual. No cotices ni emitas QR para este dominio. Nunca digas que tiene una licencia ' +
      'activa, que está con otro proveedor ni que hace falta una transferencia: el DNS no muestra eso. Solo si el ' +
      'cliente acepta, abre un caso para la revisión manual (open_case, categoría other, con el dominio; sin ' +
      'open_case, escalate_to_human); nunca por tu cuenta. Si quiere otro dominio, check_eligibility con ese.',
  },
};
