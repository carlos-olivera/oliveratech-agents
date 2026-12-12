import { BRAND_NOTICE } from './policy.js';
import { buildUtmUrl, type UtmParams } from './utm.js';

/**
 * Copy bank of cycle 1 (Spanish, Bolivia). Pure data: the generators turn it into drafts and lint every
 * one of them. No prices (no prices in pieces unless the owner confirms them; if a price is ever added it
 * must be a `{{price:<sku>}}` placeholder resolved from the platform's get_prices tool).
 * Nothing here names Kaia Pay or ElevenLabs. Contact = the web chat and hola@oliveratech.com.
 *
 * Signed pieces use the sender from OT_OWNER_NAME / OT_OWNER_BIO. When they are not set, the text keeps
 * `{{tu_nombre}}` / `{{tu_bio}}`: the draft gets a `placeholder_to_fill` warning (never an error) and the
 * human fills them in before using it.
 */

/** Who signs outreach and the authority post. null = leave a {{placeholder}} for the human to fill. */
export interface Owner {
  name: string | null;
  bio: string | null;
}

export const NO_OWNER: Owner = { name: null, bio: null };

const nameOf = (o: Owner) => o.name ?? '{{tu_nombre}}';
const bioOf = (o: Owner) => o.bio ?? '{{tu_bio}}';
const sentence = (t: string) => (/[.!?…}]$/.test(t) ? t : `${t}.`);

export interface AdGroupCopy {
  key: string;
  intent: string;
  keywords: Array<{ text: string; match: 'phrase' | 'exact' }>;
  headlines: string[];
  descriptions: string[];
  utm: UtmParams;
}

export const AD_GROUPS: readonly AdGroupCopy[] = [
  {
    key: 'grupo1_correo',
    intent: 'Intención de correo: quien busca dejar el @gmail por un correo con dominio propio.',
    keywords: [
      { text: 'correo con dominio propio', match: 'phrase' },
      { text: 'correo corporativo para empresa', match: 'phrase' },
      { text: 'correo empresarial bolivia', match: 'phrase' },
      { text: 'cambiar de gmail a correo empresarial', match: 'phrase' },
      { text: 'correo profesional para emprendimiento', match: 'phrase' },
      { text: 'correo para startup', match: 'phrase' },
    ],
    headlines: [
      'Correo con tu dominio',
      'Cotiza en 2 minutos',
      'Paga en Bs con QR',
      'De Gmail a tu empresa',
      'Correo para tu startup',
      'Soporte en español',
      'Con factura SIN',
      'Correo corporativo',
      'Cotización en el chat',
      'Pago anual en bolivianos',
    ],
    descriptions: [
      'Pasa de @gmail a correo con tu dominio. Cotiza en minutos y paga en bolivianos con QR.',
      'Cotización inmediata en el chat. Soporte en español y factura.',
      'Correo profesional para tu equipo con Google Workspace. Pago anual en bolivianos.',
    ],
    utm: { source: 'google', medium: 'cpc', campaign: 'grupo1_correo', content: 'rsa_a' },
  },
  {
    key: 'grupo2_workspace',
    intent: 'Intención de producto: quien ya busca Google Workspace en Bolivia y quiere pagar en bolivianos.',
    keywords: [
      { text: 'google workspace bolivia', match: 'exact' },
      { text: 'google workspace precio bolivianos', match: 'phrase' },
      { text: 'comprar google workspace en bolivianos', match: 'phrase' },
      { text: 'google workspace factura bolivia', match: 'phrase' },
    ],
    headlines: [
      'Cotiza en 2 minutos',
      'Paga en Bs con QR',
      'Con factura SIN',
      'Alta con tu dominio',
      'Pago anual en bolivianos',
      'Soporte en español',
      'Cotización en el chat',
      'Puesta en marcha rápida',
      'Para pymes en Bolivia',
    ],
    descriptions: [
      'Correo profesional para tu equipo con Google Workspace. Pago anual en bolivianos.',
      'Cotización inmediata en el chat. Soporte en español y factura.',
      // Uses "revendedor": only if the owner approves this exact text AND the landing page says it too.
      'Correo de tu empresa con Google Workspace. Revendedor independiente; pago anual.',
    ],
    utm: { source: 'google', medium: 'cpc', campaign: 'grupo2_workspace', content: 'rsa_a' },
  },
];

