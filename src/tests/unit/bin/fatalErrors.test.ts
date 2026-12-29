import { afterAll, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  safeMkdirSync,
  safeMkdtempSync,
  safeRemoveDirectorySync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

const SOURCE_DIR = join(process.cwd(), 'src');
const TSX_LOADER = pathToFileURL(createRequire(join(SOURCE_DIR, 'x.js')).resolve('tsx')).href;

const hasStack = (text: string) => text.split('\n').some((line) => /^\s+at /.test(line));

describe('fatal errors of the command line', () => {
  const root = safeMkdtempSync(join(tmpdir(), 'hive-fatal-'));
  const config = join(root, 'config');
  safeMkdirSync(config);

  afterAll(() => safeRemoveDirectorySync(root));

  const runStatus = (env: NodeJS.ProcessEnv = {}) =>
    spawnSync(
      process.execPath,
      ['--import', TSX_LOADER, join(SOURCE_DIR, 'bin', 'hive-mind.ts'), 'status'],
      {
        cwd: root,
        encoding: 'utf-8',
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HIVE_HOME_DIR: join(root, 'home'),
          HIVE_SANDBOX_DIR: join(root, 'sandbox'),
          HIVE_LEGACY_CONFIG_DIR: config,
          ...env,
        },
      },
    );

  it('lists the missing settings without a stack', () => {
    const { status, stderr } = runStatus();
    expect(status).toBe(1);
    expect(stderr).toContain('Configuration à compléter');
    expect(hasStack(stderr)).toBe(false);
  }, 70_000);

  it('prints the raw error with HIVE_DEBUG=1', () => {
    const { status, stderr } = runStatus({ HIVE_DEBUG: '1' });
    expect(status).toBe(1);
    expect(hasStack(stderr)).toBe(true);
  }, 70_000);

  it('names a badly written settings file without showing its content', () => {
    const credentials = join(config, 'credentials.json');
    safeWriteFileSync(credentials, '{"familles_ia": secret-value}');
    const { status, stderr } = runStatus();
    expect(status).toBe(1);
    expect(stderr).toContain(`Fichier JSON mal écrit : ${credentials}`);
    expect(stderr).not.toContain('secret');
    expect(hasStack(stderr)).toBe(false);
  }, 70_000);
});
