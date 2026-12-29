import { afterAll, describe, expect, it } from '@jest/globals';
import { join } from 'node:path';
import { resolveSandboxDir } from '../../../config/ConfigPathResolver.js';
import fileEditTool from '../../../plugins/base/dev_tools/FileEditTool.js';
import {
  safeMkdirSync,
  safeMkdtempSync,
  safeReadFileSync,
  safeRemoveDirectorySync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

describe('edit_file, exact replacement', () => {
  safeMkdirSync(resolveSandboxDir(), { recursive: true });
  const root = safeMkdtempSync(join(resolveSandboxDir(), 'edit-'));
  afterAll(() => safeRemoveDirectorySync(root));

  it.each([
    ['a.js', 'cost + "$&" + "$$"'],
    ['b.js', "$` $' $1"],
    ['c.js', ''],
  ])('in %s, writes %j as given', async (name, text) => {
    const file = join(root, name);
    safeWriteFileSync(file, 'price = OLD;\n');
    const result = await fileEditTool.execute(
      { file_path: file, old_string: 'OLD', new_string: text },
      { chatId: 'chat', sourceChannel: 'cli' } as never,
      'edit_file',
    );
    expect(result).toMatchObject({ success: true });
    expect(safeReadFileSync(file, 'utf-8')).toBe(`price = ${text};\n`);
  });
});
