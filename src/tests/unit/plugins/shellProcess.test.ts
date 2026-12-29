import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  findShellProcesses,
  readProcTable,
  startShell,
  usablePsTable,
} from '../../../plugins/base/dev_tools/shellProcess.js';
import {
  safeExistsSync,
  safeMkdirSync,
  safeMkdtempSync,
  safeRemoveDirectorySync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

const SOURCE_DIR = join(process.cwd(), 'src');
const TSX_LOADER = pathToFileURL(createRequire(join(SOURCE_DIR, 'x.js')).resolve('tsx')).href;

async function startReadyShell(platform?: NodeJS.Platform, commands = '') {
  let ready = () => {};
  const isReady = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const shell = startShell(tmpdir(), (text) => text.includes('ready') && ready(), platform);
  shell.child.stdin.write(`${commands}echo ready\n`);
  await isReady;
  return shell;
}

describe('startShell', () => {
  // Le chemin Windows s'exécute aussi sous Linux : il n'y trouve aucun processus de Git Bash.
  it.each(['win32', process.platform] as NodeJS.Platform[])(
    'runs and stops a shell the %s way, even twice',
    async (platform) => {
      const { child, stop } = await startReadyShell(platform);
      const closed = once(child, 'exit');
      expect(stop()).toBe(true);
      await closed;
      expect(stop()).toBe(true);
    },
    20_000,
  );

  it('can be stopped when bash never started', async () => {
    const { child, stop } = startShell(join(tmpdir(), 'hive-missing-directory'), () => {});
    await once(child, 'error');
    expect(stop()).toBe(true);
  }, 20_000);

  it('stops the running commands when the bot process exits', async () => {
    const root = safeMkdtempSync(join(tmpdir(), 'hive-exit-'));
    const script = join(root, 'bot.mjs');
    safeWriteFileSync(
      script,
      `const { PersistentShell } = await import(process.env.SHELL_MODULE);
const shell = new PersistentShell();
await shell.execute('cd "$OUT"; true', 10000);
// \`timeout\` place sa commande dans un autre groupe de processus.
shell.execute('echo x > started; timeout 60 bash -c "sleep 4; echo x > late"', 60000).catch(() => {});
setTimeout(() => process.exit(0), 1500);`,
    );
    const module = join(SOURCE_DIR, 'plugins', 'base', 'dev_tools', 'PersistentShell.ts');
    const { status, stderr } = spawnSync(process.execPath, ['--import', TSX_LOADER, script], {
      cwd: root,
      encoding: 'utf-8',
      timeout: 40_000,
      env: {
        ...process.env,
        SHELL_MODULE: pathToFileURL(module).href,
        OUT: root.replaceAll('\\', '/'),
        HIVE_SANDBOX_DIR: root,
      },
    });
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(safeExistsSync(join(root, 'started'))).toBe(true);
    await wait(4000);
    expect(safeExistsSync(join(root, 'late'))).toBe(false);
    safeRemoveDirectorySync(root);
  }, 60_000);
});

describe('process table', () => {
  it('reports a missing ps instead of an empty list', () => {
    const { status, stdout } = spawnSync('/bin/hive-missing-ps', { encoding: 'utf-8' });
    expect(usablePsTable({ status, stdout })).toBeNull();
    expect(usablePsTable({ status: 1, stdout: 'bad option' })).toBeNull();
    expect(usablePsTable({ status: 0, stdout: '60 1 60 S' })).toBe('60 1 60 S');
  });

  it('reads the same information from /proc', () => {
    const root = safeMkdtempSync(join(tmpdir(), 'hive-proc-'));
    const add = (pid: string, stat: string) => {
      safeMkdirSync(join(root, pid));
      safeWriteFileSync(join(root, pid, 'stat'), stat);
    };
    add('60', '60 (bash) S 1 60 60 0');
    add('70', '70 (odd ) name) R 60 70 60 0');
    safeMkdirSync(join(root, '80')); // terminé pendant la lecture
    safeMkdirSync(join(root, 'self'));
    expect(findShellProcesses(60, readProcTable(root)!).sort()).toEqual([60, 70]);
    safeRemoveDirectorySync(root);
    expect(readProcTable(root)).toBeNull();
  });
});

describe('findShellProcesses', () => {
  it('follows children into other groups and skips strangers and finished processes', () => {
    const table = [
      '  50   1  50 Ss', // autre programme
      '  80  70  80 S', // petit-enfant listé avant son parent, dans son propre groupe
      '  60   1  60 Ss', // le shell
      '  70  60  70 S', // `timeout`, dans son propre groupe
      '  90   1  60 S', // commande en arrière-plan orpheline
      '  95  60  60 Z', // terminé
      '',
    ].join('\n');
    expect(findShellProcesses(60, table).sort()).toEqual([60, 70, 80, 90]);
  });
});
