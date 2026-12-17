import { describe, expect, it } from 'vitest';
import { PROMPTS } from '../src/agents/prompts.js';
import { approvalFor } from '../src/approvals/policy.js';
import { ROLE_TOOLS } from '../src/config/roles.js';

const sales = PROMPTS.sales;

const ADMIN_EMAIL =
  '«Ahora necesito los datos del administrador que vamos a crear con tu dominio: su correo, que debe terminar en @{dominio} (por ejemplo admin@{dominio} o tunombre@{dominio}), y su nombre y apellido. Esa cuenta todavía no existe: se crea con la compra y será la que administre tu Google Workspace. Un Gmail u otro correo externo no sirve para este paso.»';
const OTHER_DOMAIN =
  '«Ese correo no es de tu dominio. El administrador debe terminar en @{dominio}, por ejemplo admin@{dominio}. ¿Cuál quieres usar?»';
const READ_BACK =
  '«Anoto: dominio {dominio}, administrador {nombre} {apellido}, correo {correo}. ¿Es correcto?»';
const BILLING =
  '«¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón social. Si no nos das NIT y razón social, queda en blanco.»';
const FALLBACK_RETRY =
  '«No pude generar el QR por un problema momentáneo con la pasarela de pagos. No se hizo ningún cobro y tu cotización sigue vigente hasta {fecha y hora} hora de Bolivia. ¿Quieres que lo intente de nuevo ahora?»';
const FIRST_FAILURE =
  '«No pude generar el QR por un problema momentáneo con la pasarela de pagos. No se hizo ningún cobro y tu cotización sigue vigente hasta {fecha y hora}. ¿Quieres que lo intente de nuevo ahora?»';
const SECOND_FAILURE =
  '«Volvió a fallar, disculpa. Puedo pasar tu caso a una persona del equipo para que lo revise, o puedes intentarlo más tarde con la misma cotización. ¿Qué prefieres?»';

const BILLING_TOOLS = ['get_billing_details', 'set_billing_details', 'accept_activation_notice'];

describe('sales prompt (WhatsApp purchase flow aligned with the web agent)', () => {
  it('contains the approved customer texts verbatim', () => {
    for (const text of [
      ADMIN_EMAIL,
      OTHER_DOMAIN,
      READ_BACK,
      BILLING,
      FALLBACK_RETRY,
      FIRST_FAILURE,
      SECOND_FAILURE,
    ])
      expect(sales).toContain(text);
  });

  it('follows the structured QR error contract', () => {
    for (const k of ['retryable', 'customer_message', 'next_step', 'MISMO quote_id', 'escalate_to_human'])
      expect(sales).toContain(k);
    expect(sales).toContain(
      'values={"domain":"{dominio}","adminEmail":"{correo}","adminFirstName":"{nombre}","adminLastName":"{apellido}"}',
    );
    expect(sales).toContain('invoice_requested=false');
    expect(sales).toContain('accept_activation_notice');
  });

  it('asks for the admin e-mail, first and last name together; workspace_admin_data_missing is never escalated', () => {
    const step = sales.slice(
      sales.indexOf('DATOS DEL ADMINISTRADOR'),
      sales.indexOf('FACTURA (solo después'),
    );
    expect(step).toContain('en UNA sola pregunta el correo, el nombre y el apellido');
    expect(step).toContain('read_back_values con las mismas cuatro claves');
    expect(step).toContain('workspace_admin_data_missing');
    expect(step).toContain('error.details.customer_message, PALABRA POR');
    expect(step).toContain('Nunca escales (escalate_to_human) por workspace_admin_data_missing');
    for (const k of ['adminEmail', 'adminFirstName', 'adminLastName']) expect(PROMPTS.support).toContain(k);
    expect(PROMPTS.support).toContain('workspace_admin_data_missing');
  });

  it('discloses being an AI assistant only once (first message or after a pause)', () => {
    expect(sales).toMatch(/asistente de IA de Olivera Tech solo en el primer mensaje/);
    expect(sales).toContain('no lo repitas en cada turno');
  });

  it('orders the steps: admin email → invoice → charge', () => {
    const admin = sales.indexOf('DATOS DEL ADMINISTRADOR');
    const invoice = sales.indexOf('FACTURA (solo después');
    const charge = sales.indexOf('COBRO: issue_charge');
    expect(admin).toBeGreaterThan(-1);
    expect(sales.indexOf(ADMIN_EMAIL)).toBeGreaterThan(admin);
    expect(invoice).toBeGreaterThan(sales.indexOf(ADMIN_EMAIL));
    expect(sales.indexOf(BILLING)).toBeGreaterThan(invoice);
    expect(charge).toBeGreaterThan(sales.indexOf(BILLING));
  });

  it('step 9b: the discount question waits for the answer; a no is decline_discount_code; never the QR in the contact turn', () => {
    const step = sales.slice(sales.indexOf('9b. CÓDIGO DE DESCUENTO'), sales.indexOf('10. COBRO'));
    expect(step).toContain('«¿Tienes un código de descuento?» y ESPERA la respuesta');
    expect(step).toContain('Nunca llames\n   issue_charge en el mismo turno en que registraste el contacto');
    expect(step).toContain('decline_discount_code (quote_id) y sigue con el paso 10');
    expect(step).toContain('apply_discount_code (quote_id, code = exactamente lo que escribió)');
    expect(step).toContain('discount_step_required');
    expect(step).toContain('error.details.customer_message palabra\n   por palabra');
    // The order line and the WhatsApp pacing no longer chain the contact and the QR.
    expect(sales).toContain('código de descuento (paso 9b: la pregunta, esperar');
    expect(sales).not.toContain('set_contact_details e issue_charge');
    expect(sales).toContain('Nunca issue_charge en el turno en que registraste el contacto');
    expect(sales.indexOf('9b. CÓDIGO DE DESCUENTO')).toBeLessThan(sales.indexOf('10. COBRO'));
  });

  it('keeps the shared rule blocks and the web link step', () => {
    for (const block of ['CONTINUAR EN LA WEB', 'REGLAS COMUNES', 'MENSAJES (send_message)', 'CIERRE'])
      expect(sales).toContain(block);
  });

  it('sales allow-list has the billing tools and they need no human approval', () => {
    for (const t of BILLING_TOOLS) {
      expect(ROLE_TOOLS.sales).toContain(t);
      expect(approvalFor('sales', t, { order_id: 'ord_x-1' }).required).toBe(false);
    }
  });
});
