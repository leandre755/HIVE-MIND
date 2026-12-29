import type { Modality, RoutingRequest } from './types.js';

const CHARS_PER_TOKEN = 4;
/** Forfaits : un média ne se facture pas à la longueur de son base64. */
const MEDIA_TOKENS: ReadonlyMap<Modality, number> = new Map<Modality, number>([
  ['image', 1_500],
  ['audio', 4_000],
  ['pdf', 20_000],
  ['video', 60_000],
]);
const MIME_KEYS = ['url', 'mime_type', 'mimeType', 'media_type'] as const;
const HEADER_CHARS = 64;

/** Seul l'en-tête est lu : une image en base64 peut peser plusieurs Mo. */
function mediaHeader(part: Record<string, unknown>): string {
  for (const value of Object.values(part)) {
    if (typeof value !== 'object' || value === null) continue;
    for (const key of MIME_KEYS) {
      const header: unknown = Reflect.get(value, key);
      if (typeof header === 'string') return header.slice(0, HEADER_CHARS).toLowerCase();
    }
  }
  return '';
}

function modalityOfPart(part: Record<string, unknown>): Modality {
  const type = typeof part['type'] === 'string' ? part['type'] : '';
  if (type === 'text') return 'text';
  const header = mediaHeader(part).replace(/^data:/u, '');
  if (header.startsWith('application/pdf')) return 'pdf';
  if (header.startsWith('video/') || type.includes('video')) return 'video';
  if (header.startsWith('audio/') || type.includes('audio')) return 'audio';
  if (header.startsWith('image/') || type.includes('image')) return 'image';
  return type === 'file' || type === 'document' ? 'pdf' : 'text';
}

const lengthAsJson = (value: unknown): number =>
  value === undefined ? 0 : JSON.stringify(value).length;

/** Tout le payload compte : prompt système, historique, appels et schémas d'outils. */
export function measurePayload(request: RoutingRequest): {
  tokens: number;
  modalities: Modality[];
} {
  const found = new Set<Modality>(['text']);
  let characters = lengthAsJson(request.tools);
  let mediaTokens = 0;
  for (const { content, tool_calls } of request.messages) {
    characters += lengthAsJson(tool_calls);
    if (!content) continue;
    if (typeof content === 'string') {
      characters += content.length;
      continue;
    }
    for (const part of content) {
      const modality = modalityOfPart(part);
      found.add(modality);
      mediaTokens += MEDIA_TOKENS.get(modality) ?? 0;
      if (modality === 'text') characters += lengthAsJson(part['text'] ?? part);
    }
  }
  return { tokens: Math.ceil(characters / CHARS_PER_TOKEN) + mediaTokens, modalities: [...found] };
}
