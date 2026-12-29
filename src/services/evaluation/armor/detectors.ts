import { SECRET_PATTERNS } from './secretPatterns.js';

export type SensitiveKind = 'SECRET' | 'JID' | 'EMAIL' | 'IBAN' | 'CARD' | 'PHONE';

export interface Detector {
  readonly kind: SensitiveKind;
  readonly pattern: RegExp;
  /** Écarte les correspondances de forme qui ne sont pas de vraies données. */
  readonly confirm?: (candidate: string) => boolean;
}

const SEPARATORS_IN_A_ROW = /[ \u00a0\u202f.-]{2}/;

/** « +33612345678 2026 » : un numéro écrit d'un bloc est complet. */
const GROUP_AFTER_COMPACT_NUMBER = /\d{8}[ \u00a0\u202f.-]/;

/** Visa, Mastercard et Maestro, Amex, Diners, JCB, puis Discover et UnionPay. */
const CARD_ISSUERS: readonly RegExp[] = [
  /^4(?:\d{12}|\d{15}|\d{18})$/,
  /^(?:5\d|2[2-7]|35)\d{14}$/,
  /^3[47]\d{13}$/,
  /^3[068]\d{12}$/,
  /^6\d{15,18}$/,
];

/**
 * Registre SWIFT, territoires rattachés, puis pays qui emploient ce format sans y être inscrits.
 * L'Algérie et la Guinée-Bissau ont deux longueurs selon les sources.
 */
const IBAN_FORMATS: ReadonlySet<string> = new Set(
  [
    'AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27',
    'DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28',
    'IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22',
    'MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24',
    'SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30',
    'AX18 BL27 GF27 GP27 MF27 MQ27 NC27 PF27 PM27 RE27 TF27 WF27 YT27',
    'AO25 BF28 BJ28 CF27 CG27 CI28 CM27 CV25 DZ24 DZ26 GA27 GQ27 GW25 GW28 IR26 KM27 MA28 MG27',
    'ML28 MZ25 NE28 SN28 TD27 TG28',
  ]
    .join(' ')
    .split(' '),
);

const digitsOf = (value: string): string => value.replace(/\D/g, '');

function passesLuhn(value: string): boolean {
  let total = 0;
  let isDoubled = false;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    const digit = value.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) continue;
    const weighted = isDoubled ? digit * 2 : digit;
    total += weighted > 9 ? weighted - 9 : weighted;
    isDoubled = !isDoubled;
  }
  return total % 10 === 0;
}

/** Le préfixe d'émetteur écarte les horodatages, dont un sur dix passe la clé de Luhn. */
function isCardNumber(value: string): boolean {
  if (value.length < 13 || !/^[2-6]/.test(value) || !passesLuhn(value)) return false;
  const digits = digitsOf(value);
  return CARD_ISSUERS.some((issuer) => issuer.test(digits));
}

function passesIbanChecksum(compact: string): boolean {
  let remainder = 0;
  for (const character of compact.slice(4) + compact.slice(0, 4)) {
    const digit = parseInt(character, 36);
    remainder = (remainder * (digit > 9 ? 100 : 10) + digit) % 97;
  }
  return remainder === 1;
}

/** La longueur fixée par pays départage l'IBAN du mot en capitales qui le suit. */
function isIban(value: string): boolean {
  const compact = value.replace(/[\s-]/g, '');
  const format = `${compact.slice(0, 2).toUpperCase()}${compact.length}`;
  return IBAN_FORMATS.has(format) && passesIbanChecksum(compact);
}

function isPhoneNumber(value: string): boolean {
  if (GROUP_AFTER_COMPACT_NUMBER.test(value)) return false;
  const { length } = digitsOf(value);
  return length >= 9 && length <= 15 && !SEPARATORS_IN_A_ROW.test(value);
}

/**
 * Ordre significatif : du plus spécifique au plus général.
 * Un quantificateur suivi d'un élément obligatoire est borné, pour rester linéaire.
 */
export const DETECTORS: readonly Detector[] = [
  ...SECRET_PATTERNS.map((pattern): Detector => ({ kind: 'SECRET', pattern })),
  {
    // Les anciens groupes WhatsApp portent le numéro de leur créateur : `<numéro>-<date>@g.us`.
    kind: 'JID',
    pattern: /\b\d[\d:-]{5,45}@(?:s\.whatsapp\.net|c\.us|lid|g\.us)\b/g,
  },
  {
    // Ni version de paquet (`lodash@4.17.21`), ni image haute densité (`logo@2x.png`).
    kind: 'EMAIL',
    pattern: /\b[\w.+-]{1,64}@(?!\dx\.)[\w-][\w.-]{0,190}\.[A-Za-z]{2,24}\b/g,
  },
  {
    kind: 'IBAN',
    pattern: /\b[A-Z]{2}\d{2}[A-Z0-9 \u00a0\u202f-]{10,45}[A-Z0-9]\b/gi,
    confirm: isIban,
  },
  {
    kind: 'CARD',
    pattern: /\b\d[\d \u00a0\u202f-]{11,36}\d\b/g,
    confirm: isCardNumber,
  },
  {
    kind: 'PHONE',
    pattern: /(?<!\w|\d\.)(?:\+|00)[1-9][\d ()\u00a0\u202f.-]{6,28}\d(?!\w)/g,
    confirm: isPhoneNumber,
  },
  {
    // Même séparateur partout : `05-12-2026 14:30` est une date.
    kind: 'PHONE',
    pattern: /(?<!\w|\d\.)0[1-9]([ \u00a0\u202f.-]?)\d{2}\1\d{2}\1\d{2}\1\d{2}(?!\w)/g,
  },
];