export const AD_NEGATIVES: readonly string[] = [
  'gratis',
  'login',
  'iniciar sesión',
  'iniciar sesion',
  'descargar',
  'crack',
  'empleo',
  'curso',
  'tutorial',
  'soporte técnico de google',
  'gmail.com',
];

/** Brand and legal requirements for the landing page that every ad points to (checked by a human). */
export const LANDING_REQUIREMENTS: readonly string[] = [
  `Aviso visible: «${BRAND_NOTICE}»`,
  'Dice con claridad que Olivera Tech es un revendedor independiente (solo si la persona responsable aprueba esa frase).',
  'El chat (texto y voz) está visible sin scroll y declara que atiende una IA.',
  'El chat guarda utm_source, utm_medium, utm_campaign y utm_content de la URL en la sesión (sin cookies de terceros).',
  'La plataforma ignora y no guarda gclid, gbraid, wbraid ni fbclid. Etiquetado automático de la cuenta de Google Ads: DESACTIVADO.',
  'Sin píxel de Meta ni etiqueta de Google (Privacidad v1.1).',
];

export interface PostCopy {
  id: string;
  hook: number;
  angle: string;
  body: string;
  firstComment: string;
  hashtags: string[];
  utm: UtmParams;
  notes: string[];
  /** Enabled by a board decision (public statement that agents run the business). */
  aiStatement?: boolean;
}

const link = (u: UtmParams) => buildUtmUrl(u);

const U = (campaign: string, hook: number): UtmParams => ({
  source: 'linkedin',
  medium: 'organic',
  campaign,
  content: `gancho${hook}`,
});

