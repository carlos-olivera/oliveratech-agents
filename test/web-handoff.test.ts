import type { ModelRequest } from '@openai/agents';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIO_REPLIES, recentLinkInMessages, safeHandoffUrl } from '../src/agents/handoff.js';
import { createLogger } from '../src/observability/logger.js';
import { MemoryLedgerStore } from '../src/worker/ledger.js';
import { isVoiceOnly } from '../src/worker/platform.js';
import { orchestratorSession } from '../src/worker/session.js';
import { Worker } from '../src/worker/worker.js';
import { createHarness, type Harness } from './support/harness.js';
import { call, offeredTools, say, step } from './support/scripted-model.js';
import { FakeClock, FakeSession, makeWorker, notOk, thread } from './support/worker-fakes.js';

const NOW = new Date('2026-12-06T12:05:00Z');

function workerFor(h: Harness, now: () => Date = () => NOW) {
  return new Worker({
    settings: {
      agentsEnabled: true,
      pollSeconds: 10,
      idlePollSeconds: 30,
      maxItemsPerCycle: 10,
      jobsCheckMinutes: 0,
    },
    openSession: async () => orchestratorSession(h.orchestrator),
    ledger: new MemoryLedgerStore(),
    logger: createLogger('error', () => {}),
    sleep: async () => {},
    random: () => 1,
    now,
  });
}

const instructions = (req: ModelRequest) => String(req.systemInstructions ?? '');
const outbound = (h: Harness, threadId: string) =>
  h.sim.threads
    .get(threadId)!
    .messages.filter((m) => m.direction === 'outbound')
    .map((m) => m.text);

describe('WhatsApp → web handoff against the simulated platform', () => {
  let h: Harness;
  afterEach(async () => h?.orchestrator.close());

  it('quote intent: one link created and sent in the same reply; the next turn knows it was sent', async () => {
    h = await createHarness({
      scripts: {
        attention: [
          step(call('create_handoff_link', { thread_id: 'thr_wa-h1', reason: 'quote' })),
          () => [
            say(
              `Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${h.sim.handoffs[0]!.url} ` +
                '(el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.',
            ),
          ],
        ],
        sales: [step(say('Claro, te sigo atendiendo por aquí. ¿Para qué dominio y cuántas licencias?'))],
      },
    });
    h.sim.simulateInbound('thr_wa-h1', 'lead_wa-h1', 'Quiero cotizar 3 licencias para mi empresa');
    const worker = workerFor(h);
    await worker.runOnce();

    const first = h.models.attention.requests[0]!;
    expect(offeredTools(first)).toContain('create_handoff_link');
    expect(instructions(first)).toContain('enlace_web: disponible');
    expect(instructions(first)).toContain('enlace_web_ya_enviado_24h: no');
    expect(h.sim.handoffs).toMatchObject([{ thread_id: 'thr_wa-h1', reason: 'quote', status: 'active' }]);
    expect(h.sim.calls.find((c) => c.tool === 'create_handoff_link')?.role).toBe('attention');
    // Exactly one WhatsApp message, carrying the link (no guardrail tripped on "vale 24 horas").
    expect(h.sim.outbox).toMatchObject([{ kind: 'reply', band: 'auto', role: 'attention' }]);
    expect(outbound(h, 'thr_wa-h1')).toEqual([expect.stringContaining(h.sim.handoffs[0]!.url)]);
    expect(h.sim.handled.map((x) => x.note)).toEqual(['orchestrator:completed']);

    // The customer stays on WhatsApp after the link: code starts the turn with sales, told a link is out.
    h.sim.simulateInbound('thr_wa-h1', 'lead_wa-h1', 'Prefiero seguir por aquí');
    await worker.runOnce();
    expect(h.models.attention.calls).toBe(2);
    expect(instructions(h.models.sales.requests[0]!)).toContain('enlace_web_ya_enviado_24h: sí');
    expect(instructions(h.models.sales.requests[0]!)).toContain('ruta_whatsapp: sales_after_decline');
    expect(h.sim.handoffs).toHaveLength(1);
    expect(h.sim.outbox).toHaveLength(2);
  });

  it('voice notes: fixed reply with a link, once; a later audio gets no second link; no model call', async () => {
    h = await createHarness({});
    h.sim.simulateInbound('thr_wa-h2', 'lead_wa-h2', null, { type: 'audio' });
    h.sim.simulateInbound('thr_wa-h2', 'lead_wa-h2', null, { type: 'voice' });
    const worker = workerFor(h);
    await worker.runOnce();
    expect(h.sim.handoffs).toMatchObject([{ thread_id: 'thr_wa-h2', reason: 'voice_note' }]);
    expect(outbound(h, 'thr_wa-h2')).toEqual([AUDIO_REPLIES.withLink(h.sim.handoffs[0]!.url)]);

    h.sim.simulateInbound('thr_wa-h2', 'lead_wa-h2', null, { type: 'audio' });
    await worker.runOnce();
    expect(h.sim.handoffs).toHaveLength(1);
    expect(outbound(h, 'thr_wa-h2').at(-1)).toBe(AUDIO_REPLIES.linkAlreadySent);
    expect(h.sim.handled.map((x) => x.note)).toEqual([
      'orchestrator:voice_note_link',
      'orchestrator:voice_note_link_already_sent',
    ]);
    for (const m of Object.values(h.models)) expect(m.calls).toBe(0);
  });

  it('platform without create_handoff_link: normal reply, audio answered without a link, no crash', async () => {
    h = await createHarness({
      sim: { omitTools: ['create_handoff_link'] },
      scripts: { attention: [step(say('Te ayudo con la cotización por aquí. ¿Para cuántos usuarios?'))] },
    });
    h.sim.simulateInbound('thr_wa-h3', 'lead_wa-h3', 'Quiero cotizar');
    h.sim.simulateInbound('thr_wa-h4', 'lead_wa-h4', null, { type: 'audio' });
    const worker = workerFor(h);
    expect(await worker.runOnce()).toMatchObject({ processed: 2, failed: 0 });

    const req = h.models.attention.requests[0]!;
    expect(offeredTools(req)).not.toContain('create_handoff_link');
    expect(instructions(req)).toContain('enlace_web: no disponible');
    expect(outbound(h, 'thr_wa-h3')).toEqual([
      'Te ayudo con la cotización por aquí. ¿Para cuántos usuarios?',
    ]);
    expect(outbound(h, 'thr_wa-h4')).toEqual([AUDIO_REPLIES.noLink]);
    expect(h.sim.calls.some((c) => c.tool === 'create_handoff_link')).toBe(false);
  });

  it('web channels get no handoff hint', async () => {
    h = await createHarness({ scripts: { attention: [step(say('Hola'))] } });
    await h.orchestrator.runTurn({
      conversationId: 'web-1',
      channel: 'web_chat',
      leadId: 'lead_demo-1',
      threadId: 'thr_demo-1',
      text: 'Hola',
    });
    expect(instructions(h.models.attention.requests[0]!)).not.toContain('- enlace_web:');
  });
});

