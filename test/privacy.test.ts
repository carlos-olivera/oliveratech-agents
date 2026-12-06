import { afterEach, describe, expect, it } from 'vitest';
import { newConversationContext } from '../src/agents/context.js';
import { createLogger } from '../src/observability/logger.js';
import { containsSecret, minimizeForModel, redactText, redactValue } from '../src/observability/redact.js';
import { createHarness, type Harness } from './support/harness.js';
import { say, step } from './support/scripted-model.js';

/** Test values assembled at runtime (no realistic secrets or personal data in the repo). */
const fake = {
  key: () => ['sk', 'test', 'y'.repeat(30)].join('_'),
  jwt: () => ['eyJ' + 'a'.repeat(12), 'b'.repeat(12), 'c'.repeat(12)].join('.'),
  bearer: () => `Bearer ${'z'.repeat(24)}`,
  email: 'persona.ejemplo@example.com',
  phone: '+000 0000 0000',
  idDoc: 'CI 0000000 LP',
};

describe('redaction', () => {
  it('detects and redacts secret-shaped strings', () => {
    for (const s of [
      fake.key(),
      fake.jwt(),
      fake.bearer(),
      'api_key=' + 'q'.repeat(12),
      'https://user:pass@host.example/x',
    ]) {
      expect(containsSecret(`valor ${s} fin`), s.slice(0, 6)).toBe(true);
      expect(redactText(`valor ${s} fin`)).toContain('[REDACTED_SECRET]');
    }
    expect(containsSecret('Hola, quiero 3 licencias para mi-dominio.example')).toBe(false);
  });

  it('redacts emails, phone numbers and identity documents, but not dates, amounts or ids', () => {
    const t = redactText(
      `Soy ${fake.email}, tel ${fake.phone}, ${fake.idDoc}. Pedido ord_demo-1234567 del 2026-12-05 por Bs 1.234,50`,
    );
    expect(t).toContain('[EMAIL]');
    expect(t).toContain('[PHONE]');
    expect(t).toContain('[ID_DOC]');
    expect(t).toContain('ord_demo-1234567');
    expect(t).toContain('2026-12-05');
    expect(t).toContain('1.234,50');
  });

  it('minimizes what reaches the model: phones and ids out, email kept (needed for provisioning)', () => {
    const t = minimizeForModel(`Mi correo admin es ${fake.email} y mi cel ${fake.phone}, ${fake.idDoc}`);
    expect(t).toContain(fake.email);
    expect(t).not.toContain(fake.phone);
    expect(t).toContain('[ID_DOC]');
  });

  it('logger redacts message and fields, including sensitive keys', () => {
    const lines: string[] = [];
    const log = createLogger('info', (l) => lines.push(l));
    log.info(`mensaje de ${fake.email}`, {
      authorization: fake.bearer(),
      note: `tel ${fake.phone}`,
      nested: { k: fake.key() },
    });
    const out = lines.join('\n');
    expect(out).not.toContain(fake.email);
    expect(out).not.toContain(fake.phone);
    expect(out).not.toContain('y'.repeat(30));
    expect(out).not.toContain('z'.repeat(24));
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'info', authorization: '[REDACTED]' });
    expect(redactValue({ token: 'abc' })).toEqual({ token: '[REDACTED]' });
  });
});

describe('privacy in a run', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('the phone never reaches the model or the logs; traces exclude sensitive data', async () => {
    h = await createHarness({ scripts: { attention: [step(say('Gracias, ¿en qué te ayudo?'))] } });
    await h.orchestrator.runTurn({
      conversationId: 'p-1',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
      text: `Hola, mi número es ${fake.phone}`,
    });
    expect(JSON.stringify(h.models.attention.requests[0]!.input)).not.toContain(fake.phone);
    expect(h.logs.join('\n')).not.toContain(fake.phone);

    const runner = h.orchestrator.runnerFor(
      newConversationContext({ conversationId: 'p-1', channel: 'web_chat' }),
    );
    expect(runner.config.traceIncludeSensitiveData).toBe(false);
    expect(runner.config.tracingDisabled).toBe(true); // OT_TRACING_ENABLED=false in tests
  });
});
