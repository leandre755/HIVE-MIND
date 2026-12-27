/**
 * src/tests/unit/config/ConfigPathResolver.test.ts - Tests ConfigPathResolver (#133)
 */
import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as pathResolver from '../../../config/ConfigPathResolver.js';
import * as safeFs from '../../../utils/safeFs.js';

const {
  resolveDefaultsConfigDir,
  resolveHiveHome,
  resolveUserConfigDir,
  resolveProjectConfigDir,
  resolveDataDir,
  resolveTempDir,
  resolveSandboxDir,
  sanitizeFilename,
} = pathResolver;
const { safeExistsSync, safeReadFileSync } = safeFs;

describe('ConfigPathResolver Security & Spaces (#133)', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env = { ...originalEnv };
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('Security Invariants & Defaults Integrity', () => {
    it('should strictly exclude credentials.json from defaults and contain 5 matching templates', () => {
      const defaultsDir = resolveDefaultsConfigDir();
      expect(safeExistsSync(join(defaultsDir, 'credentials.json'))).toBe(false);
      'config.json models_config.json scheduler.json services_config.json pricing.json'
        .split(' ')
        .forEach((t) => {
          const def = join(defaultsDir, t),
            orig = join(defaultsDir, '..', t);
          expect(safeExistsSync(def)).toBe(true);
          if (safeExistsSync(orig))
            expect(safeReadFileSync(def, 'utf-8')).toBe(safeReadFileSync(orig, 'utf-8'));
        });
    });

    it('should sanitize filename and reject traversal attempts', () => {
      expect(sanitizeFilename('config.json')).toBe('config.json');
      expect(sanitizeFilename('../secret.json')).toBe('secret.json');
      expect(sanitizeFilename('/etc/passwd')).toBe('passwd');
      ['', '   ', '.', '..'].forEach((inv) =>
        expect(() => sanitizeFilename(inv)).toThrow(/Invalid configuration filename/),
      );
    });
  });

  describe('Directory Resolvers & Data Spaces', () => {
    it('should resolve base directories and respect environment overrides', () => {
      'HIVE_HOME_DIR HIVE_DEFAULTS_CONFIG_DIR'
        .split(' ')
        .forEach((k) => Reflect.deleteProperty(process.env, k));
      expect(resolveHiveHome()).toBe(join(homedir(), '.hivemind'));
      expect(resolveUserConfigDir()).toBe(join(homedir(), '.hivemind', 'config'));
      expect(resolveProjectConfigDir()).toBe(join(process.cwd(), 'config'));
      expect(resolveDefaultsConfigDir()).toMatch(/defaults$/);

      process.env.HIVE_DEFAULTS_CONFIG_DIR = '/custom/defaults';
      expect(resolveDefaultsConfigDir()).toBe(resolve('/custom/defaults'));
      process.env.HIVE_HOME_DIR = '/custom/hive-home';
      expect(resolveHiveHome()).toBe(resolve('/custom/hive-home'));
    });

    it('should prevent path traversal outside root in data and sandbox resolvers', () => {
      expect(() => resolveDataDir('../outside')).toThrow(/outside allowed root/);
      expect(() => resolveSandboxDir('../../etc/passwd')).toThrow(/outside allowed root/);
    });

    it('should keep the temp directory separate from the sandbox', () => {
      process.env.HIVE_TEMP_DIR = '   ';
      process.env.HIVE_HOME_DIR = '/custom/home';
      process.env.HIVE_SANDBOX_DIR = '/custom/sandbox';
      expect(resolveSandboxDir()).toBe(resolve('/custom/sandbox'));
      expect(resolveTempDir()).toBe(join(resolve('/custom/home'), 'tmp'));

      Reflect.deleteProperty(process.env, 'HIVE_SANDBOX_DIR');
      process.env.SANDBOX_DIR = '/legacy/sandbox';
      expect(resolveSandboxDir()).toBe(resolve('/legacy/sandbox'));
    });

    it('should resolve data and temp/sandbox directories with env overrides', () => {
      'HIVE_HOME_DIR HIVE_DATA_DIR STORAGE_DIR HIVE_TEMP_DIR HIVE_SANDBOX_DIR SANDBOX_DIR'
        .split(' ')
        .forEach((v) => Reflect.deleteProperty(process.env, v));
      expect(resolveDataDir()).toBe(join(homedir(), '.hivemind', 'data'));
      expect(resolveDataDir('mediaDB')).toBe(join(homedir(), '.hivemind', 'data', 'mediaDB'));
      expect(resolveTempDir()).toBe(join(homedir(), '.hivemind', 'tmp'));
      expect(resolveSandboxDir('downloads')).toBe(join(homedir(), '.sandbox1', 'downloads'));
      expect(resolveDataDir('storage')).toBe(join(homedir(), '.sandbox1', 'storage_hm'));
      expect(resolveDataDir('storage_hm')).toBe(join(homedir(), '.sandbox1', 'storage_hm'));
      process.env.STORAGE_DIR = '/mnt/custom-storage';
      expect(resolveDataDir('storage')).toBe(resolve('/mnt/custom-storage'));
      expect(resolveDataDir('storage_hm')).toBe(resolve('/mnt/custom-storage'));
      process.env.HIVE_DATA_DIR = '/mnt/hive-data';
      expect(resolveDataDir('sub')).toBe(join(resolve('/mnt/hive-data'), 'sub'));
      const customSandbox = join(homedir(), '.custom-sandbox');
      process.env.HIVE_TEMP_DIR = customSandbox;
      expect(resolveTempDir('test')).toBe(join(customSandbox, 'hivemind', 'test'));
      Reflect.deleteProperty(process.env, 'HIVE_TEMP_DIR');
      const customOverride = join(homedir(), '.sandbox-override');
      process.env.HIVE_SANDBOX_DIR = customOverride;
      expect(resolveSandboxDir('test')).toBe(join(customOverride, 'test'));
    });
  });
});
