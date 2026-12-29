/**
 * src/tests/unit/config/ConfigIndex.test.ts - Intégration src/config/index.ts (#133)
 */
import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cfgIndex from '../../../config/index.js';
import { AppConfigSchema } from '../../../config/config.schema.js';
import * as safeFs from '../../../utils/safeFs.js';

const { config, loadAndValidateConfig, resolveConfigPath } = cfgIndex;
const { safeMkdtempSync, safeWriteFileSync, safeRemoveDirectorySync } = safeFs;

describe('src/config/index.ts Integration', () => {
  it('should expose valid config singleton and re-export resolver utilities', () => {
    expect(config?.env && config?.models && config?.app?.version === '3.0.0').toBeTruthy();
    expect(typeof config.hasApiKey('gemini')).toBe('boolean');
    expect(config.getFirstAvailableFamily() ?? 'none').toBeDefined();
    expect(typeof resolveConfigPath).toBe('function');
    expect(resolveConfigPath('config.json').endsWith('config.json')).toBe(true);
  });

  it('should load configurations, overrides, and handle missing or invalid schemas', () => {
    const missing = `missing_${randomUUID()}.json`;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const tempDir = safeMkdtempSync(join(tmpdir(), `hive-cfg-all-${randomUUID()}-`));
    const validCfg =
      '{"name":"test-custom-app","backlog_protection":{"enabled":true,"message_stale_threshold_seconds":42,"cooldown_between_responses_ms":1000,"max_messages_on_startup":5},"voice_transcription":{"mode":"restricted"}}';
    safeWriteFileSync(join(tempDir, 'config.json'), validCfg);
    safeWriteFileSync(join(tempDir, 'corrupted.json'), '{ invalid: json');
    safeWriteFileSync(join(tempDir, 'invalid_schema.json'), '{"name": 123}');
    const prev = process.env.HIVE_CONFIG_DIR;
    process.env.HIVE_CONFIG_DIR = tempDir;
    try {
      expect(loadAndValidateConfig('config.json', AppConfigSchema).name).toBe('test-custom-app');
      expect(loadAndValidateConfig(missing, AppConfigSchema)).toEqual({});
      expect(() => loadAndValidateConfig('corrupted.json', AppConfigSchema)).toThrow();
      expect(() => loadAndValidateConfig('invalid_schema.json', AppConfigSchema)).toThrow(
        /Invalid configuration/,
      );
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
      if (prev !== undefined) Reflect.set(process.env, 'HIVE_CONFIG_DIR', prev);
      else Reflect.deleteProperty(process.env, 'HIVE_CONFIG_DIR');
      try {
        safeRemoveDirectorySync(tempDir);
      } catch {
        /* ignore */
      }
    }
  });
});
