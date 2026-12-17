/**
 * Fixed message of the sales terms step (owner request, 17 Dec 2026): the links to the service conditions and a
 * request for explicit acceptance, instead of a summary of the policies. Neutral Spanish, tú. The prompt quotes it
 * word for word; accept_quote_terms is still called only after an explicit yes. Mirrored in oliveratech-platform
 * (`TERMS_LINKS_MESSAGE_ES`, src/domain/customer-copy.ts).
 */
export const TERMS_LINKS_MESSAGE_ES =
  'Antes de pagar, lee nuestras condiciones del servicio: https://oliveratech.com/terminos/\n' +
  'También aplican las condiciones de Google Workspace: https://workspace.google.com/terms/premier_terms/?hl=es\n' +
  '\n' +
  '¿Aceptas nuestras condiciones del servicio para continuar?';
