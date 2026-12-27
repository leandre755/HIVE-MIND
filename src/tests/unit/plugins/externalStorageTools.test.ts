import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  safeMkdirSync,
  safeMkdtempSync,
  safeReadFileSync,
  safeRemoveDirectorySync,
  safeSymlinkSync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

const root = safeMkdtempSync(join(tmpdir(), 'hive-external-storage-'));
const storage = join(root, 'storage');
const sandbox = join(root, 'sandbox');
const originalEnv = { ...process.env };
process.env.STORAGE_DIR = storage;
process.env.HIVE_SANDBOX_DIR = sandbox;

const { default: searchTools } = await import('../../../plugins/base/dev_tools/SearchTools.js');
const { default: fileEditTool } = await import('../../../plugins/base/dev_tools/FileEditTool.js');
const { default: astTools } = await import('../../../plugins/base/dev_tools/ASTTools.js');

const context = { chatId: 'chat', sourceChannel: 'cli' };

describe('file tools with an external STORAGE_DIR (#135)', () => {
  const source = join(storage, 'sample.ts');
  const secret = join(root, 'private', 'secret.ts');

  beforeAll(() => {
    safeMkdirSync(join(root, 'private'), { recursive: true });
    safeWriteFileSync(source, 'export function greet() {\n  return "hello";\n}\n');
    safeWriteFileSync(secret, 'export function secretKey() {}\n');
    safeSymlinkSync(join(root, 'private'), join(sandbox, 'link'), 'junction');
  });

  afterAll(() => {
    process.env = { ...originalEnv };
    safeRemoveDirectorySync(root);
  });

  it.each([
    ['the absolute path', source, storage],
    ['the storage_hm link', 'storage_hm/sample.ts', 'storage_hm'],
  ])('lists, searches, reads and parses through %s', async (_label, file, directory) => {
    const results = await Promise.all([
      searchTools.execute({ dir_path: directory }, context, 'list_directory'),
      searchTools.execute({ query: 'greet', search_path: directory }, context, 'grep_search'),
      searchTools.execute({ file_path: file }, context, 'read_file'),
      astTools.execute({ paths: [file] }, context, 'get_file_skeleton'),
      astTools.execute(
        { symbol_name: 'greet', search_paths: [directory] },
        context,
        'find_symbol_references',
      ),
    ]);

    expect(results[0]?.message).toContain('sample.ts');
    expect(results[4]?.message).toContain('[DEF] L1');
    results.slice(1).forEach((result) => expect(result?.message).toContain('greet'));
  });

  it('edits a file of the external storage', async () => {
    const result = await fileEditTool.execute(
      { file_path: source, old_string: '"hello"', new_string: '"bonjour"' },
      context,
      'edit_file',
    );

    expect(result).toMatchObject({ success: true });
    expect(safeReadFileSync(source)).toContain('"bonjour"');
  });

  it('looks for anchored edits in the external storage', async () => {
    const missing = join(storage, 'missing.ts');
    const result = await fileEditTool.execute(
      { files: [{ path: missing, edits: [] }] },
      context,
      'edit_file',
    );

    expect(result).toMatchObject({ success: false });
    expect(JSON.stringify(result)).toContain('File does not exist');
  });

  it('does not search symbols through a link that leaves the sandbox', async () => {
    const result = await astTools.execute(
      { symbol_name: 'secretKey', search_paths: ['link'] },
      context,
      'find_symbol_references',
    );

    expect(result).toMatchObject({ success: false });
    expect(result?.message).toContain('outside authorized sandbox');
  });

  it.each([
    ['an outside path', secret],
    ['a link that leaves the sandbox', 'link/secret.ts'],
  ])('refuses to read %s', async (_label, file) => {
    const result = await searchTools.execute({ file_path: file }, context, 'read_file');

    expect(result).toMatchObject({ success: false });
    expect(result?.message).not.toContain('secretKey');
  });
});
