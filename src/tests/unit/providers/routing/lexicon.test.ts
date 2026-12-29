import { describe, expect, it } from '@jest/globals';
import * as lexicon from '../../../../providers/layer1/routing/lexicon.js';
import {
  countDistinctTerms,
  countEnumeratedItems,
  normalizeText,
} from '../../../../providers/layer1/routing/textMatching.js';

const { THEME_TERMS, CHAT_THEMES, DELIBERATION_THEMES, ...others } = lexicon;
const LISTS: [string, readonly string[]][] = [...THEME_TERMS, ...Object.entries(others)];

const count = (text: string, terms: readonly string[]): number =>
  countDistinctTerms(normalizeText(text), terms);

describe('lexique', () => {
  it.each(LISTS)('%s : chaque terme est non vide, normalisé et unique', (_name, terms) => {
    expect(terms.filter((term) => term.trim() === '')).toEqual([]);
    expect(terms.filter((term) => normalizeText(term) !== term)).toEqual([]);
    expect(new Set(terms).size).toBe(terms.length);
  });

  it.each(LISTS)(
    '%s : aucun terme n’en contient un autre, qui serait compté deux fois',
    (_n, terms) => {
      const nested = terms.filter((term) =>
        terms.some((longer) => longer !== term && longer.includes(term)),
      );
      expect(nested).toEqual([]);
    },
  );

  it('range chaque thème dans une seule des deux catégories', () => {
    const all = [...CHAT_THEMES, ...DELIBERATION_THEMES];
    expect([...THEME_TERMS.keys()].sort()).toEqual([...all].sort());
  });
});

describe('countDistinctTerms', () => {
  it.each([
    ['supprime les bases de données', others.SENSITIVE_OBJECTS],
    ['Analyse ces COMPROMIS !', others.REASONING_TERMS],
    ["continue jusqu'à ce que ce soit fini", others.STRONG_HORIZON_TERMS],
    ['deux réactions chimiques', THEME_TERMS.get('physique_chimie') ?? []],
    ['ajoute des tests unitaires', THEME_TERMS.get('coding') ?? []],
  ])('reconnaît « %s »', (text, terms) => {
    expect(count(text, terms)).toBeGreaterThan(0);
  });

  it.each([
    ['le produit est bon', others.SENSITIVE_OBJECTS],
    ['une apicultrice', THEME_TERMS.get('coding') ?? []],
    ['un payeur', others.FINANCIAL_ACTIONS],
  ])('ne coupe pas les mots : « %s »', (text, terms) => {
    expect(count(text, terms)).toBe(0);
  });

  it('compte une fois un terme répété', () => {
    expect(count('puis ceci, puis cela, étapes et étape', others.DEPENDENCY_TERMS)).toBe(2);
  });

  it('ne trouve rien dans un texte vide', () => {
    expect(normalizeText(' …! ')).toBe('  ');
    expect(count('', others.TASK_TERMS)).toBe(0);
  });
});

describe('countEnumeratedItems', () => {
  it.each([
    ['coût, latence, fiabilité et maintenabilité', 4],
    ['choisis entre rapide, fiable ou simple', 3],
    ['Un texte, mais long et assez pénible à lire pour tout le monde', 0],
    ['compare 3,5 et 4,2', 0],
    ['pommes et poires', 0],
    ['rouge, vert. bleu, jaune', 0],
    ['', 0],
  ])('« %s » → %i', (text, expected) => {
    expect(countEnumeratedItems(text)).toBe(expected);
  });
});
