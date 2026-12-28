import { stripVTControlCharacters } from 'node:util';

const graphemes = new Intl.Segmenter('fr', { granularity: 'grapheme' });
const WIDE_EMOJI = /\p{Emoji_Presentation}|\uFE0F/u;

/** Nombre de colonnes occupées dans le terminal : couleurs ignorées, 2 par emoji. */
export function visibleWidth(text: string): number {
  return [...graphemes.segment(stripVTControlCharacters(text))].reduce(
    (width, { segment }) => width + (WIDE_EMOJI.test(segment) ? 2 : 1),
    0,
  );
}

export function padVisible(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - visibleWidth(text)));
}
