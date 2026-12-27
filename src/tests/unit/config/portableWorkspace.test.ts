import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  safeExistsSync,
  safeMkdirSync,
  safeMkdtempSync,
  safeReaddirSync,
  safeRemoveDirectorySync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

const SOURCE_DIR = join(process.cwd(), 'src');
const TSX_LOADER = pathToFileURL(createRequire(join(SOURCE_DIR, 'x.js')).resolve('tsx')).href;

/** Fait réellement écrire chaque composant ; il doit s'arrêter avec le code 0. */
const WRITER_SCRIPT = `
const load = (path) => import(new URL(path, process.env.HIVE_TEST_SOURCE));
const { acquireLock } = await load('utils/pidLock.ts');
acquireLock();
const { updateEnvVariable } = await load('cli/authSessionManager.ts');
updateEnvVariable('PORTABLE_CHECK', 'ok');
await load('core/security/PermissionManager.ts');
const { BrowserService } = await load('services/browser/BrowserService.ts');
BrowserService.getInstance();
const { GttsTTSAdapter } = await load('providers/adapters/gttsTTS.ts');
new GttsTTSAdapter({});
const { blueprintManager } = await load('core/blueprint/AgentBlueprint.ts');
blueprintManager.loadBlueprint(process.env.HIVE_TEST_BLUEPRINT);
const { parseDefinitions } = await load('services/ast/TreeSitterService.ts');
const definitions = await parseDefinitions(process.env.HIVE_TEST_SOURCE_FILE);
if (!definitions?.length) throw new Error('Tree-sitter grammar not found');
const { default: visualReporter } = await load('plugins/tools/visual_reporter/index.ts');
const sent = [];
await visualReporter.generatePdfReport(
  { title: 'T', content: 'C', filename: 'r' },
  { sendFile: async (_chat, path) => sent.push(path) },
  'chat',
);
if (sent.length !== 1) throw new Error('PDF not sent');
process.exit(0);
`;

describe('running from an unrelated directory (#135)', () => {
  let root: string;
  let cwd: string;
  let home: string;

  beforeAll(() => {
    root = safeMkdtempSync(join(tmpdir(), 'hive-portable-'));
    cwd = join(root, 'elsewhere');
    home = join(root, 'home');
    safeMkdirSync(cwd);
    safeWriteFileSync(join(root, 'writers.mjs'), WRITER_SCRIPT);
  });

  afterAll(() => safeRemoveDirectorySync(root));

  it('writes nothing in the current directory', () => {
    const [blueprint] = safeReaddirSync(join(SOURCE_DIR, 'config', 'blueprints'));
    const result = spawnSync(
      process.execPath,
      ['--import', TSX_LOADER, join(root, 'writers.mjs')],
      {
        cwd,
        encoding: 'utf-8',
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          NODE_ENV: 'test',
          SUPABASE_URL: 'http://localhost:54321',
          SUPABASE_KEY: 'dummy',
          HIVE_HOME_DIR: home,
          HIVE_SANDBOX_DIR: join(root, 'sandbox'),
          HIVE_TEST_SOURCE: `${pathToFileURL(SOURCE_DIR).href}/`,
          HIVE_TEST_SOURCE_FILE: join(SOURCE_DIR, 'utils', 'pidLock.ts'),
          HIVE_TEST_BLUEPRINT: blueprint.replace('.json', ''),
        },
      },
    );

    expect({ status: result.status, stderr: result.status === 0 ? '' : result.stderr }).toEqual({
      status: 0,
      stderr: '',
    });
    expect(safeReaddirSync(cwd)).toEqual([]);
    [
      join(home, '.env'),
      join(home, 'data', 'hive-mind.pid'),
      join(home, 'tmp', 'voice_cache'),
      join(root, 'sandbox', 'storage_hm', 'screenshots'),
    ].forEach((path) =>
      expect({ path, exists: safeExistsSync(path) }).toEqual({ path, exists: true }),
    );
  }, 90_000);

  it('repairs the session set by HIVE_DATA_DIR in ~/.hivemind/.env', () => {
    const repairHome = join(root, 'repair-home');
    const session = join(root, 'custom-data', 'session');
    [repairHome, session].forEach((dir) => safeMkdirSync(dir, { recursive: true }));
    safeWriteFileSync(join(repairHome, '.env'), `HIVE_DATA_DIR='${join(root, 'custom-data')}'\n`);
    ['creds.json', 'pre-key-1.json'].forEach((file) =>
      safeWriteFileSync(join(session, file), '{}'),
    );
    const script = join(SOURCE_DIR, 'scripts', 'repair-session.ts');
    const { status } = spawnSync(process.execPath, ['--import', TSX_LOADER, script], {
      cwd,
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HIVE_HOME_DIR: repairHome,
      },
    });

    expect(status).toBe(0);
    expect(safeReaddirSync(session)).toEqual(['creds.json']);
  }, 40_000);

  it('loads ~/.hivemind/.env first, then the local .env', () => {
    const project = join(root, 'project');
    safeMkdirSync(project);
    safeMkdirSync(home, { recursive: true });
    safeWriteFileSync(join(home, '.env'), 'SHARED=home\nSYSTEM=home\n');
    safeWriteFileSync(join(project, '.env'), 'SHARED=local\nLOCAL=local\n');
    const script = join(root, 'env.mjs');
    safeWriteFileSync(
      script,
      `await import(new URL('config/loadEnvironment.ts', process.env.HIVE_TEST_SOURCE));
const { SHARED, LOCAL, SYSTEM } = process.env;
console.log(JSON.stringify({ SHARED, LOCAL, SYSTEM }));`,
    );
    const { stdout, stderr } = spawnSync(process.execPath, ['--import', TSX_LOADER, script], {
      cwd: project,
      encoding: 'utf-8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        SYSTEM: 'system',
        HIVE_HOME_DIR: home,
        HIVE_TEST_SOURCE: `${pathToFileURL(SOURCE_DIR).href}/`,
      },
    });

    expect({ stdout: stdout.trim(), stderr }).toEqual({
      stdout: JSON.stringify({ SHARED: 'home', LOCAL: 'local', SYSTEM: 'system' }),
      stderr: '',
    });
  }, 40_000);
});
