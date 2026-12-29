import { parseToolArguments } from '../../../utils/toolCallExtractor.js';

/** Exécute l'outil nommé dans ses arguments : c'est ce dernier qui compte. */
const UNIVERSAL_TOOL = 'use_tool';

/**
 * La configuration ne peut pas les autoriser : un secret remis à un outil d'envoi serait lu par un
 * humain, et l'outil universel mènerait à tous les autres.
 */
const FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  UNIVERSAL_TOOL,
  'send_message',
  'send_email',
  'send_file',
  'send_files',
  'send_contact',
  'send_sticker',
  'create_sticker',
  'create_poll',
  'text_to_speech',
  'generate_pdf_report',
]);

/** Outils qui reçoivent la vraie valeur d'un secret ; les autres gardent le jeton. */
export function toolsReceivingSecrets(configured: readonly string[] = []): string[] {
  return configured.filter((tool) => !FORBIDDEN_TOOLS.has(tool));
}

export function mayReceiveSecrets(
  toolName: string,
  serializedArguments: string,
  secretTools: readonly string[],
): boolean {
  if (toolName !== UNIVERSAL_TOOL) return secretTools.includes(toolName);
  const target = parseToolArguments<{ tool_name?: unknown }>(serializedArguments)?.tool_name;
  return typeof target === 'string' && secretTools.includes(target);
}
