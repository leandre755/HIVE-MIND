// tests/unit/plugins/visualReporterPlugin.test.ts
import { describe, it, beforeEach, beforeAll, jest, expect } from '@jest/globals';
import { PassThrough } from 'stream';
import { EventEmitter } from 'events';
import path from 'path';

const { default: RealPdfDocument } = await import('pdfkit');

type StreamEventCb = (err?: Error) => void;
type ChainMockArgs = unknown[];
type TypedMock<Args extends unknown[], Result> = jest.MockedFunction<(...args: Args) => Result>;

const createTypedMock = <Args extends unknown[], Result>(
  impl?: (...args: Args) => Result,
): TypedMock<Args, Result> =>
  (impl
    ? jest.fn<(...args: Args) => Result>(impl)
    : jest.fn<(...args: Args) => Result>()) as unknown as TypedMock<Args, Result>;

interface MockWriteStream {
  on: TypedMock<[string, StreamEventCb], void>;
  destroy: TypedMock<[], void>;
}

type WriteStreamLike = MockWriteStream | EventEmitter | PassThrough;

const createMockStream = (
  triggerEvent?: 'finish' | 'error' | 'close',
  error?: Error,
  asyncEmit = false,
): MockWriteStream => ({
  on: createTypedMock<[string, StreamEventCb], void>((event, callback) => {
    if (event === triggerEvent || (triggerEvent === 'finish' && event === 'close')) {
      const fire = () => callback(error);
      if (asyncEmit) {
        queueMicrotask(fire);
      } else {
        fire();
      }
    }
  }),
  destroy: createTypedMock<[], void>(),
});

const mockPipe = createTypedMock<ChainMockArgs, unknown>();
const mockFont = createTypedMock<ChainMockArgs, unknown>();
const mockFontSize = createTypedMock<ChainMockArgs, unknown>();
const mockFillColor = createTypedMock<ChainMockArgs, unknown>();
const mockMoveDown = createTypedMock<ChainMockArgs, unknown>();
const mockText = createTypedMock<ChainMockArgs, unknown>();
const mockEnd = createTypedMock<[], void>();
const mockOn = createTypedMock<[string, StreamEventCb], void>();

const mockDoc = {
  pipe: mockPipe,
  font: mockFont,
  fontSize: mockFontSize,
  fillColor: mockFillColor,
  moveDown: mockMoveDown,
  text: mockText,
  end: mockEnd,
  on: mockOn,
  page: { height: 792, width: 612 },
  widthOfString: () => 120,
};

const resetMockDoc = () => {
  for (const chainFn of [mockPipe, mockFont, mockFontSize, mockFillColor, mockMoveDown]) {
    chainFn.mockReset().mockReturnValue(mockDoc);
  }
  mockText.mockReset().mockReturnValue(mockDoc);
  mockEnd.mockReset();
  mockOn.mockReset();
};

resetMockDoc();

const mockPdfCtor = createTypedMock<[], typeof mockDoc>(() => mockDoc);
jest.unstable_mockModule('pdfkit', () => ({ default: mockPdfCtor }));

interface StatLike {
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
  mtimeMs: number;
}

const defaultFileStat: StatLike = {
  isDirectory: () => false,
  isSymbolicLink: () => false,
  mtimeMs: 0,
};

const fsExistsSync = createTypedMock<[string], boolean>(() => true);
const fsMkdirSync = createTypedMock<[string, unknown?], void>();
const fsCreateWriteStream = createTypedMock<[string], WriteStreamLike>(() =>
  createMockStream('finish'),
);
const fsReadFileSync = createTypedMock<[string, unknown?], string>(() =>
  JSON.stringify({ fullName: 'Bot' }),
);
const fsUnlinkSync = createTypedMock<[string], void>();
const fsReaddirSync = createTypedMock<[string], string[]>(() => []);
const fsLstatSync = createTypedMock<[string], StatLike>(() => defaultFileStat);
const fsAsyncUnlink = createTypedMock<[string], Promise<void>>().mockResolvedValue(undefined);

const fsOps = {
  existsSync: fsExistsSync,
  mkdirSync: fsMkdirSync,
  createWriteStream: fsCreateWriteStream,
  readFileSync: fsReadFileSync,
  unlinkSync: fsUnlinkSync,
  readdirSync: fsReaddirSync,
  lstatSync: fsLstatSync,
};

