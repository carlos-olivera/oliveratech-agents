import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AD_GROUPS, LINKEDIN_POSTS } from '../src/marketing/content.js';
import { DraftError, DraftStore } from '../src/marketing/drafts.js';
import {
  generateAdDrafts,
  generateInterviewDrafts,
  generateLinkedinDrafts,
  generateMaterialPack,
  generateOutreachDrafts,
  generateUtmTableDraft,
  packHasErrors,
  renderPrices,
} from '../src/marketing/generators.js';
import { cpLength, hasErrors, lintRsa, lintText } from '../src/marketing/lint.js';
import { renderPackFiles } from '../src/marketing/pack.js';
import { BRAND_NOTICE, DEFAULT_AD_POLICY } from '../src/marketing/policy.js';
import { TEST_AD_POLICY } from './support/ad-policy.js';
import {
  buildUtmUrl,
  checkUtmLink,
  UTM_TABLE,
  utmSlug,
  validateUtm,
  UtmError,
} from '../src/marketing/utm.js';

const codes = (text: string, audience: 'public' | 'internal' = 'public', extra = {}) =>
  lintText(text, { audience, ...extra }).map((i) => i.code);

describe('UTM convention', () => {
  it('builds tagged links and rejects values that break the convention', () => {
    expect(
      buildUtmUrl({ source: 'linkedin', medium: 'organic', campaign: 'gmail_a_dominio', content: 'gancho1' }),
    ).toBe(
      'https://www.oliveratech.com/?utm_source=linkedin&utm_medium=organic&utm_campaign=gmail_a_dominio&utm_content=gancho1',
    );
    expect(() => buildUtmUrl({ source: 'LinkedIn', medium: 'organic', campaign: 'x' })).toThrow(UtmError);
    expect(() => buildUtmUrl({ source: 'a', medium: 'paid' as never, campaign: 'x' })).toThrow(UtmError);
    expect(() => buildUtmUrl({ source: 'a', medium: 'cpc', campaign: 'x' }, '/a?b=1')).toThrow(UtmError);
    expect(validateUtm({ source: 'google', medium: 'cpc', campaign: 'a'.repeat(41) })).toHaveLength(1);
  });

  it('slugifies free text (accents, spaces) into the convention', () => {
    expect(utmSlug('Brújula Digital (Opinión)')).toBe('brujula_digital_opinion');
    expect(utmSlug('  Santa Cruz Innova  ')).toBe('santa_cruz_innova');
  });

  it('checks links: our host, https, three UTM values, no click ids', () => {
    expect(checkUtmLink('https://www.oliveratech.com/?utm_source=a&utm_medium=cpc&utm_campaign=b').ok).toBe(
      true,
    );
    expect(checkUtmLink('https://www.oliveratech.com/').issues).toContain('missing utm_source');
    expect(checkUtmLink('https://example.com/?utm_source=a&utm_medium=cpc&utm_campaign=b').ok).toBe(false);
    expect(checkUtmLink('http://www.oliveratech.com/?utm_source=a&utm_medium=cpc&utm_campaign=b').ok).toBe(
      false,
    );
    expect(
      checkUtmLink('https://www.oliveratech.com/?utm_source=a&utm_medium=cpc&utm_campaign=b&gclid=x').issues,
    ).toContain('link carries gclid');
    expect(checkUtmLink('https://www.oliveratech.com/?utm_source=a&utm_medium=paid&utm_campaign=b').ok).toBe(
      false,
    );
  });

  it('every row of the documented table builds a valid link', () => {
    for (const r of UTM_TABLE) {
      if (/^<.+>$/.test(r.source)) continue;
      const url = buildUtmUrl({
        source: r.source,
        medium: r.medium,
        campaign: r.campaign,
        ...(r.content ? { content: r.content } : {}),
      });
      expect(checkUtmLink(url).ok, r.channel).toBe(true);
    }
  });
});

