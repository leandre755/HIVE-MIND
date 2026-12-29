import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** 48 bits : deux données d'une même conversation ne reçoivent pas le même nom en pratique. */
const NAME_LENGTH = 12;

/** Nomme et chiffre les données d'une conversation. Ses clés ne servent à aucune autre. */
export interface ConversationCipher {
  /** Même valeur, même nom : rien à réserver entre deux appels simultanés. */
  nameOf(value: string): string;
  seal(token: string, value: string): string;
  /** Lève une erreur si la donnée est altérée ou n'appartient pas à ce jeton. */
  unseal(token: string, sealed: string): string;
}

export function conversationCipher(masterKey: string, chatRef: string): ConversationCipher {
  const derive = (usage: string): Buffer =>
    Buffer.from(hkdfSync('sha256', masterKey, chatRef, `hive-mind/${usage}`, 32));
  const namingKey = derive('placeholder-name');
  const sealingKey = derive('placeholder-value');

  return {
    nameOf: (value) =>
      createHmac('sha256', namingKey).update(value).digest('hex').slice(0, NAME_LENGTH),

    seal(token, value) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, sealingKey, iv).setAAD(Buffer.from(token));
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    },

    unseal(token, sealed) {
      const bytes = Buffer.from(sealed, 'base64');
      const encryptedFrom = IV_BYTES + TAG_BYTES;
      const iv = bytes.subarray(0, IV_BYTES);
      const decipher = createDecipheriv(ALGORITHM, sealingKey, iv, { authTagLength: TAG_BYTES })
        .setAAD(Buffer.from(token))
        .setAuthTag(bytes.subarray(IV_BYTES, encryptedFrom));
      const value = decipher.update(bytes.subarray(encryptedFrom));
      return Buffer.concat([value, decipher.final()]).toString('utf8');
    },
  };
}
