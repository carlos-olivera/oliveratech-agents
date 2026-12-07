import { DECISIONS } from './policy.js';

/**
 * UTM convention (documented in docs/captacion.md). Measurement is UTM-only: no pixel, no Google tag,
 * no click IDs. Every link we publish or send carries utm_source, utm_medium and utm_campaign; utm_content
 * is optional and names the variant. Values are lowercase ASCII `[a-z0-9_]`, 1-40 characters.
 */

export const UTM_MEDIUMS = ['cpc', 'organic', 'nota', 'charla', 'outreach', 'interview'] as const;
export type UtmMedium = (typeof UTM_MEDIUMS)[number];

export interface UtmParams {
  source: string;
  medium: UtmMedium;
  campaign: string;
  content?: string;
}

const VALUE_RE = /^[a-z0-9_]{1,40}$/;

/** Parameters that must never appear in links we create (click IDs would need cookies or tags). */
export const FORBIDDEN_QUERY_PARAMS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid'] as const;

/** Normalises free text to the convention: accents removed, lowercase, `_` between words. */
export function utmSlug(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

export class UtmError extends Error {}

export function validateUtm(p: UtmParams): string[] {
  const issues: string[] = [];
  if (!VALUE_RE.test(p.source)) issues.push('utm_source must match [a-z0-9_]{1,40}');
  if (!(UTM_MEDIUMS as readonly string[]).includes(p.medium))
    issues.push(`utm_medium must be one of ${UTM_MEDIUMS.join(', ')}`);
  if (!VALUE_RE.test(p.campaign)) issues.push('utm_campaign must match [a-z0-9_]{1,40}');
  if (p.content !== undefined && !VALUE_RE.test(p.content))
    issues.push('utm_content must match [a-z0-9_]{1,40}');
  return issues;
}

/** Builds a tagged link to the site. Throws UtmError if any value breaks the convention. */
export function buildUtmUrl(p: UtmParams, path = '/'): string {
  const issues = validateUtm(p);
  if (issues.length > 0) throw new UtmError(issues.join('; '));
  if (!path.startsWith('/') || path.includes('?') || path.includes('#') || path.includes('//'))
    throw new UtmError('path must be a plain absolute path');
  const q = new URLSearchParams();
  q.set('utm_source', p.source);
  q.set('utm_medium', p.medium);
  q.set('utm_campaign', p.campaign);
  if (p.content) q.set('utm_content', p.content);
  return `https://${DECISIONS.siteHost}${path}?${q.toString()}`;
}

export interface UtmLinkCheck {
  ok: boolean;
  issues: string[];
}

/** Checks one URL found in a draft: our host, https, the three required UTM values and no click IDs. */
export function checkUtmLink(raw: string): UtmLinkCheck {
  const issues: string[] = [];
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, issues: ['link is not a valid URL'] };
  }
  const hosts = new Set([DECISIONS.siteHost, 'oliveratech.com']);
  if (u.protocol !== 'https:') issues.push('link must be https');
  if (!hosts.has(u.hostname)) issues.push('link must point to oliveratech.com');
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const v = u.searchParams.get(k);
    if (!v) issues.push(`missing ${k}`);
    else if (!VALUE_RE.test(v)) issues.push(`${k} breaks the convention`);
  }
  const medium = u.searchParams.get('utm_medium');
  if (medium && !(UTM_MEDIUMS as readonly string[]).includes(medium))
    issues.push('utm_medium is not allowed');
  for (const k of FORBIDDEN_QUERY_PARAMS) if (u.searchParams.has(k)) issues.push(`link carries ${k}`);
  return { ok: issues.length === 0, issues };
}

/** Rows of the convention table (also exported to the draft pack). */
export interface UtmRow {
  channel: string;
  source: string;
  medium: UtmMedium;
  campaign: string;
  content?: string;
  note: string;
}

export const UTM_TABLE: readonly UtmRow[] = [
  {
    channel: 'Google Ads · grupo 1 (intención de correo)',
    source: 'google',
    medium: 'cpc',
    campaign: 'grupo1_correo',
    content: 'rsa_a',
    note: 'URL final del grupo 1. Desactivar el etiquetado automático de la cuenta (sin gclid).',
  },
  {
    channel: 'Google Ads · grupo 2 (intención de producto)',
    source: 'google',
    medium: 'cpc',
    campaign: 'grupo2_workspace',
    content: 'rsa_a',
    note: 'URL final del grupo 2.',
  },
  {
    channel: 'LinkedIn de la persona responsable · gancho 1',
    source: 'linkedin',
    medium: 'organic',
    campaign: 'gmail_a_dominio',
    content: 'gancho1',
    note: 'Enlace en el primer comentario.',
  },
  {
    channel: 'LinkedIn de la persona responsable · gancho 2 (checklist)',
    source: 'linkedin',
    medium: 'organic',
    campaign: 'guia_migracion',
    content: 'gancho2',
    note: 'Enlace en el primer comentario.',
  },
  {
    channel: 'LinkedIn de la persona responsable · gancho 3 (startups)',
    source: 'linkedin',
    medium: 'organic',
    campaign: 'startups_2026',
    content: 'gancho3',
    note: 'Enlace en el primer comentario.',
  },
  {
    channel: 'LinkedIn de la persona responsable · gancho 4 (trayectoria)',
    source: 'linkedin',
    medium: 'organic',
    campaign: 'dia_uno_equipos',
    content: 'gancho4',
    note: 'Validar con la persona responsable antes de publicar.',
  },
  {
    channel: 'LinkedIn de la persona responsable · gancho 5 (agentes de IA)',
    source: 'linkedin',
    medium: 'organic',
    campaign: 'construir_en_publico',
    content: 'gancho5',
    note: 'Gancho habilitado: transparencia sobre agentes de IA.',
  },
  {
    channel: 'LinkedIn de la persona responsable · gancho 6 (seguridad básica)',
    source: 'linkedin',
    medium: 'organic',
    campaign: 'seguridad_basica',
    content: 'gancho6',
    note: 'Enlace en el primer comentario.',
  },
  {
    channel: 'Mensaje de la persona responsable a un contacto',
    source: 'contacto',
    medium: 'outreach',
    campaign: 'gmail_a_dominio',
    content: 'mensaje_a',
    note: 'Solo a contactos que nombra la persona responsable; el agente no envía.',
  },
  {
    channel: 'Invitación a entrevista',
    source: 'entrevista',
    medium: 'interview',
    campaign: 'validacion_c1',
    note: 'Normalmente sin enlace; si lo lleva, usar esta fila.',
  },
  {
    channel: 'Nota en un medio digital (plantilla)',
    source: '<medio>',
    medium: 'nota',
    campaign: 'gmail_a_dominio',
    note: 'Reemplazar <medio> con utmSlug(nombre del medio).',
  },
  {
    channel: 'Charla o comunidad (plantilla)',
    source: '<evento>',
    medium: 'charla',
    campaign: 'taller_correo',
    note: 'Reemplazar <evento> con utmSlug(nombre del evento); va en el QR de la última diapositiva.',
  },
];
