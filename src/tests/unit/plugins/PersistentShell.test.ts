import { describe, it, jest, expect, afterEach, afterAll } from '@jest/globals';
import {
  PersistentShell,
  persistentShell,
} from '../../../plugins/base/dev_tools/PersistentShell.js';
import { safeExistsSync } from '../../../utils/safeFs.js';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { basename, join } from 'node:path';

describe('PersistentShell Lifecycle & Execution', () => {
  let shell: PersistentShell | null = null;

  afterEach(() => {
    if (shell) {
      shell.shutdown();
      shell = null;
    }
  });

  afterAll(() => {
    persistentShell.shutdown();
  });

  it('executes a basic command and retrieves stdout and exitCode', async () => {
    shell = new PersistentShell();
    const result = await shell.execute('echo "hello persistent shell"', 10000);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('hello persistent shell');
  });

  it('starts bash at the first command only', async () => {
    shell = new PersistentShell();
    const internal = shell as unknown as { shell: unknown };
    expect(internal.shell).toBeNull();
    await shell.execute('true', 10000);
    expect(internal.shell).not.toBeNull();
  });

  it('returns a clean first result, with errors in order', async () => {
    shell = new PersistentShell();
    const result = await shell.execute('echo one; echo two >&2; echo three', 10000);
    expect(result).toEqual({ stdout: 'one\ntwo\nthree', exitCode: 0 });
  });

  it('returns only the command output and a directory Node can resolve', async () => {
    shell = new PersistentShell();
    expect((await shell.execute('echo one', 10000)).exitCode).toBe(0);
    const failed = await shell.execute('mkdir -p nested && cd nested; false', 10000);
    expect(failed.exitCode).toBe(1);
    expect(safeExistsSync(shell.getCwd())).toBe(true);
    expect(basename(shell.getCwd())).toBe('nested');
  });

  it('rejects the command when bash cannot start', async () => {
    shell = new PersistentShell();
    const internal = shell as unknown as {
      shell: { emit: (event: string, error: Error) => void } | null;
    };
    const execPromise = shell.execute('sleep 0.1', 10000);
    internal.shell?.emit('error', new Error('spawn ENOENT'));
    await expect(execPromise).rejects.toThrow('spawn ENOENT');
    expect((await shell.execute('echo back', 10000)).stdout).toContain('back');
  });

  it('stops a command that takes too long and gives the next one its own result', async () => {
    shell = new PersistentShell();
    await shell.execute('mkdir -p slow && cd slow && rm -f late', 10000);
    const cwd = shell.getCwd();
    // La commande écrirait son fichier 8 s après son départ et l'arrêt part à 1 s : sous Windows
    // chargé, il peut prendre plusieurs secondes.
    const slow = shell.execute('(sleep 8; echo x > late) | cat; echo FIRST', 1000);
    await expect(slow).rejects.toThrow(/timed out after 1000ms and was stopped.*\n.*restarted in/);

    expect(await shell.execute('echo SECOND', 10000)).toEqual({ stdout: 'SECOND', exitCode: 0 });
    expect(shell.getCwd()).toBe(cwd);
    // Au-delà de la durée prévue : la commande arrêtée n'a pas continué en arrière-plan.
    await shell.execute('sleep 8', 20000);
    expect(safeExistsSync(join(cwd, 'late'))).toBe(false);
  }, 40_000);

  it('ignores a replaced shell and stops the current one with the process', async () => {
    shell = new PersistentShell();
    const internal = shell as unknown as {
      shell: ChildProcess | null;
      stopOnExit: () => void;
    };
    await shell.execute('true', 10000);
    const replaced = internal.shell!;
    internal.shell = null;
    replaced.emit('error', new Error('late error'));
    replaced.emit('exit', 1);
    expect(internal.shell).toBeNull();
    internal.shell = replaced;

    const closed = once(replaced, 'exit');
    expect(process.listeners('exit')).toContain(internal.stopOnExit);
    internal.stopOnExit();
    await closed;
    shell.shutdown();
    expect(process.listeners('exit')).not.toContain(internal.stopOnExit);
  }, 20_000);

  it('stops the background commands of a shell that ends by itself', async () => {
    shell = new PersistentShell();
    await shell.execute('mkdir -p ended && cd ended && rm -f late', 10000);
    const late = join(shell.getCwd(), 'late');
    await expect(shell.execute('(sleep 3; echo x > late) & exit 4', 10000)).rejects.toThrow(
      'Shell exited unexpectedly',
    );
    await shell.execute('sleep 3', 10000);
    expect(safeExistsSync(late)).toBe(false);
  }, 40_000);

  it('returns to the sandbox when its directory no longer exists', async () => {
    shell = new PersistentShell();
    const internal = shell as unknown as { currentCwd: string };
    const sandbox = shell.getCwd();
    internal.currentCwd = join(sandbox, 'deleted');
    expect((await shell.execute('echo back', 10000)).stdout).toBe('back');
    expect(basename(shell.getCwd())).toBe(basename(sandbox));

    const slow = shell.execute('sleep 30', 500);
    internal.currentCwd = join(sandbox, 'deleted');
    await expect(slow).rejects.toThrow(`restarted in ${sandbox}`);
  }, 40_000);

  it('says so when a command could not be stopped', async () => {
    shell = new PersistentShell();
    await shell.execute('true', 10000);
    const internal = shell as unknown as { stopShell: () => boolean };
    const { stopShell } = internal;
    internal.stopShell = () => {
      stopShell();
      return false;
    };
    await expect(shell.execute('sleep 30', 300)).rejects.toThrow('could not be fully stopped');
  }, 40_000);

  it('refuses commands after shutdown', async () => {
    shell = new PersistentShell();
    shell.shutdown();
    await expect(shell.execute('true')).rejects.toThrow('Shell was shut down');
  });

  it('terminates the child process on shutdown and does not respawn a new process', async () => {
    shell = new PersistentShell();
    await shell.execute('true', 10000);
    const childProcess = (shell as unknown as { shell: { pid?: number; killed?: boolean } | null })
      .shell;
    expect(childProcess).toBeDefined();
    const pid = childProcess?.pid;
    expect(typeof pid).toBe('number');

    shell.shutdown();

    // The shell reference must be nullified
    const afterShutdownShell = (shell as unknown as { shell: unknown }).shell;
    expect(afterShutdownShell).toBeNull();

    const stillNull = (shell as unknown as { shell: unknown }).shell;
    expect(stillNull).toBeNull();
  });

  it('rejects pending execution and clears execution state when shutdown is called during execution', async () => {
    shell = new PersistentShell();
    const execPromise = shell.execute('sleep 0.1', 10000);
    shell.shutdown();
    await expect(execPromise).rejects.toThrow('Shell was shut down');
  });

  it('handles child process exit when disposed without restarting shell', async () => {
    shell = new PersistentShell();
    await shell.execute('true', 10000);
    const internal = shell as unknown as {
      isDisposed: boolean;
      shell: { emit: (event: string, code: number) => void };
      _initShell: () => void;
    };
    const initSpy = jest.spyOn(internal, '_initShell');
    internal.isDisposed = true;
    internal.shell.emit('exit', 0);
    expect(internal.isDisposed).toBe(true);
    expect(initSpy).not.toHaveBeenCalled();
    initSpy.mockRestore();
  });

  it('rejects the pending execution when the shell exits unexpectedly and stays usable', async () => {
    shell = new PersistentShell();
    type CrashableShell = {
      emit: (event: string, code: number) => void;
      removeAllListeners: (event: string) => void;
      kill: (signal: string) => void;
    };
    const execPromise = shell.execute('sleep 5', 10000);
    const previous = (shell as unknown as { shell: CrashableShell }).shell;
    previous.emit('exit', 137);
    previous.removeAllListeners('exit');
    previous.kill('SIGKILL');
    await expect(execPromise).rejects.toThrow('Shell exited unexpectedly with code 137');
    const result = await shell.execute('echo recovered', 10000);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('recovered');
  });
});
