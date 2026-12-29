import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { z } from 'zod';
import { describeError, extractErrorMessage } from '../../../utils/errorMessages.js';
import { installReadableConsole } from '../../../utils/readableConsole.js';

const postgrestError = {
  message: 'TypeError: fetch failed',
  details:
    'TypeError: fetch failed\n\nCaused by: Error: connect ECONNREFUSED 127.0.0.1:9 (ECONNREFUSED)\n    at fetch (node:internal:1:1)',
  hint: '',
  code: '',
};
const withFields = (message: string, fields: object) => Object.assign(new Error(message), fields);

const fetchError = (cause: string) =>
  withFields('fetch failed', { cause: withFields(cause, { code: cause }) });

describe('extractErrorMessage', () => {
  it.each<[unknown, string]>([
    [new Error('boom'), 'boom'],
    ['texte', 'texte'],
    [postgrestError, 'TypeError: fetch failed'],
    [withFields('', { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    [new TypeError(''), 'TypeError'],
    [{}, 'Unknown error'],
    [undefined, 'Unknown error'],
    [null, 'Unknown error'],
    [42, '42'],
  ])('reads %p', (error, expected) => {
    expect(extractErrorMessage(error)).toBe(expected);
  });
});

describe('describeError', () => {
  it.each<[string, unknown, RegExp]>([
    ['an unreachable service', postgrestError, /injoignable/],
    [
      'a nested network cause',
      withFields('Request failed', { cause: withFields('', { code: 'ENOTFOUND' }) }),
      /injoignable/,
    ],
    ['a full disk', withFields('write', { code: 'ENOSPC' }), /disque est plein/],
    ['a missing column', { code: '42703', message: 'x' }, /Rejouez .*supabase_setup\.sql/],
    ['a missing table', { code: 'PGRST205', message: 'x' }, /supabase_setup\.sql/],
    ['a refused key', 'Invalid API key', /clé est refusée/],
    ['a certificate problem', fetchError('SELF_SIGNED_CERT_IN_CHAIN'), /connexion sécurisée/],
    ['http and https mixed up', fetchError('ERR_SSL_WRONG_VERSION_NUMBER'), /http ou https/],
    ['a dropped connection', fetchError('UND_ERR_SOCKET'), /coupé la connexion/],
    ['an unexplained request failure', fetchError('bad port'), /n'a pas abouti.*bad port/],
    ['status 401', { status: 401, message: 'no' }, /clé est refusée/],
    ['status 429', { status: 429, message: 'no' }, /limite du service/],
    ['a missing file', withFields('x', { code: 'ENOENT', path: '/a/b' }), /introuvable : \/a\/b/],
    ['a forbidden file', withFields('x', { code: 'EPERM', path: '/a/b' }), /refusé : \/a\/b/],
    ['another file error', withFields('occupé', { code: 'EBUSY', path: '/a' }), /^occupé$/],
  ])('explains %s', (_name, error, expected) => {
    expect(describeError(error)).toMatch(expected);
  });

  it('keeps the address, the table and the operation in the explanation', () => {
    expect(describeError(postgrestError)).toContain('ECONNREFUSED 127.0.0.1:9');
    expect(describeError(fetchError('getaddrinfo ENOTFOUND abcd.supabase.co'))).toMatch(
      /injoignable.*\[getaddrinfo ENOTFOUND abcd\.supabase\.co\]/,
    );
    expect(describeError("Could not find the table 'public.alerts'")).toContain('public.alerts');
    const planError = withFields('Plan impossible', { cause: new Error('too many requests') });
    expect(describeError(planError)).toMatch(/limite.*Plan impossible ← too many requests/);
  });

  it('hides the text quoted by JSON.parse', () => {
    const parse = () => JSON.parse('{"openai": sk-value}') as unknown;
    expect(parse).toThrow(/sk-value/);
    try {
      parse();
    } catch (error) {
      expect(describeError(error)).toBe('Le contenu JSON est mal écrit.');
      expect(describeError(extractErrorMessage(error))).toBe('Le contenu JSON est mal écrit.');
    }
    expect.assertions(3);
  });

  it('does not explain the same error twice', () => {
    const once = describeError(postgrestError);
    expect(describeError(once)).toBe(once);
  });

  it('names the invalid settings instead of printing JSON', () => {
    const schema = z.object({ redis: z.object({ url: z.string() }) });
    const text = describeError(schema.safeParse({ redis: { url: 3 } }).error);
    expect(text).toMatch(/^Réglages invalides : redis\.url \(/);
    expect(text).not.toContain('{');
    expect(describeError(schema.safeParse(3).error)).toContain('racine (');
  });

  it('keeps the message of an unknown error, without its stack', () => {
    expect(describeError('Cas rare\n    at run (file.ts:1:2)\n    at main (file.ts:3:4)')).toBe(
      'Cas rare',
    );
  });

  it('stops on a circular cause', () => {
    const error = new Error('boucle');
    error.cause = error;
    expect(describeError(error)).toBe('boucle');
  });
});

describe('installReadableConsole', () => {
  const original = { error: console.error, log: console.log };
  let printed: unknown[][];
  let restore: () => void;

  beforeEach(() => {
    printed = [];
    console.error = jest.fn((...args: unknown[]) => void printed.push(args));
    console.log = jest.fn((...args: unknown[]) => void printed.push(args));
    restore = installReadableConsole();
  });

  afterEach(() => {
    restore();
    console.error = original.error;
    console.log = original.log;
    delete process.env.HIVE_DEBUG;
  });

  it('explains errors and gives the debug hint once', () => {
    console.error('[A] Échec :', postgrestError);
    console.error('[B] Échec :', 'connect ECONNREFUSED 127.0.0.1:6379');
    expect(printed).toEqual([
      ['[A] Échec :', expect.stringContaining('injoignable')],
      [expect.stringContaining('HIVE_DEBUG=1')],
      ['[B] Échec :', expect.stringContaining('injoignable')],
    ]);
  });

  it('never prints a stack', () => {
    console.log(new Error('panne'));
    expect(printed[0]).toEqual(['panne']);
  });

  it('leaves ordinary values alone', () => {
    const values = ['fetch failed', { message: 'bonjour', code: 7, details: {} }, 3, null, ['x']];
    console.log(...values);
    console.error('[PTC:sandbox]', 'free plan: rate limit is 5 per minute');
    expect(printed).toEqual([values, ['[PTC:sandbox]', 'free plan: rate limit is 5 per minute']]);
  });

  it('prints the raw error with HIVE_DEBUG=1', () => {
    process.env.HIVE_DEBUG = '1';
    const error = new Error('panne');
    console.error('X', error);
    expect(printed).toEqual([['X', error]]);
  });
});
