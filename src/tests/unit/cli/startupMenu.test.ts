import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import prompts from 'prompts';
import {
  getAccountStatus,
  areAllAccountsConnected,
  updateEnvVariable,
  disconnectWhatsApp,
  disconnectTelegram,
  disconnectDiscord,
} from '../../../cli/authSessionManager.js';
import { runStartupMenu } from '../../../cli/startupMenu.js';

describe('Startup Options Menu CLI & Session Manager', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('authSessionManager', () => {
    it('should correctly evaluate account status', () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token-12345';
      process.env.DISCORD_TOKEN = 'test-discord-token-67890';

      const status = getAccountStatus();
      expect(status.telegram).toBe(true);
      expect(status.discord).toBe(true);
    });

    it('should evaluate areAllAccountsConnected correctly', () => {
      process.env.TELEGRAM_BOT_TOKEN = 'token';
      process.env.DISCORD_TOKEN = 'token';
      expect(typeof areAllAccountsConnected()).toBe('boolean');
    });

    it('should update and remove env variables via updateEnvVariable', () => {
      updateEnvVariable('TEST_CLI_VAR', 'value123');
      expect(process.env.TEST_CLI_VAR).toBe('value123');

      updateEnvVariable('TEST_CLI_VAR', null);
      expect(process.env.TEST_CLI_VAR).toBeUndefined();
    });

    it('should sanitize newlines in updateEnvVariable to prevent env injection', () => {
      updateEnvVariable('TEST_INJECT_VAR', 'validtoken\nINJECTED_VAR=hacked');
      expect(process.env.TEST_INJECT_VAR).toBe('validtokenINJECTED_VAR=hacked');
      expect(process.env.INJECTED_VAR).toBeUndefined();
      updateEnvVariable('TEST_INJECT_VAR', null);
    });

    it('should disconnect Telegram and Discord correctly', () => {
      process.env.TELEGRAM_BOT_TOKEN = 'token_tg';
      process.env.DISCORD_TOKEN = 'token_dc';

      disconnectTelegram();
      expect(process.env.TELEGRAM_BOT_TOKEN).toBeUndefined();

      disconnectDiscord();
      expect(process.env.DISCORD_TOKEN).toBeUndefined();
    });

    it('should execute disconnectWhatsApp without throwing', () => {
      expect(() => disconnectWhatsApp()).not.toThrow();
    });
  });

  describe('status panel', () => {
    const ttyOriginal = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

    afterEach(() => {
      process.stdin.isTTY = ttyOriginal.stdin;
      process.stdout.isTTY = ttyOriginal.stdout;
      jest.restoreAllMocks();
    });

    it('should draw every line with the same width, connected or not', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.CI;
      delete process.env.HEADLESS;
      delete process.env.DISCORD_TOKEN;
      process.env.TELEGRAM_BOT_TOKEN = 'token';
      process.stdin.isTTY = true;
      process.stdout.isTTY = true;
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      prompts.inject(['skip']);

      await runStartupMenu();

      const panel = consoleSpy.mock.calls
        .flatMap(([text]) => String(text).split('\n'))
        .filter((line) => /^[┌│├└]/.test(line));
      expect(panel).toHaveLength(7);
      expect(panel.join('\n')).toContain('🟢 Connecté');
      expect(panel.join('\n')).toContain('🔴 Déconnecté');
      expect(new Set(panel.map((line) => line.length))).toEqual(new Set([28]));
    });
  });

  describe('startupMenu auto-skip', () => {
    it('should skip immediately when running in CI or headless mode', async () => {
      process.env.CI = 'true';
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await runStartupMenu();

      expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('🤖 HIVE-MIND'));
      consoleSpy.mockRestore();
    });

    it('should handle waitWithInterruption when not TTY', async () => {
      jest.useFakeTimers();
      const isTTYOriginal = process.stdout.isTTY;
      const stdinTTYOriginal = process.stdin.isTTY;
      try {
        process.stdout.isTTY = false;
        process.stdin.isTTY = false;

        const { waitWithInterruption } = await import('../../../cli/startupMenu.js');
        const p = waitWithInterruption(5000);
        jest.advanceTimersByTime(5000);
        const res = await p;

        expect(res).toBe(false);
      } finally {
        process.stdout.isTTY = isTTYOriginal;
        process.stdin.isTTY = stdinTTYOriginal;
        jest.useRealTimers();
      }
    });
  });
});

afterAll(() => {
  if (process.stdin) process.stdin.destroy();
});