export const linkedinPosts = (owner: Owner = NO_OWNER): readonly PostCopy[] => [
  {
    id: 'gancho2-checklist',
    hook: 2,
    angle: 'Utilidad práctica (checklist)',
    body: [
      'Checklist de 7 pasos para pasar de Gmail a un correo con tu dominio sin perder el historial:',
      '',
      '1. Confirma que el dominio de tu empresa es tuyo y que sabes quién lo administra.',
      '2. Lista los buzones: quién necesita uno propio, qué alias hacen falta (ventas@, soporte@).',
      '3. Prepara la migración del historial antes de cambiar nada: correo, contactos y calendario.',
      '4. Configura los registros del dominio (MX, SPF, DKIM y DMARC) para que tus correos no caigan en spam.',
      '5. Activa la doble verificación en todas las cuentas desde el primer día.',
      '6. Avisa a clientes y proveedores y deja un reenvío temporal desde el @gmail anterior.',
      '7. Cuando todo funcione, cierra los accesos viejos y deja un responsable de las cuentas.',
      '',
      'Si lo haces en orden, el cambio se nota poco hacia afuera y mucho hacia adentro.',
      '',
      '¿Cuál de los siete pasos te frena hoy? Cuéntame y te digo cómo lo resolvería.',
      '',
      'Transparencia: fundé Olivera Tech, que ofrece este servicio con pago en bolivianos por QR.',
    ].join('\n'),
    firstComment: `Si quieres que te cotice el paso a tu dominio, el chat está aquí: ${link(U('guia_migracion', 2))}`,
    hashtags: ['#Bolivia', '#Pymes', '#Productividad'],
    utm: U('guia_migracion', 2),
    notes: ['Gancho 2 de la lista aprobada. La persona responsable publica; el agente no publica.'],
  },
  {
    id: 'gancho1-gmail',
    hook: 1,
    angle: 'Dolor y confianza',
    body: [
      'Tu empresa ya factura, pero tus clientes siguen escribiendo a un @gmail.com.',
      '',
      'Es muy común en agencias, equipos de software y tiendas en línea pequeñas: la empresa creció y el correo se quedó igual que el del primer día.',
      '',
      'Tres costos silenciosos de seguir así:',
      '1. Confianza: una propuesta enviada desde un @gmail.com pesa menos que una enviada desde tu dominio.',
      '2. Control: si alguien se va, se lleva el correo con toda la historia de tus clientes.',
      '3. Seguridad: cuentas personales mezcladas con las del negocio, sin doble verificación obligatoria.',
      '',
      'Pasar a un correo con tu dominio no significa perder lo que ya tienes: con un plan, el historial se migra.',
      '',
      '¿Cómo está hoy el correo de tu empresa?',
      '',
      'Transparencia: fundé Olivera Tech, que ofrece este servicio con pago en bolivianos por QR.',
    ].join('\n'),
    firstComment: `Si quieres ver cómo sería para tu equipo, puedes preguntar en el chat: ${link(U('gmail_a_dominio', 1))}`,
    hashtags: ['#Bolivia', '#Pymes', '#Emprendimiento'],
    utm: U('gmail_a_dominio', 1),
    notes: [
      'Gancho 1. La persona responsable confirma que la afirmación «es muy común» refleja lo que ve en su entorno.',
    ],
  },
  {
    id: 'gancho5-agentes-ia',
    hook: 5,
    angle: 'Construir en público (viralidad con transparencia)',
    aiStatement: true,
    body: [
      'Construyendo en público: una empresa boliviana que vende correo con dominio, atendida por agentes de IA y con una persona que aprueba.',
      '',
      'Así funciona Olivera Tech hoy:',
      '• Quien entra al chat de la web habla con una IA, y se le dice desde el primer mensaje.',
      '• La IA responde, cotiza y prepara el cobro con QR en bolivianos. Los precios salen del sistema, nunca de la memoria del modelo.',
      '• Lo que no puede decidir una IA lo decido yo: los pedidos grandes, cualquier mensaje que salga sin que el cliente haya escrito antes y todo lo que implique gasto.',
      '• Cada agente tiene su propio acceso, un tope de gasto diario y registro de lo que hizo.',
      '',
      'Lo que he aprendido hasta ahora:',
      '1. {{aprendizaje_1: algo real que cambió en el proceso}}',
      '2. {{aprendizaje_2: un error real y cómo se corrigió}}',
      '',
      'Si quieres ver cómo se comporta, prueba el chat y dime qué falla. Es lo que más me ayuda a mejorarlo.',
      '',
      'Transparencia: fundé Olivera Tech.',
    ].join('\n'),
    firstComment: `Para probar el chat: ${link(U('construir_en_publico', 5))}`,
    hashtags: ['#IA', '#Bolivia', '#ConstruirEnPublico'],
    utm: U('construir_en_publico', 5),
    notes: [
      'Gancho 5, habilitado por el directorio: se declara públicamente que lo operan agentes de IA.',
      'La persona responsable rellena los dos aprendizajes con hechos reales. No inventar resultados ni cifras.',
      'No nombrar proveedores internos, otros productos ni secretos. No exagerar la autonomía.',
    ],
  },
  {
    id: 'gancho3-startups',
    hook: 3,
    angle: 'Dato del ecosistema',
    body: [
      'De 154 startups bolivianas, 49 dejaron de operar en un año (Mapeo TIC Bolivia 2026).',
      '',
      'No sugiero que la causa sea el correo ni nada tan simple: cerrar tiene muchos motivos, casi todos de mercado y de capital.',
      '',
      'Pero hay cosas básicas que sí están al alcance de un equipo pequeño y que no deberían ser la razón de un problema:',
      '• Un correo con tu dominio, que sea de la empresa y no de una persona.',
      '• Doble verificación en todas las cuentas.',
      '• Accesos por persona y por rol, y un responsable cuando alguien se va.',
      '• Una forma de cobrar y facturar que el cliente ya conoce.',
      '',
      'Lo básico no hace crecer a una empresa, pero evita sustos que cuestan semanas.',
      '',
      '¿Qué más agregarías a esa lista?',
      '',
      'Transparencia: fundé Olivera Tech, que ofrece correo con dominio con pago en bolivianos por QR.',
    ].join('\n'),
    firstComment: `Fuente del dato: Mapeo TIC Bolivia 2026 (Fundación Emprender Futuro). Si quieres cotizar tu correo con dominio: ${link(U('startups_2026', 3))}`,
    hashtags: ['#Startups', '#Bolivia', '#Emprendimiento'],
    utm: U('startups_2026', 3),
    notes: [
      'Dato verificado en fuentes públicas (ABI, Construmarket y Fundación Emprender Futuro, oct 2026). Revisar el enlace de la fuente antes de publicar.',
      'No afirmar causalidad entre el correo y el cierre de startups.',
    ],
  },
  {
    id: 'gancho4-trayectoria',
    hook: 4,
    angle: 'Autoridad (trayectoria aprobada)',
    body: [
      'Cuando lideré equipos grandes aprendí que el primer día de una persona se define por tres cosas: su correo, sus accesos y su doble verificación.',
      '',
      'Si eso está bien, la persona empieza a trabajar. Si no, pasa la primera semana pidiendo permisos.',
      '',
      'Una empresa de 5 personas no necesita un área de TI para hacerlo bien. Necesita tres decisiones:',
      '1. Un correo con el dominio de la empresa para cada persona.',
      '2. Doble verificación obligatoria desde el día uno.',
      '3. Una lista de qué cuentas y herramientas tiene cada quien, y quién las revoca cuando se va.',
      '',
      `Soy ${nameOf(owner)}. ${sentence(bioOf(owner))} Hoy construyo Olivera Tech, que ofrece esto a pymes bolivianas.`,
      '',
      '¿Cuál de las tres decisiones te falta?',
    ].join('\n'),
    firstComment: `Si quieres que te cotice el correo con tu dominio, el chat está aquí: ${link(U('dia_uno_equipos', 4))}`,
    hashtags: ['#Liderazgo', '#Bolivia', '#Pymes'],
    utm: U('dia_uno_equipos', 4),
    notes: [
      'VALIDAR CON LA PERSONA RESPONSABLE: que la frase de apertura refleje su experiencia. Nombre y bio salen de OT_OWNER_NAME y OT_OWNER_BIO (la bio que aprobó); no añadir cargos ni opiniones.',
    ],
  },
  {
    id: 'gancho6-seguridad',
    hook: 6,
    angle: 'Seguridad básica para pymes',
    body: [
      'Tres fallas de seguridad que veo evitables en equipos pequeños:',
      '',
      '1. Sin doble verificación. Una contraseña filtrada basta para entrar al correo de la empresa. Activarla toma minutos y se exige a todos.',
      '2. Cuentas compartidas. «ventas@» con una sola contraseña que sabe medio equipo. Cuando alguien se va, nadie sabe qué cambiar. Mejor: una cuenta por persona y alias para lo compartido.',
      '3. Accesos que no se revocan. Quien se fue sigue con acceso a documentos y clientes. Una lista de accesos por persona y un paso de salida lo evitan.',
      '',
      'Nada de esto requiere un equipo de seguridad. Requiere decidir quién es responsable de las cuentas.',
      '',
      '¿Cuál de las tres tiene tu empresa hoy?',
      '',
      'Transparencia: fundé Olivera Tech, que ofrece correo con dominio para pymes con pago en bolivianos por QR.',
    ].join('\n'),
    firstComment: `Si necesitas ordenar esto con un correo con dominio propio, puedes preguntar en el chat: ${link(U('seguridad_basica', 6))}`,
    hashtags: ['#Ciberseguridad', '#Pymes', '#Bolivia'],
    utm: U('seguridad_basica', 6),
    notes: [
      'Ángulo 4 de los medios, adaptado a LinkedIn. La persona responsable confirma que «veo evitables» refleja su criterio.',
    ],
  },
];