describe('draft lint', () => {
  it('never names third-party vendors (ElevenLabs) or Kaia Pay, in any audience', () => {
    for (const a of ['public', 'internal'] as const) {
      expect(codes('Funciona con ElevenLabs', a)).toContain('forbidden_elevenlabs');
      expect(codes('Cobramos con Kaia Pay', a)).toContain('forbidden_kaia');
      expect(codes('Cobramos con Kaia-Pay', a)).toContain('forbidden_kaia');
    }
  });

  it('enforces the Google brand rules on public text', () => {
    for (const t of [
      'Somos partner de Google',
      'Revendedor autorizado',
      'Socio de Google Workspace',
      'Sitio oficial',
      'Certificado por Google',
    ])
      expect(codes(t), t).toContain('google_claim');
    expect(codes('Usa Workspace en tu empresa')).toContain('brand_name');
    expect(codes('Usa Google Workspace en tu empresa')).not.toContain('brand_name');
    expect(codes('Google Workspace para tu equipo', 'public', { requireBrandNotice: true })).toContain(
      'brand_notice_missing',
    );
    expect(
      codes(`Google Workspace para tu equipo. ${BRAND_NOTICE}`, 'public', { requireBrandNotice: true }),
    ).not.toContain('brand_notice_missing');
    expect(codes('Revendedor independiente')).toContain('phrase_needs_approval');
    expect(
      lintText('Revendedor independiente', { audience: 'public' }).find(
        (i) => i.code === 'phrase_needs_approval',
      )?.severity,
    ).toBe('warning');
  });

  it('allows only prices that came from the platform price tools (public text)', () => {
    expect(codes('Desde Bs 1.188 por usuario')).toContain('price_literal');
    expect(codes('Desde USD 84 al año')).toContain('price_literal');
    expect(codes('Cuesta 1.188 Bs')).toContain('price_literal');
    expect(codes('Desde Bs 1.188', 'public', { allowedPrices: ['Bs 1.188'] })).not.toContain('price_literal');
    expect(codes('Hasta 15 personas y 50 % más rápido')).not.toContain('price_literal');
    // Internal documents may talk about caps and budgets.
    expect(codes('Tope de USD 50 al mes', 'internal')).not.toContain('price_literal');
  });

  it('public contact is the web chat and hola@oliveratech.com only', () => {
    expect(codes('Escríbenos por WhatsApp')).toContain('contact_whatsapp');
    expect(codes('Nuestro NIT es 123')).toContain('contact_nit');
    expect(codes('Llama al 70738443')).toContain('contact_phone');
    expect(codes('Escribe a ventas@oliveratech.com')).toContain('contact_email');
    expect(codes('Escribe a hola@oliveratech.com')).not.toContain('contact_email');
    expect(codes('¿Qué te daría confianza: NIT, teléfono?', 'internal')).toEqual([]);
  });

  it('every link carries UTM and nothing else is accepted', () => {
    expect(codes('mira https://www.oliveratech.com/')).toContain('link');
    expect(
      codes('mira https://www.oliveratech.com/?utm_source=a&utm_medium=organic&utm_campaign=b.'),
    ).not.toContain('link');
    expect(codes('mira https://otro.com/?utm_source=a&utm_medium=organic&utm_campaign=b')).toContain('link');
  });

  it('RSA limits: 30 / 90 characters, counts, no exclamation marks or caps', () => {
    const ok = lintRsa(['Uno', 'Dos', 'Tres'], ['Descripción uno', 'Descripción dos']);
    expect(ok).toEqual([]);
    expect(lintRsa(['a'.repeat(31), 'b', 'c'], ['x', 'y']).map((i) => i.code)).toContain(
      'rsa_headline_length',
    );
    expect(lintRsa(['a', 'b', 'c'], ['x'.repeat(91), 'y']).map((i) => i.code)).toContain(
      'rsa_description_length',
    );
    expect(lintRsa(['a', 'b'], ['x', 'y']).map((i) => i.code)).toContain('rsa_headline_count');
    expect(lintRsa(['¡Ya!', 'b!', 'c'], ['x', 'y']).map((i) => i.code)).toContain('rsa_headline_punctuation');
    expect(lintRsa(['COTIZA YA', 'b', 'c'], ['x', 'y']).map((i) => i.code)).toContain('rsa_caps');
    expect(lintRsa(['a', 'A', 'c'], ['x', 'y']).map((i) => i.code)).toContain('rsa_duplicate');
  });

  it('rejects superlatives and unprovable claims', () => {
    for (const t of [
      'El mejor precio de Bolivia',
      'Precio más bajo',
      'Somos el número 1',
      'Resultados garantizados',
    ])
      expect(codes(t), t).toContain('unsubstantiated_claim');
  });
});