const fsMock = { default: fsOps, ...fsOps };
const fsPromisesMock = { default: { unlink: fsAsyncUnlink }, unlink: fsAsyncUnlink };

jest.unstable_mockModule('fs', () => fsMock);
jest.unstable_mockModule('node:fs', () => fsMock);
jest.unstable_mockModule('fs/promises', () => fsPromisesMock);
jest.unstable_mockModule('node:fs/promises', () => fsPromisesMock);

let VisualReporterPlugin: typeof import('../../../plugins/tools/visual_reporter/index.js').default;
let resolveTempDir: typeof import('../../../config/ConfigPathResolver.js').resolveTempDir;
let CleanupService: typeof import('../../../services/cleanup.js').CleanupService;

const restoreFsMocksToDefaults = () => {
  jest.clearAllMocks();
  resetMockDoc();
  mockPdfCtor.mockReset().mockImplementation(() => mockDoc);
  fsExistsSync.mockReset().mockReturnValue(true);
  fsMkdirSync.mockReset();
  fsReadFileSync.mockReset().mockReturnValue(JSON.stringify({ fullName: 'Bot' }));
  fsCreateWriteStream.mockReset().mockImplementation(() => createMockStream('finish'));
  fsReaddirSync.mockReset().mockReturnValue([]);
  fsUnlinkSync.mockReset();
  fsLstatSync.mockReset().mockReturnValue(defaultFileStat);
  fsAsyncUnlink.mockReset().mockResolvedValue(undefined);
};

beforeAll(async () => {
  const vrMod = await import('../../../plugins/tools/visual_reporter/index.js');
  VisualReporterPlugin = vrMod.default;
  // Import tardif : le résolveur charge safeFs, qui doit recevoir les modules fs simulés
  ({ resolveTempDir } = await import('../../../config/ConfigPathResolver.js'));
  const cleanupMod = await import('../../../services/cleanup.js');
  CleanupService = cleanupMod.CleanupService;
});

