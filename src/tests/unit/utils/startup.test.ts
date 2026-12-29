import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { stripVTControlCharacters } from 'node:util';
import { StartupDisplay } from '../../../utils/startup.js';
import { padVisible, visibleWidth } from '../../../utils/terminalText.js';

describe('terminalText', () => {
  it.each([
    ['abc', 3],
    ['\x1b[34mabc\x1b[0m', 3],
    ['🧠', 2],
    ['✅', 2],
    ['⏱️', 2],
    ['é█║', 3],
  ])('measures %j', (text, width) => {
    expect(visibleWidth(text)).toBe(width);
  });

  it('pads to the visible width and never cuts', () => {
    expect(padVisible('✅', 4)).toBe('✅  ');
    expect(padVisible('abcdef', 4)).toBe('abcdef');
  });
});

describe('StartupDisplay', () => {
  const originalLog = console.log;
  let printed: string[];
  let display: StartupDisplay;

  beforeEach(() => {
    process.env.NODE_ENV = 'development';
    printed = [];
    console.log = (...args: unknown[]) => void printed.push(args.join(' '));
    display = new StartupDisplay();
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    display.abort();
    console.log = originalLog;
    process.env.NODE_ENV = 'test';
    jest.restoreAllMocks();
  });

  const frameWidths = () =>
    new Set(
      printed
        .join('\n')
        .split('\n')
        .filter((line) => '╔║╚'.includes(stripVTControlCharacters(line).charAt(0) || ' '))
        .map(visibleWidth),
    );

  it('draws the banner with aligned borders', () => {
    display.showLogo();
    expect(frameWidths()).toEqual(new Set([73]));
  });

  it.each([true, false])('draws the summary with aligned borders (success: %s)', (succeeds) => {
    display.showLogo();
    if (!succeeds) display.error('redis', 'refusé');
    printed.length = 0;
    display.complete('Bot');
    expect(frameWidths()).toEqual(new Set([46]));
    expect(printed.join('\n').includes('Système actif')).toBe(succeeds);
  });

  it('explains failures and lists the disabled services', () => {
    display.showLogo();
    display.error('supabase', 'connect ECONNREFUSED 127.0.0.1:9');
    display.degraded('Navigateur', 'absent');
    display.complete('Bot');
    const output = printed.join('\n');
    expect(output).toContain('Supabase DB: Le service est injoignable');
    expect(output).toContain('Navigateur (désactivé): absent');
  });

  it('gives the console back after an aborted start', () => {
    const before = console.log;
    display.showLogo();
    expect(console.log).not.toBe(before);
    display.abort();
    expect(console.log).toBe(before);
  });
});
