import {
  findResponseDefects,
  type ResponseDefect,
} from '../../../providers/layer1/responseDefects.js';
import type { AdapterChatResult } from '../../../providers/types.js';
import { SensitiveVault } from './SensitiveVault.js';

export type QualityIssue = ResponseDefect | 'truncated' | 'secret_leak' | 'unresolved_placeholder';

export interface JudgedCall {
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
  readonly allowlist: readonly string[];
  /** Jetons que le modèle a reçus. Absent quand il a reçu l'original. */
  readonly issuedTokens?: ReadonlySet<string>;
}

/** Selon le fournisseur : `length`, `max_tokens`, `MAX_TOKENS`, `max_output_tokens`. */
const TRUNCATED = /^(?:length|max_(?:output_)?tokens)$/i;
/** Volontairement plus large que la forme exacte : un jeton abîmé doit être reconnu. */
const PLACEHOLDER_LIKE = /\[{0,2}HM_(?:SECRET|JID|EMAIL|IBAN|CARD|PHONE)\w*\]{0,2}/g;

function containsSecret(text: string, allowlist: readonly string[]): boolean {
  const vault = new SensitiveVault(new Set(allowlist));
  vault.scrub(text);
  return Object.hasOwn(vault.counts(), 'SECRET');
}

function hasAlteredPlaceholder(
  { content, toolCalls }: AdapterChatResult,
  issuedTokens: ReadonlySet<string>,
): boolean {
  const written = [content ?? '', ...(toolCalls ?? []).map((call) => call.function.arguments)];
  const mentioned = written.join('\n').match(PLACEHOLDER_LIKE) ?? [];
  return mentioned.some((token) => !issuedTokens.has(token));
}

/** Juge la réponse brute, avant réinsertion des valeurs. Signale seulement : rien n'est rejeté ici. */
export function judgeResponse(response: AdapterChatResult, call: JudgedCall): QualityIssue[] {
  const issues: QualityIssue[] = findResponseDefects(response, call);
  if (TRUNCATED.test(response.finishReason ?? '')) issues.push('truncated');
  if (containsSecret(response.content ?? '', call.allowlist)) issues.push('secret_leak');
  if (call.issuedTokens && hasAlteredPlaceholder(response, call.issuedTokens)) {
    issues.push('unresolved_placeholder');
  }
  return issues;
}
