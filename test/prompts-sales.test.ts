import { describe, expect, it } from 'vitest';
import { PROMPTS } from '../src/agents/prompts.js';
import { approvalFor } from '../src/approvals/policy.js';
import { ROLE_TOOLS } from '../src/config/roles.js';

const sales = PROMPTS.sales;

const ADMIN_EMAIL =
  '«Ahora necesito el correo del administrador que vamos a crear con tu dominio. Debe terminar en @{dominio}, por ejemplo admin@{dominio} o tunombre@{dominio}. Esa cuenta todavía no existe: se crea con la compra y será la que administre tu Google Workspace. Un Gmail u otro correo externo no sirve para este paso.»';
const OTHER_DOMAIN =
  '«Ese correo no es de tu dominio. El administrador debe terminar en @{dominio}, por ejemplo admin@{dominio}. ¿Cuál quieres usar?»';
const READ_BACK = '«Anoto: dominio {dominio}, administrador {correo}. ¿Es correcto?»';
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
    expect(sales).toContain('values={"domain":"{dominio}","adminEmail":"{correo}"}');
    expect(sales).toContain('invoice_requested=false');
    expect(sales).toContain('accept_activation_notice');
  });

  it('discloses being an AI assistant only once (first message or after a pause)', () => {
    expect(sales).toMatch(/asistente de IA de Olivera Tech solo en el primer mensaje/);
    expect(sales).toContain('no lo repitas en cada turno');
  });

  it('orders the steps: admin email → invoice → charge', () => {
    const admin = sales.indexOf('CORREO DEL ADMINISTRADOR');
    const invoice = sales.indexOf('FACTURA (solo después');
    const charge = sales.indexOf('COBRO: issue_charge');
    expect(admin).toBeGreaterThan(-1);
    expect(sales.indexOf(ADMIN_EMAIL)).toBeGreaterThan(admin);
    expect(invoice).toBeGreaterThan(sales.indexOf(ADMIN_EMAIL));
    expect(sales.indexOf(BILLING)).toBeGreaterThan(invoice);
    expect(charge).toBeGreaterThan(sales.indexOf(BILLING));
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