describe('Visual Reporter Plugin', () => {
  interface TransportLike {
    sendFile: (
      chatId: string,
      filePath: string,
      fileName: string,
      caption: string,
      sourceChannel?: string,
    ) => Promise<void>;
  }

  let mockTransport: {
    sendFile: TypedMock<[string, string, string, string, string?], Promise<void>>;
  };
  let baseContext: { chatId: string; transport: TransportLike; sourceChannel?: string };

  const executeReport = (args: unknown) =>
    VisualReporterPlugin.execute(args, baseContext, 'generate_pdf_report');

  beforeEach(() => {
    restoreFsMocksToDefaults();
    mockTransport = {
      sendFile: createTypedMock<
        [string, string, string, string, string?],
        Promise<void>
      >().mockResolvedValue(undefined),
    };
    baseContext = {
      chatId: '123@g.us',
      transport: mockTransport,
    };
  });

  it('should validate context', async () => {
    const result = await VisualReporterPlugin.execute({}, {}, 'generate_pdf_report');
    expect(result.success).toBe(false);
    expect(result.message).toContain('CONTEXT_ERROR');
  });

  it('should generate and send PDF report', async () => {
    const args = {
      title: 'Test Report',
      content: 'Hello this is a test',
      filename: 'test_report',
    };

    const result = await VisualReporterPlugin.execute(args, baseContext, 'generate_pdf_report');

    expect(result.success).toBe(true);
    expect(mockTransport.sendFile).toHaveBeenCalled();
    expect(result.message).toContain('PDF generated and sent');
  });

  it('should include sections if provided', async () => {
    const args = {
      title: 'Test Report',
      content: 'Hello this is a test',
      filename: 'test_report',
      sections: [{ heading: 'Section 1', text: 'Text 1' }],
    };

    const result = await VisualReporterPlugin.execute(args, baseContext, 'generate_pdf_report');

    expect(result.success).toBe(true);
    expect(mockTransport.sendFile).toHaveBeenCalled();
    expect(result.message).toContain('PDF generated and sent');
  });

  it('should handle unknown tools', async () => {
    const result = await VisualReporterPlugin.execute({}, baseContext, 'unknown_tool');
    expect(result.success).toBe(false);
    expect(result.message).toContain('Unknown tool');
  });

  it('validates plugin and tool definitions against pluginLoader contract', async () => {
    const { pluginLoader } = await import('../../../plugins/loader.js');
    type ToolDefParam = Parameters<typeof pluginLoader._validateToolDefinition>[0];
    type PluginParam = Parameters<typeof pluginLoader._validatePlugin>[0];

    const toolDef = VisualReporterPlugin.toolDefinitions[0] as unknown as ToolDefParam;
    const pluginRef = VisualReporterPlugin as unknown as PluginParam;

    expect(VisualReporterPlugin.enabled).toBe(true);
    expect(pluginLoader._validateToolDefinition(toolDef, 'tools/visual_reporter')).toBe(true);
    expect(() => pluginLoader._validatePlugin(pluginRef, 'tools/visual_reporter')).not.toThrow();
  });

  it('rejects invalid report arguments when sections contains non-object entries', async () => {
    const result = await executeReport({
      title: 'Report',
      content: 'Body',
      sections: [null],
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('INVALID_ARGS');
  });

  it('renders a valid single-page PDF and sanitizes disk and attachment filenames', async () => {
    const pdfChunks: Buffer[] = [];
    const passThrough = new PassThrough().on('data', (chunk: Buffer) => pdfChunks.push(chunk));
    mockPdfCtor.mockImplementationOnce(
      () => new RealPdfDocument({ margin: 50 }) as unknown as typeof mockDoc,
    );
    fsCreateWriteStream.mockReturnValueOnce(passThrough);

    const result = await executeReport({
      title: 'Real/Report: 1',
      content: 'Body',
      filename: 'x'.repeat(400),
    });

    const pdfContent = Buffer.concat(pdfChunks).toString('latin1');
    const outputFilePath = 'file_path' in result ? (result.file_path ?? '') : '';
    const pageMatches = pdfContent.match(/\/Type \/Page\b/g);

    expect(result.success).toBe(true);
    expect(pdfContent.startsWith('%PDF-')).toBe(true);
    expect(pdfContent).toContain('/Count 1');
    expect(pageMatches?.length).toBe(1);
    expect(path.basename(outputFilePath).length).toBeLessThanOrEqual(100);
    expect(mockTransport.sendFile).toHaveBeenCalledTimes(1);
    expect(mockTransport.sendFile).toHaveBeenCalledWith(
      '123@g.us',
      outputFilePath,
      'Real_Report_ 1.pdf',
      expect.any(String),
    );
  });

  it('catches synchronous render errors while cleaning up open-failed stream with zero unhandled rejections', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };

    process.on('unhandledRejection', onUnhandledRejection);
    mockText.mockImplementationOnce(() => {
      throw new Error('sync render fail');
    });
    fsCreateWriteStream.mockReturnValueOnce(
      createMockStream('error', new Error('open fail'), true),
    );

    const result = await executeReport({
      title: 'Error Report',
      content: 'Body',
      filename: 'err_sync',
    })
      .then((res) => new Promise<typeof res>((resolve) => setTimeout(() => resolve(res), 10)))
      .finally(() => {
        process.off('unhandledRejection', onUnhandledRejection);
      });

    expect(result.success).toBe(false);
    expect(result.message).toContain('sync render fail');
    expect(unhandledRejections).toEqual([]);
    expect(fsUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockTransport.sendFile).not.toHaveBeenCalled();
  });

  it('catches post-finish EIO close errors safely without sending the partial PDF', async () => {
    const stream = Object.assign(new EventEmitter(), { destroy: createTypedMock<[], void>() });
    fsCreateWriteStream.mockReturnValueOnce(stream);
    mockEnd.mockImplementationOnce(() => {
      stream.emit('finish');
      stream.emit('error', new Error('EIO close'));
      stream.emit('close');
    });

    const result = await executeReport({
      title: 'EIO Report',
      content: 'Body',
      filename: 'err_eio',
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe('PDF generation error: EIO close');
    expect(stream.listenerCount('error')).toBe(0);
    expect(fsUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockTransport.sendFile).not.toHaveBeenCalled();
  });

  it('catches PDFDocument error events safely and unregisters stream listeners', async () => {
    const stream = Object.assign(new EventEmitter(), { destroy: createTypedMock<[], void>() });
    fsCreateWriteStream.mockReturnValueOnce(stream);
    mockOn.mockImplementationOnce((event, callback) => {
      if (event !== 'error') return;
      callback(new Error('pdf fail'));
      stream.emit('error', new Error('ENOENT open'));
      stream.emit('close');
    });

    const result = await executeReport({
      title: 'Doc Error Report',
      content: 'Body',
      filename: 'err_doc',
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe('PDF generation error: pdf fail');
    expect(stream.listenerCount('error')).toBe(0);
    expect(fsUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockTransport.sendFile).not.toHaveBeenCalled();
  });

  it('fails gracefully when write stream closes prematurely before finish', async () => {
    fsCreateWriteStream.mockReturnValueOnce(createMockStream('close'));

    const result = await executeReport({
      title: 'Premature Close Report',
      content: 'Body',
      filename: 'err_close',
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('before finish');
    expect(fsUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockTransport.sendFile).not.toHaveBeenCalled();
  });

  it('forwards sourceChannel as the 5th argument to sendFile when provided', async () => {
    const result = await VisualReporterPlugin.execute(
      { title: 'Channel Report', content: 'Body', filename: 'chan_report' },
      { ...baseContext, sourceChannel: 'telegram' },
      'generate_pdf_report',
    );

    expect(result.success).toBe(true);
    expect(mockTransport.sendFile).toHaveBeenCalledTimes(1);
    expect(mockTransport.sendFile.mock.calls[0]).toHaveLength(5);
    expect(mockTransport.sendFile.mock.calls[0]?.[4]).toBe('telegram');
  });
});

describe('CleanupService', () => {
  const makeDirStat = (isSymbolicLink: boolean): StatLike => ({
    ...defaultFileStat,
    isDirectory: () => true,
    isSymbolicLink: () => isSymbolicLink,
  });

  beforeEach(() => {
    restoreFsMocksToDefaults();
  });

  it('skips cleanup when temp root directory is a symbolic link', async () => {
    fsLstatSync.mockReturnValueOnce(makeDirStat(true));

    await new CleanupService().run();

    expect(fsReaddirSync).not.toHaveBeenCalled();
    expect(fsUnlinkSync).not.toHaveBeenCalled();
  });

  it('recursively deletes expired temp PDFs while skipping ENOENT, stat errors, symlinks, and .gitkeep', async () => {
    const tempDir = resolveTempDir();
    const subDir = path.join(tempDir, 'sub');
    const rootEntries = ['gone.pdf', 'err.pdf', 'sym.pdf', '.gitkeep', 'sub', 'old.pdf'];

    fsReaddirSync.mockImplementation((dirPath: string) => {
      if (dirPath === tempDir) return rootEntries;
      if (dirPath === subDir) return ['sub.pdf'];
      return ['leak.pdf'];
    });

    fsLstatSync.mockImplementation((targetPath: string) => {
      if (targetPath.endsWith('gone.pdf')) {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      if (targetPath.endsWith('err.pdf')) {
        throw new Error('perm');
      }
      if (targetPath === tempDir || targetPath === subDir) {
        return makeDirStat(false);
      }
      if (targetPath.endsWith('old.pdf') || targetPath.endsWith('sub.pdf')) {
        return defaultFileStat;
      }
      return makeDirStat(true);
    });

    await new CleanupService().run();

    expect(fsReaddirSync.mock.calls).toEqual([[tempDir], [subDir]]);
    expect(fsUnlinkSync.mock.calls).toEqual([
      [path.join(subDir, 'sub.pdf')],
      [path.join(tempDir, 'old.pdf')],
    ]);
  });

  it('skips recursive descent if a subdirectory becomes a symlink before re-stat', async () => {
    const tempDir = resolveTempDir();
    const subDir = path.join(tempDir, 'raced_dir');
    let subDirStatCount = 0;

    fsReaddirSync.mockImplementation((dirPath: string) => {
      if (dirPath === tempDir) return ['raced_dir'];
      return ['should_not_read.pdf'];
    });

    fsLstatSync.mockImplementation((targetPath: string) => {
      if (targetPath === tempDir) return makeDirStat(false);
      if (targetPath === subDir) {
        subDirStatCount++;
        return makeDirStat(subDirStatCount > 1);
      }
      return defaultFileStat;
    });

    await new CleanupService().run();

    expect(fsReaddirSync.mock.calls).toEqual([[tempDir]]);
    expect(fsUnlinkSync).not.toHaveBeenCalled();
  });
});
