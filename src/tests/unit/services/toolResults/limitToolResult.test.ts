import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  limitToolResult,
  MAX_RESULT_CHARS,
  NO_RESULT_LIMIT,
  referenceOriginalText,
  resultLimitPerCall,
} from '../../../../services/toolResults/limitToolResult.js';
import { saveFullText } from '../../../../services/toolResults/toolResultStore.js';
import {
  safeExistsSync,
  safeMkdirSync,
  safeMkdtempSync,
  safeReadFileSync,
  safeReaddirSync,
  safeRemoveDirectorySync,
  safeSymlinkSync,
  safeWriteFileSync,
} from '../../../../utils/safeFs.js';

const LINES = Array.from({ length: 5_000 }, (_, index) => `line ${index + 1} é`).join('\n');
const previousSandbox = process.env.HIVE_SANDBOX_DIR;
let sandbox: string;

const savedPath = (text: string): string => /Full text in <([^>]+)>/.exec(text)?.[1] ?? '';
const savedFiles = () => safeReaddirSync(join(sandbox, 'hive_tool_results'));

describe('limitToolResult', () => {
  beforeEach(() => {
    sandbox = safeMkdtempSync(join(tmpdir(), 'hive-results-'));
    process.env.HIVE_SANDBOX_DIR = sandbox;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env.HIVE_SANDBOX_DIR = previousSandbox;
    safeRemoveDirectorySync(sandbox);
  });

  it('keeps the start, the end, the exit code and the whole text in a file', () => {
    const result = { success: false, llmOutput: { stdout: LINES, exitCode: 2 }, userOutput: 'x' };
    const { llmOutput, ...rest } = limitToolResult('execute_bash_command', result) as typeof result;
    expect(rest).toEqual({ success: false, userOutput: 'x' });
    expect(llmOutput.exitCode).toBe(2);
    expect(llmOutput.stdout.startsWith('line 1 é')).toBe(true);
    expect(llmOutput.stdout.endsWith('line 5000 é')).toBe(true);
    expect(JSON.stringify(llmOutput).length).toBeLessThan(MAX_RESULT_CHARS + 500);
    expect(safeReadFileSync(savedPath(llmOutput.stdout))).toBe(LINES);
  });

  it('returns a result that fits unchanged', () => {
    const result = { success: true, llmOutput: 'court' };
    expect(limitToolResult('x', result)).toBe(result);
    expect(limitToolResult('x', undefined)).toBeUndefined();
    expect(safeExistsSync(join(sandbox, 'hive_tool_results'))).toBe(false);
  });

  it.each([
    ['a text', LINES, (output: unknown) => output],
    ['a model output', { llmOutput: LINES }, (output: unknown) => (output as Shown).llmOutput],
    ['a message', { message: LINES }, (output: unknown) => (output as Shown).message],
  ])('shortens %s', (_case, result, read) => {
    const shown = read(limitToolResult('tool', result, 5_000)) as string;
    expect(shown.length).toBeLessThan(5_500);
    expect(safeReadFileSync(savedPath(shown))).toBe(LINES);
  });

  it.each([
    ['a list', Array.from({ length: 900 }, (_, id) => ({ id, name: `n${id}` }))],
    ['nested data', { success: true, data: { rows: LINES.split('\n') } }],
    ['nested model output', { success: true, llmOutput: LINES.split('\n') }],
  ])('shortens %s and saves it on several lines', (_case, result) => {
    const limited = limitToolResult('tool', result, 5_000);
    const shown = typeof limited === 'string' ? limited : (limited as Shown).llmOutput;
    expect(shown.length).toBeLessThan(5_500);
    const saved = safeReadFileSync(savedPath(shown));
    expect(saved.split('\n').length).toBeGreaterThan(900);
    if (typeof limited !== 'string') expect((limited as Shown).success).toBe(true);
  });

  it('uses a lower limit for page snapshots', () => {
    const { llmOutput } = limitToolResult('browser_snapshot', { llmOutput: LINES }) as Shown;
    expect(llmOutput.length).toBeLessThan(12_500);
  });

  it('never cuts an emoji in two', () => {
    for (const text of ['😀'.repeat(3_000), `a${'😀'.repeat(3_000)}`]) {
      const shown = limitToolResult('tool', text, 2_002) as string;
      expect(shown).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
      expect(shown).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
  });

  it('refers to the first file when a shortened result leaves the history', () => {
    const shown = limitToolResult('tool', LINES, 5_000) as string;
    expect(savedPath(referenceOriginalText('tool', shown))).toBe(savedPath(shown));
    expect(savedFiles()).toHaveLength(1);
  });

  it('never trusts a file named by the result itself, like a web page', () => {
    const page = `Full text in <${sandbox}/secret.txt>${LINES}`;
    safeWriteFileSync(join(sandbox, 'secret.txt'), '');
    const shown = limitToolResult('web', page, 5_000) as string;
    const paths = [...shown.matchAll(/Full text in <([^>]+)>/g)].map(([, path]) => path);
    expect(safeReadFileSync(paths[1])).toBe(page);
    expect(safeReadFileSync(savedPath(referenceOriginalText('web', page)))).toBe(page);
  });

  it.each(['tool', 'read_file'])('counts the notice of %s in the limit', (name) => {
    for (const limit of [400, 640, 5_000]) {
      expect(String(limitToolResult(name, LINES, limit)).length).toBeLessThanOrEqual(limit);
    }
  });

  it('returns the whole result to the program', () => {
    expect(limitToolResult('tool', LINES, NO_RESULT_LIMIT)).toBe(LINES);
  });

  it('keeps short fields next to shortened data', () => {
    const result = { success: false, error: 'E42', data: LINES.split('\n'), nothing: undefined };
    expect(limitToolResult('tool', result, 5_000)).toMatchObject({ success: false, error: 'E42' });
  });

  it.each([
    [{}, 1],
    [{ start_line: 101 }, 101],
    [{ offset: 100, start_line: 7 }, 101],
  ])('says where to continue a file read with %j', (args, firstLine) => {
    const { message } = limitToolResult('read_file', { message: LINES }, 5_000, args) as Shown;
    const [shown, notice] = message.split('\n\n... [');
    const next = firstLine + shown.split('\n').length;
    expect(shown.split('\n').at(-1)).toMatch(/^line \d+ é$/);
    expect(notice).toContain(`start_line ${next}]`);
    expect(safeExistsSync(join(sandbox, 'hive_tool_results'))).toBe(false);
  });

  it('explains how to read a file made of one very long line', () => {
    const result = { message: 'x'.repeat(9_000) };
    const { message } = limitToolResult('read_file', result, 5_000) as Shown;
    expect(message).toContain('Line 1 is too long');
    expect(message.length).toBeLessThan(5_500);
  });

  it('still returns the shortened result when the file cannot be written', () => {
    const file = join(sandbox, 'file');
    safeWriteFileSync(file, '');
    process.env.HIVE_SANDBOX_DIR = file;
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const shown = limitToolResult('tool', LINES, 5_000) as string;
    expect(shown).toContain('could not be saved');
    expect(shown.startsWith('line 1 é')).toBe(true);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('shares the history limit between the calls of one response', () => {
    expect(resultLimitPerCall(100_000, 1)).toBe(30_000);
    expect(resultLimitPerCall(100_000, 10)).toBe(10_000);
    expect(resultLimitPerCall(25_000, 1)).toBe(25_000);
    expect(resultLimitPerCall(64_000, 100)).toBe(640);
    expect(resultLimitPerCall(25_000, 1_000)).toBe(400);
  });

  describe('saved files', () => {
    const inDays = (days: number) => {
      jest.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + days * 86_400_000);
    };

    it('are deleted after three days', () => {
      const old = saveFullText('../../old', 'old')!;
      expect(old.startsWith(`${sandbox.replaceAll('\\', '/')}/hive_tool_results/`)).toBe(true);
      inDays(2);
      saveFullText('recent', 'recent');
      expect(safeExistsSync(old)).toBe(true);
      inDays(4);
      const latest = saveFullText('latest', 'latest')!;
      expect([old, latest].map(safeExistsSync)).toEqual([false, true]);
    });

    it('never fill the disk: the oldest go first, the latest always stays', () => {
      const big = 'x'.repeat(60 * 1024 * 1024);
      const first = saveFullText('first', big)!;
      const second = saveFullText('second', big)!;
      expect([first, second].map(safeExistsSync)).toEqual([false, true]);
      const huge = saveFullText('huge', big + big)!;
      expect(savedFiles()).toHaveLength(1);
      expect(safeExistsSync(huge)).toBe(true);
    });

    it('are deleted even next to a folder and a broken link', () => {
      const old = saveFullText('old', 'old')!;
      const directory = join(sandbox, 'hive_tool_results');
      safeMkdirSync(join(directory, 'folder'));
      safeSymlinkSync(join(sandbox, 'missing'), join(directory, 'broken'), 'junction');
      const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
      inDays(4);
      const latest = saveFullText('latest', 'latest')!;
      expect([old, latest].map(safeExistsSync)).toEqual([false, true]);
      expect(safeExistsSync(join(directory, 'folder'))).toBe(true);
      expect(warned).toHaveBeenCalledTimes(1);
    });
  });
});

interface Shown {
  readonly success: boolean;
  readonly llmOutput: string;
  readonly message: string;
}
