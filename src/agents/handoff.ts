import type { ToolEvidence } from './context.js';

/**
 * WhatsApp → web handoff (platform `create_handoff_link`, v0.3). WhatsApp answers what is solved in a few
 * messages; quoting, purchasing, confirming data, long support and voice notes continue on the web (chat
 * + voice panel) through ONE personal link (single use, valid 24 h, issued by the platform).
 *
 * The 24 h "one link per conversation" rule is enforced by CODE where it can be: the worker answers
 * audio-only batches itself and tells the agents (run context) whether a link was already sent.
 */

export const HANDOFF_TOOL = 'create_handoff_link';
export const HANDOFF_REASONS = ['quote', 'purchase', 'long_support', 'voice_note', 'other'] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

/** A link is sent at most once per conversation in this window (the link itself is valid as long). */
export const HANDOFF_DEDUPE_MS = 24 * 3_600_000;

/** Fixed replies to voice notes, written by code (never by a model). */
export const AUDIO_REPLIES = {
  withLink: (url: string) =>
    `Por ahora no puedo escuchar audios por aquí; escríbeme o habla con nuestro asistente de voz en la web: ${url}`,
  linkAlreadySent:
    'Por ahora no puedo escuchar audios por aquí; escríbeme tu consulta o usa el enlace a la web que te envié antes.',
  noLink: 'Por ahora no puedo escuchar audios por aquí; ¿me escribes tu consulta, por favor?',
} as const;

/** A handoff URL as found in a message: https, with the `h` token parameter. */
export const HANDOFF_URL_RE = /https:\/\/[^\s/?#]+\/?[^\s?#]*\?(?:[^\s#]*&)?h=[A-Za-z0-9._~-]{6,}/;

const MAX_URL_CHARS = 300;

/** The URL returned by the platform, accepted only if it is a plain https handoff URL. */
export function safeHandoffUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS || /\s/.test(value)) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
  } catch {
    return null;
  }
  const m = HANDOFF_URL_RE.exec(value);
  return m && m.index === 0 && m[0].length === value.length ? value : null;
}

/** True when a create_handoff_link call of this run returned a link. */
export function handoffLinkInEvidence(evidence: readonly ToolEvidence[]): boolean {
  return evidence.some((e) => e.tool === HANDOFF_TOOL && /"url"\s*:\s*"https:\/\//.test(e.text));
}

export interface TimedMessage {
  at: string | null;
  direction: 'inbound' | 'outbound';
  text: string | null;
}

/** An outbound message carrying a handoff link in the last HANDOFF_DEDUPE_MS. */
export function recentLinkInMessages(messages: readonly TimedMessage[], now: Date): boolean {
  const cutoff = now.getTime() - HANDOFF_DEDUPE_MS;
  return messages.some(
    (m) =>
      m.direction === 'outbound' &&
      !!m.text &&
      HANDOFF_URL_RE.test(m.text) &&
      // Unknown time: assume recent (fail towards not resending).
      (m.at === null || new Date(m.at).getTime() >= cutoff),
  );
}
