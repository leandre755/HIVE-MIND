import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';

const spawnMock = jest.fn();

// Mock fs and child_process BEFORE importing the target module
jest.unstable_mockModule('fs', () => ({
  existsSync: jest.fn(),
  unlinkSync: jest.fn(),
}));
jest.unstable_mockModule('child_process', () => ({
  spawn: spawnMock,
}));

const fs = await import('fs');
const { cleanupTempFiles, pcmToOgg, wavToOgg } = await import('../../../utils/audioConverter');

describe('audioConverter.cleanupTempFiles', () => {
  let consoleWarnMock: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    (fs.existsSync as jest.Mock).mockReset();
    (fs.unlinkSync as jest.Mock).mockReset();
    (fs.existsSync as jest.Mock).mockReturnValue(false);
    consoleWarnMock = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should ignore falsy paths without calling fs methods', () => {
    cleanupTempFiles(null, undefined, '');
    expect(fs.existsSync).not.toHaveBeenCalled();
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });

  it('should not call unlinkSync if file does not exist', () => {
    (fs.existsSync as jest.Mock).mockReturnValue(false);
    cleanupTempFiles('path/to/nonexistent/file.ogg');

    expect(fs.existsSync).toHaveBeenCalledWith(resolve('path/to/nonexistent/file.ogg'));
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });

  it('should call unlinkSync if file exists', () => {
    (fs.existsSync as jest.Mock).mockReturnValue(true);
    cleanupTempFiles('path/to/existing/file.ogg');

    expect(fs.existsSync).toHaveBeenCalledWith(resolve('path/to/existing/file.ogg'));
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve('path/to/existing/file.ogg'));
  });

  it('should handle multiple paths correctly', () => {
    (fs.existsSync as jest.Mock).mockImplementation(
      (path: unknown) => path === resolve('file1.ogg') || path === resolve('file3.ogg'),
    );

    cleanupTempFiles('file1.ogg', 'file2.ogg', 'file3.ogg');

    expect(fs.existsSync).toHaveBeenCalledTimes(3);
    expect(fs.unlinkSync).toHaveBeenCalledTimes(2);
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve('file1.ogg'));
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve('file3.ogg'));
  });

  it('should catch errors from unlinkSync and log a warning', () => {
    (fs.existsSync as jest.Mock).mockReturnValue(true);
    const error = new Error('Permission denied');
    (fs.unlinkSync as jest.Mock).mockImplementation(() => {
      throw error;
    });

    cleanupTempFiles('path/to/error/file.ogg');

    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve('path/to/error/file.ogg'));
    expect(consoleWarnMock).toHaveBeenCalledWith(
      '[AudioConverter] Cleanup failed:',
      'path/to/error/file.ogg',
    );
  });
});

describe('audioConverter.wavToOgg', () => {
  const createMockChildProcess = () => {
    const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    proc.stderr = new EventEmitter();
    return proc;
  };

  beforeEach(() => {
    spawnMock.mockReset();
    (fs.existsSync as jest.Mock).mockReset().mockReturnValue(true);
    (fs.unlinkSync as jest.Mock).mockReset();
  });

  it('removes partial outputPath on non-zero ffmpeg close exit code before rejecting', async () => {
    const proc = createMockChildProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = wavToOgg('mock-input.wav');
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.emit('close', 1);

    await expect(promise).rejects.toThrow('ffmpeg exit code: 1');
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve(outputPath));
  });

  it('removes partial outputPath on ffmpeg error event before rejecting', async () => {
    const proc = createMockChildProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = wavToOgg('mock-input.wav');
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.emit('error', new Error('spawn ENOENT'));

    await expect(promise).rejects.toThrow('spawn ENOENT');
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve(outputPath));
  });

  it('preserves outputPath on success (code === 0)', async () => {
    const proc = createMockChildProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = wavToOgg('mock-input.wav');
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.emit('close', 0);

    await expect(promise).resolves.toBe(outputPath);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });
});

describe('audioConverter.pcmToOgg', () => {
  const createMockPcmProcess = () => {
    const stdin = new EventEmitter() as EventEmitter & {
      write: jest.Mock;
      end: jest.Mock;
    };
    stdin.write = jest.fn();
    stdin.end = jest.fn();
    const proc = new EventEmitter() as EventEmitter & {
      stdin: typeof stdin;
      stderr: EventEmitter;
    };
    proc.stdin = stdin;
    proc.stderr = new EventEmitter();
    return proc;
  };

  beforeEach(() => {
    spawnMock.mockReset();
    (fs.existsSync as jest.Mock).mockReset().mockReturnValue(true);
    (fs.unlinkSync as jest.Mock).mockReset();
  });

  it('preserves outputPath on success (code === 0)', async () => {
    const proc = createMockPcmProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = pcmToOgg(Buffer.from([1, 2, 3, 4]));
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.emit('close', 0);

    await expect(promise).resolves.toBe(outputPath);
    expect(proc.stdin.write).toHaveBeenCalledTimes(1);
    expect(proc.stdin.end).toHaveBeenCalledTimes(1);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });

  it('removes partial outputPath on non-zero ffmpeg close exit code before rejecting', async () => {
    const proc = createMockPcmProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = pcmToOgg(Buffer.from([1, 2, 3, 4]));
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.emit('close', 1);

    await expect(promise).rejects.toThrow('ffmpeg exit code: 1');
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve(outputPath));
  });

  it('removes partial outputPath on ffmpeg error event before rejecting', async () => {
    const proc = createMockPcmProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = pcmToOgg(Buffer.from([1, 2, 3, 4]));
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.emit('error', new Error('spawn ENOENT'));

    await expect(promise).rejects.toThrow('spawn ENOENT');
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve(outputPath));
  });

  it('handles ffmpeg.stdin error (EPIPE) by cleaning up outputPath and rejecting cleanly', async () => {
    const proc = createMockPcmProcess();
    spawnMock.mockReturnValueOnce(proc);

    const promise = pcmToOgg(Buffer.from([1, 2, 3, 4]));
    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    const outputPath = spawnArgs[spawnArgs.length - 1];

    proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    proc.emit('close', 1);

    await expect(promise).rejects.toThrow('write EPIPE');
    expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
    expect(fs.unlinkSync).toHaveBeenCalledWith(resolve(outputPath));
  });
});
