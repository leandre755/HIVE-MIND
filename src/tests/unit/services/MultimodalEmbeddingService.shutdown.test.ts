import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { MultimodalEmbeddingService } from '../../../services/ai/MultimodalEmbeddingService.js';
import {
  safeExistsSync,
  safeMkdtempSync,
  safeReadFileSync,
  safeRemoveDirectorySync,
} from '../../../utils/safeFs.js';

describe('MultimodalEmbeddingService process shutdown', () => {
  // Stands for `process`: a real signal would reach the Jest worker itself.
  const processEvents = new EventEmitter();
  const steps: string[] = [];
  let root = '';

  beforeEach(() => {
    root = safeMkdtempSync(join(tmpdir(), 'hive-media-exit-'));
    jest.spyOn(process, 'on').mockImplementation((event, listener) => {
      processEvents.on(event, listener);
      return process;
    });
    jest.spyOn(process, 'exit').mockImplementation((code) => {
      steps.push(`exit ${code}`);
      processEvents.emit('exit');
      return undefined as never;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    safeRemoveDirectorySync(root);
  });

  it('lets the central shutdown finish on SIGINT and SIGTERM, and saves the index on exit', async () => {
    const signals = ['SIGINT', 'SIGTERM'];
    // The spy on `on` does not see `addListener` or `prependListener`: count the real ones too.
    const countRealListeners = () => signals.map((signal) => process.rawListeners(signal).length);
    const realListenersBefore = countRealListeners();
    const indexPath = join(root, 'media_embeddings.json');
    let centralShutdown = Promise.resolve();
    // Registered before the service and waiting before it exits, like `src/bin/hive-mind.ts`.
    for (const signal of signals) {
      process.on(signal, () => {
        centralShutdown = nextTurn().then(() => {
          steps.push('central shutdown done');
          process.exit(0);
        });
      });
    }
    const service = new MultimodalEmbeddingService({
      geminiKey: 'test-key',
      dimensions: 4,
      dbPath: root,
    });
    service.init();
    service.addEntry(
      {
        contextId: 'chat',
        filePath: 'photo.jpg',
        fileName: 'photo.jpg',
        modality: 'image',
        mimeType: 'image/jpeg',
        fileSize: 1,
        contentSummary: null,
        metadata: {},
      },
      [1, 0, 0, 0],
    );
    expect(countRealListeners()).toEqual(realListenersBefore);
    // Nothing is written yet, so only the `exit` hook can save this entry.
    expect(safeExistsSync(indexPath)).toBe(false);

    for (const signal of signals) {
      steps.length = 0;
      processEvents.emit(signal);
      await centralShutdown;
      expect(steps).toEqual(['central shutdown done', 'exit 0']);
      // A listener that does not exit would keep Ctrl+C from ending a script without one.
      expect(processEvents.listenerCount(signal)).toBe(1);
    }

    const index = JSON.parse(safeReadFileSync(indexPath));
    expect(index.entries).toHaveLength(1);
  });
});
