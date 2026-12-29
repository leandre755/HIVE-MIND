import { describe, expect, it } from '@jest/globals';
import { validateToolArgs } from '../../../utils/toolValidator.js';

const parameters = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'File to read' },
    limit: { type: 'integer' },
    ratio: { type: 'number' },
    recursive: { type: 'boolean' },
    mode: { type: 'string', enum: ['read', 'write'] },
    tags: { type: 'array', items: { type: 'string' } },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, line: { type: 'integer' } },
      },
    },
  },
  required: ['path'],
};
const validate = (args: string) =>
  validateToolArgs('tool', args, [{ function: { name: 'tool', parameters } }]);
const accepted = (args: string) => {
  const { valid, args: used, formattedError } = validate(args);
  return valid ? JSON.parse(used) : formattedError;
};

describe('tool arguments', () => {
  it.each([
    ['a whole number', '{"path":"a","limit":"5"}', { path: 'a', limit: 5 }],
    ['a negative decimal', '{"path":"a","ratio":" -0.5 "}', { path: 'a', ratio: -0.5 }],
    ['a boolean', '{"path":"a","recursive":"True"}', { path: 'a', recursive: true }],
    ['a list written as text', '{"path":"a","tags":"[\\"x\\"]"}', { path: 'a', tags: ['x'] }],
    ['a number given as a text', '{"path":2026}', { path: '2026' }],
    [
      'nested values',
      '{"path":"a","files":"[{\\"path\\":1,\\"line\\":\\"3\\"}]"}',
      { path: 'a', files: [{ path: '1', line: 3 }] },
    ],
    ['a code fence', '```json\n{"path":"a"}\n```', { path: 'a' }],
    ['a code fence without a language', '```\n{"path":"a"}\n```', { path: 'a' }],
    ['a trailing comma', '{"path":"a,}","tags":["x",],}', { path: 'a,}', tags: ['x'] }],
    ['raw line breaks', '{"path":"a\n\tb\\"c"}', { path: 'a\n\tb"c' }],
    ['a double encoding', JSON.stringify('{"path":"a"}'), { path: 'a' }],
    ['an empty optional value', '{"path":"a","limit":""}', { path: 'a' }],
  ])('repairs %s', (_case, args, expected) => {
    expect(accepted(args)).toEqual(expected);
  });

  it('repairs a number next to another one written differently', () => {
    expect(accepted('{"path":42,"ratio":1.50,"tags":"[1, 7]"}')).toEqual({
      path: '42',
      ratio: 1.5,
      tags: ['1', '7'],
    });
    expect(accepted('{"path":42,"tags":[1, 2.0]}')).toContain("'tags.1'");
    expect(accepted('{"path":1e3,"ratio":"1.5"}')).toContain('received number 1000');
  });

  it('keeps an empty text while another field is repaired', () => {
    expect(accepted('{"path":"","limit":"5","files":null}')).toEqual({ path: '', limit: 5 });
    const edit = {
      type: 'object',
      properties: { text: { type: 'string' }, n: { type: 'integer' } },
    };
    const tool = { function: { name: 'tool', parameters: edit } };
    const { args } = validateToolArgs('tool', '{"text":"","n":"","other":null}', [tool]);
    expect(JSON.parse(args)).toEqual({ text: '' });
  });

  it('never changes arguments that are already valid', () => {
    const args = { path: '5', mode: 'read', tags: ['true', '1', ''] };
    expect(accepted(JSON.stringify(args))).toEqual(args);
  });

  it.each([
    ['a number too big to stay exact', '{"path":"a","limit":"12345678901234567890"}', 'integer'],
    ['a text number too big to stay exact', '{"path":12345678901234567890}', 'string'],
    ['an ambiguous number', '{"path":"a","limit":"1,5"}', 'received string "1,5"'],
    ['a decimal for a whole number', '{"path":"a","limit":"1.5"}', "'limit'"],
    ['a word for a boolean', '{"path":"a","recursive":"yes"}', 'received string "yes"'],
    ['a text for a list', '{"path":"a","tags":"x,y"}', 'received string "x,y"'],
  ])('refuses %s', (_case, args, message) => {
    expect(accepted(args)).toContain(message);
  });

  it('never completes arguments that were cut off, and says so', () => {
    const { valid, formattedError, args } = validate('{"path":"a","tags":["début du fich');
    expect(valid).toBe(false);
    expect(formattedError).toContain('stops before its end');
    expect(formattedError).toContain('cut off');
    expect(args).toBe('{}');
    expect(validate('{"path":"a"').formattedError).toContain('cut off');
  });

  it('repairs a very long text quickly', () => {
    const path = `${'\\\\ \n'.repeat(300_000)}`;
    const start = Date.now();
    expect(validate(`{"path":"${path}",}`).valid).toBe(true);
    expect(Date.now() - start).toBeLessThan(3_000);
  });

  it('explains what was expected and what was received', () => {
    const { formattedError, missing } = validate(
      '{"files":[{"line":"x"}],"mode":"delete","filePath":"a"}',
    );
    expect(missing).toEqual(['path']);
    expect(formattedError).toContain(
      "The required parameter 'path' is missing. Expected: string, File to read.",
    );
    expect(formattedError).toContain(
      "An unexpected parameter 'filePath' was provided. Accepted parameters: path, limit,",
    );
    expect(formattedError).toContain(
      `The parameter 'files.0.line' type is expected as 'integer' but received string "x".`,
    );
    expect(formattedError).toContain(
      `The parameter 'mode' must be one of ["read","write"] but received string "delete".`,
    );
  });

  it.each([
    ['[1,2]', 'received an array of 2 item(s)'],
    ['null', 'received null'],
    ['"hello"', 'received string "hello"'],
    ['{path: a}', 'Expected a JSON object such as'],
    ['```json {"path":"a"}```', 'Expected a JSON object such as'],
    ['{"path":"npm run \\\n build"}', 'Expected a JSON object such as'],
    [`{"path":"${'a'.repeat(5_000)}\\`, 'cut off'],
    ['{"path":2.0}', 'received number 2'],
  ])('refuses %s', (args, message) => {
    expect(validate(args).formattedError).toContain(message);
  });

  it('describes other received values without copying long texts', () => {
    const error = (args: unknown) => validate(JSON.stringify(args)).formattedError;
    expect(error({ path: { a: 1 } })).toContain('received an object');
    expect(error({ path: 'a', limit: 'x'.repeat(5_000) })!.length).toBeLessThan(300);
  });

  it('describes rules without a dedicated message', () => {
    const schema = { type: 'object', properties: { n: { type: 'integer', minimum: 1 } } };
    const tool = { function: { name: 'tool', parameters: schema } };
    expect(validateToolArgs('tool', '{"n":0}', [tool]).formattedError).toContain(
      "The parameter 'n' must be >= 1 but received number 0.",
    );
    const strict = { function: { name: 'tool', parameters: { type: 'object' } } };
    expect(validateToolArgs('tool', '{"n":0}', [strict]).formattedError).toContain(
      'Accepted parameters: none.',
    );
  });

  it('reads the arguments of a tool without a schema', () => {
    expect(validateToolArgs('other', '', [])).toMatchObject({ valid: true, args: '{}' });
    expect(validateToolArgs('other', '{"a":', [])).toMatchObject({ valid: false, args: '{}' });
  });
});