export interface MessageCopy {
  id: string;
  title: string;
  body: string;
  notes: string[];
}

/** Messages the owner may send to people THEY name. Placeholders are filled by a human; no contact data is stored. */
export const outreachMessages = (owner: Owner = NO_OWNER): readonly MessageCopy[] => [
  {
    id: 'a-directo',
    title: 'Mensaje A · dueño de agencia, software o tienda en línea',
    body: [
      `Hola {{nombre}}, soy ${nameOf(owner)}. Estoy lanzando Olivera Tech, una empresa pequeña que ayuda a equipos de {{tipo_de_empresa}} a pasar del @gmail a un correo con su propio dominio, pagando en bolivianos por QR.`,
      '',
      'Antes de venderle nada a nadie, estoy hablando con dueños como tú para entender cómo lo resuelven hoy. ¿Te parece si te hago 5 preguntas en una llamada de 20 minutos?',
      '',
      'Si prefieres, escríbeme por aquí o a hola@oliveratech.com. Gracias.',
    ].join('\n'),
    notes: [
      'Solo para contactos que la persona responsable nombra. No incluye precios ni enlaces: primero la conversación.',
    ],
  },
  {
    id: 'b-referencia',
    title: 'Mensaje B · pedir una presentación',
    body: [
      `Hola {{nombre}}, soy ${nameOf(owner)}. Estoy validando una idea para equipos pequeños de tecnología y negocios digitales que todavía usan un @gmail para la empresa.`,
      '',
      '¿Conoces a alguien con una agencia, una empresa de software o una tienda en línea pequeña que quiera conversar 20 minutos conmigo? No vendo nada en esa llamada: quiero aprender.',
      '',
      'Puedes responderme por aquí o escribir a hola@oliveratech.com. Gracias por el tiempo.',
    ].join('\n'),
    notes: ['Pide una presentación, no una venta.'],
  },
  {
    id: 'c-seguimiento-post',
    title: 'Mensaje C · seguimiento a quien comentó una publicación',
    body: [
      'Hola {{nombre}}, vi tu comentario en mi publicación sobre {{tema_de_la_publicacion}} y me pareció muy útil. Gracias.',
      '',
      'Si te sirve, puedo contarte cómo lo estamos resolviendo en Olivera Tech para equipos pequeños. Escríbeme por aquí o a hola@oliveratech.com cuando quieras.',
    ].join('\n'),
    notes: ['Solo a quien ya interactuó. La persona responsable lo envía; el agente no.'],
  },
];

