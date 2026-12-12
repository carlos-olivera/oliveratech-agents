import type { DraftInput } from './drafts.js';
import { UTM_TABLE } from './utm.js';

/**
 * Renders a material pack as plain files for review (`pnpm marketing export <dir>`). Same drafts the
 * cycle job stores, so what the reviewer reads in the folder is what they approve in the store.
 */

const csv = (v: string) => `"${v.replace(/"/g, '""')}"`;

const of = (pack: readonly DraftInput[], ...kinds: DraftInput['kind'][]) =>
  pack.filter((d) => kinds.includes(d.kind));
const join = (ds: readonly DraftInput[]) => ds.map((d) => d.body).join('\n\n---\n\n');

export function renderPackFiles(cycle: number, pack: readonly DraftInput[]): Record<string, string> {
  const files: Record<string, string> = {};
  const ads = of(pack, 'ad_campaign', 'ad_rsa');
  const campaign = pack.find((d) => d.kind === 'ad_campaign');
  files['01-anuncios-google-search.md'] = join(ads);
  if (campaign?.data) files['01-campana-estructura.json'] = `${JSON.stringify(campaign.data, null, 2)}\n`;
  files['02-linkedin-borradores.md'] = join(of(pack, 'linkedin_post'));
  files['03-entrevistas-guion-e-invitaciones.md'] = join(of(pack, 'interview_script', 'interview_invite'));
  files['04-mensajes-a-contactos.md'] = join(of(pack, 'outreach_message'));
  files['05-utm-tabla.md'] = join(of(pack, 'utm_table'));
  files['05-utm-tabla.csv'] =
    [
      'canal,utm_source,utm_medium,utm_campaign,utm_content,nota',
      ...UTM_TABLE.map((r) =>
        [r.channel, r.source, r.medium, r.campaign, r.content ?? '', r.note].map(csv).join(','),
      ),
    ].join('\n') + '\n';

  const lintLines = pack.map((d) => {
    const e = d.lint.filter((i) => i.severity === 'error').length;
    const w = d.lint.filter((i) => i.severity === 'warning');
    return `| \`${d.id}\` | ${d.title} | ${e === 0 ? 'sin errores' : `${e} ERRORES`} | ${w.length === 0 ? '—' : w.map((i) => i.code).join(', ')} |`;
  });
  files['README.md'] = [
    `# Paquete de borradores · ciclo ${cycle}`,
    '',
    '> **TODO ES BORRADOR.** Nada se publica, se envía ni se paga sin tu aprobación. Los agentes no tienen ninguna herramienta para publicar, enviar ni gastar.',
    '',
    '## Cómo revisarlo',
    '',
    '1. Lee los cinco archivos numerados. Marca lo que quieras cambiar.',
    '2. Los textos con `{{llaves}}` los completas tú (nombres, tus propios aprendizajes).',
    '3. Cuando estén en el servidor, aprueba o rechaza cada uno: `pnpm marketing list`, `pnpm marketing show <id>`, `pnpm marketing approve <id> --by <tu_nombre>` o `pnpm marketing reject <id> --by <tu_nombre> --reason "…"`.',
    '4. Aprobar los textos de anuncio (`ad-campaign-c1` y los `ad-rsa-…`) es uno de los requisitos para que el guardián pueda operar la pauta; no libera dinero por sí solo.',
    '',
    '## Archivos',
    '',
    '- `01-anuncios-google-search.md` · estructura de campaña y textos de anuncio (RSA) · `01-campana-estructura.json` con los mismos datos.',
    '- `02-linkedin-borradores.md` · 6 publicaciones para tu perfil (solo orgánico). El ritmo lo fijas tú.',
    '- `03-entrevistas-guion-e-invitaciones.md` · guion de 7 preguntas y 2 invitaciones.',
    '- `04-mensajes-a-contactos.md` · 3 plantillas para personas que tú nombras.',
    '- `05-utm-tabla.md` y `05-utm-tabla.csv` · convención de UTM y enlaces.',
    '',
    '## Reglas que cumplen todos los textos (revisadas por código)',
    '',
    '- Sin precios (si algún día se agrega uno, sale solo de la herramienta de precios de la plataforma).',
    '- Sin nombrar proveedores (ElevenLabs) ni Kaia Pay; el cobro se describe como «pago con QR en bolivianos».',
    '- Marca de Google: «Google Workspace» completo, sin «oficial», «autorizado», «partner» ni «socio de Google»; el aviso de marca va donde corresponde.',
    '- Contacto público: solo el chat de la web y hola@oliveratech.com.',
    '- Todo enlace lleva `utm_source`, `utm_medium` y `utm_campaign`; sin píxel ni etiqueta.',
    '',
    '## Estado de la revisión automática',
    '',
    '| id | borrador | errores | avisos |',
    '|---|---|---|---|',
    ...lintLines,
    '',
    '## Avisos que debes decidir',
    '',
    '- `phrase_needs_approval`: los textos que dicen «Revendedor independiente» solo se usan si apruebas esa frase y la página de destino la repite.',
    '- `placeholder_to_fill`: hay datos que solo tú puedes completar.',
  ].join('\n');
  return files;
}