describe('material pack of cycle 1', () => {
  const pack = generateMaterialPack(1);

  it('has no lint errors and covers every requested piece', () => {
    expect(packHasErrors(pack)).toEqual([]);
    const kinds = (k: string) => pack.filter((d) => d.kind === k).length;
    expect(kinds('ad_campaign')).toBe(1);
    expect(kinds('ad_rsa')).toBe(2);
    expect(kinds('linkedin_post')).toBeGreaterThanOrEqual(4);
    expect(kinds('linkedin_post')).toBeLessThanOrEqual(6);
    expect(kinds('interview_script')).toBe(1);
    expect(kinds('interview_invite')).toBeGreaterThanOrEqual(1);
    expect(kinds('outreach_message')).toBeGreaterThanOrEqual(1);
    expect(kinds('utm_table')).toBe(1);
    expect(new Set(pack.map((d) => d.id)).size).toBe(pack.length);
  });

  it('ad assets respect Google Ads limits and the plan', () => {
    for (const g of AD_GROUPS) {
      expect(lintRsa(g.headlines, g.descriptions)).toEqual([]);
      for (const h of g.headlines) expect(cpLength(h)).toBeLessThanOrEqual(30);
      for (const d of g.descriptions) expect(cpLength(d)).toBeLessThanOrEqual(90);
    }
    type CampaignData = {
      network: { searchPartners: boolean };
      autoTagging: boolean;
      budgetUsdPerDay: { tranche1: number; tranche2: number };
    };
    const [campaign] = generateAdDrafts(1, {}, { policy: TEST_AD_POLICY });
    const data = campaign!.data as CampaignData;
    expect(data.network.searchPartners).toBe(false);
    expect(data.autoTagging).toBe(false);
    // 50 % of the daily cap of the test policy: 40/30.4 and 100/30.4.
    expect(data.budgetUsdPerDay).toEqual({ tranche1: 0.66, tranche2: 1.64 });
    // Unconfigured policy: no budget at all, and the draft says so.
    const [unset] = generateAdDrafts(1, {}, { policy: DEFAULT_AD_POLICY });
    expect((unset!.data as CampaignData).budgetUsdPerDay).toEqual({ tranche1: 0, tranche2: 0 });
    expect(unset!.body).toContain('no se puede gastar nada');
  });

  it('signed pieces use OT_OWNER_NAME / OT_OWNER_BIO, or placeholders (a warning, never an error)', () => {
    const unsigned = [
      ...generateLinkedinDrafts(1),
      ...generateOutreachDrafts(1),
      ...generateInterviewDrafts(1),
    ];
    const authority = unsigned.find((d) => d.id === 'linkedin-c1-gancho4-trayectoria')!;
    expect(authority.body).toContain('Soy {{tu_nombre}}. {{tu_bio}}');
    expect(authority.lint.map((i) => i.code)).toContain('placeholder_to_fill');
    expect(hasErrors(authority.lint)).toBe(false);
    expect(unsigned.find((d) => d.id === 'outreach-c1-a-directo')!.body).toContain('soy {{tu_nombre}}');

    const owner = { name: 'Ana Pérez', bio: 'Trabajo hace años con equipos de tecnología' };
    const signed = generateMaterialPack(1, {}, { owner });
    expect(packHasErrors(signed)).toEqual([]);
    const post = signed.find((d) => d.id === 'linkedin-c1-gancho4-trayectoria')!;
    expect(post.body).toContain('Soy Ana Pérez. Trabajo hace años con equipos de tecnología. Hoy construyo');
    expect(post.lint.map((i) => i.code)).not.toContain('placeholder_to_fill');
    expect(signed.find((d) => d.id === 'outreach-c1-a-directo')!.body).toContain('soy Ana Pérez');
    expect(signed.some((d) => d.body.includes('{{tu_nombre}}') || d.body.includes('{{tu_bio}}'))).toBe(false);
  });

  it('only the cycle-1 hooks, with the AI statement enabled, and one UTM link per post', () => {
    const posts = generateLinkedinDrafts(1);
    expect(posts.some((p) => (p.data as { aiStatement: boolean }).aiStatement)).toBe(true);
    expect(posts.some((p) => (p.data as { hook: number }).hook === 2)).toBe(true);
    for (const p of LINKEDIN_POSTS) {
      const links = p.firstComment.match(/https?:\/\/\S+/g) ?? [];
      expect(links).toHaveLength(1);
      expect(checkUtmLink(links[0]!).ok).toBe(true);
      expect(p.body).not.toMatch(/https?:\/\//);
      expect(p.body.length).toBeLessThan(1_800);
    }
  });

  it('the script has the 7 questions and the invites carry no secrets or contact beyond hola@', () => {
    const [script, ...invites] = generateInterviewDrafts(1);
    expect(script!.body.match(/^\d\. /gm)).toHaveLength(7);
    for (const i of invites) expect(i.body).toContain('hola@oliveratech.com');
    expect(generateOutreachDrafts(1).every((d) => d.body.includes('{{nombre}}'))).toBe(true);
  });

  it('never names ElevenLabs or Kaia Pay, and has no price in any public text', () => {
    for (const d of pack) {
      expect(d.body, d.id).not.toMatch(/kaia|eleven\s?labs|pay-?bo/i);
      expect(
        d.lint.map((i) => i.code),
        d.id,
      ).not.toContain('price_literal');
    }
    for (const g of AD_GROUPS)
      for (const t of [...g.headlines, ...g.descriptions])
        expect(t).not.toMatch(/\d\s?(Bs|USD|\$)|(Bs|USD|\$)\s?\d/);
  });

  it('is deterministic and the UTM table draft is complete', () => {
    expect(generateMaterialPack(1)).toEqual(pack);
    expect(generateUtmTableDraft(1).body).toContain(
      'utm_source=google&utm_medium=cpc&utm_campaign=grupo1_correo',
    );
  });

  it('renders the review files', () => {
    const files = renderPackFiles(1, pack);
    expect(Object.keys(files).sort()).toEqual([
      '01-anuncios-google-search.md',
      '01-campana-estructura.json',
      '02-linkedin-borradores.md',
      '03-entrevistas-guion-e-invitaciones.md',
      '04-mensajes-a-contactos.md',
      '05-utm-tabla.csv',
      '05-utm-tabla.md',
      'README.md',
    ]);
    expect(files['README.md']).toContain('TODO ES BORRADOR');
  });
});

describe('prices come only from the platform price tools', () => {
  it('resolves placeholders from the map and fails closed when a price is not available', () => {
    expect(renderPrices('Desde {{price:ws-starter}}', { 'ws-starter': 'Bs 1.188' })).toEqual({
      text: 'Desde Bs 1.188',
      used: ['Bs 1.188'],
      unresolved: [],
    });
    expect(renderPrices('Desde {{price:ws-x}}', {}).unresolved).toEqual(['ws-x']);
  });
});

describe('draft store', () => {
  let dir: string;
  afterEach(async () => dir && rm(dir, { recursive: true, force: true }));

  const input = (over: Partial<Parameters<DraftStore['create']>[0]> = {}) => ({
    id: 'linkedin-c1-x',
    kind: 'linkedin_post' as const,
    cycle: 1,
    title: 't',
    body: 'b',
    lint: [],
    ...over,
  });

  it('creates once, never overwrites a draft under review, and approval is explicit', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-drafts-'));
    const s = new DraftStore(dir, () => new Date('2026-12-07T12:00:00Z'));
    expect((await s.create(input())).created).toBe(true);
    const again = await s.create(input({ body: 'changed' }));
    expect(again.created).toBe(false);
    expect(again.draft.body).toBe('b');
    expect((await s.get('linkedin-c1-x'))?.status).toBe('draft');
    const a = await s.approve('linkedin-c1-x', 'owner');
    expect(a).toMatchObject({ status: 'approved', decidedBy: 'owner' });
    await expect(s.approve('linkedin-c1-x', 'owner')).rejects.toThrow(DraftError);
    expect((await s.list({ status: 'approved' })).map((d) => d.id)).toEqual(['linkedin-c1-x']);
  });

  it('refuses to approve a draft with lint errors, and rejects with a reason', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ot-drafts-'));
    const s = new DraftStore(dir);
    await s.create(input({ id: 'bad', lint: [{ code: 'price_literal', severity: 'error', message: 'x' }] }));
    await expect(s.approve('bad', 'owner')).rejects.toThrow(/lint errors/);
    const r = await s.reject('bad', 'owner', 'sin precios');
    expect(r).toMatchObject({ status: 'rejected', rejectReason: 'sin precios' });
    await expect(s.approve('nope', 'owner')).rejects.toThrow(DraftError);
    await expect(s.approve('../x', 'owner')).rejects.toThrow();
  });

  it('hasErrors ignores warnings', () => {
    expect(hasErrors([{ code: 'a', severity: 'warning', message: '' }])).toBe(false);
  });
});