export const INTERVIEW_QUESTIONS: readonly string[] = [
  '¿Qué correo usa hoy tu empresa (Gmail personal, dominio propio, otro) y cuántas personas lo usan?',
  '¿Cuánto pagan hoy por sus herramientas de correo y trabajo en equipo, y por qué no pagan, si no pagan?',
  'Si tuvieras que pagar una herramienta en dólares desde Bolivia, ¿cómo lo harías y qué dificultad tendrías?',
  '¿Les importa recibir una factura del SIN por esa compra? ¿Para qué la usan?',
  '¿Pagarías un año por adelantado, con QR, a una marca nueva? ¿Qué tendría que pasar para que lo hicieras?',
  '¿Qué te daría confianza para comprarle a una empresa que no conoces (foto del fundador, referencias, teléfono, otra cosa)?',
  '¿Sabes cuánto cuesta esa herramienta si la compras directamente a Google? ¿De dónde sacaste ese dato?',
];

export const INTERVIEW_RECORD_FIELDS: readonly string[] = [
  'tipo de empresa (agencia, software, tienda en línea, otro)',
  'tamaño del equipo',
  'correo actual',
  'gasto actual en herramientas',
  'forma de pago en dólares',
  'importa la factura del SIN (sí/no)',
  'pagaría un año adelantado por QR (sí/no/depende)',
  'qué le da confianza',
  'conoce el precio directo de Google (sí/no, cuánto)',
  'frases textuales útiles',
];

export const interviewInvites = (owner: Owner = NO_OWNER): readonly MessageCopy[] => [
  {
    id: 'invitacion-corta',
    title: 'Invitación a entrevista · versión corta',
    body: [
      `Hola {{nombre}}, soy ${nameOf(owner)}. Estoy hablando con dueños de agencias, empresas de software y tiendas en línea para entender cómo manejan el correo y las herramientas de su equipo.`,
      '',
      '¿Me regalas 20 minutos esta semana? No te voy a vender nada; quiero aprender de tu experiencia. Si quieres, tomo notas sin tu nombre.',
      '',
      'Respóndeme por aquí o escribe a hola@oliveratech.com. Gracias.',
    ].join('\n'),
    notes: [
      'Lo envía la persona responsable a quien elige. Las entrevistas corren en paralelo y no bloquean el arranque.',
    ],
  },
  {
    id: 'invitacion-contexto',
    title: 'Invitación a entrevista · versión con contexto',
    body: [
      `Hola {{nombre}}, soy ${nameOf(owner)}, de Olivera Tech: una empresa pequeña, operada con agentes de IA y una persona que aprueba, que ayuda a pymes a tener correo con su propio dominio.`,
      '',
      'Antes de ofrecer nada quiero escuchar a dueños de {{tipo_de_empresa}}: qué usan hoy, cómo pagan sus herramientas y qué les daría confianza al comprar. Son 20 minutos, sin compromiso de compra.',
      '',
      '¿Qué día te acomoda? Puedes responder aquí o a hola@oliveratech.com.',
    ].join('\n'),
    notes: ['Declara la IA con transparencia, como decidió el directorio.'],
  },
];

/** The copy bank with {{placeholders}} for the sender (what tests and exports without config see). */
export const LINKEDIN_POSTS = linkedinPosts();
export const OUTREACH_MESSAGES = outreachMessages();
export const INTERVIEW_INVITES = interviewInvites();
