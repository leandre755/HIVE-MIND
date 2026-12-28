import { describe, it, jest, expect, afterEach, afterAll } from '@jest/globals';
import {
  PersistentShell,
  persistentShell,
} from '../../../plugins/base/dev_tools/PersistentShell.js';
import { safeExistsSync } from '../../../utils/safeFs.js';
import { basename } from 'node:path';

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
