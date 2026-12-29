import { describe, expect, it } from '@jest/globals';
import { HTMLParser } from 'telegram/extensions/html.js';

// `domutils` est forcé à une version majeure que `telegram` n'a pas prévue.
describe('Analyse HTML de telegram avec le domutils forcé', () => {
  it('extrait le texte et les entités', () => {
    const [text, entities] = HTMLParser.parse('<b>gras</b> <a href="https://x.y">lien</a> a&lt;b');
    expect(text).toBe('gras lien a<b');
    expect(entities.map(({ className, offset, length }) => [className, offset, length])).toEqual([
      ['MessageEntityBold', 0, 4],
      ['MessageEntityTextUrl', 5, 4],
    ]);
  });
});
