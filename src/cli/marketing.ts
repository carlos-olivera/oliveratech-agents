/**
 * Marketing drafts (human in the loop). Nothing here posts, sends or spends: it reads and decides drafts.
 *
 *   pnpm marketing status                       cycle phase, blockers, ad activation
 *   pnpm marketing list [--status draft|approved|rejected|superseded] [--kind <kind>]
 *   pnpm marketing show <id>
 *   pnpm marketing approve <id> --by <name>     (refused if the draft has lint errors)
 *   pnpm marketing reject <id> --by <name> --reason "…"
 *   pnpm marketing export <dir> [--cycle 1]     writes the review pack as files (no data dir needed)
 *   pnpm marketing utm --source linkedin --medium organic --campaign gmail_a_dominio [--content gancho1]
 */
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ACTIVATION_TEXT, checkActivation } from '../marketing/ads/guard.js';
import { adCopyApproved, cycleDay, loadCycleState } from '../marketing/cycle.js';
import {
  DRAFT_KINDS,
  DRAFT_STATUSES,
  DraftError,
  DraftStore,
  type DraftKind,
  type DraftStatus,
} from '../marketing/drafts.js';
import { generateMaterialPack } from '../marketing/generators.js';
import { renderPackFiles } from '../marketing/pack.js';
import { CYCLE } from '../marketing/policy.js';
import { marketingRuntimeFrom } from '../marketing/runtime.js';
import { buildUtmUrl, UTM_MEDIUMS, UtmError, type UtmMedium } from '../marketing/utm.js';
import { loadConfig, ConfigError } from '../config/env.js';
import { fail } from './common.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    by: { type: 'string' },
    reason: { type: 'string' },
    status: { type: 'string' },
    kind: { type: 'string' },
    cycle: { type: 'string' },
    source: { type: 'string' },
    medium: { type: 'string' },
    campaign: { type: 'string' },
    content: { type: 'string' },
  },
});
const [cmd, arg] = positionals;

if (existsSync('.env')) process.loadEnvFile('.env');
const dataDir = process.env.OT_DATA_DIR || './data';
const drafts = new DraftStore(dataDir);

/** Marketing runtime from the environment; illustrative defaults when the config is incomplete. */
const runtime = () => {
  try {
    return marketingRuntimeFrom(loadConfig());
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return marketingRuntimeFrom();
  }
};

try {
  if (cmd === 'export' && arg) {
    const cycle = values.cycle ? Number(values.cycle) : 1;
    if (!Number.isInteger(cycle) || cycle < 1) fail('--cycle must be a positive integer');
    const rt = runtime();
    const pack = generateMaterialPack(cycle, {}, { policy: rt.adConfig.policy, owner: rt.owner });
    const out = resolve(arg);
    await mkdir(out, { recursive: true });
    const files = renderPackFiles(cycle, pack);
    for (const [name, text] of Object.entries(files))
      await writeFile(join(out, name), `${text.trimEnd()}\n`, 'utf8');
    console.log(`Wrote ${Object.keys(files).length} files to ${out}`);
  } else if (cmd === 'utm') {
    if (!values.source || !values.medium || !values.campaign)
      fail('--source, --medium and --campaign are required');
    if (!(UTM_MEDIUMS as readonly string[]).includes(values.medium))
      fail(`--medium must be one of ${UTM_MEDIUMS.join(', ')}`);
    console.log(
      buildUtmUrl({
        source: values.source,
        medium: values.medium as UtmMedium,
        campaign: values.campaign,
        ...(values.content ? { content: values.content } : {}),
      }),
    );
  } else if (cmd === 'status') {
    const now = new Date();
    const s = await loadCycleState(dataDir, now);
    const rt = runtime();
    const a = checkActivation(rt.adConfig, {
      approvedAdCopy: await adCopyApproved(drafts, s.cycle),
      adapterAvailable: rt.adsPlatform !== null,
    });
    console.log(`Cycle ${s.cycle}, day ${cycleDay(s, now)} of ${CYCLE.days}, phase ${s.phase}`);
    console.log(
      a.active
        ? 'Ads: enabled'
        : `Ads: no spend. Missing: ${a.reasons.map((r) => ACTIVATION_TEXT[r]).join('; ')}`,
    );
    for (const b of s.blockers) console.log(`Blocker: ${b}`);
    const pending = await drafts.list({ status: 'draft' });
    console.log(`Drafts waiting for a human: ${pending.length}`);
  } else if (cmd === 'list') {
    if (values.status && !(DRAFT_STATUSES as readonly string[]).includes(values.status))
      fail('Unknown --status');
    if (values.kind && !(DRAFT_KINDS as readonly string[]).includes(values.kind)) fail('Unknown --kind');
    const list = await drafts.list({
      status: (values.status ?? 'draft') as DraftStatus,
      ...(values.kind ? { kind: values.kind as DraftKind } : {}),
    });
    if (list.length === 0) console.log('No drafts.');
    for (const d of list) {
      const e = d.lint.filter((i) => i.severity === 'error').length;
      console.log(`${d.id}  ${d.status}  ${d.kind}  ${e > 0 ? `${e} lint errors  ` : ''}${d.title}`);
    }
  } else if (cmd === 'show' && arg) {
    const d = await drafts.get(arg);
    if (!d) fail(`Not found: ${arg}`);
    console.log(d.body);
    for (const i of d.lint) console.log(`\n[${i.severity}] ${i.code}: ${i.message}`);
  } else if (cmd === 'approve' && arg) {
    if (!values.by) fail('--by <name> is required');
    const d = await drafts.approve(arg, values.by);
    for (const i of d.lint.filter((x) => x.severity === 'warning'))
      console.log(`warning ${i.code}: ${i.message}`);
    console.log(`Approved ${d.id}`);
  } else if (cmd === 'reject' && arg) {
    if (!values.by || !values.reason) fail('--by and --reason are required');
    await drafts.reject(arg, values.by, values.reason);
    console.log(`Rejected ${arg}`);
  } else {
    fail(
      'Usage: pnpm marketing status | list | show <id> | approve <id> --by <name> | reject <id> --by <name> --reason "…" | export <dir> | utm --source … --medium … --campaign …',
    );
  }
} catch (e) {
  if (e instanceof DraftError || e instanceof UtmError) fail(e.message);
  throw e;
}
