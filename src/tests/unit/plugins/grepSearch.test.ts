import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { resolveSandboxDir } from '../../../config/ConfigPathResolver.js';

type Callback = (error: Error | null, output?: { stdout: string }) => void;

let isRipgrepInstalled = false;
const findCommand = jest.fn((_command: string, callback: Callback) =>
  isRipgrepInstalled ? callback(null, { stdout: '/usr/bin/rg' }) : callback(new Error('not found')),
);
const runSearch = jest.fn(
  (_command: string, _args: string[], _options: object, callback: Callback) =>
    callback(null, { stdout: 'notes.txt:1:needle' }),
);

jest.unstable_mockModule('child_process', () => ({
  ...(jest.requireActual('child_process') as object),
  exec: findCommand,
  execFile: runSearch,
}));

const { default: searchTools } = await import('../../../plugins/base/dev_tools/SearchTools.js');

const search = () =>
  searchTools.execute(
    { query: 'needle', search_path: resolveSandboxDir() },
    { chatId: 'chat', sourceChannel: 'test' },
    'grep_search',
  );

describe('grep_search', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['ripgrep when it is installed', true, 'rg', '!**/hive_tool_results/**'],
    ['grep otherwise', false, 'grep', '--exclude-dir=hive_tool_results'],
  ])('uses %s, without searching saved results', async (_case, isInstalled, command, exclusion) => {
    isRipgrepInstalled = isInstalled;
    expect(await search()).toEqual({ success: true, message: 'notes.txt:1:needle' });
    const [usedCommand, args] = runSearch.mock.calls[0];
    expect(usedCommand).toBe(command);
    expect(args).toContain(exclusion);
  });

  it.each([
    [1, { success: true, message: 'No results found.' }],
    [2, { success: false, message: 'Grep error: failed' }],
  ])('explains exit code %d', async (code, expected) => {
    runSearch.mockImplementationOnce((_command, _args, _options, callback) =>
      callback(Object.assign(new Error('failed'), { code })),
    );
    expect(await search()).toEqual(expected);
  });
});
