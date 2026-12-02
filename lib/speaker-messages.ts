/**
 * Textos das mensagens de WhatsApp do Arranjo de Oradores.
 *
 * O envio é semiautomático: o app monta o texto completo e abre o WhatsApp com
 * a mensagem pronta; o usuário só confirma o envio dentro do WhatsApp.
 */

/**
 * Endereço fixo do Salão do Reino usado nas mensagens.
 *
 * Link curto por CID do Google Maps (equivalente ao antigo link longo de
 * "place"): abre a ficha do salão com nome, endereço, telefone e foto.
 * O link só com coordenadas (?q=lat,lng) mostra o mapa, mas sem a ficha.
 *
 * CID = 0x4b380f99d556bcaf (extraído do link original de "place").
 */
export const HALL_ADDRESS_URL = 'https://maps.google.com/?cid=5420099304924036271';

const LONG_WEEKDAYS = [
  'domingo',
  'segunda-feira',
  'terça-feira',
  'quarta-feira',
  'quinta-feira',
  'sexta-feira',
  'sábado',
];

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD -> Date local (sem passar por UTC). */
export function parseISODate(iso: string): Date | null {
  const [y, m, d] = (iso || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

/** YYYY-MM-DD -> "domingo, 07/12/2026". */
export function formatTalkDate(iso: string): string {
  const date = parseISODate(iso);
  if (!date) return iso || '—';
  return `${LONG_WEEKDAYS[date.getDay()]}, ${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/** "19:30" ou "19:30:00" -> "19:30". Vazio quando não configurado. */
export function formatTalkTime(time: string): string {
  const match = /^(\d{1,2}):(\d{2})/.exec((time || '').trim());
  if (!match) return '';
  return `${pad(Number(match[1]))}:${match[2]}`;
}

export interface TalkMessageData {
  /** Nome do orador visitante */
  speaker: string;
  /** Data do discurso em YYYY-MM-DD */
  date: string;
  /** Horário do Fim de semana (HH:MM); vazio remove o "às ..." da frase */
  time: string;
  /** Número e tema do esboço */
  outline: string;
  /** Nome da congregação vindo dos Parâmetros */
  congregationName: string;
}

function whenPhrase(data: TalkMessageData): string {
  const date = formatTalkDate(data.date);
  const time = formatTalkTime(data.time);
  return time ? `dia ${date}, às ${time}` : `dia ${date}`;
}

function outlineLine(data: TalkMessageData): string {
  return `• Tema: ${data.outline || 'a confirmar'}`;
}

const DEFAULT_CONGREGATION = 'Congregação Jardim Califórnia';

/**
 * Monta a expressão usada na saudação: "Congregação Jardim Califórnia".
 *
 * - Se os Parâmetros guardarem só "Jardim Califórnia", acrescenta "Congregação".
 * - Se já guardarem o nome completo, não duplica.
 * - Corrige "California" sem acento, gravado por versões antigas do cadastro.
 */
function congregationPhrase(name: string): string {
  const value = (name || '').replace(/\s+/g, ' ').trim();
  if (!value) return DEFAULT_CONGREGATION;

  const withoutPrefix = value.replace(/^congrega[çc][aã]o\s+/i, '').trim();
  const plain = withoutPrefix
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (plain === 'jardim california') return DEFAULT_CONGREGATION;

  return /^congrega[çc][aã]o\b/i.test(value) ? value : `Congregação ${value}`;
}

/** Mensagem enviada na segunda-feira que antecede o discurso. */
export function buildConfirmationMessage(data: TalkMessageData): string {
  return [
    `Olá, irmão ${data.speaker}, tudo bem? Aqui é da ${congregationPhrase(data.congregationName)}.`,
    `Passando apenas para confirmar seu discurso, ${whenPhrase(data)}.`,
    outlineLine(data),
    'Por favor, enviar o número do cântico e, se houver, imagens.',
    `• Endereço do Salão: ${HALL_ADDRESS_URL}`,
  ].join('\n');
}

/** Lembrete enviado na sexta-feira da semana do discurso. */
export function buildReminderMessage(data: TalkMessageData): string {
  return [
    `Olá, irmão ${data.speaker}, tudo bem? Aqui é da ${congregationPhrase(data.congregationName)}.`,
    `Passando para lembrar do seu discurso ${whenPhrase(data)}.`,
    outlineLine(data),
    'Se puder, envie o número do cântico e as imagens.',
    `• Endereço do Salão: ${HALL_ADDRESS_URL}`,
  ].join('\n');
}

/** Link wa.me com a mensagem pronta; null quando o contato não tem dígitos suficientes. */
export function whatsAppUrl(contact: string, message: string): string | null {
  const digits = (contact || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const phone = digits.startsWith('55') && digits.length >= 12 ? digits : `55${digits}`;
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

// ===== Oradores locais enviados a outras congregações =====

export interface OutgoingMessageData {
  /** Nome do orador local enviado */
  speaker: string;
  /** Data do discurso na congregação de destino (YYYY-MM-DD) */
  date: string;
  /** Número e tema do esboço */
  outline: string;
  /** Nome da congregação de origem (a nossa) */
  congregationName: string;
}

/** Confirmação para a congregação de destino, na segunda-feira da semana. */
export function buildOutgoingConfirmationMessage(data: OutgoingMessageData): string {
  return [
    `Olá, irmão, tudo bem? Aqui é da ${congregationPhrase(data.congregationName)}.`,
    `Passando para confirmar que o irmão ${data.speaker} estará com vocês no dia ${formatTalkDate(data.date)}.`,
    `• Tema: ${data.outline || 'a confirmar'}`,
    'Por favor, confirmar o horário e o endereço do salão.',
  ].join('\n');
}

/** Lembrete para a congregação de destino, na sexta-feira da semana. */
export function buildOutgoingReminderMessage(data: OutgoingMessageData): string {
  return [
    `Olá, irmão, tudo bem? Aqui é da ${congregationPhrase(data.congregationName)}.`,
    `Lembrando que o irmão ${data.speaker} estará com vocês no dia ${formatTalkDate(data.date)}.`,
    `• Tema: ${data.outline || 'a confirmar'}`,
    'Qualquer dúvida, estamos à disposição. Obrigado!',
  ].join('\n');
}

export interface DesignationMessageData {
  /** Nome do irmão designado */
  speaker: string;
  /** Congregação onde ele vai falar */
  congregation: string;
  /** Data do discurso (YYYY-MM-DD) */
  date: string;
  /** Horário do discurso na congregação de destino */
  time: string;
  /** Número e tema do esboço */
  outline: string;
  /** Contato da congregação de destino */
  contact: string;
}

/** Aviso ao irmão designado para falar em outra congregação. */
export function buildDesignationMessage(data: DesignationMessageData): string {
  return [
    `Olá, irmão ${data.speaker}, você recebeu a designação de um discurso público na congregação ${data.congregation || 'a confirmar'}.`,
    `Data - ${formatTalkDate(data.date)}`,
    `Horário - ${formatTalkTime(data.time) || 'a confirmar'}`,
    `Tema - ${data.outline || 'a confirmar'}`,
    `Contato da congregação - ${data.contact || 'a confirmar'}`,
  ].join('\n');
}