describe('voice-note step and 24 h dedupe (worker, fake platform)', () => {
  const audio = (n: number, at = `2026-12-06T10:00:0${n}Z`) => ({
    ...thread(n, [{ direction: 'inbound', text: null, type: 'audio', at }]),
    last_inbound_at: at,
  });

  it('window closed: no link is issued; a human is alerted instead', async () => {
    const session = new FakeSession();
    session.threads = [{ ...audio(1), free_text_allowed: false }];
    const { worker } = makeWorker({ session });
    await worker.runOnce();
    expect(session.tools('create_handoff_link')).toHaveLength(0);
    expect(session.tools('send_message')).toHaveLength(0);
    expect(session.escalations.map((e) => e.reason)).toEqual(['reply_not_sent:window_closed']);
    expect(session.turns).toHaveLength(0);
  });

  it('rate_limited: the customer still gets the plain text', async () => {
    const session = new FakeSession();
    session.threads = [audio(1)];
    session.onCall = (tool) => (tool === 'create_handoff_link' ? notOk('rate_limited') : undefined);
    const { worker } = makeWorker({ session });
    await worker.runOnce();
    expect(session.tools('send_message')[0]!.args.body).toBe(AUDIO_REPLIES.noLink);
    expect(session.tools('mark_conversation_handled')[0]!.args.note).toBe('orchestrator:voice_note_no_link');
  });

  it('a link sent by an agent counts: next turn is flagged and a later audio gets no new link', async () => {
    const session = new FakeSession();
    const clock = new FakeClock();
    session.threads = [thread(1)];
    session.turnResult = () => ({
      status: 'completed',
      reply: 'Sigue aquí: https://www.example.invalid/?h=agent-token-1',
      agent: 'attention',
      handoffLinkSent: true,
    });
    const { worker, ledger } = makeWorker({ session, clock });
    await worker.runOnce();
    expect(Object.values(ledger.entries)[0]).toMatchObject({
      threadId: 'thr_1',
      handoffAt: expect.any(String),
    });

    // The fake platform does not echo outbound text: the ledger alone dedupes.
    session.threads = [{ ...thread(1), work_item_id: 'wi_1b', last_inbound_at: '2026-12-06T11:00:00Z' }];
    await worker.runOnce();
    expect(session.turns[1]).toMatchObject({ handoffLinkRecent: true });

    session.threads = [{ ...audio(1, '2026-12-06T11:30:00Z'), work_item_id: 'wi_1c' }];
    await worker.runOnce();
    expect(session.tools('create_handoff_link')).toHaveLength(0);
    expect(session.tools('send_message').at(-1)!.args.body).toBe(AUDIO_REPLIES.linkAlreadySent);

    // 24 h later a new link may be sent.
    clock.advance(25 * 3_600_000);
    session.threads = [{ ...audio(1, '2026-12-07T13:00:00Z'), work_item_id: 'wi_1d' }];
    await worker.runOnce();
    expect(session.tools('create_handoff_link')).toHaveLength(1);
  });

  it('a link that could not be delivered does not count', async () => {
    const session = new FakeSession();
    session.threads = [audio(1)];
    let fail = true;
    session.onCall = (tool) => (tool === 'send_message' && fail ? notOk('rejected') : undefined);
    const { worker, ledger } = makeWorker({ session });
    await worker.runOnce();
    expect(Object.values(ledger.entries)[0]!.handoffAt).toBeUndefined();
    fail = false;
    session.threads = [{ ...audio(1, '2026-12-06T10:30:00Z'), work_item_id: 'wi_1b' }];
    await worker.runOnce();
    expect(session.tools('create_handoff_link')).toHaveLength(2);
    expect(session.tools('send_message').at(-1)!.args.body).toBe(
      AUDIO_REPLIES.withLink('https://www.example.invalid/?h=fake-token-2'),
    );
  });

  it('audio together with text goes to the agent as usual', async () => {
    const session = new FakeSession();
    session.threads = [
      thread(1, [
        { direction: 'inbound', text: 'Hola, te mando un audio', type: 'text' },
        { direction: 'inbound', text: null, type: 'audio' },
      ]),
    ];
    const { worker } = makeWorker({ session });
    await worker.runOnce();
    expect(session.turns[0]!.text).toBe('Hola, te mando un audio\n[audio]');
    expect(session.tools('create_handoff_link')).toHaveLength(0);
  });
});

