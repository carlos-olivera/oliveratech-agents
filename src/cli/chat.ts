/**
 * Runs ONE conversation turn for local testing: reads the customer message from stdin and prints the
 * reply. Conversation memory is kept under OT_DATA_DIR, so repeated calls with the same
 * --conversation continue the same conversation.
 *
 *   echo "Hola, quiero 3 licencias" | pnpm chat --conversation demo-1 --lead lead_demo-1 --thread thr_demo-1
 */
import { parseArgs } from 'node:util';
import { CHANNEL_RE, CONVERSATION_ID_RE } from '../agents/context.js';
import { CUSTOMER_PATH_ROLES } from '../config/roles.js';
import { fail, loadCliConfig, start, readStdin } from './common.js';

const { values } = parseArgs({
  allowPositionals: true,
  options: {
    conversation: { type: 'string' },
    channel: { type: 'string', default: 'web_chat' },
    lead: { type: 'string' },
    thread: { type: 'string' },
  },
});
const conversationId = values.conversation;
if (!conversationId || !CONVERSATION_ID_RE.test(conversationId)) {
  fail(
    'Usage: pnpm chat --conversation <id> [--channel web_chat] [--lead lead_x] [--thread thr_x] < message.txt',
  );
}
const channel = values.channel ?? 'web_chat';
if (!CHANNEL_RE.test(channel)) fail('--channel must be a platform channel id such as web_chat or web_voice');

const text = await readStdin();
if (!text) fail('Empty message on stdin');
if (text.length > 4000) fail('Message too long (max 4000 characters)');

const config = loadCliConfig();
const orchestrator = await start(config, { roles: CUSTOMER_PATH_ROLES });
try {
  const r = await orchestrator.runTurn({
    conversationId,
    channel,
    leadId: values.lead ?? null,
    threadId: values.thread ?? null,
    text,
  });
  console.log(r.reply);
  console.error(
    `[${r.status}] agent=${r.agent ?? '-'}${r.approvalId ? ` approval=${r.approvalId}` : ''}${r.detail ? ` detail=${r.detail}` : ''}`,
  );
} finally {
  await orchestrator.close();
}
