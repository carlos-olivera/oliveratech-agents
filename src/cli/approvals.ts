/**
 * Pending approvals (human in the loop).
 *
 *   pnpm approvals list [--all] [--json]
 *   pnpm approvals show <id>
 *   pnpm approvals approve <id> --by <name> [--call <callId>]
 *   pnpm approvals reject  <id> --by <name> [--note "motivo"]
 */
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { FileApprovalStore } from '../approvals/store.js';
import { CUSTOMER_PATH_ROLES, isLlmRole, type LlmRole } from '../config/roles.js';
import { fail, loadCliConfig, start } from './common.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    by: { type: 'string' },
    note: { type: 'string' },
    call: { type: 'string', multiple: true },
    all: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
  },
});
const [cmd, id] = positionals;
const config = loadCliConfig();
const store = new FileApprovalStore(join(config.dataDir, 'approvals'));

if (cmd === 'list') {
  const items = await store.list(values.all ? undefined : 'pending');
  if (values.json) {
    // Only expose the fields shown in the list, even as stored records gain new fields.
    const summaries = items.map(({ id, status, createdAt, kind, conversationId, calls }) => ({
      id,
      status,
      createdAt,
      kind,
      conversationId,
      calls: calls.map(({ agent, tool, reasons, callId }) => ({ agent, tool, reasons, callId })),
    }));
    console.log(JSON.stringify(summaries, null, 2));
  } else {
    if (items.length === 0) console.log('No pending approvals.');
    for (const p of items) {
      console.log(`${p.id}  ${p.status}  ${p.createdAt}  ${p.kind}:${p.conversationId}`);
      for (const c of p.calls)
        console.log(`   - ${c.agent} → ${c.tool} [${c.reasons.join(', ')}] call=${c.callId}`);
    }
  }
} else if (cmd === 'show' && id) {
  const p = await store.get(id);
  if (!p) fail(`Not found: ${id}`);
  const { state: _state, ...rest } = p;
  console.log(JSON.stringify(rest, null, 2));
} else if ((cmd === 'approve' || cmd === 'reject') && id) {
  if (!values.by) fail('--by <name> is required (who decides is audited)');
  const p = await store.get(id);
  if (!p) fail(`Not found: ${id}`);
  const roles: LlmRole[] =
    p.kind === 'conversation'
      ? [...CUSTOMER_PATH_ROLES]
      : isLlmRole(p.startAgent)
        ? [p.startAgent]
        : fail('Bad record');
  // Escalations from the resumed run may need a role with escalate_to_human.
  for (const extra of ['ceo', 'attention'] as const)
    if (config.mcpTokens[extra] && !roles.includes(extra)) roles.push(extra);
  const orchestrator = await start(config, { roles });
  try {
    const r = await orchestrator.resolveApproval(id, {
      approve: cmd === 'approve',
      by: values.by,
      ...(values.note ? { note: values.note } : {}),
      ...(values.call ? { callIds: values.call } : {}),
    });
    console.log(
      `[${r.status}] agent=${r.agent ?? '-'}${r.approvalId ? ` new-approval=${r.approvalId}` : ''}`,
    );
    if (r.reply) console.log(r.reply);
  } finally {
    await orchestrator.close();
  }
} else {
  fail(
    'Usage: pnpm approvals list [--all] [--json] | show <id> | approve <id> --by <name> [--call <callId>] | reject <id> --by <name> [--note "..."]',
  );
}