describe('handoff helpers', () => {
  it('accepts only plain https handoff URLs', () => {
    expect(safeHandoffUrl('https://www.oliveratech.com/?h=abc123XYZ')).toBe(
      'https://www.oliveratech.com/?h=abc123XYZ',
    );
    for (const bad of [
      'http://www.oliveratech.com/?h=abc123XYZ',
      'https://www.oliveratech.com/?h=abc',
      'https://user:pw@www.oliveratech.com/?h=abc123XYZ',
      'https://www.oliveratech.com/?h=abc123XYZ más texto',
      'https://www.oliveratech.com/contacto',
      42,
    ])
      expect(safeHandoffUrl(bad), String(bad)).toBeNull();
  });

  it('finds a recent link in outbound messages only, within 24 h', () => {
    const msg = (direction: 'inbound' | 'outbound', at: string) => ({
      direction,
      at,
      text: 'sigue aquí: https://www.oliveratech.com/?h=abc123XYZ',
    });
    expect(recentLinkInMessages([msg('outbound', '2026-12-06T00:00:00Z')], NOW)).toBe(true);
    expect(recentLinkInMessages([msg('inbound', '2026-12-06T00:00:00Z')], NOW)).toBe(false);
    expect(recentLinkInMessages([msg('outbound', '2026-12-05T11:00:00Z')], NOW)).toBe(false);
  });

  it('voice-only batches', () => {
    const m = (type: string, text: string | null = null) => ({
      at: null,
      direction: 'inbound' as const,
      type,
      text,
    });
    expect(isVoiceOnly([m('audio'), m('voice')])).toBe(true);
    expect(isVoiceOnly([m('audio'), m('text', 'hola')])).toBe(false);
    expect(isVoiceOnly([m('image')])).toBe(false);
    expect(isVoiceOnly([])).toBe(false);
  });
});
